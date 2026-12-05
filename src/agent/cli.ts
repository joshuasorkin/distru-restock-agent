// npm run agent -- "restock Vendor A for 6 weeks" [--approved-by NAME] [--yes | --no]
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";
import { buildGraph, Command, runUntilPause, type AgentInterrupt, type AgentStateT } from "./graph.js";
import { createLlmSteps } from "./llm.js";
import { connectMcp } from "./mcp.js";
import type { PlanLine, RestockPlan } from "../planner/reorder.js";

loadEnv({ quiet: true });

const c = {
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
};

function parseArgs(argv: string[]) {
  const out = { request: "", approvedBy: process.env.USER || "unknown", auto: null as null | "approve" | "reject" };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--approved-by") out.approvedBy = argv[++i] ?? out.approvedBy;
    else if (a === "--yes") out.auto = "approve";
    else if (a === "--no") out.auto = "reject";
    else rest.push(a);
  }
  out.request = rest.join(" ").trim();
  return out;
}

function table(headers: string[], rows: string[][]) {
  // eslint-disable-next-line no-control-regex
  const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => strip(r[i] ?? "").length)));
  const fmt = (cells: string[]) =>
    cells.map((cell, i) => cell + " ".repeat(widths[i]! - strip(cell).length)).join("  ");
  console.log(c.bold(fmt(headers)));
  for (const r of rows) console.log(fmt(r));
}

const statusColor = (l: PlanLine) =>
  l.status === "blocked" ? c.red(l.status)
  : l.status === "warned" ? c.yellow(l.status)
  : l.status === "ok" ? c.green(l.status)
  : c.dim(l.status);

function printPlan(plan: RestockPlan) {
  console.log(`\n${c.bold("Plan")} for ${plan.vendor.name}: lead time ${plan.vendor.lead_time_days}d + coverage ${plan.coverage_days}d, growth ×${plan.growth_factor}` +
    (plan.vendor.minimum_order_quantity ? `, MOQ ${plan.vendor.minimum_order_quantity}` : ""));
  console.log(c.dim("need = ceil(velocity × growth × target_days) − on_hand − in_transit → round up to case pack → MOQ"));
  table(
    ["SKU", "vel/day", "14d/day", "on hand", "in transit", "target d", "target u", "need", "case", "qty", "status", "flags"],
    plan.lines.map((l) => [
      l.sku,
      l.daily_velocity.toFixed(2),
      l.rate_14d.toFixed(2),
      String(l.on_hand),
      String(l.in_transit),
      String(l.target_days),
      String(l.target_units),
      String(l.raw_need),
      String(l.units_per_case),
      l.qty ? c.bold(String(l.qty)) : "0",
      statusColor(l),
      l.flags.join(", "),
    ]),
  );
  const notes = plan.lines.filter((l) => l.notes.length);
  if (notes.length) {
    console.log("");
    for (const l of notes) console.log(`  ${l.sku}: ${l.notes.join(" ")}`);
  }
}

function printApproval(i: Extract<AgentInterrupt, { kind: "approve" }>) {
  printPlan(i.plan);
  const p = i.preview;
  const mins = Math.round((new Date(p.expires_at).getTime() - Date.now()) / 60000);
  console.log(`\n${c.bold("Preview")} ${c.cyan(p.preview_id)}  hash ${p.hash.slice(0, 12)}…  expires ${p.expires_at} (${mins} min)`);
  table(
    ["SKU", "qty", "unit cost", "line cost", "stock before → after", "days of cover after", "flags"],
    p.lines.map((l) => [
      l.sku,
      String(l.qty),
      l.unit_cost === null ? c.red("missing") : `$${l.unit_cost.toFixed(2)}`,
      l.line_cost === null ? "-" : `$${l.line_cost.toFixed(2)}`,
      `${l.stock_before} → ${l.stock_after}`,
      l.days_of_cover_after === null ? "-" : String(l.days_of_cover_after),
      l.flags.join(", "),
    ]),
  );
  console.log(c.bold(`Total: $${p.total.toFixed(2)}`) + (p.confirmable ? "" : c.red(`  NOT CONFIRMABLE: ${p.blocked_reasons.join("; ")}`)));
  const label = i.summary_source === "model" ? "Claude" : i.summary_source === "replay" ? "Claude (recorded)" : "template, no model";
  console.log(`\n${c.bold("Summary")} ${c.dim(`(${label}; it cannot change quantities)`)}\n${i.summary}\n`);
}

function printEnd(s: AgentStateT, auditFile: string) {
  if (!s.preview) {
    if (s.plan) printPlan(s.plan);
    console.log(`\n${s.summary}\n\n${c.bold("Nothing to order.")} No preview was made and nothing was written.`);
    return;
  }
  const r = s.result;
  if (!r) return;
  if (r.action === "created") {
    console.log(c.green(`\n✔ Created ${r.purchase!.purchase_number} (${r.purchase!.id}) · ${r.purchase!.status} · $${r.purchase!.total}`));
  } else if (r.action === "rejected") {
    console.log(c.yellow("\n✘ Rejected. No purchase order was written."));
  } else {
    console.log(c.red(`\n✘ Server refused the write: ${r.refusal?.reason} — ${r.refusal?.message}`));
  }
  if (s.verification) {
    const v = s.verification;
    console.log(v.ok
      ? c.green(`✔ Verified: get_inventory shows ${v.checked.map((x) => `${x.sku} ${x.actual_in_transit}`).join(", ")} in transit.`)
      : c.red(`✘ Verification mismatch (not retried): ${v.mismatches.join("; ")}`));
  }
  if (existsSync(auditFile)) {
    const lastLine = readFileSync(auditFile, "utf8").trim().split("\n").at(-1);
    console.log(`\n${c.bold("Audit")} ${c.dim(auditFile)}\n${lastLine}`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.request) {
    console.error('Usage: npm run agent -- "restock Vendor A for 6 weeks" [--approved-by NAME] [--yes | --no]');
    process.exit(2);
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const auditFile = resolve(root, process.env.AUDIT_LOG ?? "audit.jsonl");
  const llm = createLlmSteps();
  const mcp = await connectMcp({ kind: "stdio", caller: "restock-agent", auditLog: auditFile });
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const graph = buildGraph({ mcp, llm });
  const thread = randomUUID();

  try {
    console.log(`${c.bold("Request")} "${args.request}"  ${c.dim(`(LLM_MODE=${llm.mode}, thread ${thread.slice(0, 8)})`)}`);
    let step = await runUntilPause(graph, thread, { request: args.request, approved_by: args.approvedBy });
    while (step.interrupt) {
      const i = step.interrupt;
      let resume;
      if (i.kind === "clarify_vendor") {
        console.log(`\n${i.question}`);
        i.options.forEach((v, n) => console.log(`  ${n + 1}. ${v.name} (${v.legal_business_name})${v.active ? "" : " [inactive]"}`));
        const pick = Number(await rl.question("Number: ")) - 1;
        resume = { vendor_id: i.options[pick]?.id ?? "" };
      } else {
        printApproval(i);
        let decision = args.auto;
        if (!decision) {
          const a = (await rl.question(`Approve this purchase order as ${c.bold(args.approvedBy)}? [y/N] `)).trim().toLowerCase();
          decision = a === "y" || a === "yes" ? "approve" : "reject";
        } else {
          console.log(`Auto-${decision} (--${decision === "approve" ? "yes" : "no"})`);
        }
        resume = { decision, approved_by: args.approvedBy };
      }
      step = await runUntilPause(graph, thread, new Command({ resume }));
    }
    const s = step.state;
    if (s.vendor_id) {
      const v = s.vendors.find((x) => x.id === s.vendor_id);
      console.log(c.dim(`Parsed: vendor ${v?.name}, coverage ${s.coverage_days}d, growth ×${s.growth_factor}`));
    }
    printEnd(s, auditFile);
  } finally {
    rl.close();
    await mcp.close();
  }
}

main().catch((err) => {
  console.error(c.red(err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
