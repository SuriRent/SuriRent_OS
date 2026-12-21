export function directRentIntent(payload) {
  if (!Array.isArray(payload.plan_items)) return undefined;
  const plainItems = payload.plain_items;
  if (Array.isArray(plainItems) && plainItems.length > 1) return undefined;
  const plain = plainItems?.[0];
  const plainAmount = Array.isArray(plainItems)
    ? (plain?.amount || 0)
    : (payload.plain_amount ?? payload.amount);
  return {
    plain_amount_cents: Math.round(Number(plainAmount) * 100),
    category: plain?.category || payload.category,
    invoice_ids: plain?.invoice_ids || payload.invoice_ids || [],
    plan_items: payload.plan_items.map((item) => ({
      plan_id: item.plan_id, seq: item.seq, amount_cents: Math.round(Number(item.amount) * 100),
    })),
    period_month: plain?.period_month || payload.period_month || null,
    period_year: plain?.period_year || payload.period_year || null,
  };
}
