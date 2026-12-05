# PRD: Restock Agent demo for Distru

Dec 5, 2026 · @Joshua

Restock Agent is a one-evening TypeScript demo: an MCP server over a fake Distru API plus a LangGraph agent that drafts purchase orders and writes nothing without a person's approval. Hand this whole doc to Claude Code as the spec.

## Goal and scope

The demo is a portfolio piece for Distru's Senior AI Product Engineer application. It must show three things a reviewer can verify in 2 minutes: a working MCP server, a working LangGraph agent with a human approval pause, and deterministic code-level guardrails on every write.

**Design principle:** code decides, the model explains. Reorder quantities come from a deterministic formula; the LLM only reads the request, summarizes the draft PO and explains flags. No write is possible without a preview the server itself generated.

**In scope (evening 1, about 4 hours):**

- Fake Distru data in a JSON fixture, behind a client with the same shape a live client would have
- MCP server (stdio) with read tools and one guarded write tool
- LangGraph agent that uses the MCP server as its only way to touch data
- Terminal approval flow, append-only audit log
- Works from Claude Desktop or Claude Code as well as from the agent
- README with a guardrails section

**Stretch (only if time is left):** 5 scenario tests with Vitest.

**Out of scope:** live Distru API calls, a web UI, a database, auth, undo, deployment, Metrc or any compliance writes.

## Architecture and repo layout

One guarded write path serves both clients: the LangGraph agent and Claude both reach data only through the MCP server, and the MCP server reaches data only through the Distru client.

```text
Terminal user ──▶ LangGraph agent ──(MCP client, stdio)──┐
                                                        ▼
Claude Desktop / Claude Code ──(MCP, stdio)──▶  MCP server  ──▶ Distru client ──▶ fixtures/distru.json
                                                        │
                                                        └──▶ audit.jsonl
```

**Stack:** Node 22+, TypeScript (strict), `@modelcontextprotocol/sdk`, `@langchain/langgraph`, `@langchain/mcp-adapters`, `@langchain/anthropic`, `zod`, `tsx` to run, Vitest for the stretch tests. Use the current versions and follow each package's current docs rather than memory.

```text
restock-agent/
  src/
    distru/client.ts      # DistruClient interface + FixtureDistruClient (LiveDistruClient stub that throws "not enabled")
    distru/types.ts       # Product, InventoryItem, SalesOrder, PurchaseOrder, Vendor
    planner/reorder.ts    # pure reorder formula, no I/O
    mcp/server.ts         # MCP server entry (stdio)
    mcp/previews.ts       # preview store: id, hash, expiry
    audit/log.ts          # append-only JSONL writer
    agent/graph.ts        # LangGraph StateGraph
    agent/cli.ts          # terminal entry: npm run agent -- "restock Vendor A"
  fixtures/distru.json
  tests/                  # stretch
  README.md
```

**Scripts:** `npm run mcp` (start server), `npm run agent -- "<request>"`, `npm test`. Config via `.env`: `ANTHROPIC_API_KEY`, `MODEL` (default to a current Claude Sonnet model), `DISTRU_MODE=fixture`.

## Fake Distru data and reorder formula

Distru only enables its API for customer accounts, so the demo runs on a fixture. Before starting, download `openapi.json` and `llms.txt` from [apidocs.distru.dev](https://apidocs.distru.dev) into `docs/distru/`. Claude Code should read them and mirror Distru's resource and field names in `types.ts` and the fixture wherever they exist, and note in the README any field it had to invent.

**Fixture contents (`fixtures/distru.json`):**

- 2 vendors: one with a 21-day lead time and a case pack, one with a 45-day lead time, a minimum order quantity, and `active: true`; plus a third, inactive vendor with one product
- 10 products, each with SKU, name, vendor, unit cost, case pack
- On-hand inventory per product
- 60 days of sales-order lines with dates and quantities
- 1 open purchase order still in transit for 2 of the products

Seed the fixture so these cases exist on purpose: one product already out of stock, one with no sales history, one whose last 14 days sell more than twice its 60-day rate, one with a missing unit cost, one from the inactive vendor, one healthy product that needs no reorder.

**Reorder formula (`planner/reorder.ts`, pure function):**

```text
daily_velocity = units sold in the last 60 days / 60
target_days    = vendor lead_time_days + coverage_days (default 30)
need           = ceil(daily_velocity × growth_factor × target_days) − on_hand − in_transit
qty            = max(0, need), rounded up to the vendor case pack
if 0 < qty < vendor MOQ: raise qty to MOQ and add flag MOQ_APPLIED
```

`growth_factor` defaults to 1.0 and is an input. Every line returns the numbers behind it (velocity, on hand, in transit, target days) so the preview can show its math.

**Flags:**

| Flag | Rule | Effect |
| --- | --- | --- |
| `NO_SALES_HISTORY` | 0 units sold in 60 days | line excluded, shown for review |
| `SALES_SPIKE` | 14-day rate > 2× 60-day rate | line kept, warned |
| `MISSING_COST` | unit cost null | line blocked |
| `INACTIVE_VENDOR` | vendor inactive | line blocked |
| `MOQ_APPLIED` | qty raised to MOQ | line kept, warned |
| `LARGE_ORDER` | qty > 3× the last PO quantity for that SKU | line kept, warned |

## MCP server tools

The server exposes four read tools, a dry-run preview and one write. Every tool has a zod input schema and a one-line description written for a model, and returns JSON text.

| Tool | Kind | Input | Returns |
| --- | --- | --- | --- |
| `list_vendors` | read | none | id, name, lead time, case pack, MOQ, active |
| `get_inventory` | read | optional `vendor_id` | per product: SKU, name, on hand, in transit, unit cost |
| `get_sales_velocity` | read | optional `vendor_id`, `window_days` (default 60) | per product: units sold, daily rate, 14-day rate |
| `plan_restock` | read | `vendor_id`, optional `growth_factor`, `coverage_days` | proposed PO lines with math and flags (calls `reorder.ts`; writes nothing) |
| `preview_purchase_order` | dry run | `vendor_id`, `lines[]` (SKU, qty) | `preview_id`, before → after stock per SKU, line costs, total, flags, `expires_at` |
| `create_purchase_order` | write | `preview_id`, `approved_by` | created PO id, or a refusal with a reason |

**Write rules, enforced in server code, not in prompts:**

1. `create_purchase_order` accepts only a `preview_id` the server issued. It never accepts lines directly.
2. The server stores each preview with a hash of its lines and inputs. If the underlying inventory changed since the preview, or the preview is over 10 minutes old, the write is refused and a fresh preview is required.
3. A preview containing any blocked line (`MISSING_COST`, `INACTIVE_VENDOR`) cannot be confirmed.
4. Each preview can be used once.
5. Every preview, write and refusal appends one line to `audit.jsonl`: timestamp, tool, caller, preview id, hash, outcome.
6. The fixture client writes the created PO back into an in-memory copy (and optionally `fixtures/state.json`) so a follow-up `get_inventory` shows it as in transit.

## LangGraph agent

The agent is a `StateGraph` that connects to the MCP server through `@langchain/mcp-adapters` over stdio. It never imports the Distru client directly.

**State:** `request` (user text), `vendor_id`, `growth_factor`, `coverage_days`, `plan` (lines + flags), `preview` (id, diff, total), `decision` (approve or reject), `result`, `summary`.

**Nodes, in order:**

1. **parse\_request** (LLM): turn text such as "restock Vendor A for 6 weeks, we expect 20% growth" into `vendor_id`, `coverage_days` and `growth_factor`, using `list_vendors` to resolve names. Structured output with zod. If the vendor is ambiguous, ask in the terminal.
2. **plan** (code): call `plan_restock`. No LLM.
3. **preview** (code): call `preview_purchase_order` with the non-blocked lines.
4. **explain** (LLM): write a short plain-English summary of the preview: what is being ordered, why, total cost, and each flag in one line. It may not change quantities.
5. **approve** (human): call LangGraph `interrupt()` with the preview and summary. The CLI prints a table and asks approve / reject. Resume with `Command({ resume })`. Use a checkpointer (`MemorySaver`) and a thread id so the pause and resume work.
6. **write** (code): only on approve, call `create_purchase_order` with the `preview_id` and `approved_by` (from `$USER` or a CLI flag). On reject, skip to the end.
7. **verify** (code): call `get_inventory` and confirm the PO quantities now show as in transit. Report a mismatch; do not retry.

**CLI output** should make the guardrails visible: print the math per line, the flags, the preview id and expiry, and after the write, the audit log line.

## Done when

- [ ] `npm run agent -- "restock Vendor A for 6 weeks"` prints a plan with math and flags, pauses for approval, and on approve creates a PO and logs it.
- [ ] Rejecting writes nothing except a `rejected` line in the audit log.
- [ ] The blocked products (missing cost, inactive vendor) never reach a confirmable preview.
- [ ] Calling `create_purchase_order` with a made-up, expired, reused or stale `preview_id` is refused.
- [ ] The MCP server works from Claude Desktop or Claude Code: asking "what should I reorder from Vendor A?" returns a preview, and creating the PO needs the preview id.
- [ ] `npm run build` passes with TypeScript strict mode.
- [ ] Stretch: Vitest covers the formula for the 6 seeded cases and the 4 refusal cases.

## README

One page: what it is and why (2 sentences, mention Distru's AI Order Agent covers selling and this covers buying), a 2-minute demo GIF or video link, quick start, the architecture sketch, a **Guardrails** section listing the 5 write rules and the "code decides, the model explains" principle, a note that it runs on fixture data shaped like Distru's public API because API access is enabled per customer account, and what would come next (live client, eval suite, approval web page, undo).

## Instructions for Claude Code

Work in this order and commit after each: types and fixture, reorder formula (with a quick test), MCP server, LangGraph agent, CLI, README. Check current docs for `@modelcontextprotocol/sdk`, `@langchain/langgraph` and `@langchain/mcp-adapters` before writing code that uses them. Keep it small; skip anything marked out of scope.

## Open decisions

- Repo name and whether it is public from the start (recommended: public, named `distru-restock-agent`).
- Which Claude model the agent uses (recommended: a current Sonnet, for cost).
- Whether to demo through Claude Desktop or Claude Code in the recording.
