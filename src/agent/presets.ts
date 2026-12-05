/** Requests the public demo offers. In replay mode these are the only ones with recorded model answers. */
export const PRESETS: readonly { request: string; shows: string }[] = [
  {
    request: "restock Vendor A for 6 weeks",
    shows: "Sales spike and large-order warnings; the missing-cost product is blocked and never reaches the preview.",
  },
  {
    request: "restock Vendor B, we expect 20% growth",
    shows: "Growth factor, the vendor minimum order (MOQ_APPLIED), and a no-sales product left out for review.",
  },
  {
    request: "restock Vendor A for 30 days",
    shows: "The default 30-day coverage; a healthy product with enough stock is not reordered.",
  },
  {
    request: "what should I reorder from the inactive vendor?",
    shows: "The inactive vendor's only product is blocked, so no preview is made and nothing can be written.",
  },
];
