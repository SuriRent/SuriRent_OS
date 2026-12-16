import { api } from './api';

export function personalPinSetupRequired(status) {
  return status?.has_pin === false && status.setup_allowed !== false;
}

// Na inloggen: beheerder/boekhouder gaat naar de kiosk in beheerdersmodus; superadmin naar /admin.
export async function enterKioskAfterLogin(user, { slug = '', fallback, navigate } = {}) {
  const goAdmin = () => (fallback ? fallback() : window.location.assign(slug ? `/${slug}/admin` : '/admin'));
  if (!user || user.role === 'superadmin') return goAdmin();
  try {
    const cid = localStorage.getItem('active_company_id');
    const { data } = await api.post('/auth/admin-to-kiosk', cid ? { company_id: cid } : {});
    if (!data?.token) return goAdmin();
    localStorage.setItem('kiosk_token', data.token);
    localStorage.setItem('kiosk_company', JSON.stringify(data.company || {}));
    localStorage.setItem('pwa_preferred_role', 'kiosk');
    if (!localStorage.getItem('admin_token')) localStorage.setItem('kiosk_admin_cookie', '1');
    if (navigate) navigate('/kiosk', { replace: true });
    else window.location.assign(slug ? `/${slug}/kiosk` : '/kiosk');
  } catch {
    goAdmin();
  }
}

// Na e-mail+wachtwoord: eerst een persoonlijke PIN, behalve voor demo en superadmin.
export async function afterPasswordLogin(user, { fallback, onNeedPin, navigate, paymentPath }) {
  const proceed = () => {
    if (!paymentPath) return enterKioskAfterLogin(user, { fallback, navigate });
    try { sessionStorage.removeItem('pending_invoice_payment_path'); } catch { /* login still succeeds */ }
    return navigate(paymentPath, { replace: true });
  };
  if (user?.role !== 'superadmin') {
    let needsPin = false;
    try { needsPin = personalPinSetupRequired((await api.get('/auth/personal-pin/status')).data); } catch { /* ignore */ }
    if (needsPin) { onNeedPin(proceed); return; }
  }
  await proceed();
}
