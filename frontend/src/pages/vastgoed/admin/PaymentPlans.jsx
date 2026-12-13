import { useContext, useEffect, useState, useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { FxRow, FxEmpty } from '../../../components/KioskFx';
import { ModalHostContext } from '../../../components/KeyboardSafeModal';
import KioskTablePagination, { KIOSK_TABLE_PAGE_SIZE } from '../../../components/KioskTablePagination';
import { UtilityCell, UtilityTable, utilityRowClass } from '../../../components/KioskUtilityDesktop';
import { useEmbedConfirm } from '../../../components/EmbedConfirm';
import { useDeepLink } from '../../../lib/deep-link';
import { Loader2, Plus, X, ArrowLeft, Check, Calendar, AlertCircle, CheckCircle2, XCircle, Clock, Trash2, FileText, Search, CalendarClock } from 'lucide-react';
import { api, formatError, fmtMoney, MONTHS_NL } from '../../../lib/api';
import { playApproveConfirm, playSwoosh, playErrorBuzz } from '../../../lib/tap-sounds';
import { useSWRConfig } from 'swr';
import { useApiSWR } from '../../../lib/swr';

// =====================================================================
// Top-level — list of payment plans + "Nieuwe regeling" knop
// =====================================================================
// Gebruik SWR-cache (gevuld door andere pagina's) en val terug op een verse call.
const cachedGet = (cache, key) => {
  const hit = cache.get(key)?.data;
  return hit ? Promise.resolve({ data: hit }) : api.get(key);
};

export default function PaymentPlans({ embedded = false, kioskLayout = false, onBack, desktopPopup = false, onDetailNavigationChange }) {
  const [statusFilter, setStatusFilter] = useState('active');
  const [creating, setCreating] = useState(false);
  const [detail, setDetail] = useState(null); // plan in detail-view
  const [fxQ, setFxQ] = useState('');
  const [tablePage, setTablePage] = useState(1);
  const [desktopViewport, setDesktopViewport] = useState(() => typeof window !== 'undefined' && window.innerWidth >= 768);
  const desktopKiosk = embedded && desktopPopup && desktopViewport && !kioskLayout;
  useEffect(() => {
    const update = () => setDesktopViewport(window.innerWidth >= 768);
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  useDeepLink('plan', (id) => {
    api.get(`/payment-plans/${id}`).then(({ data }) => setDetail(data)).catch(() => {});
  });

  // SWR — cache-hit bij navigatie; SSE-broadcast (globalMutate in
  // AdminDashboard) refresht dezelfde key automatisch bij mutaties
  // ergens anders. Geen polling meer.
  const swrKey = statusFilter && statusFilter !== 'all'
    ? `/payment-plans?status=${statusFilter}`
    : '/payment-plans';
  const { data: plansData, error: swrErr, isLoading: swrLoading, mutate: reloadPlans } = useApiSWR(swrKey);
  const plans = plansData || [];
  const loading = swrLoading && !plansData;
  const err = swrErr ? formatError(swrErr) : '';
  const load = useCallback(async () => { await reloadPlans(); }, [reloadPlans]);
  const closeDetail = useCallback(() => { setDetail(null); load(); }, [load]);
  useEffect(() => {
    if (!onDetailNavigationChange) return undefined;
    onDetailNavigationChange(desktopKiosk && detail ? closeDetail : null);
    return () => onDetailNavigationChange(null);
  }, [onDetailNavigationChange, desktopKiosk, detail, closeDetail]);

  // Open direct de detail-pagina wanneer we hier komen via een klik op de
  // REGELING-badge in Facturen. Twee triggers:
  //   1. URL query param `?planId=xxx` — wordt op mount uitgelezen. Werkt
  //      betrouwbaar ongeacht mount/unmount timing.
  //   2. `open-plan-detail` event — wanneer de pagina AL gemount is.
  useEffect(() => {
    let cancelled = false;
    const openPlan = async (planId) => {
      if (!planId || cancelled) return;
      try {
        const { data } = await api.get(`/payment-plans/${planId}`);
        if (!cancelled) setDetail(data);
      } catch { /* stil falen — user blijft op de lijst */ }
    };
    // 1) Lees planId uit URL (éénmalig bij mount), verwijder daarna zodat
    // een refresh geen dubbele opening geeft.
    try {
      const params = new URLSearchParams(window.location.search);
      const pid = params.get('planId');
      if (pid) {
        openPlan(pid);
        params.delete('planId');
        const newSearch = params.toString();
        const newUrl = `${window.location.pathname}${newSearch ? `?${newSearch}` : ''}`;
        window.history.replaceState({}, '', newUrl);
      }
    } catch { /* noop */ }
    // 2) Live event handler
    const handler = (e) => openPlan(e?.detail?.planId);
    window.addEventListener('open-plan-detail', handler);
    const onNew = () => { setDetail(null); setCreating(true); };
    window.addEventListener('kiosk-plan-new', onNew);
    return () => {
      cancelled = true;
      window.removeEventListener('open-plan-detail', handler);
      window.removeEventListener('kiosk-plan-new', onNew);
    };
  }, []);

  if (detail) {
    if (kioskLayout) {
      return (
        <div className="h-full w-full bg-[#FF5C00] flex flex-col pt-[max(var(--kiosk-sat),12px)] md:pt-0"
          style={{ paddingLeft: '1.5vw', paddingRight: '1.5vw' }} data-testid="kiosk-plan-detail">
          <div className="flex-1 min-h-0 overflow-y-auto py-3">
            <div className="mx-auto flex min-h-full max-w-7xl flex-col gap-3">
              <PlanDetail kioskLayout planId={detail.id} initial={detail}
                onBack={closeDetail} />
            </div>
          </div>
        </div>
      );
    }
    return <PlanDetail embedded={embedded} desktopPopup={desktopKiosk} planId={detail.id} initial={detail} onBack={closeDetail}
      showBackButton={!desktopKiosk || !onDetailNavigationChange} />;
  }

  if (desktopKiosk) {
    const n = fxQ.trim().toLowerCase();
    const rows = plans.filter((p) => !n || `${p.tenant_name || ''} ${p.apartment_number || ''}`.toLowerCase().includes(n));
    const currentPage = Math.min(tablePage, Math.max(1, Math.ceil(rows.length / KIOSK_TABLE_PAGE_SIZE)));
    const pageRows = rows.slice((currentPage - 1) * KIOSK_TABLE_PAGE_SIZE, currentPage * KIOSK_TABLE_PAGE_SIZE);
    const statuses = {
      active: ['Actief', 'bg-orange-50 text-orange-700'],
      completed: ['Voltooid', 'bg-emerald-50 text-emerald-700'],
      cancelled: ['Geannuleerd', 'bg-slate-100 text-slate-600'],
    };
    return (
      <section className="space-y-4" data-testid="payment-plans-page">
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex min-h-14 min-w-0 basis-full flex-1 items-center rounded-xl border border-slate-200 bg-slate-50 px-3 focus-within:border-[#FF5C00] md:min-w-[220px] md:basis-auto">
            <Search className="h-5 w-5 shrink-0 text-slate-400" aria-hidden="true" />
            <input value={fxQ} onChange={(event) => { setFxQ(event.target.value); setTablePage(1); }}
              aria-label="Zoek huurder of appartement" placeholder="Zoek huurder of appartement…" data-testid="plan-search"
              className="min-w-0 flex-1 !border-0 !bg-transparent !px-3 text-sm outline-none !shadow-none" />
            {fxQ && <button type="button" onClick={() => { setFxQ(''); setTablePage(1); }} aria-label="Zoekopdracht wissen"
              className="flex h-11 w-11 shrink-0 items-center justify-center"><X className="h-4 w-4 text-slate-400" /></button>}
          </label>
          <button type="button" onClick={() => setCreating(true)} data-testid="plan-new-btn"
            className="inline-flex min-h-12 items-center justify-center gap-2 rounded-2xl bg-[#FF5C00] px-4 text-sm font-black text-white hover:bg-[#E05200]">
            <Plus className="h-4 w-4" /> Nieuwe regeling
          </button>
        </div>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Filter betalingsregelingen" data-testid="plan-filter-bar">
          {[['active', 'Actief'], ['completed', 'Voltooid'], ['cancelled', 'Geannuleerd'], ['all', 'Alles']].map(([value, label]) => (
            <button key={value} type="button" onClick={() => { setStatusFilter(value); setTablePage(1); }}
              data-testid={`plan-filter-${value}`} aria-pressed={statusFilter === value}
              className={`min-h-12 rounded-xl px-4 text-sm font-bold transition ${statusFilter === value ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>
              {label}
            </button>
          ))}
        </div>
        {err && <p role="alert" className="rounded-xl bg-red-50 p-3 font-semibold text-red-700" data-testid="plan-error">{err}</p>}
        {loading ? <div className="flex justify-center py-10"><Loader2 className="h-6 w-6 animate-spin text-[#FF5C00]" /></div>
          : err && !plansData ? null : (
            <>
              <UtilityTable testId="kiosk-plans-table">
                <thead className="hidden bg-slate-100 text-sm font-bold text-slate-700 md:table-header-group"><tr>
                  <th scope="col" className="w-[15%] border-r border-slate-200 px-3 py-4">Appartement</th>
                  <th scope="col" className="w-[20%] border-r border-slate-200 px-3 py-4">Huurder</th>
                  <th scope="col" className="w-[12%] border-r border-slate-200 px-3 py-4">Termijnen</th>
                  <th scope="col" className="w-[20%] border-r border-slate-200 px-3 py-4">Betaald / totaal</th>
                  <th scope="col" className="w-[13%] border-r border-slate-200 px-3 py-4">Resterend</th>
                  <th scope="col" className="w-[12%] border-r border-slate-200 px-3 py-4">Status</th>
                  <th scope="col" className="w-[8%] px-3 py-4">Actie</th>
                </tr></thead>
                <tbody className="block md:table-row-group">{pageRows.map((plan) => {
                  const [label, style] = statuses[plan.status] || [plan.status, 'bg-slate-100 text-slate-600'];
                  const overdue = plan.status === 'active' && plan.overdue_count > 0;
                  return <tr key={plan.id} className={utilityRowClass} data-testid={`plan-row-${plan.id}`}>
                    <UtilityCell label="Appartement" className="font-bold">{plan.apartment_number || 'Geen appartement'}</UtilityCell>
                    <UtilityCell label="Huurder">{plan.tenant_name || 'Onbekende huurder'}</UtilityCell>
                    <UtilityCell label="Termijnen">{plan.installments.length}</UtilityCell>
                    <UtilityCell label="Betaald / totaal">{fmtMoney(plan.paid_amount, plan.currency)} / {fmtMoney(plan.total_amount, plan.currency)}</UtilityCell>
                    <UtilityCell label="Resterend">{fmtMoney(plan.remaining_amount, plan.currency)}</UtilityCell>
                    <UtilityCell label="Status"><span className={`inline-flex rounded-full px-2 py-1 text-xs font-bold ${overdue ? 'bg-red-100 text-red-700' : style}`}>{overdue ? `${plan.overdue_count} achterstallig` : label}</span></UtilityCell>
                    <UtilityCell label="Actie" className="md:border-r-0">
                      <button type="button" onClick={() => setDetail(plan)} aria-label={`Bekijk regeling van ${plan.tenant_name || 'onbekende huurder'}`}
                        className="inline-flex min-h-11 items-center justify-center rounded-lg border border-orange-200 bg-white px-3 text-sm font-bold text-[#FF5C00] hover:bg-orange-50">Bekijk</button>
                    </UtilityCell>
                  </tr>;
                })}</tbody>
              </UtilityTable>
              {!rows.length && <p className="rounded-2xl bg-slate-50 py-12 text-center text-sm font-semibold text-slate-500" data-testid="plans-empty">Geen betalingsregelingen gevonden.</p>}
              <KioskTablePagination count={rows.length} page={currentPage} setPage={setTablePage} unit="regelingen" label="Pagina's betalingsregelingen" />
            </>
          )}
        {creating && <CreatePlanSheet popup onClose={() => setCreating(false)} onCreated={(p) => { setCreating(false); setDetail(p); load(); }} />}
      </section>
    );
  }

  if (embedded) {
    const n = fxQ.trim().toLowerCase();
    const rows = plans.filter((p) => !n || `${p.tenant_name || ''} ${p.apartment_number || ''}`.toLowerCase().includes(n));
    const ST = { active: ['Actief', 'orange'], completed: ['Voltooid', 'green'], cancelled: ['Geannuleerd', 'slate'] };
    const statusTabs = [
      { v: 'active', label: 'Actief' },
      { v: 'completed', label: 'Voltooid' },
      { v: 'cancelled', label: 'Geannuleerd' },
      { v: 'all', label: 'Alles' },
    ];
    return (
      <div className="space-y-4" data-testid="payment-plans-page">
        <section className="space-y-3 rounded-3xl border border-slate-100 bg-white p-3 shadow-[0_8px_22px_-14px_rgba(15,23,42,0.28)]"
          data-testid="plan-list-panel">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <h2 className="font-black tracking-tight text-slate-900">Betalingsregelingen</h2>
              <p className="text-sm text-slate-500">Zoek en filter regelingen</p>
            </div>
            <span className="shrink-0 rounded-full bg-orange-50 px-3 py-1.5 text-xs font-bold text-[#FF5C00]"
              data-testid="plan-list-count">{rows.length} {rows.length === 1 ? 'regeling' : 'regelingen'}</span>
          </div>
          <div className="flex gap-1.5 overflow-x-auto pb-0.5" data-testid="plan-filter-bar">
            {statusTabs.map(({ v, label }) => (
              <button key={v} type="button" onClick={() => setStatusFilter(v)}
                data-testid={`plan-filter-${v}`}
                className={`shrink-0 rounded-full px-3 py-2 text-xs font-bold transition ${
                  statusFilter === v ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}>
                {label}
                {statusFilter === v && !loading && <span className="ml-1.5 opacity-80">{plans.length}</span>}
              </button>
            ))}
          </div>
          <div className="apt-search-field flex h-12 min-w-0 items-center rounded-2xl border bg-slate-50 px-3 transition focus-within:border-orange-300 focus-within:bg-white focus-within:ring-2 focus-within:ring-orange-100">
            <Search aria-hidden="true" className="h-5 w-5 shrink-0 text-slate-400" />
            <input value={fxQ} onChange={(e) => setFxQ(e.target.value)} placeholder="Zoek huurder of appartement…"
              data-testid="plan-search" aria-label="Zoek huurder of appartement"
              className="apt-search-input h-full min-w-0 flex-1 px-3 text-sm text-slate-800 outline-none placeholder:text-slate-400" />
            {fxQ && <button type="button" onClick={() => setFxQ('')} aria-label="Zoekopdracht wissen"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-400 hover:bg-slate-100 hover:text-slate-700">
              <X className="h-4 w-4" />
            </button>}
          </div>
          {err && <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm font-semibold text-red-700" data-testid="plan-error">{err}</div>}
          {loading ? <div className="flex justify-center py-10"><Loader2 className="h-6 w-6 animate-spin text-[#FF5C00]" /></div>
            : rows.length === 0 ? <FxEmpty text="Geen betalingsregelingen gevonden." testId="plans-empty" />
            : (
              <div className="space-y-2">
                {rows.map((p) => {
                  const [l, tone] = ST[p.status] || [p.status, 'slate'];
                  return <FxRow key={p.id} testId={`plan-row-${p.id}`} tenantId={p.tenant_id} onClick={() => setDetail(p)}
                    title={p.apartment_number || 'Geen appartement'}
                    sub={`${p.tenant_name || 'Onbekende huurder'} · ${p.installments.length} termijnen`}
                    meta={`${fmtMoney(p.paid_amount, p.currency)} van ${fmtMoney(p.total_amount, p.currency)} betaald${p.overdue_count > 0 ? ` · ${p.overdue_count} achterstallig` : ''}`}
                    amount={fmtMoney(p.remaining_amount, p.currency)} status={p.overdue_count > 0 && p.status === 'active' ? `${p.overdue_count} achter` : l}
                    tone={p.overdue_count > 0 && p.status === 'active' ? 'red' : tone} />;
                })}
              </div>
            )}
        </section>
        {creating && <CreatePlanSheet onClose={() => setCreating(false)} onCreated={(p) => { setCreating(false); setDetail(p); load(); }} />}
      </div>
    );
  }

  if (kioskLayout) {
    const n = fxQ.trim().toLowerCase();
    const rows = plans.filter((p) => !n || `${p.tenant_name || ''} ${p.apartment_number || ''}`.toLowerCase().includes(n));
    const remaining = plans.reduce((sum, p) => sum + Number(p.remaining_amount || 0), 0);
    const overdue = plans.reduce((sum, p) => sum + Number(p.overdue_count || 0), 0);
    return (
      <div className="h-full w-full bg-[#FF5C00] flex flex-col pt-[max(var(--kiosk-sat),12px)] md:pt-0"
        style={{ paddingLeft: '1.5vw', paddingRight: '1.5vw' }} data-testid="kiosk-payment-plans">
        <div className="kiosk-chrome md:hidden flex items-center justify-between gap-2 px-1 sm:px-2 py-2 shrink-0">
          {onBack ? (
            <button onClick={onBack} data-testid="plans-panel-back"
              className="flex items-center gap-1.5 text-white font-bold bg-white/20 backdrop-blur-sm rounded-lg px-3 py-1.5 active:scale-95 transition">
              <ArrowLeft className="w-4 h-4" /> <span className="text-xs">Terug</span>
            </button>
          ) : <span />}
          <div className="text-right text-white">
            <p className="text-sm font-semibold">Betalingsregelingen</p>
            <p className="text-[10px] opacity-70">Regelingenbeheer</p>
          </div>
        </div>

        <div className="flex-1 min-h-0 flex flex-col md:flex-row gap-2 sm:gap-3 pb-3 md:pt-3 overflow-hidden">
          <section className="kiosk-admin-summary bg-white rounded-2xl md:flex-[2] md:order-2 flex flex-col p-2.5 sm:p-6 shrink-0 md:shrink md:overflow-y-auto"
            data-testid="plans-summary">
            <div className="kiosk-admin-summary-heading row-label-value items-center mb-2 sm:mb-4">
              <h2 className="text-base sm:text-2xl font-black text-slate-900 tracking-tight">Betalingsregelingen</h2>
              <Calendar className="h-4 w-4 sm:h-5 sm:w-5 text-[#FF5C00]" />
            </div>
            <div className="kiosk-plans-stats">
              <div className="rounded-2xl bg-orange-50 p-2.5 sm:p-4">
                <p className="text-[11px] font-semibold text-slate-500 sm:text-sm">Totaal resterend</p>
                <p className="mt-0.5 break-words text-base font-black text-slate-900 tabular-nums sm:mt-1 sm:text-2xl"
                  data-testid="plans-remaining-total">{fmtMoney(remaining, plans[0]?.currency)}</p>
              </div>
              <div className="kiosk-plans-secondary-stats grid grid-cols-2 gap-1.5 mt-1.5 sm:mt-3 sm:gap-3">
                <div className="rounded-2xl bg-slate-50 p-2 sm:p-4">
                  <p className="text-[10px] font-bold text-slate-500 sm:text-xs">Regelingen</p>
                  <p className="mt-0.5 text-lg font-black text-slate-900 sm:mt-1 sm:text-2xl" data-testid="plans-count">{plans.length}</p>
                </div>
                <div className="rounded-2xl bg-amber-50 p-2 sm:p-4">
                  <p className="text-[10px] font-bold text-amber-700 sm:text-xs">Achterstallig</p>
                  <p className="mt-0.5 text-lg font-black text-amber-800 sm:mt-1 sm:text-2xl" data-testid="plans-overdue-count">{overdue}</p>
                </div>
              </div>
            </div>
            <button onClick={() => setCreating(true)} data-testid="plan-new-btn"
              className="kiosk-admin-summary-action mt-2 w-full min-h-10 rounded-xl bg-[#FF5C00] hover:bg-[#E05200] text-white font-black text-xs inline-flex items-center justify-center gap-1.5 shadow-[0_10px_25px_-5px_rgba(255,92,0,0.5)] active:scale-[0.98] transition sm:mt-4 sm:min-h-14 sm:rounded-2xl sm:gap-2 sm:text-base">
              <Plus className="h-4 w-4 sm:h-5 sm:w-5" /> Nieuwe regeling
            </button>
            {onBack && (
              <button type="button" onClick={onBack} data-testid="plans-panel-back-desktop"
                className="mt-3 hidden min-h-11 w-full items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white text-sm font-bold text-slate-700 hover:bg-slate-50 md:inline-flex">
                <ArrowLeft className="h-4 w-4" /> Terug
              </button>
            )}
          </section>

          <section className="kiosk-admin-list flex-1 min-h-0 bg-white rounded-2xl md:flex-[3] md:order-1 flex flex-col p-2.5 sm:p-5 min-w-0 overflow-hidden"
            data-testid="plans-recent">
            <div className="row-label-value items-center mb-2 sm:mb-3">
              <h3 className="text-sm sm:text-lg font-black text-slate-900 tracking-tight">Regelingen</h3>
              <span className="text-xs font-bold text-slate-500 bg-slate-100 rounded-xl px-2.5 py-1">
                {rows.length} regelingen
              </span>
            </div>
            <button type="button" onClick={() => setCreating(true)} data-testid="plan-new-btn-mobile"
              className="kiosk-admin-mobile-action mb-2 w-full items-center justify-center gap-2 rounded-xl bg-[#FF5C00] px-3 py-2.5 font-black text-white">
              <Plus className="h-4 w-4" /> Nieuwe regeling
            </button>
            <div className="flex gap-1.5 mb-2 overflow-x-auto sm:mb-3" data-testid="plan-filter-bar">
              {[
                { v: 'active', l: 'Actief' }, { v: 'completed', l: 'Voltooid' },
                { v: 'cancelled', l: 'Geannuleerd' }, { v: 'all', l: 'Alles' },
              ].map((f) => (
                <button key={f.v} type="button" onClick={() => setStatusFilter(f.v)}
                  data-testid={`plan-filter-${f.v}`}
                  className={`shrink-0 h-7 px-2.5 rounded-full text-[11px] font-bold transition-colors sm:h-8 sm:px-3 sm:text-xs ${
                    statusFilter === f.v ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}>{f.l}</button>
              ))}
            </div>
            <div className="relative mb-2 sm:mb-3">
              <Search className="absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
              <input value={fxQ} onChange={(e) => setFxQ(e.target.value)}
                placeholder="Zoek huurder of appartement…" data-testid="plan-search"
                className="h-9 w-full rounded-xl border border-slate-200 bg-white pl-11 pr-4 text-xs outline-none focus:border-[#FF5C00] sm:h-11 sm:text-sm" />
            </div>
            {err && <div className="rounded-xl text-sm font-semibold px-4 py-3 mb-2 bg-red-50 border border-red-200 text-red-700" data-testid="plan-error">{err}</div>}
            {loading ? (
              <div className="flex-1 rounded-2xl border border-slate-100 bg-white p-10 text-center">
                <Loader2 className="mx-auto h-7 w-7 animate-spin text-[#FF5C00]" />
              </div>
            ) : rows.length === 0 ? (
              <div className="flex-1 rounded-2xl border border-slate-100 bg-white p-8 text-center" data-testid="plans-empty">
                <Calendar className="mx-auto mb-2 h-9 w-9 text-orange-300" />
                <p className="text-sm font-semibold text-slate-500">Geen betalingsregelingen gevonden.</p>
              </div>
            ) : (
              <div className="flex-1 min-h-0 space-y-1.5 overflow-y-auto -mx-1 px-1 pb-14 sm:space-y-2 md:pb-0">
                {rows.map((p) => <PlanRow key={p.id} plan={p} onClick={() => setDetail(p)} />)}
              </div>
            )}
          </section>
        </div>
        {creating && <CreatePlanSheet onClose={() => setCreating(false)} onCreated={(p) => { setCreating(false); setDetail(p); load(); }} />}
      </div>
    );
  }

  return (
    <div className={`space-y-4 ${embedded ? '' : 'pb-24 sm:pb-6'}`} data-testid="payment-plans-page">
      <div className={`${embedded ? 'hidden' : 'flex'} items-center justify-between gap-3 flex-nowrap`}>
        <div className="min-w-0 flex-1">
          <h1 className="text-2xl sm:text-3xl font-black text-slate-900 truncate">Betalingsregelingen</h1>
          <p className="text-sm text-slate-500 mt-0.5 truncate">Maandelijkse of aangepaste termijn-plannen voor huurders met achterstand.</p>
        </div>
        <button onClick={() => setCreating(true)} data-testid="plan-new-btn"
          className="shrink-0 inline-flex items-center justify-center gap-2 px-3 sm:px-5 py-2.5 sm:py-3 bg-[#FF5C00] hover:bg-[#E05200] text-white font-bold rounded-2xl text-sm shadow-[0_10px_25px_-5px_rgba(255,92,0,0.5)]">
          <Plus className="w-4 h-4" />
          <span className="hidden sm:inline">Nieuwe regeling</span>
          <span className="sm:hidden">Nieuw</span>
        </button>
      </div>

      <div className="flex items-center gap-2 flex-wrap" data-testid="plan-filter-bar">
        {[
          { v: 'active', l: 'Actief' },
          { v: 'completed', l: 'Voltooid' },
          { v: 'cancelled', l: 'Geannuleerd' },
          { v: 'all', l: 'Alles' },
        ].map((f) => (
          <button key={f.v} onClick={() => setStatusFilter(f.v)}
            data-testid={`plan-filter-${f.v}`}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold ${
              statusFilter === f.v
                ? 'bg-[#FF5C00] text-white'
                : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
            }`}>
            {f.l}
          </button>
        ))}
      </div>

      {err && <div className="bg-red-50 border border-red-200 text-red-700 rounded-xl p-3 text-sm" data-testid="plan-error">{err}</div>}
      {loading && <Loader2 className="w-8 h-8 animate-spin text-orange-500 mx-auto my-10" />}

      {!loading && plans.length === 0 && (
        <div className="bg-white rounded-2xl p-8 text-center shadow-sm" data-testid="plans-empty">
          <Calendar className="w-12 h-12 mx-auto text-slate-300 mb-2" />
          <p className="text-slate-500">Nog geen betalingsregelingen.</p>
        </div>
      )}

      {!loading && plans.length > 0 && (
        <div className="space-y-2">
          {plans.map((p) => <PlanRow key={p.id} plan={p} onClick={() => setDetail(p)} />)}
        </div>
      )}

      {creating && <CreatePlanSheet onClose={() => setCreating(false)} onCreated={(p) => { setCreating(false); setDetail(p); load(); }} />}
    </div>
  );
}

function PlanRow({ plan, onClick }) {
  const pct = plan.total_amount > 0 ? Math.round((plan.paid_amount / plan.total_amount) * 100) : 0;
  const statusBadge = {
    active: { l: 'Actief', cls: 'bg-orange-100 text-orange-700' },
    completed: { l: 'Voltooid', cls: 'bg-emerald-100 text-emerald-700' },
    cancelled: { l: 'Geannuleerd', cls: 'bg-slate-200 text-slate-600' },
  }[plan.status] || { l: plan.status, cls: 'bg-slate-100 text-slate-600' };
  return (
    <button onClick={onClick} data-testid={`plan-row-${plan.id}`}
      className="kiosk-finance-row w-full text-left bg-white hover:bg-slate-50 active:bg-slate-100 rounded-2xl shadow-sm p-2.5 sm:p-4 flex items-center gap-2 sm:gap-3 border border-slate-100">
      <div className="w-9 h-9 sm:w-11 sm:h-11 rounded-xl bg-orange-50 text-[#FF5C00] flex items-center justify-center shrink-0">
        <Calendar className="h-4 w-4 sm:h-5 sm:w-5" />
      </div>
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 flex-wrap">
          <p className="font-black text-slate-900 truncate">{plan.apartment_number || 'Geen appartement'}</p>
          <span className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded ${statusBadge.cls}`}>{statusBadge.l}</span>
          {plan.overdue_count > 0 && (
            <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded bg-red-100 text-red-700">
              {plan.overdue_count} achterstallig
            </span>
          )}
        </div>
        <p className="text-xs text-slate-500 mt-0.5">
          {plan.tenant_name || 'Onbekende huurder'} · {plan.installments.length} termijnen · {fmtMoney(plan.paid_amount, plan.currency)} / {fmtMoney(plan.total_amount, plan.currency)}
        </p>
        <div className="mt-1.5 sm:mt-2 h-1.5 bg-slate-100 rounded-full overflow-hidden">
          <div className="h-full bg-[#FF5C00]" style={{ width: `${pct}%` }} />
        </div>
      </div>
      <div className="kiosk-finance-row-value text-right shrink-0">
        <p className="text-xs sm:text-base font-black text-slate-900">{fmtMoney(plan.remaining_amount, plan.currency)}</p>
        <p className="text-[10px] text-slate-400">resterend</p>
      </div>
    </button>
  );
}

// =====================================================================
// Create plan — bottom sheet: kies huurder, totaal, # termijnen, freq
// =====================================================================
function CreatePlanSheet({ onClose, onCreated, popup = false }) {
  const hosted = !!useContext(ModalHostContext) && !popup;
  useEffect(() => { playSwoosh(); }, []);
  const [tenants, setTenants] = useState([]);
  const [tenantId, setTenantId] = useState('');
  const [openInvoices, setOpenInvoices] = useState([]);
  const [selectedInvIds, setSelectedInvIds] = useState(new Set());
  const [currency, setCurrency] = useState('SRD');
  const [numInstallments, setNumInstallments] = useState(3);
  const [startDate, setStartDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [frequency, setFrequency] = useState('monthly');
  const [customMode, setCustomMode] = useState(false);
  const [customRows, setCustomRows] = useState([]);
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  // Load tenants once (SWR-cache als die er al is)
  const { cache } = useSWRConfig();
  useEffect(() => {
    cachedGet(cache, '/tenants').then((r) => setTenants((r.data || []).filter((t) => t.apartment_id))).catch(() => {});
  }, []);

  // Wanneer huurder verandert → laad zijn openstaande facturen.
  // NB: /api/invoices accepteert géén query params → we filteren client-side
  // op tenant_id + status én remaining_amount > 0 (dus partieel-betaalde
  // facturen tellen mee voor het RESTBEDRAG, niet het volledige bedrag).
  useEffect(() => {
    if (!tenantId) { setOpenInvoices([]); setSelectedInvIds(new Set()); return; }
    api.get('/invoices')
      .then((r) => {
        const all = r.data || [];
        const openOnly = all.filter((inv) => {
          if (inv.tenant_id !== tenantId) return false;
          const st = (inv.status || '').toLowerCase();
          if (st === 'paid' || st === 'cancelled') return false;
          // remaining_amount is verrijkt door _enrich_invoice; fallback op
          // amount - paid_amount voor legacy responses.
          const remaining = Number(
            inv.remaining_amount != null
              ? inv.remaining_amount
              : Math.max(0, Number(inv.amount || 0) - Number(inv.paid_amount || 0)),
          );
          return remaining > 0.005;
        });
        setOpenInvoices(openOnly);
        setSelectedInvIds(new Set(openOnly.map((x) => x.id)));
        if (openOnly[0]?.currency) setCurrency(openOnly[0].currency);
      })
      .catch(() => setOpenInvoices([]));
  }, [tenantId]);

  const selectedInvoices = useMemo(() =>
    openInvoices.filter((inv) => selectedInvIds.has(inv.id)),
    [openInvoices, selectedInvIds]);

  // Sommeer op REMAINING (restbedrag) i.p.v. amount zodat een partieel
  // betaalde factuur alleen zijn openstaande deel bijdraagt aan het plan.
  const totalFromInvoices = useMemo(() =>
    selectedInvoices.reduce((s, inv) => {
      const remaining = Number(
        inv.remaining_amount != null
          ? inv.remaining_amount
          : Math.max(0, Number(inv.amount || 0) - Number(inv.paid_amount || 0)),
      );
      return s + remaining;
    }, 0),
    [selectedInvoices]);

  const submit = async () => {
    if (!tenantId) { setErr('Kies een huurder'); playErrorBuzz(); return; }
    if (totalFromInvoices <= 0) { setErr('Selecteer minstens 1 factuur'); playErrorBuzz(); return; }
    setBusy(true); setErr('');
    try {
      const payload = {
        tenant_id: tenantId,
        invoice_ids: [...selectedInvIds],
        total_amount: totalFromInvoices,
        currency,
        notes,
      };
      if (customMode) {
        if (customRows.length < 2) throw new Error('Minimaal 2 termijnen vereist');
        payload.installments = customRows.map((r, i) => ({ sequence: i + 1, due_date: r.due_date, amount: Number(r.amount) }));
        // Backend valideert dat som == total
      } else {
        payload.num_installments = numInstallments;
        payload.start_date = startDate;
        payload.frequency = frequency;
      }
      const { data } = await api.post('/payment-plans', payload);
      playApproveConfirm();
      onCreated(data);
    } catch (e) { setErr(formatError(e, e.message)); playErrorBuzz(); }
    finally { setBusy(false); }
  };

  // Custom rows initialiseren bij switch + bij totaal/freq verandering opnieuw genereren.
  // Elke row krijgt een stabiel _rid zodat React keys niet met index werken —
  // voorkomt input-focus verlies of foute waarden na toevoegen/verwijderen.
  useEffect(() => {
    if (!customMode) return;
    if (customRows.length === 0) {
      const rows = [];
      const start = new Date(startDate);
      const per = totalFromInvoices > 0 ? Math.round((totalFromInvoices / numInstallments) * 100) / 100 : 0;
      let running = 0;
      for (let i = 0; i < numInstallments; i++) {
        const d = new Date(start.getFullYear(), start.getMonth() + i, start.getDate());
        const amt = i === numInstallments - 1 ? Math.round((totalFromInvoices - running) * 100) / 100 : per;
        running += per;
        rows.push({ _rid: `row-${Date.now()}-${i}`, due_date: d.toISOString().slice(0, 10), amount: amt });
      }
      setCustomRows(rows);
    }
    // eslint-disable-next-line
  }, [customMode]);

  const sheet = (
    <div className={hosted ? 'kiosk-standard-form absolute inset-0 z-[60] bg-white !m-0' : `fixed inset-0 ${popup ? 'z-[9999]' : 'z-[100]'} bg-black/50 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4`}
      data-testid="create-plan-sheet" onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()}
        className={hosted ? 'w-full h-full bg-white overflow-y-auto' : 'w-full sm:max-w-2xl bg-white rounded-t-3xl sm:rounded-3xl shadow-2xl max-h-[92vh] overflow-y-auto'}
        style={{ paddingBottom: 'max(env(safe-area-inset-bottom, 24px), 24px)' }}>
        <div className="p-5 sm:p-6">
          <div className="flex items-center justify-between gap-3 mb-5">
            <div className="flex min-w-0 items-center gap-3">
              <div className="w-14 h-14 shrink-0 rounded-2xl bg-orange-100 flex items-center justify-center">
                <CalendarClock className="w-7 h-7 text-orange-600" strokeWidth={2.5} />
              </div>
              <div className="min-w-0">
                <h2 className="text-xl font-black leading-tight text-slate-900">Nieuwe betalingsregeling</h2>
                <p className="mt-1 text-sm leading-tight text-slate-500">Kies de facturen en stel termijnen in</p>
              </div>
            </div>
            <button onClick={onClose} aria-label="Sluiten"
              className="w-14 h-14 shrink-0 rounded-2xl bg-slate-100 hover:bg-slate-200 flex items-center justify-center">
              <X className="w-7 h-7 text-slate-700" />
            </button>
          </div>

          {/* Huurder selectie */}
          <div className="space-y-3">
            <div>
              <label className="block text-[11px] font-black uppercase tracking-widest text-slate-500 mb-1">Huurder</label>
              <select value={tenantId} onChange={(e) => setTenantId(e.target.value)}
                data-testid="plan-tenant-select"
                className="w-full px-3 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm focus:ring-2 focus:ring-[#FF5C00] focus:outline-none">
                <option value="">— Kies huurder —</option>
                {[...tenants]
                  .sort((a, b) => (a.apartment_number || '').localeCompare(b.apartment_number || '', 'nl', { numeric: true, sensitivity: 'base' }))
                  .map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.apartment_number ? `${t.apartment_number} — ${t.name}` : t.name}
                    </option>
                  ))}
              </select>
            </div>

            {tenantId && openInvoices.length > 0 && (
              <div>
                <label className="block text-[11px] font-black uppercase tracking-widest text-slate-500 mb-1">Openstaande facturen</label>
                <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
                  {openInvoices.map((inv) => {
                    const sel = selectedInvIds.has(inv.id);
                    const remaining = Number(
                      inv.remaining_amount != null
                        ? inv.remaining_amount
                        : Math.max(0, Number(inv.amount || 0) - Number(inv.paid_amount || 0)),
                    );
                    const partial = Number(inv.paid_amount || 0) > 0;
                    return (
                      <button key={inv.id} type="button" data-testid={`plan-inv-${inv.id}`}
                        onClick={() => {
                          const next = new Set(selectedInvIds);
                          if (sel) next.delete(inv.id); else next.add(inv.id);
                          setSelectedInvIds(next);
                        }}
                        className={`w-full flex items-center justify-between px-3 py-2 rounded-lg border-2 text-sm transition ${
                          sel ? 'bg-orange-50 border-orange-300' : 'bg-white border-slate-200 hover:border-orange-200'
                        }`}>
                        <div className="flex items-center gap-2">
                          <div className={`w-5 h-5 rounded border-2 flex items-center justify-center ${sel ? 'bg-orange-500 border-orange-500' : 'border-slate-300'}`}>
                            {sel && <Check className="w-3.5 h-3.5 text-white" strokeWidth={3} />}
                          </div>
                          <span className="font-bold text-slate-800">
                            {inv.invoice_number || `${MONTHS_NL[(inv.period_month || 1) - 1]} ${inv.period_year || ''}`}
                          </span>
                          {partial && (
                            <span className="text-[10px] font-bold text-amber-700 bg-amber-100 px-1.5 py-0.5 rounded" title={`Al voldaan: ${fmtMoney(inv.paid_amount, inv.currency)}`}>
                              partieel
                            </span>
                          )}
                        </div>
                        <span className="font-extrabold text-slate-900">{fmtMoney(remaining, inv.currency)}</span>
                      </button>
                    );
                  })}
                </div>
                <p className="text-xs text-slate-500 mt-2">
                  Totaal geselecteerd: <b className="text-slate-900">{fmtMoney(totalFromInvoices, currency)}</b>
                </p>
              </div>
            )}

            {tenantId && openInvoices.length === 0 && (
              <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3 text-sm text-emerald-700">
                Deze huurder heeft geen openstaande facturen.
              </div>
            )}

            {/* Frequentie + #termijnen */}
            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span className="block text-[11px] font-black uppercase tracking-widest text-slate-500 mb-1">Frequentie</span>
                <div className="flex gap-1">
                  {[{ v: 'monthly', l: 'Maandelijks' }, { v: 'custom', l: 'Custom' }].map((f) => (
                    <button key={f.v} type="button" onClick={() => { setFrequency(f.v); setCustomMode(f.v === 'custom'); }}
                      data-testid={`plan-freq-${f.v}`}
                      className={`flex-1 px-3 py-2 rounded-lg text-xs font-bold ${
                        frequency === f.v ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-700'
                      }`}>{f.l}</button>
                  ))}
                </div>
              </label>
              <label className="block">
                <span className="block text-[11px] font-black uppercase tracking-widest text-slate-500 mb-1">Aantal termijnen</span>
                <input type="number" value={numInstallments} min={2} max={36}
                  onChange={(e) => setNumInstallments(parseInt(e.target.value) || 2)}
                  disabled={customMode}
                  data-testid="plan-num-installments"
                  className="w-full px-3 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm disabled:opacity-50" />
              </label>
            </div>

            {!customMode && (
              <label className="block">
                <span className="block text-[11px] font-black uppercase tracking-widest text-slate-500 mb-1">Startdatum</span>
                <input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)}
                  data-testid="plan-start-date"
                  className="w-full px-3 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm" />
              </label>
            )}

            {customMode && (
              <div>
                <label className="block text-[11px] font-black uppercase tracking-widest text-slate-500 mb-1">Termijnen (datum + bedrag)</label>
                <div className="space-y-1.5 max-h-56 overflow-y-auto">
                  {customRows.map((r, i) => (
                    <div key={r._rid || `row-${i}`} className="flex items-center gap-2" data-testid={`plan-custom-row-${i}`}>
                      <span className="w-7 h-7 rounded-full bg-slate-100 text-slate-700 flex items-center justify-center text-xs font-black shrink-0">{i + 1}</span>
                      <input type="date" value={r.due_date}
                        onChange={(e) => { const next = [...customRows]; next[i] = { ...next[i], due_date: e.target.value }; setCustomRows(next); }}
                        className="flex-1 px-2 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs" />
                      <input type="number" step="0.01" value={r.amount}
                        onChange={(e) => { const next = [...customRows]; next[i] = { ...next[i], amount: e.target.value }; setCustomRows(next); }}
                        className="w-24 px-2 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs text-right" />
                      <button type="button" onClick={() => setCustomRows(customRows.filter((_, j) => j !== i))}
                        className="w-7 h-7 rounded-lg bg-red-50 hover:bg-red-100 text-red-600 flex items-center justify-center">
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                  <button type="button"
                    onClick={() => setCustomRows([...customRows, { _rid: `row-${Date.now()}-${customRows.length}`, due_date: startDate, amount: 0 }])}
                    className="w-full mt-1 py-2 border-2 border-dashed border-slate-200 hover:border-orange-300 hover:bg-orange-50 rounded-lg text-xs font-bold text-slate-500">
                    + Termijn toevoegen
                  </button>
                </div>
                <p className="text-xs text-slate-500 mt-2">
                  Som: <b>{fmtMoney(customRows.reduce((s, r) => s + Number(r.amount || 0), 0), currency)}</b> · Doel: <b>{fmtMoney(totalFromInvoices, currency)}</b>
                </p>
              </div>
            )}

            <label className="block">
              <span className="block text-[11px] font-black uppercase tracking-widest text-slate-500 mb-1">Notitie (optioneel)</span>
              <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2}
                data-testid="plan-notes"
                className="w-full px-3 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm resize-none"
                placeholder="Reden voor regeling, afspraken, etc." />
            </label>

            {err && <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2" data-testid="plan-create-error">{err}</p>}

            <div className="flex gap-2 pt-2">
              <button onClick={onClose} disabled={busy}
                className="flex-1 px-4 py-3 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded-xl text-sm">
                Annuleren
              </button>
              <button onClick={submit} disabled={busy || !tenantId || totalFromInvoices <= 0} data-testid="plan-create-submit"
                className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-3 bg-[#FF5C00] hover:bg-[#E05200] text-white font-bold rounded-xl text-sm disabled:opacity-50">
                {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
                Regeling aanmaken
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
  return popup ? createPortal(sheet, document.body) : sheet;
}

// =====================================================================
// Plan detail — installments + pay-button per termijn + cancel
// =====================================================================
function PlanDetail({ planId, initial, onBack, embedded = false, kioskLayout = false, desktopPopup = false, showBackButton = true }) {
  const [askConfirm, confirmNode] = useEmbedConfirm(embedded);
  const [plan, setPlan] = useState(initial || null);
  const [detailTab, setDetailTab] = useState('overzicht');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [linkedInvoices, setLinkedInvoices] = useState([]);
  const [invoicePage, setInvoicePage] = useState(1);
  const [installmentPage, setInstallmentPage] = useState(1);
  const kioskDetail = kioskLayout || desktopPopup;

  const load = useCallback(async () => {
    try {
      const { data } = await api.get(`/payment-plans/${planId}`);
      setPlan(data);
      // Haal de gelinkte facturen op (live paid_amount + remaining_amount)
      if (data.invoice_ids?.length > 0) {
        try {
          const { data: allInvs } = await api.get('/invoices');
          const linked = allInvs.filter((i) => data.invoice_ids.includes(i.id));
          // Sorteer oudst-eerst (zelfde FIFO als allocator)
          linked.sort((a, b) => (a.period_year - b.period_year) || (a.period_month - b.period_month));
          setLinkedInvoices(linked);
        } catch (e) { console.warn('[PaymentPlans] linked invoices fetch:', e); }
      } else {
        setLinkedInvoices([]);
      }
    } catch (e) { setErr(formatError(e)); }
  }, [planId]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    setDetailTab('overzicht');
    setInvoicePage(1);
    setInstallmentPage(1);
  }, [planId]);

  // Live-refresh: wanneer een betaling/factuur elders wordt geregistreerd
  // (bijv. via Facturen-pagina op een ander tabblad OF door dezelfde
  // admin), dispatchen we vanuit AdminDashboard een `surirent:live-change`
  // event. Laten we die pakken en de detail-view direct herladen — anders
  // ziet de admin de bijgestelde termijnen pas na handmatige refresh.
  useEffect(() => {
    const handler = (e) => {
      const paths = e?.detail?.paths || [e?.detail?.path];
      if (paths.some((path) => typeof path === 'string' && (
        path.startsWith('/api/payments')
        || path.startsWith('/api/invoices')
        || path.startsWith(`/api/payment-plans/${planId}`)
      ))) {
        load();
      }
    };
    window.addEventListener('surirent:live-change', handler);
    return () => window.removeEventListener('surirent:live-change', handler);
  }, [load, planId]);

  const payTermijn = async (seq) => {
    if (!(await askConfirm(`Markeer termijn ${seq} als betaald (contant)?`))) return;
    setBusy(true); setErr('');
    try {
      const { data } = await api.post(`/payment-plans/${planId}/installments/${seq}/pay`, { method: 'contant' });
      setPlan(data);
      playApproveConfirm();
    } catch (e) { setErr(formatError(e)); playErrorBuzz(); }
    finally { setBusy(false); }
  };

  const cancelPlan = async () => {
    if (!(await askConfirm('Regeling annuleren? Openstaande termijnen worden gecanceld.'))) return;
    setBusy(true); setErr('');
    try {
      const { data } = await api.post(`/payment-plans/${planId}/cancel`);
      setPlan(data);
    } catch (e) { setErr(formatError(e)); }
    finally { setBusy(false); }
  };

  if (!plan) return <div className="py-10 text-center"><Loader2 className="w-7 h-7 animate-spin text-orange-500 mx-auto" /></div>;

  const pct = plan.total_amount > 0 ? Math.round((plan.paid_amount / plan.total_amount) * 100) : 0;
  const totalAmount = plan.overpayment_adjustment
    ? Number(plan.paid_amount || 0) + Number(plan.remaining_amount || 0)
    : Number(plan.total_amount || 0);
  const statusLabel = plan.status === 'active' ? 'Actief'
    : plan.status === 'completed' ? 'Voltooid'
      : plan.status === 'cancelled' ? 'Geannuleerd' : plan.status;
  const currentInvoicePage = Math.min(invoicePage, Math.max(1, Math.ceil(linkedInvoices.length / KIOSK_TABLE_PAGE_SIZE)));
  const currentInstallmentPage = Math.min(installmentPage, Math.max(1, Math.ceil(plan.installments.length / KIOSK_TABLE_PAGE_SIZE)));
  const firstPendingIdx = plan.installments.findIndex((item) => item.status === 'pending');

  return (
    <div className={kioskDetail ? 'flex min-h-full flex-col gap-3 pb-3' : `space-y-4 ${embedded ? '' : 'pb-24 sm:pb-6'}`}
      data-testid="plan-detail-page">
      {confirmNode}
      {kioskDetail ? (
        <>
          <section className="flex flex-col gap-3 rounded-2xl border border-slate-100 bg-white p-3 shadow-sm lg:flex-row lg:items-center lg:p-4">
            <div className="flex min-w-0 flex-1 items-center gap-3">
              <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-orange-50 text-[#FF5C00]">
                <Calendar className="h-6 w-6" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-xs font-black uppercase tracking-widest text-[#FF5C00]">Betalingsregeling</p>
                <h1 className="mt-0.5 truncate text-xl font-black tracking-tight text-slate-900 sm:text-2xl">
                  {desktopPopup ? (plan.tenant_name || 'Onbekende huurder') : (plan.apartment_number || 'Regeling')}
                </h1>
                <p className="truncate text-sm font-semibold text-slate-500">
                  {desktopPopup ? (plan.apartment_number || 'Geen appartement') : (plan.tenant_name || 'Onbekende huurder')} · {fmtMoney(plan.remaining_amount, plan.currency)} resterend
                </p>
              </div>
              <span className={`hidden shrink-0 rounded-full px-3 py-1 text-xs font-black sm:inline-flex ${
                plan.status === 'active' ? 'bg-orange-100 text-[#FF5C00]'
                  : plan.status === 'completed' ? 'bg-emerald-100 text-emerald-700'
                    : 'bg-slate-100 text-slate-600'
              }`}>{statusLabel}</span>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {showBackButton && <button onClick={onBack} data-testid="plan-detail-back"
                className="inline-flex h-11 items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 text-sm font-bold text-slate-700 hover:bg-slate-50">
                <ArrowLeft className="h-4 w-4" /> Terug
              </button>}
              {plan.status === 'active' && (
                <button onClick={cancelPlan} disabled={busy} data-testid="plan-cancel-btn"
                  className="inline-flex h-11 items-center justify-center gap-1.5 rounded-xl bg-red-50 px-3 text-sm font-bold text-red-600 hover:bg-red-100 disabled:opacity-50">
                  <X className="h-4 w-4" /> Annuleren
                </button>
              )}
            </div>
          </section>

          {err && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm font-semibold text-red-700" data-testid="plan-detail-error">{err}</div>}

          <div className="flex shrink-0 gap-2 overflow-x-auto rounded-2xl border border-slate-100 bg-white p-2 shadow-sm"
            role="tablist" aria-label="Betalingsregelingdetails">
            {[
              ['overzicht', 'Overzicht'],
              ...(linkedInvoices.length > 0 ? [['facturen', 'Facturen']] : []),
              ['termijnen', 'Termijnen'],
            ].map(([tab, label]) => (
              <button key={tab} type="button" role="tab" aria-selected={detailTab === tab}
                onClick={() => setDetailTab(tab)} data-testid={`plan-detail-tab-${tab}`}
                className={`min-h-11 shrink-0 rounded-xl px-4 text-sm font-bold transition ${
                  detailTab === tab ? 'bg-[#FF5C00] text-white shadow-sm' : 'text-slate-600 hover:bg-slate-100'
                }`}>
                {label}
              </button>
            ))}
          </div>
        </>
      ) : (
        <>
          <div className="flex items-center gap-2">
            <button onClick={onBack} data-testid="plan-detail-back"
              className="flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm font-bold text-slate-700 hover:bg-slate-50">
              <ArrowLeft className="w-4 h-4" /> Terug
            </button>
          </div>
          {err && <div className="bg-red-50 border border-red-200 text-red-700 rounded-xl p-3 text-sm" data-testid="plan-detail-error">{err}</div>}
        </>
      )}

      {(!kioskDetail || detailTab === 'overzicht') && (
        <section className="rounded-2xl border border-slate-100 bg-white p-4 shadow-sm" data-testid="plan-detail-overview">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-base font-black text-slate-900">Regelingsoverzicht</h2>
            <Calendar className="h-5 w-5 text-[#FF5C00]" />
          </div>
          <div className="grid gap-2 sm:grid-cols-3">
            <div className="rounded-xl bg-slate-50 p-3">
              <p className="text-xs font-bold uppercase tracking-widest text-slate-400">Totaal</p>
              <p className="mt-1 font-black text-slate-900">{fmtMoney(totalAmount, plan.currency)}</p>
            </div>
            <div className="rounded-xl bg-emerald-50 p-3">
              <p className="text-xs font-bold uppercase tracking-widest text-slate-500">Betaald</p>
              <p className="mt-1 font-black text-emerald-700">{fmtMoney(plan.paid_amount, plan.currency)}</p>
            </div>
            <div className="rounded-xl bg-orange-50 p-3">
              <p className="text-xs font-bold uppercase tracking-widest text-slate-500">Resterend</p>
              <p className="mt-1 font-black text-slate-900">{fmtMoney(plan.remaining_amount, plan.currency)}</p>
            </div>
          </div>
          <div className="mt-4 h-2 overflow-hidden rounded-full bg-slate-100">
            <div className="h-full bg-gradient-to-r from-orange-400 to-orange-600" style={{ width: `${pct}%` }} />
          </div>
          <p className="mt-1 text-[11px] text-slate-500">{pct}% afbetaald</p>
        </section>
      )}

      {(!kioskDetail || detailTab === 'overzicht') && plan.notes && (
        <section className="rounded-2xl border border-slate-100 bg-white p-4 shadow-sm">
          <h2 className="text-base font-black text-slate-900">Notitie</h2>
          <p className="mt-2 whitespace-pre-wrap text-sm text-slate-700">{plan.notes}</p>
        </section>
      )}

      {(!kioskDetail || detailTab === 'facturen') && linkedInvoices.length > 0 && (
        <div className="bg-white rounded-2xl shadow-sm border border-slate-100 overflow-hidden" data-testid="plan-linked-invoices">
          <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between">
            <h2 className="text-sm font-black text-slate-900 uppercase tracking-widest">Gekoppelde facturen</h2>
            <span className="text-[10px] font-bold text-slate-400">{linkedInvoices.length} factu{linkedInvoices.length === 1 ? 'ur' : 'ren'}</span>
          </div>
          {desktopPopup ? (
            <div className="space-y-4 p-4">
              <UtilityTable testId="plan-linked-invoices-table">
                <thead className="hidden bg-slate-100 text-sm font-bold text-slate-700 md:table-header-group"><tr>
                  <th scope="col" className="w-[20%] border-r border-slate-200 px-3 py-4">Factuur</th>
                  <th scope="col" className="w-[20%] border-r border-slate-200 px-3 py-4">Periode</th>
                  <th scope="col" className="w-[25%] border-r border-slate-200 px-3 py-4">Betaald / totaal</th>
                  <th scope="col" className="w-[20%] border-r border-slate-200 px-3 py-4">Resterend</th>
                  <th scope="col" className="w-[15%] px-3 py-4">Status</th>
                </tr></thead>
                <tbody className="block md:table-row-group">
                  {linkedInvoices.slice((currentInvoicePage - 1) * KIOSK_TABLE_PAGE_SIZE, currentInvoicePage * KIOSK_TABLE_PAGE_SIZE).map((inv) => {
                    const status = (inv.status || '').toLowerCase();
                    const label = { paid: 'Voldaan', unpaid: 'Open', partial: 'Deels betaald', overdue: 'Achterstallig', cancelled: 'Geannuleerd' }[status] || inv.status || 'Onbekend';
                    return <tr key={inv.id} className={utilityRowClass} data-testid={`plan-linked-inv-${inv.id}`}>
                      <UtilityCell label="Factuur" className="font-bold">{inv.invoice_number || '—'}</UtilityCell>
                      <UtilityCell label="Periode">{MONTHS_NL[(inv.period_month || 1) - 1]} {inv.period_year || ''}</UtilityCell>
                      <UtilityCell label="Betaald / totaal">{fmtMoney(Number(inv.paid_amount || 0), inv.currency)} / {fmtMoney(Number(inv.amount || 0), inv.currency)}</UtilityCell>
                      <UtilityCell label="Resterend">{fmtMoney(Number(inv.remaining_amount || 0), inv.currency)}</UtilityCell>
                      <UtilityCell label="Status" className="md:border-r-0"><span className={`inline-flex rounded-full px-2 py-1 text-xs font-bold ${status === 'paid' ? 'bg-emerald-50 text-emerald-700' : 'bg-orange-50 text-orange-700'}`}>{label}</span></UtilityCell>
                    </tr>;
                  })}
                </tbody>
              </UtilityTable>
              <KioskTablePagination count={linkedInvoices.length} page={currentInvoicePage} setPage={setInvoicePage} unit="facturen" label="Pagina's gekoppelde facturen" />
            </div>
          ) : <div className="divide-y divide-slate-100">
            {linkedInvoices.map((inv) => {
              const paid = Number(inv.paid_amount || 0);
              const total = Number(inv.amount || 0);
              const rem = Number(inv.remaining_amount || 0);
              const pct = total > 0 ? Math.round((paid / total) * 100) : 0;
              const closed = (inv.status || '').toLowerCase() === 'paid';
              return (
                <div key={inv.id} className="px-4 py-3" data-testid={`plan-linked-inv-${inv.id}`}>
                  <div className="flex items-center gap-3">
                    <div className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                      closed ? 'bg-emerald-100 text-emerald-600' : 'bg-orange-100 text-orange-600'
                    }`}>
                      {closed ? <CheckCircle2 className="w-4 h-4" /> : <FileText className="w-4 h-4" />}
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="font-bold text-slate-900 text-sm truncate">
                        {inv.invoice_number}
                        <span className="ml-2 text-xs font-normal text-slate-500 capitalize">
                          {MONTHS_NL[(inv.period_month || 1) - 1]} {inv.period_year}
                        </span>
                      </p>
                      <p className="text-xs text-slate-500 mt-0.5">
                        {fmtMoney(paid, inv.currency)} van {fmtMoney(total, inv.currency)} betaald
                      </p>
                    </div>
                    <div className="text-right shrink-0">
                      <p className={`text-base font-black ${closed ? 'text-emerald-600' : 'text-slate-900'}`}>
                        {closed ? 'Voldaan' : fmtMoney(rem, inv.currency)}
                      </p>
                      {!closed && <p className="text-[10px] text-slate-400">nog open</p>}
                    </div>
                  </div>
                  <div className="mt-2 h-1.5 bg-slate-100 rounded-full overflow-hidden">
                    <div className={`h-full ${closed ? 'bg-emerald-500' : 'bg-[#FF5C00]'}`}
                      style={{ width: `${Math.min(100, pct)}%` }} />
                  </div>
                </div>
              );
            })}
          </div>}
        </div>
      )}

      {(!kioskDetail || detailTab === 'termijnen') && (
      <div className="bg-white rounded-2xl shadow-sm border border-slate-100 overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between">
          <h2 className="text-sm font-black text-slate-900 uppercase tracking-widest">Termijnen</h2>
          {!kioskDetail && plan.status === 'active' && (
            <button onClick={cancelPlan} disabled={busy} data-testid="plan-cancel-btn"
              className="text-xs font-bold text-red-600 hover:text-red-700">Annuleren</button>
          )}
        </div>
        {desktopPopup ? (
          <div className="space-y-4 p-4">
            <UtilityTable testId="plan-installments-table">
              <thead className="hidden bg-slate-100 text-sm font-bold text-slate-700 md:table-header-group"><tr>
                <th scope="col" className="w-[15%] border-r border-slate-200 px-3 py-4">Termijn</th>
                <th scope="col" className="w-[20%] border-r border-slate-200 px-3 py-4">Vervaldatum</th>
                <th scope="col" className="w-[20%] border-r border-slate-200 px-3 py-4">Bedrag</th>
                <th scope="col" className="w-[20%] border-r border-slate-200 px-3 py-4">Status</th>
                <th scope="col" className="w-[25%] px-3 py-4">Actie</th>
              </tr></thead>
              <tbody className="block md:table-row-group">
                {plan.installments.slice((currentInstallmentPage - 1) * KIOSK_TABLE_PAGE_SIZE, currentInstallmentPage * KIOSK_TABLE_PAGE_SIZE).map((item, index) => {
                  const isOverdue = item.status === 'pending' && item.due_date < new Date().toISOString().slice(0, 10);
                  const isNext = (currentInstallmentPage - 1) * KIOSK_TABLE_PAGE_SIZE + index === firstPendingIdx;
                  const amount = isNext && plan.next_due_amount != null ? plan.next_due_amount : item.amount;
                  const label = item.status === 'paid' ? 'Betaald' : item.status === 'cancelled' ? 'Geannuleerd' : isOverdue ? 'Achterstallig' : item.status === 'pending' ? 'Openstaand' : (item.status || 'Onbekend');
                  const style = item.status === 'paid' ? 'bg-emerald-50 text-emerald-700' : item.status === 'cancelled' ? 'bg-slate-100 text-slate-600' : isOverdue ? 'bg-red-100 text-red-700' : 'bg-orange-50 text-orange-700';
                  return <tr key={item.sequence} className={utilityRowClass} data-testid={`plan-inst-row-${item.sequence}`}>
                    <UtilityCell label="Termijn" className="font-bold">{item.sequence}</UtilityCell>
                    <UtilityCell label="Vervaldatum">{item.due_date}</UtilityCell>
                    <UtilityCell label="Bedrag">{fmtMoney(amount, plan.currency)}</UtilityCell>
                    <UtilityCell label="Status"><span className={`inline-flex rounded-full px-2 py-1 text-xs font-bold ${style}`}>{label}</span>{item.paid_at && <span className="ml-2 text-xs text-slate-500">{new Date(item.paid_at).toLocaleDateString('nl-NL')}</span>}</UtilityCell>
                    <UtilityCell label="Actie" className="md:border-r-0">{item.status === 'pending' && plan.status === 'active' ? (
                      <button type="button" onClick={() => payTermijn(item.sequence)} disabled={busy} data-testid={`plan-pay-${item.sequence}`}
                        className="inline-flex min-h-11 items-center justify-center rounded-lg border border-orange-200 bg-white px-3 text-sm font-bold text-[#FF5C00] hover:bg-orange-50 disabled:opacity-50">Markeer betaald</button>
                    ) : '—'}</UtilityCell>
                  </tr>;
                })}
              </tbody>
            </UtilityTable>
            <KioskTablePagination count={plan.installments.length} page={currentInstallmentPage} setPage={setInstallmentPage} unit="termijnen" label="Pagina's termijnen" />
          </div>
        ) : <div className="divide-y divide-slate-100">
          {plan.installments.map((i, idx) => {
            const today = new Date().toISOString().slice(0, 10);
            const isOverdue = i.status === 'pending' && i.due_date < today;
            // Bepaal de eerst-openstaande termijn; alleen die krijgt de
            // effectieve (gecapte) bedrag-weergave.
            const isNext = idx === firstPendingIdx;
            const effAmount = isNext && plan.next_due_amount != null
              ? plan.next_due_amount : i.amount;
            return (
              <div key={i.sequence} className="px-4 py-3 flex items-center gap-3"
                data-testid={`plan-inst-row-${i.sequence}`}>
                <div className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                  i.status === 'paid' ? 'bg-emerald-100 text-emerald-600'
                    : isOverdue ? 'bg-red-100 text-red-600'
                    : i.status === 'cancelled' ? 'bg-slate-100 text-slate-400'
                    : 'bg-orange-100 text-orange-600'
                }`}>
                  {i.status === 'paid' ? <CheckCircle2 className="w-4 h-4" />
                    : i.status === 'cancelled' ? <XCircle className="w-4 h-4" />
                    : isOverdue ? <AlertCircle className="w-4 h-4" />
                    : <Clock className="w-4 h-4" />}
                </div>
                <div className="flex-1 min-w-0">
                  <p className="font-bold text-slate-900 text-sm">
                    Termijn {i.sequence} · {fmtMoney(effAmount, plan.currency)}
                  </p>
                  <p className="text-xs text-slate-500">
                    Vervaldatum: {i.due_date}
                    {i.paid_at && ` · Betaald ${new Date(i.paid_at).toLocaleDateString('nl-NL')}`}
                  </p>
                </div>
                {i.status === 'pending' && plan.status === 'active' && (
                  <button onClick={() => payTermijn(i.sequence)} disabled={busy}
                    data-testid={`plan-pay-${i.sequence}`}
                    className="px-3 py-2 bg-[#FF5C00] hover:bg-[#E05200] text-white text-xs font-bold rounded-lg disabled:opacity-50">
                    Markeer betaald
                  </button>
                )}
              </div>
            );
          })}
        </div>}
      </div>
      )}
    </div>
  );
}
