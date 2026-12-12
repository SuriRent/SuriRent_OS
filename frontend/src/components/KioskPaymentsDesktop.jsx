import { useState } from 'react';
import { ArrowLeft, ChevronDown, ChevronLeft, ChevronRight, FilePlus2, Image, Loader2, Mail, Search, Trash2, X } from 'lucide-react';
import { fmtMoney, MONTHS_NL } from '../lib/api';
import KioskTablePagination, { KIOSK_TABLE_PAGE_SIZE } from './KioskTablePagination';
import { KioskReceiptImageButton } from './KioskReceiptImageButton';
import { TenantPhoto } from './KioskFx';

export function paymentTenantKey(payment) {
  return payment.tenant_id ? `tenant:${payment.tenant_id}` : `payment:${payment.id}`;
}

function matches(payment, search) {
  return [payment.tenant_name, payment.apartment_number, payment.location_name, payment.receipt_number]
    .some((value) => String(value || '').toLocaleLowerCase('nl').includes(search));
}

function PaymentRow({ payment, groupKey, selected, onOpen, methodLabels, onEmail, onDelete }) {
  const [expanded, setExpanded] = useState(false);
  const rejected = payment.status === 'rejected';
  const review = payment.status === 'allocation_review' || payment.status === 'approving';
  return <tbody>
    <tr className="h-12 border-t border-slate-100 bg-white text-sm text-slate-900 hover:bg-orange-50/50"
      data-testid={selected ? `kiosk-pay-line-${payment.id}` : `kiosk-pay-tenant-${groupKey}`}>
      <td className="break-words border-r border-slate-100 px-3 py-0.5">{payment.receipt_number || '—'}</td>
      <td className="break-words border-r border-slate-100 px-3 py-0.5"><div className="flex items-center gap-2">
        <TenantPhoto tenantId={payment.tenant_id} name={payment.tenant_name} size={36} />
        <span>{payment.tenant_name || 'Onbekende huurder'}</span>
      </div></td>
      <td className="break-words border-r border-slate-100 px-3 py-0.5">{payment.apartment_number || 'Geen appartement'}</td>
      <td className="border-r border-slate-100 px-3 py-0.5">{payment.paid_at ? new Date(payment.paid_at).toLocaleDateString('nl-NL') : '—'}</td>
      <td className="break-words border-r border-slate-100 px-3 py-0.5">{methodLabels[payment.method] || payment.method || '—'}</td>
      <td className="whitespace-nowrap border-r border-slate-100 px-3 py-0.5">{fmtMoney(payment.amount, payment.currency)}</td>
      <td className="border-r border-slate-100 px-3 py-0.5"><span className={`inline-flex rounded-full px-3 py-1 text-xs font-bold ${rejected ? 'bg-red-50 text-red-700' : review ? 'bg-amber-50 text-amber-700' : 'bg-emerald-50 text-emerald-700'}`}>{rejected ? 'Afgekeurd' : review ? 'Controle nodig' : 'Ontvangen'}</span></td>
      <td className="px-3 py-0.5"><button type="button" onClick={() => selected ? setExpanded(!expanded) : onOpen(payment)}
        data-testid={selected ? `kiosk-pay-open-payment-${payment.id}` : `kiosk-pay-open-tenant-${groupKey}`}
        aria-expanded={selected ? expanded : undefined}
        aria-label={selected ? `Bekijk acties voor betaling ${payment.receipt_number || payment.id}` : `Bekijk betalingen van ${payment.tenant_name || 'huurder'}`}
        className="inline-flex min-h-11 items-center justify-center gap-1 whitespace-nowrap rounded-lg border border-orange-200 bg-white px-3 text-sm font-bold text-[#FF5C00] hover:bg-orange-50">Bekijk <ChevronDown className="h-4 w-4 shrink-0" /></button></td>
    </tr>
    {selected && expanded && <tr className="border-t border-slate-100 bg-slate-50"><td colSpan={8} className="px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <KioskReceiptImageButton paymentId={payment.id} filename={`bon-${payment.receipt_number || payment.id}.jpg`}
          testId={`payment-image-${payment.id}`} className="flex h-11 w-11 items-center justify-center rounded-xl bg-slate-100 text-slate-500 hover:bg-orange-50 hover:text-[#FF5C00]">
          <Image className="h-5 w-5" />
        </KioskReceiptImageButton>
        <button type="button" onClick={() => onEmail(payment)} aria-label="Kwitantie versturen" title="Kwitantie versturen" data-testid={`payment-email-${payment.id}`}
          className="flex h-11 w-11 items-center justify-center rounded-xl bg-slate-100 text-slate-500 hover:bg-orange-50 hover:text-[#FF5C00]"><Mail className="h-5 w-5" /></button>
        <button type="button" onClick={() => onDelete(payment)} aria-label="Betaling verwijderen" title="Betaling verwijderen" data-testid={`payment-delete-${payment.id}`}
          className="flex h-11 w-11 items-center justify-center rounded-xl bg-slate-100 text-slate-500 hover:bg-red-50 hover:text-red-600"><Trash2 className="h-5 w-5" /></button>
        <button type="button" onClick={() => onOpen(payment)} data-testid={`kiosk-pay-detail-payment-${payment.id}`}
          className="inline-flex h-11 items-center rounded-xl bg-white px-3 text-sm font-bold text-[#FF5C00]">Betalingsdetails</button>
      </div>
    </td></tr>}
  </tbody>;
}

function PaymentTable({ items, selected, onOpen, methodLabels, onEmail, onDelete }) {
  return (
    <div className="overflow-x-auto rounded-xl border border-slate-200" data-testid={selected ? 'kiosk-pay-detail-table' : 'kiosk-pay-table'}>
      <table className="w-full min-w-[950px] table-fixed text-left">
        <colgroup><col /><col /><col /><col /><col /><col /><col /><col style={{ width: '8rem' }} /></colgroup>
        <thead className="bg-slate-100 text-sm font-bold text-slate-700">
          <tr>{['Kwitantie Nr.', 'Huurder', 'Appartement', 'Datum', 'Methode', 'Bedrag', 'Status', 'Acties'].map((label) =>
            <th key={label} scope="col" className="border-r border-slate-200 px-3 py-4 last:border-r-0">{label}</th>)}</tr>
        </thead>
        {items.map(({ payment, key }) => <PaymentRow key={key} payment={payment} groupKey={key} selected={selected}
          onOpen={onOpen} methodLabels={methodLabels} onEmail={onEmail} onDelete={onDelete} />)}
      </table>
    </div>
  );
}

export default function KioskPaymentsDesktop({ items, loading, error, pending, onApprove, search, setSearch,
  year, month, stepMonth, isCurrentMonth, selectedKey, onSelectTenant, onOpenPayment, onNew, methodLabels, showBackButton, onBack,
  page, setPage, detailPage, setDetailPage, onEmail, onDelete }) {
  const term = search.trim().toLocaleLowerCase('nl');
  const groups = new Map();
  for (const payment of items) {
    const key = paymentTenantKey(payment);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(payment);
  }
  const grouped = [...groups].map(([key, payments]) => ({
    key, payments, matched: term ? payments.filter((payment) => matches(payment, term)) : payments,
  })).filter((group) => group.matched.length);
  const selected = selectedKey ? groups.get(selectedKey) : null;
  const shownRows = selected
    ? [...selected].sort((a, b) => Number(term && matches(b, term)) - Number(term && matches(a, term)))
      .map((payment) => ({ key: payment.id, payment }))
    : grouped.map((group) => ({ key: group.key, payment: group.matched[0] }));
  const currentPage = selected ? detailPage : page;
  const safePage = Math.min(currentPage, Math.max(1, Math.ceil(shownRows.length / KIOSK_TABLE_PAGE_SIZE)));
  const start = (safePage - 1) * KIOSK_TABLE_PAGE_SIZE;
  const setCurrentPage = selected ? setDetailPage : setPage;
  return (
    <section className="w-full space-y-3 pb-2" data-testid={selected ? 'kiosk-pay-detail' : 'kiosk-pay-list'}>
      {selected ? (
        <>
          <div className="flex items-center gap-3 rounded-2xl border border-slate-100 bg-white p-4 shadow-sm">
            <TenantPhoto tenantId={selected[0].tenant_id} name={selected[0].tenant_name} size={56} />
            <div className="min-w-0 flex-1">
              <p className="text-xs font-black uppercase tracking-widest text-[#FF5C00]">Huurder · Betalingen</p>
              <h1 className="mt-0.5 truncate text-xl font-black text-slate-900">{selected[0].tenant_name || 'Onbekende huurder'}</h1>
              <p className="truncate text-sm font-semibold text-slate-500">{selected[0].apartment_number || 'Geen appartement'}{selected[0].location_name ? ` · ${selected[0].location_name}` : ''}</p>
            </div>
            {showBackButton && <button type="button" onClick={onBack} data-testid="kiosk-pay-detail-back"
              className="inline-flex h-11 items-center gap-2 rounded-xl border border-slate-200 px-3 text-sm font-bold text-slate-700"><ArrowLeft className="h-4 w-4" /> Terug</button>}
          </div>
          <div className="rounded-2xl border border-slate-100 bg-white p-2 text-sm font-bold shadow-sm">
            <span className="inline-flex min-h-11 items-center rounded-xl bg-[#FF5C00] px-4 text-white">Betalingen ({selected.length})</span>
          </div>
        </>
      ) : (
        <>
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
            {pending.map((payment) => <button key={payment.id} type="button" onClick={() => onApprove(payment)}
              data-testid={`pending-approve-${payment.id}`} className="flex min-h-11 w-full flex-wrap items-center justify-between gap-2 rounded-xl bg-white px-3 py-2 text-left text-sm font-bold text-slate-700">
              <span>{payment.tenant_name || 'Onbekende huurder'} · {payment.receipt_number || 'Geen kwitantie'}</span>
              <span>{fmtMoney(payment.amount, payment.currency)} · Goedkeuren</span>
            </button>)}
          </div>}
          <p className="text-xs text-slate-500">Per huurder wordt de nieuwste of gezochte betaling van deze maand getoond.</p>
        </>
      )}
      {error && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm font-semibold text-red-700">{error}</p>}
      {loading && <Loader2 className="mx-auto my-8 h-7 w-7 animate-spin text-[#FF5C00]" />}
      {!loading && !error && <>
        {items.length >= 5000 && <p role="status" className="rounded-xl bg-amber-50 p-3 text-sm text-amber-800">Dit overzicht gebruikt maximaal 5.000 betalingen en kan onvolledig zijn.</p>}
        <PaymentTable items={shownRows.slice(start, start + KIOSK_TABLE_PAGE_SIZE)} selected={Boolean(selected)} methodLabels={methodLabels}
          onEmail={onEmail} onDelete={onDelete}
          onOpen={selected ? onOpenPayment : (payment) => { setDetailPage(1); onSelectTenant(paymentTenantKey(payment)); }} />
        {shownRows.length === 0 && <p className="rounded-2xl bg-slate-50 py-12 text-center text-sm font-semibold text-slate-500" data-testid="payments-empty">Geen betalingen gevonden.</p>}
        <KioskTablePagination count={shownRows.length} page={currentPage} setPage={setCurrentPage}
          unit={selected ? 'betalingen' : 'huurders'} label={selected ? "Pagina's betalingsdetails" : "Pagina's betalingen"} />
        {selected && <div className="rounded-2xl border border-slate-100 bg-white p-3 text-sm font-bold text-slate-700 shadow-sm">Betalingen deze maand: {selected.length}</div>}
      </>}
    </section>
  );
}
