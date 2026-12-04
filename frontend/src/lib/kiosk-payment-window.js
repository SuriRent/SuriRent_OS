export function openKioskPaymentPage(url) {
  const destination = new URL(url);
  if (!['https:', 'http:'].includes(destination.protocol)) {
    throw new Error('De betaalprovider gaf geen geldige betaalpagina terug.');
  }
  let popup = null;
  try {
    popup = window.open(destination.href, '_blank');
    if (!popup || popup.closed) return false;
    popup.opener = null;
    return true;
  } catch (error) {
    console.warn('[kiosk-payment] Betaalvenster openen mislukt:', error);
    if (popup && !popup.closed) popup.close();
    return false;
  }
}
