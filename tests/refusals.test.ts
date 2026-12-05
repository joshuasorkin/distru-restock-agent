import { beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createAuditLog, type AuditLog } from "../src/audit/log.js";
import { FixtureDistruClient } from "../src/distru/client.js";
import { buildServer } from "../src/mcp/server.js";
import { PreviewStore } from "../src/mcp/previews.js";

interface Harness {
  mcp: Client;
  distru: FixtureDistruClient;
  audit: AuditLog;
  clock: { now: Date };
  call: (name: string, args?: Record<string, unknown>) => Promise<{ isError: boolean; data: any }>;
  vendorId: (name: string) => Promise<string>;
}

async function harness(): Promise<Harness> {
  const distru = new FixtureDistruClient();
  const clock = { now: new Date("2026-12-04T17:00:00Z") };
  const audit = createAuditLog({ now: () => clock.now });
  const server = buildServer({
    client: distru,
    previews: new PreviewStore({ now: () => clock.now }),
    audit,
    caller: "vitest",
  });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const mcp = new Client({ name: "vitest", version: "0" });
  await mcp.connect(clientT);

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await mcp.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { isError: r.isError === true, data: JSON.parse(r.content[0]!.text) };
  };
  const vendorId = async (n: string) =>
    (await call("list_vendors")).data.vendors.find((v: { name: string }) => v.name === n).id as string;
  return { mcp, distru, audit, clock, call, vendorId };
}

/** Plan Vendor A and preview only its orderable lines, like the agent does. */
async function goodPreview(h: Harness) {
  const vendor_id = await h.vendorId("Vendor A");
  const plan = (await h.call("plan_restock", { vendor_id })).data;
  const lines = plan.lines
    .filter((l: { status: string }) => l.status === "ok" || l.status === "warned")
    .map((l: { sku: string; qty: number }) => ({ sku: l.sku, qty: l.qty }));
  const preview = await h.call("preview_purchase_order", { vendor_id, lines });
  expect(preview.isError).toBe(false);
  return { vendor_id, preview: preview.data };
}

describe("create_purchase_order guardrails", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await harness();
  });

  it("creates a PO from a fresh preview and shows it as in transit", async () => {
    const { vendor_id, preview } = await goodPreview(h);
    expect(preview.confirmable).toBe(true);
    expect(preview.lines.map((l: { sku: string }) => l.sku)).not.toContain("EVF-GL-LR1");

    const created = await h.call("create_purchase_order", { preview_id: preview.preview_id, approved_by: "tester" });
    expect(created.isError).toBe(false);
    expect(created.data.purchase.status).toBe("DELIVERING");

    const inv = (await h.call("get_inventory", { vendor_id })).data;
    const pr = inv.products.find((p: { sku: string }) => p.sku === "EVF-OG-PR1");
    expect(pr.in_transit).toBe(110);
    expect(h.audit.entries().map((e) => e.outcome)).toEqual(["previewed", "created"]);
  });

  it("refuses a made-up preview_id", async () => {
    const r = await h.call("create_purchase_order", { preview_id: "00000000-0000-4000-8000-000000000000", approved_by: "x" });
    expect(r.isError).toBe(true);
    expect(r.data.reason).toBe("unknown_preview");
    expect(h.audit.entries().at(-1)).toMatchObject({ outcome: "refused", reason: "unknown_preview" });
    expect((await h.distru.listPurchases()).length).toBe(4);
  });

  it("refuses an expired preview_id", async () => {
    const { preview } = await goodPreview(h);
    h.clock.now = new Date(h.clock.now.getTime() + 10 * 60 * 1000 + 1);
    const r = await h.call("create_purchase_order", { preview_id: preview.preview_id, approved_by: "x" });
    expect(r.isError).toBe(true);
    expect(r.data.reason).toBe("expired");
  });

  it("refuses a reused preview_id", async () => {
    const { preview } = await goodPreview(h);
    const first = await h.call("create_purchase_order", { preview_id: preview.preview_id, approved_by: "x" });
    expect(first.isError).toBe(false);
    const second = await h.call("create_purchase_order", { preview_id: preview.preview_id, approved_by: "x" });
    expect(second.isError).toBe(true);
    expect(second.data.reason).toBe("already_used");
    expect((await h.distru.listPurchases()).length).toBe(5);
  });

  it("refuses a stale preview_id when inventory changed since the preview", async () => {
    const { preview } = await goodPreview(h);
    const products = await h.distru.listProducts();
    const sold = products.find((p) => p.sku === "EVF-JH-F7")!;
    await h.distru.insertStockAdjustment({ product_id: sold.id, quantity_delta: -3, reason: "sale" });
    const r = await h.call("create_purchase_order", { preview_id: preview.preview_id, approved_by: "x" });
    expect(r.isError).toBe(true);
    expect(r.data.reason).toBe("stale_inventory");
  });

  it("never confirms a preview containing a blocked line", async () => {
    const vendor_id = await h.vendorId("Vendor A");
    const preview = (await h.call("preview_purchase_order", {
      vendor_id,
      lines: [{ sku: "EVF-OG-PR1", qty: 110 }, { sku: "EVF-GL-LR1", qty: 30 }],
    })).data;
    expect(preview.confirmable).toBe(false);
    expect(preview.blocked_reasons).toEqual(["EVF-GL-LR1: MISSING_COST"]);
    const r = await h.call("create_purchase_order", { preview_id: preview.preview_id, approved_by: "x" });
    expect(r.isError).toBe(true);
    expect(r.data.reason).toBe("blocked_lines");

    const c = await h.vendorId("Vendor C");
    const inactive = (await h.call("preview_purchase_order", { vendor_id: c, lines: [{ sku: "SC-ZK-CH", qty: 48 }] })).data;
    expect(inactive.confirmable).toBe(false);
  });

  it("rejecting writes nothing but a rejected audit line, and retires the preview", async () => {
    const { preview } = await goodPreview(h);
    const r = await h.call("reject_preview", { preview_id: preview.preview_id, rejected_by: "tester" });
    expect(r.data.rejected).toBe(true);
    expect((await h.distru.listPurchases()).length).toBe(4);
    expect(h.audit.entries().map((e) => e.outcome)).toEqual(["previewed", "rejected"]);
    const after = await h.call("create_purchase_order", { preview_id: preview.preview_id, approved_by: "x" });
    expect(after.data.reason).toBe("already_used");
  });

  it("refuses to preview a SKU from another vendor or below the MOQ", async () => {
    const a = await h.vendorId("Vendor A");
    const b = await h.vendorId("Vendor B");
    expect((await h.call("preview_purchase_order", { vendor_id: a, lines: [{ sku: "CE-NL-C1", qty: 50 }] })).data.reason)
      .toBe("sku_not_from_vendor");
    expect((await h.call("preview_purchase_order", { vendor_id: b, lines: [{ sku: "CE-NL-C1", qty: 20 }] })).data.reason)
      .toBe("below_moq");
  });
});
