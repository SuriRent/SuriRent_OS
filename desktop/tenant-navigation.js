const { APP_ORIGIN, isTrustedOrigin } = require('./navigation');

const TENANT_URL = `${APP_ORIGIN}/kiosk/huurder`;

function isTenantNavigation(value) {
  if (value === 'about:blank') return true;
  try {
    const url = new URL(value);
    return isTrustedOrigin(value) && !url.username && !url.password;
  } catch {
    return false;
  }
}

function isTenantPopup(value) {
  if (value === 'about:blank') return true;
  try {
    const url = new URL(value);
    return !url.username && !url.password &&
      (url.protocol === 'https:' || (url.protocol === 'blob:' && isTrustedOrigin(value)));
  } catch {
    return false;
  }
}

module.exports = { TENANT_URL, isTenantNavigation, isTenantPopup };
