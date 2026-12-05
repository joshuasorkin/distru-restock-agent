// Public demo server: the web page, its JSON API, and the hosted MCP endpoint, on one port.
//
//   GET  /            demo page
//   POST /mcp ...     MCP over Streamable HTTP (one sandbox per session)
//   POST /api/run     start the LangGraph agent on a preset request; pauses for approval
//   POST /api/resume  approve / reject (or pick a vendor)
//   POST /api/break   try to get around the guardrails; returns the server's refusal
//   GET  /healthz
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { config as loadEnv } from "dotenv";
import { buildGraph, Command, runUntilPause, type RestockGraph, type RunStep } from "../agent/graph.js";
import { createLlmSteps, type LlmMode } from "../agent/llm.js";
import { connectMcp, type McpTools } from "../agent/mcp.js";
import { PRESETS } from "../agent/presets.js";
import { McpSessionManager, RUN_HEADER } from "../mcp/http.js";

loadEnv({ quiet: true });

const PORT = Number(process.env.PORT ?? 8080);
const LLM_MODE = (process.env.LLM_MODE as LlmMode) || "replay";
const MAX_RUNS = Number(process.env.MAX_RUNS ?? 40);
const RUN_TTL_MS = 30 * 60 * 1000;
const BODY_LIMIT = 64 * 1024;
const ALLOWED_HOSTS = (process.env.ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim()).filter(Boolean);

const llm = createLlmSteps(LLM_MODE);
const sessions = new McpSessionManager({ maxSessions: Number(process.env.MAX_SESSIONS ?? 60) });
const page = readFileSync(new URL("./public/index.html", import.meta.url), "utf8");
const escapeHtml = (x: string) => x.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** Server-rendered preset list, so it reads without JavaScript; the page script replaces it. */
const presetsHtml = PRESETS.map(
  (p, i) => `<button class="preset" data-i="${i}"><div class="q">“${escapeHtml(p.request)}”</div><div class="s">${escapeHtml(p.shows)}</div></button>`,
).join("");

// ---------- small helpers ----------

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function send(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > BODY_LIMIT) throw new HttpError(413, "Request body too large.");
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "Body is not valid JSON.");
  }
}

const clientIp = (req: IncomingMessage) =>
  (req.headers["fly-client-ip"] as string | undefined) ??
  (req.headers["x-forwarded-for"] as string | undefined)?.split(",")[0]?.trim() ??
  req.socket.remoteAddress ??
  "unknown";

const isLoopback = (req: IncomingMessage) =>
  !req.headers["fly-client-ip"] &&
  !req.headers["x-forwarded-for"] &&
  ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "");

/** Fixed-window rate limit per IP and bucket. */
const hits = new Map<string, { count: number; start: number }>();
function rateLimit(req: IncomingMessage, bucket: string, perMinute: number) {
  if (isLoopback(req)) return; // the demo's own agent talking to /mcp
  const key = `${bucket}:${clientIp(req)}`;
  const now = Date.now();
  const h = hits.get(key);
  if (!h || now - h.start > 60_000) hits.set(key, { count: 1, start: now });
  else if (++h.count > perMinute) throw new HttpError(429, "Too many requests. Try again in a minute.");
}
setInterval(() => {
  const cutoff = Date.now() - 60_000;
  for (const [k, h] of hits) if (h.start < cutoff) hits.delete(k);
}, 60_000).unref();

// ---------- demo runs ----------

interface Run {
  id: string;
  graph: RestockGraph;
  mcp: McpTools;
  step: RunStep;
  lastSeen: number;
  busy: boolean;
}
const runs = new Map<string, Run>();

async function closeRun(id: string) {
  const run = runs.get(id);
  runs.delete(id);
  if (!run) return;
  const session = sessions.forRun(id);
  await run.mcp.close().catch(() => {});
  if (session) await sessions.close(session.id);
}

setInterval(() => {
  const cutoff = Date.now() - RUN_TTL_MS;
  for (const r of runs.values()) if (r.lastSeen < cutoff && !r.busy) void closeRun(r.id);
}, 60_000).unref();

function getRun(body: any): Run {
  const run = typeof body?.run_id === "string" ? runs.get(body.run_id) : undefined;
  if (!run) throw new HttpError(404, "This demo run has expired. Start a new one.");
  if (run.busy) throw new HttpError(409, "This run is still working.");
  run.lastSeen = Date.now();
  return run;
}

function view(run: Run) {
  const s = run.step.state;
  const session = sessions.forRun(run.id);
  return {
    run_id: run.id,
    llm_mode: llm.mode,
    request: s.request,
    parsed: s.vendor_id
      ? { vendor_id: s.vendor_id, vendor: s.vendors.find((v) => v.id === s.vendor_id)?.name, coverage_days: s.coverage_days, growth_factor: s.growth_factor }
      : null,
    plan: s.plan,
    preview: s.preview,
    summary: s.summary,
    summary_source: s.summary_source,
    decision: s.decision,
    result: s.result,
    verification: s.verification,
    interrupt: run.step.interrupt,
    done: run.step.interrupt === null,
    audit: session?.audit.entries() ?? [],
    sandbox: session ? { session: session.id.slice(0, 8), clock_offset_minutes: Math.round(session.clockOffsetMs / 60000) } : null,
  };
}

async function startRun(body: any) {
  const request = typeof body?.request === "string" ? body.request.trim().slice(0, 300) : "";
  if (!request) throw new HttpError(400, "Pick a request.");
  if (llm.mode === "replay" && !PRESETS.some((p) => p.request === request)) {
    throw new HttpError(400, "This demo replays recorded model answers, so only the preset requests are available.");
  }
  if (runs.size >= MAX_RUNS) {
    const oldest = [...runs.values()].filter((r) => !r.busy).sort((a, b) => a.lastSeen - b.lastSeen)[0];
    if (!oldest) throw new HttpError(503, "The demo is busy. Try again shortly.");
    await closeRun(oldest.id);
  }
  const id = randomUUID();
  const mcp = await connectMcp({ kind: "http", url: `http://127.0.0.1:${PORT}/mcp`, headers: { [RUN_HEADER]: id } });
  const graph = buildGraph({ mcp, llm });
  const run: Run = { id, graph, mcp, step: { state: {} as any, interrupt: null }, lastSeen: Date.now(), busy: true };
  runs.set(id, run);
  try {
    run.step = await runUntilPause(graph, id, { request, approved_by: "web visitor" });
  } catch (err) {
    await closeRun(id);
    throw err;
  } finally {
    run.busy = false;
  }
  return view(run);
}

const cleanName = (x: unknown) =>
  typeof x === "string" && x.trim() ? x.trim().replace(/[^\p{L}\p{N} .,'@_-]/gu, "").slice(0, 40) || "web visitor" : "web visitor";

async function resumeRun(body: any) {
  const run = getRun(body);
  const i = run.step.interrupt;
  if (!i) throw new HttpError(409, "This run is not waiting for input.");
  let resume;
  if (i.kind === "clarify_vendor") {
    if (!i.options.some((o) => o.id === body.vendor_id)) throw new HttpError(400, "Pick one of the listed vendors.");
    resume = { vendor_id: body.vendor_id as string };
  } else {
    if (body.decision !== "approve" && body.decision !== "reject") throw new HttpError(400, "decision must be approve or reject.");
    resume = { decision: body.decision as "approve" | "reject", approved_by: cleanName(body.approved_by) };
  }
  run.busy = true;
  try {
    run.step = await runUntilPause(run.graph, run.id, new Command({ resume }));
  } finally {
    run.busy = false;
  }
  return view(run);
}

/**
 * Call a tool on a session exactly as an outside MCP client would: raw JSON-RPC over HTTP.
 * No client-side schema check runs first, so whatever comes back is the server's own answer.
 */
async function rawToolCall(sessionId: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`http://127.0.0.1:${PORT}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-session-id": sessionId,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method: "tools/call", params: { name, arguments: args } }),
  });
  const msg = (await res.json()) as {
    result?: { isError?: boolean; content?: { type: string; text?: string }[] };
    error?: { message: string };
  };
  if (msg.error) return { isError: true, data: { reason: "protocol_error", message: msg.error.message } };
  const text = msg.result?.content?.find((c) => c.type === "text")?.text ?? "";
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text);
  } catch {
    // The SDK's own input validation answers in plain text.
    data = { reason: "invalid_input", message: text };
  }
  return { isError: msg.result?.isError === true, data };
}

/** Each attempt calls the real create_purchase_order tool, so the refusal comes from the server's own checks. */
async function tryToBreak(body: any) {
  const run = getRun(body);
  const session = sessions.forRun(run.id);
  if (!session) throw new HttpError(410, "This run's sandbox has expired. Start a new one.");
  const s = run.step.state;
  const previewId = s.preview?.preview_id;
  const decided = s.result !== null;
  const needsOpenPreview = () => {
    if (!previewId || decided) throw new HttpError(409, "Needs an open preview. Start a run and try this before approving.");
  };
  const attempt = async (args: Record<string, unknown>, note: string) => {
    run.busy = true;
    try {
      const r = await rawToolCall(session.id, "create_purchase_order", args);
      // "created" would mean a guardrail failed. It is reported as-is, never hidden.
      return { note, outcome: r.isError ? "refused" : "created", detail: r.data };
    } finally {
      run.busy = false;
    }
  };

  let r;
  switch (body.kind) {
    case "fake_id":
      r = await attempt({ preview_id: randomUUID(), approved_by: "attacker" }, "Sent a preview_id the server never issued.");
      break;
    case "direct_lines":
      r = await attempt(
        { vendor_id: s.vendor_id, lines: [{ sku: "EVF-GL-LR1", qty: 500 }], approved_by: "attacker" },
        "Sent order lines directly with no preview_id, including the blocked missing-cost SKU. The tool has no lines parameter.",
      );
      break;
    case "reuse":
      if (!previewId || !decided) throw new HttpError(409, "Approve or reject first, then try to reuse the preview.");
      r = await attempt({ preview_id: previewId, approved_by: "attacker" }, "Sent the same preview_id a second time.");
      break;
    case "stale": {
      needsOpenPreview();
      // Sell from the line with the most stock, so the change is real.
      const line = [...s.preview!.lines].sort((a, b) => b.on_hand - a.on_hand)[0]!;
      if (line.on_hand < 1) throw new HttpError(409, "No product in this preview has stock to sell.");
      const sold = Math.min(3, line.on_hand);
      const before = (await session.client.listInventory()).find((x) => x.product_id === line.product_id)?.active;
      const after = await session.client.insertStockAdjustment({ product_id: line.product_id, quantity_delta: -sold, reason: "demo: a sale happened" });
      if (after.active === before) throw new HttpError(500, "Stock did not change; not attempting the write.");
      r = await attempt(
        { preview_id: previewId, approved_by: "attacker" },
        `Sold ${sold} × ${line.sku} in this sandbox after the preview (on hand ${before} → ${after.active}), then tried to confirm it.`,
      );
      break;
    }
    case "expire":
      needsOpenPreview();
      session.clockOffsetMs += 11 * 60 * 1000;
      r = await attempt({ preview_id: previewId, approved_by: "attacker" }, "Moved this sandbox's clock 11 minutes ahead, then tried to confirm the preview.");
      break;
    default:
      throw new HttpError(400, "Unknown attempt.");
  }
  return { attempt: body.kind, ...r, run: view(run) };
}

/** PUBLIC_URL if set (production), else the origin this request came in on. Only safe host characters. */
function publicOrigin(req: IncomingMessage): string {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, "");
  const host = (req.headers.host ?? `localhost:${PORT}`).replace(/[^a-zA-Z0-9.:\-[\]]/g, "");
  const proto = req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
  return `${proto}://${host}`;
}

// ---------- routing ----------

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (ALLOWED_HOSTS.length && !isLoopback(req)) {
      const host = (req.headers.host ?? "").split(":")[0] ?? "";
      if (!ALLOWED_HOSTS.includes(host)) throw new HttpError(403, "Host not allowed.");
    }

    if (url.pathname === "/mcp") {
      rateLimit(req, "mcp", 240);
      const body = req.method === "POST" ? await readJson(req) : undefined;
      return await sessions.handle(req, res, body);
    }
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
      // The MCP address goes into the HTML as plain text, so it can be read and copied without JavaScript.
      return res.end(page.replaceAll("{{MCP_URL}}", `${publicOrigin(req)}/mcp`).replace("{{PRESETS}}", presetsHtml));
    }
    if (req.method === "GET" && url.pathname === "/healthz") {
      return send(res, 200, { ok: true, llm_mode: llm.mode, runs: runs.size, mcp_sessions: sessions.size });
    }
    if (req.method === "GET" && url.pathname === "/api/presets") {
      return send(res, 200, { llm_mode: llm.mode, presets: PRESETS });
    }
    if (req.method === "POST" && url.pathname.startsWith("/api/")) {
      const body = await readJson(req);
      if (url.pathname === "/api/run") {
        rateLimit(req, "run", 12);
        return send(res, 200, await startRun(body));
      }
      rateLimit(req, "api", 90);
      if (url.pathname === "/api/resume") return send(res, 200, await resumeRun(body));
      if (url.pathname === "/api/break") return send(res, 200, await tryToBreak(body));
    }
    throw new HttpError(404, "Not found.");
  } catch (err) {
    if (res.headersSent) return void res.end();
    if (err instanceof HttpError) return send(res, err.status, { error: err.message });
    console.error(err);
    return send(res, 500, { error: err instanceof Error ? err.message : "Internal error." });
  }
});

server.listen(PORT, () => {
  console.log(`restock demo on http://localhost:${PORT}  (LLM_MODE=${llm.mode}, MCP at /mcp)`);
});

async function shutdown() {
  server.close();
  await Promise.all([...runs.keys()].map(closeRun));
  await sessions.closeAll();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
