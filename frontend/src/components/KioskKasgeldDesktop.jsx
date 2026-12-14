import { useState } from 'react';
import { ArrowDownLeft, ArrowUpRight, Image, Loader2, MoreHorizontal, Pencil, Plus, Search, Trash2, X } from 'lucide-react';
import { fmtMoney } from '../lib/api';
import { CUSTOMER_METHOD_LABELS } from '../lib/customer-display';
import { PrintChoiceMenu } from './PrintChoiceMenu';
import { KioskReceiptImageButton } from './KioskReceiptImageButton';
import KioskTablePagination, { KIOSK_TABLE_PAGE_SIZE } from './KioskTablePagination';

export function methodLabel(item) {
  if (item.source === 'salary') return 'Kasgeld';
  if (item.source !== 'payment' && item.source !== 'deposit') return 'Contant';
  const method = String(item.method || '').trim();
  const key = method.toLowerCase();
  if (key === 'uni5pay_link') return 'Online betaling · Uni5Pay+';
  if (key === 'uni5pay_qr') return 'Online betaling · Uni5Pay+ QR';
  if (key === 'borgverrekening') return 'Borgverrekening';
  if (key === 'bank') return 'Bankoverschrijving';
  return CUSTOMER_METHOD_LABELS[key] || method || 'Onbekend';
}

function MutationRow({ item, canManage, onEdit, onDelete, onPrint, onPrintPayment, onDeletePayment, onPrintStatus, printStatus }) {
  const [actionsOpen, setActionsOpen] = useState(false);
  const isPayment = item.source === 'payment';
  const isSalary = item.source === 'salary';
  const isDeposit = item.source === 'deposit';
  const isIn = item.type === 'in';
  const canAct = canManage && !isSalary && !isDeposit && (!isPayment || item.payment_id);
  const date = item.entry_date || item.created_at;
  const parsedDate = date ? new Date(date) : null;
  const dateLabel = parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate.toLocaleDateString('nl-NL') : 'Datum onbekend';
  const source = isSalary ? 'Salaris' : isDeposit ? 'Borg' : isPayment ? 'Betaling' : 'Handmatig';
  const method = methodLabel(item);
  const status = item.excluded_from_balance ? 'Niet in saldo' : isIn ? 'Ontvangen' : 'Uitgave';
  const description = item.description || item.category || '—';
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-slate-100 px-3 py-2" data-cash-row data-testid={`kasgeld-row-${item.id}`}>
      <div className={`flex h-[40px] w-[40px] shrink-0 items-center justify-center rounded-xl ${item.excluded_from_balance ? 'bg-slate-100 text-slate-500' : isIn ? 'bg-emerald-100 text-emerald-700' : 'bg-red-100 text-red-600'}`}>
        {isIn ? <ArrowUpRight className="h-5 w-5" /> : <ArrowDownLeft className="h-5 w-5" />}
      </div>
      <div className="min-w-[220px] flex-1">
        <p className="break-words text-sm font-bold text-slate-900">{description}</p>
        <p className="mt-1 text-xs text-slate-500">
          {[dateLabel, source, method, item.created_by_name && `Door ${item.created_by_name}`].filter(Boolean).join(' · ')}
        </p>
        {item.payment_ref && !description.includes(item.payment_ref) && <p className="mt-1 text-xs text-slate-500">Bon {item.payment_ref}</p>}
        {printStatus && <p role="status" data-testid={`kasgeld-print-status-${item.id}`}
          className={`mt-1 text-xs ${printStatus.kind === 'err' ? 'text-red-600' : 'text-slate-600'}`}>{printStatus.msg}</p>}
      </div>
      <div className="min-w-[120px] text-right">
        <p className={`whitespace-nowrap text-base font-black tabular-nums ${item.excluded_from_balance ? 'text-slate-500' : isIn ? 'text-emerald-700' : 'text-red-600'}`}>
          {isIn ? '+' : '−'}{fmtMoney(item.amount, item.currency)}
        </p>
        <span className={`inline-flex rounded-full px-2 py-0.5 text-[12px] font-bold ${item.excluded_from_balance ? 'bg-slate-100 text-slate-600' : isIn ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-700'}`}>{status}</span>
      </div>
      {canAct && <div className="flex shrink-0 items-center gap-2">
        <PrintChoiceMenu paymentId={isPayment ? item.payment_id : `kasgeld-${item.id}`} iconOnly showLocal
          remoteUrl={isPayment ? undefined : `/kiosk/kasgeld/${item.id}/remote-print`}
          printDataUrl={isPayment ? undefined : `/kiosk/kasgeld/${item.id}/print-data`}
          onLocal={() => isPayment ? onPrintPayment(item) : onPrint(item.id)}
          onStatus={(value) => onPrintStatus(item.id, value)} />
        <button type="button" onClick={() => setActionsOpen(!actionsOpen)}
          aria-label={`Meer acties voor ${description}`} aria-expanded={actionsOpen} aria-controls={`kasgeld-actions-${item.id}`}
          data-testid={`kasgeld-row-actions-${item.id}`}
          className="flex h-11 w-11 items-center justify-center rounded-xl bg-slate-100 text-slate-700 hover:bg-orange-50">
          <MoreHorizontal className="h-5 w-5" />
        </button>
      </div>}
      {canAct && actionsOpen && <div id={`kasgeld-actions-${item.id}`} className="flex w-full flex-wrap justify-end gap-2">
        {isPayment ? <KioskReceiptImageButton paymentId={item.payment_id} filename={`bon-${item.payment_ref || item.payment_id}.jpg`}
          testId={`kasgeld-payment-image-${item.id}`}
          className="flex min-h-11 items-center gap-2 rounded-xl bg-slate-100 px-3 text-sm font-bold text-slate-700 hover:bg-orange-50"><Image className="h-4 w-4" /> Bon bekijken</KioskReceiptImageButton>
          : <button type="button" onClick={() => onEdit(item)} aria-label="Bewerken" data-testid={`kasgeld-row-edit-${item.id}`}
            className="flex min-h-11 items-center gap-2 rounded-xl bg-slate-100 px-3 text-sm font-bold text-slate-700 hover:bg-orange-50"><Pencil className="h-4 w-4" /> Bewerken</button>}
        <button type="button" onClick={() => isPayment ? onDeletePayment(item) : onDelete(item)}
          aria-label={isPayment ? 'Betaling verwijderen' : 'Verwijderen'} data-testid={`kasgeld-row-delete-${item.id}`}
          className="flex min-h-11 items-center gap-2 rounded-xl bg-slate-100 px-3 text-sm font-bold text-slate-700 hover:bg-red-50 hover:text-red-600"><Trash2 className="h-4 w-4" /> Verwijderen</button>
      </div>}
      {canManage && isPayment && !item.payment_id && <span role="alert" className="text-xs text-red-600">Betaling niet beschikbaar</span>}
      {isSalary && <span className="text-xs text-slate-500">Beheer via Werknemers</span>}
      {isDeposit && <span className="text-xs text-slate-500">Beheer via Borg</span>}
    </div>
  );
}

function MonthRows({ group, rowProps }) {
  const [page, setPage] = useState(1);
  const currentPage = Math.min(page, Math.max(1, Math.ceil(group.items.length / KIOSK_TABLE_PAGE_SIZE)));
  const start = (currentPage - 1) * KIOSK_TABLE_PAGE_SIZE;
  return (
    <div id={`kasgeld-month-items-${group.key}`} data-testid={`kasgeld-month-items-${group.key}`}>
      {group.items.slice(start, start + KIOSK_TABLE_PAGE_SIZE).map((item) => <MutationRow key={item.id} item={item}
        {...rowProps} printStatus={rowProps.printStatuses[item.id]} />)}
      {group.items.length > KIOSK_TABLE_PAGE_SIZE && <div className="border-t border-slate-100 p-3">
        <KioskTablePagination count={group.items.length} page={currentPage} setPage={setPage} unit="mutaties" label={`Pagina's ${group.label}`} />
      </div>}
    </div>
  );
}

export default function KioskKasgeldDesktop({ items, balances, loading, error, sourceFilter, setSourceFilter,
  canManage, onNew, onEdit, onDelete, onPrint, onPrintPayment, onDeletePayment, onPrintStatus, printStatuses }) {
  const [search, setSearch] = useState('');
  const [openedMonth, setOpenedMonth] = useState(undefined);
  const term = search.trim().toLocaleLowerCase('nl');
  const filtered = items.filter((item) => (sourceFilter === 'all' || (item.source || 'kasgeld') === sourceFilter)
    && (!term || [item.description, item.category, item.method, methodLabel(item), item.created_by_name, item.payment_ref, item.currency]
      .some((value) => String(value || '').toLocaleLowerCase('nl').includes(term))));
  const groups = new Map();
  for (const item of filtered) {
    const rawDate = item.entry_date || item.created_at;
    const date = rawDate ? new Date(rawDate) : null;
    const valid = date && !Number.isNaN(date.getTime());
    const key = valid ? `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}` : 'unknown';
    const label = valid ? date.toLocaleDateString('nl-NL', { month: 'long', year: 'numeric' }) : 'Datum onbekend';
    if (!groups.has(key)) groups.set(key, { key, label, items: [] });
    groups.get(key).items.push(item);
  }
  const monthGroups = [...groups.values()].sort((a, b) => a.key === 'unknown' ? 1 : b.key === 'unknown' ? -1 : b.key.localeCompare(a.key));
  const now = new Date();
  const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const activeMonth = openedMonth === undefined || !groups.has(openedMonth)
    ? (groups.has(currentMonth) ? currentMonth : monthGroups[0]?.key)
    : openedMonth;
  const rowProps = { canManage, onEdit, onDelete, onPrint, onPrintPayment, onDeletePayment, onPrintStatus, printStatuses };
  const changeSearch = (value) => { setSearch(value); setOpenedMonth(undefined); };
  return (
    <section className="space-y-2 pb-2" data-testid="kiosk-kasgeld-desktop">
      <div className="grid grid-cols-3 gap-2" data-testid="kasgeld-fx-stats">
        {['SRD', 'USD', 'EUR'].map((currency) => <div key={currency} className="rounded-xl border border-slate-100 bg-white px-3 py-2" data-testid={`kasgeld-bal-${currency}`}>
          <p className="text-xs font-bold uppercase text-slate-500">Saldo {currency}</p>
          <p className="text-base font-black text-slate-900">{fmtMoney(balances[currency] || 0, currency)}</p>
        </div>)}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex min-h-11 min-w-[220px] flex-1 items-center rounded-xl border border-slate-200 bg-slate-50 px-3 focus-within:border-[#FF5C00]">
          <Search className="h-5 w-5 shrink-0 text-slate-400" />
          <input value={search} onChange={(event) => changeSearch(event.target.value)} aria-label="Zoek mutatie"
            placeholder="Zoek omschrijving, kwitantie of medewerker…" data-testid="kasgeld-search"
            className="min-w-0 flex-1 !border-0 !bg-transparent !px-3 text-sm outline-none !shadow-none" />
          {search && <button type="button" onClick={() => changeSearch('')} aria-label="Zoekopdracht wissen" className="flex h-11 w-11 items-center justify-center"><X className="h-4 w-4" /></button>}
        </label>
        <button type="button" onClick={onNew} data-testid="kasgeld-new-btn" className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-orange-500 px-4 text-sm font-black text-white hover:bg-orange-600"><Plus className="h-4 w-4" /> Nieuwe mutatie</button>
      </div>
      <div className="flex flex-wrap gap-2" role="group" aria-label="Filter mutaties">
        {[['all', 'Alles'], ['kasgeld', 'Handmatig'], ['payment', 'Betalingen'], ['deposit', 'Borg'], ['salary', 'Salaris']].map(([value, label]) => <button key={value} type="button"
          onClick={() => { setSourceFilter(value); setOpenedMonth(undefined); }} data-testid={`kasgeld-filter-${value}`} aria-pressed={sourceFilter === value}
          className={`min-h-11 rounded-xl px-4 text-sm font-bold ${sourceFilter === value ? 'bg-orange-500 text-white' : 'bg-slate-100 text-slate-700'}`}>{label}</button>)}
      </div>
      <p className="text-xs text-slate-500">Overzicht toont maximaal 200 recente regels, waaronder maximaal 100 borgontvangsten. Het saldo wordt apart berekend.</p>
      {error && <div role="alert" data-testid="kasgeld-err" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{error}</div>}
      {!error && loading && <Loader2 className="mx-auto my-8 h-7 w-7 animate-spin text-[#FF5C00]" data-testid="kasgeld-loading" />}
      {!error && !loading && <>
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-base font-black text-slate-900">Mutaties per maand</h3>
          <span className="rounded-full bg-orange-50 px-3 py-1 text-xs font-bold text-orange-700">{filtered.length} {filtered.length === 1 ? 'mutatie' : 'mutaties'}</span>
        </div>
        {!filtered.length && <p className="rounded-2xl bg-slate-50 py-12 text-center text-sm font-semibold text-slate-500" data-testid="kasgeld-empty">Geen mutaties gevonden.</p>}
        {!!monthGroups.length && <>
          <div className="flex gap-2 overflow-x-auto pb-1" role="group" aria-label="Kies maand" data-testid="kasgeld-months">
            {monthGroups.map((group) => <button key={group.key} type="button" onClick={() => setOpenedMonth(group.key)}
              aria-pressed={activeMonth === group.key} data-testid={`kasgeld-month-toggle-${group.key}`}
              className={`min-h-11 shrink-0 rounded-xl px-3 text-sm font-bold capitalize ${activeMonth === group.key ? 'bg-orange-500 text-white' : 'bg-white text-slate-700'}`}>
              {group.label} <span className="ml-1">({group.items.length})</span>
            </button>)}
          </div>
          {monthGroups.filter((group) => group.key === activeMonth).map((group) =>
            <div key={group.key} className="overflow-hidden rounded-xl border border-slate-200 bg-white" data-testid={`kasgeld-month-${group.key}`}>
              <MonthRows key={`${group.key}-${sourceFilter}-${term}`} group={group} rowProps={rowProps} />
            </div>)}
        </>}
      </>}
    </section>
  );
}
