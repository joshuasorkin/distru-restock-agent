# Restock Agent for Distru

A LangGraph agent that drafts purchase orders through an MCP server over Distru-shaped data, and writes nothing without a person's approval. Distru's AI Order Agent covers the selling side; this covers buying: what to reorder, from whom, and how much.

**Live demo:** https://distru-restock-agent.fly.dev (the page, plus the hosted MCP endpoint at `https://distru-restock-agent.fly.dev/mcp`)
**2-minute walkthrough:** _video link to come_

## Design principle: code decides, the model explains

Reorder quantities come from a deterministic formula in [`src/planner/reorder.ts`](src/planner/reorder.ts). The model does exactly two things: it turns a request like "restock Vendor A for 6 weeks, we expect 20% growth" into parameters, and it explains the draft in plain English. It never sets or changes a quantity, and nothing it returns is trusted without a check (vendor ids are matched against the real list, numbers are range-checked).

## Guardrails

These are enforced in the MCP server's code ([`src/mcp/server.ts`](src/mcp/server.ts), [`src/mcp/previews.ts`](src/mcp/previews.ts)), not in prompts, so they hold for every client: the LangGraph agent, Claude Code, Claude Desktop, or anyone calling the endpoint directly.

1. `create_purchase_order` accepts only a `preview_id` the server issued. It has no parameter for order lines.
2. Each preview is stored with a sha256 hash of its lines, inputs and the stock it saw. If on-hand, in-transit or cost changed since, or the preview is over 10 minutes old, the write is refused and a fresh preview is required.
3. A preview containing a blocked line (`MISSING_COST`, `INACTIVE_VENDOR`) cannot be confirmed.
4. Each preview can be used once, whether it was confirmed or rejected.
5. Every preview, write and refusal appends one line to the audit log: timestamp, tool, caller, preview id, hash, outcome.

The demo page has a **Try to break it** panel that sends a made-up id, order lines without a preview, a stale preview, an expired preview and a reused preview to the real tool, and shows each refusal.

## Architecture

```text
Terminal user ──▶ LangGraph agent ──(MCP client, stdio)──┐
Web demo page ──▶ LangGraph agent ──(MCP client, HTTP)───┤
                                                        ▼
Claude Desktop / Claude Code ──(MCP, stdio or HTTP)──▶ MCP server ──▶ Distru client ──▶ fixtures/distru.json
                                                        │
                                                        └──▶ audit log (audit.jsonl / stdout)
```

The agent ([`src/agent/graph.ts`](src/agent/graph.ts)) never imports the Distru client; MCP tools are its only way to touch data.

| Node | Kind | Does |
| --- | --- | --- |
| `parse_request` | LLM | request → vendor, coverage days, growth factor (structured output) |
| `clarify_vendor` | human | only if the vendor is ambiguous: `interrupt()` and ask |
| `plan_restock` | code | `plan_restock` tool |
| `preview_order` | code | `preview_purchase_order` with the non-blocked lines |
| `explain` | LLM | plain-English summary; cannot change quantities |
| `approve` | human | `interrupt()` with the preview; resume with `Command({ resume })` |
| `write` | code | approve → `create_purchase_order`; reject → `reject_preview` |
| `verify` | code | `get_inventory`, confirm the PO shows as in transit; report, never retry |

MCP tools: `list_vendors`, `get_inventory`, `get_sales_velocity`, `plan_restock` (read), `preview_purchase_order` (dry run), `create_purchase_order` (write), and `reject_preview`, which retires a rejected preview so the rejection is audited by the server too.

## Reorder formula

```text
daily_velocity = units sold in the last 60 days / 60
target_days    = vendor lead_time_days + coverage_days (default 30)
need           = ceil(daily_velocity × growth_factor × target_days) − on_hand − in_transit
qty            = max(0, need), rounded up to the case pack
if 0 < qty < vendor MOQ: raise qty to MOQ and flag MOQ_APPLIED
```

| Flag | Rule | Effect |
| --- | --- | --- |
| `NO_SALES_HISTORY` | 0 units sold in 60 days | excluded, shown for review |
| `SALES_SPIKE` | 14-day rate > 2× 60-day rate | kept, warned |
| `MISSING_COST` | unit cost null | blocked |
| `INACTIVE_VENDOR` | vendor inactive | blocked |
| `MOQ_APPLIED` | qty raised to MOQ | kept, warned |
| `LARGE_ORDER` | qty > 3× last PO qty for the SKU | kept, warned |

## Quick start

Node 22+ (`nvm use` reads `.nvmrc`).

```bash
npm install
cp .env.example .env          # add ANTHROPIC_API_KEY for live mode
npm run agent -- "restock Vendor A for 6 weeks"          # pauses for approval
npm run agent -- "restock Vendor B, we expect 20% growth" --yes --approved-by Jo
LLM_MODE=replay npm run agent -- "restock Vendor A for 6 weeks"   # no API key needed
npm run web                    # demo page + MCP endpoint on http://localhost:8080
npm test                       # formula cases + guardrail refusals
npm run build                  # TypeScript strict
```

### Use it from Claude

Local, over stdio:

```bash
claude mcp add distru-restock -- npx tsx /path/to/distru-restock-agent/src/mcp/server.ts
```

Claude Desktop (`claude_desktop_config.json`):

```json
{ "mcpServers": { "distru-restock": { "command": "npx", "args": ["tsx", "/path/to/distru-restock-agent/src/mcp/server.ts"] } } }
```

Hosted, over HTTP: `claude mcp add --transport http distru-restock https://distru-restock-agent.fly.dev/mcp`, or add `https://distru-restock-agent.fly.dev/mcp` as a custom connector in Claude. Then ask "what should I reorder from Vendor A?". Claude gets a preview, and creating the PO needs its `preview_id`.

## Fixture data, shaped like Distru's API

Distru enables API access per customer account, so this runs on a fixture ([`fixtures/distru.json`](fixtures/distru.json), built by [`scripts/build-fixture.ts`](scripts/build-fixture.ts)). Types in [`src/distru/types.ts`](src/distru/types.ts) mirror Distru's public OpenAPI spec (`Company`, `Product`, `Inventory`, `Order`, `Purchase`, `PurchaseItemRequest`, `StockAdjustment`), including its decimal strings and `SCREAMING_CASE` statuses. `LiveDistruClient` is a stub that refuses to run.

The fixture seeds each case on purpose: an out-of-stock product, one with no sales, a 14-day spike, a missing unit cost, an inactive vendor, a healthy product that needs no reorder, an MOQ bump, a large order, and an open PO in transit.

**Fields I had to invent** (not in Distru's API): on the vendor `Company`, `lead_time_days`, `minimum_order_quantity`, `default_units_per_case` and `active`; on the fixture, `as_of` (a fixed "today" so the demo is deterministic); on `Purchase`, `approved_by` and `preview_id`.

## Replay mode (how the public demo runs)

The public site runs with `LLM_MODE=replay`. The two model steps answer from [`fixtures/replay.json`](fixtures/replay.json), recorded from real `claude-sonnet-5-5` runs of the four preset requests ([`scripts/record-replay.ts`](scripts/record-replay.ts)). Planning, previews, the guardrails, writes and the audit log all run live. Each visitor and each MCP connection gets its own in-memory sandbox, starting from the seeded data. In replay mode only the preset requests are accepted, and the page labels every summary as replayed. The site holds no API key.

## What's next

- A live `DistruClient` over `https://app.distru.com/public/v1/` (`POST /purchases` as `DRAFT`), with pagination and rate-limit handling
- An eval suite: request-parsing accuracy and summary faithfulness (does every number in the summary match the preview?)
- An approval web page for the buyer, linked from Slack or email, instead of the terminal
- Undo: cancel a PO created by the agent within a short window
