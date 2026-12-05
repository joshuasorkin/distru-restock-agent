// Pure reorder formula. No I/O, no clock, no randomness: same inputs, same plan.
//
//   daily_velocity = units sold in the last 60 days / 60
//   target_days    = vendor lead_time_days + coverage_days (default 30)
//   need           = ceil(daily_velocity × growth_factor × target_days) − on_hand − in_transit
//   qty            = max(0, need), rounded up to the case pack
//   if 0 < qty < vendor MOQ: raise qty to MOQ and add flag MOQ_APPLIED

export const VELOCITY_WINDOW_DAYS = 60;
export const SPIKE_WINDOW_DAYS = 14;
export const DEFAULT_COVERAGE_DAYS = 30;
export const DEFAULT_GROWTH_FACTOR = 1.0;

export type Flag =
  | "NO_SALES_HISTORY"
  | "SALES_SPIKE"
  | "MISSING_COST"
  | "INACTIVE_VENDOR"
  | "MOQ_APPLIED"
  | "LARGE_ORDER";

/** Flags that make a line impossible to confirm. */
export const BLOCKING_FLAGS: readonly Flag[] = ["MISSING_COST", "INACTIVE_VENDOR"];

export const FLAG_RULES: Record<Flag, { rule: string; effect: string }> = {
  NO_SALES_HISTORY: { rule: "0 units sold in 60 days", effect: "line excluded, shown for review" },
  SALES_SPIKE: { rule: "14-day rate > 2× 60-day rate", effect: "line kept, warned" },
  MISSING_COST: { rule: "unit cost is null", effect: "line blocked" },
  INACTIVE_VENDOR: { rule: "vendor is inactive", effect: "line blocked" },
  MOQ_APPLIED: { rule: "qty raised to the vendor MOQ", effect: "line kept, warned" },
  LARGE_ORDER: { rule: "qty > 3× the last PO quantity for that SKU", effect: "line kept, warned" },
};

/**
 * ok: orderable, no warnings · warned: orderable with warnings · blocked: cannot be confirmed ·
 * excluded: left out for review · no_reorder: enough stock already
 */
export type LineStatus = "ok" | "warned" | "blocked" | "excluded" | "no_reorder";

export interface VendorTerms {
  id: string;
  name: string;
  lead_time_days: number;
  minimum_order_quantity: number | null;
  active: boolean;
}

export interface ProductStats {
  product_id: string;
  sku: string;
  name: string;
  unit_cost: number | null;
  units_per_case: number;
  on_hand: number;
  in_transit: number;
  units_sold_60d: number;
  units_sold_14d: number;
  /** Quantity on the most recent PO containing this SKU, or null if never ordered. */
  last_po_qty: number | null;
}

export interface PlanOptions {
  growth_factor?: number;
  coverage_days?: number;
}

export interface PlanLine extends ProductStats {
  daily_velocity: number;
  rate_14d: number;
  growth_factor: number;
  lead_time_days: number;
  coverage_days: number;
  target_days: number;
  /** ceil(daily_velocity × growth_factor × target_days) */
  target_units: number;
  /** target_units − on_hand − in_transit (may be negative) */
  raw_need: number;
  /** max(0, raw_need) rounded up to the case pack, before MOQ */
  case_rounded_qty: number;
  qty: number;
  line_cost: number | null;
  flags: Flag[];
  status: LineStatus;
  /** One plain sentence per flag, for people and models. */
  notes: string[];
}

export interface RestockPlan {
  vendor: VendorTerms;
  growth_factor: number;
  coverage_days: number;
  lines: PlanLine[];
  summary: {
    orderable_lines: number;
    blocked_lines: number;
    excluded_lines: number;
    no_reorder_lines: number;
    orderable_units: number;
    orderable_total: number;
  };
}

/** Avoid ceil(45.000000000000007) === 46 from float noise. */
const safeCeil = (x: number) => Math.ceil(x - 1e-9);
const round = (x: number, dp = 4) => Math.round(x * 10 ** dp) / 10 ** dp;

export function planLine(vendor: VendorTerms, p: ProductStats, opts: PlanOptions = {}): PlanLine {
  const growth_factor = opts.growth_factor ?? DEFAULT_GROWTH_FACTOR;
  const coverage_days = opts.coverage_days ?? DEFAULT_COVERAGE_DAYS;
  if (!(growth_factor > 0)) throw new Error("growth_factor must be > 0");
  if (!(coverage_days >= 0)) throw new Error("coverage_days must be >= 0");

  const daily_velocity = p.units_sold_60d / VELOCITY_WINDOW_DAYS;
  const rate_14d = p.units_sold_14d / SPIKE_WINDOW_DAYS;
  const target_days = vendor.lead_time_days + coverage_days;
  const target_units = safeCeil(daily_velocity * growth_factor * target_days);
  const raw_need = target_units - p.on_hand - p.in_transit;
  const casePack = Math.max(1, p.units_per_case);
  const case_rounded_qty = Math.ceil(Math.max(0, raw_need) / casePack) * casePack;

  const flags: Flag[] = [];
  const notes: string[] = [];
  let qty = case_rounded_qty;

  const moq = vendor.minimum_order_quantity;
  if (moq !== null && qty > 0 && qty < moq) {
    qty = moq;
    flags.push("MOQ_APPLIED");
    notes.push(`Need of ${case_rounded_qty} raised to the vendor minimum of ${moq}.`);
  }

  const noSales = p.units_sold_60d === 0;
  if (noSales) qty = 0;
  const assessed = assessQty(vendor, p, qty);
  flags.push(...assessed.flags);
  notes.push(...assessed.notes);

  let status: LineStatus;
  if (noSales) status = "excluded";
  else if (qty === 0) status = "no_reorder";
  else status = statusFor(flags);

  return {
    ...p,
    daily_velocity: round(daily_velocity),
    rate_14d: round(rate_14d),
    growth_factor,
    lead_time_days: vendor.lead_time_days,
    coverage_days,
    target_days,
    target_units,
    raw_need,
    case_rounded_qty,
    qty,
    line_cost: p.unit_cost === null ? null : round(qty * p.unit_cost, 2),
    flags,
    status,
    notes,
  };
}

/**
 * Flags that depend on the product and a given qty, but not on how qty was chosen.
 * Used by the planner and again by the preview, which never trusts a caller's quantities.
 */
export function assessQty(
  vendor: VendorTerms,
  p: ProductStats,
  qty: number,
): { flags: Flag[]; notes: string[] } {
  const flags: Flag[] = [];
  const notes: string[] = [];
  const daily_velocity = p.units_sold_60d / VELOCITY_WINDOW_DAYS;
  const rate_14d = p.units_sold_14d / SPIKE_WINDOW_DAYS;

  if (p.units_sold_60d === 0) {
    flags.push("NO_SALES_HISTORY");
    notes.push("No units sold in 60 days; left out of the order for a person to review.");
  } else if (rate_14d > 2 * daily_velocity) {
    flags.push("SALES_SPIKE");
    notes.push(
      `Last 14 days sold ${round(rate_14d, 2)}/day vs ${round(daily_velocity, 2)}/day over 60 days; the formula uses the 60-day rate.`,
    );
  }
  if (p.unit_cost === null) {
    flags.push("MISSING_COST");
    notes.push("Unit cost is missing in Distru; this line cannot be ordered until it is set.");
  }
  if (!vendor.active) {
    flags.push("INACTIVE_VENDOR");
    notes.push(`${vendor.name} is inactive; this line cannot be ordered.`);
  }
  if (p.last_po_qty !== null && qty > 3 * p.last_po_qty) {
    flags.push("LARGE_ORDER");
    notes.push(`Qty ${qty} is more than 3× the last PO quantity of ${p.last_po_qty}.`);
  }
  return { flags, notes };
}

export function statusFor(flags: readonly Flag[]): LineStatus {
  if (flags.some((f) => BLOCKING_FLAGS.includes(f))) return "blocked";
  return flags.length > 0 ? "warned" : "ok";
}

export const isOrderable =(l: Pick<PlanLine, "status">) => l.status === "ok" || l.status === "warned";

export function planRestock(vendor: VendorTerms, products: ProductStats[], opts: PlanOptions = {}): RestockPlan {
  const lines = products.map((p) => planLine(vendor, p, opts));
  const orderable = lines.filter(isOrderable);
  return {
    vendor,
    growth_factor: opts.growth_factor ?? DEFAULT_GROWTH_FACTOR,
    coverage_days: opts.coverage_days ?? DEFAULT_COVERAGE_DAYS,
    lines,
    summary: {
      orderable_lines: orderable.length,
      blocked_lines: lines.filter((l) => l.status === "blocked").length,
      excluded_lines: lines.filter((l) => l.status === "excluded").length,
      no_reorder_lines: lines.filter((l) => l.status === "no_reorder").length,
      orderable_units: orderable.reduce((t, l) => t + l.qty, 0),
      orderable_total: round(orderable.reduce((t, l) => t + (l.line_cost ?? 0), 0), 2),
    },
  };
}
