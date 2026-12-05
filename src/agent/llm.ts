// The only two places a model is used. Code decides; the model reads the request and explains.
//
// LLM_MODE=live    call Claude
// LLM_MODE=record  call Claude and save each answer to fixtures/replay.json
// LLM_MODE=replay  answer from fixtures/replay.json only (no network, no API key)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { ChatAnthropic } from "@langchain/anthropic";
import { z } from "zod";
import { canonical, sha256 } from "../mcp/previews.js";

export type LlmMode = "live" | "record" | "replay";

export interface VendorOption {
  id: string;
  name: string;
  legal_business_name: string;
  active: boolean;
}

export const ParsedRequestSchema = z.object({
  vendor_id: z
    .string()
    .nullable()
    .describe("The id of the one vendor the request clearly means, or null if none or several could match"),
  candidate_vendor_ids: z
    .array(z.string())
    .describe("If ambiguous, the ids of the vendors that could match; otherwise empty"),
  coverage_days: z
    .number()
    .int()
    .nullable()
    .describe("Days of stock to cover after the lead time, if the request says (e.g. '6 weeks' = 42); else null"),
  growth_factor: z
    .number()
    .nullable()
    .describe("Demand multiplier if the request mentions growth or decline (e.g. '20% growth' = 1.2); else null"),
});
export type ParsedRequest = z.infer<typeof ParsedRequestSchema>;

/** What explain() sees. Only stable fields: no preview ids, hashes or timestamps. */
export interface ExplainInput {
  request: string;
  vendor: string;
  lead_time_days: number;
  coverage_days: number;
  /** lead_time_days + coverage_days: the stock each line is sized to last */
  target_days: number;
  growth_factor: number;
  minimum_order_quantity: number | null;
  ordered: {
    sku: string;
    name: string;
    qty: number;
    unit_cost: number | null;
    line_cost: number | null;
    stock_before: number;
    stock_after: number;
    days_of_cover_after: number | null;
    flags: string[];
    notes: string[];
  }[];
  not_ordered: { sku: string; name: string; status: string; flags: string[]; notes: string[] }[];
  total: number | null;
}

export interface LlmSteps {
  readonly mode: LlmMode;
  parseRequest(request: string, vendors: VendorOption[]): Promise<ParsedRequest>;
  explain(input: ExplainInput): Promise<{ text: string; source: "model" | "replay" | "template" }>;
}

const PARSE_SYSTEM = `You turn a buyer's restock request into parameters for a purchasing tool.
Pick the vendor only from the list given; return its id exactly. If the request names no vendor,
or more than one could match, set vendor_id to null and list the candidate ids.
coverage_days: convert durations to days (1 week = 7 days, 1 month = 30 days). null if not stated.
growth_factor: "20% growth" = 1.2, "10% slower" = 0.9. null if not stated.
Never invent quantities.`;

const EXPLAIN_SYSTEM = `You explain a draft purchase order to the buyer who must approve it.
The quantities were computed by a fixed formula and are final: never change, round, or suggest
different quantities, and never recommend approving or rejecting.
Write plain English, no markdown headings, at most 130 words:
1. One sentence: vendor, how many lines and units, and the total cost.
2. One sentence on why: each line is sized to last target_days (the vendor lead time plus the
   coverage days), at the 60-day sales rate times the growth factor.
3. One short line per flagged or left-out product, saying what the flag means for the buyer.`;

const REPLAY_FILE = new URL("../../fixtures/replay.json", import.meta.url);

interface ReplayRecord {
  step: "parse_request" | "explain";
  model: string;
  recorded_at: string;
  input: unknown;
  output: unknown;
}

function loadReplay(): Record<string, ReplayRecord> {
  return existsSync(REPLAY_FILE) ? (JSON.parse(readFileSync(REPLAY_FILE, "utf8")) as Record<string, ReplayRecord>) : {};
}

const keyOf = (step: string, input: unknown) => sha256(canonical({ step, input }));

export function parseInput(request: string, vendors: VendorOption[]) {
  return { request: request.trim().toLowerCase(), vendors };
}

/** Deterministic fallback summary, clearly labelled as not written by a model. */
export function templateSummary(x: ExplainInput): string {
  if (x.ordered.length === 0) {
    return `Nothing can be ordered from ${x.vendor}. ` + x.not_ordered.map((l) => `${l.sku}: ${l.notes.join(" ") || l.status}`).join(" ");
  }
  const units = x.ordered.reduce((t, l) => t + l.qty, 0);
  const lines = [
    `Order ${units} units across ${x.ordered.length} products from ${x.vendor} for $${(x.total ?? 0).toFixed(2)}.`,
    `Each line is sized to last ${x.target_days} days (${x.lead_time_days}-day lead time + ${x.coverage_days} days of coverage) at ${x.growth_factor}× the 60-day sales rate.`,
    ...x.ordered.filter((l) => l.flags.length).map((l) => `${l.sku}: ${l.notes.join(" ")}`),
    ...x.not_ordered.filter((l) => l.flags.length).map((l) => `${l.sku} not ordered: ${l.notes.join(" ")}`),
  ];
  return lines.join("\n");
}

export function createLlmSteps(mode: LlmMode = (process.env.LLM_MODE as LlmMode) || "live"): LlmSteps {
  if (!["live", "record", "replay"].includes(mode)) throw new Error(`unknown LLM_MODE "${mode}"`);
  const modelName = process.env.MODEL || "claude-sonnet-5-5";
  let model: ChatAnthropic | undefined;
  const chat = () => {
    if (!process.env.ANTHROPIC_API_KEY) {
      throw new Error(`LLM_MODE=${mode} needs ANTHROPIC_API_KEY (or use LLM_MODE=replay).`);
    }
    model ??= new ChatAnthropic({ model: modelName, maxTokens: 1024 });
    return model;
  };
  const replay = mode === "replay" ? loadReplay() : {};

  function save(step: ReplayRecord["step"], input: unknown, output: unknown) {
    const all = loadReplay();
    all[keyOf(step, input)] = { step, model: modelName, recorded_at: new Date().toISOString(), input, output };
    writeFileSync(REPLAY_FILE, JSON.stringify(all, null, 2) + "\n");
  }

  return {
    mode,

    async parseRequest(request, vendors) {
      const input = parseInput(request, vendors);
      if (mode === "replay") {
        const hit = replay[keyOf("parse_request", input)];
        if (!hit) {
          throw new Error(
            `Replay mode has no recorded model answer for "${request}". Pick one of the preset requests, or run with LLM_MODE=live.`,
          );
        }
        return ParsedRequestSchema.parse(hit.output);
      }
      const structured = chat().withStructuredOutput(ParsedRequestSchema, { name: "restock_parameters", method: "jsonSchema" });
      const out = await structured.invoke([
        { role: "system", content: PARSE_SYSTEM },
        { role: "user", content: `Vendors:\n${JSON.stringify(vendors, null, 2)}\n\nRequest: ${request}` },
      ]);
      const parsed = ParsedRequestSchema.parse(out);
      if (mode === "record") save("parse_request", input, parsed);
      return parsed;
    },

    async explain(input) {
      if (mode === "replay") {
        const hit = replay[keyOf("explain", input)];
        return hit
          ? { text: String(hit.output), source: "replay" }
          : { text: templateSummary(input), source: "template" };
      }
      const msg = await chat().invoke([
        { role: "system", content: EXPLAIN_SYSTEM },
        { role: "user", content: JSON.stringify(input, null, 2) },
      ]);
      const text = typeof msg.content === "string"
        ? msg.content
        : msg.content.map((c) => ("text" in c && typeof c.text === "string" ? c.text : "")).join("");
      if (mode === "record") save("explain", input, text.trim());
      return { text: text.trim(), source: "model" };
    },
  };
}
