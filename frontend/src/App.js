import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { startPrinterMode } from './lib/ktp-printer';
import { startWifiRemotePrinter, stopWifiRemotePrinter } from './lib/wifi-remote-printer';
import { AuthProvider, useAuth } from './lib/auth';
import { useRegisterServiceWorker, useClearBeheerBadgeOnOpen, InstallPrompt } from './lib/pwa';
import PersonalPinSetup from './components/PersonalPinSetup';
import { usePwaManifest } from './lib/pwa-manifest';
import { useSheetSwipeToDismiss } from './lib/sheet-swipe';
import { useEffect, useState, lazy, Suspense } from 'react';
import { installGlobalTapSounds } from './lib/tap-sounds';
import RotateNotice from './components/RotateNotice';
import DemoResetTimer from './components/DemoResetTimer';
import { KtpPrintToast } from './components/KtpPrintToast';
import BrandedShell from './components/BrandedShell';
import { isMarketingHost, appUrl } from './lib/env';
import { brandedSlugFromPath, useBrandedNavigate } from './lib/branded-nav';
import { api, formatError } from './lib/api';

// LAZY LOADED ROUTES — Code-splitting per route zodat een kiosk-bezoeker
// NIET de admin-bundle hoeft te downloaden (en andersom). Initial paint
// is veel sneller: ~70-80% kleinere first bundle.
//
// Auto-recovery: als een chunk faalt (typisch na een SW-update waarbij oude
// hashed chunks vervangen zijn), herladen we 1x automatisch met een
// sessionStorage-flag zodat we geen reload-loop creëren.
function lazyWithRetry(importFn) {
  return lazy(async () => {
    try {
      return await importFn();
    } catch (err) {
      const RELOAD_KEY = 'sr_chunk_reload_attempted';
      const already = sessionStorage.getItem(RELOAD_KEY);
      if (!already) {
        sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
        window.location.reload();
        // Return een lege component terwijl de reload begint
        return { default: () => null };
      }
      // Eén reload heeft niet geholpen — toon expliciete error
      throw err;
    }
  });
}
// Clear de retry-flag bij elke succesvolle volledige load (na 5s zonder error).
if (typeof window !== 'undefined') {
  setTimeout(() => { try { sessionStorage.removeItem('sr_chunk_reload_attempted'); } catch {} }, 5000);
}

const MarketingLanding = lazyWithRetry(() => import(
  /* webpackPreload: true */
  './pages/vastgoed/MarketingLandingV2'
));
const TenantPublicLanding = lazyWithRetry(() => import('./pages/vastgoed/TenantPublicLanding'));
const PublicLandingBySlug = lazyWithRetry(() => import('./pages/vastgoed/PublicLandingBySlug'));
const OverSuriRent = lazyWithRetry(() => import('./pages/marketing/OverSuriRent'));
const LoginPage = lazyWithRetry(() => import('./pages/vastgoed/LoginPage'));
const SuperadminLogin = lazyWithRetry(() => import('./pages/vastgoed/SuperadminLogin'));
const AdminDashboard = lazyWithRetry(() => import('./pages/vastgoed/AdminDashboard'));
const KioskLayout = lazyWithRetry(() => import('./pages/vastgoed/KioskLayout'));
const CustomerDisplay = lazyWithRetry(() => import('./pages/vastgoed/CustomerDisplay'));
const LauncherKasgeld = lazyWithRetry(() => import('./pages/vastgoed/LauncherKasgeld'));
const WebLauncher = lazyWithRetry(() => import('./pages/vastgoed/WebLauncher'));
const TenantKioskLayout = lazyWithRetry(() => import('./pages/vastgoed/TenantKioskLayout'));
const ContractSignPage = lazyWithRetry(() => import('./pages/vastgoed/ContractSignPage'));
const KioskBankDetailsPage = lazyWithRetry(() => import('./pages/vastgoed/KioskBankDetailsPage'));
const TenantSignaturePage = lazyWithRetry(() => import('./pages/vastgoed/TenantSignaturePage'));
const AuthCallback = lazyWithRetry(() => import('./pages/vastgoed/AuthCallback'));
const QrLinkPage = lazyWithRetry(() => import('./pages/vastgoed/QrLinkPage'));
const SharedReceivePage = lazyWithRetry(() => import('./pages/SharedReceivePage'));
const SaaSStripeCheckout = lazyWithRetry(() => import('./pages/SaaSStripeCheckout'));
const SaaSUni5PayCheckout = lazyWithRetry(() => import('./pages/SaaSUni5PayCheckout'));
const SaaSBankCheckout = lazyWithRetry(() => import('./pages/SaaSBankCheckout'));
const SaaSRegistrationPayment = lazyWithRetry(() => import('./pages/SaaSRegistrationPayment'));
const SaaSInvoiceCheckout = lazyWithRetry(() => import('./pages/SaaSInvoiceCheckout'));
const KioskStripePay = lazyWithRetry(() => import('./pages/KioskStripePay'));
const RentCheckout = lazyWithRetry(() => import('./pages/RentCheckout'));
const Uni5PayReturn = lazyWithRetry(() => import('./pages/Uni5PayReturn'));

function SaaSCheckoutRoute() {
  const { search } = useLocation();
  return new URLSearchParams(search).get('retry') === '1'
    ? <SaaSRegistrationPayment />
    : <SaaSStripeCheckout />;
}

function LauncherKasgeldRoute() {
  const { user } = useAuth();
  if (!['admin', 'boekhouder', 'superadmin'].includes(user?.role)) {
    return <main className="min-h-screen bg-slate-50 p-8 text-center font-bold text-slate-700">Kasgeld is alleen beschikbaar voor beheerders en boekhouders.</main>;
  }
  return <LauncherKasgeld />;
}

function RouteFallback() {
  // Transparante fallback: we hebben al een HTML __pwa_splash die tot
  // ná auth blijft. Een tweede cream + ring spinner geeft alleen een
  // flikker. Dus tijdens deze korte suspense-window renderen we NIETS
  // (de PWA splash blijft eronder zichtbaar).
  return <div className="min-h-screen" style={{ background: 'transparent' }} />;
}

function AuthSessionNotice() {
  const location = useLocation();
  const isAdminRoute = !isMarketingHost()
    && location.pathname.split('/').filter(Boolean).includes('admin');
  const [checking, setChecking] = useState(false);
  const [visible, setVisible] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    if (!isAdminRoute) {
      setVisible(false);
      setMessage('');
    }
    const show = () => {
      if (isAdminRoute) setVisible(true);
    };
    window.addEventListener('surirent:auth-error', show);
    return () => window.removeEventListener('surirent:auth-error', show);
  }, [isAdminRoute]);

  const checkSession = async () => {
    setChecking(true);
    setMessage('');
    try {
      await api.get('/auth/me');
      window.location.reload();
    } catch {
      setMessage('De gegevens zijn nog niet beschikbaar. Je sessie blijft behouden; probeer het opnieuw zodra de verbinding werkt.');
    } finally {
      setChecking(false);
    }
  };

  if (!visible || !isAdminRoute) return null;
  return (
    <div role="alert" data-testid="auth-session-notice"
      className="fixed inset-x-3 top-3 z-[1000] mx-auto flex max-w-xl flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950 shadow-xl">
      <span>{message || 'Gegevens konden niet worden geladen. Je blijft ingelogd; probeer opnieuw of log zelf uit.'}</span>
      <button type="button" onClick={checkSession} disabled={checking} data-testid="auth-session-check"
        className="shrink-0 rounded-xl bg-[#FF5C00] px-4 py-2 font-bold text-white disabled:opacity-60">
        {checking ? 'Opnieuw proberen…' : 'Opnieuw proberen'}
      </button>
    </div>
  );
}

/* Per-company branded routes (path-based). Mounted under both AppRoutes and
   HybridRoutes so each bedrijf krijgt: `/c/<slug>/{login,kiosk,kiosk/huurder,kiosk/klant,admin,...}`
   met de eigen kleur + logo. Subdomain-based branding (klantnaam.surirent.sr) blijft
   ook werken via de bestaande `detectCompanySlug` + `fetchBrandingByHost`. */
function BrandedRouteTree() {
  return (
    <BrandedShell>
      <Routes>
        <Route path="" element={<LoginPage />} />
        <Route path="login" element={<LoginPage />} />
        <Route path="admin/*" element={<Protected><AdminRoute /></Protected>} />
        <Route path="launcher" element={<Protected><WebLauncher /></Protected>} />
        <Route path="launcher/kasgeld" element={<Protected><LauncherKasgeldRoute /></Protected>} />
        <Route path="saas/registration-payment/:invoiceId" element={<Protected><SaaSRegistrationPayment /></Protected>} />
        <Route path="saas/checkout/:invoiceId" element={<Protected><SaaSCheckoutRoute /></Protected>} />
        <Route path="saas/uni5pay/:invoiceId" element={<Protected><SaaSUni5PayCheckout /></Protected>} />
        <Route path="saas/bank-checkout/:invoiceId" element={<Protected><SaaSBankCheckout /></Protected>} />
        <Route path="deel-ontvangst" element={<Protected><SharedReceivePage /></Protected>} />
        <Route path="kiosk" element={<KioskLayout />} />
        <Route path="kiosk/huurder" element={<TenantKioskLayout />} />
        <Route path="kiosk/klant" element={<CustomerDisplay />} />
        {/* Legacy /huurder paths → redirect naar Huurder Kiosk (PIN-only via QR). */}
        <Route path="huurder" element={<Navigate to="../kiosk/huurder" replace />} />
        <Route path="huurder/portaal" element={<Navigate to="../kiosk/huurder" replace />} />
        <Route path="*" element={<Navigate to="" replace />} />
      </Routes>
    </BrandedShell>
  );
}

export function Protected({ children }) {
  const { user, loading, registrationReset } = useAuth();
  const location = useLocation();
  // Hide de HTML PWA splash zodra auth klaar is (user of niet — we
  // gaan hoe dan ook renderen: content OF redirect naar /login).
  useEffect(() => {
    if (!loading && typeof window !== 'undefined' && typeof window.__hidePwaSplash === 'function') {
      window.__hidePwaSplash();
    }
  }, [loading]);
  if (loading) {
    // Transparant tijdens auth-check → de PWA HTML splash blijft
    // zichtbaar zodat er geen visuele "flip" is tussen splash en app.
    return <div className="min-h-screen" style={{ background: 'transparent' }} />;
  }
  if (!user) {
    if (registrationReset) {
      return <Navigate to={isMarketingHost() ? '/?register=1' : '/login?view=register'} replace />;
    }
    const invoiceMatch = location.pathname.match(/^\/saas\/registration-payment\/([a-zA-Z0-9_-]+)\/?$/);
    if (invoiceMatch) {
      return <Navigate to={`/login?view=login&invoice=${encodeURIComponent(invoiceMatch[1])}`} replace />;
    }
    // Preserve branded slug context. Wanneer de admin afmeldt vanaf
    // `/<slug>/admin/...` sturen we hem naar `/<slug>/login` ipv de
    // generieke `/login` (anders verliest hij zijn bedrijfs-kleuren/PIN).
    const slug = brandedSlugFromPath(location.pathname);
    const target = slug ? `/${slug}/login` : '/login';
    return <Navigate to={target} replace />;
  }
  const pendingPayment = user._billing_status === 'pending_payment'
    || user.active_company?.billing_status === 'pending_payment'
    || user.company?.billing_status === 'pending_payment';
  const trialExpired = user._billing_trial_choice === true && !user.staff;
  const isPaymentRoute = /\/saas\/(?:registration-payment|checkout|uni5pay|bank-checkout)\//.test(location.pathname);
  const isSubscriptionRoute = /\/admin\/mijn_abonnement(?:\/|$)/.test(location.pathname)
    || (/\/admin\/instellingen\/?$/.test(location.pathname) && location.hash === '#abonnement');
  if ((pendingPayment || trialExpired) && !isPaymentRoute && !isSubscriptionRoute) {
    const invoiceId = user.active_company?.pending_invoice_id || user.company?.pending_invoice_id;
    return <Navigate to={invoiceId
      ? `/saas/checkout/${encodeURIComponent(invoiceId)}?retry=1`
      : '/admin/mijn_abonnement'} replace />;
  }
  return children;
}

function PwaManifestSync() {
  const { user } = useAuth();
  usePwaManifest(user?.role === 'superadmin' ? 'superadmin' : undefined);
  return null;
}

const KIOSK_ADMIN_DESTINATIONS = {
  overview: 'overzicht',
  locations: 'locaties',
  apartments: 'appartementen',
  tenants: 'huurders',
  contracts: 'contracten',
  payments: 'betalingen',
  invoices: 'facturen',
  payment_plans: 'regelingen',
  deposits: 'borg',
  maintenance: 'onderhoud',
  kasgeld: 'kasgeld',
  employees: 'werknemers',
  notifications: 'notificaties',
  instellingen: 'instellingen',
  settings: 'instellingen',
  branding: 'instellingen',
  mijn_landing: 'instellingen',
  setup_wizard: 'instellingen',
  business_info: 'instellingen',
  backup_restore: 'instellingen',
  nfc: 'nfc',
};

const KIOSK_ADMIN_SECTIONS = {
  mijn_landing: 'landing',
  setup_wizard: 'setup',
  business_info: 'bedrijf',
  branding: 'branding',
  backup_restore: 'backup',
  settings: 'integraties',
};

export function AdminRoute() {
  const { user, logout } = useAuth();
  const location = useLocation();
  const navigate = useBrandedNavigate();
  const [error, setError] = useState('');
  const [needsLogin, setNeedsLogin] = useState(false);
  const [openingLogin, setOpeningLogin] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const segments = location.pathname.split('/').filter(Boolean);
  const adminIndex = segments.indexOf('admin');
  const legacyTab = adminIndex >= 0 ? segments[adminIndex + 1] : '';
  const subscriptionLink = legacyTab === 'mijn_abonnement'
    || (legacyTab === 'instellingen' && location.hash === '#abonnement');
  const destination = subscriptionLink ? '' : KIOSK_ADMIN_DESTINATIONS[legacyTab] || '';
  const legacySection = KIOSK_ADMIN_SECTIONS[legacyTab];

  useEffect(() => {
    if (!user || user.role === 'superadmin') return undefined;
    let cancelled = false;
    setError('');
    setNeedsLogin(false);

    (async () => {
      try {
        if (user.role === 'admin' || user.role === 'boekhouder') {
          const companyId = localStorage.getItem('active_company_id');
          const { data } = await api.post('/auth/admin-to-kiosk', companyId ? { company_id: companyId } : {});
          if (!data?.token) throw new Error('Kiosk Beheer kon niet worden geopend.');
          localStorage.setItem('kiosk_token', data.token);
          localStorage.setItem('kiosk_company', JSON.stringify(data.company || {}));
          localStorage.setItem('pwa_preferred_role', 'kiosk');
          if (!localStorage.getItem('admin_token')) localStorage.setItem('kiosk_admin_cookie', '1');
        }
        if (cancelled) return;
        const params = new URLSearchParams(location.search);
        if (subscriptionLink) params.set('subscription', '1');
        if (destination) params.set('admin', destination);
        else params.delete('admin');
        const query = params.toString();
        const hash = subscriptionLink ? '' : location.hash || (legacySection ? `#${legacySection}` : '');
        navigate(`/kiosk${query ? `?${query}` : ''}${hash}`, { replace: true });
      } catch (e) {
        if (!cancelled) {
          setError(formatError(e, 'Kiosk Beheer kon niet worden geopend.'));
          setNeedsLogin(e?.response?.status === 401);
        }
      }
    })();

    return () => { cancelled = true; };
  }, [user, destination, legacySection, subscriptionLink, location.search, location.hash, navigate, attempt]);

  const openLogin = async () => {
    setOpeningLogin(true);
    try {
      await logout();
      navigate('/login', { replace: true });
    } catch (e) {
      setError(formatError(e, 'Het inlogscherm kon niet worden geopend.'));
      setOpeningLogin(false);
    }
  };

  if (user?.role === 'superadmin') return <AdminDashboard />;

  return (
    <div className="min-h-screen flex items-center justify-center bg-slate-50 p-6">
      <div className="max-w-md text-center">
        {!error ? (
          <div className="text-sm font-bold text-slate-600">Kiosk Beheer wordt geopend…</div>
        ) : (
          <>
            <h1 className="text-lg font-black text-slate-900">Kiosk Beheer is niet beschikbaar</h1>
            <p className="mt-2 text-sm text-slate-600">{error}</p>
            <button type="button" disabled={openingLogin}
              onClick={needsLogin ? openLogin : () => setAttempt((value) => value + 1)}
              className="mt-5 rounded-xl bg-[#FF5C00] px-5 py-3 text-sm font-black text-white disabled:opacity-50">
              {openingLogin ? 'Inlogscherm openen…' : needsLogin ? 'Opnieuw inloggen' : 'Opnieuw proberen'}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function MarketingRoutes() {
  // surirent.sr only serves the marketing landing.
  return (
    <Routes>
      <Route path="/" element={<MarketingLanding />} />
      <Route path="/functies" element={<MarketingLanding />} />
      <Route path="/contact" element={<MarketingLanding />} />
      <Route path="/over-ons" element={<MarketingLanding />} />
      <Route path="/handleiding" element={<MarketingLanding />} />
      <Route path="/kennisbank/huuradministratie-suriname" element={<MarketingLanding />} />
      <Route path="/kennisbank/huurinkomsten-bijhouden" element={<MarketingLanding />} />
      <Route path="/app/download" element={<MarketingLanding />} />
      <Route path="/algemene-voorwaarden" element={<MarketingLanding />} />
      <Route path="/privacy" element={<MarketingLanding />} />
      <Route path="/saas/registration-payment/:invoiceId" element={<Protected><SaaSRegistrationPayment /></Protected>} />
      <Route path="/saas/factuur-betalen/:invoiceId" element={<SaaSInvoiceCheckout />} />
      <Route path="/saas/checkout/:invoiceId" element={<Protected><SaaSCheckoutRoute /></Protected>} />
      <Route path="/over-surirent" element={<OverSuriRent />} />
      <Route path="/superadmin" element={<Navigate to="/superadmin/login" replace />} />
      <Route path="/superadmin/login" element={<SuperadminLogin />} />
      <Route path="/site/:slug" element={<PublicLandingBySlug />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

/**
 * useTenantLandingResolver — checkt of het huidige Host (window.location.hostname)
 * een custom_domain is van een bedrijf. Returns:
 *   - { status: 'checking' } initially
 *   - { status: 'tenant', company, apartments, content } als er een match is
 *   - { status: 'none' } anders (val terug op normal routing)
 *
 * Skip op bekende system hosts (surirent.sr, *.surirent.sr, emergent preview, localhost).
 */
function useTenantLandingResolver() {
  const [state, setState] = useState({ status: 'checking' });
  useEffect(() => {
    const host = (typeof window !== 'undefined' ? window.location.hostname : '').toLowerCase();
    // Skip system hosts om onnodige API call te besparen.
    const SYSTEM = ['surirent.sr', 'app.surirent.sr', 'localhost', '127.0.0.1'];
    const isSystem = SYSTEM.some((s) => host === s || host.endsWith('.' + s))
      || host.includes('emergentagent.com')
      || host.includes('.preview.');
    if (isSystem) { setState({ status: 'none' }); return; }
    let cancel = false;
    (async () => {
      try {
        const backend = process.env.REACT_APP_BACKEND_URL || '';
        // Prefer /company-landing (heeft ook apartments + landing content).
        // Als backend nog niet is uitgerold met custom_domain fallback,
        // val terug op /domain-resolve om ten minste de slug te vinden.
        let res = await fetch(`${backend}/api/public/company-landing`, {
          headers: { 'X-Forwarded-Host': host },
        });
        let data = res.ok ? await res.json() : { found: false };
        if (!data.found) {
          // Fallback: pak alleen de slug via de lichtgewicht resolver.
          const r2 = await fetch(`${backend}/api/public/domain-resolve?host=${encodeURIComponent(host)}`);
          const d2 = r2.ok ? await r2.json() : { found: false };
          if (d2.found && d2.slug) {
            data = {
              found: true,
              company: { slug: d2.slug, name: d2.name, branding: { primary_color: d2.primary_color, logo_url: d2.logo_url, app_name: d2.app_name } },
              apartments: [],
              content: null,
            };
          }
        }
        if (cancel) return;
        if (data.found) {
          setState({ status: 'tenant', ...data });
        } else {
          setState({ status: 'none' });
        }
      } catch {
        if (!cancel) setState({ status: 'none' });
      }
    })();
    return () => { cancel = true; };
  }, []);
  return state;
}

export function RootLandingRoute({ fallback, hostname = window.location.hostname }) {
  return hostname.toLowerCase() === 'admin.surirent.sr'
    ? <Navigate to="/superadmin/login" replace />
    : fallback;
}

function AppRoutes() {
  // app.surirent.sr serves the kiosk + admin + tenant portal + contract sign.
  // On preview / local dev, all routes are reachable under the same domain.
  //
  // === Emergent Google OAuth callback detectie ===
  // Als de URL een `#session_id=...` fragment heeft (Emergent redirect ons
  // hier terug), rendered we AuthCallback synchroon tijdens render — vóór
  // ProtectedRoute of AuthProvider kan draaien. Zo voorkomen we een race
  // waar /auth/me een 401 gaf omdat de cookie nog niet was gezet.
  const _routeLoc = useLocation();
  if ((_routeLoc.hash || '').includes('session_id=')) {
    return <AuthCallback />;
  }
  return (
    <Routes>
      <Route path="/" element={<RootLandingRoute fallback={<LoginPage />} />} />
      <Route path="/login" element={<LoginPage />} />
      <Route path="/app/download" element={<MarketingLanding />} />
      <Route path="/superadmin" element={<Navigate to="/superadmin/login" replace />} />
      <Route path="/superadmin/login" element={<SuperadminLogin />} />
      <Route path="/landing-preview" element={<TenantPublicLanding />} />
      <Route path="/site/:slug" element={<PublicLandingBySlug />} />
      <Route path="/admin/*" element={<Protected><AdminRoute /></Protected>} />
      <Route path="/launcher" element={<Protected><WebLauncher /></Protected>} />
      <Route path="/launcher/kasgeld" element={<Protected><LauncherKasgeldRoute /></Protected>} />
      <Route path="/launcher/*" element={<Navigate to="/login" replace />} />
      <Route path="/saas/registration-payment/:invoiceId" element={<Protected><SaaSRegistrationPayment /></Protected>} />
      <Route path="/saas/factuur-betalen/:invoiceId" element={<SaaSInvoiceCheckout />} />
      <Route path="/saas/checkout/:invoiceId" element={<Protected><SaaSCheckoutRoute /></Protected>} />
      <Route path="/saas/uni5pay/:invoiceId" element={<Protected><SaaSUni5PayCheckout /></Protected>} />
      <Route path="/saas/bank-checkout/:invoiceId" element={<Protected><SaaSBankCheckout /></Protected>} />
      <Route path="/betalen/:token" element={<KioskStripePay />} />
      <Route path="/kiosk" element={<KioskLayout />} />
      <Route path="/kiosk/huurder" element={<TenantKioskLayout />} />
      <Route path="/kiosk/klant" element={<CustomerDisplay />} />
      <Route path="/klantenscherm" element={<CustomerDisplay />} />
      <Route path="/c/:slug/*" element={<BrandedRouteTree />} />
      <Route path="/onderteken/:token" element={<ContractSignPage />} />
      <Route path="/onderteken-huurder/:token" element={<TenantSignaturePage />} />
      <Route path="/auth/callback" element={<AuthCallback />} />
      <Route path="/qr-link" element={<QrLinkPage />} />
      {/* Web Share Target endpoint — ontvangt bestanden gedeeld vanuit
          andere apps (WhatsApp, camera, foto's) via de PWA share-sheet. */}
      <Route path="/deel-ontvangst" element={<Protected><SharedReceivePage /></Protected>} />
      {/* Legacy /huurder paths → redirect naar Huurder Kiosk (PIN-only via QR). */}
      <Route path="/huurder" element={<Navigate to="/kiosk/huurder" replace />} />
      <Route path="/huurder/portaal" element={<Navigate to="/kiosk/huurder" replace />} />

      {/* Legacy /vastgoed/* redirects, so old bookmarks keep working during transition. */}
      <Route path="/vastgoed" element={<Navigate to="/" replace />} />
      <Route path="/vastgoed/login" element={<Navigate to="/login" replace />} />
      <Route path="/vastgoed/admin/*" element={<Navigate to="/admin" replace />} />
      <Route path="/vastgoed/kiosk" element={<Navigate to="/kiosk" replace />} />
      <Route path="/vastgoed/kiosk/huurder" element={<Navigate to="/kiosk/huurder" replace />} />
      <Route path="/vastgoed/kiosk/klant" element={<Navigate to="/kiosk/klant" replace />} />

      {/* Nieuw: branded routes als short-path `/<slug>/*`.
          MOET als laatste vóór de 404-catch staan zodat alle exacte paden
          (login, admin, kiosk, etc.) eerst matchen. Gereserveerde slugs
          worden in BrandedShell als 404 afgehandeld. */}
      <Route path="/:slug/*" element={<BrandedRouteTree />} />

      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

function HybridRoutes() {
  // On a single-domain deployment (preview / local), we expose both worlds:
  // - `/` shows marketing landing
  // - All app paths reachable directly (/login, /admin, /kiosk, ...)
  return (
    <Routes>
      <Route path="/" element={<RootLandingRoute fallback={<MarketingLanding />} />} />
      <Route path="/functies" element={<MarketingLanding />} />
      <Route path="/contact" element={<MarketingLanding />} />
      <Route path="/over-ons" element={<MarketingLanding />} />
      <Route path="/handleiding" element={<MarketingLanding />} />
      <Route path="/kennisbank/huuradministratie-suriname" element={<MarketingLanding />} />
      <Route path="/kennisbank/huurinkomsten-bijhouden" element={<MarketingLanding />} />
      <Route path="/app/download" element={<MarketingLanding />} />
      <Route path="/algemene-voorwaarden" element={<MarketingLanding />} />
      <Route path="/privacy" element={<MarketingLanding />} />
      <Route path="/login" element={<LoginPage />} />
      <Route path="/superadmin" element={<Navigate to="/superadmin/login" replace />} />
      <Route path="/superadmin/login" element={<SuperadminLogin />} />
      <Route path="/landing-preview" element={<TenantPublicLanding />} />
      <Route path="/site/:slug" element={<PublicLandingBySlug />} />
      <Route path="/admin/*" element={<Protected><AdminRoute /></Protected>} />
      <Route path="/launcher" element={<Protected><WebLauncher /></Protected>} />
      <Route path="/launcher/kasgeld" element={<Protected><LauncherKasgeldRoute /></Protected>} />
      <Route path="/launcher/*" element={<Navigate to="/login" replace />} />
      <Route path="/saas/registration-payment/:invoiceId" element={<Protected><SaaSRegistrationPayment /></Protected>} />
      <Route path="/saas/factuur-betalen/:invoiceId" element={<SaaSInvoiceCheckout />} />
      <Route path="/saas/checkout/:invoiceId" element={<Protected><SaaSCheckoutRoute /></Protected>} />
      <Route path="/saas/uni5pay/:invoiceId" element={<Protected><SaaSUni5PayCheckout /></Protected>} />
      <Route path="/saas/bank-checkout/:invoiceId" element={<Protected><SaaSBankCheckout /></Protected>} />
      <Route path="/kiosk" element={<KioskLayout />} />
      <Route path="/kiosk/huurder" element={<TenantKioskLayout />} />
      <Route path="/kiosk/klant" element={<CustomerDisplay />} />
      <Route path="/klantenscherm" element={<CustomerDisplay />} />
      <Route path="/assistent" element={<Navigate to="/login" replace />} />
      <Route path="/c/:slug/*" element={<BrandedRouteTree />} />
      <Route path="/onderteken/:token" element={<ContractSignPage />} />
      <Route path="/onderteken-huurder/:token" element={<TenantSignaturePage />} />
      {/* Emergent Google OAuth callback — MOET expliciet gerouteerd zijn
          vóór `/:slug/*` anders wordt `auth` als bedrijfscode gelezen en
          crasht de flow met "Onbekend bedrijf 404". */}
      <Route path="/auth/callback" element={<AuthCallback />} />
      <Route path="/qr-link" element={<QrLinkPage />} />
      {/* Web Share Target endpoint — ontvangt bestanden gedeeld vanuit
          andere apps via de PWA share-sheet (foto's, PDF's). */}
      <Route path="/deel-ontvangst" element={<Protected><SharedReceivePage /></Protected>} />
      {/* Legacy /huurder paths → redirect naar Huurder Kiosk (PIN-only via QR). */}
      <Route path="/huurder" element={<Navigate to="/kiosk/huurder" replace />} />
      <Route path="/huurder/portaal" element={<Navigate to="/kiosk/huurder" replace />} />

      {/* Legacy /vastgoed/* redirects */}
      <Route path="/vastgoed" element={<Navigate to="/" replace />} />
      <Route path="/vastgoed/login" element={<Navigate to="/login" replace />} />
      <Route path="/vastgoed/admin/*" element={<Navigate to="/admin" replace />} />
      <Route path="/vastgoed/kiosk" element={<Navigate to="/kiosk" replace />} />
      <Route path="/vastgoed/kiosk/huurder" element={<Navigate to="/kiosk/huurder" replace />} />
      <Route path="/vastgoed/kiosk/klant" element={<Navigate to="/kiosk/klant" replace />} />

      {/* Nieuw: branded routes als short-path `/<slug>/*` — moet als laatste. */}
      <Route path="/:slug/*" element={<BrandedRouteTree />} />

      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

export default function App() {
  const { pathname, search } = useLocation();
  useRegisterServiceWorker();
  useClearBeheerBadgeOnOpen();
  useSheetSwipeToDismiss();
  // Globale tik-geluiden voor elke knop + keypad + text-input. Werkt
  // op iPhone PWA, Android PWA en desktop. Gebruiker kan uitschakelen
  // via /admin/notifications.
  useEffect(() => { installGlobalTapSounds(); }, []);
  // KT-V520: printer-modus ook zonder ingelogde medewerker (APK zet de vlag soms iets later).
  useEffect(() => { startPrinterMode(); const t = setTimeout(startPrinterMode, 3000); return () => clearTimeout(t); }, []);
  useEffect(() => { startWifiRemotePrinter(); return () => stopWifiRemotePrinter(); }, []);
  const mode = isMarketingHost() ? 'marketing' : (appUrl() ? 'app' : 'hybrid');
  // Tenant custom-domain detectie — als de huidige hostname een geregistreerd
  // custom_domain is van een bedrijf, renderen we DIRECT TenantPublicLanding
  // ipv de standaard routes. Skipt zichzelf op system hosts.
  const tenant = useTenantLandingResolver();
  if ((pathname === '/kiosk' || pathname === '/kiosk/huurder')
      && new URLSearchParams(search).get('uni5pay_return') === '1') {
    return <Suspense fallback={<RouteFallback />}><Uni5PayReturn /></Suspense>;
  }
  if (/^\/huur\/[^/]+\/?$/.test(pathname)) {
    return <Suspense fallback={<RouteFallback />}><Routes>
      <Route path="/huur/:token" element={<RentCheckout key={pathname} />} />
    </Routes></Suspense>;
  }
  if (pathname === '/bankgegevens' || pathname === '/bankgegevens/') {
    return <Suspense fallback={<RouteFallback />}><KioskBankDetailsPage /></Suspense>;
  }
  // NB: we hiden de PWA HTML splash NIET meer op tenant.status change,
  // want daarna kan BrandedShell nog even bezig zijn met de company-
  // lookup wat een tweede spinner zou tonen. In plaats daarvan roept
  // elke top-level page-component (LoginPage, KioskLayout, Admin,
  // TenantKiosk) `window.__hidePwaSplash()` in zijn eigen mount-
  // useEffect. Zo blijft de splash zichtbaar tot er écht content
  // getoond wordt.
  if (tenant.status === 'checking') {
    return <RouteFallback />;
  }
  if (tenant.status === 'tenant' && tenant.role === 'marketing') {
    // Marketing-domein: publieke website van de tenant. Alle andere paden
    // gaan naar het login-domein (of het slug-pad als dat niet is ingesteld).
    const loginBase = tenant.login_url || '';
    const slug = tenant.company?.slug || '';
    const company = { ...tenant.company, login_url: tenant.login_url || null };
    if (window.location.pathname !== '/' && window.location.pathname !== '/landing-preview') {
      const rest = window.location.pathname + window.location.search;
      window.location.replace(loginBase ? `${loginBase}${rest}` : `/${slug}/login`);
      return <RouteFallback />;
    }
    return (
      <Suspense fallback={<RouteFallback />}>
        <TenantPublicLanding company={company} apartments={tenant.apartments || []}
          content={tenant.content || {}} editMode={false} />
      </Suspense>
    );
  }
  if (tenant.status === 'tenant') {
    // Bij een custom-domain visit renderen we de volledige branded app zoals
    // wanneer je via `/{slug}/...` zou binnenkomen — landing, login, kiosk,
    // huurder-portal en admin werken allemaal onder het custom domein.
    // De resolved slug wordt uit `tenant.company.slug` gehaald.
    const slug = tenant.company?.slug || '';
    return (
      <AuthProvider>
        <PwaManifestSync />
        <AuthSessionNotice />
        <Suspense fallback={<RouteFallback />}>
          <Routes>
            {/* Root op custom domain = inlogscherm van het bedrijf */}
            <Route path="/" element={<Navigate to={`/${slug}/login`} replace />} />
            {/* Alle overige app-paden gaan door BrandedRouteTree met de
                pre-resolved slug — die zit in de path zodat useParams() nog
                gewoon werkt in BrandedShell. We prefix intern zonder URL wijziging. */}
            <Route path="/login" element={<Navigate to={`/${slug}/login`} replace />} />
            <Route path="/superadmin" element={<Navigate to="/superadmin/login" replace />} />
            <Route path="/superadmin/login" element={<SuperadminLogin />} />
            <Route path="/landing-preview" element={<TenantPublicLanding />} />
            <Route path="/admin/*" element={<Navigate to={`/${slug}/admin`} replace />} />
            <Route path="/kiosk" element={<Navigate to={`/${slug}/kiosk`} replace />} />
            <Route path="/kiosk/huurder" element={<Navigate to={`/${slug}/kiosk/huurder`} replace />} />
            <Route path="/kiosk/klant" element={<CustomerDisplay />} />
            <Route path="/klantenscherm" element={<CustomerDisplay />} />
            <Route path="/huurder" element={<Navigate to={`/${slug}/kiosk/huurder`} replace />} />
            <Route path="/onderteken/:token" element={<ContractSignPage />} />
            <Route path="/onderteken-huurder/:token" element={<TenantSignaturePage />} />
            {/* Emergent Google OAuth callback — óók op custom domains
                (www.surirent.sr etc.) moet /auth/callback direct matchen
                zodat 'auth' niet als slug wordt geïnterpreteerd. */}
            <Route path="/auth/callback" element={<AuthCallback />} />
            <Route path="/qr-link" element={<QrLinkPage />} />
            {/* Branded routes matchen door — zelfde als HybridRoutes */}
            <Route path="/:slug/*" element={<BrandedRouteTree />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Suspense>
        <InstallPrompt />
        <PersonalPinSetup />
        <RotateNotice />
        <KtpPrintToast />
        <DemoResetTimer />
      </AuthProvider>
    );
  }
  return (
    <AuthProvider>
      <PwaManifestSync />
      <AuthSessionNotice />
      <Suspense fallback={<RouteFallback />}>
        {mode === 'marketing' && <MarketingRoutes />}
        {mode === 'app' && <AppRoutes />}
        {mode === 'hybrid' && <HybridRoutes />}
      </Suspense>
      <InstallPrompt />
      <PersonalPinSetup />
      <RotateNotice />
        <KtpPrintToast />
        <DemoResetTimer />
    </AuthProvider>
  );
}
