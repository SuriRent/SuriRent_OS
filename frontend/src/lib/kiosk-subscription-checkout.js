const STORAGE_KEY = 'surirent:kiosk-subscription-checkout';
export const KIOSK_CHECKOUT_PARAM = 'subscription_checkout';
const RETURN_PARAMS = ['provider', 'method', 'pi', 'payment_intent', 'transaction_id', 'provider_return', 'redirect_status'];

function kioskPath(path) {
  const url = new URL(path, window.location.origin);
  return url.origin === window.location.origin
    && /^\/(?:(?:c\/)?[A-Za-z0-9_-]+\/)?kiosk\/?$/.test(url.pathname)
    ? `${url.pathname}${url.search}${url.hash}` : null;
}

export function kioskCheckoutBasePath(location) {
  const params = new URLSearchParams(location.search);
  if (params.has(KIOSK_CHECKOUT_PARAM)) {
    params.delete(KIOSK_CHECKOUT_PARAM);
    RETURN_PARAMS.forEach((key) => params.delete(key));
  }
  const search = params.toString();
  return `${location.pathname}${search ? `?${search}` : ''}${location.hash || ''}`;
}

export function saveKioskCheckout(invoiceId, path) {
  const returnPath = kioskPath(path);
  if (!returnPath) throw new Error('De kiosk-terugkeerpagina is ongeldig.');
  sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ invoiceId, returnPath }));
}

export function clearKioskCheckout() {
  sessionStorage.removeItem(STORAGE_KEY);
}

export function kioskCheckoutSavedPath(invoiceId) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || 'null');
    return saved?.invoiceId === invoiceId ? kioskPath(saved.returnPath) : null;
  } catch (error) {
    console.warn('[kiosk-checkout] Terugkeer naar het betaalvenster kon niet worden hersteld:', error);
    return null;
  }
}

export function kioskCheckoutPaymentPath(invoiceId, returnPath = kioskCheckoutSavedPath(invoiceId)) {
  const path = returnPath ? kioskPath(returnPath) : null;
  if (!path) return null;
  const url = new URL(path, window.location.origin);
  url.searchParams.set(KIOSK_CHECKOUT_PARAM, invoiceId);
  return `${url.pathname}${url.search}${url.hash}`;
}

export function kioskCheckoutReturnPath(invoiceId, params) {
  if (!['stripe', 'uni5pay', 'mope'].includes(params.get('provider'))) return null;
  const path = kioskCheckoutPaymentPath(invoiceId);
  if (!path) return null;
  const url = new URL(path, window.location.origin);
  RETURN_PARAMS.forEach((key) => {
    if (params.has(key)) url.searchParams.set(key, params.get(key));
  });
  return `${url.pathname}${url.search}${url.hash}`;
}
