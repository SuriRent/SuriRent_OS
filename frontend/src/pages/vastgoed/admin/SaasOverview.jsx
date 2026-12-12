// Superadmin · SaaS Overzicht
// Platformstatistieken en proefperiodes; refresht elke 15 seconden.
// -----------------------------------------------------------------------------

import { useEffect, useState, useCallback, useRef } from 'react';
import {
  CalendarDays, Clock, RefreshCw, Loader2,
} from 'lucide-react';
import { api, formatError } from '../../../lib/api';
import SaasDashboardPanels from './SaasDashboardPanels';
import { useAuth } from '../../../lib/auth';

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
  const [uni5payHealth, setUni5payHealth] = useState(null);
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
      else failures.push(`Proefperiodegegevens: ${formatError(presenceResult.reason)}`);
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

  useEffect(() => {
    let active = true;
    let inFlight = false;
    const check = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const { data } = await api.get('/superadmin/uni5pay-health');
        if (active) setUni5payHealth(data);
      } catch {
        if (active) setUni5payHealth(null);
      } finally {
        inFlight = false;
      }
    };
    check();
    const timer = setInterval(check, 120000);
    return () => { active = false; clearInterval(timer); };
  }, []);

  if (loading && !overview && !presence) {
    return (
      <div className="py-20 flex items-center justify-center" data-testid="saas-overview-loading">
        <Loader2 className="w-8 h-8 text-orange-500 animate-spin" />
      </div>
    );
  }

  const companies = (presence?.companies || []).filter((company) => !activeCompanyId || company.id === activeCompanyId);
  const currencies = Array.from(new Set([
    'SRD',
    ...(overview?.monthly_payments || []).flatMap((month) => Object.keys(month.by_currency || {})),
    ...Object.keys(overview?.outstanding_by_currency || {}),
    ...Object.keys(overview?.total_received_by_currency || {}),
  ]));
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
          De platformtotalen op dit overzicht blijven alle bedrijven bevatten. Het proefperiode-overzicht toont alleen de geselecteerde scope.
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

      <SaasDashboardPanels overview={overview} overviewReachable={overviewReachable} currency={currency} uni5payHealth={uni5payHealth} />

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

    </div>
  );
}
