import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type {
  DistruFixture,
  InventoryItem,
  Product,
  PurchaseOrder,
  PurchaseUpsertRequest,
  SalesOrder,
  StockAdjustmentRequest,
  Vendor,
} from "./types.js";

/**
 * The only way the MCP server touches Distru data. A live client would implement the same
 * interface over https://app.distru.com/public/v1/ (GET /companies, /products, /inventory,
 * /orders, /purchases; POST /purchases; POST /stock-adjustments).
 */
export interface DistruClient {
  /** The reference "now" for velocity windows. */
  asOf(): Date;
  listVendors(): Promise<Vendor[]>;
  listProducts(filter?: { vendor_id?: string }): Promise<Product[]>;
  listInventory(): Promise<InventoryItem[]>;
  listOrders(filter?: { since?: Date }): Promise<SalesOrder[]>;
  listPurchases(): Promise<PurchaseOrder[]>;
  /** Create a purchase order (Distru's POST /purchases upsert, create path only). */
  upsertPurchase(req: PurchaseUpsertRequest): Promise<PurchaseOrder>;
  /** Manual stock change (Distru's StockAdjustment). Used to demo stale previews. */
  insertStockAdjustment(req: StockAdjustmentRequest): Promise<InventoryItem>;
}

const FIXTURE_PATH = new URL("../../fixtures/distru.json", import.meta.url);
let cachedFixture: string | undefined;

/** Read the seeded fixture once; every client gets its own deep copy. */
export function loadFixture(): DistruFixture {
  cachedFixture ??= readFileSync(FIXTURE_PATH, "utf8");
  return JSON.parse(cachedFixture) as DistruFixture;
}

const clone = <T>(x: T): T => structuredClone(x);

/** Serves the JSON fixture and applies writes to an in-memory copy. */
export class FixtureDistruClient implements DistruClient {
  private data: DistruFixture;
  private poSeq: number;

  constructor(data: DistruFixture = loadFixture()) {
    this.data = data;
    this.poSeq = 1000 + data.purchases.length;
  }

  asOf(): Date {
    return new Date(this.data.as_of);
  }

  async listVendors(): Promise<Vendor[]> {
    return clone(this.data.companies.filter((c) => c.relationship_type.name === "Vendor"));
  }

  async listProducts(filter: { vendor_id?: string } = {}): Promise<Product[]> {
    const { vendor_id } = filter;
    return clone(this.data.products.filter((p) => !vendor_id || p.vendor?.id === vendor_id));
  }

  async listInventory(): Promise<InventoryItem[]> {
    return clone(this.data.inventory);
  }

  async listOrders(filter: { since?: Date } = {}): Promise<SalesOrder[]> {
    const since = filter.since?.getTime() ?? -Infinity;
    return clone(this.data.orders.filter((o) => new Date(o.order_datetime).getTime() >= since));
  }

  async listPurchases(): Promise<PurchaseOrder[]> {
    return clone(this.data.purchases);
  }

  async upsertPurchase(req: PurchaseUpsertRequest): Promise<PurchaseOrder> {
    const vendor = this.data.companies.find((c) => c.id === req.company_id);
    if (!vendor) throw new Error(`no company ${req.company_id}`);
    const number = `PO-${++this.poSeq}`;
    const items = req.items.map((it, i) => {
      const p = this.data.products.find((x) => x.id === it.product_id);
      if (!p) throw new Error(`no product ${it.product_id}`);
      return {
        id: `poi-${number}-${i + 1}`,
        product: { id: p.id, sku: p.sku, name: p.name },
        quantity: String(it.quantity),
        received_quantity: "0",
        price: it.price.toFixed(2),
      };
    });
    const total = req.items.reduce((t, it) => t + it.quantity * it.price, 0);
    const po: PurchaseOrder = {
      id: randomUUID(),
      purchase_number: number,
      company: { id: vendor.id, name: vendor.name },
      status: req.status,
      order_datetime: new Date().toISOString(),
      items,
      total: total.toFixed(2),
      description: req.description ?? null,
      ...(req.approved_by ? { approved_by: req.approved_by } : {}),
      ...(req.preview_id ? { preview_id: req.preview_id } : {}),
    };
    this.data.purchases.push(po);
    return clone(po);
  }

  async insertStockAdjustment(req: StockAdjustmentRequest): Promise<InventoryItem> {
    const row = this.data.inventory.find((r) => r.product_id === req.product_id);
    if (!row) throw new Error(`no inventory for product ${req.product_id}`);
    const next = Math.max(0, Number(row.active) + req.quantity_delta);
    row.active = String(next);
    row.available = String(Math.max(0, next - Number(row.reserved)));
    row.updated_datetime = new Date().toISOString();
    return clone(row);
  }
}

/** Placeholder for the real API. Distru enables API access per customer account. */
export class LiveDistruClient implements DistruClient {
  private fail(): never {
    throw new Error("LiveDistruClient is not enabled: this demo runs on fixture data (DISTRU_MODE=fixture).");
  }
  asOf(): Date { return this.fail(); }
  listVendors(): Promise<Vendor[]> { return this.fail(); }
  listProducts(): Promise<Product[]> { return this.fail(); }
  listInventory(): Promise<InventoryItem[]> { return this.fail(); }
  listOrders(): Promise<SalesOrder[]> { return this.fail(); }
  listPurchases(): Promise<PurchaseOrder[]> { return this.fail(); }
  upsertPurchase(): Promise<PurchaseOrder> { return this.fail(); }
  insertStockAdjustment(): Promise<InventoryItem> { return this.fail(); }
}

export function createClient(mode = process.env.DISTRU_MODE ?? "fixture"): DistruClient {
  if (mode === "fixture") return new FixtureDistruClient();
  if (mode === "live") return new LiveDistruClient();
  throw new Error(`unknown DISTRU_MODE "${mode}" (expected "fixture")`);
}
