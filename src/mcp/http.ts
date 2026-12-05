// Streamable HTTP transport for the same MCP server, with one sandbox per session:
// every session gets a fresh copy of the fixture, its own preview store, audit log and clock.
// Visitors on the public demo can never see or change each other's data.
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createAuditLog, type AuditLog } from "../audit/log.js";
import { FixtureDistruClient } from "../distru/client.js";
import { PreviewStore } from "./previews.js";
import { buildServer } from "./server.js";

export interface McpSession {
  id: string;
  /** Set when the session was opened by the web demo for one of its runs. */
  runId: string | null;
  client: FixtureDistruClient;
  previews: PreviewStore;
  audit: AuditLog;
  /** Sandbox clock offset, so the demo can show an expired preview without waiting 10 minutes. */
  clockOffsetMs: number;
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  lastSeen: number;
}

export interface SessionManagerOptions {
  maxSessions?: number;
  idleMs?: number;
  /** Print audit lines to stdout (shows in `fly logs`). */
  stdoutAudit?: boolean;
}

/** Header the web demo sends so its run can find its own session. */
export const RUN_HEADER = "x-demo-run";

const jsonRpcError = (res: ServerResponse, status: number, message: string) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
};

export class McpSessionManager {
  private sessions = new Map<string, McpSession>();
  private byRun = new Map<string, string>();
  private readonly maxSessions: number;
  private readonly idleMs: number;
  private readonly stdoutAudit: boolean;
  private sweeper: NodeJS.Timeout;

  constructor(opts: SessionManagerOptions = {}) {
    this.maxSessions = opts.maxSessions ?? 60;
    this.idleMs = opts.idleMs ?? 30 * 60 * 1000;
    this.stdoutAudit = opts.stdoutAudit ?? true;
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref();
  }

  get size() {
    return this.sessions.size;
  }

  forRun(runId: string): McpSession | undefined {
    const id = this.byRun.get(runId);
    return id ? this.sessions.get(id) : undefined;
  }

  async handle(req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
    const sid = req.headers["mcp-session-id"];
    if (typeof sid === "string") {
      const s = this.sessions.get(sid);
      if (!s) return jsonRpcError(res, 404, "Unknown or expired session. Reconnect to start a new sandbox.");
      s.lastSeen = Date.now();
      return s.transport.handleRequest(req, res, body);
    }
    if (req.method !== "POST" || !isInitializeRequest(body)) {
      return jsonRpcError(res, 400, "No session: send an initialize request first.");
    }
    if (this.sessions.size >= this.maxSessions) {
      this.evictOldest();
    }
    const s = this.open(req);
    await s.server.connect(s.transport);
    return s.transport.handleRequest(req, res, body);
  }

  private open(req: IncomingMessage): McpSession {
    const id = randomUUID();
    const runHeader = req.headers[RUN_HEADER];
    const runId = typeof runHeader === "string" && !this.byRun.has(runHeader) ? runHeader : null;
    const session = { clockOffsetMs: 0 } as McpSession;
    const now = () => new Date(Date.now() + session.clockOffsetMs);
    const client = new FixtureDistruClient();
    const previews = new PreviewStore({ now });
    const audit = createAuditLog({ stdout: this.stdoutAudit, session: id.slice(0, 8), now });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => id,
      enableJsonResponse: true,
      onsessioninitialized: () => {
        this.sessions.set(id, session);
        if (runId) this.byRun.set(runId, id);
      },
    });
    transport.onclose = () => this.forget(id);
    const server = buildServer({ client, previews, audit, ...(runId ? { caller: "restock-agent (web demo)" } : {}) });
    Object.assign(session, { id, runId, client, previews, audit, transport, server, lastSeen: Date.now() });
    return session;
  }

  private forget(id: string) {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    if (s.runId) this.byRun.delete(s.runId);
  }

  async close(id: string) {
    const s = this.sessions.get(id);
    this.forget(id);
    await s?.server.close().catch(() => {});
  }

  private evictOldest() {
    let oldest: McpSession | undefined;
    for (const s of this.sessions.values()) if (!oldest || s.lastSeen < oldest.lastSeen) oldest = s;
    if (oldest) void this.close(oldest.id);
  }

  sweep() {
    const cutoff = Date.now() - this.idleMs;
    for (const s of [...this.sessions.values()]) if (s.lastSeen < cutoff) void this.close(s.id);
  }

  async closeAll() {
    clearInterval(this.sweeper);
    await Promise.all([...this.sessions.keys()].map((id) => this.close(id)));
  }
}
