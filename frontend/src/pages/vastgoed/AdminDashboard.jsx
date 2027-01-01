import { useState, useEffect, useCallback, useRef, useMemo, useContext, lazy, Suspense } from 'react';
import { createPortal } from 'react-dom';
import { KioskFxCtx, FxRow, FxIconBtn, FxEmpty } from '../../components/KioskFx';
import { hostConfirm } from '../../components/EmbedConfirm';
import { useEmbedConfirm } from '../../components/EmbedConfirm';
import { useLocation } from 'react-router-dom';
import { useBrandedNavigate } from '../../lib/branded-nav';
import { availableInstellingenSections, activeInstellingenSection } from './admin/instellingenSections';
import SaasPageHeader from './admin/SaasPageHeader';
import { SaasDesktopSidebar, SaasDashboardTopbar } from './admin/SaasDesktopNavigation';
import { useBadge } from '../../lib/pwa';
import { useAutoRefresh } from '../../lib/auto-refresh';
import {
  Building2, Users, Receipt, LayoutDashboard, LogOut, Plus, Trash2, Pencil,
  X, Check, Loader2, Search, Home, Banknote, KeySquare, ChevronRight, ChevronDown, Wallet, CreditCard,
  FileText, ShieldCheck, Wrench, FileSignature, Bell, Briefcase, Mail,
  Power, Menu, MoreHorizontal, MapPin, Paintbrush,
  Gauge, Activity, Clock as ClockIcon, Monitor, QrCode,
  ReceiptText, UsersRound, Building, Calendar, ArrowLeft, RefreshCw,
  AlertCircle, UserPlus, TrendingUp, ArrowUpRight, Package,
  ScanLine, Settings as SettingsIcon, Image as ImageIcon, PenTool, MessageCircle,
  UserCircle, Sparkles, Scissors, BookOpen,
} from 'lucide-react';
import { ArchivedTenants } from '../../components/TenantMoveOut';
import Cropper from 'react-easy-crop';
import { api, formatError, fmtMoney, MONTHS_NL } from '../../lib/api';
import { idOcrProviderLabel, postIdOcr } from '../../lib/idOcr';
import { useAuth } from '../../lib/auth';
import { useHidePwaSplash } from '../../lib/use-hide-pwa-splash';
import { resolveLogoUrl, readCachedBranding } from '../../lib/branding';
import { PWA_ONBOARDING_KEY } from '../../components/PwaOnboarding';
import { EmailDialog, SendDialog } from '../../components/EmailDialog';
import { ListSkeleton } from '../../components/ListSkeleton';
import KioskTablePagination, { KIOSK_TABLE_PAGE_SIZE } from '../../components/KioskTablePagination';
import KeyboardSafeModal from '../../components/KeyboardSafeModal';
import OnboardingModal from '../../components/OnboardingModal';
import KioskManual from '../../components/KioskManual';
import { useApiSWR, usePrefetchAdmin } from '../../lib/swr';
import { usePagedList, LoadMoreSentinel, useDebounced } from '../../lib/use-paged-list';
import { mutate as swrGlobalMutate } from 'swr';
import { useLivePulse } from '../../lib/live-pulse';
import { useAdminEvents, closeAdminEvents } from '../../lib/admin-events';
import './superadmin-console.css';

// ─────────────────────────────────────────────────────────────────────
// LAZY-LOADED TAB COMPONENTEN
// Iedere admin-tab is een aparte code-chunk. React laadt de JS pas
// wanneer de user de tab daadwerkelijk opent → drastisch kleinere
// initial bundle (Overzicht laadt zonder Facturen/Betalingen/etc code).
//
// ANTI-FLICKER: we exporteren de import-loaders zodat AdminDashboard
// ze bij mount kan prefetchen (zie `prefetchAdminChunks` hieronder).
// Tegen de tijd dat de user een tab aanklikt is de chunk al geladen
// → geen Suspense-fallback flash bij tabwissel.
// ─────────────────────────────────────────────────────────────────────
const loadContracts = () => import('./admin/Contracts');
const loadInvoices = () => import('./admin/Invoices');
const loadPayments = () => import('./admin/Payments');
const loadBankReconciliation = () => import('./admin/BankReconciliation');
const loadEmployees = () => import('./admin/Employees');
const loadDeposits = () => import('./admin/Deposits');
const loadMaintenance = () => import('./admin/Maintenance');
const loadKasgeld = () => import('./admin/Kasgeld');
const loadPaymentPlans = () => import('./admin/PaymentPlans');
const loadPower = () => import('./admin/PowerControl');
const loadCompanies = () => import('./admin/Companies');
const Contracts = lazy(loadContracts);
const Invoices = lazy(loadInvoices);
const Payments = lazy(loadPayments);
const BankReconciliation = lazy(loadBankReconciliation);
const Employees = lazy(loadEmployees);
const Deposits = lazy(loadDeposits);
const Maintenance = lazy(loadMaintenance);
const Kasgeld = lazy(loadKasgeld);
const PaymentPlans = lazy(loadPaymentPlans);
const TenantPaymentForm = lazy(() => loadPayments().then((module) => ({ default: module.PaymentForm })));
const TenantPaymentPlanForm = lazy(() => loadPaymentPlans().then((module) => ({ default: module.CreatePlanSheet })));
const TenantDepositForm = lazy(() => loadDeposits().then((module) => ({ default: module.DepositForm })));
const TenantInvoiceForm = lazy(() => import('./admin/invoices/InvoiceForm'));
const PowerAdmin = lazy(loadPower);
const Companies = lazy(loadCompanies);
const KioskUtilityOrders = lazy(() => import('../../components/KioskUtilityOrders'));

const ADMIN_TAB_LOADERS = [
  loadContracts, loadInvoices, loadPayments, loadBankReconciliation, loadEmployees, loadDeposits,
  loadMaintenance, loadKasgeld, loadNotifications, loadPaymentPlans, loadCompanies,
];

// Kiosk chunks — worden geprefetcht wanneer de beheerder inlogt, zodat
// "Open Kiosk" instant opent zonder chunk-download te hoeven wachten.
const KIOSK_LOADERS = [
  () => import('./KioskLayout'),
];

/**
 * prefetchAdminChunks — laadt alle admin-tab chunks in de achtergrond zodra
 * de browser idle is. Gebruikt requestIdleCallback wanneer beschikbaar,
 * anders een korte setTimeout. Zo is er GEEN Suspense-fallback flash
 * bij de eerste tabwissel — de JS staat al in het cache-geheugen.
 */
function prefetchAdminChunks() {
  const runAll = () => [...ADMIN_TAB_LOADERS, ...KIOSK_LOADERS].forEach((l) => {
    try { l(); } catch { /* niet-fataal */ }
  });
  if (typeof window === 'undefined') return;
  if ('requestIdleCallback' in window) {
    window.requestIdleCallback(runAll, { timeout: 2000 });
  } else {
    setTimeout(runAll, 300);
  }
}

/**
 * KeepAliveTab — mount het `children` component éénmalig bij eerste
 * activatie, en verberg het daarna met `display:none` in plaats van te
 * unmounten. Voordelen:
 *   • Geen re-fetch / re-mount bij tabwissel → geen skeleton flash
 *   • React state, scroll-positie én SWR data blijven behouden
 *   • Bij eerste bezoek van een tab wordt het component pas gemount
 *     (dus geen upfront cost voor tabs die de user nooit opent)
 */
function KeepAliveTab({ active, tabId, currentTab, children }) {
  const seenRef = useRef(false);
  if (active) seenRef.current = true;
  // Niet renderen totdat de tab minstens één keer actief is geweest.
  if (!seenRef.current) return null;
  const shown = currentTab === tabId;
  return (
    <div style={{ display: shown ? 'block' : 'none' }} aria-hidden={!shown}>
      {children}
    </div>
  );
}

// =====================================================================
// SaasPlaceholder — tijdelijke pagina met beheerder-look voor SaaS tabs
// die nog volledig gebouwd moeten worden. Toont een lege-state kaart met
// icoon + titel + subtitel + "Binnenkort beschikbaar" badge.
// =====================================================================
function SaasPlaceholder({ title, subtitle, icon: Icon }) {
  return (
    <div className="space-y-4 pb-24 sm:pb-6">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-2xl sm:text-3xl font-black text-slate-900 tracking-tight">{title}</h1>
          <p className="text-sm text-slate-500 mt-0.5">{subtitle}</p>
        </div>
        <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-amber-100 text-amber-800">
          🚧 Binnenkort beschikbaar
        </span>
      </div>
      <div className="bg-white rounded-2xl p-16 text-center shadow-sm border border-slate-100">
        {Icon && <Icon className="w-16 h-16 mx-auto text-slate-300 mb-4" />}
        <p className="text-slate-700 font-black text-lg">{title}</p>
        <p className="text-sm text-slate-500 mt-2 max-w-md mx-auto">
          Deze sectie wordt momenteel opgebouwd. In de volgende fase krijgt deze pagina
          de volledige functionaliteit inclusief filter-pillen, card-lijst en acties —
          zelfde look als de Beheerder omgeving.
        </p>
      </div>
    </div>
  );
}

// =====================================================================
// SaasClients — alle admin-gebruikers van klanten op het platform.
// Zelfde card-lijst design als Beheerder Huurders/Contracten.
// =====================================================================
function SaasClients() {
  const { activeCompanyId } = useAuth();
  const [items, setItems] = useState([]);
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState('all'); // all | active | inactive
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const { data } = await api.get('/superadmin/clients');
      setItems(Array.isArray(data) ? data : []);
    } catch (e) {
      setError(formatError(e));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);
  const scopedItems = activeCompanyId
    ? items.filter((client) => client.company_id === activeCompanyId)
    : items;
  const bySearch = scopedItems.filter((c) =>
    !q || (c.name || '').toLowerCase().includes(q.toLowerCase())
      || (c.email || '').toLowerCase().includes(q.toLowerCase())
      || (c.company_name || '').toLowerCase().includes(q.toLowerCase()));
  const filtered = bySearch.filter((c) => {
    if (filter === 'active') return c.is_active !== false;
    if (filter === 'inactive') return c.is_active === false;
    return true;
  });
  const counts = {
    all: bySearch.length,
    active: bySearch.filter((c) => c.is_active !== false).length,
    inactive: bySearch.filter((c) => c.is_active === false).length,
  };
  return (
    <div className="space-y-4 pb-24 sm:pb-6" data-testid="saas-clients-page">
      <div>
        <h1 className="text-2xl sm:text-3xl font-black text-slate-900">Klanten</h1>
        <p className="text-sm text-slate-500 mt-0.5">{scopedItems.length} admin-gebruikers{activeCompanyId ? ' bij dit bedrijf.' : ' over alle bedrijven op het platform.'}</p>
      </div>
      <div className="relative max-w-md">
        <Search className="w-4 h-4 text-slate-400 absolute left-4 top-1/2 -translate-y-1/2" />
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Zoek op naam, e-mail of bedrijf" data-testid="saas-client-search"
          className="w-full h-11 pl-11 pr-4 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none bg-white text-sm" />
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        {[
          { v: 'all', l: 'Alles', c: counts.all },
          { v: 'active', l: 'Actief', c: counts.active },
          { v: 'inactive', l: 'Inactief', c: counts.inactive },
        ].map((f) => (
          <button key={f.v} onClick={() => setFilter(f.v)}
            data-testid={`saas-client-filter-${f.v}`}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition ${
              filter === f.v ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
            }`}>
            {f.l}
            <span className={`text-[10px] font-black px-1.5 py-0.5 rounded-full ${filter === f.v ? 'bg-white/20 text-white' : 'bg-white text-slate-500'}`}>{f.c}</span>
          </button>
        ))}
      </div>

      {error && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900" role="alert">
          <span>{error}</span>
          <button type="button" onClick={load} disabled={loading} className="rounded-lg border border-amber-200 bg-white px-3 py-1.5 text-xs font-bold disabled:opacity-50">
            Opnieuw proberen
          </button>
        </div>
      )}
      {loading ? (
        <div className="bg-white rounded-2xl p-10 text-center shadow-sm">
          <Loader2 className="w-8 h-8 mx-auto text-slate-300 animate-spin" />
        </div>
      ) : error && items.length === 0 ? (
        <div className="rounded-2xl bg-white p-10 text-center shadow-sm">
          <Users className="mx-auto mb-2 h-12 w-12 text-amber-300" />
          <p className="font-semibold text-slate-500">Klanten konden niet worden geladen.</p>
        </div>
      ) : filtered.length === 0 ? (
        <div className="bg-white rounded-2xl p-10 text-center shadow-sm">
          <Users className="w-12 h-12 mx-auto text-slate-300 mb-2" />
          <p className="text-slate-500 font-semibold">Geen klanten gevonden.</p>
        </div>
      ) : (
        <div className="space-y-2">
          {filtered.map((c) => {
            const initials = (c.name || c.email || '?').split(/[\s@]/).filter(Boolean).map((s) => s[0]).slice(0, 2).join('').toUpperCase();
            const active = c.is_active !== false;
            return (
              <div key={c.id} data-testid={`saas-client-${c.id}`}
                className="w-full bg-white hover:bg-slate-50 rounded-2xl shadow-sm p-4 flex items-center gap-3 border border-slate-100 transition">
                <div className={`w-11 h-11 rounded-xl flex items-center justify-center shrink-0 font-black text-sm ${
                  active ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-500'
                }`}>
                  {initials}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <p className="font-black text-slate-900 truncate">{c.name || c.email}</p>
                    <span className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded ${
                      active ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-200 text-slate-600'
                    }`}>{active ? 'Actief' : 'Inactief'}</span>
                    {c.role === 'admin' && (
                      <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded bg-orange-100 text-[#FF5C00]">Admin</span>
                    )}
                  </div>
                  <p className="text-xs text-slate-500 mt-0.5 truncate">
                    {c.email} · {c.company_name || 'Geen bedrijf'}{c.company_slug ? ` (/${c.company_slug})` : ''}
                  </p>
                </div>
                <div className="text-right shrink-0">
                  <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">Laatst ingelogd</p>
                  <p className="text-xs text-slate-600 font-semibold">
                    {c.last_login_at ? new Date(c.last_login_at).toLocaleDateString('nl-NL') : 'Nooit'}
                  </p>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// =====================================================================
// SaasContracts — abonnement-contracten met platform-klanten. Toont voor
// elk bedrijf status van hun SaaS-abonnement (actief/trial/verlopen).
// =====================================================================
const SAAS_CONTRACT_FILTERS = [
  ['all', 'Alles'], ['active', 'Actief'], ['trial', 'Proefperiode'],
  ['past_due', 'Openstaand'], ['expired', 'Verlopen'], ['cancelled', 'Opgezegd'],
];

function SaasContractFilters({ filter, onFilterChange, counts, mobile = false }) {
  return (
    <div className="flex min-w-0 items-center gap-1.5 overflow-x-auto" aria-label="Contracten filteren">
      {SAAS_CONTRACT_FILTERS.map(([value, label]) => (
        <button key={value} type="button" onClick={() => onFilterChange(value)}
          aria-pressed={filter === value}
          data-testid={`saas-contract-${mobile ? 'mobile-' : ''}filter-${value}`}
          className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-bold ${
            filter === value ? 'bg-orange-500 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
          }`}>
          {label} <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-black ${filter === value ? 'bg-white/20 text-white' : 'bg-white text-slate-500'}`}>{counts[value]}</span>
        </button>
      ))}
    </div>
  );
}

function SaasContracts({ items, setItems, filter }) {
  const { activeCompanyId } = useAuth();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const { data } = await api.get('/companies');
      setItems(Array.isArray(data) ? data : []);
    } catch (e) {
      setError(formatError(e));
    } finally {
      setLoading(false);
    }
  }, [setItems]);
  useEffect(() => { load(); }, [load]);
  const bs = (c) => (c.billing_status || 'trial').toLowerCase();
  const scopedItems = activeCompanyId
    ? items.filter((company) => company.id === activeCompanyId)
    : items;
  const filtered = scopedItems.filter((c) => filter === 'all' || bs(c) === filter);
  return (
    <div className="space-y-4 pb-24 sm:pb-6" data-testid="saas-contracts-page">
      <SaasPageHeader title="Contracten" icon={FileSignature}
        description="Abonnementen en facturatie per bedrijf."
        badge={!loading && !error ? `${filtered.length} ${filtered.length === 1 ? 'bedrijf' : 'bedrijven'}` : null} />
      {error && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900" role="alert">
          <span>{error}</span>
          <button type="button" onClick={load} disabled={loading} className="rounded-lg border border-amber-200 bg-white px-3 py-1.5 text-xs font-bold disabled:opacity-50">
            Opnieuw proberen
          </button>
        </div>
      )}
      {loading ? (
        <div className="rounded-2xl bg-white p-10 text-center shadow-sm">
          <Loader2 className="mx-auto h-8 w-8 animate-spin text-slate-300" />
        </div>
      ) : error && items.length === 0 ? (
        <div className="rounded-2xl bg-white p-10 text-center shadow-sm">
          <FileSignature className="mx-auto mb-2 h-12 w-12 text-amber-300" />
          <p className="font-semibold text-slate-500">Contracten konden niet worden geladen.</p>
        </div>
      ) : filtered.length === 0 ? (
        <div className="bg-white rounded-2xl p-10 text-center shadow-sm">
          <FileSignature className="w-12 h-12 mx-auto text-slate-300 mb-2" />
          <p className="text-slate-500 font-semibold">Geen contracten in deze filter.</p>
        </div>
      ) : (
        <div className="grid gap-3 md:grid-cols-2 2xl:grid-cols-3">
          {filtered.map((c) => {
            const s = bs(c);
            const statusClasses = {
              active: { icon: 'bg-emerald-50 text-emerald-700', pill: 'bg-emerald-100 text-emerald-700' },
              trial: { icon: 'bg-amber-50 text-amber-700', pill: 'bg-amber-100 text-amber-700' },
              past_due: { icon: 'bg-amber-50 text-amber-700', pill: 'bg-amber-100 text-amber-700' },
              expired: { icon: 'bg-red-50 text-red-700', pill: 'bg-red-100 text-red-700' },
              cancelled: { icon: 'bg-slate-100 text-slate-600', pill: 'bg-slate-200 text-slate-700' },
            };
            const classes = statusClasses[s] || { icon: 'bg-slate-100 text-slate-600', pill: 'bg-slate-200 text-slate-700' };
            const renewalDate = c.subscription_renews_at || c.next_billing_at;
            const billingDate = renewalDate
              ? `Volgende factuur ${new Date(renewalDate).toLocaleDateString('nl-NL')}`
              : s === 'trial' && c.trial_ends_at
                ? `Proefperiode tot ${new Date(c.trial_ends_at).toLocaleDateString('nl-NL')}`
                : '';
            return (
              <div key={c.id} data-testid={`saas-contract-${c.id}`}
                className="flex w-full min-w-0 flex-wrap items-center gap-3 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm transition hover:border-orange-200">
                <div className={`w-11 h-11 rounded-xl ${classes.icon} flex items-center justify-center shrink-0`}>
                  <FileSignature className="w-5 h-5" />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <p className="font-black text-slate-900 truncate">{c.name}</p>
                    <span className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded ${classes.pill}`}>{s.replace('_', ' ')}</span>
                    {c.plan && <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded bg-slate-200 text-slate-700">{c.plan}</span>}
                  </div>
                  <p className="text-xs text-slate-500 mt-0.5 truncate">
                    /{c.slug} · {c.contact_email || c.owner_email || 'geen e-mail'}
                    {billingDate ? ` · ${billingDate}` : ''}
                  </p>
                </div>
                <p className="text-sm font-black text-slate-900 text-right shrink-0">
                  {c.stats?.tenants ?? '—'} huurders
                </p>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// =====================================================================
// SaasEmployees — interne SuriRent medewerkers (superadmins).
// =====================================================================
function SaasEmployees() {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const { data } = await api.get('/superadmin/employees');
      setItems(Array.isArray(data) ? data : []);
    } catch (e) {
      setError(formatError(e));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);
  return (
    <div className="space-y-4 pb-24 sm:pb-6" data-testid="saas-employees-page">
      <SaasPageHeader title="Werknemers" icon={Users}
        description="Interne medewerkers met toegang tot het platform."
        badge={!loading && !error ? `${items.length} ${items.length === 1 ? 'medewerker' : 'medewerkers'}` : null} />
      {error && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900" role="alert">
          <span>{error}</span>
          <button type="button" onClick={load} disabled={loading} className="rounded-lg border border-amber-200 bg-white px-3 py-1.5 text-xs font-bold disabled:opacity-50">
            Opnieuw proberen
          </button>
        </div>
      )}
      {loading ? (
        <div className="rounded-2xl bg-white p-10 text-center shadow-sm">
          <Loader2 className="mx-auto h-8 w-8 animate-spin text-slate-300" />
        </div>
      ) : error && items.length === 0 ? (
        <div className="rounded-2xl bg-white p-10 text-center shadow-sm">
          <Users className="mx-auto mb-2 h-12 w-12 text-amber-300" />
          <p className="font-semibold text-slate-500">Werknemers konden niet worden geladen.</p>
        </div>
      ) : items.length === 0 ? (
        <div className="bg-white rounded-2xl p-10 text-center shadow-sm">
          <Users className="w-12 h-12 mx-auto text-slate-300 mb-2" />
          <p className="text-slate-500 font-semibold">Nog geen interne staff toegevoegd.</p>
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {items.map((u) => {
            const initials = (u.name || u.email || '?').split(/[\s@]/).filter(Boolean).map((s) => s[0]).slice(0, 2).join('').toUpperCase();
            return (
              <div key={u.id} data-testid={`saas-emp-${u.id}`}
                className="flex w-full min-w-0 items-center gap-3 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
                <div className="w-12 h-12 rounded-2xl bg-orange-50 text-orange-700 flex items-center justify-center shrink-0 font-black text-sm">
                  {initials}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <p className="font-black text-slate-900 truncate">{u.name || u.email}</p>
                    <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded bg-orange-100 text-[#FF5C00]">Superadmin</span>
                  </div>
                  <p className="text-xs text-slate-500 mt-0.5 truncate">{u.email}</p>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// =====================================================================
// SaasNotifications — platform-brede waarschuwingen. Aggregeert OCR-queue,
// verlopen trials en openstaande facturen tot een actie-lijst.
// =====================================================================
function SaasNotifications() {
  const { activeCompanyId } = useAuth();
  const [alerts, setAlerts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    const [overviewResult, presenceResult] = await Promise.allSettled([
      api.get('/superadmin/overview'),
      api.get('/superadmin/online-status'),
    ]);
    const list = [];
    const failures = [];
    if (overviewResult.status === 'fulfilled') {
      const overview = overviewResult.value.data || {};
      if (!activeCompanyId && overview.pending_ocr > 0) {
        list.push({ severity: 'amber', title: `${overview.pending_ocr} OCR-mismatches wachten op goedkeuring`, tab: 'saas_pending' });
      }
      if (!activeCompanyId && overview.overdue_invoices > 0) {
        list.push({ severity: 'red', title: `${overview.overdue_invoices} vervallen facturen`, tab: 'saas_invoices' });
      }
    } else {
      failures.push(`Platformmeldingen: ${formatError(overviewResult.reason)}`);
    }
    if (presenceResult.status === 'fulfilled') {
      const companies = presenceResult.value.data?.companies || [];
      const scopedCompanies = activeCompanyId
        ? companies.filter((company) => company.id === activeCompanyId)
        : companies;
      const expiringTrials = scopedCompanies.filter((company) => {
        if (company.billing_status !== 'trial' || !company.trial_ends_at) return false;
        const days = (new Date(company.trial_ends_at).getTime() - Date.now()) / 86400000;
        return days >= 0 && days <= 3;
      });
      if (expiringTrials.length > 0) {
        list.push({ severity: 'amber', title: `${expiringTrials.length} proefperiodes verlopen binnen 3 dagen`, tab: 'companies' });
      }
    } else {
      failures.push(`Proefperiodes: ${formatError(presenceResult.reason)}`);
    }
    setAlerts(list);
    setError(failures.join(' · '));
    setLoading(false);
  }, [activeCompanyId]);
  useEffect(() => { load(); }, [load]);
  const nav = (t) => window.dispatchEvent(new CustomEvent('saas-nav', { detail: t }));
  return (
    <div className="space-y-4 pb-24 sm:pb-6" data-testid="saas-notifications-page">
      <SaasPageHeader title="Notificaties" icon={Bell}
        description="Meldingen die aandacht vragen op het platform."
        badge={!loading && !error ? `${alerts.length} openstaand` : null} />
      {error && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900" role="alert">
          <span>{error}</span>
          <button type="button" onClick={load} disabled={loading} className="rounded-lg border border-amber-200 bg-white px-3 py-1.5 text-xs font-bold disabled:opacity-50">
            Opnieuw proberen
          </button>
        </div>
      )}
      {loading ? (
        <div className="rounded-2xl bg-white p-10 text-center shadow-sm">
          <Loader2 className="mx-auto h-8 w-8 animate-spin text-slate-300" />
        </div>
      ) : error && alerts.length === 0 ? (
        <div className="rounded-2xl bg-white p-10 text-center shadow-sm" role="status">
          <AlertCircle className="mx-auto mb-2 h-12 w-12 text-amber-300" />
          <p className="font-semibold text-slate-500">Meldingen konden niet volledig worden geladen.</p>
        </div>
      ) : alerts.length === 0 ? (
        <div className="bg-white rounded-2xl p-10 text-center shadow-sm">
          <Bell className="w-12 h-12 mx-auto text-emerald-300 mb-2" />
          <p className="text-slate-500 font-semibold">Alles onder controle — geen openstaande meldingen.</p>
        </div>
      ) : (
        <div className="space-y-2">
          {alerts.map((a, i) => {
            const classes = a.severity === 'red'
              ? { border: 'border-red-500', icon: 'bg-red-50 text-red-700' }
              : { border: 'border-amber-500', icon: 'bg-amber-50 text-amber-700' };
            return (
              <button key={i} onClick={() => nav(a.tab)}
                data-testid={`saas-alert-${i}`}
                className={`w-full text-left bg-white hover:bg-slate-50 rounded-2xl shadow-sm p-4 flex items-center gap-3 border-l-4 ${classes.border} border-t border-r border-b border-slate-100`}>
                <div className={`w-11 h-11 rounded-xl ${classes.icon} flex items-center justify-center shrink-0`}>
                  <AlertCircle className="w-5 h-5" />
                </div>
                <div className="flex-1 min-w-0">
                  <p className="font-black text-slate-900">{a.title}</p>
                  <p className="text-xs text-slate-500 mt-0.5">Klik om naar de pagina te gaan</p>
                </div>
                <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" />
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}


const loadInstellingenHub = () => import('./admin/InstellingenHub');
const loadLocations = () => import('./admin/Locations');
const loadSubscriptions = () => import('./admin/Subscriptions');
const loadSaasOverview = () => import('./admin/SaasOverview');
const loadSaasKasregister = () => import('./admin/SaasKasregister');
const loadSaasSettings = () => import('./admin/SaasSettings');
const loadSaasClientPayments = () => import('./admin/SaasClientPayments');
const loadLandingEditor = () => import('./admin/LiveLandingEditor');
const loadPlansAdmin = () => import('./admin/PlansAdmin');
const InstellingenHub = lazy(loadInstellingenHub);
const Locations = lazy(loadLocations);
const Subscriptions = lazy(loadSubscriptions);
const SaasOverview = lazy(loadSaasOverview);
const SaasKasregister = lazy(loadSaasKasregister);
const SaasSettings = lazy(loadSaasSettings);
const SaasClientPayments = lazy(loadSaasClientPayments);
const LandingEditor = lazy(loadLandingEditor);
const PlansAdmin = lazy(loadPlansAdmin);
ADMIN_TAB_LOADERS.push(
  loadInstellingenHub, loadLocations, loadSubscriptions, loadSaasOverview,
  loadSaasKasregister, loadSaasSettings, loadSaasClientPayments, loadLandingEditor, loadPlansAdmin,
);
import SetupWizardSheet from './admin/SetupWizardSheet';
import MyUrlCard from '../../components/MyUrlCard';
import ImpersonationBanner from '../../components/ImpersonationBanner';
import LiveIndicator from '../../components/LiveIndicator';
import SubscriptionBell from '../../components/SubscriptionBell';
import PendingApprovalBell from '../../components/PendingApprovalBell';
import QuickPayButton from '../../components/QuickPayButton';
import PhotoUpload from '../../components/PhotoUpload';
import { installPendingApprovalDingListener } from '../../lib/notify-sound';
import { useForegroundPendingNotify } from '../../lib/foreground-notify';
import { useMorningBriefing } from '../../lib/morning-briefing';
import { useApprovalNotifySync } from '../../lib/approval-notify-sync';
import { installFcmApk } from '../../lib/fcm-apk';
import { TenantNfcCard } from '../../components/TenantNfcCard';
import { setIosStatusBar } from '../../lib/ios-status-bar';

const BASE_TABS = [
  { id: 'overview', label: 'Overzicht', icon: LayoutDashboard },
  { id: 'locations', label: 'Locaties', icon: MapPin },
  { id: 'portfolio', label: 'Huurders & appartementen', icon: UsersRound },
  { id: 'contracts', label: 'Contracten', icon: FileSignature },
  { id: 'maintenance', label: 'Onderhoud', icon: Wrench },
  { id: 'power', label: 'Stroom', icon: Power },
  { id: 'employees', label: 'Werknemers', icon: Users },
  { id: 'instellingen', label: 'Instellingen', icon: SettingsIcon },
];
const FINANCIAL_TABS = [
  { id: 'payments', label: 'Betalingen', icon: Receipt },
  { id: 'invoices', label: 'Facturen', icon: FileText },
  { id: 'payment_plans', label: 'Betalingsregelingen', icon: Calendar },
  { id: 'deposits', label: 'Borg', icon: ShieldCheck },
  { id: 'kasgeld', label: 'Kasgeld', icon: Wallet },
];
const SUPER_TABS = [
  { id: 'saas_overview', label: 'Dashboard', icon: LayoutDashboard },
  { id: 'companies', label: 'Bedrijven', icon: Briefcase },
  { id: 'plans', label: 'Pakketten', icon: Package },
  { id: 'saas_contracts', label: 'Contracten', icon: FileSignature },
  { id: 'saas_payments', label: 'Betalingen', icon: Banknote },
  { id: 'saas_invoices', label: 'Facturen', icon: Receipt },
  { id: 'saas_payment_plans', label: 'Betalingsregelingen', icon: Calendar },
  { id: 'saas_kasgeld', label: 'Kasgeld', icon: Wallet },
  { id: 'saas_client_payments', label: 'Klant-betaalstatus', icon: CreditCard },
  { id: 'saas_employees', label: 'Werknemers', icon: Users },
  { id: 'saas_notifications', label: 'Notificaties', icon: Bell },
  { id: 'saas_pending', label: 'OCR-goedkeuring', icon: ScanLine },
  { id: 'landing_editor', label: 'Landing Editor', icon: Paintbrush },
  { id: 'saas_settings', label: 'Instellingen', icon: SettingsIcon },
  { id: 'saas_kiosk', label: 'Kasregister', icon: Monitor },
];

const TENANTS_TAB = { id: 'tenants', label: 'Huurders', icon: Users };

function getTabsFor(user) {
  if (user?.role === 'superadmin') return SUPER_TABS;
  if (user?.role === 'boekhouder') {
    return [...BASE_TABS.filter((t) => t.id === 'overview'), ...FINANCIAL_TABS, TENANTS_TAB];
  }
  return BASE_TABS;
}

// Sidebar sectie-groepering voor moderne layout: groepeert tabs onder
// duidelijke labels zodat de zijbalk niet als één lange lijst voelt.
const SIDEBAR_GROUPS = {
  hoofd: { label: 'Hoofd', ids: ['overview', 'locations', 'portfolio', 'tenants', 'contracts'] },
  ops: { label: 'Operaties', ids: ['maintenance', 'power', 'employees', 'notifications'] },
  account: { label: 'Account', ids: ['instellingen'] },
};
const SAAS_SIDEBAR_GROUPS = {
  saas_platform: { label: 'Platform & bedrijven', ids: ['saas_overview', 'companies', 'plans', 'saas_contracts'] },
  saas_billing: { label: 'Financieel', ids: ['saas_payments', 'saas_invoices', 'saas_payment_plans', 'saas_kasgeld', 'saas_client_payments'] },
  saas_operations: { label: 'Beheer', ids: ['saas_employees', 'saas_notifications', 'saas_pending', 'saas_kiosk'] },
  saas_content: { label: 'Website', ids: ['landing_editor'] },
  saas_account: { label: 'Instellingen', ids: ['saas_settings'] },
};
function groupTabs(tabs) {
  const byId = Object.fromEntries(tabs.map((t) => [t.id, t]));
  const groups = byId.companies ? SAAS_SIDEBAR_GROUPS : SIDEBAR_GROUPS;
  return Object.entries(groups).map(([key, group]) => ({
    key, label: group.label,
    items: group.ids.map((id) => byId[id]).filter(Boolean),
  })).filter((g) => g.items.length > 0);
}

function SidebarSettingsDropdown({ tab, isActive, activeCompany }) {
  const navigate = useBrandedNavigate();
  const location = useLocation();
  const [open, setOpen] = useState(isActive);
  useEffect(() => { if (isActive) setOpen(true); }, [isActive]);
  const activeSub = isActive ? activeInstellingenSection(location.hash, activeCompany?.limits) : null;
  const sections = availableInstellingenSections(activeCompany?.limits);
  const Icon = tab.icon;
  return (
    <div data-testid="sidebar-instellingen-dropdown">
      <button onClick={() => setOpen((o) => !o)} data-testid="tab-instellingen" aria-expanded={open}
        className={`group w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-semibold transition-colors duration-200 ${
          isActive ? 'bg-orange-50 text-[#FF5C00]' : 'text-slate-600 hover:bg-orange-50 hover:text-[#FF5C00]'}`}>
        <Icon className="w-4 h-4 shrink-0" strokeWidth={isActive ? 2.4 : 2} />
        <span className="truncate flex-1 text-left">{tab.label}</span>
        <ChevronDown className={`w-4 h-4 transition-transform duration-200 ${open ? 'rotate-180' : ''}`} />
      </button>
      <div className={`grid transition-[grid-template-rows] duration-300 ease-out ${open ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}>
        <div className="overflow-hidden">
          <div className="ml-5 mt-1 pl-3 border-l-2 border-orange-100 space-y-0.5 pb-1">
            {sections.map((s) => {
              const SIcon = s.icon;
              const on = activeSub === s.id;
              return (
                <button key={s.id} onClick={() => navigate(`/admin/instellingen#${s.id}`)}
                  data-testid={`tab-instellingen-${s.id}`}
                  className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-[13px] font-semibold transition-colors ${
                    on ? 'bg-gradient-to-r from-[#FF8A3D] to-[#FF5C00] text-white shadow-[0_8px_18px_-8px_rgba(255,92,0,0.6)]'
                      : 'text-slate-500 hover:bg-orange-50 hover:text-[#FF5C00]'}`}>
                  <SIcon className="w-3.5 h-3.5 shrink-0" strokeWidth={on ? 2.4 : 2} />
                  <span className="truncate text-left">{s.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

function Sidebar({ active, onChange, onLogout, user, tabs, badgeCount, activeCompany }) {
  const groups = groupTabs(tabs);
  const canCollapseGroups = user?.role === 'superadmin';
  const isSaasConsole = canCollapseGroups;
  const activeGroup = groups.find((group) => group.items.some((item) => item.id === active))?.key;
  const [openGroups, setOpenGroups] = useState(() => Object.fromEntries(
    groups.map((group) => [group.key, !canCollapseGroups || group.key === activeGroup]),
  ));
  useEffect(() => {
    if (canCollapseGroups && activeGroup) setOpenGroups((current) => ({ ...current, [activeGroup]: true }));
  }, [activeGroup, canCollapseGroups]);
  const pulsingTabs = useLivePulse(active);
  // Splits de bedrijfsnaam in 2 delen voor de "zwart + oranje" branding stijl.
  // Multi-woord namen: eerste woord zwart, rest oranje (bv. "GOPI APPARTEMENT'S").
  // Single-woord: split rond het midden (bv. "SuriRent" → "Suri" + "Rent").
  const fullName = activeCompany?.name
    || (user?.role === 'superadmin' ? 'Superadmin' : 'SuriRent');
  let nameA = fullName;
  let nameB = '';
  const spaceIdx = fullName.indexOf(' ');
  if (spaceIdx > 0) {
    nameA = fullName.slice(0, spaceIdx);
    nameB = fullName.slice(spaceIdx); // behoud spatie
  } else if (fullName.length >= 6) {
    const mid = Math.ceil(fullName.length / 2);
    nameA = fullName.slice(0, mid);
    nameB = fullName.slice(mid);
  }
  // Bedrijfslogo (uit Branding tab) overschrijft het standaard SuriRent-icoon
  // wanneer aanwezig. Live-update via branding-updated event uit Branding.jsx.
  const [logoUrl, setLogoUrl] = useState(() => {
    const cached = readCachedBranding();
    return cached?.logo_url || (activeCompany?.logo_url || '');
  });
  useEffect(() => {
    const refresh = () => {
      const cached = readCachedBranding();
      setLogoUrl(cached?.logo_url || activeCompany?.logo_url || '');
    };
    refresh();
    window.addEventListener('branding-updated', refresh);
    return () => window.removeEventListener('branding-updated', refresh);
  }, [activeCompany?.logo_url]);
  const resolvedLogo = resolveLogoUrl(logoUrl);
  return (
    <aside className={`hidden md:flex flex-col w-56 lg:w-64 sticky top-0 h-screen border-r shadow-[1px_0_3px_0_rgba(15,23,42,0.04)] ${
      isSaasConsole ? 'bg-[#101827] border-slate-800' : 'bg-white border-slate-100'
    }`}
      data-testid="sidebar">
      {/* HEADER — logo + bedrijfsnaam, vaste hoogte */}
      <div className={`px-5 pt-6 pb-5 flex items-center gap-3 border-b ${isSaasConsole ? 'border-slate-800' : 'border-slate-100'}`}>
        {resolvedLogo ? (
          <div className="w-12 h-12 rounded-2xl bg-white border border-slate-100 p-1.5 shadow-[0_8px_18px_-6px_rgba(15,23,42,0.10)] shrink-0 overflow-hidden"
            data-testid="sidebar-company-logo">
            <img loading="lazy" src={resolvedLogo} alt={fullName}
              className="w-full h-full object-contain"
              onError={(e) => { e.currentTarget.style.display = 'none'; }} />
          </div>
        ) : (
          <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-[#FF8A3D] to-[#C74600] p-1.5 shadow-[0_8px_18px_-6px_rgba(255,92,0,0.45)] shrink-0">
            <img loading="lazy" src="/kiosk-icons/mark-white.png" alt="Logo" className="w-full h-full object-contain" />
          </div>
        )}
        <div className="min-w-0">
          <p className="text-base font-black tracking-tight leading-tight truncate"
            data-testid="sidebar-company-name" title={fullName}>
            <span className={isSaasConsole ? 'text-white' : 'text-slate-900'}>{nameA}</span><span className="text-[#FF5C00]">{nameB}</span>
          </p>
          <p className={`text-[9px] font-bold tracking-[0.22em] uppercase ${isSaasConsole ? 'text-orange-300' : 'text-slate-500'}`}>
            {isSaasConsole ? 'Beheer' : 'Beheer Suite'}
          </p>
        </div>
      </div>

      {/* NAV — gegroepeerd */}
      <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-5" data-testid="sidebar-nav">
        {groups.map((g) => (
          <div key={g.key}>
            {canCollapseGroups ? (
              <button type="button" onClick={() => setOpenGroups((current) => ({ ...current, [g.key]: !current[g.key] }))}
                aria-expanded={!!openGroups[g.key]} data-testid={`sidebar-group-${g.key}`}
                className={`w-full flex items-center justify-between px-3 py-1.5 mb-1 text-[9px] font-black tracking-[0.22em] uppercase ${
                  isSaasConsole ? 'text-slate-500 hover:text-slate-200' : 'text-slate-400 hover:text-slate-600'
                }`}>
                <span>{g.label}</span>
                <ChevronDown className={`w-3.5 h-3.5 transition-transform ${openGroups[g.key] ? '' : '-rotate-90'}`} />
              </button>
            ) : (
              <div className={`px-3 py-1.5 mb-1 text-[9px] font-black tracking-[0.22em] uppercase ${isSaasConsole ? 'text-slate-500' : 'text-slate-400'}`}>
                {g.label}
              </div>
            )}
            <div className={`grid transition-[grid-template-rows] duration-200 ${openGroups[g.key] ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}>
              <div className="overflow-hidden space-y-0.5">
              {g.items.map((t) => {
                const Icon = t.icon;
                const isActive = active === t.id;
                const showBadge = t.id === 'notifications' && badgeCount > 0;
                const isPulsing = pulsingTabs.has(t.id);
                if (t.id === 'instellingen') {
                  return <SidebarSettingsDropdown key={t.id} tab={t} isActive={isActive} activeCompany={activeCompany} />;
                }
                return (
                  <button key={t.id} onClick={() => onChange(t.id)}
                    data-testid={`tab-${t.id}`}
                    className={`group relative w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-semibold transition-all duration-200 ${
                      isActive
                        ? 'bg-gradient-to-r from-[#FF8A3D] to-[#FF5C00] text-white shadow-[0_10px_22px_-8px_rgba(255,92,0,0.65)]'
                        : isSaasConsole
                          ? 'text-slate-300 hover:bg-slate-800 hover:text-white hover:translate-x-0.5'
                          : 'text-slate-600 hover:bg-orange-50 hover:text-[#FF5C00] hover:translate-x-0.5'
                    }`}>
                    {isActive && (
                      <span aria-hidden className="absolute -left-1 top-1/2 -translate-y-1/2 w-1 h-6 rounded-full bg-white/80" />
                    )}
                    <span className="relative shrink-0">
                      <Icon className={`w-4 h-4 transition-transform ${isActive ? '' : 'group-hover:scale-110'}`} strokeWidth={isActive ? 2.4 : 2} />
                      {showBadge && (
                        <span className="absolute -top-1.5 -right-1.5 min-w-[16px] h-4 px-1 rounded-full bg-red-500 text-white text-[10px] font-black flex items-center justify-center ring-2 ring-white"
                          data-testid="sidebar-badge">
                          {badgeCount > 9 ? '9+' : badgeCount}
                        </span>
                      )}
                      {/* Live-puls dot — SSE-broadcast heeft zojuist deze
                          collectie muteerd op een ander apparaat. Rustig
                          groen ping icoontje voor ~2.5s. Verborgen als de
                          gebruiker al op deze tab staat (die is al vers). */}
                      {isPulsing && !showBadge && (
                        <span aria-hidden data-testid={`live-pulse-${t.id}`}
                          className="absolute -top-1 -right-1 flex h-2.5 w-2.5">
                          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                          <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-emerald-500 ring-2 ring-white" />
                        </span>
                      )}
                    </span>
                    <span className="truncate flex-1 text-left">{t.label}</span>
                    {isActive && <ChevronRight className="w-3.5 h-3.5 opacity-80" />}
                  </button>
                );
              })}
              </div>
            </div>
          </div>
        ))}
      </nav>

      {/* FOOTER — user pill + logout */}
      <div className={`border-t px-3 py-3 backdrop-blur-sm ${
        isSaasConsole ? 'border-slate-800 bg-slate-950/60' : 'border-orange-100/60 bg-white/60'
      }`}>
        <div className={`flex items-center gap-2 px-3 py-2 mb-1 rounded-xl ${isSaasConsole ? 'bg-slate-900' : 'bg-orange-50/60'}`}>
          <div className="w-7 h-7 rounded-full bg-gradient-to-br from-[#FF8A3D] to-[#C74600] text-white text-[11px] font-black flex items-center justify-center shrink-0">
            {(user?.name || user?.email || '?').slice(0, 1).toUpperCase()}
          </div>
          <div className="min-w-0 flex-1">
            <p className={`text-[11px] font-bold truncate leading-tight ${isSaasConsole ? 'text-slate-100' : 'text-slate-700'}`}>{user?.name || 'Beheerder'}</p>
            <p className={`text-[10px] truncate leading-tight ${isSaasConsole ? 'text-slate-400' : 'text-slate-500'}`}>{user?.email}</p>
          </div>
          <LiveIndicator compact />
        </div>
        <button onClick={onLogout} data-testid="logout-btn"
          className={`w-full flex items-center justify-center gap-2 px-3 py-2 rounded-xl text-xs font-bold transition-all ${
            isSaasConsole ? 'text-slate-400 hover:bg-red-500/10 hover:text-red-300' : 'text-slate-500 hover:bg-red-50 hover:text-red-600'
          }`}>
          <LogOut className="w-3.5 h-3.5" /> Uitloggen
        </button>
      </div>
    </aside>
  );
}

// Top 4 tabs always visible on the mobile bottom bar. The "Meer" button opens
// a full drawer that exposes every other tab. Superadmins keep "Bedrijven"
// on the bottom bar so they always have access to the company switcher.
const MOBILE_PRIMARY_IDS = ['invoices', 'payments', 'tenants', 'apartments'];

/**
 * Eigen iconenkeuze voor de mobiele bottom-tabbar — de sidebar/icoon op de
 * Admin-pagina blijft het BASE_TABS-icoon gebruiken, maar in de bottom-bar
 * tonen we duidelijker/POS-achtige icons (banknote i.p.v. receipt etc).
 */
const MOBILE_TAB_ICON_OVERRIDES = {
  payments: Banknote,
  invoices: ReceiptText,
  tenants: UsersRound,
  apartments: Building,
};
const MOBILE_SUPER_PRIMARY_IDS = ['companies', 'saas_pending', 'saas_invoices'];

function MobileHeader_REMOVED({ activeCompany, user, onOpenMenu }) {
  void activeCompany; void user; void onOpenMenu;
  return null;
}

function splitNameHalf(name) {
  // Splits de bedrijfsnaam visueel in twee delen: eerste helft zwart,
  // tweede helft oranje. Probeert eerst een spatie op/na het midden te
  // vinden zodat woorden niet midden in worden opgeknipt.
  if (!name) return ['', ''];
  const mid = Math.ceil(name.length / 2);
  let idx = name.indexOf(' ', mid);
  if (idx === -1) idx = name.lastIndexOf(' ', mid);
  if (idx === -1) return [name.slice(0, mid), name.slice(mid)];
  return [name.slice(0, idx), name.slice(idx + 1)];
}

function MobileTopLogo({ user, activeCompany }) {
  // Minimalistische topbar met SuriRent-stijl: oranje pill + huis-icoon links,
  // daarnaast bedrijfsnaam (donker) + "BEHEER · PRO" subtitel waarin "BEHEER"
  // navy is en het tweede deel (plan) in brand-oranje. Geen menu-knop, geen
  // Kiosk-knop, geen Live indicator — die zitten in de "+"-sheet.
  const fullName = activeCompany?.name || (user?.role === 'superadmin' ? 'Alle bedrijven' : 'SuriRent');
  const planLabel = user?.role === 'superadmin' ? 'Superadmin' : 'Beheer';
  const planSuffix = activeCompany?.plan ? String(activeCompany.plan).toUpperCase() : 'PRO';
  return (
    <header className="md:hidden sticky top-0 z-30 bg-[#F7F8FA]"
      style={{ paddingTop: 'env(safe-area-inset-top, 0px)' }}
      data-testid="mobile-top-logo">
      <div className="px-4 md:px-8 py-3 md:py-4 landscape:py-1.5 flex items-center gap-3.5 md:gap-4 landscape:gap-2 max-w-4xl md:mx-auto md:w-full">
        <div className="w-14 h-14 md:w-14 md:h-14 landscape:w-9 landscape:h-9 rounded-2xl landscape:rounded-xl bg-gradient-to-br from-[#FF8A3D] to-[#C74600] p-2 md:p-2 landscape:p-1 shadow-[0_6px_14px_-4px_rgba(255,92,0,0.45)] shrink-0">
          <img loading="lazy" src="/kiosk-icons/mark-white.png" alt="SuriRent" className="w-full h-full object-contain" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-xl md:text-2xl landscape:text-sm font-black tracking-tight leading-tight truncate text-slate-900" data-testid="mobile-top-name">
            {fullName}
          </p>
          <p className="text-[11px] md:text-sm landscape:text-[10px] font-bold tracking-[0.14em] uppercase truncate mt-1 text-slate-400">
            {planLabel}<span className="text-slate-300"> · </span>{planSuffix}
          </p>
        </div>
        {user?.role !== 'superadmin' && (
          <div className="flex items-center gap-2 md:gap-3 landscape:gap-1.5 shrink-0">
            <PendingApprovalBell />
            <SubscriptionBell />
          </div>
        )}
      </div>
    </header>
  );
}

function MobileSheet({ open, onClose, active, onChange, onLogout, onManual, user, tabs, activeCompany, badgeCount }) {
  const navigate = useBrandedNavigate();
  const location = useLocation();
  const [settingsOpen, setSettingsOpen] = useState(active === 'instellingen');
  const groups = user?.role === 'superadmin'
    ? groupTabs(tabs)
    : [{ key: 'main', label: '', items: tabs }];
  if (!open) return null;
  return (
    <div className="md:hidden fixed inset-0 z-50" data-testid="mobile-sheet">
      <div className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm animate-fade-in" onClick={onClose} />
      <aside
        className="absolute left-0 right-0 bottom-0 sm:left-1/2 sm:right-auto sm:-translate-x-1/2 sm:w-[520px] md:w-[640px] bg-white rounded-t-3xl shadow-[0_-24px_60px_-12px_rgba(15,23,42,0.35)] flex flex-col animate-slide-up overflow-hidden"
        style={{ maxHeight: '85dvh' }}
      >
        {/* Handle / grip */}
        <div className="pt-2 pb-1 flex justify-center">
          <div className="w-10 h-1 rounded-full bg-slate-300" />
        </div>

        {/* HEADER — company name + Live + Kiosk-shortcut + close */}
        <div className="px-5 md:px-6 pt-2 pb-3 md:pb-4 flex items-center gap-3 md:gap-4">
          <div className="w-11 h-11 md:w-14 md:h-14 rounded-2xl bg-gradient-to-br from-[#FF8A3D] to-[#C74600] p-1.5 md:p-2 shadow-md shrink-0">
            <img loading="lazy" src="/kiosk-icons/mark-white.png" alt="SuriRent" className="w-full h-full object-contain" />
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 min-w-0">
              <p className="text-base md:text-xl font-black text-slate-900 leading-tight truncate">
                {activeCompany?.name || (user?.role === 'superadmin' ? 'Alle bedrijven' : 'SuriRent')}
              </p>
              <LiveIndicator compact />
            </div>
            <p className="text-[10px] md:text-xs text-[#FF5C00] font-bold tracking-[0.18em] uppercase truncate">
              {user?.role === 'superadmin' ? 'Superadmin' : 'Beheer'}{activeCompany?.plan ? ` · ${activeCompany.plan}` : ''}
            </p>
          </div>
          <button onClick={onClose} data-testid="mobile-sheet-close"
            className="w-9 h-9 md:w-10 md:h-10 rounded-full bg-slate-100 hover:bg-slate-200 flex items-center justify-center shrink-0">
            <X className="w-4 h-4 md:w-5 md:h-5 text-slate-600" />
          </button>
        </div>

        {/* QUICK-ACTIONS */}
        {user?.role !== 'superadmin' && (
          <div className="grid grid-cols-2 gap-2 px-5 md:px-6 pb-3">
            <button type="button" onClick={() => { onClose(); onManual(); }}
              data-testid="mobile-sheet-manual"
              className="w-full inline-flex items-center justify-center gap-2 h-11 rounded-2xl border border-orange-200 bg-orange-50 text-[#C74600] font-bold text-sm active:scale-95 transition">
              <BookOpen className="w-4 h-4" /> Handleiding
            </button>
            <button
              onClick={async () => {
                try { localStorage.setItem('pwa_preferred_role', 'kiosk'); } catch { /* noop */ }
                // Vraag een kiosk-token aan via het admin-to-kiosk endpoint.
                // Admin behoudt zijn admin_token, krijgt apart kiosk_token erbij.
                try {
                  const activeCid = localStorage.getItem('active_company_id') || undefined;
                  const { data } = await api.post('/auth/admin-to-kiosk', activeCid ? { company_id: activeCid } : {});
                  if (data?.token) localStorage.setItem('kiosk_token', data.token);
                  if (data?.company) localStorage.setItem('kiosk_company', JSON.stringify(data.company));
                } catch (e) {
                  alert('Kon kiosk niet openen: ' + (e?.response?.data?.detail || e.message));
                  return;
                }
                onClose();
                navigate('/kiosk');
              }}
              data-testid="mobile-sheet-kiosk"
              className="w-full inline-flex items-center justify-center gap-2 h-11 md:h-13 md:py-3 rounded-2xl bg-gradient-to-br from-[#FF8A3D] to-[#FF5C00] text-white font-bold text-sm md:text-base shadow-[0_10px_24px_-8px_rgba(255,92,0,0.6)] active:scale-95 transition"
            >
              <Monitor className="w-4 h-4 md:w-5 md:h-5" /> Open Kiosk
            </button>
          </div>
        )}

        {/* TABS — gegroepeerd zodat de superadmin-modules vindbaar blijven */}
        <div className="flex-1 overflow-y-auto px-3 md:px-5 pb-2">
          <div className="space-y-4">
          {groups.map((group) => (
            <section key={group.key} data-testid={`sheet-group-${group.key}`}>
              {group.label && <h3 className="px-1 mb-2 text-[10px] font-black uppercase tracking-[0.18em] text-slate-400">{group.label}</h3>}
              <div className="grid grid-cols-3 md:grid-cols-4 gap-2 md:gap-3">
            {group.items.map((t) => {
              const Icon = t.icon;
              const isActive = active === t.id;
              const showBadge = t.id === 'notifications' && badgeCount > 0;
              return (
                <button
                  key={t.id}
                  onClick={() => {
                    if (t.id === 'instellingen') { setSettingsOpen((o) => !o); return; }
                    onChange(t.id); onClose();
                  }}
                  data-testid={`tab-sheet-${t.id}`}
                  className={`relative flex flex-col items-center justify-center gap-1.5 md:gap-2 py-4 md:py-5 rounded-2xl text-xs md:text-sm font-bold transition-all active:scale-95 ${
                    isActive
                      ? 'bg-gradient-to-br from-[#FF8A3D] to-[#FF5C00] text-white shadow-[0_8px_20px_-5px_rgba(255,92,0,0.55)]'
                      : 'bg-slate-50 text-slate-700 hover:bg-orange-50 hover:text-[#FF5C00]'
                  }`}
                >
                  <span className="relative">
                    <Icon className={`w-5 h-5 md:w-6 md:h-6 ${isActive ? '' : 'text-slate-500'}`} strokeWidth={isActive ? 2.4 : 2} />
                    {showBadge && (
                      <span className="absolute -top-1.5 -right-2 min-w-[16px] h-4 px-1 rounded-full bg-red-500 text-white text-[10px] font-black flex items-center justify-center ring-2 ring-white">
                        {badgeCount > 9 ? '9+' : badgeCount}
                      </span>
                    )}
                  </span>
                  <span className="text-center leading-tight text-[11px] md:text-[13px]">{t.label}</span>
                </button>
              );
            })}
              </div>
            </section>
          ))}
          </div>
          {settingsOpen && (
            <div className="mt-3 rounded-2xl bg-orange-50/60 border border-orange-100 p-2 animate-fade-in" data-testid="sheet-instellingen-list">
              <p className="px-2 pt-1 pb-2 text-[10px] font-black uppercase tracking-[0.2em] text-[#FF5C00]">Instellingen</p>
              <div className="grid grid-cols-2 gap-1.5">
                {availableInstellingenSections(activeCompany?.limits).map((s) => {
                  const SIcon = s.icon;
                  const on = active === 'instellingen'
                    && activeInstellingenSection(location.hash, activeCompany?.limits) === s.id;
                  return (
                    <button key={s.id} data-testid={`tab-sheet-instellingen-${s.id}`}
                      onClick={() => { navigate(`/admin/instellingen#${s.id}`); onClose(); }}
                      className={`flex items-center gap-2 px-3 py-3 rounded-xl text-xs font-bold text-left active:scale-95 transition-transform ${
                        on ? 'bg-[#FF5C00] text-white' : 'bg-white text-slate-700'}`}>
                      <SIcon className={`w-4 h-4 shrink-0 ${on ? '' : 'text-[#FF5C00]'}`} />
                      <span className="leading-tight">{s.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* FOOTER — email + logout */}
        <div className="border-t border-slate-100 px-5 pt-3 bg-white"
          style={{ paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 0.75rem)' }}>
          <div className="flex items-center justify-between gap-2 mb-1">
            <p className="text-xs text-slate-500 truncate">{user?.email}</p>
          </div>
          <button onClick={() => { onClose(); onLogout(); }} data-testid="mobile-sheet-logout"
            className="w-full flex items-center justify-center gap-2 h-11 rounded-xl text-sm font-bold text-red-600 hover:bg-red-50 transition-all">
            <LogOut className="w-4 h-4" /> Uitloggen
          </button>
        </div>
      </aside>
    </div>
  );
}

function MobileTabBar({ active, onChange, tabs, onOpenMenu, user, badgeCount }) {
  const primaryIds = user?.role === 'superadmin' ? MOBILE_SUPER_PRIMARY_IDS : MOBILE_PRIMARY_IDS;
  const primary = primaryIds
    .map((id) => tabs.find((t) => t.id === id))
    .filter(Boolean);
  // Splits in 2 links + 2 rechts (de "+" zit in het midden).
  const left = primary.slice(0, 2);
  const right = primary.slice(2, 4);
  const pulsingTabs = useLivePulse(active);

  const renderTab = (t) => {
    const Icon = MOBILE_TAB_ICON_OVERRIDES[t.id] || t.icon;
    const isActive = active === t.id;
    const showBadge = t.id === 'notifications' && badgeCount > 0;
    const isPulsing = pulsingTabs.has(t.id);
    return (
      <button
        key={t.id}
        onClick={() => onChange(t.id)}
        data-testid={`tab-mobile-${t.id}`}
        className="relative flex flex-col items-center justify-end gap-1 landscape:gap-0.5 pt-2 md:pt-3 pb-1 md:pb-2 landscape:pt-1 landscape:pb-0.5 rounded-xl active:scale-95 transition-all"
      >
        {isActive && (
          <span
            aria-hidden
            className="absolute inset-x-2 top-1 bottom-1 rounded-xl bg-gradient-to-b from-orange-50 to-orange-100/70 shadow-[inset_0_0_0_1px_rgba(255,92,0,0.18)]"
          />
        )}
        <span className="relative">
          <Icon
            className={`transition-all ${isActive ? 'w-[26px] h-[26px] md:w-7 md:h-7 text-[#FF5C00]' : 'w-[24px] h-[24px] md:w-[26px] md:h-[26px] text-slate-500'}`}
            strokeWidth={isActive ? 2.4 : 2}
          />
          {showBadge && (
            <span className="absolute -top-1.5 -right-2 min-w-[16px] h-4 px-1 rounded-full bg-red-500 text-white text-[10px] font-black flex items-center justify-center shadow-[0_2px_6px_-1px_rgba(239,68,68,0.55)] ring-2 ring-white">
              {badgeCount > 9 ? '9+' : badgeCount}
            </span>
          )}
          {/* Live-puls dot — identiek gedrag als desktop sidebar (2.5s
              ping) maar iets kleiner geformatteerd voor de compactere
              mobiele tabbar. Notifications-badge heeft voorrang. */}
          {isPulsing && !showBadge && (
            <span aria-hidden data-testid={`live-pulse-mobile-${t.id}`}
              className="absolute -top-0.5 -right-1.5 flex h-2.5 w-2.5">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
              <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-emerald-500 ring-2 ring-white" />
            </span>
          )}
        </span>
        <span
          className={`relative text-[10px] md:text-xs leading-tight tracking-wide truncate max-w-[68px] md:max-w-[100px] transition-all ${
            isActive ? 'font-black text-[#FF5C00]' : 'font-semibold text-slate-500'
          }`}
        >
          {t.label}
        </span>
      </button>
    );
  };

  return (
    <nav
      className="md:hidden fixed bottom-0 inset-x-0 z-40"
      data-testid="mobile-tab-bar"
    >
      {/* Op iPad (md+) zwevende rounded bar i.p.v. fullwidth strip — geeft
          duidelijker visueel ruststation tussen content en navigatie. */}
      <div className="bg-white/95 backdrop-blur-xl border-t md:border md:border-orange-100 md:rounded-3xl border-slate-100 shadow-[0_-6px_22px_-12px_rgba(15,23,42,0.10)] md:shadow-[0_18px_36px_-12px_rgba(15,23,42,0.18)] md:mx-auto md:max-w-2xl md:mb-3 relative">
        {/* Brand accent line top-center */}
        <div aria-hidden className="absolute top-0 left-1/2 -translate-x-1/2 w-12 h-[3px] rounded-full bg-gradient-to-r from-[#FF8A3D] to-[#FF5C00] opacity-90 md:hidden" />

        <div
          className="grid grid-cols-5 gap-0.5 px-1.5 md:px-3 pt-3 md:pt-2 landscape:pt-1"
          style={{ paddingBottom: 'max(env(safe-area-inset-bottom, 0px), 12px)' }}
        >
        {left.map(renderTab)}

        {/* Center FAB — clean ronde + knop die uitsteekt boven de nav, met
            "Nieuw" label eronder zodat hij visueel meedoet met de andere
            tab-iconen + labels. Geen bol/uitsparing meer rondom. */}
        <div className="relative flex flex-col items-center justify-end pb-1">
          <button
            onClick={onOpenMenu}
            data-testid="mobile-fab-menu"
            aria-label="Open menu"
            className="relative -mt-6 md:-mt-8 landscape:-mt-3 w-14 h-14 md:w-16 md:h-16 landscape:w-10 landscape:h-10 rounded-full bg-gradient-to-br from-[#FF8A3D] to-[#FF5C00] text-white flex items-center justify-center shadow-[0_8px_18px_-4px_rgba(255,92,0,0.55)] active:scale-95 transition-all"
          >
            <Plus className="w-6 h-6 md:w-7 md:h-7 landscape:w-4 landscape:h-4" strokeWidth={2.8} />
            {badgeCount > 0 && (
              <span className="absolute -top-1 -right-1 min-w-[18px] md:min-w-[20px] h-[18px] md:h-5 px-1 rounded-full bg-red-500 text-white text-[10px] md:text-[11px] font-black flex items-center justify-center ring-2 ring-white"
                data-testid="mobile-fab-badge">
                {badgeCount > 9 ? '9+' : badgeCount}
              </span>
            )}
          </button>
          <span className="mt-1 text-[10px] md:text-xs font-semibold text-slate-500 tracking-wide leading-tight">
            Nieuw
          </span>
        </div>

        {right.map(renderTab)}
        </div>
      </div>
    </nav>
  );
}

function MobileTabBar_REMOVED({ active, onChange, tabs, onOpenMenu, user, badgeCount }) {
  void active; void onChange; void tabs; void onOpenMenu; void user; void badgeCount;
  return null;
}

function PageHeader({ title, subtitle, action }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-3 mb-6">
      <div>
        <h1 className="text-2xl md:text-3xl font-black text-slate-900 tracking-tight">{title}</h1>
        {subtitle && <p className="text-sm text-slate-500 mt-1">{subtitle}</p>}
      </div>
      {action}
    </div>
  );
}

// ============== Overview ==============
function StatusDonut({ paid = 0, open = 0, overdue = 0 }) {
  // Renders a 3-segment donut chart (paid=green, open=orange, overdue=slate)
  // using a single SVG with stroke-dasharray. Radius 60, circumference 2πr ≈ 377.
  const total = paid + open + overdue;
  if (total === 0) {
    return (
      <div className="flex items-center justify-center w-40 h-40 rounded-full border-8 border-slate-100">
        <div className="text-center">
          <p className="text-2xl font-black text-slate-300">0</p>
          <p className="text-xs text-slate-400">Totaal</p>
        </div>
      </div>
    );
  }
  const C = 377;
  const paidLen = (paid / total) * C;
  const openLen = (open / total) * C;
  const overdueLen = (overdue / total) * C;
  return (
    <div className="relative w-40 h-40">
      <svg viewBox="0 0 140 140" className="w-full h-full -rotate-90">
        <circle cx="70" cy="70" r="60" fill="none" stroke="#F3F4F6" strokeWidth="14" />
        {paid > 0 && (
          <circle cx="70" cy="70" r="60" fill="none" stroke="#10B981" strokeWidth="14"
            strokeDasharray={`${paidLen} ${C}`} strokeDashoffset="0" strokeLinecap="butt" />
        )}
        {open > 0 && (
          <circle cx="70" cy="70" r="60" fill="none" stroke="#FF5C00" strokeWidth="14"
            strokeDasharray={`${openLen} ${C}`} strokeDashoffset={`-${paidLen}`} strokeLinecap="butt" />
        )}
        {overdue > 0 && (
          <circle cx="70" cy="70" r="60" fill="none" stroke="#94A3B8" strokeWidth="14"
            strokeDasharray={`${overdueLen} ${C}`} strokeDashoffset={`-${paidLen + openLen}`} strokeLinecap="butt" />
        )}
      </svg>
      <div className="absolute inset-0 flex items-center justify-center">
        <div className="text-center">
          <p className="text-3xl font-black text-slate-900" data-testid="status-donut-total">{total}</p>
          <p className="text-[11px] text-slate-500 font-semibold">Totaal</p>
        </div>
      </div>
    </div>
  );
}

function StatusLegendItem({ color, label, count, percent }) {
  return (
    <div className="flex items-start gap-2.5">
      <span className="mt-1.5 inline-block w-2.5 h-2.5 rounded-full shrink-0" style={{ backgroundColor: color }} />
      <div className="min-w-0">
        <p className="text-xs font-semibold text-slate-600">{label}</p>
        <p className="text-sm font-black text-slate-900 tracking-tight">
          {count} <span className="text-xs text-slate-400 font-semibold">({percent}%)</span>
        </p>
      </div>
    </div>
  );
}

function ActivityRow({ item }) {
  const isPayment = item.type === 'payment_received';
  const Icon = isPayment ? FileText : ClockIcon;
  const amountColor = isPayment ? 'text-emerald-600' : 'text-[#FF5C00]';
  let when = '—';
  try {
    const d = new Date(item.at);
    if (!isNaN(d.getTime())) {
      when = d.toLocaleDateString('nl-NL', { day: 'numeric', month: 'short', year: 'numeric' });
    }
  } catch { /* ignore */ }
  return (
    <div className="flex items-center gap-3 py-3 border-b border-slate-100 last:border-0">
      <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${isPayment ? 'bg-emerald-50 text-emerald-600' : 'bg-orange-50 text-[#FF5C00]'}`}>
        <Icon className="w-4 h-4" />
      </div>
      <div className="flex-1 min-w-0">
        <p className="text-sm font-bold text-slate-900 truncate">{item.title}</p>
        <p className="text-xs text-slate-500 truncate">{item.subtitle}</p>
      </div>
      <div className="text-right shrink-0">
        <p className={`text-sm font-black tracking-tight ${amountColor}`}>{fmtMoney(item.amount || 0, item.currency || 'SRD')}</p>
        <p className="text-[11px] text-slate-400">{when}</p>
      </div>
    </div>
  );
}

// =====================================================================
// GlobalSearch — debounced cross-collection search for the Overview page.
// Searches huurders, appartementen en facturen (client-side fuzzy match)
// en navigeert bij klik direct naar de juiste tab.
// =====================================================================
function GlobalSearch({ variant = 'quick' }) {
  const [q, setQ] = useState('');
  const [data, setData] = useState({ tenants: [], apartments: [], invoices: [] });
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const compact = variant === 'topbar';

  // Lazy-load alle data één keer wanneer de gebruiker begint te typen.
  // Voor een SaaS van deze grootte (1-200 huurders) is dit ruim snel
  // genoeg en bespaart het multiple round-trips per keystroke.
  const loadAll = useCallback(async () => {
    if (loaded) return;
    try {
      const [t, a, i] = await Promise.all([
        api.get('/tenants'),
        api.get('/apartments'),
        api.get('/invoices'),
      ]);
      setData({ tenants: t.data || [], apartments: a.data || [], invoices: i.data || [] });
      setLoaded(true);
    } catch { /* keep empty — UI degrades gracefully */ }
  }, [loaded]);

  const norm = (s) => (s || '').toString().toLowerCase();
  const term = norm(q.trim());
  const results = term.length < 2 ? { tenants: [], apartments: [], invoices: [] } : {
    tenants: data.tenants.filter((t) =>
      norm(t.name).includes(term) || norm(t.phone).includes(term) || norm(t.email).includes(term),
    ).slice(0, 5),
    apartments: data.apartments.filter((a) =>
      norm(a.number).includes(term) || norm(a.address).includes(term),
    ).slice(0, 5),
    invoices: data.invoices.filter((i) =>
      norm(i.invoice_number).includes(term)
      || norm(i.tenant_name).includes(term)
      || norm(`${MONTHS_NL[(i.period_month || 1) - 1]} ${i.period_year}`).includes(term),
    ).slice(0, 5),
  };
  const totalResults = results.tenants.length + results.apartments.length + results.invoices.length;

  const go = (tab, focus) => {
    setQ('');
    setOpen(false);
    window.dispatchEvent(new CustomEvent('go-tab', { detail: tab }));
    // Na de tabwissel: signaleer welke entiteit geopend moet worden.
    // De target-tab luistert op `focus-entity` en opent de detail-view.
    // Kleine vertraging zodat de tab-component gemount is.
    if (focus) {
      setTimeout(() => {
        window.dispatchEvent(new CustomEvent('focus-entity', { detail: focus }));
      }, 60);
    }
  };

  return (
    <div className={compact ? 'relative w-72 xl:w-96' : 'relative'}>
      <div className={
        compact
          ? 'group flex items-center gap-2 h-10 px-3 rounded-full bg-white border border-slate-200 hover:border-[#FF5C00] focus-within:border-[#FF5C00] focus-within:ring-2 focus-within:ring-orange-100 shadow-sm transition-all'
          : 'group flex items-center gap-2.5 p-3 rounded-xl bg-gradient-to-br from-slate-50 to-slate-100/60 border border-slate-200 hover:border-[#FF5C00] focus-within:border-[#FF5C00] focus-within:ring-2 focus-within:ring-orange-100 transition-all h-full'
      }>
        {compact ? (
          <Search className="w-4 h-4 text-slate-400 shrink-0" />
        ) : (
          <div className="w-10 h-10 rounded-lg bg-white/80 flex items-center justify-center shrink-0">
            <Search className="w-5 h-5 text-[#FF5C00]" />
          </div>
        )}
        <input
          value={q}
          onChange={(e) => { setQ(e.target.value); setOpen(true); loadAll(); }}
          onFocus={() => { setOpen(true); loadAll(); }}
          onBlur={() => setTimeout(() => setOpen(false), 180)}
          data-testid="overview-global-search"
          placeholder={compact ? 'Zoeken…' : 'Zoek huurder, appartement of factuur…'}
          className={
            compact
              ? 'flex-1 min-w-0 bg-transparent outline-none text-sm font-semibold text-slate-900 placeholder:text-slate-400'
              : 'flex-1 min-w-0 bg-transparent outline-none text-sm font-bold text-slate-900 placeholder:text-slate-400 placeholder:font-semibold'
          }
        />
        {q && (
          <button onClick={() => setQ('')}
            data-testid="overview-search-clear"
            className="text-slate-400 hover:text-slate-700 shrink-0">
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      {open && term.length >= 2 && (
        <div className="absolute left-0 right-0 top-[calc(100%+6px)] z-30 bg-white rounded-2xl border border-slate-200 shadow-[0_24px_48px_-12px_rgba(15,23,42,0.18)] overflow-hidden max-h-[420px] overflow-y-auto"
          data-testid="overview-search-results">
          {totalResults === 0 ? (
            <div className="p-5 text-center text-sm text-slate-400">
              Geen resultaten voor "<span className="font-bold text-slate-600">{q}</span>"
            </div>
          ) : (
            <>
              {results.tenants.length > 0 && (
                <div className="py-1.5">
                  <p className="px-4 pt-2 pb-1 text-[10px] font-black uppercase tracking-widest text-slate-400">Huurders</p>
                  {results.tenants.map((t) => (
                    <button key={t.id} onMouseDown={(e) => e.preventDefault()}
                      onClick={() => go('tenants', { type: 'tenant', id: t.id })}
                      data-testid={`search-tenant-${t.id}`}
                      className="w-full text-left px-4 py-2.5 hover:bg-orange-50/60 flex items-center gap-3">
                      <div className="w-8 h-8 rounded-lg bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
                        <Users className="w-4 h-4" />
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-bold text-slate-900 truncate">{t.apartment_number || 'Geen appartement'}</p>
                        <p className="text-[11px] text-slate-500 truncate">
                          {t.name || 'Onbekende huurder'}
                          {t.phone ? ` · ${t.phone}` : ''}{t.email ? ` · ${t.email}` : ''}
                        </p>
                      </div>
                      <ChevronRight className="w-4 h-4 text-slate-300 shrink-0" />
                    </button>
                  ))}
                </div>
              )}
              {results.apartments.length > 0 && (
                <div className="py-1.5 border-t border-slate-100">
                  <p className="px-4 pt-2 pb-1 text-[10px] font-black uppercase tracking-widest text-slate-400">Appartementen</p>
                  {results.apartments.map((a) => (
                    <button key={a.id} onMouseDown={(e) => e.preventDefault()}
                      onClick={() => go('apartments', { type: 'apartment', id: a.id })}
                      data-testid={`search-apartment-${a.id}`}
                      className="w-full text-left px-4 py-2.5 hover:bg-orange-50/60 flex items-center gap-3">
                      <div className="w-8 h-8 rounded-lg bg-orange-100 text-[#FF5C00] flex items-center justify-center shrink-0">
                        <Building2 className="w-4 h-4" />
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-bold text-slate-900 truncate">{a.number}</p>
                        <p className="text-[11px] text-slate-500 truncate">{a.address || '—'}</p>
                      </div>
                      <ChevronRight className="w-4 h-4 text-slate-300 shrink-0" />
                    </button>
                  ))}
                </div>
              )}
              {results.invoices.length > 0 && (
                <div className="py-1.5 border-t border-slate-100">
                  <p className="px-4 pt-2 pb-1 text-[10px] font-black uppercase tracking-widest text-slate-400">Facturen</p>
                  {results.invoices.map((i) => (
                    <button key={i.id} onMouseDown={(e) => e.preventDefault()}
                      onClick={() => go('invoices', { type: 'invoice', id: i.id, tenant_id: i.tenant_id })}
                      data-testid={`search-invoice-${i.id}`}
                      className="w-full text-left px-4 py-2.5 hover:bg-orange-50/60 flex items-center gap-3">
                      <div className="w-8 h-8 rounded-lg bg-orange-100 text-[#FF5C00] flex items-center justify-center shrink-0">
                        <FileText className="w-4 h-4" />
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-bold text-slate-900 truncate">
                          {i.invoice_number || '#—'} · {MONTHS_NL[(i.period_month || 1) - 1]} {i.period_year}
                        </p>
                        <p className="text-[11px] text-slate-500 truncate">
                          {i.tenant_name || '—'} · {fmtMoney(i.amount, i.currency)}
                        </p>
                      </div>
                      <ChevronRight className="w-4 h-4 text-slate-300 shrink-0" />
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

// =====================================================================
// PaymentPlansList — toont ALLE actieve betalingsregelingen in een
// scrollable lijst op de Overzicht-pagina (vervangt het oude
// "Status Overzicht" blok). Klik op een regeling navigeert naar de
// Betalingsregelingen-tab.
// =====================================================================
function PaymentPlansList() {
  // SWR cache — instant zichtbaar bij tabwissel; SSE-broadcast triggert
  // globalMutate zodra een regeling wordt aangemaakt/gewijzigd op een
  // ander apparaat, dus polling is overbodig.
  const { data: plansData } = useApiSWR('/payment-plans?status=active');
  const plans = plansData === undefined ? null : (plansData || []);

  const go = () => window.dispatchEvent(new CustomEvent('go-tab', { detail: 'payment_plans' }));

  return (
    <div className="bg-white rounded-2xl border border-slate-100 shadow-[0_1px_4px_-2px_rgba(15,23,42,0.06)] p-4 lg:p-5 lg:col-span-2"
      data-testid="payment-plans-overview-card">
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2">
          <Calendar className="w-4 h-4 text-[#FF5C00]" />
          <p className="text-[10px] lg:text-[11px] font-bold uppercase tracking-widest text-slate-400">
            Actieve Betalingsregelingen
          </p>
          {plans && plans.length > 0 && (
            <span className="ml-1 px-2 py-0.5 rounded-full bg-orange-100 text-[10px] font-black text-[#FF5C00]"
              data-testid="payment-plans-count">{plans.length}</span>
          )}
        </div>
        <button onClick={go} data-testid="payment-plans-view-all"
          className="text-xs font-bold text-[#FF5C00] hover:underline">
          Bekijk alle →
        </button>
      </div>

      {plans === null ? (
        <div className="py-10 text-center text-sm text-slate-400">
          <Loader2 className="w-5 h-5 mx-auto mb-2 animate-spin text-slate-300" />
          Regelingen laden…
        </div>
      ) : plans.length === 0 ? (
        <div className="py-10 text-center text-sm text-slate-400">
          <Calendar className="w-6 h-6 mx-auto mb-2 text-slate-300" />
          Geen actieve betalingsregelingen
        </div>
      ) : (
        <div className="max-h-[420px] overflow-y-auto -mx-2 px-2">
          {plans.map((p) => {
            const pct = p.total_amount > 0
              ? Math.min(100, Math.round((p.paid_amount / p.total_amount) * 100))
              : 0;
            const overdue = (p.overdue_count || 0) > 0;
            return (
              <button key={p.id} onClick={go}
                data-testid={`payment-plan-${p.id}`}
                className="w-full text-left p-3 rounded-xl hover:bg-orange-50/40 border border-transparent hover:border-orange-100 transition-all mb-1.5 last:mb-0">
                <div className="flex items-start gap-3">
                  <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                    overdue ? 'bg-red-50 text-red-600' : 'bg-orange-50 text-[#FF5C00]'
                  }`}>
                    <Calendar className="w-4 h-4" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2 mb-0.5">
                      <p className="text-sm font-black text-slate-900 truncate">
                        {p.apartment_number || 'Geen appartement'}
                      </p>
                      <p className="text-sm font-black text-slate-900 shrink-0">
                        {fmtMoney(p.remaining_amount, p.currency)}
                      </p>
                    </div>
                    <p className="text-xs text-slate-500 truncate">{p.tenant_name || 'Onbekende huurder'}</p>
                    <div className="flex items-center gap-2 text-[11px]">
                      <span className="text-slate-500 font-semibold">
                        {fmtMoney(p.paid_amount, p.currency)} / {fmtMoney(p.total_amount, p.currency)}
                      </span>
                      {overdue && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-red-50 text-red-700 font-bold">
                          <AlertCircle className="w-2.5 h-2.5" />
                          {p.overdue_count} achterstand
                        </span>
                      )}
                      {p.next_due_date && !overdue && (
                        <span className="text-slate-400 font-semibold">
                          Volgende: {new Date(p.next_due_date).toLocaleDateString('nl-NL', { day: '2-digit', month: 'short' })}
                        </span>
                      )}
                    </div>
                    <div className="mt-2 h-1.5 w-full rounded-full bg-slate-100 overflow-hidden">
                      <div className={`h-full transition-all ${
                        overdue ? 'bg-gradient-to-r from-red-400 to-red-600'
                          : 'bg-gradient-to-r from-[#F8C260] to-[#FF5C00]'
                      }`} style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function Overview({ embedded = false }) {
  // SWR — instant zichtbaar bij terug-navigeren; live-sync via SSE
  // (AdminDashboard globalMutate) refresht /admin/stats automatisch
  // zodra een mutatie ergens in de app plaatsvindt. Geen polling meer.
  // Laatste stats per bedrijf lokaal bewaren → direct zichtbaar bij herladen,
  // SWR ververst daarna op de achtergrond.
  const { user: me } = useAuth();
  const statsKey = `stats_cache_${localStorage.getItem('active_company_id') || me?.company_id || me?.id || 'me'}`;
  const cached = useMemo(() => { try { return JSON.parse(localStorage.getItem(statsKey) || 'null'); } catch { return null; } }, [statsKey]);
  const { data: fresh } = useApiSWR('/admin/stats');
  const stats = fresh || cached;
  useEffect(() => { if (fresh) { try { localStorage.setItem(statsKey, JSON.stringify(fresh)); } catch { /* vol */ } } }, [fresh, statsKey]);
  const navigate = useBrandedNavigate();
  if (!stats) return <div className="text-slate-400 text-sm">Laden...</div>;

  const cards = [
    { label: 'Appartementen', value: stats.apartments_total, icon: Building2, accent: 'bg-orange-50 text-[#FF5C00]' },
    { label: 'Bezet', value: stats.apartments_occupied, icon: Home, accent: 'bg-emerald-50 text-emerald-600' },
    { label: 'Beschikbaar', value: stats.apartments_vacant, icon: KeySquare, accent: 'bg-slate-100 text-slate-600' },
    { label: 'Huurders', value: stats.tenants_total, icon: Users, accent: 'bg-amber-50 text-amber-600' },
  ];

  const byCur = stats.month_payments_by_currency || {};
  const outstandingByCur = stats.outstanding_by_currency || {};
  // Pick the dominant currency to show as the primary "Inkomsten / Openstaand" hero number.
  // Falls back to SRD if there is no data yet.
  const primaryCur = Object.keys(byCur)[0] || Object.keys(outstandingByCur)[0] || 'SRD';
  const incomeTotal = byCur[primaryCur]?.total || 0;
  const incomeCount = byCur[primaryCur]?.count || 0;
  const outstandingTotal = outstandingByCur[primaryCur]?.total || 0;
  const outstandingCount = outstandingByCur[primaryCur]?.count || 0;

  const invStatus = stats.invoice_status || { paid: 0, open: 0, overdue: 0 };
  const invTotal = invStatus.paid + invStatus.open + invStatus.overdue;
  const pct = (n) => (invTotal === 0 ? 0 : Math.round((n / invTotal) * 100));

  const occupiedPct = stats.apartments_total === 0 ? 0
    : Math.round((stats.apartments_occupied / stats.apartments_total) * 100);
  const vacantCount = stats.apartments_vacant;

  const recent = stats.recent_activity || [];

  // ===== Desktop KPI tegels =====
  const overdueCount = stats.overdue_tenants_count || 0;
  const currentMonthOpenCount = stats.current_month_open_count || 0;
  const currentMonthOpenBy = stats.current_month_open_by_currency || {};
  const currentOpenTotal = currentMonthOpenBy[primaryCur] || 0;
  const cashByCur = stats.cash_balance_by_currency || {};

  const openKioskFn = async () => {
    try { localStorage.setItem('pwa_preferred_role', 'kiosk'); } catch { /* noop */ }
    try {
      const activeCid = localStorage.getItem('active_company_id') || undefined;
      const { data } = await api.post('/auth/admin-to-kiosk', activeCid ? { company_id: activeCid } : {});
      if (data?.token) localStorage.setItem('kiosk_token', data.token);
      if (data?.company) localStorage.setItem('kiosk_company', JSON.stringify(data.company));
    } catch (e) {
      alert('Kon kiosk niet openen: ' + (e?.response?.data?.detail || e.message));
      return;
    }
    navigate('/kiosk');
  };

  return (
    <div>
      {!embedded && <PageHeader title="Overzicht" subtitle="Snelle blik op uw vastgoedportefeuille" />}

      {/* Mobile/tablet: combined "Portfolio in één oogopslag" card with 4 mini-stats */}
      <div className={`${embedded ? '' : 'lg:hidden'} bg-white rounded-2xl border border-slate-100 shadow-[0_1px_4px_-2px_rgba(15,23,42,0.06)] p-4 mb-4`} data-testid="portfolio-card-mobile">
        <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400 mb-3">Portfolio in één oogopslag</p>
        <div className="grid grid-cols-4 divide-x divide-slate-100">
          {cards.map((c) => {
            const Icon = c.icon;
            return (
              <div key={c.label} className="px-1.5 first:pl-0 last:pr-0 text-center">
                <div className={`w-10 h-10 rounded-full ${c.accent} flex items-center justify-center mx-auto mb-2`}>
                  <Icon className="w-4 h-4" />
                </div>
                <p className="text-xl font-black text-slate-900 tracking-tight" data-testid={`stat-m-${c.label.toLowerCase()}`}>{c.value}</p>
                <p className="text-[10px] text-slate-500 font-semibold mt-0.5">{c.label}</p>
              </div>
            );
          })}
        </div>
      </div>

      {/* ============================================================
          DESKTOP REDESIGN — Modern Professional · Luxe Gold/Oranje
          ============================================================
          Layout: Saldo's prominent bovenaan (luxe banking-stijl)
                  → KPI's eronder (4 tegels)
                  → Snelle acties (4 knoppen)
                  → Status overzicht + Activiteiten (bestaand)
      */}
      <div className={embedded ? 'hidden' : 'hidden lg:block'}>
        {/* ============ HERO · Kas Saldo Banking-stijl ============ */}
        <div
          className="relative overflow-hidden rounded-3xl mb-5 p-7 text-white shadow-[0_24px_60px_-24px_rgba(15,23,42,0.55)]"
          style={{
            background:
              'radial-gradient(circle at 0% 0%, #2A1A0A 0%, #1A1208 35%, #0B0805 100%)',
          }}
          data-testid="hero-cash-balance"
        >
          {/* Luxe achtergrondaccenten — goud glow */}
          <div className="pointer-events-none absolute -top-32 -right-24 w-[28rem] h-[28rem] rounded-full"
            style={{ background: 'radial-gradient(circle, rgba(255,176,99,0.32) 0%, rgba(255,92,0,0.08) 40%, transparent 70%)' }} />
          <div className="pointer-events-none absolute -bottom-24 -left-24 w-[22rem] h-[22rem] rounded-full"
            style={{ background: 'radial-gradient(circle, rgba(212,160,55,0.18) 0%, transparent 65%)' }} />
          {/* Subtiele grid noise overlay */}
          <div className="pointer-events-none absolute inset-0 opacity-[0.04]"
            style={{
              backgroundImage:
                'linear-gradient(rgba(255,255,255,0.6) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.6) 1px, transparent 1px)',
              backgroundSize: '32px 32px',
            }} />

          <div className="relative flex items-start justify-between gap-6 mb-6">
            <div>
              <div className="flex items-center gap-2.5 mb-1.5">
                <span className="w-9 h-9 rounded-xl flex items-center justify-center"
                  style={{ background: 'linear-gradient(135deg, #F8C260 0%, #D4A037 60%, #8B6914 100%)' }}>
                  <Wallet className="w-4.5 h-4.5 text-[#1A1208]" />
                </span>
                <p className="text-[10px] font-black uppercase tracking-[0.22em]"
                  style={{ color: '#F0C97A' }}>
                  Kas saldo
                </p>
              </div>
              <h2 className="text-3xl font-black tracking-tight leading-tight"
                style={{
                  background: 'linear-gradient(90deg, #FFF6D6 0%, #F8C260 60%, #D4A037 100%)',
                  WebkitBackgroundClip: 'text',
                  WebkitTextFillColor: 'transparent',
                  backgroundClip: 'text',
                }}>
                Totaal beschikbaar
              </h2>
              <p className="text-xs text-white/50 font-semibold mt-1">
                Live overzicht per valuta · Bron: Kasgeld
              </p>
            </div>
            <button onClick={() => window.dispatchEvent(new CustomEvent('go-tab', { detail: 'kasgeld' }))}
              data-testid="hero-cash-cta"
              className="group inline-flex items-center gap-2 px-4 h-10 rounded-full text-xs font-black tracking-wider uppercase transition-all border"
              style={{
                background: 'linear-gradient(135deg, rgba(248,194,96,0.18) 0%, rgba(212,160,55,0.08) 100%)',
                borderColor: 'rgba(248,194,96,0.35)',
                color: '#F8C260',
              }}>
              Beheer kasgeld
              <ArrowUpRight className="w-3.5 h-3.5 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 transition-transform" />
            </button>
          </div>

          {/* 3 Currency tiles — banking style */}
          <div className="relative grid grid-cols-3 gap-4">
            {[
              { cur: 'SRD', label: 'Surinaamse Dollar', symbol: 'SRD' },
              { cur: 'EUR', label: 'Euro', symbol: '€' },
              { cur: 'USD', label: 'US Dollar', symbol: '$' },
            ].map(({ cur, label, symbol }) => {
              const v = cashByCur[cur] || 0;
              const positive = v >= 0;
              return (
                <div key={cur}
                  className="relative rounded-2xl p-4 overflow-hidden backdrop-blur-sm"
                  style={{
                    background: 'linear-gradient(160deg, rgba(255,255,255,0.06) 0%, rgba(255,255,255,0.015) 100%)',
                    border: '1px solid rgba(248,194,96,0.18)',
                  }}
                  data-testid={`hero-cash-tile-${cur.toLowerCase()}`}>
                  <div className="flex items-center justify-between mb-3">
                    <div className="flex items-center gap-2">
                      <span className="text-[10px] font-black tracking-[0.18em] uppercase"
                        style={{ color: '#F0C97A' }}>{cur}</span>
                      <span className="text-[10px] text-white/40 font-semibold">{label}</span>
                    </div>
                    <span className="inline-flex w-6 h-6 rounded-full items-center justify-center"
                      style={{ background: 'rgba(248,194,96,0.12)' }}>
                      <TrendingUp className="w-3 h-3" style={{ color: positive ? '#86EFAC' : '#FCA5A5' }} />
                    </span>
                  </div>
                  <p className="text-3xl font-black tracking-tight leading-none text-white"
                    data-testid={`kpi-cash-${cur.toLowerCase()}`}>
                    <span className="text-base font-bold opacity-60 mr-1">{symbol === 'SRD' ? '' : symbol}</span>
                    {Math.round(v).toLocaleString('nl-NL')}
                  </p>
                  <div className="mt-3 h-px w-full"
                    style={{ background: 'linear-gradient(90deg, transparent 0%, rgba(248,194,96,0.4) 50%, transparent 100%)' }} />
                  <p className="text-[10px] text-white/40 font-semibold mt-1.5">Beschikbaar saldo</p>
                </div>
              );
            })}
          </div>
        </div>

        {/* ============ KPI rij — 4 tegels ============ */}
        <div className="grid grid-cols-4 gap-4 mb-5">
          {/* Appartementen */}
          <div className="bg-white rounded-2xl border border-slate-100 shadow-[0_1px_4px_-2px_rgba(15,23,42,0.06)] p-5 relative overflow-hidden hover:border-orange-200 transition-colors">
            <div className="absolute top-0 right-0 w-24 h-24 bg-gradient-to-br from-orange-100/40 to-transparent rounded-full -translate-y-6 translate-x-6 pointer-events-none" />
            <div className="flex items-start gap-3 relative">
              <div className="w-11 h-11 rounded-xl bg-gradient-to-br from-orange-100 to-orange-50 flex items-center justify-center shrink-0 shadow-inner">
                <Building2 className="w-5 h-5 text-[#FF5C00]" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-[10px] font-black uppercase tracking-widest text-slate-400">Appartementen</p>
                <p className="text-3xl font-black text-slate-900 tracking-tight leading-none mt-1" data-testid="kpi-apartments">
                  {stats.apartments_total}
                </p>
                <p className="text-[11px] text-slate-500 font-semibold mt-1.5">
                  <span className="text-emerald-600">{stats.apartments_occupied} bezet</span>
                  {vacantCount > 0 && <span className="text-slate-400"> · {vacantCount} beschikbaar</span>}
                </p>
              </div>
            </div>
            <div className="mt-3 h-1.5 w-full rounded-full bg-slate-100 overflow-hidden">
              <div className="h-full bg-gradient-to-r from-[#F8C260] to-[#FF5C00] transition-all" style={{ width: `${occupiedPct}%` }} />
            </div>
            <p className="text-[10px] text-slate-400 font-bold mt-1.5">{occupiedPct}% bezetting</p>
          </div>

          {/* Actieve huurders */}
          <button onClick={() => window.dispatchEvent(new CustomEvent('go-tab', { detail: 'tenants' }))}
            data-testid="kpi-tenants-cta"
            className="text-left bg-white rounded-2xl border border-slate-100 shadow-[0_1px_4px_-2px_rgba(15,23,42,0.06)] p-5 relative overflow-hidden hover:border-amber-200 transition-colors">
            <div className="absolute top-0 right-0 w-24 h-24 bg-gradient-to-br from-amber-100/40 to-transparent rounded-full -translate-y-6 translate-x-6 pointer-events-none" />
            <div className="flex items-start gap-3 relative">
              <div className="w-11 h-11 rounded-xl bg-gradient-to-br from-amber-100 to-amber-50 flex items-center justify-center shrink-0 shadow-inner">
                <Users className="w-5 h-5 text-amber-600" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-[10px] font-black uppercase tracking-widest text-slate-400">Actieve huurders</p>
                <p className="text-3xl font-black text-slate-900 tracking-tight leading-none mt-1" data-testid="kpi-tenants">
                  {stats.tenants_total}
                </p>
                <p className="text-[11px] text-slate-500 font-semibold mt-1.5">
                  In {stats.apartments_occupied} {stats.apartments_occupied === 1 ? 'eenheid' : 'eenheden'}
                </p>
              </div>
            </div>
            <p className="mt-3 text-[11px] text-[#FF5C00] font-bold">Bekijk alle huurders →</p>
          </button>

          {/* Openstaand lopende maand */}
          <button onClick={() => window.dispatchEvent(new CustomEvent('go-tab', { detail: 'invoices' }))}
            data-testid="kpi-current-open"
            className="text-left bg-white rounded-2xl border border-slate-100 shadow-[0_1px_4px_-2px_rgba(15,23,42,0.06)] p-5 relative overflow-hidden hover:border-orange-200 transition-colors">
            <div className="absolute top-0 right-0 w-24 h-24 bg-gradient-to-br from-orange-100/40 to-transparent rounded-full -translate-y-6 translate-x-6 pointer-events-none" />
            <div className="flex items-start gap-3 relative">
              <div className="w-11 h-11 rounded-xl bg-gradient-to-br from-orange-100 to-orange-50 flex items-center justify-center shrink-0 shadow-inner">
                <Receipt className="w-5 h-5 text-[#FF5C00]" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-[10px] font-black uppercase tracking-widest text-slate-400">Open · lopende maand</p>
                <p className="text-3xl font-black text-[#FF5C00] tracking-tight leading-none mt-1">
                  {currentMonthOpenCount}
                </p>
                <p className="text-[11px] text-slate-500 font-semibold mt-1.5 truncate">
                  {currentOpenTotal > 0 ? fmtMoney(currentOpenTotal, primaryCur) : 'Nog te innen'}
                </p>
              </div>
            </div>
            <p className="mt-3 text-[11px] text-[#FF5C00] font-bold">Bekijk facturen →</p>
          </button>

          {/* Huurders met achterstand */}
          <button onClick={() => window.dispatchEvent(new CustomEvent('go-tab', { detail: 'invoices' }))}
            data-testid="kpi-overdue"
            className={`text-left rounded-2xl p-5 relative overflow-hidden transition-shadow ${
              overdueCount > 0
                ? 'bg-gradient-to-br from-red-500 via-red-600 to-red-700 text-white border border-red-700 hover:shadow-[0_12px_28px_-8px_rgba(220,38,38,0.5)]'
                : 'bg-white border border-slate-100 shadow-[0_1px_4px_-2px_rgba(15,23,42,0.06)] hover:border-emerald-200'
            }`}>
            <div className="absolute top-0 right-0 w-24 h-24 bg-gradient-to-br from-white/10 to-transparent rounded-full -translate-y-6 translate-x-6 pointer-events-none" />
            <div className="flex items-start gap-3 relative">
              <div className={`w-11 h-11 rounded-xl flex items-center justify-center shrink-0 shadow-inner ${
                overdueCount > 0 ? 'bg-white/20' : 'bg-gradient-to-br from-emerald-100 to-emerald-50'
              }`}>
                <AlertCircle className={`w-5 h-5 ${overdueCount > 0 ? 'text-white' : 'text-emerald-600'}`} />
              </div>
              <div className="flex-1 min-w-0">
                <p className={`text-[10px] font-black uppercase tracking-widest ${overdueCount > 0 ? 'text-white/80' : 'text-slate-400'}`}>
                  Achterstand
                </p>
                <p className={`text-3xl font-black tracking-tight leading-none mt-1 ${overdueCount > 0 ? 'text-white' : 'text-slate-900'}`}>
                  {overdueCount}
                </p>
                <p className={`text-[11px] font-semibold mt-1.5 ${overdueCount > 0 ? 'text-white/90' : 'text-emerald-600'}`}>
                  {overdueCount > 0
                    ? `Huurder${overdueCount === 1 ? '' : 's'} te laat`
                    : 'Alles op tijd ✓'}
                </p>
              </div>
            </div>
            <p className={`mt-3 text-[11px] font-bold ${overdueCount > 0 ? 'text-white' : 'text-emerald-600'}`}>
              {overdueCount > 0 ? 'Direct opvolgen →' : 'Geen actie nodig'}
            </p>
          </button>
        </div>

        {/* ============ Snelle acties — 4 knoppen ============ */}
        <div className="bg-white rounded-2xl border border-slate-100 shadow-[0_1px_4px_-2px_rgba(15,23,42,0.06)] p-3.5 mb-5">
          <div className="flex items-center justify-between mb-2.5 px-1.5">
            <p className="text-[10px] font-black uppercase tracking-widest text-slate-400">Snelle acties</p>
            <span className="text-[10px] text-slate-400 font-semibold">Klik om naar de sectie te springen</span>
          </div>
          <div className="grid grid-cols-4 gap-2.5">
            <button onClick={() => window.dispatchEvent(new CustomEvent('go-tab', { detail: 'invoices' }))}
              data-testid="quick-new-invoice"
              className="group flex items-center gap-3 p-3 rounded-xl bg-gradient-to-br from-orange-50 to-orange-100/40 hover:from-orange-100 hover:to-orange-200/60 border border-orange-100 hover:border-orange-300 transition-all">
              <div className="w-10 h-10 rounded-lg bg-white/80 flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
                <FileText className="w-5 h-5 text-[#FF5C00]" />
              </div>
              <div className="text-left">
                <p className="text-sm font-black text-slate-900">Nieuwe factuur</p>
                <p className="text-[10px] text-slate-500 font-semibold">Huurfactuur aanmaken</p>
              </div>
            </button>
            <button onClick={() => window.dispatchEvent(new CustomEvent('go-tab', { detail: 'tenants' }))}
              data-testid="quick-new-tenant"
              className="group flex items-center gap-3 p-3 rounded-xl bg-gradient-to-br from-amber-50 to-amber-100/40 hover:from-amber-100 hover:to-amber-200/60 border border-amber-100 hover:border-amber-300 transition-all">
              <div className="w-10 h-10 rounded-lg bg-white/80 flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
                <UserPlus className="w-5 h-5 text-amber-600" />
              </div>
              <div className="text-left">
                <p className="text-sm font-black text-slate-900">Nieuwe huurder</p>
                <p className="text-[10px] text-slate-500 font-semibold">Huurder toevoegen</p>
              </div>
            </button>
            <button onClick={() => window.dispatchEvent(new CustomEvent('go-tab', { detail: 'payments' }))}
              data-testid="quick-new-payment"
              className="group flex items-center gap-3 p-3 rounded-xl bg-gradient-to-br from-emerald-50 to-emerald-100/40 hover:from-emerald-100 hover:to-emerald-200/60 border border-emerald-100 hover:border-emerald-300 transition-all">
              <div className="w-10 h-10 rounded-lg bg-white/80 flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
                <Banknote className="w-5 h-5 text-emerald-600" />
              </div>
              <div className="text-left">
                <p className="text-sm font-black text-slate-900">Nieuwe betaling</p>
                <p className="text-[10px] text-slate-500 font-semibold">Kwitantie boeken</p>
              </div>
            </button>
            <button onClick={openKioskFn}
              data-testid="quick-kiosk-desktop"
              className="group flex items-center gap-3 p-3 rounded-xl text-white hover:shadow-[0_10px_24px_-8px_rgba(255,92,0,0.5)] transition-shadow border border-orange-600"
              style={{ background: 'linear-gradient(135deg, #FF8A3D 0%, #FF5C00 55%, #C74600 100%)' }}>
              <div className="w-10 h-10 rounded-lg bg-white/20 flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
                <Building2 className="w-5 h-5 text-white" />
              </div>
              <div className="text-left">
                <p className="text-sm font-black">Open Kiosk</p>
                <p className="text-[10px] text-white/80 font-semibold">Selfservice terminal</p>
              </div>
            </button>
          </div>
        </div>
      </div>

      {/* MOBIEL/TABLET — bestaande hero behouden + verborgen op lg */}
      <div className={embedded ? '' : 'lg:hidden'}>
        {/* Inkomsten + Openstaand — strakke witte card */}
        <div className="bg-white rounded-2xl border border-slate-100 shadow-[0_1px_4px_-2px_rgba(15,23,42,0.06)] p-4 mb-4 grid grid-cols-2 gap-3">
          <div className="flex flex-col gap-2 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-orange-50 flex items-center justify-center shrink-0">
              <Wallet className="w-5 h-5 text-[#FF5C00]" />
            </div>
            <div className="min-w-0">
              <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">Inkomsten deze maand</p>
              <p className="text-xl font-black text-slate-900 tracking-tight mt-0.5 truncate" data-testid="income-total">
                {fmtMoney(incomeTotal, primaryCur)}
              </p>
              <p className="text-[11px] text-slate-400 font-semibold mt-0.5">{incomeCount} betalingen</p>
            </div>
          </div>
          <button onClick={() => window.dispatchEvent(new CustomEvent('go-tab', { detail: 'invoices' }))}
            data-testid="outstanding-cta"
            className="flex flex-col gap-2 text-left hover:opacity-90 transition-opacity group min-w-0 border-l border-slate-100 pl-3">
            <div className="w-10 h-10 rounded-xl bg-orange-50 flex items-center justify-center shrink-0">
              <Gauge className="w-5 h-5 text-[#FF5C00]" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-2">
                <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">Openstaand saldo</p>
                <ChevronRight className="w-4 h-4 text-[#FF5C00] shrink-0" />
              </div>
              <p className={`text-xl font-black tracking-tight mt-0.5 truncate ${outstandingTotal > 0 ? 'text-[#FF5C00]' : 'text-slate-900'}`} data-testid="outstanding-total">
                {fmtMoney(outstandingTotal, primaryCur)}
              </p>
              <p className="text-[11px] text-slate-400 font-semibold mt-0.5">{outstandingCount} openstaand</p>
            </div>
          </button>
        </div>
      </div>

      {/* Betalingsregelingen + Laatste activiteiten — 2 koloms op desktop.
          Status Overzicht (donut + huurstatus) is vervangen door een
          scrollable lijst van actieve betalingsregelingen. */}
      <div className={`grid grid-cols-1 ${embedded ? "" : "lg:grid-cols-3"} gap-4 lg:gap-5 mb-4 lg:mb-5`}>
        <PaymentPlansList />

        <div className="bg-white rounded-2xl border border-slate-100 shadow-[0_1px_4px_-2px_rgba(15,23,42,0.06)] p-4 lg:p-5" data-testid="recent-activity-card">
          <div className="flex items-center justify-between mb-2">
            <p className="text-[10px] lg:text-[11px] font-bold uppercase tracking-widest text-slate-400">Laatste Activiteiten</p>
            <button onClick={() => window.dispatchEvent(new CustomEvent('go-tab', { detail: 'payments' }))}
              data-testid="recent-view-all"
              className="text-xs font-bold text-[#FF5C00] hover:underline">Bekijk alles</button>
          </div>
          {recent.length === 0 ? (
            <div className="py-10 text-center text-sm text-slate-400">
              <Activity className="w-6 h-6 mx-auto mb-2 text-slate-300" />
              Nog geen activiteit
            </div>
          ) : (
            <div>
              {recent.map((item, idx) => <ActivityRow key={idx} item={item} />)}
            </div>
          )}
        </div>
      </div>

      {/* CTA's onderaan — alleen op mobiel/tablet (desktop heeft Quick Actions bar) */}
      <div className={embedded ? 'hidden' : 'grid sm:grid-cols-2 gap-3 lg:hidden'}>
        <button onClick={async () => {
            try { localStorage.setItem('pwa_preferred_role', 'kiosk'); } catch { /* noop */ }
            try {
              const activeCid = localStorage.getItem('active_company_id') || undefined;
              const { data } = await api.post('/auth/admin-to-kiosk', activeCid ? { company_id: activeCid } : {});
              if (data?.token) localStorage.setItem('kiosk_token', data.token);
              if (data?.company) localStorage.setItem('kiosk_company', JSON.stringify(data.company));
            } catch (e) {
              alert('Kon kiosk niet openen: ' + (e?.response?.data?.detail || e.message));
              return;
            }
            navigate('/kiosk');
          }} data-testid="quick-kiosk"
          className="bg-gradient-to-br from-[#FF8A3D] via-[#FF5C00] to-[#C74600] rounded-2xl p-5 text-white text-left hover:shadow-[0_18px_36px_-12px_rgba(255,92,0,0.45)] transition-shadow flex items-center gap-3.5">
          <div className="w-11 h-11 rounded-xl bg-white/20 flex items-center justify-center shrink-0">
            <Building2 className="w-5 h-5" />
          </div>
          <div className="flex-1">
            <p className="text-base font-black">Open Kiosk</p>
            <p className="text-xs text-white/80">Selfservice terminal voor huurders</p>
          </div>
          <ChevronRight className="w-5 h-5 shrink-0" />
        </button>
        <button onClick={() => window.dispatchEvent(new CustomEvent('go-tab', { detail: 'payments' }))}
          data-testid="quick-payments"
          className="bg-white border border-slate-100 shadow-[0_1px_4px_-2px_rgba(15,23,42,0.06)] rounded-2xl p-5 text-left hover:border-slate-200 transition-colors flex items-center gap-3.5">
          <div className="w-11 h-11 rounded-xl bg-orange-50 flex items-center justify-center shrink-0">
            <Receipt className="w-5 h-5 text-[#FF5C00]" />
          </div>
          <div className="flex-1">
            <p className="text-base font-black text-slate-900">Betalingen bekijken</p>
            <p className="text-xs text-slate-500">Alle kwitanties en transacties</p>
          </div>
          <ChevronRight className="w-5 h-5 text-slate-300" />
        </button>
      </div>
    </div>
  );
}

// ============== Apartments ==============
function ApartmentForm({ initial, onCancel, onSaved, kioskUi = false, popup = false }) {
  const [data, setData] = useState(initial || { number: '', address: '', rent_amount: 0, currency: 'SRD', location_id: '', photo_url: '', show_tenant_photo: false });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [locations, setLocations] = useState([]);
  useEffect(() => {
    api.get('/locations').then((r) => setLocations(r.data)).catch(() => setLocations([]));
  }, []);

  const save = async () => {
    setLoading(true); setError('');
    try {
      const payload = {
        ...data,
        rent_amount: parseFloat(data.rent_amount) || 0,
        location_id: data.location_id || null,
      };
      if (initial?.id) {
        const { data: r } = await api.put(`/apartments/${initial.id}`, payload);
        onSaved(r);
      } else {
        const { data: r } = await api.post('/apartments', payload);
        onSaved(r);
      }
    } catch (e) { setError(formatError(e)); }
    finally { setLoading(false); }
  };

  return (
    <KeyboardSafeModal onClose={onCancel} testId="apartment-modal"
      maxWidthClass={popup ? 'sm:max-w-md' : 'sm:max-w-lg'} portalToBody={popup}>
      <KeyboardSafeModal.Header compact={popup}>
        {kioskUi ? (
          <div className="flex items-center justify-between gap-3" data-testid="apt-form-header">
            <div className="flex min-w-0 items-center gap-3">
              <div className={`${popup ? 'w-10 h-10 rounded-xl' : 'w-14 h-14 rounded-2xl'} shrink-0 bg-orange-100 flex items-center justify-center`}>
                <Home className={`${popup ? 'w-5 h-5' : 'w-7 h-7'} text-orange-600`} strokeWidth={2.5} />
              </div>
              <div className="min-w-0">
                <h3 className={`truncate ${popup ? 'text-lg' : 'text-xl'} font-black leading-tight text-slate-900`}>
                  {initial ? 'Appartement bewerken' : 'Nieuw appartement'}
                </h3>
                <p className="truncate text-xs leading-tight text-slate-500">
                  {initial ? 'Beheer de gegevens van dit appartement' : 'Voeg een appartement toe aan uw overzicht'}
                </p>
              </div>
            </div>
            <button type="button" onClick={onCancel} aria-label="Sluiten"
              className={`${popup ? 'w-10 h-10 rounded-xl' : 'w-14 h-14 rounded-2xl'} shrink-0 bg-slate-100 hover:bg-slate-200 flex items-center justify-center`}>
              <X className={`${popup ? 'w-5 h-5' : 'w-6 h-6'} text-slate-700`} strokeWidth={2.5} />
            </button>
          </div>
        ) : (
          <div className="flex items-center justify-between">
            <h3 className="text-xl font-black text-slate-900">{initial ? 'Appartement bewerken' : 'Nieuw appartement'}</h3>
            <button onClick={onCancel} className="w-9 h-9 rounded-full bg-slate-100 hover:bg-slate-200 flex items-center justify-center"><X className="w-4 h-4" /></button>
          </div>
        )}
      </KeyboardSafeModal.Header>
      <KeyboardSafeModal.Body compact={popup}>
        {error && <div className="mb-4 p-2.5 bg-red-50 border border-red-200 text-red-600 rounded-xl text-sm">{error}</div>}
        <div className={popup ? 'space-y-2' : 'space-y-3'}>
          <div>
            <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Nummer / Naam *</label>
            <input value={data.number} onChange={(e) => setData({ ...data, number: e.target.value })}
              data-testid="apt-number" required
              className={`w-full mt-1 ${popup ? 'h-10' : 'h-12'} px-4 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none`} />
          </div>
          <div>
            <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Adres</label>
            <input value={data.address} onChange={(e) => setData({ ...data, address: e.target.value })}
              data-testid="apt-address"
              className={`w-full mt-1 ${popup ? 'h-10' : 'h-12'} px-4 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none`} />
          </div>
          <div className={`grid grid-cols-3 ${popup ? 'gap-2' : 'gap-3'}`}>
            <div className="col-span-2">
              <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Maandhuur *</label>
              <input type="number" step="0.01" value={data.rent_amount} onChange={(e) => setData({ ...data, rent_amount: e.target.value })}
                data-testid="apt-rent" required
                className={`w-full mt-1 ${popup ? 'h-10' : 'h-12'} px-4 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none`} />
            </div>
            <div>
              <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Valuta</label>
              <select value={data.currency} onChange={(e) => setData({ ...data, currency: e.target.value })}
                data-testid="apt-currency"
                className={`w-full mt-1 ${popup ? 'h-10' : 'h-12'} px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none bg-white`}>
                <option value="SRD">SRD</option>
                <option value="USD">USD</option>
                <option value="EUR">EUR</option>
              </select>
            </div>
          </div>
          <div>
            <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Locatie</label>
            <select value={data.location_id || ''} onChange={(e) => setData({ ...data, location_id: e.target.value })}
              data-testid="apt-location"
              className={`w-full mt-1 ${popup ? 'h-10' : 'h-12'} px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none bg-white`}>
              <option value="">— Geen locatie —</option>
              {locations.map((loc) => (
                <option key={loc.id} value={loc.id}>{loc.name}{loc.address ? ` · ${loc.address}` : ''}</option>
              ))}
            </select>
            {locations.length === 0 && (
              <p className="text-[11px] text-slate-400 mt-1">Maak eerst locaties aan in de tab "Locaties" om appartementen te groeperen.</p>
            )}
          </div>
          <PhotoUpload
            value={data.photo_url}
            onChange={(url) => setData({ ...data, photo_url: url })}
            label="Foto van het appartement"
            testId="apt-photo"
          />
        </div>
      </KeyboardSafeModal.Body>
      <KeyboardSafeModal.Footer compact={popup} className="flex gap-3">
        <button onClick={onCancel} className={`flex-1 ${popup ? 'h-10' : 'h-12'} rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold`}>Annuleren</button>
        <button onClick={save} disabled={loading || !data.number || !data.rent_amount}
          data-testid="apt-save"
          className={`flex-1 ${popup ? 'h-10' : 'h-12'} rounded-xl bg-[#FF5C00] hover:bg-[#E05200] text-white font-bold flex items-center justify-center gap-2 disabled:opacity-50`}>
          {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
          Opslaan
        </button>
      </KeyboardSafeModal.Footer>
    </KeyboardSafeModal>
  );
}

// =====================================================================
// ListSkeleton is verplaatst naar /components/ListSkeleton.jsx voor
// hergebruik in andere lijstschermen (Contracts, etc.). Import bovenaan.
// =====================================================================


export function Apartments({
  embedded = false, desktopPopup = false, focusEntity, onFocusEntityConsumed, editOnly = false, onEditOnlyClose,
  onOpenTenant,
}) {
  const [askConfirm, confirmNode] = useEmbedConfirm(embedded);
  // SWR cache — bij tabwissel data instant uit cache, revalidate in bg.
  const { data: itemsRaw, error: apartmentsError, mutate: refetchApts, isLoading: loadingA } = useApiSWR('/apartments');
  const { data: tenantsRaw, error: tenantsError, mutate: refetchTenants, isLoading: loadingT } = useApiSWR('/tenants');
  const items = itemsRaw || [];
  const tenants = tenantsRaw || [];
  const loaded = !loadingA && !loadingT;
  const [editing, setEditing] = useState(() => (
    focusEntity?.type === 'apartment-edit' && focusEntity.record?.id === focusEntity.id
      ? focusEntity.record : null
  ));
  const [creating, setCreating] = useState(false);
  const [assignFor, setAssignFor] = useState(null);
  const [plateFor, setPlateFor] = useState(null);
  const [detailId, setDetailId] = useState(null);  // welk appartement is in detail-view
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState('all');  // all | occupied | vacant
  const [tablePage, setTablePage] = useState(1);
  const [desktopViewport, setDesktopViewport] = useState(() => typeof window !== 'undefined' && window.innerWidth >= 768);
  const desktopKiosk = embedded && desktopPopup && desktopViewport;

  useEffect(() => {
    const update = () => setDesktopViewport(window.innerWidth >= 768);
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  const load = useCallback(async () => {
    await Promise.all([refetchApts(), refetchTenants()]);
  }, [refetchApts, refetchTenants]);
  // Stille polling — pauzeer wanneer een modal open is óf we in detail-view zitten.
  // POLLING VERWIJDERD (per user verzoek 2026-02-28): 45s useAutoRefresh
  // uitgeschakeld. SWR + SSE (/api/admin/events) dekken alle updates.

  // Luister naar `focus-entity` uit de globale zoekbalk — open direct het
  // gekozen appartement in de detail-view i.p.v. de hele lijst tonen.
  useEffect(() => {
    const handler = (e) => {
      const d = e.detail || {};
      if (d.type === 'apartment' && d.id) setDetailId(d.id);
    };
    const onNew = () => { setDetailId(null); setCreating(true); };
    window.addEventListener('focus-entity', handler);
    window.addEventListener('kiosk-apt-new', onNew);
    return () => { window.removeEventListener('focus-entity', handler); window.removeEventListener('kiosk-apt-new', onNew); };
  }, []);
  useEffect(() => {
    if (focusEntity?.type !== 'apartment' || !focusEntity.id) return;
    setDetailId(focusEntity.id);
    onFocusEntityConsumed?.();
  }, [focusEntity, onFocusEntityConsumed]);
  useEffect(() => {
    if (focusEntity?.type !== 'apartment-edit' || !focusEntity.id || !loaded) return;
    if (focusEntity.record?.id === focusEntity.id) {
      setDetailId(null);
      setEditing(focusEntity.record);
      onFocusEntityConsumed?.();
      return;
    }
    const apartment = items.find((item) => item.id === focusEntity.id);
    if (apartment) {
      setDetailId(null);
      setEditing(apartment);
    } else {
      setDetailId(focusEntity.id);
    }
    onFocusEntityConsumed?.();
  }, [focusEntity, items, loaded, onFocusEntityConsumed]);

  const del = async (id) => {
    if (!(await askConfirm('Appartement verwijderen?'))) return;
    await api.delete(`/apartments/${id}`);
    setDetailId(null); load();
  };
  const assign = async (tid) => {
    await api.post(`/apartments/${assignFor.id}/assign-tenant`, { tenant_id: tid });
    setAssignFor(null); load();
  };
  const removeT = async (id) => {
    if (!(await askConfirm('Huurder loskoppelen?'))) return;
    await api.post(`/apartments/${id}/remove-tenant`);
    load();
  };

  // ==================== SHARED MODALS ====================
  // Deze modals moeten óók zichtbaar zijn wanneer we in de detail-view
  // zitten. Anders ontstaat de bug dat op "Bewerk" klikken pas iets doet
  // NA het klikken op "Terug".
  const sharedModals = (
    <>
      {(creating || editing) && (
      <ApartmentForm initial={editing} kioskUi={embedded} popup={desktopKiosk}
        onCancel={() => {
          if (editOnly) onEditOnlyClose?.();
          else { setEditing(null); setCreating(false); }
        }}
        onSaved={() => {
          if (editOnly) onEditOnlyClose?.();
          else { setEditing(null); setCreating(false); load(); }
        }} />
      )}
      {assignFor && (
        <div className="fixed inset-0 z-50 bg-white/30 backdrop-blur-md flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl shadow-2xl w-full max-w-md p-6 sm:p-8 animate-slide-up">
            <div className="flex items-center justify-between mb-5">
              <h3 className="text-xl font-black text-slate-900">Huurder toewijzen aan {assignFor.number}</h3>
              <button onClick={() => setAssignFor(null)} className="w-9 h-9 rounded-full bg-slate-100 flex items-center justify-center"><X className="w-4 h-4" /></button>
            </div>
            <div className="space-y-2 max-h-96 overflow-auto">
              {tenants.length === 0 && <p className="text-sm text-slate-400">Geen huurders. Maak eerst een huurder aan.</p>}
              {tenants.map((t) => (
                <button key={t.id} onClick={() => assign(t.id)} data-testid={`assign-${t.id}`}
                  className="w-full flex items-center justify-between p-3 rounded-xl border-2 border-slate-100 hover:border-[#FF5C00] hover:bg-orange-50">
                  <div className="text-left">
                    <p className="font-bold text-slate-900">{t.apartment_number || 'Geen appartement'}</p>
                    <p className="text-xs text-slate-500">{t.name || 'Onbekende huurder'}</p>
                  </div>
                  <ChevronRight className="w-4 h-4 text-slate-400" />
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
      {plateFor && (
        <PlateSizeModal apt={plateFor} onClose={() => setPlateFor(null)} />
      )}
      {confirmNode}
    </>
  );

  if (editOnly) {
    if (editing) return sharedModals;
    if (!loaded) return <div role="status" className="fixed inset-0 z-[120] flex items-center justify-center bg-white">
      <Loader2 className="mr-2 h-6 w-6 animate-spin text-[#FF5C00]" /> Appartement laden…
    </div>;
    return <div role="alert" className="fixed inset-0 z-[120] flex flex-col items-center justify-center gap-4 bg-white p-6 text-center">
      <p className="font-semibold text-red-700">{apartmentsError
        ? formatError(apartmentsError, 'Appartementen laden mislukt.')
        : 'Appartement niet gevonden.'}</p>
      <button type="button" onClick={onEditOnlyClose}
        className="min-h-11 rounded-xl bg-slate-100 px-4 font-bold text-slate-700">Sluiten</button>
    </div>;
  }

  // ==================== DETAIL PAGINA ====================
  // Wanneer een appartement is aangeklikt tonen we een aparte "pagina"
  // met alle info en acties. Terug-knop bovenaan zoals bij Betalingsregelingen.
  if (detailId) {
    const a = items.find((x) => x.id === detailId);
    if (!a) {
      if (!loaded) return <ListSkeleton rows={3} testid="apt-detail-skeleton" />;
      return (
        <div className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4" data-testid="apt-detail-not-found">
          <p role="alert" className="font-semibold text-red-700">
            {apartmentsError
              ? formatError(apartmentsError, 'Appartementen laden mislukt.')
              : 'Appartement niet gevonden.'}
          </p>
          <button type="button" onClick={() => setDetailId(null)}
            className="min-h-11 rounded-xl bg-slate-100 px-4 font-bold text-slate-700">
            Terug naar appartementen
          </button>
        </div>
      );
    }
    return (
      <>
        <ApartmentDetail apt={a}
          onBack={() => setDetailId(null)}
          onEdit={() => setEditing(a)}
          onAssign={() => setAssignFor(a)}
          onRemoveTenant={() => removeT(a.id)}
          onOpenTenant={onOpenTenant ? () => onOpenTenant(a.tenant_id) : undefined}
          onPlate={() => setPlateFor(a)}
          onDelete={() => del(a.id)} />
        {sharedModals}
      </>
    );
  }

  const bySearch = items.filter((a) => !q
    || a.number.toLowerCase().includes(q.toLowerCase())
    || (a.tenant_name || '').toLowerCase().includes(q.toLowerCase())
    || (a.address || '').toLowerCase().includes(q.toLowerCase()));
  const filtered = bySearch.filter((a) => {
    if (filter === 'all') return true;
    if (filter === 'occupied') return a.status === 'occupied';
    return a.status !== 'occupied';
  });
  const counts = {
    all: bySearch.length,
    occupied: bySearch.filter((a) => a.status === 'occupied').length,
    vacant: bySearch.filter((a) => a.status !== 'occupied').length,
  };

  if (desktopKiosk) {
    const currentPage = Math.min(tablePage, Math.max(1, Math.ceil(filtered.length / KIOSK_TABLE_PAGE_SIZE)));
    const visible = filtered.slice((currentPage - 1) * KIOSK_TABLE_PAGE_SIZE, currentPage * KIOSK_TABLE_PAGE_SIZE);
    const rentalTotals = {};
    let incompleteRent = false;
    for (const apartment of items) {
      if (apartment.status !== 'occupied') continue;
      const amount = apartment.rent_amount;
      if (amount === null || amount === undefined || amount === '' || !Number.isFinite(Number(amount)) || Number(amount) < 0) {
        incompleteRent = true;
        continue;
      }
      const currency = (apartment.currency || 'SRD').toUpperCase();
      rentalTotals[currency] = (rentalTotals[currency] || 0) + Math.round(Number(amount) * 100);
    }
    const monthlyRent = Object.entries(rentalTotals).map(([currency, cents]) => fmtMoney(cents / 100, currency));
    return (
      <section className="space-y-4" data-testid="apartments-page">
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex min-h-14 min-w-0 basis-full flex-1 items-center rounded-xl border border-slate-200 bg-slate-50 px-3 focus-within:border-[#FF5C00] md:min-w-[220px] md:basis-auto">
            <Search className="h-5 w-5 shrink-0 text-slate-400" aria-hidden="true" />
            <input value={q} onChange={(event) => { setQ(event.target.value); setTablePage(1); }}
              aria-label="Zoek appartement, adres of huurder" placeholder="Zoek appartement, adres of huurder…" data-testid="apt-search"
              className="min-w-0 flex-1 !border-0 !bg-transparent !px-3 text-sm outline-none !shadow-none" />
            {q && <button type="button" onClick={() => { setQ(''); setTablePage(1); }} aria-label="Zoekopdracht wissen"
              className="flex h-11 w-11 shrink-0 items-center justify-center"><X className="h-4 w-4 text-slate-400" /></button>}
          </label>
          <button type="button" onClick={() => setCreating(true)} data-testid="apt-new-btn"
            className="inline-flex min-h-12 items-center justify-center gap-2 rounded-2xl bg-[#FF5C00] px-4 text-sm font-black text-white hover:bg-[#E05200]">
            <Plus className="h-4 w-4" /> Nieuw appartement
          </button>
        </div>
        <div className="flex flex-wrap gap-2" role="tablist" aria-label="Appartementstatus" data-testid="apt-desktop-filters">
          {[['all', 'Alle', counts.all], ['occupied', 'Bezet', counts.occupied], ['vacant', 'Beschikbaar', counts.vacant]].map(([value, label, count]) => (
            <button key={value} type="button" role="tab" aria-selected={filter === value} data-testid={`apt-filter-${value}`}
              onClick={() => { setFilter(value); setTablePage(1); }}
              className={`min-h-12 rounded-xl px-4 text-sm font-bold transition ${filter === value ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>
              {label} ({count})
            </button>
          ))}
        </div>
        {apartmentsError && <p role="alert" className="rounded-xl bg-red-50 p-3 font-semibold text-red-700">{formatError(apartmentsError, 'Appartementen laden mislukt.')}</p>}
        {tenantsError && <p role="alert" className="rounded-xl bg-red-50 p-3 font-semibold text-red-700">{formatError(tenantsError, 'Huurders laden mislukt.')}</p>}
        {!apartmentsError && !loadingA && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-orange-100 bg-orange-50 px-4 py-3" data-testid="apt-rental-total">
            <div>
              <p className="text-sm font-bold text-slate-900">Verwachte huur per maand</p>
              <p className="text-xs text-slate-600">Alle bezette appartementen</p>
            </div>
            <p className="text-base font-black text-[#FF5C00]">
              {incompleteRent ? 'Niet beschikbaar: huurprijs ontbreekt of is ongeldig' : monthlyRent.join(' · ') || 'Geen bezette appartementen'}
            </p>
          </div>
        )}
        {!apartmentsError && (!loaded ? (
          <ListSkeleton rows={5} testid="apts-skeleton" />
        ) : (
          <>
            <div className="space-y-2" data-testid="kiosk-apartments-table">
              {visible.map((apartment) => <ApartmentRow key={apartment.id} a={apartment} forceFx onOpen={() => setDetailId(apartment.id)} />)}
            </div>
            {!filtered.length && <p className="rounded-2xl bg-slate-50 py-12 text-center text-sm font-semibold text-slate-500" data-testid="apts-empty">Geen appartementen gevonden.</p>}
            <KioskTablePagination count={filtered.length} page={currentPage} setPage={setTablePage} unit="appartementen" label="Pagina's appartementen" />
          </>
        ))}
        {sharedModals}
      </section>
    );
  }

  return (
    <div className={`space-y-4 ${embedded ? '' : 'pb-24 sm:pb-6'}`} data-testid="apartments-page">
      {/* Header — inline titel + subtitel + oranje "Nieuw" knop. Zelfde
          patroon als Huurders/Betalingsregelingen. Op verzoek gebruiker
          (2026-02): NAAST elkaar blijven ook op mobiel — dus flex-nowrap
          en compacte "Nieuw" label op smalle schermen. */}
      <div className={`${embedded ? 'hidden' : 'flex'} items-center justify-between gap-3 flex-nowrap`}>
        <div className="min-w-0 flex-1">
          <h1 className="text-2xl sm:text-3xl font-black text-slate-900 truncate">Appartementen</h1>
          <p className="text-sm text-slate-500 mt-0.5 truncate">
            {items.length} appartementen · {counts.occupied} bezet
          </p>
        </div>
        <button onClick={() => setCreating(true)} data-testid="apt-new-btn"
          className="shrink-0 inline-flex items-center justify-center gap-2 px-3 sm:px-5 py-2.5 sm:py-3 bg-[#FF5C00] hover:bg-[#E05200] text-white font-bold rounded-2xl text-sm shadow-[0_10px_25px_-5px_rgba(255,92,0,0.5)]">
          <Plus className="w-4 h-4" />
          <span className="hidden sm:inline">Nieuw appartement</span>
          <span className="sm:hidden">Nieuw</span>
        </button>
      </div>

      {embedded ? (
        <section className="space-y-3 rounded-3xl border border-slate-100 bg-white p-3 shadow-[0_8px_22px_-14px_rgba(15,23,42,0.28)]"
          data-testid="apt-list-panel">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <h2 className="font-black tracking-tight text-slate-900">Appartementen</h2>
              <p className="text-sm text-slate-500">Zoek en filter appartementen</p>
            </div>
            <span className="shrink-0 rounded-full bg-orange-50 px-3 py-1.5 text-xs font-bold text-[#FF5C00]"
              data-testid="apt-list-count">{filtered.length} {filtered.length === 1 ? 'appartement' : 'appartementen'}</span>
          </div>
          <div className="apt-search-field flex h-12 min-w-0 items-center rounded-2xl border bg-slate-50 px-3 transition focus-within:border-orange-300 focus-within:bg-white focus-within:ring-2 focus-within:ring-orange-100">
            <Search aria-hidden="true" className="h-5 w-5 shrink-0 text-slate-400" />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Zoek op appartement, adres of huurder"
              data-testid="apt-search"
              aria-label="Zoek appartement, adres of huurder"
              className="apt-search-input h-full min-w-0 flex-1 px-3 text-sm text-slate-800 outline-none placeholder:text-slate-400" />
            {q && <button type="button" onClick={() => setQ('')} aria-label="Zoekopdracht wissen"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-400 hover:bg-slate-100 hover:text-slate-700">
              <X className="h-4 w-4" />
            </button>}
          </div>
          <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-0.5" role="group" aria-label="Filter appartementen"
            data-testid="apt-filter-bar">
            {[
              ['all', 'Alles', counts.all],
              ['occupied', 'Bezet', counts.occupied],
              ['vacant', 'Beschikbaar', counts.vacant],
            ].map(([value, label, count]) => (
              <button key={value} type="button" onClick={() => setFilter(value)}
                data-testid={`apt-filter-${value}`} aria-pressed={filter === value}
                className={`inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-xs font-bold transition active:scale-[0.98] ${
                  filter === value
                    ? 'bg-gradient-to-r from-[#FF8A2B] to-[#FF5C00] text-white shadow-[0_6px_14px_-8px_rgba(255,92,0,0.8)]'
                    : 'border border-slate-100 bg-white text-slate-600 shadow-[0_4px_12px_-9px_rgba(15,23,42,0.35)] hover:bg-slate-50'
                }`}>
                {label}
                <span className={`rounded-full px-1.5 py-0.5 text-[10px] leading-none ${filter === value ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-500'}`}>
                  {count}
                </span>
              </button>
            ))}
          </div>
          {!loaded ? (
            <ListSkeleton rows={5} testid="apts-skeleton" />
          ) : filtered.length === 0 ? (
            <FxEmpty text="Geen appartementen gevonden." testId="apts-empty" />
          ) : (
            <div className="space-y-2">
              {filtered.map((a) => (
                <ApartmentRow key={a.id} a={a} onOpen={() => setDetailId(a.id)} />
              ))}
            </div>
          )}
        </section>
      ) : (
        <>
      {/* Zoek + filter pillen */}
      <div className="relative max-w-md">
        <Search className="w-4 h-4 text-slate-400 absolute left-4 top-1/2 -translate-y-1/2" />
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Zoek op nummer, adres of huurder"
          data-testid="apt-search"
          className="w-full h-11 pl-11 pr-4 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none bg-white text-sm" />
      </div>
      <div className="flex items-center gap-2 flex-wrap" data-testid="apt-filter-bar">
        {[
          { v: 'all', l: 'Alles', c: counts.all },
          { v: 'occupied', l: 'Bezet', c: counts.occupied },
          { v: 'vacant', l: 'Beschikbaar', c: counts.vacant },
        ].map((f) => (
          <button key={f.v} onClick={() => setFilter(f.v)} data-testid={`apt-filter-${f.v}`}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition ${
              filter === f.v ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
            }`}>
            {f.l}
            {f.c !== undefined && <span className={`text-[10px] font-black px-1.5 py-0.5 rounded-full ${
              filter === f.v ? 'bg-white/20 text-white' : 'bg-white text-slate-500'
            }`}>{f.c}</span>}
          </button>
        ))}
      </div>

      {!loaded ? (
        <ListSkeleton rows={5} testid="apts-skeleton" />
      ) : filtered.length === 0 ? (
        <div className="bg-white rounded-2xl p-10 text-center shadow-sm" data-testid="apts-empty">
          <Building2 className="w-12 h-12 mx-auto text-slate-300 mb-2" />
          <p className="text-slate-500 font-semibold">Geen appartementen gevonden.</p>
        </div>
      ) : (
        <div className="space-y-2">
          {filtered.map((a) => (
            <ApartmentRow key={a.id} a={a} onOpen={() => setDetailId(a.id)} />
          ))}
        </div>
      )}
        </>
      )}

      {sharedModals}
    </div>
  );
}

// =====================================================================
// ApartmentRow — compacte lijst-kaart in de stijl van TenantRow.
// Klik op de kaart opent de detail-pagina.
// =====================================================================
function ApartmentRow({ a, onOpen, forceFx = false }) {
  const occupied = a.status === 'occupied';
  const fx = useContext(KioskFxCtx);
  if (fx || forceFx) {
    return (
      <FxRow testId={`apt-row-${a.id}`} onClick={onOpen} title={a.number}
        sub={a.tenant_name || 'Geen huurder'} meta={a.address || undefined}
        amount={fmtMoney(a.rent_amount, a.currency)} status={occupied ? 'Bezet' : 'Beschikbaar'} tone={occupied ? 'green' : 'slate'}
        photoUrl={a.photo_url} />
    );
  }
  return (
    <div onClick={onOpen} data-testid={`apt-row-${a.id}`}
      role="button" tabIndex={0}
      onKeyDown={(e) => { if (e.key === 'Enter') onOpen(); }}
      className="w-full text-left bg-white hover:bg-slate-50 active:bg-slate-100 rounded-2xl shadow-sm p-4 flex items-center gap-3 border border-slate-100 cursor-pointer transition">
      {/* Foto-thumb of icoon-tegel — het volledige nummer/naam komt naast
          de tegel te staan als hoofd-titel, zodat lange namen als "Penthouse"
          of "HUIS 1A" niet meer in het vierkantje afgebroken worden. */}
      {a.photo_url ? (
        <div className="w-14 h-14 rounded-xl overflow-hidden shrink-0 bg-slate-100">
          <img
            src={a.photo_url.includes('/api/landing/asset/') ? `${a.photo_url}${a.photo_url.includes('?') ? '&' : '?'}thumb=1` : a.photo_url}
            alt={a.number} loading="lazy" decoding="async"
            className="w-full h-full object-cover"
            onError={(e) => { e.currentTarget.parentElement.classList.add('bg-orange-50'); e.currentTarget.style.display = 'none'; }} />
        </div>
      ) : (
        <div className="w-14 h-14 rounded-xl bg-orange-50 text-[#FF5C00] flex items-center justify-center shrink-0">
          <Building2 className="w-6 h-6" />
        </div>
      )}
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 flex-wrap">
          <p className="font-black text-slate-900 truncate">{a.number}</p>
          <span className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded ${
            occupied ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-200 text-slate-600'
          }`}>
            {occupied ? 'Bezet' : 'Beschikbaar'}
          </span>
        </div>
        <p className="text-xs text-slate-500 mt-0.5 truncate">
          {a.address || '—'}{a.tenant_name ? ` · ${a.tenant_name}` : ''}
        </p>
      </div>
      <div className="text-right shrink-0 flex flex-col items-end gap-0.5">
        <p className="text-base font-black text-slate-900 tracking-tight whitespace-nowrap">{fmtMoney(a.rent_amount, a.currency)}</p>
        <p className="text-[10px] text-slate-400 font-bold uppercase tracking-widest">/ maand</p>
      </div>
      <ChevronRight className="w-4 h-4 text-slate-300 shrink-0" />
    </div>
  );
}

// =====================================================================
// ApartmentDetail — volledige info + acties. Terug-knop zoals PlanDetail.
// =====================================================================
function ApartmentDetail({ apt, onBack, onEdit, onAssign, onRemoveTenant, onOpenTenant, onPlate, onDelete }) {
  const a = apt;
  const occupied = a.status === 'occupied';
  const fx = useContext(KioskFxCtx);
  if (fx) {
    return (
      <div className="space-y-3 pb-16" data-testid="apt-detail-page">
        <button onClick={onBack} data-testid="apt-detail-back"
          className="inline-flex h-10 items-center gap-2 rounded-full bg-white px-4 text-sm font-bold text-[#FF5C00] shadow-[0_4px_12px_-8px_rgba(15,23,42,0.35)]">
          <ArrowLeft className="h-4 w-4" /> Terug
        </button>

        <div className="overflow-hidden rounded-3xl border border-slate-100 bg-white shadow-sm" data-testid="apt-detail-summary">
          {a.photo_url && (
            <div className="relative h-48 w-full bg-slate-100 sm:h-64">
              <img src={a.photo_url} alt={a.number} loading="lazy"
                className="h-full w-full object-cover"
                onError={(e) => { e.currentTarget.parentElement.style.display = 'none'; }} />
              <span className={`absolute right-3 top-3 rounded-full px-3 py-1.5 text-xs font-black uppercase tracking-wide text-white ring-2 ring-white ${
                occupied ? 'bg-emerald-500' : 'bg-slate-700'
              }`}>
                {occupied ? 'Bezet' : 'Beschikbaar'}
              </span>
            </div>
          )}
          <div className="p-4 sm:p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-[10px] font-black uppercase tracking-widest text-[#FF5C00]">Appartement</p>
                <h1 className="mt-1 truncate text-2xl font-black tracking-tight text-slate-900">{a.number}</h1>
                <p className="mt-1 truncate text-sm text-slate-500">{a.address || '—'}</p>
                {!a.photo_url && (
                  <span className={`mt-2 inline-block rounded-full px-2.5 py-1 text-[10px] font-black uppercase tracking-wide ${
                    occupied ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'
                  }`}>
                    {occupied ? 'Bezet' : 'Beschikbaar'}
                  </span>
                )}
              </div>
              <div className="shrink-0 text-right">
                <p className="text-xs font-black uppercase tracking-widest text-slate-400">Maandhuur</p>
                <p className="mt-1 text-2xl font-black tracking-tight text-slate-900">{fmtMoney(a.rent_amount, a.currency)}</p>
              </div>
            </div>
          </div>
        </div>

        <section className="space-y-3 rounded-3xl bg-white p-4 shadow-[0_8px_24px_-16px_rgba(15,23,42,0.28)]">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-black tracking-tight text-slate-900">Huurder</h2>
            <span className={`rounded-full px-3 py-1 text-[11px] font-bold ${
              a.tenant_name ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-500'
            }`}>{a.tenant_name ? 'Toegewezen' : 'Niet toegewezen'}</span>
          </div>
          {a.tenant_name ? (
            <>
              <FxRow title={a.tenant_name} sub={a.tenant_phone || a.tenant_email || 'Geen contact'}
                tenantId={a.tenant_id} status="Huurder" tone="slate" />
              {onOpenTenant && <button type="button" onClick={onOpenTenant} data-testid="apt-detail-open-tenant"
                className="h-10 w-full rounded-2xl bg-orange-50 text-sm font-bold text-[#FF5C00] hover:bg-orange-100">
                Financieel dossier openen
              </button>}
              <button onClick={onRemoveTenant} data-testid="apt-detail-remove-tenant"
                className="h-10 w-full rounded-2xl bg-red-50 text-sm font-bold text-red-600 hover:bg-red-100">
                Loskoppelen
              </button>
            </>
          ) : (
            <>
              <p className="text-sm text-slate-500">Er is nog geen huurder aan dit appartement gekoppeld.</p>
              <button onClick={onAssign} data-testid="apt-detail-assign"
                className="h-11 w-full rounded-2xl bg-orange-50 text-sm font-bold text-[#FF5C00] hover:bg-orange-100">
                + Huurder toewijzen
              </button>
            </>
          )}
        </section>

        <section className="space-y-3 rounded-3xl bg-white p-4 shadow-[0_8px_24px_-16px_rgba(15,23,42,0.28)]">
          <h2 className="text-sm font-black tracking-tight text-slate-900">Appartement beheren</h2>
          <div className="grid grid-cols-2 gap-2">
            <button onClick={onEdit} data-testid="apt-detail-edit"
              className="flex h-11 items-center justify-center gap-1.5 rounded-2xl bg-orange-50 text-sm font-bold text-[#FF5C00] hover:bg-orange-100">
              <Pencil className="h-4 w-4" /> Bewerk
            </button>
            {a.tenant_id && (
              <button onClick={onPlate} data-testid="apt-detail-plate"
                className="flex h-11 items-center justify-center gap-1.5 rounded-2xl bg-amber-50 text-sm font-bold text-amber-700 hover:bg-amber-100">
                <span className="text-base font-black">★</span> Plaat
              </button>
            )}
            <button onClick={onDelete} data-testid="apt-detail-delete"
              className="flex h-11 items-center justify-center gap-1.5 rounded-2xl bg-red-50 text-sm font-bold text-red-600 hover:bg-red-100">
              <Trash2 className="h-4 w-4" /> Verwijder
            </button>
          </div>
        </section>
      </div>
    );
  }
  return (
    <div className="space-y-4 pb-24 sm:pb-6" data-testid="apt-detail-page">
      {/* Terug-knop — exact patroon van PlanDetail */}
      <div className="flex items-center gap-2">
        <button onClick={onBack} data-testid="apt-detail-back"
          className="flex items-center gap-1.5 text-slate-700 font-bold bg-white hover:bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-sm">
          <ArrowLeft className="w-4 h-4" /> Terug
        </button>
      </div>

      {/* Hero card */}
      <div className="bg-white rounded-2xl shadow-sm border border-slate-100 overflow-hidden">
        {a.photo_url && (
          <div className="relative w-full h-48 sm:h-64 bg-slate-100">
            <img src={a.photo_url} alt={a.number}
              className="w-full h-full object-cover" loading="lazy"
              onError={(e) => { e.currentTarget.parentElement.style.display = 'none'; }} />
            <span className={`absolute top-3 right-3 text-[10px] font-black uppercase tracking-wider px-2 py-1 rounded-full ring-2 ring-white ${
              occupied ? 'bg-emerald-500 text-white' : 'bg-slate-700 text-white'
            }`}>
              {occupied ? 'Bezet' : 'Beschikbaar'}
            </span>
          </div>
        )}
        <div className="p-5">
          <div className="flex items-start justify-between gap-3 flex-wrap">
            <div className="min-w-0">
              <p className="text-[10px] font-black uppercase tracking-widest text-[#FF5C00]">Appartement</p>
              <h1 className="text-2xl sm:text-3xl font-black text-slate-900 tracking-tight mt-1 truncate">{a.number}</h1>
              <p className="text-sm text-slate-500 mt-1 truncate">{a.address || '—'}</p>
              {!a.photo_url && (
                <span className={`inline-block mt-2 text-[10px] font-black uppercase tracking-wider px-2 py-1 rounded-full ${
                  occupied ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'
                }`}>
                  {occupied ? 'Bezet' : 'Beschikbaar'}
                </span>
              )}
            </div>
            <div className="text-right shrink-0">
              <p className="text-xs font-black uppercase tracking-widest text-slate-400">Maandhuur</p>
              <p className="text-3xl font-black text-slate-900 tracking-tight">{fmtMoney(a.rent_amount, a.currency)}</p>
            </div>
          </div>
        </div>
      </div>

      {/* Huurder */}
      <div className="bg-white rounded-2xl shadow-sm border border-slate-100 p-5">
        <p className="text-[10px] font-black uppercase tracking-widest text-slate-400 mb-3">Huurder</p>
        {a.tenant_name ? (
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-xl bg-orange-50 text-[#FF5C00] flex items-center justify-center shrink-0 font-black">
              {(a.tenant_name || '?').split(' ').map((s) => s[0]).slice(0, 2).join('').toUpperCase()}
            </div>
            <div className="flex-1 min-w-0">
              <p className="font-black text-slate-900 truncate">{a.tenant_name}</p>
              <p className="text-xs text-slate-500 truncate">{a.tenant_phone || a.tenant_email || 'Geen contact'}</p>
            </div>
            <button onClick={onRemoveTenant} data-testid={`apt-detail-remove-tenant`}
              className="h-9 px-3 rounded-lg bg-red-50 hover:bg-red-100 text-red-600 font-bold text-xs">
              Loskoppelen
            </button>
            {onOpenTenant && <button type="button" onClick={onOpenTenant} data-testid="apt-detail-open-tenant"
              className="h-9 px-3 rounded-lg bg-orange-50 hover:bg-orange-100 text-[#FF5C00] font-bold text-xs">
              Financieel dossier
            </button>}
          </div>
        ) : (
          <button onClick={onAssign} data-testid="apt-detail-assign"
            className="w-full py-3 rounded-xl bg-orange-50 hover:bg-orange-100 text-[#FF5C00] font-bold text-sm">
            + Huurder toewijzen
          </button>
        )}
      </div>

      {/* Stroom (Shelly) — sectie verwijderd op verzoek gebruiker (2026-02).
          De koppeling blijft functioneel via de kaartweergave (kiosk-modaal),
          maar op de detailspagina is de UI overbodig. */}

      {/* Acties */}
      <div className="bg-white rounded-2xl shadow-sm border border-slate-100 p-5">
        <p className="text-[10px] font-black uppercase tracking-widest text-slate-400 mb-3">Documenten & acties</p>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
          <button onClick={onEdit} data-testid="apt-detail-edit"
            className="h-11 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-sm flex items-center justify-center gap-1.5">
            <Pencil className="w-3.5 h-3.5" /> Bewerk
          </button>
          {a.tenant_id && (
            <button onClick={onPlate} data-testid="apt-detail-plate"
              className="h-11 rounded-xl bg-amber-50 hover:bg-amber-100 text-amber-700 font-bold text-sm flex items-center justify-center gap-1.5">
              <span className="text-base font-black">★</span> Plaat
            </button>
          )}
          <button onClick={onDelete} data-testid="apt-detail-delete"
            className="h-11 rounded-xl bg-red-50 hover:bg-red-100 text-red-600 font-bold text-sm flex items-center justify-center gap-1.5">
            <Trash2 className="w-3.5 h-3.5" /> Verwijder
          </button>
        </div>
      </div>
    </div>
  );
}

function PlateSizeModal({ apt, onClose }) {
  const tenantId = apt.tenant_id;
  const [busy, setBusy] = useState('');   // size id die momenteel laadt
  const [err, setErr] = useState('');
  const SIZES = [
    { id: 'small',  label: 'Klein',   sub: '200 × 133 mm',  hint: 'A5-landschap, voor sticker' },
    { id: 'medium', label: 'Normaal', sub: '300 × 200 mm',  hint: 'A4-landschap, standaard' },
    { id: 'large',  label: 'Groot',   sub: '400 × 267 mm',  hint: 'A3-landschap, voordeur-plaat' },
  ];
  // Haal de PDF op als blob met auth-header en open die dan in een nieuw
  // tabblad. Voorkomt het "10-30s witte tabblad" ervaring wanneer de AI-
  // versie voor het eerst wordt gegenereerd. Toont ondertussen een spinner
  // op de gekozen knop.
  const open = async (size) => {
    if (busy) return;
    setBusy(size); setErr('');
    try {
      const { data } = await api.get(`/tenants/${tenantId}/qr-plate.pdf?size=${size}`, { responseType: 'blob' });
      const url = URL.createObjectURL(data);
      const w = window.open(url, '_blank', 'noopener,noreferrer');
      if (!w) {
        // Popup blocker actief — bied download aan via link
        const a = document.createElement('a');
        a.href = url; a.download = `qr-plaat-${apt.number}-${size}.pdf`; a.click();
      }
      // Cleanup na 60s zodat de nieuwe tab tijd heeft om te laden
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      onClose();
    } catch (e) {
      setErr(formatError(e, 'Kon de plaat niet ophalen'));
    } finally { setBusy(''); }
  };
  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
      onClick={busy ? undefined : onClose} data-testid="plate-size-modal">
      <div className="bg-white rounded-3xl shadow-2xl w-full max-w-md p-5"
        onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-3">
          <div>
            <h3 className="text-base font-extrabold text-slate-900">Gouden plaat formaat</h3>
            <p className="text-xs text-slate-500 mt-0.5">Huis {apt.number} — kies een afdrukformaat</p>
          </div>
          <button onClick={onClose} disabled={!!busy} data-testid="plate-size-close"
            className="w-8 h-8 rounded-lg hover:bg-slate-100 text-slate-500 font-bold disabled:opacity-40">
            ✕
          </button>
        </div>
        {err && <p className="mb-2 text-xs font-bold text-rose-600" data-testid="plate-size-err">{err}</p>}
        <div className="space-y-2">
          {SIZES.map((s) => (
            <button key={s.id} type="button" onClick={() => open(s.id)} disabled={!!busy}
              data-testid={`plate-size-${s.id}`}
              className="w-full text-left p-3 rounded-xl border-2 border-slate-200 hover:border-amber-500 hover:bg-amber-50 transition flex items-center justify-between gap-3 disabled:opacity-60 disabled:cursor-wait">
              <div>
                <div className="font-extrabold text-slate-900 text-sm flex items-center gap-2">
                  {busy === s.id && <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-600" />}
                  {s.label}
                </div>
                <div className="text-[11px] text-slate-500">
                  {busy === s.id ? 'Plaat wordt gegenereerd — kan tot 30 sec duren…' : s.hint}
                </div>
              </div>
              <div className="text-xs font-mono font-bold text-amber-700">{s.sub}</div>
            </button>
          ))}
        </div>
        <p className="text-[11px] text-slate-400 mt-3 leading-relaxed">
          De eerste plaat per formaat wordt door AI ontworpen (10-30 sec). Volgende keer is de plaat direct beschikbaar dankzij cache.
        </p>
      </div>
    </div>
  );
}

function TenantNfcField({ tenantId, value, onChange }) {
  // Controlled input — parent bezit state, wij tonen alleen input +
  // pending-scan overname + preview van de NFC-tag URL. Opslaan gebeurt
  // via de hoofd-Opslaan knop van het formulier, zodat er maar ÉÉN
  // handeling is voor de gebruiker.
  const [pending, setPending] = useState(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const { data } = await api.get('/admin/nfc/pending');
        if (!alive) return;
        setPending(data?.pending || null);
      } catch (err) {
        console.error('Failed to fetch pending NFC scan', err);
      }
    };
    tick();
    const id = setInterval(tick, 2000);
    return () => { alive = false; clearInterval(id); };
  }, []);

  const tenantKioskNfcUrl = (() => {
    if (!value) return '';
    try {
      const slug = localStorage.getItem('pwa_company_slug') || '';
      const origin = window.location.origin;
      const base = slug ? `${origin}/${slug}/kiosk/huurder` : `${origin}/kiosk/huurder`;
      return `${base}?nfc=${value}`;
    } catch { return ''; }
  })();

  const copyUrl = () => {
    if (!tenantKioskNfcUrl) return;
    try {
      navigator.clipboard?.writeText(tenantKioskNfcUrl);
      setCopied(true); setTimeout(() => setCopied(false), 1500);
    } catch (err) { console.error('Clipboard write failed', err); }
  };

  return (
    <div data-testid="tenant-nfc-field" className="rounded-2xl bg-orange-50/60 border border-orange-200 p-3">
      <label className="text-xs font-bold uppercase tracking-widest text-orange-700">
        NFC-kaart voor /kiosk/huurder login
      </label>
      <input
        value={value || ''}
        onChange={(e) => onChange?.(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))}
        placeholder="Bv. 04A1B2C3D4"
        data-testid="tenant-nfc-input"
        className="w-full mt-1 h-11 px-3 rounded-xl border-2 border-orange-200 focus:border-[#FF5C00] outline-none bg-white text-sm font-mono uppercase" />
      {pending && (
        <div className="mt-2 flex items-center justify-between gap-2 p-2 rounded-xl bg-emerald-50 border border-emerald-200">
          <div className="min-w-0">
            <p className="text-[10px] font-black uppercase tracking-widest text-emerald-700">Recent gescand</p>
            <p className="font-mono font-bold text-emerald-900 truncate text-sm">{pending.card_id}</p>
            <p className="text-[10px] text-emerald-700/80">{pending.scanned_seconds_ago}s geleden</p>
          </div>
          <button type="button" onClick={() => onChange?.(pending.card_id)}
            data-testid="tenant-nfc-use-pending"
            className="px-3 h-9 rounded-lg bg-emerald-500 hover:bg-emerald-600 text-white text-xs font-black uppercase tracking-widest whitespace-nowrap">
            Gebruik
          </button>
        </div>
      )}
      {value && tenantKioskNfcUrl && (
        <div className="mt-2 p-2 rounded-xl bg-slate-50 border border-slate-200">
          <p className="text-[10px] font-black uppercase tracking-widest text-slate-500 mb-1">
            iPhone/Android NFC-tag URL
          </p>
          <div className="flex items-center gap-2">
            <code className="flex-1 text-[11px] font-mono text-slate-700 truncate bg-white px-2 py-1.5 rounded border border-slate-200">
              {tenantKioskNfcUrl}
            </code>
            <button type="button" onClick={copyUrl}
              data-testid="tenant-nfc-copy-url"
              className={`px-2.5 h-8 rounded-lg text-white text-[11px] font-black whitespace-nowrap ${
                copied ? 'bg-emerald-500' : 'bg-slate-900 hover:bg-slate-800'
              }`}>
              {copied ? 'Gekopieerd' : 'Kopieer'}
            </button>
          </div>
          <p className="text-[10px] text-slate-500 mt-1">
            Schrijf deze URL naar een NFC-tag (bv. via &quot;NFC Tools&quot; app).
          </p>
        </div>
      )}
      <p className="mt-1.5 text-[11px] text-orange-700/80">
        Wordt opgeslagen samen met de rest van de huurder — 1× onderaan op Opslaan klikken.
        {!tenantId && ' Nieuwe huurders: eerst Opslaan, kaart wordt daarna direct meegenomen.'}
      </p>
    </div>
  );
}

// =====================================================================
// CameraCaptureModal — live camera stream via getUserMedia. Werkt op zowel
// desktop (webcam) als mobiel (achterste camera door facingMode:'environment').
// Bij falen (permission denied / geen camera) toont het een fallback met
// een reguliere file-picker. Geeft een File-object terug via onCapture.
// =====================================================================
function CameraCaptureModal({ onCapture, onClose }) {
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const [err, setErr] = useState('');
  const [ready, setReady] = useState(false);
  const streamRef = useRef(null);

  useEffect(() => {
    let cancelled = false;
    const start = async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) {
          setErr('Deze browser ondersteunt geen camera-toegang. Kies "Uit galerij" of neem een foto met je telefoon.');
          return;
        }
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
          audio: false,
        });
        if (cancelled) { stream.getTracks().forEach((t) => t.stop()); return; }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          videoRef.current.onloadedmetadata = () => setReady(true);
        }
      } catch (e) {
        const msg = e?.name === 'NotAllowedError'
          ? 'Camera-toegang geweigerd. Sta de camera toe in je browser-instellingen of gebruik "Uit galerij".'
          : e?.name === 'NotFoundError'
          ? 'Geen camera gevonden op dit apparaat.'
          : `Camera kon niet starten: ${e?.message || e}`;
        setErr(msg);
      }
    };
    start();
    return () => {
      cancelled = true;
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
    };
  }, []);

  const snap = () => {
    const v = videoRef.current;
    const c = canvasRef.current;
    if (!v || !c) return;
    const w = v.videoWidth || 1280;
    const h = v.videoHeight || 720;
    c.width = w; c.height = h;
    c.getContext('2d').drawImage(v, 0, 0, w, h);
    c.toBlob((blob) => {
      if (!blob) return;
      const file = new File([blob], `id-scan-${Date.now()}.jpg`, { type: 'image/jpeg' });
      onCapture(file);
    }, 'image/jpeg', 0.92);
  };

  return (
    <div className="fixed inset-0 z-[70] bg-black/80 backdrop-blur-sm flex items-center justify-center p-3"
      onClick={onClose} data-testid="id-camera-modal">
      <div onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg bg-white rounded-3xl shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between px-5 py-3 border-b border-slate-100">
          <p className="text-sm font-black text-slate-900">ID-kaart scannen</p>
          <button onClick={onClose} data-testid="id-camera-close"
            className="w-9 h-9 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-700 flex items-center justify-center">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="relative bg-black" style={{ aspectRatio: '4/3' }}>
          {err ? (
            <div className="absolute inset-0 flex items-center justify-center p-6 text-center text-white">
              <div>
                <p className="text-sm font-bold mb-3">{err}</p>
                <label htmlFor="id-camera-fallback"
                  className="inline-flex items-center gap-2 h-10 px-4 rounded-xl bg-orange-500 hover:bg-orange-600 text-white font-bold text-sm cursor-pointer">
                  <ImageIcon className="w-4 h-4" /> Kies foto uit galerij
                </label>
                <input id="id-camera-fallback" type="file" accept="image/*" className="hidden"
                  onChange={(e) => { const f = e.target.files?.[0]; if (f) onCapture(f); }}
                  data-testid="id-camera-fallback-input" />
              </div>
            </div>
          ) : (
            <>
              <video ref={videoRef} autoPlay playsInline muted
                className="w-full h-full object-cover"
                data-testid="id-camera-video" />
              {!ready && (
                <div className="absolute inset-0 flex items-center justify-center text-white">
                  <Loader2 className="w-8 h-8 animate-spin" />
                </div>
              )}
              {/* ID kaart overlay-guide */}
              <div className="absolute inset-0 pointer-events-none flex items-center justify-center">
                <div className="w-[85%] aspect-[85/54] rounded-2xl border-4 border-white/70 shadow-[0_0_0_9999px_rgba(0,0,0,0.35)]" />
              </div>
            </>
          )}
        </div>
        <canvas ref={canvasRef} className="hidden" />
        {!err && (
          <div className="p-4 flex items-center justify-center gap-3">
            <button onClick={snap} disabled={!ready} data-testid="id-camera-snap"
              className="w-16 h-16 rounded-full bg-[#FF5C00] hover:bg-[#C74600] disabled:opacity-40 text-white flex items-center justify-center shadow-lg ring-4 ring-white">
              <div className="w-11 h-11 rounded-full border-4 border-white" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}


// =====================================================================
// IdScannerField — knop-groep om een ID-kaart foto toe te voegen tijdens
// het aanmaken/bewerken van een huurder. Op mobiel opent `capture=environment`
// direct de camera. Op desktop valt het terug op file-picker.
// De foto wordt door TenantForm pas geüpload NA het opslaan van de huurder.
// Na kiezen loopt de foto door de OCR-endpoint zodat name/id_number/birth_date
// automatisch ingevuld kunnen worden (call onOcr callback).
// =====================================================================
function IdScannerField({ pendingFile, onFile, onOcr }) {
  const [preview, setPreview] = useState('');
  const [ocring, setOcring] = useState(false);
  const [ocrResult, setOcrResult] = useState(null);
  const [camOpen, setCamOpen] = useState(false);
  const previewUrl = pendingFile ? URL.createObjectURL(pendingFile) : '';
  useEffect(() => () => { if (previewUrl) URL.revokeObjectURL(previewUrl); }, [previewUrl]);

  const runOcr = async (file) => {
    if (!file || !onOcr) return;
    setOcring(true); setOcrResult(null);
    try {
      const { data } = await postIdOcr('/tenants/ocr-id-card', file);
      setOcrResult(data);
      onOcr(data);
    } catch (e) {
      setOcrResult({ error: e?.response?.data?.detail || 'OCR mislukt' });
    } finally { setOcring(false); }
  };

  const handleFile = (f) => {
    onFile(f);
    if (f) runOcr(f);
  };

  return (
    <div>
      <label className="text-xs font-bold uppercase tracking-widest text-slate-500">ID-kaart</label>
      {/* Instructie-tekst verwijderd op verzoek gebruiker (2026-02). */}
      <div className="grid grid-cols-2 gap-2 mt-2">
        <button type="button" onClick={() => setCamOpen(true)}
          className="h-11 rounded-xl bg-orange-50 hover:bg-orange-100 text-[#FF5C00] font-bold text-sm flex items-center justify-center gap-1.5 cursor-pointer border-2 border-orange-100"
          data-testid="tenant-id-scan-btn">
          <ScanLine className="w-4 h-4" /> Scan camera
        </button>
        <label htmlFor="tenant-id-pick"
          className="h-11 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-sm flex items-center justify-center gap-1.5 cursor-pointer">
          <ImageIcon className="w-4 h-4" /> Uit galerij
        </label>
        <input id="tenant-id-pick" type="file" accept="image/*"
          className="hidden"
          onChange={(e) => { const f = e.target.files?.[0]; if (f) handleFile(f); }}
          data-testid="tenant-id-pick-input" />
      </div>
      {camOpen && (
        <CameraCaptureModal
          onCapture={(f) => { setCamOpen(false); handleFile(f); }}
          onClose={() => setCamOpen(false)} />
      )}
      {pendingFile && (
        <div className="mt-2 rounded-xl overflow-hidden border border-slate-200 relative">
          <img loading="lazy" src={previewUrl} alt="ID scan"
            className="w-full max-h-40 object-contain bg-slate-50 cursor-pointer"
            onClick={() => setPreview(true)} />
          <button type="button" onClick={() => { onFile(null); setOcrResult(null); }}
            data-testid="tenant-id-scan-clear"
            className="absolute top-2 right-2 w-7 h-7 rounded-full bg-white/95 shadow border border-slate-200 flex items-center justify-center">
            <X className="w-3.5 h-3.5" />
          </button>
          <span className="absolute bottom-2 left-2 bg-white/90 backdrop-blur px-2 py-0.5 rounded-lg text-[10px] font-bold text-slate-700">
            {pendingFile.name || 'Scan'} · {Math.round((pendingFile.size || 0) / 1024)} KB
          </span>
        </div>
      )}
      {ocring && (
        <div className="mt-2 rounded-lg bg-sky-50 border border-sky-200 p-2 flex items-center gap-2 text-xs font-bold text-sky-700"
          data-testid="tenant-ocr-loading">
          <Loader2 className="w-4 h-4 animate-spin" />
          ID-kaart wordt gelezen…
        </div>
      )}
      {ocrResult && !ocrResult.error && ocrResult.confidence > 0 && (
        <div className="mt-2 rounded-lg bg-emerald-50 border border-emerald-200 p-2 text-xs text-emerald-800"
          data-testid="tenant-ocr-result">
          ✓ Ingevuld: <b>{ocrResult.name || '?'}</b> · {ocrResult.id_number || '?'} · {ocrResult.birth_date || '?'}
          <span className="opacity-60 ml-1">({Math.round(ocrResult.confidence * 100)}%)</span>
        </div>
      )}
      {!ocrResult?.error && idOcrProviderLabel(ocrResult?.provider) && (
        <p className="mt-1 text-xs text-slate-500">Gescand met {idOcrProviderLabel(ocrResult.provider)}</p>
      )}
      {ocrResult?.error && (
        <div className="mt-2 rounded-lg bg-amber-50 border border-amber-200 p-2 text-xs text-amber-800">
          Automatisch lezen mislukt — vul de velden handmatig in. ({ocrResult.error})
        </div>
      )}
      {preview && (
        <div className="fixed inset-0 z-[60] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setPreview(false)}>
          <img loading="lazy" src={previewUrl} alt="ID scan groot" className="max-w-full max-h-full rounded-xl" />
        </div>
      )}
    </div>
  );
}

function TenantForm({ initial, apartments, onCancel, onSaved, popup = false }) {
  const [data, setData] = useState(initial || {
    name: '', phone: '', email: '', apartment_id: '',
    nfc_card_id: '', birth_date: '', id_number: '',
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  // Gescande/gekozen ID-foto — nog niet geüpload. Wordt na tenant-save
  // via `/tenants/{id}/id-photo` verstuurd zodat multer-error op create
  // niet voor blocking wordt.
  const [pendingIdPhoto, setPendingIdPhoto] = useState(null);
  // Onthoud wat de NFC-kaart was BIJ HET LADEN, zodat we alleen een extra
  // PUT doen wanneer de gebruiker de kaart daadwerkelijk heeft gewijzigd.
  const originalNfc = (initial?.nfc_card_id || '').toUpperCase();

  const save = async () => {
    setLoading(true); setError('');
    try {
      const payload = {
        name: data.name,
        phone: data.phone || '',
        email: data.email || '',
        apartment_id: data.apartment_id || null,
        birth_date: data.birth_date || '',
        id_number: data.id_number || '',
      };
      let saved;
      if (initial?.id) {
        const { data: r } = await api.put(`/tenants/${initial.id}`, payload);
        saved = r;
      } else {
        const { data: r } = await api.post('/tenants', payload);
        saved = r;
        // Kiosk: nieuwe huurder met appartement → direct de verplichte borgstap.
        if (r?.apartment_id && r?.deposit_status === 'pending') {
          setTimeout(() => window.dispatchEvent(new CustomEvent('kiosk-deposit-open', { detail: r })), 300);
        }
      }
      // NFC-kaart synchroniseren (aparte endpoint met uniciteit-check).
      const newNfc = (data.nfc_card_id || '').toUpperCase();
      if (newNfc !== originalNfc && saved?.id) {
        try {
          const { data: nfcRes } = await api.put(
            `/admin/tenants/${saved.id}/nfc-card`,
            { card_id: newNfc || null },
          );
          saved = { ...saved, nfc_card_id: nfcRes?.nfc_card_id || null };
        } catch (e) {
          setError(`Huurder opgeslagen, maar kaart niet gekoppeld: ${formatError(e)}`);
          setLoading(false);
          return;
        }
      }
      // Pending ID-photo uploaden (na huurder-save zodat tenant-id bestaat).
      if (pendingIdPhoto && saved?.id) {
        try {
          const fd = new FormData();
          fd.append('file', pendingIdPhoto);
          const { data: idr } = await api.post(`/tenants/${saved.id}/id-photo`, fd,
            { headers: { 'Content-Type': 'multipart/form-data' } });
          saved = {
            ...saved,
            id_photo_url: idr?.id_photo_url || saved.id_photo_url,
            avatar_url: idr?.avatar_url || null,
          };
        } catch (e) {
          setError(`Huurder opgeslagen, maar ID-foto niet: ${formatError(e)}`);
          setLoading(false);
          return;
        }
      }
      onSaved(saved);
    } catch (e) { setError(formatError(e)); }
    finally { setLoading(false); }
  };
  return (
    <KeyboardSafeModal onClose={onCancel} testId="tenant-modal" maxWidthClass="sm:max-w-lg" portalToBody={popup}>
      <KeyboardSafeModal.Header>
        <div className="flex items-center justify-between">
          <h3 className="text-xl font-black text-slate-900">{initial ? 'Huurder bewerken' : 'Nieuwe huurder'}</h3>
          <button onClick={onCancel} className="w-9 h-9 rounded-full bg-slate-100 flex items-center justify-center"><X className="w-4 h-4" /></button>
        </div>
      </KeyboardSafeModal.Header>
      <KeyboardSafeModal.Body>
        {error && <div className="mb-4 p-2.5 bg-red-50 border border-red-200 text-red-600 rounded-xl text-sm">{error}</div>}
        <div className="space-y-3">
          <div>
            <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Naam *</label>
            <input value={data.name} onChange={(e) => setData({ ...data, name: e.target.value })} data-testid="tenant-name" required
              className="w-full mt-1 h-12 px-4 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none" />
          </div>
          <div className="grid sm:grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Telefoon</label>
              <input value={data.phone} onChange={(e) => setData({ ...data, phone: e.target.value })} data-testid="tenant-phone"
                className="w-full mt-1 h-12 px-4 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none" />
            </div>
            <div>
              <label className="text-xs font-bold uppercase tracking-widest text-slate-500">E-mail</label>
              <input type="email" value={data.email} onChange={(e) => setData({ ...data, email: e.target.value })} data-testid="tenant-email"
                className="w-full mt-1 h-12 px-4 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none" />
            </div>
          </div>
          <div>
            <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Appartement</label>
            <select value={data.apartment_id || ''} onChange={(e) => setData({ ...data, apartment_id: e.target.value })}
              disabled={!!initial?.id}
              data-testid="tenant-apartment"
              className="w-full mt-1 h-12 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none bg-white">
              <option value="">— Geen —</option>
              {apartments.map((a) => (
                <option key={a.id} value={a.id} disabled={a.tenant_id && a.tenant_id !== initial?.id}>
                  {a.number}{a.tenant_name ? ` (bezet door ${a.tenant_name})` : ''}
                </option>
              ))}
            </select>
            {initial?.id && <p className="mt-1 text-xs text-slate-500">Appartement wijzigen? Gebruik de vertrek- en koppelprocedure.</p>}
          </div>
          {/* "Internet per maand" veld verwijderd op verzoek gebruiker
              (2026-02) — niet meer relevant in het nieuwe-huurder formulier. */}
          {/* Persoonsgegevens t.b.v. huurcontract PDF */}
          <div className="grid grid-cols-2 gap-4">
            <div className="min-w-0">
              <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Geboortedatum</label>
              <input type="date"
                value={data.birth_date || ''}
                onChange={(e) => setData({ ...data, birth_date: e.target.value })}
                data-testid="tenant-birth-date"
                className="w-full min-w-0 mt-1 h-12 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none appearance-none bg-white" />
            </div>
            <div className="min-w-0">
              <label className="text-xs font-bold uppercase tracking-widest text-slate-500">ID-nummer</label>
              <input type="text"
                value={data.id_number || ''}
                onChange={(e) => setData({ ...data, id_number: e.target.value.toUpperCase() })}
                data-testid="tenant-id-number"
                placeholder="bv. AB123456"
                className="w-full min-w-0 mt-1 h-12 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none uppercase" />
            </div>
          </div>
          {/* ID-kaart scanner — opent camera op mobiel en fallback file-picker
              op desktop. Foto wordt direct als `pending_id_photo` in state
              gezet en pas geüpload NA het aanmaken/opslaan van de huurder.
              onOcr vult automatisch naam/ID-nr/geboortedatum in. */}
          <IdScannerField pendingFile={pendingIdPhoto} onFile={setPendingIdPhoto}
            onOcr={(ocr) => setData((d) => ({
              ...d,
              name: (!d.name && ocr.name) ? ocr.name : d.name,
              id_number: (!d.id_number && ocr.id_number) ? ocr.id_number : d.id_number,
              birth_date: (!d.birth_date && ocr.birth_date) ? ocr.birth_date : d.birth_date,
            }))} />
        </div>
      </KeyboardSafeModal.Body>
      <KeyboardSafeModal.Footer className="flex gap-3">
        <button onClick={onCancel} className="flex-1 h-12 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold">Annuleren</button>
        <button onClick={save} disabled={loading || !data.name} data-testid="tenant-save"
          className="flex-1 h-12 rounded-xl bg-[#FF5C00] hover:bg-[#E05200] text-white font-bold flex items-center justify-center gap-2 disabled:opacity-50">
          {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
          Opslaan
        </button>
      </KeyboardSafeModal.Footer>
    </KeyboardSafeModal>
  );
}

function TenantPinModal({ tenant, onCancel, onSaved }) {
  const [pin, setPin] = useState('');
  const [confirm, setConfirm] = useState('');
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [savedPin, setSavedPin] = useState(null);
  const kioskUrl = (() => {
    try {
      const slug = localStorage.getItem('pwa_company_slug') || '';
      const origin = window.location.origin;
      return slug ? `${origin}/kiosk/huurder?c=${slug}` : `${origin}/kiosk/huurder`;
    } catch { return '/kiosk/huurder'; }
  })();
  const save = async () => {
    setErr('');
    if (!/^\d{4}$/.test(pin)) { setErr('PIN moet 4 cijfers zijn'); return; }
    if (pin !== confirm) { setErr('PINs komen niet overeen'); return; }
    setLoading(true);
    try {
      await api.post('/auth/tenant-set-pin', { tenant_id: tenant.id, pin });
      setSavedPin(pin);
    } catch (e) { setErr(formatError(e)); }
    finally { setLoading(false); }
  };
  return (
    <KeyboardSafeModal onClose={onCancel} testId="tenant-pin-modal">
      <KeyboardSafeModal.Header>
        <div className="flex items-center justify-between">
          <h3 className="text-xl font-black text-slate-900">
            {savedPin ? 'PIN ingesteld' : `Portal PIN voor ${tenant.name}`}
          </h3>
          <button onClick={onCancel} className="w-9 h-9 rounded-full bg-slate-100 flex items-center justify-center"><X className="w-4 h-4" /></button>
        </div>
      </KeyboardSafeModal.Header>
      <KeyboardSafeModal.Body>
        {!savedPin ? (
          <>
            <p className="text-sm text-slate-500 mb-4">
              Stel een 4-cijferige PIN in. <b>{tenant.name}</b> kan hiermee inloggen op de Huurder Kiosk
              (<code className="bg-slate-100 px-1 rounded text-xs">/kiosk/huurder</code>) of het huurderportaal
              (<code className="bg-slate-100 px-1 rounded text-xs">/huurder</code>).
            </p>
            {err && <div className="mb-3 p-2.5 bg-red-50 border border-red-200 text-red-600 rounded-xl text-sm">{err}</div>}
            <div className="space-y-3">
              <div>
                <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Nieuwe PIN</label>
                <input type="password" inputMode="numeric" maxLength={4} value={pin}
                  onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                  data-testid="tenant-pin-new"
                  className="w-full mt-1 h-14 px-4 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none text-2xl tracking-[0.5em] text-center font-bold" />
              </div>
              <div>
                <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Bevestig</label>
                <input type="password" inputMode="numeric" maxLength={4} value={confirm}
                  onChange={(e) => setConfirm(e.target.value.replace(/\D/g, '').slice(0, 4))}
                  data-testid="tenant-pin-confirm"
                  className="w-full mt-1 h-14 px-4 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none text-2xl tracking-[0.5em] text-center font-bold" />
              </div>
            </div>
          </>
        ) : (
          <>
            <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-4 mb-4 text-center">
              <Check className="w-8 h-8 text-emerald-500 mx-auto mb-2" />
              <p className="text-sm font-bold text-slate-900">PIN <span className="font-black text-[#FF5C00]">{savedPin}</span> is ingesteld voor {tenant.name}.</p>
            </div>
            <p className="text-xs font-bold uppercase tracking-widest text-slate-500 mb-1">Huurder kan nu inloggen via</p>
            <div className="bg-slate-50 rounded-xl p-3 mb-3 flex items-center gap-2 break-all">
              <code className="text-xs text-slate-700 flex-1">{kioskUrl}</code>
              <button onClick={() => { try { navigator.clipboard.writeText(kioskUrl); } catch { /* ignore */ } }}
                data-testid="tenant-pin-copy-link"
                className="text-xs font-bold text-[#FF5C00] hover:underline shrink-0">Kopieer</button>
            </div>
          </>
        )}
      </KeyboardSafeModal.Body>
      <KeyboardSafeModal.Footer className={savedPin ? 'flex gap-2' : ''}>
        {!savedPin ? (
          <button onClick={save} disabled={loading || !pin || !confirm} data-testid="tenant-pin-save"
            className="w-full h-12 rounded-xl bg-[#FF5C00] hover:bg-[#E05200] text-white font-bold flex items-center justify-center gap-2 disabled:opacity-50">
            {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
            PIN opslaan
          </button>
        ) : (
          <>
            <a href={kioskUrl} target="_blank" rel="noreferrer"
              data-testid="tenant-pin-open-kiosk"
              className="flex-1 h-11 rounded-xl bg-[#FF5C00] hover:bg-[#E05200] text-white font-bold inline-flex items-center justify-center gap-2 text-sm">
              Open Huurder Kiosk
            </a>
            <button onClick={onSaved} className="flex-1 h-11 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-sm">
              Sluiten
            </button>
          </>
        )}
      </KeyboardSafeModal.Footer>
    </KeyboardSafeModal>
  );
}

// Borg in het huurdersdossier: ontvangen / gerestitueerd / deels verrekend.
function TenantDepositCard({ tenant }) {
  const { data } = useApiSWR('/deposits');
  const deps = (Array.isArray(data) ? data : []).filter((d) => d.tenant_id === tenant.id);
  const ST = { held: ['Ontvangen', 'bg-amber-100 text-amber-700'], refunded: ['Gerestitueerd', 'bg-emerald-100 text-emerald-700'], partial: ['Deels verrekend', 'bg-sky-100 text-sky-700'] };
  const pending = tenant.deposit_required && tenant.deposit_status !== 'paid';
  return (
    <div className="bg-white rounded-2xl shadow-sm border border-slate-100 p-4" data-testid="tenant-deposit-card">
      <h2 className="text-sm font-black text-slate-900 uppercase tracking-widest mb-2">Borg</h2>
      {pending && <p className="text-sm font-bold text-sky-700" data-testid="tenant-deposit-pending">Wacht op borg — contract en facturen starten na betaling</p>}
      {!pending && deps.length === 0 && <p className="text-sm text-slate-500">Geen borg geregistreerd</p>}
      <div className="space-y-2">
        {deps.map((d) => {
          const [label, cls] = ST[d.status] || ST.held;
          return (
            <div key={d.id} className="flex items-center justify-between gap-2 rounded-xl bg-slate-50 px-3 py-2" data-testid={`tenant-deposit-${d.id}`}>
              <div className="min-w-0">
                <p className="text-sm font-black text-slate-900">{fmtMoney(d.amount, d.currency)}{d.receipt_no ? <span className="text-xs font-bold text-slate-400"> · {d.receipt_no}</span> : null}</p>
                <p className="text-xs text-slate-500">
                  {new Date(d.created_at).toLocaleDateString('nl-NL')}
                  {d.status !== 'held' && ` · terug ${fmtMoney(d.refund_amount, d.currency)}`}
                  {d.deduction_damage > 0 && ` · schade ${fmtMoney(d.deduction_damage, d.currency)}`}
                  {d.deduction_arrears > 0 && ` · achterstand ${fmtMoney(d.deduction_arrears, d.currency)}`}
                </p>
              </div>
              <span className={`shrink-0 text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded ${cls}`}>{label}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function Tenants({
  embedded = false, kioskLayout = false, onBack, desktopPopup = false, focusEntity,
  onFocusEntityConsumed, editOnly = false, onEditOnlyClose, onOpenFinance,
}) {
  // SWR cache — bij tabwissel wordt de vorige data direct getoond en
  // achtergrond-revalidate hoeven we niet af te wachten.
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState('all'); // all | with_apt | without_apt
  const [tablePage, setTablePage] = useState(1);
  const [desktopViewport, setDesktopViewport] = useState(() => typeof window !== 'undefined' && window.innerWidth >= 768);
  const desktopKiosk = embedded && desktopPopup && desktopViewport && !kioskLayout;
  useEffect(() => {
    const update = () => setDesktopViewport(window.innerWidth >= 768);
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  const debouncedQ = useDebounced(q.trim());
  // Server-side: 25 huurders per pagina; zoeken/filter/tellers over alle huurders.
  const tenantParams = useMemo(() => ({ filter, q: debouncedQ }), [filter, debouncedQ]);
  const paged = usePagedList('/tenants/paged', tenantParams, { liveKey: '/tenants' });
  const refetchTenants = paged.refetch;
  const desktopParams = new URLSearchParams({
    filter: filter === 'archived' ? 'all' : filter,
    q: debouncedQ,
    offset: String((tablePage - 1) * KIOSK_TABLE_PAGE_SIZE),
    limit: String(KIOSK_TABLE_PAGE_SIZE),
  });
  const { data: desktopData, error: desktopError, isLoading: desktopLoading, mutate: refetchDesktop } =
    useApiSWR(desktopKiosk ? `/tenants/paged?${desktopParams}` : null, { keepPreviousData: false });
  const { data: aptsRaw, mutate: refetchApts } = useApiSWR('/apartments');
  const items = desktopKiosk ? (desktopData?.items || []) : paged.items;
  const apts = aptsRaw || [];
  const summary = (desktopKiosk ? desktopData?.summary : paged.summary) || {};
  const loaded = desktopKiosk ? !desktopLoading && q.trim() === debouncedQ : !paged.loading;
  useEffect(() => {
    if (!desktopKiosk || !desktopData || desktopError) return;
    const lastPage = Math.max(1, Math.ceil(desktopData.total / KIOSK_TABLE_PAGE_SIZE));
    if (tablePage > lastPage) setTablePage(lastPage);
  }, [desktopKiosk, desktopData, desktopError, tablePage]);
  const load = useCallback(async () => {
    // Handmatige refresh — bv. na create/delete. Beide keys parallel her-fetchen.
    await Promise.all([refetchTenants(), refetchApts(), ...(desktopKiosk ? [refetchDesktop()] : [])]);
  }, [refetchTenants, refetchApts, desktopKiosk, refetchDesktop]);

  const [editing, setEditing] = useState(() => (
    focusEntity?.type === 'tenant-edit' && focusEntity.record?.id === focusEntity.id
      ? focusEntity.record : null
  ));
  const [creating, setCreating] = useState(false);
  const [pinFor, setPinFor] = useState(null);
  const [detailId, setDetailId] = useState(null);  // huurder in detail-view
  const [detailTenantError, setDetailTenantError] = useState('');
  const [backfilling, setBackfilling] = useState(false);
  // POLLING VERWIJDERD (per user verzoek 2026-02-28): SWR cache + SSE
  // dekken alle huurder-updates. Vroeger stond hier een 45s useAutoRefresh.

  // Luister naar `focus-entity` uit de globale zoekbalk — open direct
  // de gekozen huurder in de detail-view i.p.v. de hele lijst tonen.
  useEffect(() => {
    const handler = (e) => {
      const d = e.detail || {};
      if (d.type === 'tenant' && d.id) setDetailId(d.id);
    };
    window.addEventListener('focus-entity', handler);
    const onNew = () => { setDetailId(null); setCreating(true); };
    window.addEventListener('kiosk-tenant-new', onNew);
    return () => { window.removeEventListener('focus-entity', handler); window.removeEventListener('kiosk-tenant-new', onNew); };
  }, []);
  useEffect(() => {
    if (focusEntity?.type === 'tenant-archive') {
      setFilter('archived');
      onFocusEntityConsumed?.();
      return;
    }
    if (!['tenant', 'tenant-edit'].includes(focusEntity?.type) || !focusEntity.id) return;
    if (focusEntity.type === 'tenant-edit' && focusEntity.record?.id === focusEntity.id) return;
    setDetailId(focusEntity.id);
    if (focusEntity.type === 'tenant') onFocusEntityConsumed?.();
  }, [focusEntity, onFocusEntityConsumed]);
  // Huurder niet in de geladen pagina's (bv. via zoekbalk) → los ophalen.
  const [detailTenant, setDetailTenant] = useState(null);
  const detailInList = !!detailId && items.some((x) => x.id === detailId);
  useEffect(() => {
    if (!detailId || detailInList || !loaded) return;
    setDetailTenantError('');
    api.get('/tenants/paged', { params: { id: detailId } })
      .then(({ data }) => {
        if (data.items?.[0]) setDetailTenant(data.items[0]);
        else {
          setDetailTenantError('Huurder niet gevonden.');
          setDetailId(null);
        }
      })
      .catch((error) => {
        setDetailTenantError(formatError(error, 'Huurder ophalen mislukt.'));
        setDetailId(null);
      });
  }, [detailId, detailInList, loaded]);
  useEffect(() => {
    if (!editOnly || focusEntity?.type !== 'tenant-edit' || !focusEntity.id) return;
    if (focusEntity.record?.id === focusEntity.id) {
      setEditing(focusEntity.record);
      return;
    }
    const tenant = items.find((item) => item.id === focusEntity.id)
      || (detailTenant?.id === focusEntity.id ? detailTenant : null);
    if (!tenant) return;
    setDetailId(null);
    setEditing(tenant);
  }, [editOnly, focusEntity, items, detailTenant]);
  const [confirmDel, setConfirmDel] = useState(null);
  const [deleteError, setDeleteError] = useState('');
  const [deleting, setDeleting] = useState(false);
  const doDel = async (id) => {
    setDeleting(true);
    setDeleteError('');
    try {
      await api.delete(`/tenants/${id}`);
    } catch (error) {
      const message = formatError(error, 'Huurder verwijderen mislukt.');
      if (embedded || kioskLayout) setDeleteError(message);
      else window.alert(message);
      setDeleting(false);
      return;
    }
    setDeleting(false);
    setConfirmDel(null); setDetailId(null); load();
  };
  const del = async (id) => {
    if (embedded || kioskLayout) {
      const tenant = items.find((item) => item.id === id) || (detailTenant?.id === id ? detailTenant : null);
      setDeleteError('');
      setConfirmDel({ id, name: tenant?.name, apartment: tenant?.apartment_number });
      return;
    }
    if (!(await hostConfirm('Huurder verwijderen?'))) return;
    doDel(id);
  };

  // Shared modals — moeten ook in de detail-view zichtbaar zijn, anders
  // gebeurt er pas iets na "Terug" klikken.
  const sharedModals = (
    <>
      {(creating || editing) && (
        <TenantForm initial={editing} apartments={apts} popup={desktopKiosk && creating && !editing}
          onCancel={() => { setEditing(null); setCreating(false); }}
          onSaved={() => { setEditing(null); setCreating(false); load(); }} />
      )}
      {pinFor && <TenantPinModal tenant={pinFor}
        onCancel={() => setPinFor(null)}
        onSaved={() => setPinFor(null)} />}
      {confirmDel && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" data-testid="tenant-delete-modal" onClick={() => { if (!deleting) setConfirmDel(null); }}>
          <div className="bg-white rounded-2xl w-full max-w-sm p-6 space-y-4 text-center" onClick={(e) => e.stopPropagation()}>
            <Trash2 className="w-9 h-9 text-red-500 mx-auto" />
            <p className="text-lg font-black text-slate-900">Huurder verwijderen?</p>
            {confirmDel.name && <p className="text-sm text-slate-700">
              <strong>{confirmDel.name}</strong>{confirmDel.apartment ? ` · ${confirmDel.apartment}` : ''}
            </p>}
            {deleteError && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm font-semibold text-red-700">{deleteError}</p>}
            <div className="grid grid-cols-2 gap-2">
              <button type="button" onClick={() => setConfirmDel(null)} disabled={deleting} data-testid="tenant-delete-cancel"
                className="h-12 rounded-xl bg-slate-100 text-slate-700 font-black text-sm disabled:opacity-50">Annuleren</button>
              <button type="button" onClick={() => doDel(confirmDel.id)} disabled={deleting} data-testid="tenant-delete-confirm"
                className="h-12 rounded-xl bg-red-500 text-white font-black text-sm disabled:opacity-50">{deleting ? 'Bezig…' : 'Verwijderen'}</button>
            </div>
          </div>
        </div>
      )}
    </>
  );

  const filtered = items;
  const counts = summary.counts || { all: 0, with_apt: 0, without_apt: 0 };
  const tenantFilterCount = counts[filter] ?? counts.all ?? 0;
  const missingAvatars = summary.missingAvatars || 0;
  const withAvatars = summary.withAvatars || 0;
  const runBackfill = async (force = false) => {
    const label = force ? `alle ${withAvatars} bestaande pasfoto's OPNIEUW genereren (met strakkere crop)` : `pasfoto's uit ID-kaarten voor ${missingAvatars} huurder(s) genereren`;
    if (!(await hostConfirm(`${label}? Dit duurt ~2s per huurder.`))) return;
    setBackfilling(true);
    try {
      const { data } = await api.post(`/tenants/backfill-avatars${force ? '?force=true' : ''}`);
      window.alert(`Klaar! ${data.done} pasfoto's aangemaakt, ${data.failed} mislukt.`);
      await load();
    } catch (e) {
      window.alert('Backfill mislukt: ' + (e?.response?.data?.detail || e.message));
    } finally { setBackfilling(false); }
  };
  const backfillBanner = missingAvatars > 0 && (
    <div className="bg-orange-50 border border-orange-200 rounded-2xl p-3 flex items-center gap-3 flex-wrap" data-testid="tenants-backfill-banner">
      <UserCircle className="w-5 h-5 text-[#FF5C00] shrink-0" />
      <p className="text-xs sm:text-sm text-slate-700 flex-1 min-w-0">
        <span className="font-black">{missingAvatars} huurder(s)</span> heeft een ID-kaart, maar nog geen pasfoto-avatar.
      </p>
      <button onClick={() => runBackfill(false)} disabled={backfilling}
        data-testid="tenants-backfill-btn"
        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#FF5C00] hover:bg-[#E05200] text-white text-xs font-bold disabled:opacity-50">
        {backfilling ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
        {backfilling ? 'Bezig…' : 'Genereer nu'}
      </button>
    </div>
  );
  const tenantResults = filter === 'archived' ? (
    <ArchivedTenants onChanged={load} />
  ) : !loaded ? (
    <ListSkeleton rows={5} testid="tenants-skeleton" />
  ) : filtered.length === 0 ? (embedded ? <FxEmpty text="Geen huurders gevonden." testId="tenants-empty" /> :
    <div className="bg-white rounded-2xl p-10 text-center shadow-sm" data-testid="tenants-empty">
      <Users className="w-12 h-12 mx-auto text-slate-300 mb-2" />
      <p className="text-slate-500 font-semibold">Geen huurders gevonden.</p>
    </div>
  ) : (
    <div className="space-y-2">
      {filtered.map((t) => (
        <TenantRow key={t.id} t={t}
          onOpen={() => setDetailId(t.id)}
          onPin={() => setPinFor(t)}
          onDelete={() => del(t.id)} />
      ))}
      <LoadMoreSentinel active={paged.hasMore || paged.loadingMore} onVisible={paged.loadMore} testid="tenants-load-more" />
    </div>
  );

  if (editOnly) {
    return editing ? (
      <TenantForm initial={editing} apartments={apts} popup={desktopKiosk}
        onCancel={onEditOnlyClose} onSaved={onEditOnlyClose} />
    ) : detailTenantError ? (
      <div role="alert" className="mx-auto max-w-md rounded-xl bg-red-50 p-4 text-sm text-red-700">
        <p>{detailTenantError}</p>
        <button type="button" onClick={() => {
          setDetailTenantError('');
          setDetailId(focusEntity.id);
        }} className="mt-2 min-h-11 font-bold">Opnieuw proberen</button>
      </div>
    ) : (
      <div role="status" className="flex min-h-40 items-center justify-center text-sm font-semibold text-slate-500"
        data-testid="tenant-edit-loading">
        <Loader2 className="mr-2 h-5 w-5 animate-spin text-[#FF5C00]" /> Huurder laden…
      </div>
    );
  }

  if (kioskLayout) {
    if (detailId) {
      const tenant = items.find((item) => item.id === detailId)
        || (detailTenant?.id === detailId ? detailTenant : null);
      return (
        <div className="h-full w-full overflow-y-auto bg-[#FF5C00] px-3 py-3 sm:px-5"
          data-testid="kiosk-tenant-detail">
          {!tenant ? (
            <ListSkeleton rows={3} testid="tenant-detail-loading" />
          ) : (
            <div className="mx-auto max-w-7xl">
              <TenantDetail tenant={tenant}
                onBack={() => setDetailId(null)}
                onEdit={() => setEditing(tenant)}
                onPin={() => setPinFor(tenant)}
                onDelete={() => del(tenant.id)}
                onReload={load}
                onOpenFinance={onOpenFinance ? () => onOpenFinance(tenant.id) : undefined}
                kioskMode />
            </div>
          )}
          {sharedModals}
        </div>
      );
    }

    const filters = [
      { value: 'all', label: 'Alle huurders', count: counts.all },
      { value: 'with_apt', label: 'Met appartement', count: counts.with_apt },
      { value: 'without_apt', label: 'Zonder appartement', count: counts.without_apt },
      { value: 'archived', label: 'Archief', count: counts.archived ?? 0 },
    ];
    return (
      <div className="h-full w-full bg-[#FF5C00] flex flex-col pt-[max(var(--kiosk-sat),12px)] md:pt-0"
        style={{ paddingLeft: '1.5vw', paddingRight: '1.5vw' }} data-testid="kiosk-tenants-panel">
        <div className="kiosk-chrome md:hidden flex items-center justify-between gap-2 px-1 sm:px-2 py-2 shrink-0">
          <button type="button" onClick={onBack} data-testid="tenants-panel-back"
            className="inline-flex items-center gap-1.5 rounded-lg bg-white/20 px-3 py-1.5 font-bold text-white active:scale-95">
            <ArrowLeft className="h-4 w-4" /> Terug
          </button>
          <p className="text-right text-xs font-semibold text-white">Huurdersbeheer</p>
        </div>

        <div className="flex-1 min-h-0 flex flex-col gap-2 overflow-hidden pb-3 md:flex-row md:gap-3 md:pt-3">
          <section className="kiosk-admin-list order-2 flex min-h-0 min-w-0 flex-[3] flex-col overflow-hidden rounded-2xl bg-white p-2.5 sm:p-5 md:order-1"
            data-testid="kiosk-tenants-list">
            <div className="mb-2 flex items-center justify-between gap-2 sm:mb-3 sm:gap-3">
              <div className="min-w-0">
                <h1 className="truncate text-lg font-black tracking-tight text-slate-900 sm:text-xl">Alle huurders</h1>
                <p className="text-xs font-semibold text-slate-500">{summary.totalCount || 0} geregistreerd</p>
              </div>
              <span className="shrink-0 rounded-xl bg-slate-100 px-2.5 py-1 text-xs font-bold text-slate-500"
                data-testid="kiosk-tenants-count">{counts.all} huurders</span>
            </div>

            <button type="button" onClick={() => setCreating(true)} data-testid="tenant-new-btn-mobile"
              className="kiosk-admin-mobile-action mb-2 w-full items-center justify-center gap-2 rounded-xl bg-[#FF5C00] px-3 py-2.5 font-black text-white">
              <Plus className="h-4 w-4" /> Nieuwe huurder
            </button>

            <div className="mb-2 flex gap-1.5 overflow-x-auto pb-0.5 sm:mb-3 sm:gap-2 sm:pb-1" data-testid="tenant-filter-bar">
              {filters.map((item) => (
                <button key={item.value} type="button" onClick={() => setFilter(item.value)}
                  data-testid={`tenant-filter-${item.value}`}
                  className={`shrink-0 rounded-xl px-2.5 py-1.5 text-[11px] font-bold transition sm:px-3 sm:py-2 sm:text-xs ${
                    filter === item.value ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                  }`}>
                  {item.label} ({item.count})
                </button>
              ))}
            </div>

            <div className="relative mb-2 shrink-0 sm:mb-3">
              <Search className="absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input value={q} onChange={(event) => setQ(event.target.value)}
                placeholder="Zoek huurder of appartement…" data-testid="tenant-search"
                className="h-9 w-full rounded-xl border border-slate-200 bg-white pl-10 pr-3 text-xs font-medium outline-none focus:border-[#FF5C00] sm:h-11 sm:text-sm" />
            </div>

            {missingAvatars > 0 && (
              <div className="mb-3 flex shrink-0 flex-wrap items-center gap-2 rounded-xl border border-orange-200 bg-orange-50 p-3"
                data-testid="tenants-backfill-banner">
                <UserCircle className="h-5 w-5 shrink-0 text-[#FF5C00]" />
                <p className="min-w-0 flex-1 text-xs text-slate-700">{missingAvatars} huurder(s) missen een pasfoto.</p>
                <button type="button" onClick={() => runBackfill(false)} disabled={backfilling}
                  data-testid="tenants-backfill-btn"
                  className="rounded-lg bg-[#FF5C00] px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50">
                  {backfilling ? 'Bezig…' : 'Genereer'}
                </button>
              </div>
            )}

            <div className="min-h-0 flex-1 overflow-y-auto space-y-1.5 pb-14 pr-1 sm:space-y-2 md:pb-0">
              {filter === 'archived' ? (
                <ArchivedTenants onChanged={load} />
              ) : !loaded ? (
                <ListSkeleton rows={5} testid="tenants-skeleton" />
              ) : filtered.length === 0 ? (
                <div className="py-10 text-center" data-testid="tenants-empty">
                  <Users className="mx-auto mb-2 h-10 w-10 text-slate-300" />
                  <p className="text-sm font-semibold text-slate-500">Geen huurders gevonden.</p>
                </div>
              ) : (
                <>
                  {filtered.map((tenant) => (
                    <TenantRow key={tenant.id} t={tenant}
                      showIdPhotoFallback
                      onOpen={() => setDetailId(tenant.id)}
                      onPin={() => setPinFor(tenant)}
                      onDelete={() => del(tenant.id)} />
                  ))}
                  <LoadMoreSentinel active={paged.hasMore || paged.loadingMore}
                    onVisible={paged.loadMore} testid="tenants-load-more" />
                </>
              )}
            </div>
          </section>

          <aside className="kiosk-admin-summary order-1 flex shrink-0 flex-col rounded-2xl bg-white p-2.5 sm:p-6 md:order-2 md:flex-[2] md:overflow-y-auto"
            data-testid="kiosk-tenants-summary">
            <div className="kiosk-admin-summary-heading mb-2 flex items-center justify-between gap-3 sm:mb-4">
              <h2 className="text-base font-black tracking-tight text-slate-900 sm:text-2xl">Huurders</h2>
              <Users className="h-4 w-4 text-[#FF5C00] sm:h-5 sm:w-5" />
            </div>
            <div className="kiosk-admin-summary-stats mb-2 grid grid-cols-2 gap-1.5 sm:mb-3 sm:gap-2">
              <div className="rounded-2xl bg-orange-50 p-2 sm:p-3">
                <p className="text-[10px] font-bold text-slate-500 sm:text-xs">Totaal</p>
                <p className="mt-0.5 text-lg font-black text-slate-900 sm:mt-1 sm:text-2xl">{summary.totalCount || 0}</p>
              </div>
              <div className="rounded-2xl bg-emerald-50 p-2 sm:p-3">
                <p className="text-[10px] font-bold text-slate-500 sm:text-xs">Met appartement</p>
                <p className="mt-0.5 text-lg font-black text-emerald-800 sm:mt-1 sm:text-2xl">{summary.counts?.with_apt || 0}</p>
              </div>
              <div className="rounded-2xl bg-slate-50 p-2 sm:p-3">
                <p className="text-[10px] font-bold text-slate-500 sm:text-xs">Zonder appartement</p>
                <p className="mt-0.5 text-base font-black text-slate-900 sm:mt-1 sm:text-xl">{summary.counts?.without_apt || 0}</p>
              </div>
            </div>
            <button type="button" onClick={() => setCreating(true)} data-testid="tenant-new-btn"
              className="kiosk-admin-summary-action mb-2 inline-flex h-10 w-full items-center justify-center gap-1.5 rounded-xl bg-[#FF5C00] text-xs font-black text-white shadow-[0_10px_25px_-5px_rgba(255,92,0,0.5)] hover:bg-[#E05200] sm:mb-3 sm:h-12 sm:gap-2 sm:rounded-2xl sm:text-sm">
              <Plus className="h-4 w-4 sm:h-5 sm:w-5" /> Nieuwe huurder
            </button>
            <button type="button" onClick={onBack} data-testid="tenants-exit"
              className="mt-auto hidden h-11 w-full items-center justify-center gap-2 rounded-xl bg-slate-100 text-sm font-bold text-slate-700 hover:bg-slate-200 md:inline-flex">
              <ArrowLeft className="h-4 w-4" /> Terug naar kiosk
            </button>
          </aside>
        </div>
        {sharedModals}
      </div>
    );
  }

  // Detail-view — dezelfde patroon als Appartementen/PlanDetail.
  if (detailId) {
    const t = items.find((x) => x.id === detailId) || (detailTenant?.id === detailId ? detailTenant : null);
    if (!t) return <ListSkeleton rows={3} testid="tenant-detail-loading" />;
    return (
      <>
        <TenantDetail tenant={t}
          onBack={() => setDetailId(null)}
          onEdit={() => setEditing(t)}
          onPin={() => setPinFor(t)}
          onDelete={() => del(t.id)}
          onReload={load}
          onOpenFinance={onOpenFinance ? () => onOpenFinance(t.id) : undefined} />
        {sharedModals}
      </>
    );
  }

  if (desktopKiosk) {
    return (
      <section className="space-y-4" data-testid="tenants-page">
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex min-h-14 min-w-0 basis-full flex-1 items-center rounded-xl border border-slate-200 bg-slate-50 px-3 focus-within:border-[#FF5C00] md:min-w-[220px] md:basis-auto">
            <Search className="h-5 w-5 shrink-0 text-slate-400" aria-hidden="true" />
            <input value={q} onChange={(event) => { setQ(event.target.value); setTablePage(1); }}
              aria-label="Zoek huurder" placeholder="Zoek huurder…" data-testid="tenant-search"
              className="min-w-0 flex-1 !border-0 !bg-transparent !px-3 text-sm outline-none !shadow-none" />
            {q && <button type="button" onClick={() => { setQ(''); setTablePage(1); }} aria-label="Zoekopdracht wissen"
              className="flex h-11 w-11 shrink-0 items-center justify-center"><X className="h-4 w-4 text-slate-400" /></button>}
          </label>
          <button type="button" onClick={() => setCreating(true)} data-testid="tenant-new-btn"
            className="inline-flex min-h-12 items-center justify-center gap-2 rounded-2xl bg-[#FF5C00] px-4 text-sm font-black text-white hover:bg-[#E05200]">
            <Plus className="h-4 w-4" /> Nieuwe huurder
          </button>
        </div>
        <div className="flex flex-wrap gap-2" role="tablist" aria-label="Huurdersfilter" data-testid="tenant-desktop-filters">
          {[['all', 'Alle', counts.all], ['with_apt', 'Met appartement', counts.with_apt], ['without_apt', 'Zonder appartement', counts.without_apt], ['archived', 'Archief', counts.archived ?? 0]].map(([value, label, count]) => (
            <button key={value} type="button" role="tab" aria-selected={filter === value} data-testid={`tenant-filter-${value}`}
              onClick={() => { setFilter(value); setTablePage(1); }}
              className={`min-h-12 rounded-xl px-4 text-sm font-bold transition ${filter === value ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>
              {label} ({count})
            </button>
          ))}
        </div>
        {backfillBanner}
        {filter === 'archived' ? <ArchivedTenants onChanged={load} /> : desktopError ? (
          <div role="alert" className="rounded-xl bg-red-50 p-4 text-red-700">
            <p className="font-semibold">{formatError(desktopError, 'Huurders laden mislukt.')}</p>
            <button type="button" onClick={() => refetchDesktop()} className="mt-3 min-h-11 rounded-xl bg-white px-4 font-bold text-red-700">
              Huurders opnieuw ophalen
            </button>
          </div>
        ) : !loaded || !desktopData ? (
          <ListSkeleton rows={5} testid="tenants-skeleton" />
        ) : (
          <>
            <div className="space-y-2" data-testid="kiosk-tenants-table">
              {items.map((tenant) => <TenantRow key={tenant.id} t={tenant} forceFx
                onOpen={() => setDetailId(tenant.id)} onPin={() => setPinFor(tenant)} onDelete={() => del(tenant.id)} />)}
            </div>
            {!items.length && <p className="rounded-2xl bg-slate-50 py-12 text-center text-sm font-semibold text-slate-500" data-testid="tenants-empty">Geen huurders gevonden.</p>}
            <KioskTablePagination count={desktopData.total} page={tablePage} setPage={setTablePage} unit="huurders" label="Pagina's huurders" />
          </>
        )}
        {sharedModals}
      </section>
    );
  }

  return (
    <div className={`space-y-4 ${embedded ? '' : 'pb-24 sm:pb-6'}`} data-testid="tenants-page">
      {/* Header — inline titel + subtitel + oranje "Nieuwe huurder" knop.
          Zelfde patroon als Betalingsregelingen zodat de app consistent voelt.
          Op verzoek gebruiker (2026-02): flex-nowrap zodat knop óók op mobiel
          naast de titel blijft; korte label op smal scherm. */}
      <div className={`${embedded ? 'hidden' : 'flex'} items-center justify-between gap-3 flex-nowrap`}>
        <div className="min-w-0 flex-1">
          <h1 className="text-2xl sm:text-3xl font-black text-slate-900 truncate">Huurders</h1>
          <p className="text-sm text-slate-500 mt-0.5 truncate">{summary.totalCount || 0} huurders geregistreerd.</p>
        </div>
        <button onClick={() => setCreating(true)} data-testid="tenant-new-btn"
          className="shrink-0 inline-flex items-center justify-center gap-2 px-3 sm:px-5 py-2.5 sm:py-3 bg-[#FF5C00] hover:bg-[#E05200] text-white font-bold rounded-2xl text-sm shadow-[0_10px_25px_-5px_rgba(255,92,0,0.5)]">
          <Plus className="w-4 h-4" />
          <span className="hidden sm:inline">Nieuwe huurder</span>
          <span className="sm:hidden">Nieuw</span>
        </button>
      </div>

      {!embedded && backfillBanner}
      {!embedded && <>
      {/* Zoek + bron-filter pillen */}
      <div className="relative max-w-md">
        <Search className="w-4 h-4 text-slate-400 absolute left-4 top-1/2 -translate-y-1/2" />
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Zoek op naam" data-testid="tenant-search"
          className="w-full h-11 pl-11 pr-4 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none bg-white text-sm" />
      </div>
      <div className="flex items-center gap-2 flex-wrap" data-testid="tenant-filter-bar">
        {[
          { v: 'all', l: 'Alles', c: counts.all },
          { v: 'with_apt', l: 'Met appartement', c: counts.with_apt },
          { v: 'without_apt', l: 'Zonder appartement', c: counts.without_apt },
          { v: 'archived', l: 'Archief', c: counts.archived ?? 0 },
        ].map((f) => (
          <button key={f.v} onClick={() => setFilter(f.v)}
            data-testid={`tenant-filter-${f.v}`}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition ${
              filter === f.v
                ? 'bg-[#FF5C00] text-white'
                : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
            }`}>
            {f.l}
            <span className={`text-[10px] font-black px-1.5 py-0.5 rounded-full ${
              filter === f.v ? 'bg-white/20 text-white' : 'bg-white text-slate-500'
            }`}>{f.c}</span>
          </button>
        ))}
      </div>
      </>}

      {embedded ? (
        <>
          <section className="space-y-3 rounded-3xl border border-slate-100 bg-white p-3 shadow-[0_8px_22px_-14px_rgba(15,23,42,0.28)]"
            data-testid="tenant-list-panel">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h2 className="font-black tracking-tight text-slate-900">Huurders</h2>
                <p className="text-sm text-slate-500">Zoek en filter huurders</p>
              </div>
              <span className="shrink-0 rounded-full bg-orange-50 px-3 py-1.5 text-xs font-bold text-[#FF5C00]"
                data-testid="tenant-list-count">{tenantFilterCount} {tenantFilterCount === 1 ? 'huurder' : 'huurders'}</span>
            </div>
            <div className="apt-search-field flex h-12 min-w-0 items-center rounded-2xl border bg-slate-50 px-3 transition focus-within:border-orange-300 focus-within:bg-white focus-within:ring-2 focus-within:ring-orange-100">
              <Search aria-hidden="true" className="h-5 w-5 shrink-0 text-slate-400" />
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Zoek huurder of appartement…"
                data-testid="tenant-search"
                aria-label="Zoek huurder of appartement"
                className="apt-search-input h-full min-w-0 flex-1 px-3 text-sm text-slate-800 outline-none placeholder:text-slate-400" />
              {q && <button type="button" onClick={() => setQ('')} aria-label="Zoekopdracht wissen"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-400 hover:bg-slate-100 hover:text-slate-700">
                <X className="h-4 w-4" />
              </button>}
            </div>
            <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-0.5" role="group" aria-label="Filter huurders"
              data-testid="tenant-filter-bar">
              {[
                ['all', 'Alles', counts.all],
                ['with_apt', 'Met appartement', counts.with_apt],
                ['without_apt', 'Zonder appartement', counts.without_apt],
                ['archived', 'Archief', counts.archived ?? 0],
              ].map(([value, label, count]) => (
                <button key={value} type="button" onClick={() => setFilter(value)}
                  data-testid={`tenant-filter-${value}`} aria-pressed={filter === value}
                  className={`inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-xs font-bold transition active:scale-[0.98] ${
                    filter === value
                      ? 'bg-gradient-to-r from-[#FF8A2B] to-[#FF5C00] text-white shadow-[0_6px_14px_-8px_rgba(255,92,0,0.8)]'
                      : 'border border-slate-100 bg-white text-slate-600 shadow-[0_4px_12px_-9px_rgba(15,23,42,0.35)] hover:bg-slate-50'
                  }`}>
                  {label}
                  <span className={`rounded-full px-1.5 py-0.5 text-[10px] leading-none ${filter === value ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-500'}`}>
                    {count}
                  </span>
                </button>
              ))}
            </div>
            {backfillBanner}
            {tenantResults}
          </section>
        </>
      ) : tenantResults}

      {sharedModals}
    </div>
  );
}

// =====================================================================
// TenantRow — klikbare card in de stijl van PlanRow (Betalingsregelingen).
// Klik op de kaart opent de detail-pagina; klikken op een actie-icoon
// roept de bijbehorende handler aan zonder detail te openen.
// =====================================================================
function TenantRow({ t, onOpen, onPin, onDelete, showIdPhotoFallback = false, forceFx = false }) {
  const fx = useContext(KioskFxCtx);
  const tenantPhotoUrl = t.avatar_url || (showIdPhotoFallback ? t.id_photo_url : '');
  if (fx || forceFx) {
    return (
      <FxRow testId={`tenant-row-${t.id}`} onClick={onOpen} tenantId={t.id} tenantName={t.name} tenantPhotoUrl={tenantPhotoUrl}
        title={t.apartment_number || 'Geen appartement'}
        sub={`${t.name || 'Onbekende huurder'}${t.phone ? ` · ${t.phone}` : ''}`} meta={t.email || undefined}
        amount={t.rent_amount ? fmtMoney(t.rent_amount, t.currency) : '—'}
        status={t.apartment_number ? 'Huurt' : 'Geen appt.'} tone={t.apartment_number ? 'green' : 'amber'}
        actions={<>
          <FxIconBtn onClick={onPin} title="Portal PIN instellen" testId={`tenant-pin-${t.id}`}><KeySquare className="w-4 h-4" /></FxIconBtn>
          <FxIconBtn onClick={onDelete} danger title="Verwijderen" testId={`tenant-delete-${t.id}`}><Trash2 className="w-4 h-4" /></FxIconBtn>
        </>} />
    );
  }
  const initials = (t.apartment_number || t.name || '?').split(' ').map((s) => s[0]).slice(0, 2).join('').toUpperCase();
  const stop = (fn) => (e) => { e.stopPropagation(); fn(); };
  return (
    <div onClick={onOpen} data-testid={`tenant-row-${t.id}`}
      role="button" tabIndex={0}
      onKeyDown={(e) => { if (e.key === 'Enter') onOpen(); }}
      className="w-full text-left bg-white hover:bg-slate-50 active:bg-slate-100 rounded-2xl shadow-sm p-2.5 sm:p-4 flex items-center gap-2 sm:gap-3 border border-slate-100 cursor-pointer transition">
      {tenantPhotoUrl ? (
        <img src={tenantPhotoUrl} alt={t.name || 'huurder'} loading="lazy"
          data-testid={`tenant-avatar-${t.id}`}
          className="w-9 h-9 sm:w-11 sm:h-11 rounded-xl object-cover shrink-0 border border-slate-100 bg-slate-50" />
      ) : (
        <div className="w-9 h-9 sm:w-11 sm:h-11 rounded-xl bg-orange-50 text-[#FF5C00] flex items-center justify-center shrink-0 font-black text-xs sm:text-sm">
          {initials}
        </div>
      )}
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 flex-wrap">
          {/* Op verzoek gebruiker (2026-02-28): appartement-nummer als
              hoofd-titel (huurders zijn makkelijker te matchen aan hun
              woning dan hun naam), en de huurdersnaam wordt de secundaire
              badge in groen. */}
          <p className="font-black text-slate-900 truncate">
            {t.apartment_number || <span className="text-slate-400 italic">Geen appartement</span>}
          </p>
          {t.name && (
            <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded bg-emerald-100 text-emerald-700 truncate max-w-[220px]">
              {t.name}
            </span>
          )}
        </div>
        <p className="text-xs text-slate-500 mt-0.5 truncate">
          {t.phone || '—'}{t.email ? ` · ${t.email}` : ''}
        </p>
      </div>
      <div className="text-right shrink-0 flex flex-col items-end gap-1 sm:gap-1.5">
        <p className="text-sm sm:text-base font-black text-slate-900 whitespace-nowrap">
          {t.rent_amount ? fmtMoney(t.rent_amount, t.currency) : '—'}
        </p>
        <div className="flex items-center gap-1">
          <button onClick={stop(onPin)} data-testid={`tenant-pin-${t.id}`}
            className="inline-flex items-center justify-center w-7 h-7 sm:w-8 sm:h-8 rounded-lg bg-orange-50 hover:bg-orange-100 text-[#FF5C00]" title="Portal PIN instellen">
            <KeySquare className="w-3 h-3 sm:w-3.5 sm:h-3.5" />
          </button>
          <button onClick={stop(onDelete)} data-testid={`tenant-delete-${t.id}`}
            className="inline-flex items-center justify-center w-7 h-7 sm:w-8 sm:h-8 rounded-lg bg-red-50 hover:bg-red-100 text-red-500" title="Verwijderen">
            <Trash2 className="w-3 h-3 sm:w-3.5 sm:h-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
}

// =====================================================================
// AvatarCropModal — manuele crop van de ID-kaart naar een pasfoto.
// Beheerder sleept en zoomt een 1:1 crop over de ID-kaart, tapt Opslaan
// en de bijgesneden bytes worden naar `/api/tenants/{id}/avatar-upload`
// gestuurd om als tenant.avatar_url te fungeren.
// =====================================================================
function AvatarCropModal({ src, tenantId, onClose, onSaved }) {
  const [crop, setCrop] = useState({ x: 0, y: 0 });
  const [zoom, setZoom] = useState(1);
  const [croppedAreaPixels, setCroppedAreaPixels] = useState(null);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  // Body scroll lock zoals bij de Kiosk modals
  useEffect(() => {
    const y = window.scrollY || 0;
    const b = document.body;
    const s = { pos: b.style.position, top: b.style.top, w: b.style.width, ov: b.style.overflow };
    b.style.position = 'fixed'; b.style.top = `-${y}px`; b.style.width = '100%'; b.style.overflow = 'hidden';
    return () => {
      b.style.position = s.pos; b.style.top = s.top; b.style.width = s.w; b.style.overflow = s.ov;
      window.scrollTo(0, y);
    };
  }, []);
  const onCropComplete = useCallback((_area, pixels) => setCroppedAreaPixels(pixels), []);

  // Canvas-crop op basis van react-easy-crop pixel-bounds, upload naar backend.
  const save = async () => {
    if (!croppedAreaPixels) { setErr('Selecteer eerst een gebied'); return; }
    setSaving(true); setErr('');
    try {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      await new Promise((res, rej) => {
        img.onload = res; img.onerror = () => rej(new Error('Kan foto niet laden'));
        img.src = src;
      });
      const canvas = document.createElement('canvas');
      canvas.width = croppedAreaPixels.width;
      canvas.height = croppedAreaPixels.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(
        img,
        croppedAreaPixels.x, croppedAreaPixels.y,
        croppedAreaPixels.width, croppedAreaPixels.height,
        0, 0, croppedAreaPixels.width, croppedAreaPixels.height,
      );
      const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.9));
      if (!blob) throw new Error('Crop mislukt');
      const fd = new FormData();
      fd.append('file', new File([blob], 'avatar.jpg', { type: 'image/jpeg' }));
      await api.post(`/tenants/${tenantId}/avatar-upload`, fd, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      onSaved && await onSaved();
    } catch (e) { setErr(formatError(e)); }
    finally { setSaving(false); }
  };

  return (
    <div className="fixed inset-0 z-[110] bg-black flex flex-col" data-testid="avatar-crop-overlay">
      <div className="flex-none flex items-center justify-between px-4 py-3 text-white"
        style={{ paddingTop: 'max(env(safe-area-inset-top, 0px), 12px)' }}>
        <div className="flex items-center gap-2">
          <Scissors className="w-5 h-5" />
          <h3 className="text-lg font-black">Kies pasfoto</h3>
        </div>
        <button onClick={onClose} data-testid="avatar-crop-close"
          className="w-11 h-11 rounded-xl bg-white/20 flex items-center justify-center active:bg-white/30">
          <X className="w-6 h-6" strokeWidth={2.5} />
        </button>
      </div>
      <div className="flex-1 relative bg-slate-900">
        <Cropper
          image={src}
          crop={crop}
          zoom={zoom}
          aspect={1}
          cropShape="rect"
          showGrid={true}
          onCropChange={setCrop}
          onZoomChange={setZoom}
          onCropComplete={onCropComplete}
        />
      </div>
      <div className="flex-none px-4 py-3 bg-black space-y-3"
        style={{ paddingBottom: 'max(env(safe-area-inset-bottom, 0px), 12px)' }}>
        <div className="flex items-center gap-3">
          <span className="text-xs font-bold text-white/70 uppercase tracking-wide w-10">Zoom</span>
          <input type="range" min="1" max="4" step="0.05" value={zoom}
            onChange={(e) => setZoom(Number(e.target.value))}
            data-testid="avatar-crop-zoom"
            className="flex-1 accent-orange-500" />
        </div>
        {err && (
          <div className="rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs font-semibold px-4 py-2 text-center">{err}</div>
        )}
        <button onClick={save} disabled={saving || !croppedAreaPixels}
          data-testid="avatar-crop-save"
          className="w-full h-12 rounded-xl bg-orange-500 hover:bg-orange-600 text-white font-black text-sm inline-flex items-center justify-center gap-2 disabled:opacity-50">
          {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
          {saving ? 'Opslaan…' : 'Pasfoto opslaan'}
        </button>
      </div>
    </div>
  );
}


// =====================================================================
// TenantDetail — Full detail page voor een huurder.
// - Terug-knop bovenaan zoals PlanDetail
// - Hero card met naam + contact + huur + appartement
// - ID-kaart upload/preview/verwijder sectie
// - Persoonsgegevens (geboortedatum, ID-nummer) inzichtelijk
// - Actie-grid: Bewerk / Portal PIN / Verwijder
// =====================================================================
function TenantFinanceOverview({ tenant }) {
  const [records, setRecords] = useState({ invoices: [], payments: [], plans: [], deposits: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [form, setForm] = useState('');
  const [attempt, setAttempt] = useState(0);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [invoiceResult, paymentResult, planResult, depositResult] = await Promise.all([
        api.get('/invoices/grouped', { params: { tenant_id: tenant.id, tab: 'all', limit: 1 } }),
        api.get('/payments', { params: { tenant_id: tenant.id, status: 'all', limit: 100 } }),
        api.get('/payment-plans', { params: { tenant_id: tenant.id, status: 'all' } }),
        api.get('/deposits', { params: { tenant_id: tenant.id } }),
      ]);
      const invoices = invoiceResult.data?.invoices;
      if (!Array.isArray(invoices) || !Array.isArray(paymentResult.data)
        || !Array.isArray(planResult.data) || !Array.isArray(depositResult.data)) {
        throw new Error('Ongeldig antwoord van de server.');
      }
      setRecords({
        invoices: invoices.filter((item) => item.tenant_id === tenant.id),
        payments: paymentResult.data.filter((item) => item.tenant_id === tenant.id),
        plans: planResult.data.filter((item) => item.tenant_id === tenant.id),
        deposits: depositResult.data.filter((item) => item.tenant_id === tenant.id),
      });
    } catch (loadError) {
      setRecords({ invoices: [], payments: [], plans: [], deposits: [] });
      setError(formatError(loadError, 'Financiële gegevens laden mislukt.'));
    } finally {
      setLoading(false);
    }
  }, [tenant.id]);

  useEffect(() => { load(); }, [load, attempt]);

  const outstandingByCurrency = records.invoices.reduce((totals, item) => {
    const currency = item.currency || tenant.currency || 'SRD';
    const amount = Number(item.remaining_amount ?? Math.max(0, Number(item.amount || 0) - Number(item.paid_amount || 0)));
    totals[currency] = (totals[currency] || 0) + amount;
    return totals;
  }, {});
  const outstanding = Object.entries(outstandingByCurrency)
    .map(([currency, amount]) => fmtMoney(amount, currency)).join(' · ') || fmtMoney(0, tenant.currency || 'SRD');
  const saveAndClose = () => { setForm(''); setAttempt((value) => value + 1); };
  const statusLabels = {
    open: 'Openstaand', overdue: 'Achterstallig', paid: 'Betaald', partial: 'Gedeeltelijk',
    pending_approval: 'Wacht op goedkeuring', approved: 'Goedgekeurd',
    active: 'Actief', completed: 'Voltooid', cancelled: 'Geannuleerd',
    held: 'Ontvangen', refunded: 'Terugbetaald',
  };
  const sections = [
    { id: 'invoices', title: 'Facturen', items: records.invoices, amount: (item) => item.remaining_amount ?? item.amount,
      label: (item) => item.invoice_number || item.description || 'Factuur' },
    { id: 'payments', title: 'Betalingen', items: records.payments, amount: (item) => item.amount,
      label: (item) => `${item.category || 'Betaling'}${item.paid_at ? ` · ${item.paid_at.slice(0, 10)}` : ''}` },
    { id: 'plans', title: 'Betalingsregelingen', items: records.plans, amount: (item) => item.remaining_amount,
      label: (item) => `${item.installments?.length || 0} termijnen${item.next_due_date ? ` · volgende ${item.next_due_date}` : ''}` },
    { id: 'deposits', title: 'Borg', items: records.deposits, amount: (item) => item.amount,
      label: (item) => item.receipt_no ? `Ontvangst ${item.receipt_no}` : 'Borg' },
  ];

  return (
    <div className="space-y-4" data-testid="tenant-financial-overview">
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={() => setForm('invoice')} data-testid="tenant-finance-new-invoice"
          className="min-h-11 rounded-xl bg-[#FF5C00] px-4 text-sm font-bold text-white">Factuur maken</button>
        <button type="button" onClick={() => setForm('payment')} data-testid="tenant-finance-new-payment"
          className="min-h-11 rounded-xl bg-emerald-600 px-4 text-sm font-bold text-white">Betaling registreren</button>
        {(tenant.apartment_id || tenant.apartment_number) && <button type="button" onClick={() => setForm('plan')} data-testid="tenant-finance-new-plan"
          className="min-h-11 rounded-xl bg-orange-50 px-4 text-sm font-bold text-[#FF5C00]">Regeling maken</button>}
        <button type="button" onClick={() => setForm('deposit')} data-testid="tenant-finance-new-deposit"
          className="min-h-11 rounded-xl bg-slate-100 px-4 text-sm font-bold text-slate-700">Borg registreren</button>
      </div>
      <div className="grid gap-2 sm:grid-cols-4">
        <div className="rounded-xl bg-orange-50 p-3">
          <p className="text-xs font-bold text-slate-500">Openstaand</p>
          <p className="mt-1 font-black text-slate-900">{outstanding}</p>
        </div>
        {sections.slice(0, 3).map((section) => (
          <div key={section.id} className="rounded-xl bg-slate-50 p-3">
            <p className="text-xs font-bold text-slate-500">{section.title}</p>
            <p className="mt-1 font-black text-slate-900">{section.items.length} records</p>
          </div>
        ))}
      </div>
      {error && <div role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">
        <p>{error}</p>
        <button type="button" onClick={() => setAttempt((value) => value + 1)} className="mt-2 min-h-11 font-bold">Opnieuw proberen</button>
      </div>}
      {loading ? <p role="status" className="py-6 text-center text-sm text-slate-500">Financiële gegevens laden…</p> : (
        <div className="grid gap-3 xl:grid-cols-2">
          {sections.map((section) => (
            <section key={section.id} className="rounded-xl border border-slate-200 bg-white p-3" data-testid={`tenant-finance-${section.id}`}>
              <div className="mb-2 flex items-center justify-between gap-2">
                <h3 className="font-black text-slate-900">{section.title}</h3>
                <span className="text-xs font-bold text-slate-500">{section.items.length}</span>
              </div>
              {section.items.length === 0 ? <p className="py-3 text-sm text-slate-500">Geen gegevens gevonden.</p> : (
                <div className="divide-y divide-slate-100">
                  {section.items.slice(0, 8).map((item) => (
                    <div key={item.id} className="flex items-start justify-between gap-3 py-2">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-bold text-slate-800">{section.label(item)}</p>
                        <p className="text-xs text-slate-500">{statusLabels[item.status] || item.status || 'Status onbekend'}</p>
                      </div>
                      <span className="shrink-0 text-sm font-black text-slate-900">
                        {fmtMoney(section.amount(item), item.currency || tenant.currency || 'SRD')}
                      </span>
                    </div>
                  ))}
                </div>
              )}
              {section.items.length > 8 && <p className="pt-2 text-xs text-slate-500">Toont 8 van {section.items.length} records.</p>}
            </section>
          ))}
        </div>
      )}
      {form === 'invoice' && <TenantInvoiceForm tenants={[tenant]} initialTenantId={tenant.id} portalToBody
        onCancel={() => setForm('')} onSaved={saveAndClose} />}
      {form === 'payment' && <TenantPaymentForm tenants={[tenant]} initialTenantId={tenant.id} popup
        onCancel={() => setForm('')} onSaved={saveAndClose} />}
      {form === 'plan' && <TenantPaymentPlanForm initialTenantId={tenant.id} popup
        onClose={() => setForm('')} onCreated={saveAndClose} />}
      {form === 'deposit' && <TenantDepositForm tenants={[tenant]} initialTenantId={tenant.id} portalToBody
        onCancel={() => setForm('')} onSaved={saveAndClose} />}
    </div>
  );
}

function TenantDetail({
  tenant: t, onBack, onEdit, onPin, onDelete, onReload, kioskMode = false,
  onOpenFinance,
}) {
  const [uploading, setUploading] = useState(false);
  const [avatarGenerating, setAvatarGenerating] = useState(false);
  const [avatarError, setAvatarError] = useState('');
  const [financeOpen, setFinanceOpen] = useState(false);
  const [preview, setPreview] = useState(false);   // full-screen preview van ID-kaart
  const [sigOpen, setSigOpen] = useState(false);   // Digitale handtekening modal
  const [cropOpen, setCropOpen] = useState(false); // Manuele crop-tool voor pasfoto
  const [detailTab, setDetailTab] = useState('overzicht');
  // Scroll altijd naar boven bij openen — anders kan een verborgen file-
  // input (met autofocus/keyboard trigger) de pagina naar beneden scrollen
  // waardoor de gebruiker de naam niet direct ziet.
  useEffect(() => {
    try { window.scrollTo({ top: 0, behavior: 'auto' }); } catch { /* noop */ }
  }, [t?.id]);
  const initials = (t.name || '?').split(' ').map((s) => s[0]).slice(0, 2).join('').toUpperCase();
  const base = process.env.REACT_APP_BACKEND_URL;
  const idPhotoSrc = t.id_photo_url
    ? (t.id_photo_url.startsWith('http') ? t.id_photo_url : `${base}${t.id_photo_url}`)
    : '';
  const detailTabs = [
    { id: 'overzicht', label: 'Overzicht' },
    { id: 'documenten', label: 'Documenten & foto' },
    { id: 'toegang', label: 'Borg & toegang' },
  ];

  const upload = async (file) => {
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      window.alert('Alleen afbeeldingen (JPG/PNG) zijn toegestaan.');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      window.alert('Bestand groter dan 5 MB. Verklein de foto eerst.');
      return;
    }
    setUploading(true);
    setAvatarError('');
    try {
      const fd = new FormData();
      fd.append('file', file);
      const { data } = await api.post(`/tenants/${t.id}/id-photo`, fd, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      if (!data?.avatar_url) {
        setAvatarError('ID-kaart is opgeslagen, maar de pasfoto kon niet automatisch worden gevonden. Probeer Pasfoto automatisch of Handmatig.');
      }
      if (onReload) await onReload();
    } catch (e) {
      window.alert('Upload mislukt: ' + (e?.response?.data?.detail || e.message));
    } finally {
      setUploading(false);
    }
  };

  const generateAvatar = async () => {
    setAvatarGenerating(true);
    setAvatarError('');
    try {
      await api.post(`/tenants/${t.id}/generate-avatar`);
      if (onReload) await onReload();
    } catch (e) {
      setAvatarError(e?.response?.data?.detail || 'Pasfoto kon niet automatisch worden gevonden. Probeer het handmatig bijsnijden.');
    } finally {
      setAvatarGenerating(false);
    }
  };

  const removePhoto = async () => {
    if (!(await hostConfirm('ID-kaart foto verwijderen?'))) return;
    try {
      await api.delete(`/tenants/${t.id}/id-photo`);
      if (onReload) await onReload();
    } catch (e) {
      window.alert('Verwijderen mislukt: ' + (e?.response?.data?.detail || e.message));
    }
  };

  if (kioskMode) {
    return (
      <div className="flex min-h-full flex-col gap-3 pb-3" data-testid="tenant-detail-page">
        <section className="flex flex-col gap-3 rounded-2xl border border-slate-100 bg-white p-3 shadow-sm lg:flex-row lg:items-center lg:p-4">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {t.avatar_url ? (
              <img src={t.avatar_url} alt={t.name || 'huurder'}
                data-testid="tenant-detail-avatar"
                className="h-14 w-14 shrink-0 rounded-2xl border border-slate-200 bg-slate-50 object-cover" />
            ) : (
              <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-orange-50 text-lg font-black text-[#FF5C00]">
                {initials}
              </div>
            )}
            <div className="min-w-0 flex-1">
              <p className="text-xs font-black uppercase tracking-widest text-[#FF5C00]">
                {t.apartment_number ? 'Appartement' : 'Huurder'}
              </p>
              <h1 className="mt-0.5 truncate text-xl font-black tracking-tight text-slate-900 sm:text-2xl">
                {t.name || 'Onbekende huurder'}
              </h1>
              <p className="truncate text-sm font-semibold text-slate-500">
                {t.apartment_number || 'Geen appartement'}
                {t.rent_amount ? ` · ${fmtMoney(t.rent_amount, t.currency)} / maand` : ''}
              </p>
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <button onClick={onBack} data-testid="tenant-detail-back"
              className="inline-flex h-11 items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 text-sm font-bold text-slate-700 hover:bg-slate-50">
              <ArrowLeft className="h-4 w-4" /> Terug
            </button>
            <button onClick={onEdit} data-testid="tenant-detail-edit"
              className="inline-flex h-11 items-center justify-center gap-1.5 rounded-xl bg-slate-100 px-3 text-sm font-bold text-slate-700 hover:bg-slate-200">
              <Pencil className="h-4 w-4" /> Bewerk
            </button>
            <button type="button" onClick={() => onOpenFinance ? onOpenFinance() : setFinanceOpen(true)} data-testid="tenant-detail-finances"
              className="inline-flex h-11 items-center justify-center gap-1.5 rounded-xl bg-orange-50 px-3 text-sm font-bold text-[#FF5C00] hover:bg-orange-100">
              <Receipt className="h-4 w-4" /> Financiën
            </button>
            <button onClick={onPin} data-testid="tenant-detail-pin"
              className="inline-flex h-11 items-center justify-center gap-1.5 rounded-xl bg-orange-50 px-3 text-sm font-bold text-[#FF5C00] hover:bg-orange-100">
              <KeySquare className="h-4 w-4" /> Portal PIN
            </button>
            <button onClick={() => setSigOpen(true)} data-testid="tenant-detail-signature"
              className="inline-flex h-11 items-center justify-center gap-1.5 rounded-xl bg-emerald-50 px-3 text-sm font-bold text-emerald-700 hover:bg-emerald-100">
              <PenTool className="h-4 w-4" /> Handtekening
            </button>
            <button onClick={onDelete} data-testid="tenant-detail-delete"
              className="inline-flex h-11 items-center justify-center gap-1.5 rounded-xl bg-red-50 px-3 text-sm font-bold text-red-600 hover:bg-red-100">
              <Trash2 className="h-4 w-4" /> Verwijder
            </button>
          </div>
        </section>

        <div className="flex shrink-0 gap-2 overflow-x-auto rounded-2xl border border-slate-100 bg-white p-2 shadow-sm"
          role="tablist" aria-label="Huurderdetails">
          {detailTabs.map((tab) => (
            <button key={tab.id} type="button" role="tab" aria-selected={detailTab === tab.id}
              onClick={() => setDetailTab(tab.id)} data-testid={`tenant-detail-tab-${tab.id}`}
              className={`min-h-11 shrink-0 rounded-xl px-4 text-sm font-bold transition ${
                detailTab === tab.id ? 'bg-[#FF5C00] text-white shadow-sm' : 'text-slate-600 hover:bg-slate-100'
              }`}>
              {tab.label}
            </button>
          ))}
        </div>

        {detailTab === 'overzicht' && (
          <div className="grid min-w-0 gap-3 xl:grid-cols-[1.4fr_1fr]">
            <section className="rounded-2xl border border-slate-100 bg-white p-4 shadow-sm" data-testid="tenant-detail-overview">
              <div className="mb-3 flex items-center justify-between">
                <h2 className="text-base font-black text-slate-900">Persoonsgegevens</h2>
                <UserCircle className="h-5 w-5 text-[#FF5C00]" />
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <InfoRow label="Telefoon" value={t.phone || '—'} />
                <InfoRow label="E-mail" value={t.email || '—'} />
                <InfoRow label="Geboortedatum" value={t.birth_date || '—'} />
                <InfoRow label="ID-nummer" value={t.id_number || '—'} mono />
                <InfoRow label="Portal PIN" value={t.pin ? '••••' : 'Niet ingesteld'} />
                <InfoRow label="Huur per maand" value={t.rent_amount ? fmtMoney(t.rent_amount, t.currency) : '—'} />
              </div>
            </section>
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-1">
              <TenantDepositCard tenant={t} />
              <TenantNfcCard tenant={t} onReload={onReload} />
            </div>
          </div>
        )}

        {detailTab === 'documenten' && (
          <section className="rounded-2xl border border-slate-100 bg-white p-4 shadow-sm" data-testid="tenant-detail-documents">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-black text-slate-900">Identiteitsbewijs</h2>
                <p className="text-sm text-slate-500">Paspoort of identiteitskaart · maximaal 5 MB</p>
              </div>
              {idPhotoSrc && (
                <div className="flex flex-wrap gap-2">
                  <button onClick={generateAvatar} disabled={avatarGenerating}
                    data-testid="tenant-auto-avatar-btn"
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-xl bg-emerald-50 px-3 text-sm font-bold text-emerald-700 disabled:opacity-60">
                    {avatarGenerating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
                    {avatarGenerating ? 'Pasfoto zoeken…' : 'Pasfoto automatisch'}
                  </button>
                  <button onClick={() => setCropOpen(true)} data-testid="tenant-crop-avatar-btn"
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-xl bg-orange-50 px-3 text-sm font-bold text-[#FF5C00]">
                    <Scissors className="h-4 w-4" /> Handmatig bijsnijden
                  </button>
                  <button onClick={removePhoto} disabled={uploading} data-testid="tenant-id-remove"
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-xl bg-red-50 px-3 text-sm font-bold text-red-600 disabled:opacity-60">
                    <Trash2 className="h-4 w-4" /> Verwijderen
                  </button>
                </div>
              )}
            </div>
            {avatarError && (
              <p className="mb-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800"
                role="alert" data-testid="tenant-auto-avatar-error">{avatarError}</p>
            )}
            {idPhotoSrc ? (
              <div className="relative flex min-h-48 items-center justify-center overflow-hidden rounded-xl bg-slate-100"
                onClick={() => setPreview(true)} data-testid="tenant-id-preview">
                <img loading="lazy" src={idPhotoSrc} alt="ID-kaart"
                  className="max-h-[40vh] max-w-full cursor-pointer object-contain" />
                <span className="absolute right-2 top-2 rounded-lg bg-white/90 px-2 py-1 text-xs font-bold text-slate-700">
                  Klik om te vergroten
                </span>
              </div>
            ) : (
              <label htmlFor="tenant-id-upload"
                className="flex min-h-48 cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed border-slate-200 text-center transition hover:border-[#FF5C00] hover:bg-orange-50"
                data-testid="tenant-id-dropzone">
                {uploading ? (
                  <>
                    <Loader2 className="h-7 w-7 animate-spin text-[#FF5C00]" />
                    <span className="mt-2 text-sm font-bold text-slate-600">Bezig met uploaden…</span>
                  </>
                ) : (
                  <>
                    <span className="mb-2 flex h-12 w-12 items-center justify-center rounded-xl bg-orange-50 text-[#FF5C00]">
                      <Plus className="h-6 w-6" />
                    </span>
                    <span className="text-sm font-black text-slate-700">ID-kaart uploaden</span>
                    <span className="mt-1 text-xs text-slate-400">JPG of PNG · maximaal 5 MB</span>
                  </>
                )}
              </label>
            )}
            {!idPhotoSrc && (
              <input id="tenant-id-upload" type="file" accept="image/*" className="hidden"
                onChange={(e) => upload(e.target.files?.[0])} data-testid="tenant-id-input" />
            )}
            {idPhotoSrc && (
              <label htmlFor="tenant-id-replace"
                className="mt-3 inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-xl bg-slate-100 px-4 text-sm font-bold text-slate-700 hover:bg-slate-200">
                {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Pencil className="h-4 w-4" />}
                ID-kaart vervangen
                <input id="tenant-id-replace" type="file" accept="image/*" className="hidden"
                  onChange={(e) => upload(e.target.files?.[0])} data-testid="tenant-id-replace-input" />
              </label>
            )}
          </section>
        )}

        {detailTab === 'toegang' && (
          <div className="grid gap-3 xl:grid-cols-2" data-testid="tenant-detail-access">
            <TenantDepositCard tenant={t} />
            <TenantNfcCard tenant={t} onReload={onReload} />
          </div>
        )}

        <SignatureModal tenant={t} open={sigOpen} onClose={() => setSigOpen(false)} onReload={onReload} />
        {cropOpen && (
          <AvatarCropModal src={idPhotoSrc} tenantId={t.id}
            onClose={() => setCropOpen(false)}
            onSaved={async () => { setCropOpen(false); if (onReload) await onReload(); }} />
        )}
        {preview && idPhotoSrc && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
            onClick={() => setPreview(false)} data-testid="tenant-id-fullpreview">
            <img loading="lazy" src={idPhotoSrc} alt="ID-kaart" className="max-h-full max-w-full rounded-xl shadow-2xl" />
            <button onClick={() => setPreview(false)}
              className="absolute right-4 top-4 flex h-11 w-11 items-center justify-center rounded-full bg-white/90 text-slate-900">
              <X className="h-5 w-5" />
            </button>
          </div>
        )}
        {financeOpen && (
          <KeyboardSafeModal onClose={() => setFinanceOpen(false)} testId="tenant-finance-modal" maxWidthClass="sm:max-w-5xl">
            <KeyboardSafeModal.Header>
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h2 className="text-xl font-black text-slate-900">Financiën</h2>
                  <p className="text-sm text-slate-500">{t.name} · {t.apartment_number || 'Geen appartement'}</p>
                </div>
                <button type="button" onClick={() => setFinanceOpen(false)} aria-label="Financiën sluiten"
                  className="flex h-10 w-10 items-center justify-center rounded-full bg-slate-100"><X className="h-4 w-4" /></button>
              </div>
            </KeyboardSafeModal.Header>
            <KeyboardSafeModal.Body><TenantFinanceOverview tenant={t} /></KeyboardSafeModal.Body>
          </KeyboardSafeModal>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-4 pb-24 sm:pb-6" data-testid="tenant-detail-page">
      <div className="flex items-center gap-2">
        <button onClick={onBack} data-testid="tenant-detail-back"
          className="flex items-center gap-1.5 text-slate-700 font-bold bg-white hover:bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-sm">
          <ArrowLeft className="w-4 h-4" /> Terug
        </button>
      </div>

      {/* Hero */}
      <div className="bg-white rounded-2xl shadow-sm border border-slate-100 p-5">
        <div className="flex items-start gap-4 flex-wrap">
          {t.avatar_url ? (
            <img src={t.avatar_url} alt={t.name || 'huurder'}
              data-testid="tenant-detail-avatar"
              className="w-16 h-16 rounded-2xl object-cover shrink-0 border border-slate-200 bg-slate-50" />
          ) : (
            <div className="w-16 h-16 rounded-2xl bg-orange-50 text-[#FF5C00] flex items-center justify-center shrink-0 font-black text-xl">
              {initials}
            </div>
          )}
          <div className="flex-1 min-w-0">
            <p className="text-[10px] font-black uppercase tracking-widest text-[#FF5C00]">Appartement</p>
            <h1 className="text-2xl sm:text-3xl font-black text-slate-900 tracking-tight mt-1 truncate">{t.apartment_number || 'Geen appartement'}</h1>
            <div className="flex items-center gap-2 flex-wrap mt-2">
              <span className="text-sm font-bold text-slate-700">{t.name || 'Onbekende huurder'}</span>
              {t.rent_amount ? (
                <span className="text-[11px] font-bold text-slate-600">
                  {fmtMoney(t.rent_amount, t.currency)} / maand
                </span>
              ) : null}
            </div>
          </div>
        </div>
      </div>

      {/* Contact & Persoonsgegevens */}
      <div className="bg-white rounded-2xl shadow-sm border border-slate-100 p-5">
        <p className="text-[10px] font-black uppercase tracking-widest text-slate-400 mb-3">Gegevens</p>
        <div className="grid sm:grid-cols-2 gap-3">
          <InfoRow label="Telefoon" value={t.phone || '—'} />
          <InfoRow label="E-mail" value={t.email || '—'} />
          <InfoRow label="Geboortedatum" value={t.birth_date || '—'} />
          <InfoRow label="ID-nummer" value={t.id_number || '—'} mono />
          <InfoRow label="Portal PIN" value={t.pin ? '••••' : 'Niet ingesteld'} />
        </div>
      </div>

      {/* ID-kaart sectie */}
      <div className="bg-white rounded-2xl shadow-sm border border-slate-100 p-5">
        <div className="flex items-center justify-between mb-3 gap-3">
          <div>
            <p className="text-[10px] font-black uppercase tracking-widest text-slate-400">ID-kaart</p>
            <p className="text-sm text-slate-500 mt-0.5">Foto van paspoort of identiteitskaart · max 5 MB</p>
          </div>
          {t.id_photo_url && (
            <div className="flex items-center gap-2 flex-wrap justify-end">
              <button onClick={generateAvatar} disabled={avatarGenerating}
                data-testid="tenant-auto-avatar-btn"
                className="h-9 px-3 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-700 font-bold text-xs flex items-center gap-1.5 disabled:opacity-60">
                {avatarGenerating ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                {avatarGenerating ? 'Pasfoto zoeken…' : 'Pasfoto automatisch'}
              </button>
              <button onClick={() => setCropOpen(true)} data-testid="tenant-crop-avatar-btn"
                className="h-9 px-3 rounded-lg bg-orange-50 hover:bg-orange-100 text-[#FF5C00] font-bold text-xs flex items-center gap-1.5">
                <Scissors className="w-3.5 h-3.5" /> Handmatig
              </button>
              <button onClick={removePhoto} data-testid="tenant-id-remove"
                className="h-9 px-3 rounded-lg bg-red-50 hover:bg-red-100 text-red-600 font-bold text-xs flex items-center gap-1.5">
                <Trash2 className="w-3.5 h-3.5" /> Verwijderen
              </button>
            </div>
          )}
        </div>
        {avatarError && (
          <p className="mb-3 rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800"
            role="alert" data-testid="tenant-auto-avatar-error">
            {avatarError}
          </p>
        )}

        {idPhotoSrc ? (
          <div className="relative rounded-xl overflow-hidden bg-slate-100 cursor-pointer"
            onClick={() => setPreview(true)} data-testid="tenant-id-preview">
            <img loading="lazy" src={idPhotoSrc} alt="ID-kaart"
              className="w-full max-h-64 object-contain bg-slate-100" />
            <span className="absolute top-2 right-2 bg-white/90 backdrop-blur px-2 py-1 rounded-lg text-[10px] font-bold text-slate-700">
              Klik om te vergroten
            </span>
          </div>
        ) : (
          <label htmlFor="tenant-id-upload"
            className="block w-full py-8 rounded-xl border-2 border-dashed border-slate-200 hover:border-[#FF5C00] hover:bg-orange-50 text-center cursor-pointer transition"
            data-testid="tenant-id-dropzone">
            {uploading ? (
              <div className="text-slate-500">
                <Loader2 className="w-6 h-6 mx-auto animate-spin text-[#FF5C00]" />
                <p className="text-sm font-bold mt-2">Bezig met uploaden…</p>
              </div>
            ) : (
              <div>
                <div className="w-12 h-12 rounded-xl bg-orange-50 text-[#FF5C00] flex items-center justify-center mx-auto mb-2">
                  <Plus className="w-6 h-6" />
                </div>
                <p className="text-sm font-black text-slate-700">Klik om ID-kaart te uploaden</p>
                <p className="text-xs text-slate-400 mt-1">JPG of PNG · max 5 MB</p>
              </div>
            )}
          </label>
        )}
        {!idPhotoSrc && (
          <input id="tenant-id-upload" type="file" accept="image/*" className="hidden"
            onChange={(e) => upload(e.target.files?.[0])} data-testid="tenant-id-input" />
        )}
        {idPhotoSrc && (
          <label htmlFor="tenant-id-replace"
            className="mt-3 block w-full h-10 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-sm flex items-center justify-center gap-1.5 cursor-pointer">
            {uploading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Pencil className="w-3.5 h-3.5" />}
            Vervang foto
            <input id="tenant-id-replace" type="file" accept="image/*" className="hidden"
              onChange={(e) => upload(e.target.files?.[0])} data-testid="tenant-id-replace-input" />
          </label>
        )}
      </div>

      {/* Digitale handtekening — nu via popup form via de Acties knop */}
      <SignatureModal tenant={t} open={sigOpen} onClose={() => setSigOpen(false)} onReload={onReload} />

      {/* Manuele crop-tool voor de pasfoto uit de ID-kaart */}
      {cropOpen && (
        <AvatarCropModal src={idPhotoSrc} tenantId={t.id}
          onClose={() => setCropOpen(false)}
          onSaved={async () => { setCropOpen(false); if (onReload) await onReload(); }} />
      )}

      <TenantDepositCard tenant={t} />
      <TenantNfcCard tenant={t} onReload={onReload} />

      {/* Acties */}
      <div className="bg-white rounded-2xl shadow-sm border border-slate-100 p-5">
        <p className="text-[10px] font-black uppercase tracking-widest text-slate-400 mb-3">Acties</p>
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
          <button onClick={onEdit} data-testid="tenant-detail-edit"
            className="h-11 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-sm flex items-center justify-center gap-1.5">
            <Pencil className="w-3.5 h-3.5" /> Bewerk
          </button>
          <button type="button" onClick={() => onOpenFinance ? onOpenFinance() : setFinanceOpen(true)} data-testid="tenant-detail-finances"
            className="h-11 rounded-xl bg-orange-50 hover:bg-orange-100 text-[#FF5C00] font-bold text-sm flex items-center justify-center gap-1.5">
            <Receipt className="w-3.5 h-3.5" /> Financiën
          </button>
          <button onClick={onPin} data-testid="tenant-detail-pin"
            className="h-11 rounded-xl bg-orange-50 hover:bg-orange-100 text-[#FF5C00] font-bold text-sm flex items-center justify-center gap-1.5">
            <KeySquare className="w-3.5 h-3.5" /> Portal PIN
          </button>
          <button onClick={() => setSigOpen(true)} data-testid="tenant-detail-signature"
            className="h-11 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-700 font-bold text-sm flex items-center justify-center gap-1.5">
            <PenTool className="w-3.5 h-3.5" /> {t.signature_url ? 'Bekijk handtekening' : 'Handtekening'}
          </button>
          <button onClick={onDelete} data-testid="tenant-detail-delete"
            className="h-11 rounded-xl bg-red-50 hover:bg-red-100 text-red-600 font-bold text-sm flex items-center justify-center gap-1.5 col-span-2 sm:col-span-1">
            <Trash2 className="w-3.5 h-3.5" /> Verwijder
          </button>
        </div>
      </div>

      {/* Full-screen preview van ID-kaart */}
      {preview && idPhotoSrc && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setPreview(false)} data-testid="tenant-id-fullpreview">
          <img loading="lazy" src={idPhotoSrc} alt="ID-kaart" className="max-w-full max-h-full rounded-xl shadow-2xl" />
          <button onClick={() => setPreview(false)}
            className="absolute top-4 right-4 w-10 h-10 rounded-full bg-white/90 text-slate-900 flex items-center justify-center">
            <X className="w-5 h-5" />
          </button>
        </div>
      )}
      {financeOpen && (
        <KeyboardSafeModal onClose={() => setFinanceOpen(false)} testId="tenant-finance-modal" maxWidthClass="sm:max-w-5xl">
          <KeyboardSafeModal.Header>
            <div className="flex items-center justify-between gap-3">
              <div>
                <h2 className="text-xl font-black text-slate-900">Financiën</h2>
                <p className="text-sm text-slate-500">{t.name} · {t.apartment_number || 'Geen appartement'}</p>
              </div>
              <button type="button" onClick={() => setFinanceOpen(false)} aria-label="Financiën sluiten"
                className="flex h-10 w-10 items-center justify-center rounded-full bg-slate-100"><X className="h-4 w-4" /></button>
            </div>
          </KeyboardSafeModal.Header>
          <KeyboardSafeModal.Body><TenantFinanceOverview tenant={t} /></KeyboardSafeModal.Body>
        </KeyboardSafeModal>
      )}

    </div>
  );
}

function InfoRow({ label, value, mono }) {
  return (
    <div className="rounded-xl bg-slate-50 border border-slate-100 p-3">
      <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">{label}</p>
      <p className={`text-sm font-bold text-slate-900 mt-0.5 truncate ${mono ? 'font-mono' : ''}`}>{value}</p>
    </div>
  );
}

// =====================================================================
// SignatureModal — popup form met canvas voor huurder-handtekening.
// Toont bestaande handtekening (bekijken/wissen) of laat opnieuw tekenen.
// Slaat op via `POST /api/tenants/{id}/signature` — komt inline op het contract PDF.
// =====================================================================
function SignatureModal({ tenant: t, open, onClose, onReload }) {
  const canvasRef = useRef(null);
  const [drawing, setDrawing] = useState(false);
  const [hasInk, setHasInk] = useState(false);
  const [saving, setSaving] = useState(false);
  const [redraw, setRedraw] = useState(false);   // true = user wil een nieuwe handtekening zetten
  const base = process.env.REACT_APP_BACKEND_URL;
  const src = t.signature_url ? (t.signature_url.startsWith('http') ? t.signature_url : `${base}${t.signature_url}`) : '';

  // Reset state bij openen/sluiten
  useEffect(() => {
    if (!open) return;
    setRedraw(false);
    setHasInk(false);
  }, [open]);

  // Init canvas — draait ook wanneer we naar de "opnieuw tekenen" flow gaan
  useEffect(() => {
    if (!open) return;
    if (src && !redraw) return;  // canvas is niet zichtbaar in "bekijk" modus
    const c = canvasRef.current;
    if (!c) return;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 2.5;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    setHasInk(false);
  }, [open, src, redraw]);

  const pos = (e) => {
    const c = canvasRef.current;
    const r = c.getBoundingClientRect();
    const evt = e.touches?.[0] || e;
    return { x: (evt.clientX - r.left) * (c.width / r.width), y: (evt.clientY - r.top) * (c.height / r.height) };
  };
  const start = (e) => { e.preventDefault(); const { x, y } = pos(e); const ctx = canvasRef.current.getContext('2d'); ctx.beginPath(); ctx.moveTo(x, y); setDrawing(true); };
  const move = (e) => { if (!drawing) return; e.preventDefault(); const { x, y } = pos(e); const ctx = canvasRef.current.getContext('2d'); ctx.lineTo(x, y); ctx.stroke(); setHasInk(true); };
  const end = () => setDrawing(false);
  const clearCanvas = () => {
    const c = canvasRef.current;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, c.width, c.height);
    setHasInk(false);
  };
  const save = async () => {
    if (!hasInk) return;
    setSaving(true);
    try {
      const c = canvasRef.current;
      const blob = await new Promise((res) => c.toBlob(res, 'image/png'));
      const fd = new FormData(); fd.append('file', blob, 'signature.png');
      await api.post(`/tenants/${t.id}/signature`, fd,
        { headers: { 'Content-Type': 'multipart/form-data' } });
      setHasInk(false);
      setRedraw(false);
      if (onReload) await onReload();
      onClose();
    } catch (e) {
      window.alert('Handtekening opslaan mislukt: ' + (e?.response?.data?.detail || e.message));
    } finally { setSaving(false); }
  };
  const removeSig = async () => {
    if (!(await hostConfirm('Handtekening verwijderen?'))) return;
    await api.delete(`/tenants/${t.id}/signature`);
    if (onReload) await onReload();
    onClose();
  };

  if (!open) return null;

  const showCanvas = !src || redraw;

  return (
    <div className="fixed inset-0 z-[60] bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose} data-testid="tenant-signature-modal">
      <div onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg bg-white rounded-2xl shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100">
          <div>
            <p className="text-[10px] font-black uppercase tracking-widest text-slate-400">Digitale handtekening</p>
            <p className="text-base font-black text-slate-900 mt-0.5">{t.name || 'Huurder'}</p>
          </div>
          <button onClick={onClose} data-testid="tenant-signature-close"
            className="w-9 h-9 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-700 flex items-center justify-center">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          {showCanvas ? (
            <>
              <p className="text-sm text-slate-600">Laat de huurder hier tekenen. De handtekening komt direct bij "Handtekening huurder" op het contract PDF te staan.</p>
              <div className="rounded-xl border-2 border-dashed border-slate-300 overflow-hidden bg-white">
                <canvas ref={canvasRef} width={600} height={220}
                  className="w-full h-48 touch-none"
                  onMouseDown={start} onMouseMove={move} onMouseUp={end} onMouseLeave={end}
                  onTouchStart={start} onTouchMove={move} onTouchEnd={end}
                  data-testid="tenant-signature-canvas" />
              </div>
              <div className="flex gap-2">
                <button onClick={clearCanvas} disabled={!hasInk}
                  className="flex-1 h-11 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-sm disabled:opacity-50"
                  data-testid="tenant-signature-clear">Wis</button>
                <button onClick={save} disabled={!hasInk || saving} data-testid="tenant-signature-save"
                  className="flex-1 h-11 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-black text-sm disabled:opacity-50 flex items-center justify-center gap-1.5">
                  {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
                  Ondertekenen
                </button>
              </div>
              <RemoteSignatureRequest tenant={t} />
            </>
          ) : (
            <>
              <p className="text-sm text-slate-600">Ondertekend op {(t.signature_signed_at || '').slice(0, 10)}.</p>
              <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
                <img loading="lazy" src={src} alt="Handtekening" className="w-full max-h-40 object-contain" data-testid="tenant-signature-image" />
              </div>
              <div className="flex gap-2">
                <button onClick={() => setRedraw(true)} data-testid="tenant-signature-redraw"
                  className="flex-1 h-11 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-sm flex items-center justify-center gap-1.5">
                  <Pencil className="w-3.5 h-3.5" /> Opnieuw tekenen
                </button>
                <button onClick={removeSig} data-testid="tenant-signature-remove"
                  className="flex-1 h-11 rounded-xl bg-red-50 hover:bg-red-100 text-red-600 font-bold text-sm flex items-center justify-center gap-1.5">
                  <Trash2 className="w-3.5 h-3.5" /> Wissen
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}


// ============== Settings (kiosk PIN) ==============
function Settings() {
  // Replaced by `SettingsPage` from ./admin/Settings.jsx — kept as a no-op for safety.
  return null;
}

// =====================================================================
// RemoteSignatureRequest — knop die een tijdelijke handtekening-link via
// WhatsApp/SMS stuurt naar de huurder. Voor huurders die niet fysiek aanwezig
// zijn. Toont eerst een channel-picker; toont daarna een bevestiging met
// vervaldatum en een kopieerbare link.
// =====================================================================
function RemoteSignatureRequest({ tenant: t }) {
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState(null);   // { channel, sent_to, expires_at, url }
  const [err, setErr] = useState('');
  const [copied, setCopied] = useState(false);

  const send = async (channel) => {
    setSending(true); setErr(''); setResult(null);
    try {
      const { data } = await api.post(`/tenants/${t.id}/signature/request`, { channel });
      setResult(data);
    } catch (e) { setErr(formatError(e)); }
    finally { setSending(false); }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(result.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch { /* clipboard blocked */ }
  };

  const hasPhone = !!(t.phone || '').trim();

  return (
    <div className="pt-4 mt-4 border-t border-dashed border-slate-200" data-testid="remote-signature-request">
      <p className="text-[10px] font-black uppercase tracking-widest text-slate-400 mb-2">Of vraag op afstand</p>
      {!result && (
        <>
          <p className="text-xs text-slate-500 mb-3">
            Stuur een tijdelijke link naar de huurder ({t.phone || 'geen telefoonnummer'}). De link is 24 uur geldig en éénmalig te gebruiken.
          </p>
          <div className="flex gap-2">
            <button onClick={() => send('sms')} disabled={sending || !hasPhone}
              data-testid="signature-request-sms"
              className="flex-1 h-10 rounded-xl bg-sky-50 hover:bg-sky-100 text-sky-700 font-bold text-xs disabled:opacity-40 flex items-center justify-center gap-1.5">
              {sending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Mail className="w-3.5 h-3.5" />}
              SMS
            </button>
          </div>
          {!hasPhone && <p className="text-[11px] text-red-500 mt-2">Voeg eerst een telefoonnummer toe.</p>}
          {err && <p className="text-[11px] text-red-500 mt-2" data-testid="signature-request-err">{err}</p>}
        </>
      )}
      {result && (
        <div className="rounded-xl bg-emerald-50 border border-emerald-200 p-3" data-testid="signature-request-result">
          <div className="flex items-start gap-2">
            <Check className="w-4 h-4 text-emerald-600 mt-0.5 shrink-0" />
            <div className="flex-1 min-w-0">
              <p className="text-xs font-black text-emerald-800">
                Link aangeboden via SMS naar {result.sent_to}
              </p>
              <p className="text-[11px] text-emerald-700 mt-1">Verloopt op {(result.expires_at || '').slice(0, 16).replace('T', ' ')}</p>
              <div className="mt-2 flex items-center gap-2 rounded-lg bg-white/70 px-2 py-1.5 border border-emerald-200">
                <code className="flex-1 text-[10px] text-slate-700 truncate font-mono">{result.url}</code>
                <button onClick={copy} data-testid="signature-request-copy"
                  className="text-[10px] font-black uppercase tracking-widest text-emerald-700 hover:text-emerald-900">
                  {copied ? 'Gekopieerd' : 'Kopieer'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function DesktopTopBar({ user, activeCompany, tab, tabs, onManual }) {
  // Moderne desktop topbar — toont de actieve tab als "page title" links
  // (vervangt de oude H1 in de content) + Live + actie-iconen rechts.
  if (user?.role === 'superadmin') return null;
  const current = tabs.find((t) => t.id === tab);
  return (
    <div className="hidden md:flex items-center justify-between gap-4 px-6 lg:px-8 pt-5 lg:pt-6 pb-2 sticky top-0 z-20 bg-[#F7F8FA]/90 backdrop-blur-md"
      data-testid="desktop-top-bar">
      <div className="min-w-0 flex items-center gap-3">
        {current?.icon && (
          <div className="w-9 h-9 rounded-xl bg-white border border-orange-100 flex items-center justify-center text-[#FF5C00] shadow-sm shrink-0">
            <current.icon className="w-4 h-4" strokeWidth={2.4} />
          </div>
        )}
        <div className="min-w-0">
          <p className="text-[10px] font-bold tracking-[0.22em] uppercase text-slate-400">
            {activeCompany?.name || 'SuriRent'}
          </p>
          <p className="text-xl font-black tracking-tight text-slate-900 leading-tight truncate">
            {current?.label || 'Dashboard'}
          </p>
        </div>
      </div>
      <div className="flex items-center gap-2.5 shrink-0">
        <button type="button" onClick={onManual} data-testid="desktop-topbar-manual"
          className="inline-flex h-10 items-center gap-2 rounded-xl border border-orange-200 bg-white px-3 text-sm font-bold text-[#C74600] hover:bg-orange-50">
          <BookOpen className="h-4 w-4" /> Handleiding
        </button>
        <GlobalSearch variant="topbar" />
        <PendingApprovalBell />
        <SubscriptionBell />
      </div>
    </div>
  );
}

const SAAS_DOCK_IDS = [
  'saas_overview', 'companies', 'saas_contracts',
  'saas_payments', 'saas_invoices', 'plans',
];
const SAAS_MOBILE_DOCK_IDS = ['saas_overview', 'companies', 'saas_invoices'];

function SaasConsoleDock({ tab, tabs, onChange }) {
  const byId = Object.fromEntries(tabs.map((item) => [item.id, item]));
  return (
    <nav className="saas-console-dock fixed inset-x-0 bottom-0 z-40 mx-auto flex max-w-[1920px] items-stretch gap-1 overflow-x-auto rounded-t-[24px] border-t border-slate-100 bg-white px-2 pt-2 shadow-[0_-10px_30px_-14px_rgba(15,23,42,0.3)] xl:hidden"
      style={{ paddingBottom: 'max(env(safe-area-inset-bottom, 0px), 8px)' }}
      aria-label="Superadmin hoofdnavigatie" data-testid="saas-console-dock">
      {SAAS_DOCK_IDS.filter((id) => byId[id]).map((id) => {
        const item = byId[id];
        const Icon = item.icon;
        const selected = id === tab;
        return (
          <button key={id} type="button" onClick={() => onChange(id)}
            data-testid={`tab-${id}`} data-active={selected ? 'true' : 'false'}
            aria-current={selected ? 'page' : undefined}
            className={`${SAAS_MOBILE_DOCK_IDS.includes(id) ? 'flex' : 'hidden md:flex'} min-w-[64px] flex-1 flex-col items-center justify-center gap-1 rounded-2xl px-1 py-2 text-center text-[10px] font-bold transition sm:min-w-[76px] sm:text-xs ${
              selected ? 'bg-orange-500 text-white shadow-md' : 'text-slate-500 hover:bg-orange-50 hover:text-orange-700'
            }`}>
            <Icon className="h-5 w-5 shrink-0 sm:h-6 sm:w-6" strokeWidth={selected ? 2.5 : 2} />
            <span className="w-full truncate">{item.label}</span>
          </button>
        );
      })}
      <button type="button" onClick={() => window.dispatchEvent(new Event('saas-open-menu'))}
        data-testid="saas-console-more" aria-label="Meer superadminpagina's"
        data-active={!SAAS_DOCK_IDS.includes(tab) ? 'true' : 'false'}
        data-active-mobile={!SAAS_MOBILE_DOCK_IDS.includes(tab) ? 'true' : 'false'}
        className={`flex min-w-[64px] flex-1 flex-col items-center justify-center gap-1 rounded-2xl px-1 py-2 text-center text-[10px] font-bold transition sm:min-w-[76px] sm:text-xs ${
          !SAAS_DOCK_IDS.includes(tab) ? 'bg-orange-500 text-white shadow-md' : 'text-slate-500 hover:bg-orange-50 hover:text-orange-700'
        }`}>
        <MoreHorizontal className="h-5 w-5 sm:h-6 sm:w-6" />
        <span className="w-full truncate">Meer</span>
      </button>
    </nav>
  );
}

function SaasConsoleMobileNav({ user, tab, tabs, onChange, onLogout, badgeCount, contractFilter, onContractFilterChange, contractCounts, paymentTopbarRef, invoiceTopbarRef, onCreatePlan }) {
  const current = tabs.find((item) => item.id === tab);
  const CurrentIcon = current?.icon || LayoutDashboard;
  const groups = groupTabs(tabs);
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => {
    if (!menuOpen) return undefined;
    const previousOverflow = document.body.style.overflow;
    const onKeyDown = (event) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);
  useEffect(() => {
    const openMenu = () => setMenuOpen(true);
    window.addEventListener('saas-open-menu', openMenu);
    return () => window.removeEventListener('saas-open-menu', openMenu);
  }, []);
  return (
    <>
    <header className="xl:hidden sticky top-0 z-30 mx-3 mt-3 rounded-2xl bg-white shadow-sm"
      style={{ paddingTop: 'env(safe-area-inset-top, 0px)' }} data-testid="saas-console-mobile-nav">
      <div className="min-h-[64px] flex items-center gap-3 px-3 sm:px-5">
        <div className="w-10 h-10 rounded-xl bg-orange-50 p-1.5 shrink-0">
          <img src="/superadmin-favicon.svg" alt="SuriRent" className="w-full h-full object-contain rounded-md" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-[9px] uppercase tracking-[0.16em] font-black text-[#FF5C00]">Beheer</p>
          <div className="flex items-center gap-2 min-w-0">
            <CurrentIcon className="w-4 h-4 shrink-0 text-[#FF5C00]" />
            <h1 className="text-base sm:text-lg font-black text-slate-900 truncate" data-testid="saas-console-mobile-page-title">{current?.label || 'Overzicht'}</h1>
          </div>
        </div>
        <span className="hidden sm:inline text-xs font-semibold text-slate-500 truncate max-w-36">{user?.name || user?.email}</span>
        <button type="button" onClick={() => setMenuOpen((open) => !open)}
          className="w-10 h-10 rounded-xl text-slate-600 hover:bg-orange-50 hover:text-[#FF5C00] inline-flex items-center justify-center"
          aria-label={menuOpen ? 'Menu sluiten' : 'Navigatiemenu openen'} aria-expanded={menuOpen}
          aria-controls="saas-console-mobile-menu" data-testid="saas-console-mobile-menu-toggle">
          {menuOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
        </button>
        <button type="button" onClick={onLogout} data-testid="saas-console-mobile-logout"
          className="w-10 h-10 rounded-xl text-slate-500 hover:bg-red-50 hover:text-red-600 inline-flex items-center justify-center"
          aria-label="Uitloggen" title="Uitloggen">
          <LogOut className="w-[18px] h-[18px]" />
        </button>
      </div>
      {tab === 'saas_contracts' && (
        <div className="border-t border-slate-100 px-3 py-2">
          <SaasContractFilters filter={contractFilter} onFilterChange={onContractFilterChange} counts={contractCounts} mobile />
        </div>
      )}
      {tab === 'saas_payments' && (
        <div ref={paymentTopbarRef} className="min-w-0 border-t border-slate-100 px-3 py-2" />
      )}
      {tab === 'saas_invoices' && (
        <div ref={invoiceTopbarRef} className="min-w-0 border-t border-slate-100 px-3 py-2" />
      )}
      {tab === 'plans' && (
        <div className="border-t border-slate-100 px-3 py-2">
          <button type="button" onClick={onCreatePlan} data-testid="plan-add-mobile-btn"
            className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-orange-500 px-3 text-xs font-bold text-white hover:bg-orange-600">
            <Plus className="h-4 w-4" /> Nieuw pakket
          </button>
        </div>
      )}
      {menuOpen && createPortal(
        <div className="fixed inset-0 z-[120] flex flex-col bg-[#F1F2F4]"
          onClick={() => setMenuOpen(false)} data-testid="saas-console-mobile-menu-overlay">
          <div id="saas-console-mobile-menu" role="dialog" aria-modal="true"
            aria-label="Superadmin navigatie" data-testid="saas-console-mobile-menu"
            onClick={(event) => event.stopPropagation()}
            className="flex min-h-0 flex-1 flex-col bg-[#F1F2F4]"
            style={{
              paddingTop: 'max(env(safe-area-inset-top, 0px), 8px)',
              paddingBottom: 'max(env(safe-area-inset-bottom, 0px), 8px)',
            }}>
            <div className="flex shrink-0 items-center justify-between border-b border-slate-200 bg-white px-4 py-4 shadow-sm">
              <div className="flex items-center gap-3">
                <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-orange-50 text-[#FF5C00]">
                  <LayoutDashboard className="h-6 w-6" />
                </span>
                <div>
                  <p className="text-[10px] font-black uppercase tracking-[0.16em] text-[#FF5C00]">Beheer</p>
                  <h2 className="text-lg font-black text-slate-900">Navigatie</h2>
                </div>
              </div>
              <button type="button" onClick={() => setMenuOpen(false)}
                className="flex h-11 w-11 items-center justify-center rounded-xl bg-slate-100 text-slate-700 hover:bg-orange-50 hover:text-[#FF5C00]"
                aria-label="Menu sluiten" data-testid="saas-console-mobile-menu-close">
                <X className="h-5 w-5" />
              </button>
            </div>
            <nav aria-label="Superadmin navigatie" className="min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-5"
              data-testid="saas-console-mobile-menu-items">
              <div className="mx-auto w-full max-w-3xl space-y-6">
                {groups.map((group) => (
                  <section key={group.key} aria-labelledby={`saas-console-mobile-group-${group.key}`}>
                    <h3 id={`saas-console-mobile-group-${group.key}`}
                      className="mb-3 px-1 text-[10px] font-black uppercase tracking-[0.16em] text-slate-500">
                      {group.label}
                    </h3>
                    <div className="grid grid-cols-2 gap-3">
                      {group.items.map((item) => {
                        const Icon = item.icon;
                        const selected = item.id === tab;
                        const showBadge = item.id === 'notifications' && badgeCount > 0;
                        return (
                          <button key={item.id} type="button" onClick={() => { onChange(item.id); setMenuOpen(false); }}
                            data-testid={`tab-mobile-${item.id}`} aria-current={selected ? 'page' : undefined}
                            className={`relative flex min-h-32 flex-col items-center justify-center gap-3 rounded-2xl border p-3 text-center shadow-[0_12px_28px_-18px_rgba(15,23,42,0.4)] transition active:scale-[0.98] ${
                              selected ? 'border-orange-200 bg-orange-50 text-slate-950'
                                : 'border-white bg-white text-slate-900 hover:border-orange-200'
                            }`}>
                            <span className={`flex h-14 w-14 items-center justify-center rounded-2xl ${
                              selected ? 'bg-orange-100 text-[#FF5C00]' : 'bg-slate-100 text-[#1B2A5C]'
                            }`}>
                              <Icon className="h-7 w-7" />
                            </span>
                            <span className="text-sm font-black leading-tight">{item.label}</span>
                            {showBadge && <span className="absolute right-2 top-2 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-red-500 px-1 text-[10px] font-black text-white">{badgeCount > 9 ? '9+' : badgeCount}</span>}
                          </button>
                        );
                      })}
                    </div>
                  </section>
                ))}
              </div>
            </nav>
          </div>
        </div>,
        document.body
      )}
    </header>
    <SaasConsoleDock tab={tab} tabs={tabs} onChange={onChange} />
    </>
  );
}

function SaasConsoleDesktopTopbar({
  tab, companySearchQuery, onCompanySearchChange, companyStatusFilter, onCompanyStatusChange,
  onCreateCompany, onRefreshCompanies, contractFilter, onContractFilterChange, contractCounts, paymentTopbarRef, invoiceTopbarRef, onCreatePlan,
}) {
  if (!['companies', 'saas_contracts', 'saas_payments', 'saas_invoices', 'plans'].includes(tab)) return null;
  return (
    <div className="saas-desktop-actions hidden xl:flex" data-testid="saas-console-page-actions">
        {tab === 'companies' && (
          <div className="flex min-w-0 items-center gap-2">
            <div className="relative min-w-[190px] w-[240px] max-w-[22vw]">
              <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input type="text" value={companySearchQuery} onChange={(event) => onCompanySearchChange(event.target.value)}
                placeholder="Zoek naam, e-mail, pakket of slug"
                aria-label="Bedrijven zoeken" data-testid="company-topbar-search"
                className="h-10 w-full rounded-xl border border-slate-200 bg-slate-50 pl-10 pr-10 text-sm outline-none transition placeholder:text-slate-400 focus:border-orange-500 focus:bg-white focus:ring-2 focus:ring-orange-100" />
              {companySearchQuery && (
                <button type="button" onClick={() => onCompanySearchChange('')}
                  aria-label="Zoekopdracht wissen" data-testid="company-topbar-search-clear"
                  className="absolute right-2 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-lg text-slate-400 transition hover:bg-slate-100 hover:text-slate-700">
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
            <select value={companyStatusFilter} onChange={(event) => onCompanyStatusChange(event.target.value)}
              aria-label="Filter bedrijven op status" data-testid="company-topbar-status"
              className="h-10 w-[162px] shrink-0 rounded-xl border border-slate-200 bg-slate-50 px-3 text-sm font-semibold text-slate-700 outline-none transition focus:border-orange-500 focus:bg-white focus:ring-2 focus:ring-orange-100">
              <option value="all">Alle status</option>
              <option value="active">Actief abonnement</option>
              <option value="trial">Proefperiode</option>
              <option value="attention">Aandacht nodig</option>
              <option value="disabled">Toegang uitgeschakeld</option>
            </select>
            <button type="button" onClick={onCreateCompany} data-testid="company-topbar-new-btn"
              className="inline-flex h-10 shrink-0 items-center gap-2 rounded-xl bg-[#FF5C00] px-3 text-sm font-bold text-white shadow-sm hover:bg-[#E05200]">
              <Plus className="h-4 w-4" /> Nieuw bedrijf
            </button>
            <button type="button" onClick={onRefreshCompanies} data-testid="company-topbar-refresh"
              aria-label="Bedrijven vernieuwen"
              className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-700 hover:bg-slate-50">
              <RefreshCw className="h-4 w-4" />
            </button>
          </div>
        )}
        {tab === 'saas_contracts' && (
          <SaasContractFilters filter={contractFilter} onFilterChange={onContractFilterChange} counts={contractCounts} />
        )}
        {tab === 'saas_payments' && (
          <div ref={paymentTopbarRef} className="min-w-0" />
        )}
        {tab === 'saas_invoices' && (
          <div ref={invoiceTopbarRef} className="min-w-0" />
        )}
        {tab === 'plans' && (
          <button type="button" onClick={onCreatePlan} data-testid="plan-add-btn"
            className="inline-flex h-10 shrink-0 items-center gap-2 rounded-xl bg-orange-500 px-3 text-sm font-bold text-white hover:bg-orange-600">
            <Plus className="h-4 w-4" /> Nieuw pakket
          </button>
        )}
    </div>
  );
}

function AdminUtilityModalShell({ title, subtitle, Icon, testId, onClose, children, footer, footerClassName }) {
  return (
    <KeyboardSafeModal onClose={onClose} testId={testId} maxWidthClass="sm:max-w-6xl">
      <KeyboardSafeModal.Header>
        <div className="flex items-center gap-3">
          {Icon && <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-orange-50 text-[#FF5C00]">
            <Icon className="h-5 w-5" />
          </span>}
          <div className="min-w-0 flex-1">
            <h2 className="text-lg font-black text-slate-900">{title}</h2>
            {subtitle && <p className="text-sm text-slate-500">{subtitle}</p>}
          </div>
          <button type="button" onClick={onClose} aria-label="Sluiten"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-slate-100 text-slate-700">
            <X className="h-4 w-4" />
          </button>
        </div>
      </KeyboardSafeModal.Header>
      <KeyboardSafeModal.Body>{children}</KeyboardSafeModal.Body>
      {footer && <KeyboardSafeModal.Footer className={footerClassName}>{footer}</KeyboardSafeModal.Footer>}
    </KeyboardSafeModal>
  );
}

export function PropertyManagementHub() {
  const { user } = useAuth();
  const [view, setView] = useState(() => window.location.pathname.endsWith('/apartments') ? 'apartments' : 'tenants');
  const [financeSection, setFinanceSection] = useState('dossiers');
  const [focusEntity, setFocusEntity] = useState(null);
  const [financeTenantId, setFinanceTenantId] = useState('');
  const { data: financeTenantsData, error: financeTenantsError, isLoading: financeTenantsLoading } =
    useApiSWR(view === 'finance' ? '/tenants' : null);
  const financeTenants = Array.isArray(financeTenantsData) ? financeTenantsData : [];
  const financeTenant = financeTenants.find((tenant) => String(tenant.id) === String(financeTenantId));
  const showApartments = user?.role !== 'boekhouder';
  const onFocusEntityConsumed = useCallback(() => setFocusEntity(null), []);

  useEffect(() => {
    const handler = (event) => {
      const entity = event.detail || {};
      if (!['tenant', 'apartment'].includes(entity.type) || !entity.id) return;
      setView(entity.type === 'apartment' && showApartments ? 'apartments' : 'tenants');
      setFocusEntity(entity);
    };
    const onNavigate = (event) => {
      if (event.detail === 'tenants') setView('tenants');
      if (event.detail === 'apartments' && showApartments) setView('apartments');
    };
    window.addEventListener('focus-entity', handler);
    window.addEventListener('go-tab', onNavigate);
    return () => {
      window.removeEventListener('focus-entity', handler);
      window.removeEventListener('go-tab', onNavigate);
    };
  }, [showApartments]);

  const openTenant = useCallback((tenantId) => {
    if (!tenantId) return;
    setFinanceSection('dossiers');
    setFinanceTenantId(String(tenantId));
    setFocusEntity(null);
    setView('finance');
  }, []);

  return (
    <section className="space-y-4" data-testid="property-management-hub">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl sm:text-3xl font-black text-slate-900">Huurders & appartementen</h1>
          <p className="mt-1 text-sm text-slate-500">Beheer bewoners, woningen en hun financiële dossier vanuit één plek.</p>
        </div>
        <div className="flex gap-2" role="tablist" aria-label="Beheer overzicht">
          <button type="button" role="tab" aria-selected={view === 'tenants'} data-testid="portfolio-tab-tenants"
            onClick={() => { setView('tenants'); setFocusEntity(null); }}
            className={`min-h-11 rounded-xl px-4 text-sm font-bold ${view === 'tenants' ? 'bg-[#FF5C00] text-white' : 'bg-white text-slate-700 shadow-sm'}`}>
            Huurders
          </button>
          {showApartments && <button type="button" role="tab" aria-selected={view === 'apartments'} data-testid="portfolio-tab-apartments"
            onClick={() => { setView('apartments'); setFocusEntity(null); }}
            className={`min-h-11 rounded-xl px-4 text-sm font-bold ${view === 'apartments' ? 'bg-[#FF5C00] text-white' : 'bg-white text-slate-700 shadow-sm'}`}>
            Appartementen
          </button>}
          <button type="button" role="tab" aria-selected={view === 'finance'} data-testid="portfolio-tab-finance"
            onClick={() => { setView('finance'); setFocusEntity(null); }}
            className={`min-h-11 rounded-xl px-4 text-sm font-bold ${view === 'finance' ? 'bg-[#FF5C00] text-white' : 'bg-white text-slate-700 shadow-sm'}`}>
            Financiële dossiers
          </button>
        </div>
      </header>
      {view === 'finance' ? (
        <section className="space-y-4" data-testid="portfolio-finance">
          <div className="flex flex-wrap items-end justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-4">
            <div>
              <h2 className="text-lg font-black text-slate-900">Financiële dossiers</h2>
              <p className="mt-1 text-sm text-slate-500">Financiële administratie vanuit het huurders- en appartementenbeheer.</p>
            </div>
          </div>
          <div className="flex gap-2 overflow-x-auto rounded-2xl border border-slate-200 bg-white p-2"
            role="tablist" aria-label="Financiële onderdelen">
            {[
              ['dossiers', 'Dossiers per huurder'],
              ['invoices', 'Facturen'],
              ['payments', 'Betalingen'],
              ['bank', 'Bankreconciliatie'],
              ['plans', 'Regelingen'],
              ['deposits', 'Borg'],
              ['utilities', 'Nutsrekeningen'],
              ['cash', 'Kasgeld'],
            ].map(([id, label]) => (
              <button key={id} type="button" role="tab" aria-selected={financeSection === id}
                data-testid={`portfolio-finance-tab-${id}`} onClick={() => setFinanceSection(id)}
                className={`min-h-10 shrink-0 rounded-xl px-3 text-sm font-bold ${
                  financeSection === id ? 'bg-[#FF5C00] text-white' : 'bg-slate-50 text-slate-700 hover:bg-slate-100'
                }`}>
                {label}
              </button>
            ))}
          </div>
          {financeSection === 'dossiers' ? (
            <>
              <label className="block max-w-md">
                <span className="mb-1 block text-xs font-bold text-slate-600">Selecteer huurder</span>
                <select value={financeTenantId} onChange={(event) => setFinanceTenantId(event.target.value)}
                  data-testid="portfolio-finance-tenant"
                  className="h-11 w-full rounded-xl border border-slate-200 bg-white px-3 text-sm font-semibold text-slate-800">
                  <option value="">Kies een huurder…</option>
                  {financeTenants.map((tenant) => (
                    <option key={tenant.id} value={tenant.id}>
                      {tenant.name}{tenant.apartment_number ? ` · ${tenant.apartment_number}` : ''}
                    </option>
                  ))}
                </select>
              </label>
              {financeTenantsLoading && <p role="status" className="rounded-xl bg-white p-4 text-sm text-slate-500">Huurders laden…</p>}
              {financeTenantsError && <p role="alert" className="rounded-xl bg-red-50 p-4 text-sm text-red-700">
                {formatError(financeTenantsError, 'Huurders laden mislukt.')}
              </p>}
              {!financeTenantsLoading && !financeTenantsError && financeTenants.length === 0 && (
                <p className="rounded-xl bg-white p-4 text-sm text-slate-500">Er zijn nog geen huurders beschikbaar.</p>
              )}
              {financeTenant && <TenantFinanceOverview tenant={financeTenant} />}
            </>
          ) : financeSection === 'invoices' ? <Invoices />
            : financeSection === 'payments' ? <Payments />
              : financeSection === 'bank' ? <BankReconciliation embedded />
              : financeSection === 'plans' ? <PaymentPlans />
                : financeSection === 'deposits' ? <Deposits />
                  : financeSection === 'utilities' ? <KioskUtilityOrders Shell={AdminUtilityModalShell}
                    onClose={() => setFinanceSection('dossiers')} />
                  : <Kasgeld />}
        </section>
      ) : view === 'apartments' && showApartments ? (
        <Apartments embedded focusEntity={focusEntity} onFocusEntityConsumed={onFocusEntityConsumed}
          onOpenTenant={openTenant} />
      ) : (
        <Tenants embedded focusEntity={focusEntity} onFocusEntityConsumed={onFocusEntityConsumed}
          onOpenFinance={openTenant} />
      )}
    </section>
  );
}

export default function AdminDashboard() {
  useHidePwaSplash();
  const { user, logout, activeCompany, activeCompanyId, setActiveCompany, refresh: refreshAuth } = useAuth();
  const tabs = getTabsFor(user).filter(
    (tab) => tab.id !== 'power' || activeCompany?.limits?.allow_power === true,
  );
  const isSaasConsole = user?.role === 'superadmin';
  // Mobiel landt direct op Betalingen (geen Overzicht meer) — tablet/desktop
  // blijft op Overzicht starten. We detecteren op basis van window-breedte
  // bij eerste render zodat de PWA-launch direct in de juiste tab opent.
  // Filter de Overzicht-tab uit voor de gewone beheerder-MobileSheet.
  const sheetTabs = tabs.filter((t) => t.id !== 'overview');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [saasSidebarCollapsed, setSaasSidebarCollapsed] = useState(false);
  // Auto-open Setup Wizard als bottom-sheet / modal voor nieuwe bedrijven.
  // Activatie: setup-status laat zien dat een verplichte basisstap nog openstaat EN
  // de admin heeft de wizard nog niet bewust gesloten voor dit bedrijf.
  const [wizardOpen, setWizardOpen] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const navigate = useBrandedNavigate();

  // Proactieve prefetch — vul de SWR cache voor álle admin-tabs zodra
  // de dashboard mount (via requestIdleCallback zodat het geen paint
  // vertraagt). Zo is er GEEN skeleton of empty state bij de eerste
  // tabwissel; data staat al klaar. SSE globalMutate houdt daarna
  // alles vers.
  const isAdmin = user && ['admin', 'employee', 'boekhouder'].includes(user.role);
  usePrefetchAdmin(
    isAdmin ? [
      '/tenants', '/apartments', '/contracts', '/invoices',
      '/locations', '/deposits', '/kasgeld',
      '/kasgeld/balance',
      '/maintenance', '/employees',
      '/payment-plans?status=active',
      '/companies/me/setup-status',
    ] : [],
    [isAdmin]
  );

  // JS-CHUNK PREFETCH bij dashboard mount — laadt alle lazy tab-componenten
  // in de achtergrond zodra de browser idle is. Zo voelt elke tabwissel
  // instant aan, zonder Suspense-fallback flash.
  useEffect(() => {
    if (isAdmin) prefetchAdminChunks();
  }, [isAdmin]);

  // Live-sync SSE — de globale singleton in `admin-events.js` verzorgt nu
  // ZELF de SWR-invalidatie voor alle pagina's (dus ook Facturen-lijst,
  // Bedrijven, …). Deze hook is puur nog voor eventuele dashboard-specifieke
  // side effects (custom event dispatchen behouden we voor legacy listeners).
  useAdminEvents((data) => {
    if (data?.type !== 'change' && data?.type !== 'notification') return;
    // NB: SWR-invalidatie + `surirent:live-change` custom event worden nu
    // automatisch door de singleton gedaan — hier hoeven we niets meer.
  }, { enabled: !!user && ['admin', 'employee', 'boekhouder'].includes(user.role) });
  const location = useLocation();
  const { count: badgeCount } = useBadge();
  const [companySearchQuery, setCompanySearchQuery] = useState('');
  const [companyStatusFilter, setCompanyStatusFilter] = useState('all');
  const [contractItems, setContractItems] = useState([]);
  const [contractFilter, setContractFilter] = useState('all');
  const [paymentTopbar, setPaymentTopbar] = useState(null);
  const [paymentMobileTopbar, setPaymentMobileTopbar] = useState(null);
  const [invoiceTopbar, setInvoiceTopbar] = useState(null);
  const [invoiceMobileTopbar, setInvoiceMobileTopbar] = useState(null);
  const [plansCreateRequest, setPlansCreateRequest] = useState(0);
  const contractCounts = useMemo(() => {
    const scopedItems = activeCompanyId
      ? contractItems.filter((company) => company.id === activeCompanyId)
      : contractItems;
    return SAAS_CONTRACT_FILTERS.reduce((counts, [value]) => {
      counts[value] = value === 'all'
        ? scopedItems.length
        : scopedItems.filter((company) => (company.billing_status || 'trial').toLowerCase() === value).length;
      return counts;
    }, {});
  }, [contractItems, activeCompanyId]);
  const [companiesCreateRequest, setCompaniesCreateRequest] = useState(0);
  const [companiesRefreshRequest, setCompaniesRefreshRequest] = useState(0);

  // TAB-STATE = URL-derived (single source of truth). We lezen de actieve
  // tab uit `location.pathname` — geen aparte useState meer die uit sync
  // kon raken en dubbele renders veroorzaakte bij navigatie.
  const tab = (() => {
    if (user?.role === 'superadmin' && (!location.pathname || location.pathname === '/admin')) {
      return 'saas_overview';
    }
    const seg = location.pathname.split('/').filter(Boolean);
    const adminIdx = seg.indexOf('admin');
    const wanted = adminIdx >= 0 && seg[adminIdx + 1] ? seg[adminIdx + 1] : null;
    if (wanted && tabs.find((t) => t.id === wanted)) return wanted;
    if (['apartments', 'tenants'].includes(wanted) && tabs.some((t) => t.id === 'portfolio')) return 'portfolio';
    if (user?.role === 'superadmin') return 'saas_overview';
    // Fallback: mobile → invoices (facturen als landingpagina op verzoek
    // gebruiker feb 2026), anders overview.
    try {
      if (typeof window !== 'undefined' && window.innerWidth < 768) return 'invoices';
    } catch { /* SSR-safe */ }
    return 'overview';
  })();

  // Activeer de "ding-ding" sound bij binnenkomende pending-approval pushes.
  // Idempotent — meerdere mounts registreren maar één listener.
  useEffect(() => { installPendingApprovalDingListener(); }, []);

  // Foreground polling voor pending payments — werkt OOK in iOS PWA
  // Guided Access mode waar system-push geblokkeerd is. Pollt elke 5s,
  // toast + ding-ding bij elke nieuwe pending betaling.
  useForegroundPendingNotify({ enabled: true });
  useApprovalNotifySync();
  useEffect(() => { installFcmApk(); }, []);

  // Dagelijkse briefing — toont 1× per dag tussen 06:00-12:00 een modal
  // met overdue overzicht + nieuwe activiteit van vandaag.
  // Dagbriefing-modal verwijderd op verzoek — hook uit voor performance.
  useMorningBriefing({ enabled: false });

  // URL → tab sync. Bij paden zoals /admin/invoices, /admin/payments etc.
  // wordt de tab automatisch ingesteld. Belangrijk voor:
  //  • Notification click handlers in de service worker (sw.js navigeert
  //    naar /admin/invoices of /admin/notifications)
  //  • Bookmarks / shared links
  //  • Legacy paden (mijn_abonnement, settings, branding, ...) blijven
  //    werken door ze te aliasen naar /admin/instellingen#<sectie>.
  // URL → tab is nu impliciet omdat `tab` direct wordt afgeleid van
  // location.pathname (zie boven). Deze useEffect handelt alleen nog
  // LEGACY aliases af (oude tab-id's die naar de instellingen-hub moeten).
  useEffect(() => {
    const seg = location.pathname.split('/').filter(Boolean);
    const adminIdx = seg.indexOf('admin');
    if (adminIdx === -1) return;
    const wanted = seg[adminIdx + 1] || null;
    if (user?.role === 'superadmin'
      && (!wanted || wanted === 'overview' || !SUPER_TABS.some((item) => item.id === wanted))) {
      navigate('/admin/saas_overview', { replace: true });
      return;
    }
    if (!wanted) return;
    const LEGACY_TO_HUB = {
      mijn_abonnement: 'abonnement',
      mijn_landing: 'landing',
      setup_wizard: 'setup',
      business_info: 'bedrijf',
      branding: 'branding',
      backup_restore: 'backup',
      settings: 'integraties',
    };
    if (Object.prototype.hasOwnProperty.call(LEGACY_TO_HUB, wanted)) {
      navigate(`/admin/instellingen#${LEGACY_TO_HUB[wanted]}`, { replace: true });
    }
  }, [location.pathname, navigate, user?.role]);

  // handleSetTab — alleen navigate, GEEN setTab meer (tab is URL-derived).
  // Voorkomt de dubbele-setter render-storm die de flicker veroorzaakte.
  const handleSetTab = async (id) => {
    const target = `/admin/${id}`;
    if (location.pathname !== target) {
      navigate(target, { replace: false });
    }
  };
  useEffect(() => { /* document.title centraal beheerd via usePwaManifest() */ }, []);
  useEffect(() => {
    const handler = (e) => {
      const id = e.detail;
      const target = `/admin/${id}`;
      if (window.location.pathname !== target) navigate(target);
    };
    window.addEventListener('go-tab', handler);
    const saasHandler = (e) => handler(e);
    window.addEventListener('saas-nav', saasHandler);
    return () => {
      window.removeEventListener('go-tab', handler);
      window.removeEventListener('saas-nav', saasHandler);
    };
  }, [navigate]);
  // Match the standalone status bar to the superadmin surface only.
  useEffect(() => setIosStatusBar(isSaasConsole ? '#F3F8F5' : '#F7F8FA'), [isSaasConsole]);

  // Auto-open de Setup Wizard sheet voor nieuwe bedrijven. Draait alleen
  // voor gewone admins (niet superadmin) en alleen wanneer de admin de
  // wizard nog niet eerder bewust gesloten heeft voor dit bedrijf.
  useEffect(() => {
    if (!user || user.role === 'superadmin') return;
    const cid = user.company_id;
    if (!cid) return;
    let cancelled = false;
    (async () => {
      try {
        const { data } = await api.get('/companies/me/setup-status');
        if (cancelled) return;
        if (data?.required_complete === false) {
          setWizardOpen(true);
        }
      } catch { /* network hiccup — laat wizard met rust */ }
    })();
    return () => { cancelled = true; };
  }, [user]);

  const doLogout = async () => {
    // Beheerders (owner/admin/employee) worden na uitloggen doorgestuurd
    // naar /login op de HUIDIGE origin — dus binnen de beheer-omgeving,
    // niet naar de marketing landing (surirent.sr). Zo landen ze direct
    // op de branded PIN-login of e-mail-login en kunnen ze meteen opnieuw
    // inloggen. Tenants loggen zichzelf via TenantKioskLayout af en
    // blijven op hun eigen kiosk-omgeving.
    //
    // BELANGRIJK voor SAFARI (2026-02-27): fire-and-forget van
    // `/auth/logout` gaf een race — Safari navigeerde voordat de
    // Set-Cookie response was verwerkt, waardoor de auth-cookie op de
    // vervolgpagina nog geldig was → AuthProvider hield gebruiker
    // ingelogd → redirect terug naar admin. We starten de server-logout
    // meteen, ruimen lokale gegevens op en wachten max. 1s voor navigatie.
    const wasSuperadmin = user?.role === 'superadmin';
    const wasDemo = (() => {
      try { return localStorage.getItem('is_demo_session') === '1'; }
      catch { return false; }
    })();
    // Start server-logout meteen, zodat cookie-opruiming parallel loopt met
    // lokale cleanup. Navigatie wacht daarna maximaal 1 seconde.
    const serverLogout = api.post('/auth/logout').catch(() => {});
    // localStorage synchroon opruimen zodat volgende bezoeker geen resten ziet.
    try {
      // Sluit ook de gedeelde SSE-connectie — anders blijft die met stale
      // token hangen tot de pagina hard-navigate.
      closeAdminEvents();
    } catch { /* noop */ }
    try {
      localStorage.removeItem('admin_token');
      localStorage.removeItem('auth_user_cache');
      localStorage.removeItem('kiosk_token');
      localStorage.removeItem('active_company_id');
      localStorage.removeItem('pwa_preferred_role');
      localStorage.removeItem('kiosk_company');
      localStorage.removeItem('is_demo_session');
      // Demo → ook slug wissen (anders redirect LoginPage naar branded PIN).
      // Echte gebruikers behouden pwa_company_slug voor branded PIN-login.
      if (wasDemo) localStorage.removeItem('pwa_company_slug');
    } catch { /* noop */ }
    try {
      localStorage.removeItem('kiosk_emp_id');
      localStorage.removeItem('kiosk_emp_name');
      localStorage.removeItem('kiosk_emp_pin');
      sessionStorage.removeItem('kiosk_emp_id');
      sessionStorage.removeItem('kiosk_emp_name');
      sessionStorage.removeItem('kiosk_emp_pin');
    } catch { /* noop */ }
    try {
      await Promise.race([
        serverLogout,
        new Promise((res) => setTimeout(res, 1000)),
      ]);
    } catch { /* noop */ }
    // Hard nav naar /login op huidige origin. Als een echte gebruiker een
    // company-slug heeft, stuur naar `/{slug}/login` zodat de branded
    // PIN-login direct opent (LoginPage handelt dit ook af, maar dit is
    // sneller — geen redirect-hop). Extra `?loggedout=1` query zodat
    // LoginPage's AuthProvider niet per ongeluk auto-redirected op basis
    // van een cached user (Safari extra veiligheid).
    let target = wasSuperadmin ? '/superadmin/login?loggedout=1' : '/login?loggedout=1';
    if (!wasDemo && !wasSuperadmin) {
      try {
        const slug = localStorage.getItem('pwa_company_slug');
        if (slug) target = `/${slug}/login?loggedout=1`;
      } catch { /* noop */ }
    }
    window.location.replace(target);
  };

  return (
    <div className={`${isSaasConsole ? 'min-h-screen flex flex-col bg-[#F4F7F6]' : 'min-h-screen flex bg-[#F7F8FA]'}`}
      data-testid={isSaasConsole ? 'saas-console-shell' : 'admin-shell'}
      data-sidebar-collapsed={isSaasConsole && saasSidebarCollapsed ? 'true' : undefined}>
      {!isSaasConsole && <Sidebar active={tab} onChange={handleSetTab} onLogout={doLogout}
        user={user} tabs={tabs} badgeCount={badgeCount} activeCompany={activeCompany} />}
      {isSaasConsole && <SaasDesktopSidebar tab={tab} tabs={tabs} onChange={handleSetTab} collapsed={saasSidebarCollapsed}
        onToggle={() => setSaasSidebarCollapsed((value) => !value)} />}
      <div className={`flex-1 flex flex-col min-w-0${isSaasConsole ? ' saas-desktop-content' : ''}`}>
        {isSaasConsole
          ? <><SaasConsoleMobileNav user={user} tab={tab} tabs={tabs} onChange={handleSetTab} onLogout={doLogout} badgeCount={badgeCount}
            contractFilter={contractFilter} onContractFilterChange={setContractFilter} contractCounts={contractCounts}
            paymentTopbarRef={setPaymentMobileTopbar}
            invoiceTopbarRef={setInvoiceMobileTopbar}
            onCreatePlan={() => setPlansCreateRequest((request) => request + 1)}
          /><SaasDashboardTopbar user={user} onChange={handleSetTab}
            onMenu={() => setSaasSidebarCollapsed((value) => !value)}
            onSearch={(query) => { setCompanySearchQuery(query); handleSetTab('companies'); }} /><SaasConsoleDesktopTopbar
            tab={tab} companySearchQuery={companySearchQuery}
            companyStatusFilter={companyStatusFilter}
            onCompanySearchChange={setCompanySearchQuery}
            onCompanyStatusChange={setCompanyStatusFilter}
            onCreateCompany={() => setCompaniesCreateRequest((request) => request + 1)}
            onRefreshCompanies={() => setCompaniesRefreshRequest((request) => request + 1)}
            contractFilter={contractFilter} onContractFilterChange={setContractFilter} contractCounts={contractCounts}
            paymentTopbarRef={setPaymentTopbar}
            invoiceTopbarRef={setInvoiceTopbar}
            onCreatePlan={() => setPlansCreateRequest((request) => request + 1)}
          /></>
          : <><MobileTopLogo user={user} activeCompany={activeCompany} /><DesktopTopBar user={user} activeCompany={activeCompany} tab={tab} tabs={tabs} onManual={() => setManualOpen(true)} /></>}
        <ImpersonationBanner />
        <main className={`flex-1 min-w-0 p-3 sm:p-5 md:px-6 md:py-5 lg:px-8 lg:pt-6 pb-24 md:pb-8 w-full ${isSaasConsole ? 'bg-[#F4F7F6] saas-console-main' : ''}${isSaasConsole && tab === 'saas_overview' ? ' saas-dashboard-main' : ''}`}>
          <div className={isSaasConsole ? 'w-full max-w-[1920px] mx-auto' : ''}>
          {isSaasConsole && activeCompanyId && (
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3"
              data-testid="active-company-scope">
              <div className="flex min-w-0 items-center gap-2 text-sm text-emerald-900">
                <Building2 className="h-4 w-4 shrink-0 text-emerald-700" />
                <span className="font-bold">Bedrijfsscope actief:</span>
                <span className="truncate">{activeCompany?.name || activeCompanyId}</span>
                <span className="hidden text-emerald-700 sm:inline">· bedrijfslijsten zijn gefilterd; platformtotalen blijven totaal</span>
              </div>
              <button type="button" onClick={() => setActiveCompany(null)}
                className="shrink-0 rounded-lg border border-emerald-300 bg-white px-3 py-1.5 text-xs font-bold text-emerald-800 hover:bg-emerald-100"
                data-testid="clear-company-scope">
                Scope wissen
              </button>
            </div>
          )}
          <Suspense fallback={<div className="min-h-[60vh]" aria-hidden="true" />}>
          <KeepAliveTab active={tab === 'companies'} tabId="companies" currentTab={tab}>
            <Companies
              searchQuery={companySearchQuery}
              onSearchQueryChange={setCompanySearchQuery}
              statusFilter={companyStatusFilter}
              onStatusFilterChange={setCompanyStatusFilter}
              createRequest={companiesCreateRequest}
              refreshRequest={companiesRefreshRequest}
            />
          </KeepAliveTab>
          <KeepAliveTab active={tab === 'subscriptions'} tabId="subscriptions" currentTab={tab}><Subscriptions /></KeepAliveTab>
          <KeepAliveTab active={tab === 'saas_overview'} tabId="saas_overview" currentTab={tab}><SaasOverview /></KeepAliveTab>
          <KeepAliveTab active={tab === 'saas_pending'} tabId="saas_pending" currentTab={tab}><Subscriptions viewMode="pending" /></KeepAliveTab>
          <KeepAliveTab active={tab === 'saas_invoices'} tabId="saas_invoices" currentTab={tab}><Subscriptions viewMode="invoices" invoiceTopbar={invoiceTopbar} invoiceMobileTopbar={invoiceMobileTopbar} invoiceTopbarActive={tab === 'saas_invoices'} /></KeepAliveTab>
          <KeepAliveTab active={tab === 'saas_payments'} tabId="saas_payments" currentTab={tab}><Subscriptions viewMode="payments" paymentTopbar={paymentTopbar} paymentMobileTopbar={paymentMobileTopbar} paymentTopbarActive={tab === 'saas_payments'} /></KeepAliveTab>
          <KeepAliveTab active={tab === 'saas_payment_plans'} tabId="saas_payment_plans" currentTab={tab}><Subscriptions viewMode="payment_plans" /></KeepAliveTab>
          <KeepAliveTab active={tab === 'saas_kasgeld'} tabId="saas_kasgeld" currentTab={tab}><Subscriptions viewMode="kasgeld" /></KeepAliveTab>
          <KeepAliveTab active={tab === 'saas_client_payments'} tabId="saas_client_payments" currentTab={tab}><SaasClientPayments /></KeepAliveTab>
          <KeepAliveTab active={tab === 'saas_kiosk'} tabId="saas_kiosk" currentTab={tab}><SaasKasregister /></KeepAliveTab>
          <KeepAliveTab active={tab === 'saas_contracts'} tabId="saas_contracts" currentTab={tab}><SaasContracts items={contractItems} setItems={setContractItems} filter={contractFilter} /></KeepAliveTab>
          <KeepAliveTab active={tab === 'saas_employees'} tabId="saas_employees" currentTab={tab}><SaasEmployees /></KeepAliveTab>
          <KeepAliveTab active={tab === 'saas_notifications'} tabId="saas_notifications" currentTab={tab}><SaasNotifications /></KeepAliveTab>
          <KeepAliveTab active={tab === 'plans'} tabId="plans" currentTab={tab}><PlansAdmin createRequest={plansCreateRequest} /></KeepAliveTab>
          <KeepAliveTab active={tab === 'saas_settings'} tabId="saas_settings" currentTab={tab}><SaasSettings /></KeepAliveTab>
          <KeepAliveTab active={tab === 'landing_editor'} tabId="landing_editor" currentTab={tab}><LandingEditor /></KeepAliveTab>
          <KeepAliveTab active={tab === 'overview'} tabId="overview" currentTab={tab}><Overview /></KeepAliveTab>
          <KeepAliveTab active={tab === 'locations'} tabId="locations" currentTab={tab}><Locations /></KeepAliveTab>
          <KeepAliveTab active={tab === 'portfolio'} tabId="portfolio" currentTab={tab}><PropertyManagementHub /></KeepAliveTab>
          <KeepAliveTab active={tab === 'tenants'} tabId="tenants" currentTab={tab}><Tenants /></KeepAliveTab>
          <KeepAliveTab active={tab === 'contracts'} tabId="contracts" currentTab={tab}><Contracts /></KeepAliveTab>
          {user?.role === 'boekhouder' && <>
            <KeepAliveTab active={tab === 'payments'} tabId="payments" currentTab={tab}><Payments /></KeepAliveTab>
            <KeepAliveTab active={tab === 'invoices'} tabId="invoices" currentTab={tab}><Invoices /></KeepAliveTab>
            <KeepAliveTab active={tab === 'payment_plans'} tabId="payment_plans" currentTab={tab}><PaymentPlans /></KeepAliveTab>
            <KeepAliveTab active={tab === 'deposits'} tabId="deposits" currentTab={tab}><Deposits /></KeepAliveTab>
            <KeepAliveTab active={tab === 'kasgeld'} tabId="kasgeld" currentTab={tab}><Kasgeld /></KeepAliveTab>
          </>}
          <KeepAliveTab active={tab === 'maintenance'} tabId="maintenance" currentTab={tab}><Maintenance /></KeepAliveTab>
          {activeCompany?.limits?.allow_power === true
            && <KeepAliveTab active={tab === 'power'} tabId="power" currentTab={tab}><PowerAdmin /></KeepAliveTab>}
          <KeepAliveTab active={tab === 'employees'} tabId="employees" currentTab={tab}><Employees /></KeepAliveTab>
          <KeepAliveTab active={tab === 'instellingen'} tabId="instellingen" currentTab={tab}><InstellingenHub visible={tab === 'instellingen'} /></KeepAliveTab>
          </Suspense>
          </div>
        </main>
      </div>
      {!isSaasConsole && <MobileTabBar active={tab} onChange={handleSetTab} tabs={tabs} user={user}
        onOpenMenu={() => setDrawerOpen(true)} badgeCount={badgeCount} />}
      {!isSaasConsole && <MobileSheet open={drawerOpen} onClose={() => setDrawerOpen(false)}
        active={tab} onChange={handleSetTab} onLogout={doLogout}
        onManual={() => setManualOpen(true)}
        user={user} tabs={sheetTabs} activeCompany={activeCompany} badgeCount={badgeCount} />}
      {manualOpen && <KioskManual onClose={() => setManualOpen(false)} />}
      <SetupWizardSheet
        open={wizardOpen}
        onClose={() => setWizardOpen(false)}
      />
      {/* Post-Google-registratie: als het bedrijf auto-gegenereerd is
          (needs_onboarding flag op company) → verplichte "Kies uw
          portalnaam" mini-modal. Sluit alleen bij succesvolle submit. */}
      {activeCompany?.needs_onboarding && user?.role !== 'superadmin' && (
        <OnboardingModal
          initialName={activeCompany.name || user?.name || ''}
          initialSlug={activeCompany.slug || ''}
          onDone={() => { refreshAuth(); }}
        />
      )}
    </div>
  );
}
