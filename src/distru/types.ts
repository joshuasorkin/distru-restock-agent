// Shapes mirror Distru's public API (docs/distru/openapi.json) where the field exists.
// Distru returns quantities and money as decimal strings; we keep them as strings here
// and parse them at the edge (planner/stats.ts), exactly as a live client would have to.
//
// Fields marked INVENTED do not exist in Distru's API and are listed in the README.

export type DecimalString = string;

/** Distru `CompanyCompact`. */
export interface CompanyRef {
  id: string;
  name: string;
}

/** Distru `RelationshipType` (e.g. "Vendor", "Customer"). */
export interface RelationshipType {
  id: string;
  name: string;
}

/** A vendor is a Distru `Company` whose relationship_type is "Vendor". */
export interface Vendor {
  id: string;
  name: string;
  legal_business_name: string;
  relationship_type: RelationshipType;
  purchase_order_email: string | null;
  /** INVENTED: days from PO to stock on the shelf. */
  lead_time_days: number;
  /** INVENTED: minimum units per purchase order line, or null for none. */
  minimum_order_quantity: number | null;
  /** INVENTED: case pack used when a product has no units_per_case. */
  default_units_per_case: number;
  /** INVENTED: whether we still buy from this vendor. */
  active: boolean;
}

/** Distru `ProductCompact`-style reference carried on order lines. */
export interface ProductRef {
  id: string;
  sku: string;
  name: string;
}

/** Distru `Product` (subset). */
export interface Product {
  id: string;
  sku: string;
  name: string;
  vendor: CompanyRef | null;
  unit_cost: DecimalString | null;
  unit_price: DecimalString | null;
  units_per_case: DecimalString | null;
  is_active: boolean;
}

/** Distru `Inventory` row: one product at one location. `active` is on hand. */
export interface InventoryItem {
  product_id: string;
  location_id: string;
  active: DecimalString;
  available: DecimalString;
  reserved: DecimalString;
  updated_datetime: string;
}

export type SalesOrderStatus =
  | "PENDING"
  | "PROCESSING"
  | "READY_TO_SHIP"
  | "DELIVERING"
  | "DELIVERED"
  | "COMPLETED"
  | "CANCELED";

/** Distru `SalesOrderItem` (subset). */
export interface SalesOrderItem {
  id: string;
  product: ProductRef;
  quantity: DecimalString;
  price: DecimalString;
}

/** Distru `Order` (a sales order, subset). */
export interface SalesOrder {
  id: string;
  order_number: string;
  order_datetime: string;
  status: SalesOrderStatus;
  company: CompanyRef;
  items: SalesOrderItem[];
}

export type PurchaseStatus =
  | "COMPLETED"
  | "DELIVERING"
  | "DRAFT"
  | "PENDING"
  | "PARTIALLY_RECEIVED"
  | "PROCESSING";

/** Distru `PurchaseOrderItem` (subset). */
export interface PurchaseOrderItem {
  id: string;
  product: ProductRef;
  quantity: DecimalString;
  received_quantity: DecimalString;
  price: DecimalString;
}

/** Distru `Purchase` (a purchase order, subset). */
export interface PurchaseOrder {
  id: string;
  purchase_number: string;
  company: CompanyRef;
  status: PurchaseStatus;
  order_datetime: string;
  items: PurchaseOrderItem[];
  total: DecimalString;
  description: string | null;
  /** INVENTED: who approved the write. */
  approved_by?: string;
  /** INVENTED: the server-issued preview this PO was created from. */
  preview_id?: string;
}

/** Input for an upsert, shaped like Distru's `PurchaseItemRequest` (create only). */
export interface PurchaseItemRequest {
  product_id: string;
  quantity: number;
  price: number;
}

export interface PurchaseUpsertRequest {
  company_id: string;
  status: PurchaseStatus;
  items: PurchaseItemRequest[];
  description?: string;
  approved_by?: string;
  preview_id?: string;
}

/** Distru `StockAdjustment` input (subset), used by the demo's "change stock" button and tests. */
export interface StockAdjustmentRequest {
  product_id: string;
  quantity_delta: number;
  reason: string;
}

export interface Location {
  id: string;
  name: string;
}

/** The whole fixture file. */
export interface DistruFixture {
  /** INVENTED: the fixture's "today", so velocity windows are deterministic. */
  as_of: string;
  location: Location;
  companies: Vendor[];
  products: Product[];
  inventory: InventoryItem[];
  orders: SalesOrder[];
  purchases: PurchaseOrder[];
}
