// Builds fixtures/distru.json deterministically. Run: npx tsx scripts/build-fixture.ts
// Each product is seeded on purpose to hit one case of the reorder formula (see SEEDS).
import { writeFileSync } from "node:fs";
import type {
  DistruFixture,
  Product,
  PurchaseOrder,
  SalesOrder,
  Vendor,
} from "../src/distru/types.js";

const AS_OF = "2026-12-04T17:00:00Z";
const DAY = 86_400_000;
const asOf = new Date(AS_OF).getTime();
const daysAgo = (d: number) => new Date(asOf - d * DAY).toISOString();

// Opaque, UUID-shaped ids, as Distru uses (never parse them).
let seq = 0;
const id = (prefix: string) =>
  `${prefix}-${(++seq).toString(16).padStart(4, "0")}-4000-8000-${"0".repeat(12)}`;

const location = { id: id("5e1c0d7a"), name: "Main Warehouse (Oakland)" };
const customer = { id: id("c0570a11"), name: "Green Leaf Dispensary" };

const vendorRel = { id: "rt-vendor", name: "Vendor" };
const vendorA: Vendor = {
  id: id("a1f0c3b2"),
  name: "Vendor A",
  legal_business_name: "Emerald Valley Farms LLC",
  relationship_type: vendorRel,
  purchase_order_email: "orders@emeraldvalley.example",
  lead_time_days: 21,
  minimum_order_quantity: null,
  default_units_per_case: 10,
  active: true,
};
const vendorB: Vendor = {
  id: id("b2e1d4c3"),
  name: "Vendor B",
  legal_business_name: "Coastal Extracts Inc.",
  relationship_type: vendorRel,
  purchase_order_email: "po@coastalextracts.example",
  lead_time_days: 45,
  minimum_order_quantity: 50,
  default_units_per_case: 10,
  active: true,
};
const vendorC: Vendor = {
  id: id("c3d2e5f4"),
  name: "Vendor C",
  legal_business_name: "Sunset Confections Co.",
  relationship_type: vendorRel,
  purchase_order_email: null,
  lead_time_days: 14,
  minimum_order_quantity: null,
  default_units_per_case: 12,
  active: false,
};

interface Seed {
  key: string;
  case: string;
  vendor: Vendor;
  sku: string;
  name: string;
  unit_cost: string | null;
  unit_price: string;
  on_hand: number;
  sold60: number; // units sold in the last 60 days
  sold14: number; // of which in the last 14 days
  lastPoQty: number | null; // quantity on the most recent completed PO
}

// default coverage 30 days, growth 1.0:
//   Vendor A target 51 days, Vendor B target 75 days, Vendor C target 44 days.
const SEEDS: Seed[] = [
  { key: "A1", case: "healthy: needs no reorder", vendor: vendorA, sku: "EVF-BD-35", name: "Blue Dream Flower 3.5g", unit_cost: "12.00", unit_price: "25.00", on_hand: 120, sold60: 60, sold14: 14, lastPoQty: 100 },
  { key: "A2", case: "out of stock", vendor: vendorA, sku: "EVF-OG-PR1", name: "OG Kush Pre-Roll 1g", unit_cost: "3.50", unit_price: "8.00", on_hand: 0, sold60: 120, sold14: 28, lastPoQty: 100 },
  { key: "A3", case: "sales spike: last 14 days > 2x the 60-day rate", vendor: vendorA, sku: "EVF-SD-V05", name: "Sour Diesel Vape 0.5g", unit_cost: "15.00", unit_price: "32.00", on_hand: 20, sold60: 60, sold14: 35, lastPoQty: 50 },
  { key: "A4", case: "missing unit cost", vendor: vendorA, sku: "EVF-GL-LR1", name: "Gelato Live Resin 1g", unit_cost: null, unit_price: "45.00", on_hand: 5, sold60: 30, sold14: 7, lastPoQty: 40 },
  { key: "A5", case: "normal reorder, partly covered by an open PO", vendor: vendorA, sku: "EVF-WC-G10", name: "Wedding Cake Gummies 10pk", unit_cost: "9.00", unit_price: "20.00", on_hand: 30, sold60: 90, sold14: 21, lastPoQty: 60 },
  { key: "A6", case: "large order: > 3x the last PO quantity", vendor: vendorA, sku: "EVF-JH-F7", name: "Jack Herer Flower 7g", unit_cost: "22.00", unit_price: "45.00", on_hand: 10, sold60: 180, sold14: 42, lastPoQty: 40 },
  { key: "B1", case: "no sales history", vendor: vendorB, sku: "CE-CBD-T30", name: "CBD Tincture 30ml", unit_cost: "18.00", unit_price: "40.00", on_hand: 25, sold60: 0, sold14: 0, lastPoQty: 24 },
  { key: "B2", case: "small need raised to vendor MOQ", vendor: vendorB, sku: "CE-NL-C1", name: "Northern Lights Cartridge 1g", unit_cost: "14.00", unit_price: "30.00", on_hand: 20, sold60: 30, sold14: 7, lastPoQty: 50 },
  { key: "B3", case: "normal reorder", vendor: vendorB, sku: "CE-PE-F35", name: "Pineapple Express Flower 3.5g", unit_cost: "11.00", unit_price: "24.00", on_hand: 40, sold60: 120, sold14: 28, lastPoQty: 80 },
  { key: "C1", case: "inactive vendor", vendor: vendorC, sku: "SC-ZK-CH", name: "Zkittlez Chocolate Bar 100mg", unit_cost: "4.00", unit_price: "12.00", on_hand: 5, sold60: 45, sold14: 10, lastPoQty: 48 },
];

const products: Product[] = SEEDS.map((s) => ({
  id: id("9a0d1c2e"),
  sku: s.sku,
  name: s.name,
  vendor: { id: s.vendor.id, name: s.vendor.name },
  unit_cost: s.unit_cost,
  unit_price: s.unit_price,
  units_per_case: null, // falls back to the vendor's case pack
  is_active: true,
}));
const productOf = (key: string) => products[SEEDS.findIndex((s) => s.key === key)]!;
const ref = (p: Product) => ({ id: p.id, sku: p.sku, name: p.name });

// Spread `total` units as evenly as possible over `days` consecutive days.
function spread(total: number, days: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < days; i++) {
    out.push(Math.floor(((i + 1) * total) / days) - Math.floor((i * total) / days));
  }
  return out;
}

// Day index 1 = yesterday ... 60 = 60 days ago. Days 1..14 are "recent".
const perDay = new Map<number, { product: Product; qty: number; price: string }[]>();
SEEDS.forEach((s, i) => {
  const recent = spread(s.sold14, 14);
  const older = spread(s.sold60 - s.sold14, 46);
  const qtyOnDay = (d: number) => (d <= 14 ? recent[d - 1]! : older[d - 15]!);
  for (let d = 1; d <= 60; d++) {
    const qty = qtyOnDay(d);
    if (qty > 0) {
      const lines = perDay.get(d) ?? [];
      lines.push({ product: products[i]!, qty, price: s.unit_price });
      perDay.set(d, lines);
    }
  }
});

const orders: SalesOrder[] = [];
let orderNo = 5000;
let lineSeq = 0;
for (let d = 60; d >= 1; d--) {
  const lines = perDay.get(d);
  if (!lines) continue;
  orders.push({
    id: id("0bde7a5e"),
    order_number: `SO-${++orderNo}`,
    order_datetime: daysAgo(d),
    status: "COMPLETED",
    company: customer,
    items: lines.map((l) => ({
      id: `soi-${++lineSeq}`,
      product: ref(l.product),
      quantity: String(l.qty),
      price: l.price,
    })),
  });
}

function po(
  number: string,
  vendor: Vendor,
  status: PurchaseOrder["status"],
  ageDays: number,
  lines: { key: string; qty: number }[],
): PurchaseOrder {
  const items = lines.map((l, i) => {
    const p = productOf(l.key);
    return {
      id: `poi-${number}-${i + 1}`,
      product: ref(p),
      quantity: String(l.qty),
      received_quantity: status === "COMPLETED" ? String(l.qty) : "0",
      price: p.unit_cost ?? "0.00",
    };
  });
  const total = items.reduce((t, it) => t + Number(it.quantity) * Number(it.price), 0);
  return {
    id: id("70c4a5e1"),
    purchase_number: number,
    company: { id: vendor.id, name: vendor.name },
    status,
    order_datetime: daysAgo(ageDays),
    items,
    total: total.toFixed(2),
    description: null,
  };
}

const lastPo = (v: Vendor) =>
  SEEDS.filter((s) => s.vendor === v && s.lastPoQty !== null).map((s) => ({
    key: s.key,
    qty: s.lastPoQty!,
  }));

const purchases: PurchaseOrder[] = [
  po("PO-1001", vendorA, "COMPLETED", 75, lastPo(vendorA)),
  po("PO-1002", vendorB, "COMPLETED", 80, lastPo(vendorB)),
  po("PO-1003", vendorC, "COMPLETED", 90, lastPo(vendorC)),
  // The one open PO, still in transit, for 2 products.
  po("PO-1004", vendorA, "DELIVERING", 5, [
    { key: "A5", qty: 40 },
    { key: "A1", qty: 30 },
  ]),
];

const fixture: DistruFixture = {
  as_of: AS_OF,
  location,
  companies: [vendorA, vendorB, vendorC],
  products,
  inventory: SEEDS.map((s, i) => ({
    product_id: products[i]!.id,
    location_id: location.id,
    active: String(s.on_hand),
    available: String(s.on_hand),
    reserved: "0",
    updated_datetime: daysAgo(1),
  })),
  orders,
  purchases,
};

writeFileSync(new URL("../fixtures/distru.json", import.meta.url), JSON.stringify(fixture, null, 2) + "\n");
console.log(
  `wrote fixtures/distru.json: ${products.length} products, ${orders.length} sales orders, ${purchases.length} purchases`,
);
for (const s of SEEDS) console.log(`  ${s.key} ${s.sku.padEnd(11)} ${s.case}`);
