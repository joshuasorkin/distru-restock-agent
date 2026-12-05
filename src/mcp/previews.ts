import { createHash, randomUUID } from "node:crypto";
import type { Flag, LineStatus } from "../planner/reorder.js";

export const PREVIEW_TTL_MS = 10 * 60 * 1000;

export interface PreviewLine {
  product_id: string;
  sku: string;
  name: string;
  qty: number;
  unit_cost: number | null;
  line_cost: number | null;
  on_hand: number;
  in_transit_before: number;
  in_transit_after: number;
  stock_before: number;
  stock_after: number;
  daily_velocity: number;
  days_of_cover_before: number | null;
  days_of_cover_after: number | null;
  flags: Flag[];
  status: LineStatus;
  notes: string[];
}

/** The inputs a preview depends on. If any of these change, the preview is stale. */
export interface InventoryFingerprint {
  product_id: string;
  on_hand: number;
  in_transit: number;
  unit_cost: number | null;
}

export interface StoredPreview {
  preview_id: string;
  vendor_id: string;
  vendor_name: string;
  lines: PreviewLine[];
  total: number;
  confirmable: boolean;
  blocked_reasons: string[];
  /** sha256 over vendor, lines and the inventory fingerprint. */
  hash: string;
  fingerprint_hash: string;
  created_at: string;
  expires_at: string;
  used: boolean;
}

export type RefusalReason =
  | "unknown_preview"
  | "already_used"
  | "expired"
  | "blocked_lines"
  | "stale_inventory"
  | "integrity_check_failed";

export const REFUSAL_MESSAGES: Record<RefusalReason, string> = {
  unknown_preview: "No preview with this id was issued by this server. Call preview_purchase_order first.",
  already_used: "This preview was already used (each preview can be confirmed or rejected once). Request a fresh preview.",
  expired: "This preview is more than 10 minutes old. Request a fresh preview.",
  blocked_lines: "This preview contains blocked lines (MISSING_COST or INACTIVE_VENDOR) and cannot be confirmed. Preview again without them.",
  stale_inventory: "Inventory, in-transit quantities or costs changed since this preview was made. Request a fresh preview.",
  integrity_check_failed: "The stored preview no longer matches its hash. Request a fresh preview.",
};

export type ConsumeResult =
  | { ok: true; preview: StoredPreview }
  | { ok: false; reason: RefusalReason; preview?: StoredPreview };

/** Stable JSON: object keys sorted, so equal data always hashes the same. */
export function canonical(x: unknown): string {
  if (Array.isArray(x)) return `[${x.map(canonical).join(",")}]`;
  if (x && typeof x === "object") {
    const o = x as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .filter((k) => o[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(x);
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export function fingerprintHash(fp: InventoryFingerprint[]): string {
  return sha256(canonical([...fp].sort((a, b) => a.product_id.localeCompare(b.product_id))));
}

function previewHash(vendor_id: string, lines: PreviewLine[], fpHash: string): string {
  const core = lines.map((l) => ({ product_id: l.product_id, qty: l.qty, unit_cost: l.unit_cost }));
  return sha256(canonical({ vendor_id, lines: core, fingerprint: fpHash }));
}

export interface PreviewStoreOptions {
  ttlMs?: number;
  now?: () => Date;
}

/** Server-side record of every preview it issued. A write can only name one of these. */
export class PreviewStore {
  private previews = new Map<string, StoredPreview>();
  private ttlMs: number;
  readonly now: () => Date;

  constructor(opts: PreviewStoreOptions = {}) {
    this.ttlMs = opts.ttlMs ?? PREVIEW_TTL_MS;
    this.now = opts.now ?? (() => new Date());
  }

  create(input: {
    vendor_id: string;
    vendor_name: string;
    lines: PreviewLine[];
    total: number;
    blocked_reasons: string[];
    fingerprint: InventoryFingerprint[];
  }): StoredPreview {
    const created = this.now();
    const fpHash = fingerprintHash(input.fingerprint);
    const preview: StoredPreview = {
      preview_id: randomUUID(),
      vendor_id: input.vendor_id,
      vendor_name: input.vendor_name,
      lines: structuredClone(input.lines),
      total: input.total,
      confirmable: input.blocked_reasons.length === 0,
      blocked_reasons: input.blocked_reasons,
      hash: previewHash(input.vendor_id, input.lines, fpHash),
      fingerprint_hash: fpHash,
      created_at: created.toISOString(),
      expires_at: new Date(created.getTime() + this.ttlMs).toISOString(),
      used: false,
    };
    this.previews.set(preview.preview_id, preview);
    return structuredClone(preview);
  }

  get(id: string): StoredPreview | undefined {
    const p = this.previews.get(id);
    return p && structuredClone(p);
  }

  /**
   * Check every write rule and, if all pass, mark the preview used.
   * A preview that is refused for being expired or stale is also retired: it can never be retried.
   */
  consume(id: string, current: InventoryFingerprint[]): ConsumeResult {
    const p = this.previews.get(id);
    if (!p) return { ok: false, reason: "unknown_preview" };
    const view = () => structuredClone(p);
    if (p.used) return { ok: false, reason: "already_used", preview: view() };
    if (this.now().getTime() > new Date(p.expires_at).getTime()) {
      p.used = true;
      return { ok: false, reason: "expired", preview: view() };
    }
    if (!p.confirmable) return { ok: false, reason: "blocked_lines", preview: view() };
    if (previewHash(p.vendor_id, p.lines, p.fingerprint_hash) !== p.hash) {
      p.used = true;
      return { ok: false, reason: "integrity_check_failed", preview: view() };
    }
    if (fingerprintHash(current) !== p.fingerprint_hash) {
      p.used = true;
      return { ok: false, reason: "stale_inventory", preview: view() };
    }
    p.used = true;
    return { ok: true, preview: view() };
  }

  /** Retire a preview a person rejected. */
  reject(id: string): ConsumeResult {
    const p = this.previews.get(id);
    if (!p) return { ok: false, reason: "unknown_preview" };
    if (p.used) return { ok: false, reason: "already_used", preview: structuredClone(p) };
    p.used = true;
    return { ok: true, preview: structuredClone(p) };
  }
}
