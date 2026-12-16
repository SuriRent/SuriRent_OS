// AuthCallback — verwerkt Emergent Google OAuth callback.
import { enterKioskAfterLogin, personalPinSetupRequired } from '../../lib/kioskEntry';
// REMINDER: DO NOT HARDCODE THE URL, OR ADD ANY FALLBACKS OR REDIRECT URLS,
// THIS BREAKS THE AUTH. Redirect URL wordt afgeleid van window.location.origin
// door LoginPage.
import { useEffect, useRef, useState } from 'react';
import PersonalPinSetup from '../../components/PersonalPinSetup';
import { api } from '../../lib/api';
import { useNavigate, useLocation } from 'react-router-dom';
import { Loader2 } from 'lucide-react';
import { saveRegistrationCredentials } from '../../lib/registrationCredentialsPdf';
import { invoicePaymentPath } from '../../lib/registration-payment';

export default function AuthCallback() {
  const nav = useNavigate();
  const loc = useLocation();
  const processed = useRef(false);
  const [pinNext, setPinNext] = useState(null);
  const [registrationError, setRegistrationError] = useState('');

  useEffect(() => {
    // Synchroon flaggen zodat StrictMode geen dubbele exchange doet.
    if (processed.current) return;
    processed.current = true;
    const hash = loc.hash || '';
    const m = hash.match(/session_id=([^&]+)/);
    if (!m) { nav('/login', { replace: true }); return; }
    const sessionId = decodeURIComponent(m[1]);
    let registrationPlan = '';
    let registrationMode = 'paid';
    let registrationContact = null;
    // Wis de fragment direct zodat een refresh 'm niet herhaalt.
    try { window.history.replaceState(null, '', window.location.pathname); } catch { /* noop */ }
    try {
      const sessionPlan = sessionStorage.getItem('pending_google_registration_plan');
      registrationPlan = sessionPlan
        || localStorage.getItem('pending_google_registration_plan') || '';
      registrationMode = sessionPlan && sessionStorage.getItem('pending_google_registration_mode') === 'trial' ? 'trial' : 'paid';
      const contact = sessionPlan && sessionStorage.getItem('pending_google_registration_contact');
      sessionStorage.removeItem('pending_google_registration_plan');
      sessionStorage.removeItem('pending_google_registration_mode');
      sessionStorage.removeItem('pending_google_registration_contact');
      localStorage.removeItem('pending_google_registration_plan');
      registrationContact = contact ? JSON.parse(contact) : null;
    } catch {
      setRegistrationError('De registratiegegevens konden niet worden gelezen. Controleer je browseropslag en start de registratie opnieuw.');
      return;
    }

    const backend = process.env.REACT_APP_BACKEND_URL;
    fetch(`${backend}/api/auth/google/callback`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: sessionId,
        ...(registrationPlan ? { plan: registrationPlan, registration_mode: registrationMode } : {}),
        ...(registrationPlan && registrationContact ? {
          telefoon: registrationContact.telefoon,
          address: registrationContact.address,
          company_name: registrationContact.company_name,
        } : {}),
      }),
    })
      .then(async (r) => {
        if (!r.ok) {
          const result = await r.json().catch(() => null);
          if (r.status === 400 && ['Vul een geldig telefoonnummer in met 6 tot 15 cijfers.', 'Bedrijfsadres is verplicht.'].includes(result?.detail)) {
            setRegistrationError('Voor een nieuw account zijn een bedrijfsadres en telefoonnummer verplicht. Start de registratie opnieuw en vul beide gegevens in.');
            return;
          }
          throw new Error(`HTTP ${r.status}`);
        }
        const user = await r.json();
        try {
          if (user?.access_token) localStorage.setItem('admin_token', user.access_token);
        } catch { /* cookie authentication remains available */ }
        const u = { ...(user?.user || user) };
        delete u.access_token;
        try {
          const em = u?.email;
          if (em) { localStorage.setItem('device_user_email', em); localStorage.setItem('device_user_name', u?.name || em.split('@')[0]); }
        } catch { /* ignore */ }
        const proceed = () => {
          let paymentPath = null;
          try {
            const saved = sessionStorage.getItem('pending_invoice_payment_path') || '';
            const match = saved.match(/^\/saas\/registration-payment\/([a-zA-Z0-9_-]+)$/);
            paymentPath = match ? invoicePaymentPath(match[1]) : null;
            sessionStorage.removeItem('pending_invoice_payment_path');
          } catch { /* a normal login remains possible if session storage is unavailable */ }
          if (paymentPath && !registrationPlan) {
            window.location.assign(paymentPath);
            return;
          }
          const invoiceId = user?.company?.billing_status === 'pending_payment'
            ? user.company.pending_invoice_id
            : null;
          if (invoiceId) {
            if (registrationPlan) {
              saveRegistrationCredentials({
                invoiceId,
                url: `${window.location.origin}/${user?.company?.slug || ''}`.replace(/\/$/, ''),
                email: u?.email || '',
                loginMethod: 'Google-account',
              });
              window.location.assign(`/saas/registration-payment/${encodeURIComponent(invoiceId)}`);
              return;
            }
            window.location.assign('/admin/mijn_abonnement');
            return;
          }
          enterKioskAfterLogin(u, { fallback: () => nav('/admin', { replace: true, state: { user } }), navigate: nav });
        };
        // Eerste login op dit apparaat: verplicht een persoonlijke PIN kiezen.
        const st = await api.get('/auth/personal-pin/status').then((x) => x.data).catch(() => null);
        if (personalPinSetupRequired(st) && u?.role !== 'superadmin') { setPinNext(() => proceed); return; }
        proceed();
      })
      .catch(() => {
        nav('/login', { replace: true, state: { error: 'Google login mislukt — probeer opnieuw.' } });
      });
  }, [loc.hash, nav]);

  if (pinNext) return <PersonalPinSetup mandatory onDone={pinNext} />;
  if (registrationError) return (
    <div className="min-h-screen flex items-center justify-center bg-slate-50 p-4">
      <div role="alert" className="max-w-md rounded-xl bg-white p-6 text-center">
        <p className="text-sm font-bold text-slate-700">{registrationError}</p>
        <a href="/login?view=register" className="mt-4 inline-block font-bold text-orange-700">Naar registratie</a>
      </div>
    </div>
  );
  return (
    <div className="min-h-screen bg-slate-50 flex items-center justify-center">
      <div className="text-center" data-testid="auth-callback">
        <Loader2 className="w-10 h-10 text-orange-500 animate-spin mx-auto mb-3" />
        <p className="text-sm font-bold text-slate-700">Inloggen met Google…</p>
      </div>
    </div>
  );
}
