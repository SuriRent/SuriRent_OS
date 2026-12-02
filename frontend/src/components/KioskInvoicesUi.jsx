import { ArrowLeft, Search, Loader2, CalendarPlus, FilePlus2, FileSignature, Banknote, MessageCircle, ChevronRight, Check, AlertCircle, Calendar, User, X } from 'lucide-react';
import villaM from '../ui-villa-m.png';
import { fmtAmount } from '../pages/vastgoed/admin/invoices/helpers';
import { CreditBadge, SeverityPills } from './KioskInvoiceExtras';
import { TenantPhoto } from './KioskFx';

const NAVY = 'text-[#1B2A5C]';
const money = (v, c) => `${c || 'SRD'} ${fmtAmount(v, c)}`;
const openPay = (tenantId) => window.dispatchEvent(new CustomEvent('kiosk-open-tenant', { detail: { tenant_id: tenantId } }));
const VILLA_MASK = 'linear-gradient(to right, transparent, #000 40%), linear-gradient(to bottom, transparent, #000 30%)';

export function uiTone(g) {
  if (g.overdueCount >= 1) return { pill: 'bg-red-500 text-white', text: g.overdueCount === 1 ? '1 maand achter' : `${g.overdueCount} maanden achter`, paid: false };
  if (g.currentCount > 0) return { pill: 'bg-amber-500 text-white', text: 'Deze maand open', paid: false };
  return { pill: 'bg-emerald-600 text-white', text: 'Alles betaald', paid: true };
}

export function UiBar({ title, onBack, testId }) {
  return (
    <div className="flex items-center gap-3 px-3 pb-2" style={{ paddingTop: 'max(var(--kiosk-sat), 14px)' }}>
      {onBack && (
        <button type="button" onClick={onBack} data-testid={testId} aria-label="Terug"
          className="w-11 h-11 rounded-2xl bg-white shadow-[0_6px_14px_-8px_rgba(15,23,42,0.45)] flex items-center justify-center text-[#FF5C00]">
          <ArrowLeft className="w-5 h-5" strokeWidth={2.6} />
        </button>
      )}
      <span className={`text-xl font-extrabold ${NAVY} truncate`}>{title}</span>
    </div>
  );
}

export function UiHero({ icon, title, sub, children, art }) {
  return (
    <div className="relative mx-2 rounded-3xl overflow-hidden bg-gradient-to-r from-[#FF6A00] via-[#FF8A2B] to-[#FFC08A] px-4 py-5 text-white shadow-[0_14px_28px_-16px_rgba(255,106,0,0.8)]">
      {art || (
        <img src={villaM} alt="" className="absolute -right-4 bottom-0 h-[90%] w-auto max-w-none pointer-events-none"
          style={{ WebkitMaskImage: VILLA_MASK, maskImage: VILLA_MASK, WebkitMaskComposite: 'source-in', maskComposite: 'intersect' }} />
      )}
      <div className="relative flex items-center gap-3 min-w-0">
        <span className="shrink-0 w-14 h-14 rounded-2xl bg-white flex items-center justify-center text-[#FF6A00] shadow-md">{icon}</span>
        <div className="min-w-0">
          <h2 className="text-[20px] font-bold leading-tight truncate">{title}</h2>
          {sub && <p className="text-[13px] text-white/90 truncate">{sub}</p>}
        </div>
      </div>
      {children}
    </div>
  );
}

export function UiStat({ Icon, tone, label, value, bar, barTone, testId }) {
  return (
    <div className="rounded-2xl bg-white px-2.5 py-2.5 shadow-[0_8px_22px_-14px_rgba(15,23,42,0.35)] min-w-0">
      <div className="flex items-center gap-1.5 min-w-0">
        <span className={`shrink-0 w-7 h-7 rounded-full flex items-center justify-center ${tone}`}><Icon className="w-3.5 h-3.5" strokeWidth={2.6} /></span>
        <div className="min-w-0">
          <p className="text-[11px] font-medium text-slate-600 truncate leading-tight">{label}</p>
          <p className={`text-[12.5px] font-extrabold ${NAVY} leading-tight whitespace-nowrap`} data-testid={testId}>{value}</p>
        </div>
      </div>
      {bar !== undefined && <div className="mt-2 h-1.5 rounded-full bg-slate-200 overflow-hidden"><div className={`h-full rounded-full ${barTone}`} style={{ width: bar }} /></div>}
    </div>
  );
}

export function UiInvoicesList({
  groups, s, month, q, setQ, tab, setTab, tabs, severity, setSeverity, data, error, credits, creditOf,
  onOpen, onRemind, generate, busy,
}) {
  const stats = [
    { label: 'Openstaand', value: money(s.totalOpenAmount || 0, s.currency), code: 'OPEN', Icon: AlertCircle, cardTone: 'border-red-100 bg-gradient-to-br from-red-50 to-white', glowTone: 'bg-red-200/35', codeTone: 'text-red-700', iconTone: 'text-red-600' },
    { label: 'Achterstand', value: `${s.openCount || 0} / ${s.allCount || 0}`, code: 'FACTUREN', Icon: Check, cardTone: 'border-amber-100 bg-gradient-to-br from-amber-50 to-white', glowTone: 'bg-amber-200/35', codeTone: 'text-amber-700', iconTone: 'text-amber-600' },
    { label: 'Verwacht', value: money(s.thisMonthExpected || 0, s.currency), code: 'DEZE MAAND', Icon: Calendar, cardTone: 'border-emerald-100 bg-gradient-to-br from-emerald-50 to-white', glowTone: 'bg-emerald-200/35', codeTone: 'text-emerald-700', iconTone: 'text-emerald-600' },
  ];
  return (
    <div className="space-y-3 pb-12" data-testid="kiosk-ui-invoices">
      <div className="grid grid-cols-3 gap-1.5 px-0.5" data-testid="kiosk-inv-mobile-stats">
        {stats.map(({ label, value, code, Icon, cardTone, glowTone, codeTone, iconTone }, i) => (
          <div key={label} className={`kiosk-ui-stat relative grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 gap-y-0.5 overflow-hidden rounded-2xl border px-2 py-2 shadow-[0_10px_22px_-16px_rgba(15,23,42,0.5)] md:grid-cols-[auto_1fr_auto] md:gap-x-3 md:px-3.5 md:py-2 ${cardTone}`}
            data-testid={`kiosk-inv-mobile-stats-${i}`}>
            <span aria-hidden="true" className={`absolute -right-5 -top-6 h-16 w-16 rounded-full ${glowTone}`} />
            <span className="relative row-span-2 flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-white/80 bg-white shadow-sm md:h-9 md:w-9 md:rounded-lg">
              <Icon className={`h-4 w-4 ${iconTone}`} />
            </span>
            <p className="relative col-start-2 row-start-1 min-w-0 truncate text-[9px] font-semibold leading-tight text-slate-500 md:text-xs">{label}</p>
            <p className="relative col-start-2 row-start-2 min-w-0 truncate text-[11px] font-black leading-tight tabular-nums text-[#1B2A5C] md:text-base"
              title={value}>{value}</p>
            <p className={`relative hidden rounded-full bg-white/75 px-2 py-1 text-[9px] font-extrabold tracking-wider md:col-start-3 md:row-span-2 md:block md:self-center ${codeTone}`}>{code}</p>
          </div>
        ))}
      </div>
      <section className="space-y-3 rounded-3xl border border-slate-100 bg-white p-3 shadow-[0_8px_22px_-14px_rgba(15,23,42,0.28)]"
        data-testid="kiosk-inv-recent">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="font-black tracking-tight text-slate-900">Facturen per huurder</h2>
            <p className="text-sm text-slate-500">Openstaand en betaalde facturen</p>
          </div>
          <span className="shrink-0 rounded-full bg-orange-50 px-3 py-1.5 text-xs font-bold text-[#FF5C00]">
            {groups.length} {groups.length === 1 ? 'huurder' : 'huurders'}
          </span>
        </div>
        <button type="button" onClick={generate} disabled={busy} data-testid="kiosk-inv-generate-mobile"
          className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-2xl border border-orange-100 bg-orange-50 text-xs font-extrabold text-[#FF5C00] disabled:opacity-60">
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <CalendarPlus className="h-4 w-4" />} Genereer {month}
        </button>
        <div className="flex gap-1.5 overflow-x-auto pb-0.5" data-testid="kiosk-inv-mobile-filter-bar">
          {tabs.map((f) => (
            <button key={f.v} type="button" onClick={() => setTab(f.v)} data-testid={`kiosk-inv-mobile-filter-${f.v}`}
              className={`shrink-0 rounded-full px-3 py-2 text-xs font-bold transition ${tab === f.v ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>
              {f.label}<span className="ml-1.5 opacity-80">{s[f.key] ?? 0}</span>
            </button>
          ))}
        </div>
        <label className="apt-search-field flex h-12 min-w-0 items-center rounded-2xl border bg-slate-50 px-3 transition focus-within:border-orange-300 focus-within:bg-white focus-within:ring-2 focus-within:ring-orange-100">
          <Search aria-hidden="true" className="h-5 w-5 shrink-0 text-slate-400" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Zoek huurder of appartement…"
            data-testid="kiosk-inv-search-mobile" aria-label="Zoek huurder of appartement"
            className="apt-search-input h-full min-w-0 flex-1 px-3 text-sm text-slate-800 outline-none placeholder:text-slate-400" />
          {q && <button type="button" onClick={() => setQ('')} aria-label="Zoekopdracht wissen"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-400 hover:bg-slate-100 hover:text-slate-700">
            <X className="h-4 w-4" />
          </button>}
        </label>
        <SeverityPills value={severity} onChange={setSeverity} testPrefix="kiosk-inv" />
        {error && <p role="alert" className="rounded-2xl bg-red-50 p-3 text-sm font-semibold text-red-700">{error}</p>}
        {!data && !error && <Loader2 className="mx-auto my-8 h-7 w-7 animate-spin text-[#FF5C00]" />}
        <div className="space-y-3">
          {groups.map((g) => {
            const t = uiTone(g);
            const credit = creditOf(credits, g.tenant_id, g.currency);
            return (
              <div key={g.tenant_id} data-testid={`kiosk-inv-tile-${g.tenant_id}`}
                className="rounded-3xl bg-slate-50 p-3 shadow-[0_10px_26px_-16px_rgba(15,23,42,0.4)]">
                <div role="button" tabIndex={0} onClick={() => onOpen(g)} onKeyDown={(e) => { if (e.key === 'Enter') onOpen(g); }}
                  className="flex cursor-pointer items-center gap-3" data-testid={`kiosk-inv-open-${g.tenant_id}`}>
                  <TenantPhoto tenantId={g.tenant_id} name={g.tenant_name} size={52} />
                  <div className="min-w-0 flex-1">
                    <p className={`truncate text-[17px] font-extrabold leading-tight ${NAVY}`}>{g.apartment_number || 'Geen appartement'}</p>
                    <p className={`flex items-center gap-1 truncate text-[14px] ${NAVY}`}><User className="h-3.5 w-3.5 shrink-0" /><span className="truncate">{g.tenant_name || g.location_name || ' '}</span></p>
                    <CreditBadge amount={credit} currency={g.currency} testId={`kiosk-inv-credit-${g.tenant_id}`} />
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-1">
                    <span className={`whitespace-nowrap rounded-full px-3 py-1.5 text-[12px] font-extrabold ${t.pill}`}>
                      {t.paid ? '✓ Betaald' : money(g.totalDue, g.currency)}
                    </span>
                    {!t.paid && <span className="text-[10px] font-bold text-slate-500">{t.text}</span>}
                  </div>
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#F1F3F9]"><ChevronRight className={`h-4 w-4 ${NAVY}`} /></span>
                </div>
                {g.dueCount > 0 && (
                  <div className="mt-2 flex gap-2">
                    <button type="button" onClick={() => openPay(g.tenant_id)} data-testid={`kiosk-inv-pay-${g.tenant_id}`}
                      className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-2xl bg-orange-50 text-xs font-extrabold text-[#FF5C00]">
                      <Banknote className="h-4 w-4" /> Betalen
                    </button>
                    <button type="button" onClick={() => onRemind(g)} data-testid={`kiosk-inv-remind-${g.tenant_id}`}
                      className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-2xl bg-emerald-50 text-xs font-extrabold text-emerald-700">
                      <MessageCircle className="h-4 w-4" /> Herinnering
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
        {data && !error && groups.length === 0 && (
          <p className="rounded-2xl bg-slate-50 py-12 text-center text-sm font-semibold text-slate-500" data-testid="kiosk-inv-empty">Geen facturen gevonden.</p>
        )}
      </section>
    </div>
  );
}

export function UiDetailHead({ g, tenant, credit, onBack, onNewInvoice, onRemind }) {
  const t = uiTone(g);
  return (
    <div className="-mx-1">
      <UiBar title="Factuur details" onBack={onBack} testId="kiosk-inv-detail-back" />
      <div className="relative mx-2 rounded-3xl overflow-hidden bg-gradient-to-r from-[#FF6A00] via-[#FF8A2B] to-[#FFC08A] px-4 py-5 text-white shadow-[0_14px_28px_-16px_rgba(255,106,0,0.8)]">
        <img src={villaM} alt="" className="absolute -right-4 bottom-0 h-[90%] w-auto max-w-none pointer-events-none"
          style={{ WebkitMaskImage: VILLA_MASK, maskImage: VILLA_MASK, WebkitMaskComposite: 'source-in', maskComposite: 'intersect' }} />
        <div className="relative flex items-center gap-3 min-w-0">
          <span className="shrink-0 rounded-full ring-4 ring-white/80"><TenantPhoto tenantId={g.tenant_id} name={g.tenant_name} size={60} /></span>
          <div className="min-w-0">
            <h2 className="text-[20px] font-bold leading-tight truncate" data-testid="kiosk-inv-detail-apartment">{tenant?.name || g.tenant_name || 'Onbekende huurder'}</h2>
            <p className="text-[13px] text-white/90 truncate" data-testid="kiosk-inv-detail-name">
              {g.apartment_number || 'Geen appartement'}{g.location_name ? ` · ${g.location_name}` : ''}
            </p>
            <span className={`mt-1 inline-flex rounded-full px-2.5 py-0.5 text-[11px] font-extrabold ${t.paid ? 'bg-emerald-600' : 'bg-red-500'}`}>{t.text}</span>
          </div>
        </div>
      </div>
      <div className="mt-2 grid grid-cols-3 gap-1.5 px-2">
        <UiStat Icon={AlertCircle} tone="bg-red-500 text-white" label="Openstaand" value={money(g.totalDue, g.currency)} testId="kiosk-inv-detail-total" />
        <UiStat Icon={FileSignature} tone="bg-orange-100 text-[#FF5C00]" label="Open facturen" value={g.open.length} />
        <UiStat Icon={Check} tone="bg-emerald-500 text-white" label="Tegoed" value={money(credit, g.currency)} />
      </div>
      <div className="mt-2 flex gap-2 px-2">
        <button type="button" onClick={onNewInvoice} data-testid="kiosk-inv-detail-new"
          className="flex-1 inline-flex h-11 items-center justify-center gap-1.5 rounded-2xl bg-white shadow-sm text-xs font-extrabold text-[#FF5C00]"><FilePlus2 className="h-4 w-4" /> Factuur</button>
        {g.dueCount > 0 && (
          <>
            <button type="button" onClick={() => openPay(g.tenant_id)} data-testid="kiosk-inv-detail-pay"
              className="flex-1 inline-flex h-11 items-center justify-center gap-1.5 rounded-2xl bg-[#FF5C00] text-xs font-black text-white shadow-[0_10px_22px_-10px_rgba(255,92,0,0.8)]"><Banknote className="h-4 w-4" /> Betalen</button>
            <button type="button" onClick={() => onRemind(g)} data-testid="kiosk-inv-detail-remind"
              className="flex-1 inline-flex h-11 items-center justify-center gap-1.5 rounded-2xl bg-emerald-600 text-xs font-black text-white"><MessageCircle className="h-4 w-4" /> Herinnering</button>
          </>
        )}
      </div>
    </div>
  );
}
