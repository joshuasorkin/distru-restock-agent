// Records real Claude answers for the preset requests into fixtures/replay.json.
// Run once with an API key:  npx tsx scripts/record-replay.ts
// Each preset runs against a fresh MCP server (fresh fixture), so the recorded inputs match
// what a visitor's fresh sandbox produces on the public demo.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config as loadEnv } from "dotenv";
import { buildGraph, Command, runUntilPause } from "../src/agent/graph.js";
import { createLlmSteps } from "../src/agent/llm.js";
import { connectMcp } from "../src/agent/mcp.js";
import { PRESETS } from "../src/agent/presets.js";

loadEnv({ quiet: true });
const llm = createLlmSteps("record");
const auditLog = join(mkdtempSync(join(tmpdir(), "record-")), "audit.jsonl");

for (const [n, preset] of PRESETS.entries()) {
  const mcp = await connectMcp({ kind: "stdio", caller: "record-replay", auditLog });
  try {
    const graph = buildGraph({ mcp, llm });
    const thread = `record-${n}`;
    let step = await runUntilPause(graph, thread, { request: preset.request, approved_by: "recorder" });
    if (step.interrupt?.kind === "clarify_vendor") throw new Error(`"${preset.request}" was ambiguous; rephrase the preset.`);
    if (step.interrupt?.kind === "approve") {
      // Retire the preview; nothing is written.
      step = await runUntilPause(graph, thread, new Command({ resume: { decision: "reject", approved_by: "recorder" } }));
    }
    const s = step.state;
    console.log(`✔ ${preset.request}\n  → vendor ${s.vendors.find((v) => v.id === s.vendor_id)?.name}, coverage ${s.coverage_days}d, growth ×${s.growth_factor}\n  → ${s.summary.split("\n")[0]}`);
  } finally {
    await mcp.close();
  }
}
console.log("wrote fixtures/replay.json");
