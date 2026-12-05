// LangGraph restock agent. It reaches data only through MCP tools (never src/distru).
//
// parse_request (LLM) → [clarify_vendor (human)] → plan_restock (code) → preview_order (code)
//   → explain (LLM) → approve (human) → write (code) → verify (code)
import { Annotation, Command, END, interrupt, MemorySaver, START, StateGraph } from "@langchain/langgraph";
import type { BaseCheckpointSaver } from "@langchain/langgraph";
import type { RestockPlan, PlanLine } from "../planner/reorder.js";
import type { PreviewLine } from "../mcp/previews.js";
import type { AuditEntry } from "../audit/log.js";
import type { ExplainInput, LlmSteps, VendorOption } from "./llm.js";
import { ToolRefusal, type McpTools } from "./mcp.js";

export interface PreviewResult {
  preview_id: string;
  hash: string;
  expires_at: string;
  vendor: { id: string; name: string };
  lines: PreviewLine[];
  total: number;
  confirmable: boolean;
  blocked_reasons: string[];
}

export interface WriteResult {
  ok: boolean;
  action: "created" | "rejected" | "refused";
  purchase?: { id: string; purchase_number: string; status: string; total: string; items: { sku: string; quantity: number }[] };
  refusal?: { reason?: string; message?: string };
  audit?: AuditEntry;
}

export interface Verification {
  ok: boolean;
  checked: { sku: string; expected_in_transit: number; actual_in_transit: number }[];
  mismatches: string[];
}

export type Decision = "approve" | "reject";

/** What the graph pauses with. The caller shows it and resumes with a matching answer. */
export type AgentInterrupt =
  | { kind: "clarify_vendor"; question: string; options: VendorOption[] }
  | { kind: "approve"; preview: PreviewResult; summary: string; summary_source: string; plan: RestockPlan };

export type ResumeValue = { vendor_id: string } | { decision: Decision; approved_by?: string };

const last = <T>(init: T) => Annotation<T>({ reducer: (_a, b) => b, default: () => init });

export const AgentState = Annotation.Root({
  request: last<string>(""),
  approved_by: last<string>("unknown"),
  vendors: last<VendorOption[]>([]),
  vendor_id: last<string | null>(null),
  vendor_candidates: last<string[]>([]),
  growth_factor: last<number>(1),
  coverage_days: last<number>(30),
  plan: last<RestockPlan | null>(null),
  preview: last<PreviewResult | null>(null),
  summary: last<string>(""),
  summary_source: last<string>(""),
  decision: last<Decision | null>(null),
  result: last<WriteResult | null>(null),
  verification: last<Verification | null>(null),
});
export type AgentStateT = typeof AgentState.State;

const orderable = (l: PlanLine) => l.status === "ok" || l.status === "warned";

export function buildGraph(deps: { mcp: McpTools; llm: LlmSteps; checkpointer?: BaseCheckpointSaver }) {
  const { mcp, llm } = deps;

  async function parse_request(s: AgentStateT): Promise<Partial<AgentStateT>> {
    const { vendors: raw } = await mcp.call<{ vendors: (VendorOption & Record<string, unknown>)[] }>("list_vendors");
    const vendors = raw.map((v) => ({ id: v.id, name: v.name, legal_business_name: v.legal_business_name, active: v.active }));
    const parsed = await llm.parseRequest(s.request, vendors);
    // Trust nothing the model returns without checking it.
    const known = new Set(vendors.map((v) => v.id));
    const vendor_id = parsed.vendor_id && known.has(parsed.vendor_id) ? parsed.vendor_id : null;
    const coverage = parsed.coverage_days;
    const growth = parsed.growth_factor;
    return {
      vendors,
      vendor_id,
      vendor_candidates: parsed.candidate_vendor_ids.filter((id) => known.has(id)),
      coverage_days: coverage !== null && coverage >= 0 && coverage <= 365 ? coverage : 30,
      growth_factor: growth !== null && growth >= 0.1 && growth <= 5 ? growth : 1,
    };
  }

  function clarify_vendor(s: AgentStateT): Partial<AgentStateT> {
    const options = s.vendor_candidates.length
      ? s.vendors.filter((v) => s.vendor_candidates.includes(v.id))
      : s.vendors;
    const answer = interrupt<AgentInterrupt, ResumeValue>({
      kind: "clarify_vendor",
      question: "Which vendor should I restock?",
      options,
    });
    const id = "vendor_id" in answer ? answer.vendor_id : null;
    if (!id || !s.vendors.some((v) => v.id === id)) throw new Error("No valid vendor chosen.");
    return { vendor_id: id };
  }

  async function plan(s: AgentStateT): Promise<Partial<AgentStateT>> {
    const plan = await mcp.call<RestockPlan>("plan_restock", {
      vendor_id: s.vendor_id,
      growth_factor: s.growth_factor,
      coverage_days: s.coverage_days,
    });
    return { plan };
  }

  async function preview(s: AgentStateT): Promise<Partial<AgentStateT>> {
    const lines = s.plan!.lines.filter(orderable).map((l) => ({ sku: l.sku, qty: l.qty }));
    const preview = await mcp.call<PreviewResult>("preview_purchase_order", { vendor_id: s.vendor_id, lines });
    return { preview };
  }

  async function explain(s: AgentStateT): Promise<Partial<AgentStateT>> {
    const p = s.plan!;
    const input: ExplainInput = {
      request: s.request,
      vendor: p.vendor.name,
      lead_time_days: p.vendor.lead_time_days,
      coverage_days: p.coverage_days,
      target_days: p.vendor.lead_time_days + p.coverage_days,
      growth_factor: p.growth_factor,
      minimum_order_quantity: p.vendor.minimum_order_quantity,
      ordered: (s.preview?.lines ?? []).map((l) => ({
        sku: l.sku,
        name: l.name,
        qty: l.qty,
        unit_cost: l.unit_cost,
        line_cost: l.line_cost,
        stock_before: l.stock_before,
        stock_after: l.stock_after,
        days_of_cover_after: l.days_of_cover_after,
        flags: l.flags,
        notes: l.notes,
      })),
      not_ordered: p.lines
        .filter((l) => !orderable(l))
        .map((l) => ({ sku: l.sku, name: l.name, status: l.status, flags: l.flags, notes: l.notes })),
      total: s.preview?.total ?? null,
    };
    const { text, source } = await llm.explain(input);
    return { summary: text, summary_source: source };
  }

  function approve(s: AgentStateT): Partial<AgentStateT> {
    const answer = interrupt<AgentInterrupt, ResumeValue>({
      kind: "approve",
      preview: s.preview!,
      summary: s.summary,
      summary_source: s.summary_source,
      plan: s.plan!,
    });
    const decision = "decision" in answer && answer.decision === "approve" ? "approve" : "reject";
    return {
      decision,
      ...("approved_by" in answer && answer.approved_by ? { approved_by: answer.approved_by } : {}),
    };
  }

  async function write(s: AgentStateT): Promise<Partial<AgentStateT>> {
    const preview_id = s.preview!.preview_id;
    try {
      if (s.decision === "approve") {
        const r = await mcp.call<{ purchase: WriteResult["purchase"]; audit: AuditEntry }>("create_purchase_order", {
          preview_id,
          approved_by: s.approved_by,
        });
        return { result: { ok: true, action: "created", purchase: r.purchase!, audit: r.audit } };
      }
      const r = await mcp.call<{ audit: AuditEntry }>("reject_preview", { preview_id, rejected_by: s.approved_by });
      return { result: { ok: true, action: "rejected", audit: r.audit } };
    } catch (err) {
      if (err instanceof ToolRefusal) {
        const { reason, message, audit } = err.data as { reason?: string; message?: string; audit?: AuditEntry };
        return {
          result: {
            ok: false,
            action: "refused",
            refusal: { ...(reason ? { reason } : {}), ...(message ? { message } : {}) },
            ...(audit ? { audit } : {}),
          },
        };
      }
      throw err;
    }
  }

  async function verify(s: AgentStateT): Promise<Partial<AgentStateT>> {
    const inv = await mcp.call<{ products: { sku: string; in_transit: number }[] }>("get_inventory", {
      vendor_id: s.vendor_id,
    });
    const checked = s.preview!.lines.map((l) => ({
      sku: l.sku,
      expected_in_transit: l.in_transit_after,
      actual_in_transit: inv.products.find((p) => p.sku === l.sku)?.in_transit ?? -1,
    }));
    const mismatches = checked
      .filter((c) => c.actual_in_transit !== c.expected_in_transit)
      .map((c) => `${c.sku}: expected ${c.expected_in_transit} in transit, found ${c.actual_in_transit}`);
    // Report only. Never retry a write.
    return { verification: { ok: mismatches.length === 0, checked, mismatches } };
  }

  return new StateGraph(AgentState)
    .addNode("parse_request", parse_request)
    .addNode("clarify_vendor", clarify_vendor)
    .addNode("plan_restock", plan)
    .addNode("preview_order", preview)
    .addNode("explain", explain)
    .addNode("approve", approve)
    .addNode("write", write)
    .addNode("verify", verify)
    .addEdge(START, "parse_request")
    .addConditionalEdges("parse_request", (s) => (s.vendor_id ? "plan_restock" : "clarify_vendor"), ["plan_restock", "clarify_vendor"])
    .addEdge("clarify_vendor", "plan_restock")
    .addConditionalEdges("plan_restock", (s) => (s.plan!.lines.some(orderable) ? "preview_order" : "explain"), ["preview_order", "explain"])
    .addEdge("preview_order", "explain")
    .addConditionalEdges("explain", (s) => (s.preview ? "approve" : END), ["approve", END])
    .addEdge("approve", "write")
    .addConditionalEdges("write", (s) => (s.result?.action === "created" ? "verify" : END), ["verify", END])
    .addEdge("verify", END)
    .compile({ checkpointer: deps.checkpointer ?? new MemorySaver() });
}

export type RestockGraph = ReturnType<typeof buildGraph>;

export interface RunStep {
  state: AgentStateT;
  interrupt: AgentInterrupt | null;
}

/** Run (or resume) a thread until it pauses or finishes. */
export async function runUntilPause(
  graph: RestockGraph,
  threadId: string,
  input: { request: string; approved_by: string } | Command,
): Promise<RunStep> {
  const config = { configurable: { thread_id: threadId } };
  await graph.invoke(input as any, config);
  const snap = await graph.getState(config);
  const pending = snap.tasks.flatMap((t) => t.interrupts ?? []);
  return {
    state: snap.values as AgentStateT,
    interrupt: pending.length ? (pending[0]!.value as AgentInterrupt) : null,
  };
}

export { Command };
