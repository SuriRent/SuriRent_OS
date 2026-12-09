const APP_ORIGIN = 'https://app.surirent.sr';
const APP_URL = `${APP_ORIGIN}/login?source=pwa`;

function isWebUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

function isTrustedOrigin(value) {
  try {
    return new URL(value).origin === APP_ORIGIN;
  } catch {
    return false;
  }
}

function isAllowedPopup(value) {
  return value === 'about:blank' || value.startsWith('blob:') || isWebUrl(value);
}

function changesIdentity(method, pathname) {
  if (method === 'GET') return /^\/api\/auth\/qr\/status\/[^/]+\/?$/.test(pathname);
  if (method !== 'POST') return false;
  return /^\/api\/(?:auth\/(?:logout|login|register|demo-login|kiosk-pin|admin-to-kiosk|stop-impersonating|superadmin\/pin-login|personal-pin\/login|qr\/claim\/[^/]+|google\/(?:callback|logout))|tenant-portal\/(?:login|logout|nfc-login|pin-login))\/?$/.test(pathname);
}

module.exports = { APP_ORIGIN, APP_URL, changesIdentity, isAllowedPopup, isTrustedOrigin, isWebUrl };
