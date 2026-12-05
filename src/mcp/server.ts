import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { config as loadEnv } from "dotenv";
import { z } from "zod";
import { createAuditLog, type AuditLog } from "../audit/log.js";
import { createClient, type DistruClient } from "../distru/client.js";
import {
  assessQty,
  FLAG_RULES,
  planRestock,
  statusFor,
  VELOCITY_WINDOW_DAYS,
} from "../planner/reorder.js";
import { productStats, vendorTerms } from "../planner/stats.js";
import {
  PreviewStore,
  REFUSAL_MESSAGES,
  type InventoryFingerprint,
  type PreviewLine,
  type RefusalReason,
} from "./previews.js";

export interface ServerDeps {
  client: DistruClient;
  previews: PreviewStore;
  audit: AuditLog;
  /** Who is calling, for the audit log. Defaults to the MCP client's own name. */
  caller?: string;
}

const round2 = (x: number) => Math.round(x * 100) / 100;

const json = (data: unknown): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
});

const refusal = (reason: string, message: string, extra: Record<string, unknown> = {}): CallToolResult => ({
  isError: true,
  content: [{ type: "text", text: JSON.stringify({ ok: false, refused: true, reason, message, ...extra }, null, 2) }],
});

export function buildServer(deps: ServerDeps): McpServer {
  const { client, previews, audit } = deps;
  const server = new McpServer(
    { name: "distru-restock", version: "0.1.0" },
    {
      instructions:
        "Restock tools over Distru data (fixture). Quantities come from a deterministic formula; " +
        "do not invent or adjust them. To order: plan_restock → preview_purchase_order (send only lines " +
        "with status ok or warned) → show the preview to the user and get explicit approval → " +
        "create_purchase_order with the preview_id. If the user declines, call reject_preview.",
    },
  );
  const caller = () => deps.caller ?? server.server.getClientVersion()?.name ?? "mcp-client";

  async function findVendor(vendor_id: string) {
    return (await client.listVendors()).find((v) => v.id === vendor_id);
  }

  async function fingerprintFor(vendor_id: string, productIds: string[]): Promise<InventoryFingerprint[]> {
    const stats = await productStats(client, { vendor_id });
    return productIds.map((id) => {
      const s = stats.find((x) => x.product_id === id);
      // A product that disappeared gives a fingerprint that can never match.
      return s
        ? { product_id: id, on_hand: s.on_hand, in_transit: s.in_transit, unit_cost: s.unit_cost }
        : { product_id: id, on_hand: -1, in_transit: -1, unit_cost: null };
    });
  }

  server.registerTool(
    "list_vendors",
    {
      title: "List vendors",
      description: "List the vendors (suppliers) we buy from, with id, lead time, case pack, minimum order quantity and whether they are active. Use it to resolve a vendor name to its id.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      const vendors = await client.listVendors();
      return json({
        vendors: vendors.map((v) => ({
          id: v.id,
          name: v.name,
          legal_business_name: v.legal_business_name,
          lead_time_days: v.lead_time_days,
          case_pack: v.default_units_per_case,
          minimum_order_quantity: v.minimum_order_quantity,
          active: v.active,
        })),
      });
    },
  );

  server.registerTool(
    "get_inventory",
    {
      title: "Get inventory",
      description: "Current stock per product: SKU, name, vendor, units on hand, units in transit on open purchase orders, and unit cost. Optionally filter to one vendor.",
      inputSchema: { vendor_id: z.string().optional().describe("Only products from this vendor id") },
      annotations: { readOnlyHint: true },
    },
    async ({ vendor_id }) => {
      const stats = await productStats(client, vendor_id === undefined ? {} : { vendor_id });
      const purchases = await client.listPurchases();
      const open = purchases.filter((p) => p.status !== "COMPLETED" && p.status !== "DRAFT");
      return json({
        as_of: client.asOf().toISOString(),
        products: stats.map((s) => ({
          product_id: s.product_id,
          sku: s.sku,
          name: s.name,
          vendor_id: s.vendor_id,
          on_hand: s.on_hand,
          in_transit: s.in_transit,
          unit_cost: s.unit_cost,
        })),
        open_purchase_orders: open
          .filter((p) => !vendor_id || p.company.id === vendor_id)
          .map((p) => ({
            id: p.id,
            purchase_number: p.purchase_number,
            vendor: p.company.name,
            status: p.status,
            order_datetime: p.order_datetime,
            total: p.total,
            items: p.items.map((i) => ({ sku: i.product.sku, quantity: Number(i.quantity), received: Number(i.received_quantity) })),
          })),
      });
    },
  );

  server.registerTool(
    "get_sales_velocity",
    {
      title: "Get sales velocity",
      description: "Units sold per product over a window (default 60 days) with the daily rate, plus the last-14-day daily rate to spot spikes. Optionally filter to one vendor.",
      inputSchema: {
        vendor_id: z.string().optional().describe("Only products from this vendor id"),
        window_days: z.number().int().min(1).max(365).optional().describe("Window length in days (default 60)"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ vendor_id, window_days }) => {
      const days = window_days ?? VELOCITY_WINDOW_DAYS;
      const stats = await productStats(client, { ...(vendor_id === undefined ? {} : { vendor_id }), window_days: days });
      return json({
        as_of: client.asOf().toISOString(),
        window_days: days,
        products: stats.map((s) => ({
          sku: s.sku,
          name: s.name,
          vendor_id: s.vendor_id,
          units_sold: s.units_sold_window,
          daily_rate: round2(s.units_sold_window / days),
          units_sold_14d: s.units_sold_14d,
          daily_rate_14d: round2(s.units_sold_14d / 14),
        })),
      });
    },
  );

  server.registerTool(
    "plan_restock",
    {
      title: "Plan a restock",
      description: "Compute proposed purchase order lines for one vendor with a deterministic reorder formula. Returns each line's math (velocity, on hand, in transit, target days, need, qty) and flags. Writes nothing.",
      inputSchema: {
        vendor_id: z.string().describe("Vendor id from list_vendors"),
        growth_factor: z.number().min(0.1).max(5).optional().describe("Expected demand multiplier, e.g. 1.2 for 20% growth (default 1.0)"),
        coverage_days: z.number().int().min(0).max(365).optional().describe("Days of stock to cover after the vendor lead time (default 30; '6 weeks' = 42)"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ vendor_id, growth_factor, coverage_days }) => {
      const vendor = await findVendor(vendor_id);
      if (!vendor) return refusal("unknown_vendor", `No vendor with id ${vendor_id}. Call list_vendors.`);
      const stats = await productStats(client, { vendor_id });
      const plan = planRestock(vendorTerms(vendor), stats, {
        ...(growth_factor === undefined ? {} : { growth_factor }),
        ...(coverage_days === undefined ? {} : { coverage_days }),
      });
      return json({
        as_of: client.asOf().toISOString(),
        formula:
          "need = ceil(daily_velocity × growth_factor × (lead_time_days + coverage_days)) − on_hand − in_transit; qty = max(0, need) rounded up to the case pack; raised to the vendor MOQ if below it",
        ...plan,
        flag_rules: FLAG_RULES,
        next_step: "Call preview_purchase_order with the lines whose status is ok or warned (sku and qty exactly as given).",
      });
    },
  );

  server.registerTool(
    "preview_purchase_order",
    {
      title: "Preview a purchase order (dry run)",
      description: "Dry run of a purchase order for one vendor: re-checks every line, shows stock before and after, line costs, total and flags, and returns a preview_id valid for 10 minutes. Writes nothing. A purchase order can only be created from a preview_id.",
      inputSchema: {
        vendor_id: z.string().describe("Vendor id from list_vendors"),
        lines: z
          .array(z.object({ sku: z.string(), qty: z.number().int().min(1).max(100_000) }))
          .min(1)
          .max(100)
          .describe("SKU and quantity per line, usually the ok/warned lines from plan_restock"),
      },
    },
    async ({ vendor_id, lines }) => {
      const tool = "preview_purchase_order";
      const refuse = (reason: string, message: string) => {
        audit.append({ tool, caller: caller(), preview_id: null, hash: null, outcome: "refused", reason });
        return refusal(reason, message);
      };
      const vendor = await findVendor(vendor_id);
      if (!vendor) return refuse("unknown_vendor", `No vendor with id ${vendor_id}. Call list_vendors.`);

      const skus = lines.map((l) => l.sku);
      const dup = skus.find((s, i) => skus.indexOf(s) !== i);
      if (dup) return refuse("duplicate_sku", `SKU ${dup} appears more than once.`);

      const stats = await productStats(client, { vendor_id });
      const terms = vendorTerms(vendor);
      const out: PreviewLine[] = [];
      for (const req of lines) {
        const s = stats.find((x) => x.sku === req.sku);
        if (!s) return refuse("sku_not_from_vendor", `SKU ${req.sku} is not a product of ${vendor.name}.`);
        const moq = terms.minimum_order_quantity;
        if (moq !== null && req.qty < moq) {
          return refuse("below_moq", `SKU ${req.sku}: qty ${req.qty} is below ${vendor.name}'s minimum of ${moq}.`);
        }
        const { flags, notes } = assessQty(terms, s, req.qty);
        const velocity = s.units_sold_60d / VELOCITY_WINDOW_DAYS;
        const before = s.on_hand + s.in_transit;
        const after = before + req.qty;
        out.push({
          product_id: s.product_id,
          sku: s.sku,
          name: s.name,
          qty: req.qty,
          unit_cost: s.unit_cost,
          line_cost: s.unit_cost === null ? null : round2(req.qty * s.unit_cost),
          on_hand: s.on_hand,
          in_transit_before: s.in_transit,
          in_transit_after: s.in_transit + req.qty,
          stock_before: before,
          stock_after: after,
          daily_velocity: round2(velocity),
          days_of_cover_before: velocity > 0 ? Math.round(before / velocity) : null,
          days_of_cover_after: velocity > 0 ? Math.round(after / velocity) : null,
          flags,
          status: statusFor(flags),
          notes,
        });
      }

      const blocked_reasons = out
        .filter((l) => l.status === "blocked")
        .map((l) => `${l.sku}: ${l.flags.filter((f) => f === "MISSING_COST" || f === "INACTIVE_VENDOR").join(", ")}`);
      const total = round2(out.reduce((t, l) => t + (l.line_cost ?? 0), 0));
      const fingerprint = out.map((l) => ({
        product_id: l.product_id,
        on_hand: l.on_hand,
        in_transit: l.in_transit_before,
        unit_cost: l.unit_cost,
      }));
      const p = previews.create({ vendor_id, vendor_name: vendor.name, lines: out, total, blocked_reasons, fingerprint });
      audit.append({
        tool,
        caller: caller(),
        preview_id: p.preview_id,
        hash: p.hash,
        outcome: "previewed",
        total,
        ...(p.confirmable ? {} : { reason: "not confirmable: blocked lines" }),
      });
      return json({
        preview_id: p.preview_id,
        hash: p.hash,
        expires_at: p.expires_at,
        vendor: { id: vendor.id, name: vendor.name },
        lines: out,
        total,
        confirmable: p.confirmable,
        blocked_reasons,
        next_step: p.confirmable
          ? "Show this preview to the user. Only after they explicitly approve, call create_purchase_order with this preview_id. If they decline, call reject_preview."
          : "This preview cannot be confirmed. Remove the blocked lines and preview again.",
      });
    },
  );

  server.registerTool(
    "create_purchase_order",
    {
      title: "Create a purchase order",
      description: "Create a purchase order from a preview_id that this server issued, after a person approved it. Never accepts lines directly. Refused if the preview is unknown, expired (10 min), already used, has blocked lines, or inventory changed since.",
      inputSchema: {
        preview_id: z.string().describe("preview_id returned by preview_purchase_order"),
        approved_by: z.string().trim().min(1).max(100).describe("Name of the person who approved this order"),
      },
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    async ({ preview_id, approved_by }) => {
      const tool = "create_purchase_order";
      const stored = previews.get(preview_id);
      const current = stored
        ? await fingerprintFor(stored.vendor_id, stored.lines.map((l) => l.product_id))
        : [];
      const r = previews.consume(preview_id, current);
      if (!r.ok) {
        const entry = audit.append({
          tool,
          caller: caller(),
          preview_id,
          hash: r.preview?.hash ?? null,
          outcome: "refused",
          reason: r.reason,
          approved_by,
        });
        return refusal(r.reason, REFUSAL_MESSAGES[r.reason as RefusalReason], { audit: entry });
      }
      const p = r.preview;
      const po = await client.upsertPurchase({
        company_id: p.vendor_id,
        status: "DELIVERING",
        items: p.lines.map((l) => ({ product_id: l.product_id, quantity: l.qty, price: l.unit_cost ?? 0 })),
        description: `Restock agent draft, approved by ${approved_by}`,
        approved_by,
        preview_id,
      });
      const entry = audit.append({
        tool,
        caller: caller(),
        preview_id,
        hash: p.hash,
        outcome: "created",
        purchase_id: po.id,
        purchase_number: po.purchase_number,
        total: Number(po.total),
        approved_by,
      });
      return json({
        ok: true,
        purchase: {
          id: po.id,
          purchase_number: po.purchase_number,
          vendor: po.company.name,
          status: po.status,
          total: po.total,
          items: po.items.map((i) => ({ sku: i.product.sku, quantity: Number(i.quantity), price: i.price })),
        },
        audit: entry,
      });
    },
  );

  server.registerTool(
    "reject_preview",
    {
      title: "Reject a preview",
      description: "Record that a person rejected a previewed purchase order. Retires the preview_id so it can never be confirmed, and writes nothing else.",
      inputSchema: {
        preview_id: z.string().describe("preview_id returned by preview_purchase_order"),
        rejected_by: z.string().trim().min(1).max(100).describe("Name of the person who rejected it"),
      },
    },
    async ({ preview_id, rejected_by }) => {
      const tool = "reject_preview";
      const r = previews.reject(preview_id);
      if (!r.ok) {
        const entry = audit.append({ tool, caller: caller(), preview_id, hash: r.preview?.hash ?? null, outcome: "refused", reason: r.reason });
        return refusal(r.reason, REFUSAL_MESSAGES[r.reason as RefusalReason], { audit: entry });
      }
      const entry = audit.append({
        tool,
        caller: caller(),
        preview_id,
        hash: r.preview.hash,
        outcome: "rejected",
        approved_by: rejected_by,
      });
      return json({ ok: true, rejected: true, audit: entry });
    },
  );

  return server;
}

async function main() {
  loadEnv({ quiet: true });
  const server = buildServer({
    client: createClient(),
    previews: new PreviewStore(),
    // stdout is the MCP channel under stdio: audit goes to the JSONL file only.
    audit: createAuditLog({ file: process.env.AUDIT_LOG ?? "audit.jsonl" }),
    ...(process.env.MCP_CALLER ? { caller: process.env.MCP_CALLER } : {}),
  });
  await server.connect(new StdioServerTransport());
  console.error("distru-restock MCP server running on stdio");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
