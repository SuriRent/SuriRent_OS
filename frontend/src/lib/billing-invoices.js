import { billingInvoiceBalance } from './registration-payment';

const CLOSED = ['paid', 'superseded', 'cancelled', 'void', 'merged', 'archived'];

export function billingNextInvoiceDate(billing, invoices) {
  const value = billing?.renews_at;
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime()) || date.getUTCDate() !== 28
      || (billing.plan?.interval || 'month') !== 'month') return value;
  const billedMonths = new Set(invoices
    .filter((invoice) => invoice.invoice_schema === 'period'
      && (invoice.kind || 'subscription') === 'subscription')
    .map((invoice) => invoice.charge_key));
  while (billedMonths.has(`subscription:${date.toISOString().slice(0, 7)}`)) {
    date.setUTCMonth(date.getUTCMonth() + 1, 28);
  }
  return date.toISOString();
}

export function billingInvoiceDate(value) {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime())
    ? date.toLocaleDateString('nl-NL', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
    : 'Niet vermeld';
}

export function billingInvoicePeriod(invoice) {
  const start = new Date(invoice.period_start);
  const end = new Date(invoice.period_end);
  if (!invoice.period_start || Number.isNaN(start.getTime())) return 'Periode niet vermeld';
  const month = (date) => date.toLocaleDateString('nl-NL', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  if (!invoice.period_end || Number.isNaN(end.getTime()) || month(start) === month(end)) return month(start);
  return `${month(start)} t/m ${month(end)}`;
}

export function billingInvoiceTitle(invoice) {
  if (invoice.master_invoice) return 'Historische verzamelfactuur';
  const type = invoice.kind === 'plan_change' ? 'Pakketwijziging'
    : ['installment', 'payment_plan'].includes(invoice.kind) ? 'Betalingsregeling' : 'Factuur';
  return `${type} ${billingInvoicePeriod(invoice)}`;
}

export function billingInvoiceReference(invoice) {
  return invoice.invoice_number || `INV-${String(invoice.id || '').slice(0, 8).toUpperCase()}`;
}

export function isBillingInvoiceOpen(invoice) {
  return !CLOSED.includes(invoice.status) && billingInvoiceBalance(invoice) > 0;
}

export function billingInvoiceOverdue(invoice, now = Date.now()) {
  if (!isBillingInvoiceOpen(invoice)) return false;
  if (!invoice.due_date) return invoice.status === 'overdue';
  const nextDay = Date.parse(`${String(invoice.due_date).slice(0, 10)}T00:00:00-03:00`) + 86400000;
  return now >= nextDay;
}

export function billingOpenInvoiceTotals(invoices) {
  const totals = new Map();
  for (const invoice of invoices.filter(isBillingInvoiceOpen)) {
    const currency = (invoice.currency || 'SRD').toUpperCase();
    const cents = Math.round(billingInvoiceBalance(invoice) * 100);
    totals.set(currency, (totals.get(currency) || 0) + cents);
  }
  return Array.from(totals, ([currency, cents]) => ({ currency, balance: cents / 100 }));
}
