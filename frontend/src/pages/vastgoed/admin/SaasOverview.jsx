// Superadmin · SaaS Overzicht
// Platformstatistieken en live bedrijfsactiviteit; refresht elke 15 seconden.
// -----------------------------------------------------------------------------

import { useEffect, useState, useCallback, useRef } from 'react';
import {
  CalendarDays, Clock, WifiOff, RefreshCw, Loader2, ArrowRight,
} from 'lucide-react';
import { api, formatError } from '../../../lib/api';
import SaasDashboardPanels from './SaasDashboardPanels';
import { useAuth } from '../../../lib/auth';

const fmtRelative = (iso) => {
  if (!iso) return 'nooit ingelogd';
  try {
    const ts = new Date(iso).getTime();
    const diff = Math.max(0, (Date.now() - ts) / 1000);
    if (diff < 60) return `${Math.floor(diff)}s geleden`;
    if (diff < 3600) return `${Math.floor(diff / 60)} min geleden`;
    if (diff < 86400) return `${Math.floor(diff / 3600)} u geleden`;
    return `${Math.floor(diff / 86400)} dgn geleden`;
  } catch {
    return '—';
  }
};

const STATUS_PILL = {
  pending_payment: 'bg-amber-50 text-amber-700 ring-amber-200',
  trial: 'bg-sky-50 text-sky-700 ring-sky-200',
  active: 'bg-emerald-50 text-emerald-700 ring-emerald-200',
  expired: 'bg-red-50 text-red-700 ring-red-200',
  cancelled: 'bg-slate-100 text-slate-600 ring-slate-200',
  past_due: 'bg-amber-50 text-amber-700 ring-amber-200',
};
const STATUS_LABEL = {
  pending_payment: 'Wacht op betaling', trial: 'Proef', active: 'Actief', expired: 'Verlopen', cancelled: 'Opgezegd', past_due: 'Open',
};
const billingLabel = (company) => {
  if (company.access_restricted) return 'Beperkte toegang';
  if (company.billing_status === 'expired') return `Respijt · ${company.grace_days_left ?? '—'}d`;
  return STATUS_LABEL[company.billing_status] || company.billing_status;
};

// PageHeader — identieke opmaak als in AdminDashboard.jsx (regel 850).
function PageHeader({ title, subtitle, action }) {
  return (
    <div className="flex flex-wrap items-start sm:items-end justify-between gap-3 mb-4 sm:mb-6 min-w-0">
      <div className="min-w-0 flex-1">
        <h1 className="text-xl sm:text-2xl md:text-3xl font-black text-slate-900 tracking-tight break-words">{title}</h1>
        {subtitle && <p className="text-xs sm:text-sm text-slate-500 mt-1">{subtitle}</p>}
      </div>
      <div className="shrink-0">{action}</div>
    </div>
  );
}

export default function SaasOverview() {
  const { activeCompanyId } = useAuth();
  const [overview, setOverview] = useState(null);
  const [presence, setPresence] = useState(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [overviewReachable, setOverviewReachable] = useState(null);
  const [currency, setCurrency] = useState('SRD');
  const [refreshing, setRefreshing] = useState(false);
  const requestInFlight = useRef(false);

  const load = useCallback(async () => {
    if (requestInFlight.current) return;
    requestInFlight.current = true;
    setRefreshing(true);
    try {
      const [overviewResult, presenceResult] = await Promise.allSettled([
        api.get('/superadmin/overview'),
        api.get('/superadmin/online-status'),
      ]);
      const failures = [];
      if (overviewResult.status === 'fulfilled') {
        setOverview(overviewResult.value.data || {});
        setOverviewReachable(true);
      } else {
        setOverviewReachable(false);
        failures.push(`Platformgegevens: ${formatError(overviewResult.reason)}`);
      }
      if (presenceResult.status === 'fulfilled') setPresence(presenceResult.value.data || {});
      else failures.push(`Online status: ${formatError(presenceResult.reason)}`);
      setErr(failures.join(' · '));
    } catch (e) {
      setOverviewReachable(false);
      setErr(formatError(e));
    } finally {
      setLoading(false);
      setRefreshing(false);
      requestInFlight.current = false;
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, [load]);

  if (loading && !overview && !presence) {
    return (
      <div className="py-20 flex items-center justify-center" data-testid="saas-overview-loading">
        <Loader2 className="w-8 h-8 text-orange-500 animate-spin" />
      </div>
    );
  }

  const companies = (presence?.companies || []).filter((company) => !activeCompanyId || company.id === activeCompanyId);
  const hasPresence = presence !== null;
  const currencies = Array.from(new Set([
    'SRD',
    ...(overview?.monthly_payments || []).flatMap((month) => Object.keys(month.by_currency || {})),
    ...Object.keys(overview?.outstanding_by_currency || {}),
    ...Object.keys(overview?.total_received_by_currency || {}),
  ]));
  const onlineCompanies = companies.filter((c) => c.online);
  const offlineCompanies = companies.filter((c) => !c.online);
  const trialActive = companies.filter((c) => c.billing_status === 'trial');
  const trialExpiring = trialActive.filter((c) => {
    if (!c.trial_ends_at) return false;
    const end = new Date(c.trial_ends_at).getTime();
    const days = (end - Date.now()) / 86400000;
    return days >= 0 && days <= 3;
  });

  return (
    <div className="w-full min-w-0 space-y-4 sm:space-y-5" data-testid="saas-overview-page">
      <PageHeader
        title="Superadmin dashboard"
        subtitle="Inzicht in uw platform en prestaties"
        action={
          <div className="saas-dashboard-currency">
            <span className="saas-dashboard-period"><CalendarDays size={16} /> Deze maand</span>
            <select aria-label="Valuta dashboard" value={currency} onChange={(event) => setCurrency(event.target.value)}>
              {currencies.map((cur) => <option key={cur} value={cur}>{cur}</option>)}
            </select>
            <button onClick={load} disabled={refreshing} data-testid="saas-overview-refresh"
            className="h-10 w-10 sm:w-auto sm:px-4 rounded-xl bg-white border border-slate-200 hover:border-orange-300 text-sm font-bold text-slate-700 flex items-center justify-center gap-2 disabled:opacity-50"
            aria-label="Overzicht vernieuwen">
              <RefreshCw className={`w-4 h-4 ${refreshing ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">Vernieuwen</span>
            </button>
          </div>
        }
      />

      {activeCompanyId && (
        <p className="rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-600" data-testid="scope-global-overview-note">
          De platformtotalen op dit overzicht blijven alle bedrijven bevatten. De aanwezigheids- en proefperiode-overzichten tonen alleen de geselecteerde scope.
        </p>
      )}

      {err && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 px-4 py-3 rounded-xl bg-amber-50 border border-amber-200 text-sm text-amber-900" role="alert">
          <span>{err}</span>
          <button type="button" onClick={load} disabled={refreshing} data-testid="saas-overview-retry"
            className="shrink-0 rounded-lg bg-white px-3 py-1.5 text-xs font-bold text-amber-900 border border-amber-200 disabled:opacity-50">
            Opnieuw proberen
          </button>
        </div>
      )}

      <SaasDashboardPanels overview={overview} overviewReachable={overviewReachable} currency={currency} />

      {/* ===================================================================
          SaaS-specifieke live-widgets (blijven onder de KPI-rij staan)
          =================================================================== */}

      {/* Online bedrijven — live presence */}
      <section className="bg-white rounded-2xl border border-slate-100 shadow-[0_1px_4px_-2px_rgba(15,23,42,0.06)] overflow-hidden" data-testid="online-section">
        <div className="px-3 sm:px-5 py-3 sm:py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="relative flex h-3 w-3">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
              <span className="relative inline-flex rounded-full h-3 w-3 bg-emerald-500" />
            </span>
            <h2 className="font-extrabold text-sm sm:text-base text-slate-900">Nu online · {hasPresence ? onlineCompanies.length : '—'}</h2>
          </div>
          <p className="text-[11px] text-slate-400 font-mono">Drempel: 5 min</p>
        </div>
        {!hasPresence ? (
          <div className="px-5 py-10 text-center text-amber-700 text-sm" role="status">
        Online gegevens zijn niet beschikbaar. Vernieuw het overzicht om opnieuw te proberen.
          </div>
        ) : onlineCompanies.length === 0 ? (
          <div className="px-5 py-10 text-center text-slate-400 text-sm" data-testid="no-online">
            <WifiOff className="w-8 h-8 mx-auto mb-2 opacity-50" />
            Op dit moment is niemand online.
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {onlineCompanies.map((c) => (
              <div key={c.id} className="px-3 sm:px-5 py-3 flex items-center gap-2 sm:gap-3 min-w-0" data-testid={`online-row-${c.id}`}>
                <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 shrink-0" />
                <div className="flex-1 min-w-0">
                  <p className="font-bold text-slate-900 truncate">{c.name}</p>
                  <p className="text-xs text-slate-500 font-mono truncate">/{c.slug}</p>
                  <span className={`sm:hidden inline-flex mt-1 text-[9px] font-extrabold uppercase tracking-wider px-2 py-0.5 rounded-full ring-1 ring-inset ${STATUS_PILL[c.billing_status] || STATUS_PILL.active}`}>
                    {billingLabel(c)}
                  </span>
                </div>
                <div className="hidden sm:flex items-center gap-2 shrink-0">
                  <span className={`text-[10px] font-extrabold uppercase tracking-wider px-2 py-0.5 rounded-full ring-1 ring-inset ${STATUS_PILL[c.billing_status] || STATUS_PILL.active}`}>
                    {billingLabel(c)}
                  </span>
                  {c.active_users > 0 && (
                    <span className="text-[10px] font-bold text-slate-500">{c.active_users} user{c.active_users === 1 ? '' : 's'}</span>
                  )}
                </div>
                <p className="text-[10px] sm:text-[11px] text-slate-500 shrink-0 font-mono max-w-[5.5rem] sm:max-w-none truncate text-right">{fmtRelative(c.last_seen_at)}</p>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Trial verloopt bijna */}
      {trialExpiring.length > 0 && (
        <section className="bg-amber-50 rounded-2xl border-2 border-amber-200 overflow-hidden" data-testid="trial-expiring-section">
          <div className="px-3 sm:px-5 py-3 border-b border-amber-200 flex items-center gap-2">
            <Clock className="w-4 h-4 text-amber-700 shrink-0" />
            <h2 className="font-extrabold text-sm sm:text-base text-amber-900">Proefperiode verloopt binnen 3 dagen · {trialExpiring.length}</h2>
          </div>
          <div className="divide-y divide-amber-100">
            {trialExpiring.map((c) => {
              const end = new Date(c.trial_ends_at);
              const days = Math.ceil((end.getTime() - Date.now()) / 86400000);
              return (
                <div key={c.id} className="px-3 sm:px-5 py-3 flex items-center gap-3" data-testid={`trial-expiring-row-${c.id}`}>
                  <div className="flex-1 min-w-0">
                    <p className="font-bold text-slate-900 truncate">{c.name}</p>
                    <p className="text-xs text-slate-500 font-mono truncate">/{c.slug}</p>
                  </div>
                  <span className="text-[10px] font-extrabold uppercase tracking-wider px-2 py-0.5 rounded-full bg-amber-200 text-amber-900">
                    {days === 0 ? 'Vandaag' : `${days}d`}
                  </span>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Recent gezien (offline) */}
      <section className="bg-white rounded-2xl border border-slate-100 shadow-[0_1px_4px_-2px_rgba(15,23,42,0.06)] overflow-hidden" data-testid="offline-section">
        <div className="px-3 sm:px-5 py-3 sm:py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-1">
          <h2 className="font-extrabold text-sm sm:text-base text-slate-900">Recent gezien · {hasPresence ? offlineCompanies.length : '—'}</h2>
          <p className="text-[10px] sm:text-[11px] text-slate-400">gesorteerd op laatst actief</p>
        </div>
        {!hasPresence ? (
          <div className="px-5 py-8 text-center text-amber-700 text-sm" role="status">
            Activiteitsgegevens zijn niet beschikbaar.
          </div>
        ) : <div className="divide-y divide-slate-100">
          {offlineCompanies.slice(0, 10).map((c) => (
            <div key={c.id} className="px-3 sm:px-5 py-3 flex items-center gap-2 sm:gap-3 min-w-0" data-testid={`offline-row-${c.id}`}>
              <span className="w-2.5 h-2.5 rounded-full bg-slate-300 shrink-0" />
              <div className="flex-1 min-w-0">
                <p className="font-bold text-slate-900 truncate">{c.name}</p>
                <p className="text-xs text-slate-500 font-mono truncate">/{c.slug}</p>
                <span className={`sm:hidden inline-flex mt-1 text-[9px] font-extrabold uppercase tracking-wider px-1.5 py-0.5 rounded-full ring-1 ring-inset ${STATUS_PILL[c.billing_status] || STATUS_PILL.active}`}>
                  {billingLabel(c)}
                </span>
              </div>
              <span className={`hidden sm:inline-flex text-[9px] sm:text-[10px] font-extrabold uppercase tracking-wider px-1.5 sm:px-2 py-0.5 rounded-full ring-1 ring-inset ${STATUS_PILL[c.billing_status] || STATUS_PILL.active}`}>
                {billingLabel(c)}
              </span>
              <p className="text-[10px] sm:text-[11px] text-slate-500 shrink-0 font-mono w-20 sm:w-24 truncate text-right">{fmtRelative(c.last_seen_at)}</p>
            </div>
          ))}
          {offlineCompanies.length === 0 && (
            <div className="px-5 py-8 text-center text-slate-400 text-sm">Alle bedrijven zijn online! 🎉</div>
          )}
          {offlineCompanies.length > 10 && (
            <div className="px-5 py-3 text-center">
              <button
                onClick={() => window.dispatchEvent(new CustomEvent('saas-nav', { detail: 'companies' }))}
                className="text-sm font-bold text-orange-600 hover:text-orange-700 inline-flex items-center gap-1"
                data-testid="see-all-companies">
                Bekijk alle {companies.length} bedrijven <ArrowRight className="w-4 h-4" />
              </button>
            </div>
          )}
        </div>}
      </section>

    </div>
  );
}
