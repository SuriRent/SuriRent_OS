import { Check, Loader2, Play, Plus, RotateCcw, Search, Trash2, X } from 'lucide-react';
import { fmtMoney } from '../lib/api';
import { FxIconBtn, FxRow } from './KioskFx';
import KioskTablePagination, { KIOSK_TABLE_PAGE_SIZE } from './KioskTablePagination';

const STATUS = { open: 'Open', in_progress: 'In behandeling', done: 'Afgerond' };
const TONE = { open: 'orange', in_progress: 'amber', done: 'green' };
const PRIORITY = { low: 'Laag', medium: 'Normaal', high: 'Hoog', urgent: 'Urgent' };

export default function KioskMaintenanceDesktop({ items, apartments, loading, error, filter, setFilter, search, setSearch,
  page, setPage, onNew, onStatus, onDelete }) {
  const apartmentById = new Map(apartments.map((apartment) => [apartment.id, apartment]));
  const term = search.trim().toLocaleLowerCase('nl');
  const rows = items.filter((ticket) => {
    const apartment = apartmentById.get(ticket.apartment_id);
    return (filter === 'all' || ticket.status === filter)
      && (!term || [ticket.title, ticket.description, ticket.apartment_number, apartment?.number, apartment?.tenant_name]
        .some((value) => String(value || '').toLocaleLowerCase('nl').includes(term)));
  });
  const currentPage = Math.min(page, Math.max(1, Math.ceil(rows.length / KIOSK_TABLE_PAGE_SIZE)));
  const start = (currentPage - 1) * KIOSK_TABLE_PAGE_SIZE;
  return (
    <section className="space-y-4 pb-2" data-testid="kiosk-maint-list">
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
      {error && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm font-semibold text-red-700">{error}</p>}
      {loading && <Loader2 className="mx-auto my-8 h-7 w-7 animate-spin text-[#FF5C00]" />}
      {!loading && !error && <>
        {items.length >= 500 && <p role="status" className="rounded-xl bg-amber-50 p-3 text-sm text-amber-800">Dit overzicht toont maximaal 500 tickets en kan onvolledig zijn.</p>}
        <div className="space-y-2" data-testid="kiosk-maint-table">
          {rows.slice(start, start + KIOSK_TABLE_PAGE_SIZE).map((ticket) => {
            const apartment = apartmentById.get(ticket.apartment_id);
            return <FxRow key={ticket.id} testId={`maint-card-${ticket.id}`} wrapText tenantId={apartment?.tenant_id}
              tenantName={apartment?.tenant_name} tenantPhotoUrl={apartment?.tenant_avatar_url || apartment?.tenant_id_photo_url}
              title={ticket.title} sub={`Appt. ${ticket.apartment_number || apartment?.number || '—'}${apartment?.tenant_name ? ` · ${apartment.tenant_name}` : ''} · Prioriteit ${(PRIORITY[ticket.priority] || ticket.priority || '').toLowerCase()}`}
              meta={`${ticket.created_at ? new Date(ticket.created_at).toLocaleDateString('nl-NL') : '—'}${ticket.description ? ` · ${ticket.description}` : ''}`}
              amount={ticket.cost > 0 ? fmtMoney(ticket.cost, ticket.currency) : undefined}
              status={STATUS[ticket.status] || ticket.status} tone={TONE[ticket.status]}
              actions={<>
                {ticket.status === 'open' && <FxIconBtn onClick={() => onStatus(ticket.id, 'in_progress')} title="Start" testId={`maint-start-${ticket.id}`}><Play className="w-4 h-4" /></FxIconBtn>}
                {ticket.status !== 'done' && <FxIconBtn onClick={() => onStatus(ticket.id, 'done')} title="Afronden" testId={`maint-done-${ticket.id}`}><Check className="w-4 h-4" /></FxIconBtn>}
                {ticket.status === 'done' && <FxIconBtn onClick={() => onStatus(ticket.id, 'open')} title="Heropen" testId={`maint-reopen-${ticket.id}`}><RotateCcw className="w-4 h-4" /></FxIconBtn>}
                <FxIconBtn onClick={() => onDelete(ticket.id)} danger title="Verwijderen" testId={`maint-delete-${ticket.id}`}><Trash2 className="w-4 h-4" /></FxIconBtn>
              </>} />;
          })}
        </div>
        {!rows.length && <p className="rounded-2xl bg-slate-50 py-12 text-center text-sm font-semibold text-slate-500" data-testid="maint-empty">Geen tickets gevonden.</p>}
        <KioskTablePagination count={rows.length} page={currentPage} setPage={setPage} unit="tickets" label="Pagina's onderhoudstickets" />
      </>}
    </section>
  );
}
