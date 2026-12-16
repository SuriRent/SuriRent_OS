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

export function invoicePaymentPath(invoiceId) {
  return typeof invoiceId === 'string' && /^[a-zA-Z0-9_-]+$/.test(invoiceId)
    ? `/saas/registration-payment/${invoiceId}` : null;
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

export function validRegistrationPhone(value) {
  const phone = value.trim();
  const digits = phone.replace(/[^0-9]/g, '');
  return /^\+?[0-9\s().-]+$/.test(phone) && digits.length >= 6 && digits.length <= 15;
}

export function clearPendingGoogleRegistration() {
  sessionStorage.removeItem('pending_google_registration_plan');
  sessionStorage.removeItem('pending_google_registration_mode');
  sessionStorage.removeItem('pending_google_registration_contact');
  localStorage.removeItem('pending_google_registration_plan');
}

export function savePendingGoogleRegistration(plan, mode = 'paid', contact) {
  try {
    sessionStorage.setItem('pending_google_registration_plan', plan || 'starter');
    sessionStorage.setItem('pending_google_registration_mode', mode);
    if (contact) sessionStorage.setItem('pending_google_registration_contact', JSON.stringify(contact));
    else sessionStorage.removeItem('pending_google_registration_contact');
    return true;
  } catch {
    return false;
  }
}
