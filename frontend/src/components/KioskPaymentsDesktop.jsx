import { ChevronLeft, ChevronRight, FilePlus2, Loader2, Search, X } from 'lucide-react';
import { fmtMoney, MONTHS_NL } from '../lib/api';
import { FxRow } from './KioskFx';
import KioskTablePagination, { KIOSK_TABLE_PAGE_SIZE } from './KioskTablePagination';

function matches(payment, search) {
  return [payment.tenant_name, payment.apartment_number, payment.location_name, payment.receipt_number]
    .some((value) => String(value || '').toLocaleLowerCase('nl').includes(search));
}

export default function KioskPaymentsDesktop({ items, loading, error, pending, onApprove, search, setSearch,
  year, month, stepMonth, isCurrentMonth, onOpenPayment, onNew, methodLabels, categoryLabels = {}, page, setPage }) {
  const term = search.trim().toLocaleLowerCase('nl');
  const rows = term ? items.filter((payment) => matches(payment, term)) : items;
  const currentPage = Math.min(page, Math.max(1, Math.ceil(rows.length / KIOSK_TABLE_PAGE_SIZE)));
  const start = (currentPage - 1) * KIOSK_TABLE_PAGE_SIZE;

  return (
    <section className="w-full space-y-3 pb-2" data-testid="kiosk-pay-list">
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex min-h-14 min-w-[220px] flex-1 items-center rounded-xl border border-slate-200 bg-slate-50 px-3 focus-within:border-[#FF5C00]">
          <Search className="h-5 w-5 shrink-0 text-slate-400" />
          <input value={search} onChange={(event) => { setSearch(event.target.value); setPage(1); }} aria-label="Zoek huurder, kwitantie of appartement"
            placeholder="Zoek huurder, kwitantie of appartement…" data-testid="payment-search"
            className="min-w-0 flex-1 !border-0 !bg-transparent !px-3 text-sm outline-none !shadow-none" />
          {search && <button type="button" onClick={() => { setSearch(''); setPage(1); }} aria-label="Zoekopdracht wissen" className="flex h-11 w-11 shrink-0 items-center justify-center"><X className="h-4 w-4" /></button>}
        </label>
        <div className="flex items-center gap-2" data-testid="payment-month-bar">
          <button type="button" onClick={() => { stepMonth(-1); setPage(1); }} aria-label="Vorige maand" data-testid="payment-month-prev" className="flex h-11 w-11 items-center justify-center rounded-xl border border-slate-200"><ChevronLeft className="h-5 w-5" /></button>
          <span className="min-w-36 text-center text-sm font-bold capitalize" data-testid="payment-month-label">{MONTHS_NL[month]} {year}</span>
          <button type="button" onClick={() => { stepMonth(1); setPage(1); }} disabled={isCurrentMonth} aria-label="Volgende maand" data-testid="payment-month-next" className="flex h-11 w-11 items-center justify-center rounded-xl border border-slate-200 disabled:opacity-40"><ChevronRight className="h-5 w-5" /></button>
        </div>
        <button type="button" onClick={onNew} data-testid="kiosk-pay-new"
          className="inline-flex min-h-12 items-center justify-center gap-2 rounded-2xl bg-[#FF5C00] px-4 text-sm font-black text-white hover:bg-[#E05200]">
          <FilePlus2 className="h-4 w-4" /> Nieuwe betaling
        </button>
      </div>
      {pending.length > 0 && <div className="space-y-2 rounded-2xl border border-amber-100 bg-amber-50 p-3" data-testid="pending-section-desktop">
        <p className="text-xs font-black uppercase tracking-wide text-amber-700">Wacht op goedkeuring · {pending.length}</p>
        {pending.map((payment) => <FxRow key={payment.id} testId={`pending-approve-${payment.id}`}
          tenantId={payment.tenant_id} tenantName={payment.tenant_name} onClick={() => onApprove(payment)}
          title={payment.apartment_number || 'Geen appartement'}
          sub={`${payment.tenant_name || 'Onbekende huurder'}${payment.receipt_number ? ` · ${payment.receipt_number}` : ''}`}
          meta={payment.paid_at ? new Date(payment.paid_at).toLocaleString('nl-NL') : undefined}
          amount={fmtMoney(payment.amount, payment.currency)} status="Te keuren" tone="amber" />)}
      </div>}
      {error && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm font-semibold text-red-700">{error}</p>}
      {loading && <Loader2 className="mx-auto my-8 h-7 w-7 animate-spin text-[#FF5C00]" />}
      {!loading && !error && <>
        <div className="space-y-2" data-testid="kiosk-pay-table">
          {rows.slice(start, start + KIOSK_TABLE_PAGE_SIZE).map((payment) => {
            const review = payment.status === 'allocation_review' || payment.status === 'approving';
            const rejected = payment.status === 'rejected';
            return <FxRow key={payment.id} testId={`payment-row-${payment.id}`} tenantId={payment.tenant_id}
              tenantName={payment.tenant_name} onClick={() => onOpenPayment(payment)}
              title={payment.apartment_number || 'Geen appartement'}
              sub={`${payment.tenant_name || 'Onbekende huurder'}${payment.receipt_number ? ` · ${payment.receipt_number}` : ''}`}
              meta={`${payment.paid_at ? new Date(payment.paid_at).toLocaleDateString('nl-NL') : ''}${payment.method ? ` · ${methodLabels[payment.method] || payment.method}` : ''}`}
              amount={fmtMoney(payment.amount, payment.currency)}
              status={rejected ? 'Afgekeurd' : review ? 'Controle nodig' : categoryLabels[payment.category] || 'Betaald'}
              tone={rejected ? 'red' : review ? 'amber' : 'green'} />;
          })}
        </div>
        {rows.length === 0 && <p className="rounded-2xl bg-slate-50 py-12 text-center text-sm font-semibold text-slate-500" data-testid="payments-empty">Geen betalingen gevonden.</p>}
        <KioskTablePagination count={rows.length} page={currentPage} setPage={setPage} unit="betalingen" label="Pagina's betalingen" />
      </>}
    </section>
  );
}
