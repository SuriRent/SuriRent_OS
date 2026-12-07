import { ArrowLeft, Check, ChevronDown, Loader2, Play, Plus, RotateCcw, Search, Trash2, X } from 'lucide-react';
import { useState } from 'react';
import { fmtMoney } from '../lib/api';
import KioskTablePagination, { KIOSK_TABLE_PAGE_SIZE } from './KioskTablePagination';

const STATUS = { open: 'Open', in_progress: 'In behandeling', done: 'Afgerond' };
const PRIORITY = { low: 'Laag', medium: 'Normaal', high: 'Hoog', urgent: 'Urgent' };
const STATUS_STYLE = { open: 'bg-blue-50 text-blue-700', in_progress: 'bg-amber-50 text-amber-700', done: 'bg-emerald-50 text-emerald-700' };
export const maintenanceApartmentKey = (item) => item.apartment_id ? `apartment:${item.apartment_id}` : `ticket:${item.id}`;

function TicketRow({ ticket, onStatus, onDelete }) {
  const [expanded, setExpanded] = useState(false);
  return <tbody>
    <tr className="border-t border-slate-100 bg-white text-sm text-slate-900" data-testid={`maint-card-${ticket.id}`}>
      <td className="break-words border-r border-slate-100 px-3 py-3">{ticket.title || '—'}</td>
      <td className="break-words border-r border-slate-100 px-3 py-3">{ticket.description || '—'}</td>
      <td className="border-r border-slate-100 px-3 py-3">{PRIORITY[ticket.priority] || ticket.priority || '—'}</td>
      <td className="border-r border-slate-100 px-3 py-3"><span className={`rounded-full px-3 py-1 text-xs font-bold ${STATUS_STYLE[ticket.status] || 'bg-slate-100 text-slate-700'}`}>{STATUS[ticket.status] || ticket.status || '—'}</span></td>
      <td className="border-r border-slate-100 px-3 py-3">{ticket.created_at ? new Date(ticket.created_at).toLocaleDateString('nl-NL') : '—'}</td>
      <td className="whitespace-nowrap border-r border-slate-100 px-3 py-3">{ticket.cost > 0 ? fmtMoney(ticket.cost, ticket.currency) : '—'}</td>
      <td className="px-3 py-3"><button type="button" onClick={() => setExpanded(!expanded)} aria-expanded={expanded}
        aria-label={`Bekijk acties voor ${ticket.title || 'ticket'}`} data-testid={`maint-actions-${ticket.id}`}
        className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-orange-200 px-3 text-sm font-bold text-[#FF5C00]">Bekijk <ChevronDown className="h-4 w-4" /></button></td>
    </tr>
    {expanded && <tr className="border-t border-slate-100 bg-slate-50"><td colSpan={7} className="px-3 py-2">
      <div className="flex items-center gap-2">
        {ticket.status === 'open' && <button type="button" onClick={() => onStatus(ticket.id, 'in_progress')} aria-label="Start" title="Start" data-testid={`maint-start-${ticket.id}`}
          className="flex h-11 w-11 items-center justify-center rounded-xl bg-amber-50 text-amber-700"><Play className="h-5 w-5" /></button>}
        {ticket.status !== 'done' && <button type="button" onClick={() => onStatus(ticket.id, 'done')} aria-label="Afronden" title="Afronden" data-testid={`maint-done-${ticket.id}`}
          className="flex h-11 w-11 items-center justify-center rounded-xl bg-emerald-50 text-emerald-700"><Check className="h-5 w-5" /></button>}
        {ticket.status === 'done' && <button type="button" onClick={() => onStatus(ticket.id, 'open')} aria-label="Heropen" title="Heropen" data-testid={`maint-reopen-${ticket.id}`}
          className="flex h-11 w-11 items-center justify-center rounded-xl bg-slate-100 text-slate-700"><RotateCcw className="h-5 w-5" /></button>}
        <button type="button" onClick={() => onDelete(ticket.id)} aria-label="Verwijderen" title="Verwijderen" data-testid={`maint-delete-${ticket.id}`}
          className="flex h-11 w-11 items-center justify-center rounded-xl bg-red-50 text-red-600"><Trash2 className="h-5 w-5" /></button>
      </div>
    </td></tr>}
  </tbody>;
}

export default function KioskMaintenanceDesktop({ items, apartments, loading, error, filter, setFilter, search, setSearch,
  selectedKey, onSelect, onBack, showBackButton, page, setPage, detailPage, setDetailPage, onNew, onStatus, onDelete }) {
  const apartmentById = new Map(apartments.map((apartment) => [apartment.id, apartment]));
  const term = search.trim().toLocaleLowerCase('nl');
  const matches = (ticket) => {
    const apartment = apartmentById.get(ticket.apartment_id);
    return (filter === 'all' || ticket.status === filter)
      && (!term || [ticket.title, ticket.description, ticket.apartment_number, apartment?.number, apartment?.tenant_name]
        .some((value) => String(value || '').toLocaleLowerCase('nl').includes(term)));
  };
  const grouped = new Map();
  for (const ticket of items) {
    const key = maintenanceApartmentKey(ticket);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(ticket);
  }
  const groups = [...grouped].map(([key, tickets]) => ({ key, tickets, matched: tickets.filter(matches) }))
    .filter((group) => group.matched.length);
  const selected = selectedKey ? grouped.get(selectedKey) : null;
  const selectedRows = selected ? [...selected].sort((a, b) => Number(matches(b)) - Number(matches(a))) : [];
  const count = selected ? selectedRows.length : groups.length;
  const currentPage = selected ? detailPage : page;
  const safePage = Math.min(currentPage, Math.max(1, Math.ceil(count / KIOSK_TABLE_PAGE_SIZE)));
  const start = (safePage - 1) * KIOSK_TABLE_PAGE_SIZE;
  const apartment = selected && apartmentById.get(selected[0].apartment_id);
  return (
    <section className="space-y-4 pb-2" data-testid={selected ? 'kiosk-maint-detail' : 'kiosk-maint-list'}>
      {selected ? <>
        <div className="flex items-center gap-3 rounded-2xl border border-slate-100 bg-white p-4 shadow-sm">
          <div className="min-w-0 flex-1">
            <p className="text-xs font-black uppercase tracking-widest text-[#FF5C00]">Appartement · Onderhoud</p>
            <h1 className="mt-0.5 truncate text-xl font-black text-slate-900">{selected[0].apartment_number || apartment?.number || 'Onbekend appartement'}</h1>
            {apartment?.tenant_name && <p className="truncate text-sm font-semibold text-slate-500">{apartment.tenant_name}</p>}
          </div>
          {showBackButton && <button type="button" onClick={onBack} data-testid="kiosk-maint-detail-back"
            className="inline-flex h-11 items-center gap-2 rounded-xl border border-slate-200 px-3 font-bold text-slate-700"><ArrowLeft className="h-4 w-4" /> Terug</button>}
        </div>
        <div className="rounded-2xl border border-slate-100 bg-white p-2 text-sm font-bold"><span className="inline-flex min-h-11 items-center rounded-xl bg-[#FF5C00] px-4 text-white">Tickets ({selected.length})</span></div>
      </> : <>
        <div className="flex flex-wrap gap-3">
          <label className="flex min-h-14 min-w-[220px] flex-1 items-center rounded-xl border border-slate-200 bg-slate-50 px-3">
            <Search className="h-5 w-5 shrink-0 text-slate-400" />
            <input value={search} onChange={(event) => { setSearch(event.target.value); setPage(1); }} aria-label="Zoek ticket of appartement"
              placeholder="Zoek ticket, appartement of huurder…" data-testid="maint-search"
              className="min-w-0 flex-1 !border-0 !bg-transparent !px-3 text-sm outline-none !shadow-none" />
            {search && <button type="button" onClick={() => { setSearch(''); setPage(1); }} aria-label="Zoekopdracht wissen" className="flex h-11 w-11 items-center justify-center"><X className="h-4 w-4" /></button>}
          </label>
          <button type="button" onClick={onNew} data-testid="maint-new-btn"
            className="inline-flex min-h-12 items-center gap-2 rounded-2xl bg-[#FF5C00] px-4 text-sm font-black text-white"><Plus className="h-4 w-4" /> Nieuw ticket</button>
        </div>
        <div className="flex flex-wrap gap-2" data-testid="maint-filter-bar">
          {[['all', 'Alle'], ['open', 'Open'], ['in_progress', 'Bezig'], ['done', 'Afgerond']].map(([value, label]) => <button key={value} type="button"
            onClick={() => { setFilter(value); setPage(1); }} data-testid={`maint-filter-${value}`} aria-pressed={filter === value}
            className={`min-h-11 rounded-xl px-4 text-sm font-bold ${filter === value ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-700'}`}>
            {label} <span>{value === 'all' ? items.length : items.filter((item) => item.status === value).length}</span></button>)}
        </div>
        <p className="text-xs text-slate-500">Per appartement wordt het nieuwste of gezochte ticket getoond.</p>
      </>}
      {error && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm font-semibold text-red-700">{error}</p>}
      {loading && <Loader2 className="mx-auto my-8 h-7 w-7 animate-spin text-[#FF5C00]" />}
      {!loading && !error && <>
        {items.length >= 500 && <p role="status" className="rounded-xl bg-amber-50 p-3 text-sm text-amber-800">Dit overzicht toont maximaal 500 tickets en kan onvolledig zijn.</p>}
        <div className="overflow-x-auto rounded-xl border border-slate-200" data-testid={selected ? 'kiosk-maint-detail-table' : 'kiosk-maint-table'}>
          <table className="w-full min-w-[950px] table-fixed text-left">
            <thead className="bg-slate-100 text-sm font-bold text-slate-700"><tr>
              {(selected ? ['Ticket', 'Omschrijving', 'Prioriteit', 'Status', 'Datum', 'Kosten', 'Acties'] : ['Appartement', 'Huurder', 'Ticket', 'Prioriteit', 'Status', 'Datum', 'Acties']).map((label) =>
                <th key={label} scope="col" className="border-r border-slate-200 px-3 py-4 last:border-r-0">{label}</th>)}
            </tr></thead>
            {selected ? selectedRows.slice(start, start + KIOSK_TABLE_PAGE_SIZE).map((ticket) =>
              <TicketRow key={ticket.id} ticket={ticket} onStatus={onStatus} onDelete={onDelete} />)
              : groups.slice(start, start + KIOSK_TABLE_PAGE_SIZE).map((group) => {
                const ticket = group.matched[0];
                const apt = apartmentById.get(ticket.apartment_id);
                return <tbody key={group.key}><tr className="border-t border-slate-100 bg-white text-sm text-slate-900" data-testid={`maint-apartment-${group.key}`}>
                  <td className="break-words border-r border-slate-100 px-3 py-3">{ticket.apartment_number || apt?.number || 'Onbekend appartement'}</td>
                  <td className="break-words border-r border-slate-100 px-3 py-3">{apt?.tenant_name || '—'}</td>
                  <td className="break-words border-r border-slate-100 px-3 py-3">{ticket.title || '—'}</td>
                  <td className="border-r border-slate-100 px-3 py-3">{PRIORITY[ticket.priority] || ticket.priority || '—'}</td>
                  <td className="border-r border-slate-100 px-3 py-3"><span className={`rounded-full px-3 py-1 text-xs font-bold ${STATUS_STYLE[ticket.status] || 'bg-slate-100 text-slate-700'}`}>{STATUS[ticket.status] || ticket.status || '—'}</span></td>
                  <td className="border-r border-slate-100 px-3 py-3">{ticket.created_at ? new Date(ticket.created_at).toLocaleDateString('nl-NL') : '—'}</td>
                  <td className="px-3 py-3"><button type="button" onClick={() => { setDetailPage(1); onSelect(group.key); }}
                    data-testid={`maint-open-${group.key}`} aria-label={`Bekijk tickets voor ${ticket.apartment_number || apt?.number || 'appartement'}`}
                    className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-orange-200 px-3 text-sm font-bold text-[#FF5C00]">Bekijk <ChevronDown className="h-4 w-4" /></button></td>
                </tr></tbody>;
              })}
          </table>
        </div>
        {!count && <p className="rounded-2xl bg-slate-50 py-12 text-center text-sm font-semibold text-slate-500" data-testid="maint-empty">Geen tickets gevonden.</p>}
        <KioskTablePagination count={count} page={currentPage} setPage={selected ? setDetailPage : setPage}
          unit={selected ? 'tickets' : 'appartementen'} label={selected ? "Pagina's onderhoudstickets" : "Pagina's appartementen"} />
      </>}
    </section>
  );
}
