export const REGISTRATION_PAYMENT_OPTIONS = [
  { provider: 'uni5pay', method: 'link', label: 'Betaallink' },
  { provider: 'mope', method: 'link', label: 'Mopé' },
  { provider: 'stripe', method: 'card', label: 'Creditcard' },
  { provider: 'stripe', method: 'ideal', label: 'iDEAL' },
  { provider: 'bank', method: 'bank', label: 'Bankoverschrijving' },
];

export function billingInvoiceBalance(invoice) {
  if (invoice.balance_due != null) return Number(invoice.balance_due);
  if (invoice.amount == null) return Number(invoice.amount_due ?? 0);
  return Number(invoice.amount) - Number(invoice.paid_amount ?? 0);
}

export function registrationPaymentEnabled(config, provider, method) {
  if (provider === 'bank') return Boolean(config?.bank?.enabled);
  const providerConfig = config?.[provider];
  return Boolean(providerConfig?.enabled && providerConfig.methods?.includes(method));
}

export function registrationCheckoutPath(invoiceId, provider, method, back = '/admin/mijn_abonnement') {
  const id = encodeURIComponent(invoiceId);
  const returnTo = encodeURIComponent(back);
  if (provider === 'stripe') {
    return `/saas/checkout/${id}?method=${encodeURIComponent(method)}&back=${returnTo}`;
  }
  if (provider === 'bank') {
    return `/saas/bank-checkout/${id}?back=${returnTo}`;
  }
  return `/saas/uni5pay/${id}?method=${encodeURIComponent(method)}&back=${returnTo}`;
}

export function savePendingGoogleRegistration(plan, mode = 'paid') {
  try {
    sessionStorage.setItem('pending_google_registration_plan', plan || 'starter');
    sessionStorage.setItem('pending_google_registration_mode', mode);
  } catch { /* ignore */ }
}
