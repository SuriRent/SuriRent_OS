import { useState } from 'react';
import { Image, Loader2, Pencil, Plus, Search, Trash2, X } from 'lucide-react';
import { fmtMoney } from '../lib/api';
import { PrintChoiceMenu } from './PrintChoiceMenu';
import { KioskReceiptImageButton } from './KioskReceiptImageButton';
import KioskTablePagination, { KIOSK_TABLE_PAGE_SIZE } from './KioskTablePagination';

function MutationRow({ item, canManage, onEdit, onDelete, onPrint, onPrintPayment, onDeletePayment, onPrintStatus, printStatus }) {
  const isPayment = item.source === 'payment';
  const isSalary = item.source === 'salary';
  const canAct = canManage && !isSalary && (!isPayment || item.payment_id);
  const date = item.entry_date || item.created_at;
  const status = item.excluded_from_balance ? 'Niet in saldo' : item.type === 'in' ? 'Ontvangen' : 'Uitgave';
  return (
    <tbody>
      <tr className="border-t border-slate-100 bg-white text-sm text-slate-900" data-testid={`kasgeld-row-${item.id}`}>
        <td className="border-r border-slate-100 px-3 py-3">{date ? new Date(date).toLocaleDateString('nl-NL') : '—'}</td>
        <td className="break-words border-r border-slate-100 px-3 py-3">
          {item.description || item.category || '—'}
          {item.payment_ref && <span className="mt-1 block text-xs text-slate-500">{item.payment_ref}</span>}
          {printStatus && <span role="status" data-testid={`kasgeld-print-status-${item.id}`}
            className={`mt-1 block text-xs ${printStatus.kind === 'err' ? 'text-red-600' : 'text-slate-600'}`}>{printStatus.msg}</span>}
        </td>
        <td className="break-words border-r border-slate-100 px-3 py-3">{isSalary ? 'Salaris' : isPayment ? 'Betaling' : 'Handmatig'}</td>
        <td className="break-words border-r border-slate-100 px-3 py-3">{isSalary ? 'Kasgeld' : isPayment ? item.method || 'Betaling' : 'Contant'}</td>
        <td className="break-words border-r border-slate-100 px-3 py-3">{item.created_by_name || '—'}</td>
        <td className="whitespace-nowrap border-r border-slate-100 px-3 py-3">{item.type === 'in' ? '+' : '−'}{fmtMoney(item.amount, item.currency)}</td>
        <td className="border-r border-slate-100 px-3 py-3"><span className={`inline-flex rounded-full px-3 py-1 text-xs font-bold ${item.excluded_from_balance ? 'bg-slate-100 text-slate-600' : item.type === 'in' ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-700'}`}>{status}</span></td>
        <td className="px-3 py-3">
          {canAct && <div className="flex items-center gap-2">
            {isPayment ? <>
              <PrintChoiceMenu paymentId={item.payment_id} iconOnly showLocal
                onLocal={() => onPrintPayment(item)} onStatus={(status) => onPrintStatus(item.id, status)} />
              <KioskReceiptImageButton paymentId={item.payment_id} filename={`bon-${item.payment_ref || item.payment_id}.jpg`}
                testId={`kasgeld-payment-image-${item.id}`}
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-slate-500 hover:bg-orange-50 hover:text-[#FF5C00]"><Image className="h-5 w-5" /></KioskReceiptImageButton>
            </> : <>
              <PrintChoiceMenu paymentId={`kasgeld-${item.id}`} iconOnly showLocal
                remoteUrl={`/kiosk/kasgeld/${item.id}/remote-print`} printDataUrl={`/kiosk/kasgeld/${item.id}/print-data`}
                onLocal={() => onPrint(item.id)} onStatus={(status) => onPrintStatus(item.id, status)} />
              <button type="button" onClick={() => onEdit(item)} aria-label="Bewerken" data-testid={`kasgeld-row-edit-${item.id}`}
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-slate-500 hover:bg-orange-50 hover:text-[#FF5C00]"><Pencil className="h-5 w-5" /></button>
            </>}
            <button type="button" onClick={() => isPayment ? onDeletePayment(item) : onDelete(item)}
              aria-label={isPayment ? 'Betaling verwijderen' : 'Verwijderen'} data-testid={`kasgeld-row-delete-${item.id}`}
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-slate-500 hover:bg-red-50 hover:text-red-600"><Trash2 className="h-5 w-5" /></button>
          </div>}
          {canManage && isPayment && !item.payment_id && <span role="alert" className="text-xs text-red-600">Betaling niet beschikbaar</span>}
          {isSalary && <span className="text-xs text-slate-500">Beheer via Werknemers</span>}
        </td>
      </tr>
    </tbody>
  );
}

export default function KioskKasgeldDesktop({ items, balances, loading, error, sourceFilter, setSourceFilter,
  canManage, onNew, onEdit, onDelete, onPrint, onPrintPayment, onDeletePayment, onPrintStatus, printStatuses }) {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const term = search.trim().toLocaleLowerCase('nl');
  const filtered = items.filter((item) => (sourceFilter === 'all' || (item.source || 'kasgeld') === sourceFilter)
    && (!term || [item.description, item.category, item.method, item.created_by_name, item.payment_ref, item.currency]
      .some((value) => String(value || '').toLocaleLowerCase('nl').includes(term))));
  const currentPage = Math.min(page, Math.max(1, Math.ceil(filtered.length / KIOSK_TABLE_PAGE_SIZE)));
  const start = (currentPage - 1) * KIOSK_TABLE_PAGE_SIZE;
  return (
    <section className="space-y-4 pb-2" data-testid="kiosk-kasgeld-desktop">
      <div className="grid grid-cols-3 gap-3" data-testid="kasgeld-fx-stats">
        {['SRD', 'USD', 'EUR'].map((currency) => <div key={currency} className="rounded-2xl border border-slate-100 bg-white p-4 shadow-sm" data-testid={`kasgeld-bal-${currency}`}>
          <p className="text-xs font-bold uppercase text-slate-500">Saldo {currency}</p>
          <p className="mt-1 text-lg font-black text-slate-900">{fmtMoney(balances[currency] || 0, currency)}</p>
        </div>)}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex min-h-14 min-w-[220px] flex-1 items-center rounded-xl border border-slate-200 bg-slate-50 px-3 focus-within:border-[#FF5C00]">
          <Search className="h-5 w-5 shrink-0 text-slate-400" />
          <input value={search} onChange={(event) => { setSearch(event.target.value); setPage(1); }} aria-label="Zoek mutatie"
            placeholder="Zoek omschrijving, kwitantie of medewerker…" data-testid="kasgeld-search"
            className="min-w-0 flex-1 !border-0 !bg-transparent !px-3 text-sm outline-none !shadow-none" />
          {search && <button type="button" onClick={() => { setSearch(''); setPage(1); }} aria-label="Zoekopdracht wissen" className="flex h-11 w-11 items-center justify-center"><X className="h-4 w-4" /></button>}
        </label>
        <button type="button" onClick={onNew} data-testid="kasgeld-new-btn" className="inline-flex min-h-12 items-center gap-2 rounded-2xl bg-[#FF5C00] px-4 text-sm font-black text-white hover:bg-[#E05200]"><Plus className="h-4 w-4" /> Nieuwe mutatie</button>
      </div>
      <div className="flex flex-wrap gap-2" role="group" aria-label="Filter mutaties">
        {[['all', 'Alles'], ['kasgeld', 'Handmatig'], ['payment', 'Betalingen'], ['salary', 'Salaris']].map(([value, label]) => <button key={value} type="button"
          onClick={() => { setSourceFilter(value); setPage(1); }} data-testid={`kasgeld-filter-${value}`} aria-pressed={sourceFilter === value}
          className={`min-h-11 rounded-xl px-4 text-sm font-bold ${sourceFilter === value ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-700'}`}>{label}</button>)}
      </div>
      <p className="text-xs text-slate-500">Overzicht toont maximaal 100 handmatige mutaties en 100 betalingen.</p>
      {error && <div role="alert" data-testid="kasgeld-err" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{error}</div>}
      {!error && loading && <Loader2 className="mx-auto my-8 h-7 w-7 animate-spin text-[#FF5C00]" data-testid="kasgeld-loading" />}
      {!error && !loading && <>
        <div className="overflow-x-auto rounded-xl border border-slate-200" data-testid="kasgeld-table">
          <table className="w-full min-w-[950px] table-fixed text-left">
            <thead className="bg-slate-100 text-sm font-bold text-slate-700"><tr>
              {['Datum', 'Omschrijving', 'Bron', 'Methode', 'Medewerker', 'Bedrag', 'Status', 'Acties'].map((label) => <th key={label} scope="col" className="border-r border-slate-200 px-3 py-4 last:w-[180px] last:border-r-0">{label}</th>)}
            </tr></thead>
            {filtered.slice(start, start + KIOSK_TABLE_PAGE_SIZE).map((item) => <MutationRow key={item.id} item={item}
              canManage={canManage} onEdit={onEdit} onDelete={onDelete} onPrint={onPrint}
              onPrintPayment={onPrintPayment} onDeletePayment={onDeletePayment} onPrintStatus={onPrintStatus} printStatus={printStatuses[item.id]} />)}
          </table>
        </div>
        {!filtered.length && <p className="rounded-2xl bg-slate-50 py-12 text-center text-sm font-semibold text-slate-500" data-testid="kasgeld-empty">Geen mutaties gevonden.</p>}
        <KioskTablePagination count={filtered.length} page={currentPage} setPage={setPage} unit="mutaties" label="Pagina's kasgeld" />
      </>}
    </section>
  );
}
