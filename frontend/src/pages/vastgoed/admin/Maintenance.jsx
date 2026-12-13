import { useState, useCallback, useEffect } from 'react';
import { FxRow, FxEmpty, FxIconBtn } from '../../../components/KioskFx';
import { useEmbedConfirm } from '../../../components/EmbedConfirm';
import { useDeepLink, flashElement } from '../../../lib/deep-link';
import { Plus, X, Check, Loader2, Wrench, Trash2, Play, RotateCcw, Search } from 'lucide-react';
import { api, formatError, fmtMoney } from '../../../lib/api';
import { useApiSWR } from '../../../lib/swr';
import KeyboardSafeModal from '../../../components/KeyboardSafeModal';
import KioskMaintenanceDesktop, { maintenanceApartmentKey } from '../../../components/KioskMaintenanceDesktop';
import { KIOSK_TABLE_PAGE_SIZE } from '../../../components/KioskTablePagination';

function PageHeader({ title, subtitle, action }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-3 mb-6">
      <div>
        <h1 className="text-2xl md:text-3xl font-black text-slate-900 tracking-tight">{title}</h1>
        {subtitle && <p className="text-sm text-slate-500 mt-1">{subtitle}</p>}
      </div>
      {action}
    </div>
  );
}

function MaintenanceForm({ apartments, onCancel, onSaved, portalToBody = false }) {
  const [data, setData] = useState({
    apartment_id: '', title: '', description: '', priority: 'medium', cost: 0, currency: 'SRD',
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const save = async () => {
    setLoading(true); setError('');
    try {
      const { data: r } = await api.post('/maintenance', { ...data, cost: parseFloat(data.cost) || 0 });
      onSaved(r);
    } catch (e) { setError(formatError(e)); }
    finally { setLoading(false); }
  };
  return (
    <KeyboardSafeModal onClose={onCancel} testId="maint-modal" maxWidthClass="sm:max-w-lg" portalToBody={portalToBody}>
      <KeyboardSafeModal.Header>
        <div className="flex items-center justify-between">
          <h3 className="text-xl font-black text-slate-900">Nieuw onderhoudsticket</h3>
          <button type="button" onClick={onCancel} aria-label="Sluiten" className="w-9 h-9 rounded-full bg-slate-100 flex items-center justify-center"><X className="w-4 h-4" /></button>
        </div>
      </KeyboardSafeModal.Header>
      <KeyboardSafeModal.Body>
        {error && <div className="mb-4 p-2.5 bg-red-50 border border-red-200 text-red-600 rounded-xl text-sm">{error}</div>}
        <div className="space-y-3">
          <div>
            <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Appartement *</label>
            <select value={data.apartment_id} onChange={(e) => setData({ ...data, apartment_id: e.target.value })}
              data-testid="maint-apt" required
              className="w-full mt-1 h-12 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none bg-white">
              <option value="">— Kies appartement —</option>
              {apartments.map((a) => <option key={a.id} value={a.id}>{a.number} {a.address ? `— ${a.address}` : ''}</option>)}
            </select>
          </div>
          <div>
            <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Titel *</label>
            <input value={data.title} onChange={(e) => setData({ ...data, title: e.target.value })} data-testid="maint-title" required
              className="w-full mt-1 h-12 px-4 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none"
              placeholder="Bv. Lekkende kraan keuken" />
          </div>
          <div>
            <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Omschrijving</label>
            <textarea rows={3} value={data.description} onChange={(e) => setData({ ...data, description: e.target.value })} data-testid="maint-desc"
              className="w-full mt-1 px-4 py-2 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none resize-none" />
          </div>
          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Prioriteit</label>
              <select value={data.priority} onChange={(e) => setData({ ...data, priority: e.target.value })} data-testid="maint-priority"
                className="w-full mt-1 h-12 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none bg-white">
                <option value="low">Laag</option>
                <option value="medium">Normaal</option>
                <option value="high">Hoog</option>
              </select>
            </div>
            <div>
              <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Kosten</label>
              <input type="number" step="0.01" value={data.cost} onChange={(e) => setData({ ...data, cost: e.target.value })}
                data-testid="maint-cost" inputMode="decimal"
                className="w-full mt-1 h-12 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none" />
            </div>
            <div>
              <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Valuta</label>
              <select value={data.currency} onChange={(e) => setData({ ...data, currency: e.target.value })} data-testid="maint-currency"
                className="w-full mt-1 h-12 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none bg-white">
                <option value="SRD">SRD</option><option value="USD">USD</option><option value="EUR">EUR</option>
              </select>
            </div>
          </div>
        </div>
      </KeyboardSafeModal.Body>
      <KeyboardSafeModal.Footer className="flex gap-3">
        <button onClick={onCancel} className="flex-1 h-12 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold">Annuleren</button>
        <button onClick={save} disabled={loading || !data.apartment_id || !data.title} data-testid="maint-save"
          className="flex-1 h-12 rounded-xl bg-[#FF5C00] hover:bg-[#E05200] text-white font-bold flex items-center justify-center gap-2 disabled:opacity-50">
          {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
          Ticket aanmaken
        </button>
      </KeyboardSafeModal.Footer>
    </KeyboardSafeModal>
  );
}

const PRIO_COLORS = {
  low: 'bg-slate-100 text-slate-600',
  medium: 'bg-amber-100 text-amber-700',
  high: 'bg-red-100 text-red-700',
};
const STATUS_COLORS = {
  open: 'bg-blue-100 text-blue-700',
  in_progress: 'bg-amber-100 text-amber-700',
  done: 'bg-emerald-100 text-emerald-700',
};
const STATUS_LABELS = {
  open: 'Open', in_progress: 'In behandeling', done: 'Afgerond',
};

export default function Maintenance({ embedded = false, onDetailNavigationChange }) {
  const [askConfirm, confirmNode] = useEmbedConfirm(embedded);
  // SWR + SSE live-sync — geen polling meer, geen 30s intervals.
  const { data: itemsRaw, error: itemsError, isValidating: itemsValidating, mutate: refetchItems } = useApiSWR('/maintenance');
  const { data: aptsRaw, error: aptsError, mutate: refetchApts } = useApiSWR('/apartments');
  const items = Array.isArray(itemsRaw) ? itemsRaw : [];
  const apartments = Array.isArray(aptsRaw) ? aptsRaw : [];
  const [creating, setCreating] = useState(false);
  const [filter, setFilter] = useState('all');
  const [fxQ, setFxQ] = useState('');
  const [desktopViewport, setDesktopViewport] = useState(() => typeof window !== 'undefined' && window.innerWidth >= 768);
  const [selectedApartment, setSelectedApartment] = useState(null);
  const [page, setPage] = useState(1);
  const [detailPage, setDetailPage] = useState(1);
  const [pendingTicket, setPendingTicket] = useState(null);
  const [actionError, setActionError] = useState('');
  const desktopKiosk = embedded && desktopViewport;
  useEffect(() => {
    const update = () => setDesktopViewport(window.innerWidth >= 768);
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  useDeepLink('maintenance', (id) => {
    setFilter('all');
    if (desktopKiosk) { setFxQ(''); setPendingTicket(id); }
    else flashElement(`[data-testid="maint-card-${id}"]`);
  });
  useEffect(() => {
    if (!pendingTicket || !Array.isArray(itemsRaw) || itemsValidating) return;
    const ticket = itemsRaw.find((item) => item.id === pendingTicket);
    if (ticket) {
      const key = maintenanceApartmentKey(ticket);
      const index = itemsRaw.filter((item) => maintenanceApartmentKey(item) === key).findIndex((item) => item.id === pendingTicket);
      setSelectedApartment(key);
      setDetailPage(Math.floor(index / KIOSK_TABLE_PAGE_SIZE) + 1);
      flashElement(`[data-testid="maint-card-${pendingTicket}"]`);
    } else {
      setActionError('Het onderhoudsticket kon niet worden gevonden.');
    }
    setPendingTicket(null);
  }, [pendingTicket, itemsRaw, itemsValidating]);
  const closeDetail = useCallback(() => setSelectedApartment(null), []);
  useEffect(() => {
    if (!onDetailNavigationChange) return undefined;
    onDetailNavigationChange(desktopKiosk && selectedApartment ? closeDetail : null);
    return () => onDetailNavigationChange(null);
  }, [onDetailNavigationChange, desktopKiosk, selectedApartment, closeDetail]);
  useEffect(() => {
    if (selectedApartment && Array.isArray(itemsRaw) && !itemsRaw.some((item) => maintenanceApartmentKey(item) === selectedApartment)) {
      setSelectedApartment(null);
    }
  }, [itemsRaw, selectedApartment]);

  const load = useCallback(async () => {
    await Promise.all([refetchItems(), refetchApts()]);
  }, [refetchItems, refetchApts]);

  const updateStatus = async (id, status) => {
    setActionError('');
    try { await api.post(`/maintenance/${id}/status`, { status }); await load(); }
    catch (e) { setActionError(formatError(e, 'Status bijwerken mislukt.')); }
  };
  const del = async (id) => {
    if (!(await askConfirm('Ticket verwijderen?'))) return;
    setActionError('');
    try { await api.delete(`/maintenance/${id}`); await load(); }
    catch (e) { setActionError(formatError(e, 'Ticket verwijderen mislukt.')); }
  };

  useEffect(() => {
    const onNew = () => setCreating(true);
    window.addEventListener('kiosk-maint-new', onNew);
    return () => window.removeEventListener('kiosk-maint-new', onNew);
  }, []);

  const filtered = filter === 'all' ? items : items.filter((i) => i.status === filter);

  if (desktopKiosk) {
    const dataError = itemsError || aptsError;
    const invalidData = (itemsRaw !== undefined && !Array.isArray(itemsRaw)) || (aptsRaw !== undefined && !Array.isArray(aptsRaw));
    return <div className="space-y-4" data-testid="maintenance-page">
      {confirmNode}
      {actionError && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{actionError}</p>}
      <KioskMaintenanceDesktop items={Array.isArray(itemsRaw) ? itemsRaw : []} apartments={Array.isArray(aptsRaw) ? aptsRaw : []}
        loading={!dataError && (itemsRaw === undefined || aptsRaw === undefined)}
        error={dataError ? formatError(dataError, 'Onderhoud kon niet worden geladen.') : invalidData ? 'De onderhoudsdienst gaf een ongeldig antwoord.' : ''}
        filter={filter} setFilter={setFilter} search={fxQ} setSearch={setFxQ} selectedKey={selectedApartment}
        onSelect={setSelectedApartment} onBack={closeDetail} showBackButton={!onDetailNavigationChange}
        page={page} setPage={setPage} detailPage={detailPage} setDetailPage={setDetailPage}
        onNew={() => setCreating(true)} onStatus={updateStatus} onDelete={del} />
      {creating && <MaintenanceForm apartments={apartments} portalToBody onCancel={() => setCreating(false)} onSaved={() => { setCreating(false); load(); }} />}
    </div>;
  }

  if (embedded) {
    const n = fxQ.trim().toLowerCase();
    const rows = filtered.filter((m) => !n || `${m.title || ''} ${m.apartment_number || ''} ${m.description || ''}`.toLowerCase().includes(n));
    const apartmentById = new Map(apartments.map((apartment) => [apartment.id, apartment]));
    const cnt = (s) => items.filter((i) => i.status === s).length;
    const TONE = { open: 'orange', in_progress: 'amber', done: 'green' };
    const PRIO = { low: 'Laag', medium: 'Normaal', high: 'Hoog', urgent: 'Urgent' };
    const statusTabs = [
      { v: 'all', label: 'Alle', count: items.length },
      { v: 'open', label: 'Open', count: cnt('open') },
      { v: 'in_progress', label: 'Bezig', count: cnt('in_progress') },
      { v: 'done', label: 'Afgerond', count: cnt('done') },
    ];
    return (
      <div className="space-y-4" data-testid="maintenance-page">
        {confirmNode}
        {actionError && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{actionError}</p>}
        <section className="space-y-3 rounded-3xl border border-slate-100 bg-white p-3 shadow-[0_8px_22px_-14px_rgba(15,23,42,0.28)]"
          data-testid="maintenance-list-panel">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <h2 className="font-black tracking-tight text-slate-900">Onderhoudstickets</h2>
              <p className="text-sm text-slate-500">Zoek en filter tickets</p>
            </div>
            <span className="shrink-0 rounded-full bg-orange-50 px-3 py-1.5 text-xs font-bold text-[#FF5C00]"
              data-testid="maint-list-count">{rows.length} {rows.length === 1 ? 'ticket' : 'tickets'}</span>
          </div>
          <div className="no-scrollbar flex gap-1.5 overflow-x-auto pb-0.5" data-testid="maint-filter-bar">
            {statusTabs.map(({ v, label, count }) => (
              <button key={v} type="button" onClick={() => setFilter(v)}
                data-testid={`maint-filter-${v}`}
                className={`shrink-0 rounded-full px-3 py-2 text-xs font-bold transition ${
                  filter === v ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}>
                {label}<span className="ml-1.5 opacity-80">{count}</span>
              </button>
            ))}
          </div>
          <div className="apt-search-field flex h-12 min-w-0 items-center rounded-2xl border bg-slate-50 px-3 transition focus-within:border-orange-300 focus-within:bg-white focus-within:ring-2 focus-within:ring-orange-100">
            <Search aria-hidden="true" className="h-5 w-5 shrink-0 text-slate-400" />
            <input value={fxQ} onChange={(e) => setFxQ(e.target.value)} placeholder="Zoek ticket of appartement…"
              data-testid="maint-search" aria-label="Zoek ticket of appartement"
              className="apt-search-input h-full min-w-0 flex-1 px-3 text-sm text-slate-800 outline-none placeholder:text-slate-400" />
            {fxQ && <button type="button" onClick={() => setFxQ('')} aria-label="Zoekopdracht wissen"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-400 hover:bg-slate-100 hover:text-slate-700">
              <X className="h-4 w-4" />
            </button>}
          </div>
          {rows.length === 0 ? <FxEmpty text="Geen tickets gevonden." testId="maint-empty" /> : (
            <div className="space-y-2">
              {rows.map((m) => {
                const apartment = apartmentById.get(m.apartment_id);
                return <FxRow key={m.id} testId={`maint-card-${m.id}`} tenantId={apartment?.tenant_id}
                  tenantPhotoUrl={apartment?.tenant_avatar_url || apartment?.tenant_id_photo_url} title={m.title}
                  sub={`Appt. ${m.apartment_number || '—'}${apartment?.tenant_name ? ` · ${apartment.tenant_name}` : ''} · Prioriteit ${(PRIO[m.priority] || m.priority || '').toLowerCase()}`}
                  meta={`${new Date(m.created_at).toLocaleDateString('nl-NL')}${m.description ? ` · ${m.description}` : ''}`}
                  amount={m.cost > 0 ? fmtMoney(m.cost, m.currency) : undefined} status={STATUS_LABELS[m.status]} tone={TONE[m.status]}
                  actions={<>
                    {m.status === 'open' && <FxIconBtn onClick={() => updateStatus(m.id, 'in_progress')} title="Start" testId={`maint-start-${m.id}`}><Play className="w-4 h-4" /></FxIconBtn>}
                    {m.status !== 'done' && <FxIconBtn onClick={() => updateStatus(m.id, 'done')} title="Afronden" testId={`maint-done-${m.id}`}><Check className="w-4 h-4" /></FxIconBtn>}
                    {m.status === 'done' && <FxIconBtn onClick={() => updateStatus(m.id, 'open')} title="Heropen" testId={`maint-reopen-${m.id}`}><RotateCcw className="w-4 h-4" /></FxIconBtn>}
                    <FxIconBtn onClick={() => del(m.id)} danger title="Verwijderen" testId={`maint-delete-${m.id}`}><Trash2 className="w-4 h-4" /></FxIconBtn>
                  </>} />;
              })}
            </div>
          )}
        </section>
        {creating && <MaintenanceForm apartments={apartments}
          onCancel={() => setCreating(false)} onSaved={() => { setCreating(false); load(); }} />}
      </div>
    );
  }

  return (
    <div>
      {confirmNode}
      {actionError && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{actionError}</p>}
      {!embedded && <PageHeader title="Onderhoud" subtitle={`${items.length} tickets, ${items.filter((i) => i.status !== 'done').length} actief`}
        action={
          <button onClick={() => setCreating(true)} data-testid="maint-new-btn"
            className="inline-flex items-center gap-2 px-5 py-3 bg-[#FF5C00] hover:bg-[#E05200] text-white font-bold rounded-xl shadow-[0_10px_25px_-5px_rgba(255,92,0,0.5)]">
            <Plus className="w-4 h-4" /> Nieuw ticket
          </button>
        }
      />}
      <div className="flex flex-wrap gap-2 mb-4" data-testid="maint-filter-bar">
        {[
          { id: 'all', label: 'Alle' },
          { id: 'open', label: 'Open' },
          { id: 'in_progress', label: 'In behandeling' },
          { id: 'done', label: 'Afgerond' },
        ].map((f) => (
          <button key={f.id} onClick={() => setFilter(f.id)} data-testid={`maint-filter-${f.id}`}
            className={`px-3 py-2 rounded-xl text-xs font-bold ${filter === f.id ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'}`}>
            {f.label}
          </button>
        ))}
      </div>
      <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {filtered.length === 0 ? (
          <div className="col-span-full bg-white rounded-2xl border-2 border-dashed border-orange-200 p-10 text-center">
            <Wrench className="w-10 h-10 text-slate-300 mx-auto mb-3" />
            <p className="text-slate-500 font-semibold">Geen tickets.</p>
          </div>
        ) : filtered.map((m) => (
          <div key={m.id} data-testid={`maint-card-${m.id}`}
            className="bg-white rounded-2xl border border-slate-100 shadow-[0_1px_4px_-2px_rgba(15,23,42,0.06)] p-5 hover:border-slate-200 transition-colors">
            <div className="flex items-start justify-between mb-2 gap-2">
              <p className="text-xs font-bold uppercase tracking-widest text-[#FF5C00]">Appt. {m.apartment_number}</p>
              <span className={`text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full ${PRIO_COLORS[m.priority]}`}>{({ low: 'Laag', medium: 'Normaal', high: 'Hoog', urgent: 'Urgent' })[m.priority] || m.priority}</span>
            </div>
            <h3 className="font-bold text-slate-900 text-base mb-1">{m.title}</h3>
            <p className="text-sm text-slate-500 mb-3 line-clamp-2">{m.description || '—'}</p>
            <div className="row-label-value items-center mb-3">
              <span className={`text-xs font-bold px-2.5 py-1 rounded-full ${STATUS_COLORS[m.status]}`}>{STATUS_LABELS[m.status]}</span>
              {m.cost > 0 && <span className="text-sm font-bold text-slate-700">{fmtMoney(m.cost, m.currency)}</span>}
            </div>
            <p className="text-xs text-slate-400 mb-3">{new Date(m.created_at).toLocaleDateString('nl-NL')}</p>
            <div className="flex gap-2">
              {m.status !== 'done' && (
                <>
                  {m.status === 'open' && (
                    <button onClick={() => updateStatus(m.id, 'in_progress')} data-testid={`maint-start-${m.id}`}
                      className="flex-1 h-9 rounded-lg bg-amber-50 hover:bg-amber-100 text-amber-700 text-xs font-bold">
                      Start
                    </button>
                  )}
                  <button onClick={() => updateStatus(m.id, 'done')} data-testid={`maint-done-${m.id}`}
                    className="flex-1 h-9 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-700 text-xs font-bold">
                    Afronden
                  </button>
                </>
              )}
              {m.status === 'done' && (
                <button onClick={() => updateStatus(m.id, 'open')} data-testid={`maint-reopen-${m.id}`}
                  className="flex-1 h-9 rounded-lg bg-slate-50 hover:bg-slate-100 text-slate-700 text-xs font-bold">
                  Heropen
                </button>
              )}
              <button onClick={() => del(m.id)} data-testid={`maint-delete-${m.id}`}
                className="w-9 h-9 rounded-lg bg-red-50 hover:bg-red-100 text-red-500 flex items-center justify-center">
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        ))}
      </div>
      {creating && <MaintenanceForm apartments={apartments}
        onCancel={() => setCreating(false)} onSaved={() => { setCreating(false); load(); }} />}
    </div>
  );
}
