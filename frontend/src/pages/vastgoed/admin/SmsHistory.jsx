import { useCallback, useEffect, useRef, useState } from 'react';
import { FxEmpty, FxRow } from '../../../components/KioskFx';
import { Loader2, RefreshCw, Search, X } from 'lucide-react';
import { api, formatError } from '../../../lib/api';
import { useAutoRefresh } from '../../../lib/auto-refresh';
import KioskTablePagination, { KIOSK_TABLE_PAGE_SIZE } from '../../../components/KioskTablePagination';
import SmsCredit from './SmsCredit';
import { hostConfirm } from '../../../components/EmbedConfirm';

const LABELS = {
  sending: 'Bezig met verzenden',
  accepted: 'Aangenomen door aanbieder',
  status_unavailable: 'Afleverstatus niet beschikbaar',
  unconfirmed: 'Verzending niet bevestigd',
  rejected: 'SMS geweigerd',
  ACK: 'Onderweg',
  ACCEPTD: 'Onderweg',
  DELIVRD: 'Afgeleverd',
  SEEN: 'Afgeleverd',
  UNDELIV: 'Niet afgeleverd',
  FAILED: 'Mislukt',
  REJECTD: 'Geweigerd',
  EXPIRED: 'Verlopen',
  NACK: 'Geweigerd',
  UNKNOWN: 'Status onbekend',
};

const FAILED_STATUSES = new Set(['rejected', 'UNDELIV', 'FAILED', 'REJECTD', 'EXPIRED', 'NACK']);
const DELIVERED_STATUSES = new Set(['DELIVRD', 'SEEN']);
const SENDING_STATUSES = new Set(['sending', 'accepted', 'ACK', 'ACCEPTD']);
const FALLBACK_LABELS = {
  pending: 'WhatsApp-terugval niet meer actief',
  sending: 'WhatsApp-verzending niet bevestigd',
  accepted: 'WhatsApp aangenomen door Messente',
  failed: 'WhatsApp mislukt',
  unconfirmed: 'WhatsApp-verzending niet bevestigd',
  expired: 'WhatsApp-terugval verlopen',
};
const fallbackLabel = (item) => item.fallback_status === 'pending' && !FAILED_STATUSES.has(item.status)
  ? '' : FALLBACK_LABELS[item.fallback_status] || '';
const statusGroup = (status) => (
  DELIVERED_STATUSES.has(status) ? 'delivered'
    : FAILED_STATUSES.has(status) ? 'issues'
      : SENDING_STATUSES.has(status) ? 'sending' : 'other'
);

const smsDate = (date) => date ? new Date(date).toLocaleString('nl-NL') : '—';
const smsTitle = (item) => [item.apartment_number && `Appartement ${item.apartment_number}`, item.purpose || 'SMS-bericht'].filter(Boolean).join(' · ');
const HISTORY_PAGE_SIZE = 100;

function SmsDesktop({ items, loading, error, load, hasMore, loadOlder, filter, setFilter, query, setQuery, page, setPage, refreshStatus, refreshing, selected, toggle, toggleLoaded, deleteSelected, deleting }) {
  const term = query.trim().toLowerCase();
  const rows = items.filter((item) => (filter === 'all' || statusGroup(item.status) === filter)
    && (!term || `${item.purpose || ''} ${item.to || ''} ${item.apartment_number || ''} ${item.message || ''} ${LABELS[item.status] || 'Status onbekend'} ${item.created_at ? smsDate(item.created_at) : ''}`.toLowerCase().includes(term)));
  const currentPage = Math.min(page, Math.max(1, Math.ceil(rows.length / KIOSK_TABLE_PAGE_SIZE)));
  const start = (currentPage - 1) * KIOSK_TABLE_PAGE_SIZE;
  const filters = [
    ['all', 'Alle', items.length],
    ['delivered', 'Afgeleverd', items.filter((item) => statusGroup(item.status) === 'delivered').length],
    ['sending', 'Onderweg', items.filter((item) => statusGroup(item.status) === 'sending').length],
    ['issues', 'Problemen', items.filter((item) => statusGroup(item.status) === 'issues').length],
  ];
  return <section className="space-y-4 pb-2" data-testid="kiosk-sms-list">
    <SmsCredit />
    <div className="flex flex-wrap gap-3">
      <label className="flex min-h-14 min-w-[220px] flex-1 items-center rounded-xl border border-slate-200 bg-slate-50 px-3">
        <Search className="h-5 w-5 shrink-0 text-slate-400" />
        <input value={query} onChange={(event) => { setQuery(event.target.value); setPage(1); }} aria-label="Zoek SMS-berichten"
          placeholder="Zoek op doel, telefoonnummer of status…" data-testid="sms-search"
          className="min-w-0 flex-1 !border-0 !bg-transparent !px-3 text-sm outline-none !shadow-none" />
        {query && <button type="button" onClick={() => { setQuery(''); setPage(1); }} aria-label="Zoekopdracht wissen" className="flex h-11 w-11 items-center justify-center"><X className="h-4 w-4" /></button>}
      </label>
      <button type="button" onClick={() => load()} disabled={loading} data-testid="sms-refresh" aria-label="SMS-status vernieuwen"
        className="inline-flex min-h-12 items-center gap-2 rounded-2xl bg-[#FF5C00] px-4 text-sm font-black text-white disabled:opacity-50">
        {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />} Vernieuwen
      </button>
    </div>
    <div className="flex flex-wrap gap-2" data-testid="sms-filter-bar">
      {filters.map(([id, label, total]) => <button key={id} type="button" onClick={() => { setFilter(id); setPage(1); }}
        data-testid={`sms-filter-${id}`} aria-pressed={filter === id}
        className={`min-h-11 rounded-xl px-4 text-sm font-bold ${filter === id ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-700'}`}>
        {label} <span>{total}</span></button>)}
    </div>
    <HistoryNotice items={items} />
    <DeleteSelected items={items} selected={selected} deleting={deleting} onToggleLoaded={toggleLoaded} onDelete={deleteSelected} />
    {error && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm font-semibold text-red-700">{error}</p>}
    {loading && <Loader2 className="mx-auto my-8 h-7 w-7 animate-spin text-[#FF5C00]" />}
    {!loading && !error && <>
      <div className="space-y-2" data-testid="kiosk-sms-table">
        {rows.slice(start, start + KIOSK_TABLE_PAGE_SIZE).map((item, index) => <SmsCard key={item.id || `${item.created_at}-${start + index}`} item={item} index={start + index} refreshStatus={refreshStatus} refreshing={refreshing} selected={selected} toggle={toggle} />)}
      </div>
      {!rows.length && <p className="rounded-2xl bg-slate-50 py-12 text-center text-sm font-semibold text-slate-500" data-testid="sms-empty">{items.length ? 'Geen SMS-berichten gevonden.' : 'Nog geen SMS-berichten.'}</p>}
      <KioskTablePagination count={rows.length} page={currentPage} setPage={setPage} unit="SMS-berichten" label="Pagina's SMS-berichten" />
      <LoadOlder hasMore={hasMore} loading={loading} onLoad={loadOlder} />
    </>}
  </section>;
}

function HistoryNotice({ items }) {
  return <p className="text-xs text-slate-500">
    Alleen opgeslagen SMS-berichten worden getoond. Zoeken en filters gelden voor geladen berichten.{' '}
    Berichten kunnen persoonlijke links, pincodes en herstelcodes bevatten.
    {items.some((item) => !item.message || !item.apartment_number) && ' Bij oudere berichten zijn tekst of appartement soms niet opgeslagen.'}
  </p>;
}

function LoadOlder({ hasMore, loading, onLoad }) {
  return hasMore && <button type="button" onClick={onLoad} disabled={loading}
    className="rounded-xl bg-orange-50 px-4 py-2 text-sm font-bold text-orange-700 disabled:opacity-50">
    Oudere SMS laden
  </button>;
}

function DeleteSelected({ items, selected, deleting, onToggleLoaded, onDelete }) {
  const ids = items.map((item) => item.id).filter(Boolean);
  const allSelected = ids.length > 0 && ids.every((id) => selected.includes(id));
  return <div className="flex flex-wrap gap-2">
    {ids.length > 0 && <button type="button" onClick={onToggleLoaded} disabled={deleting}
      className="rounded-xl bg-slate-100 px-4 py-2 text-sm font-bold text-slate-700 disabled:opacity-50">
      {allSelected ? 'Selectie van geladen SMS wissen' : `Alle ${ids.length} geladen SMS selecteren`}
    </button>}
    {selected.length > 0 && <button type="button" onClick={onDelete} disabled={deleting}
      className="rounded-xl bg-red-50 px-4 py-2 text-sm font-bold text-red-700 disabled:opacity-50">
      {deleting ? 'Verwijderen…' : `${selected.length} geselecteerd verwijderen`}
    </button>}
  </div>;
}

function SmsCard({ item, index, refreshStatus, refreshing, selected, toggle }) {
  const group = statusGroup(item.status);
  const tone = group === 'delivered' ? 'green' : group === 'issues' ? 'red' : group === 'sending' ? 'orange' : 'slate';
  return <FxRow testId={`sms-row-${index}`} wrapText title={smsTitle(item)}
    sub={item.to || 'Ontvanger onbekend'}
    badge={item.message && <p className="mt-1 whitespace-pre-wrap break-words text-sm text-slate-700">{item.message}</p>}
    meta={[item.created_at ? smsDate(item.created_at) : '', item.status_at ? `Status opgehaald: ${smsDate(item.status_at)}` : '',
      item.cost_eur != null ? `Kosten: € ${item.cost_eur}${item.segments ? ` · ${item.segments} sms-deel/delen` : ''}` : ''].filter(Boolean).join(' · ') || undefined}
    status={[LABELS[item.status] || 'Status onbekend', fallbackLabel(item)].filter(Boolean).join(' · ')} tone={tone}
    actions={<>{item.status_id && <button type="button" disabled={!!refreshing} onClick={() => refreshStatus(item.status_id)}
      className="rounded-lg border border-orange-500 px-3 py-2 text-xs font-bold text-orange-700 disabled:opacity-50">Status ophalen</button>}
      {item.id && <label className="flex items-center gap-1 text-xs font-bold"><input type="checkbox" checked={selected.includes(item.id)}
        onChange={() => toggle(item.id)} aria-label={`Selecteer SMS ${item.purpose || 'bericht'} ${item.to || ''}`} /> Selecteer</label>}</>} />;
}

export default function SmsHistory({ embedded = false }) {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [desktopViewport, setDesktopViewport] = useState(() => typeof window !== 'undefined' && window.innerWidth >= 768);
  const [page, setPage] = useState(1);
  const [refreshing, setRefreshing] = useState('');
  const [selected, setSelected] = useState([]);
  const [deleting, setDeleting] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const loadedPages = useRef(1);
  const loadVersion = useRef(0);
  const foregroundLoad = useRef(false);
  const desktopKiosk = embedded && desktopViewport;
  useEffect(() => {
    const update = () => setDesktopViewport(window.innerWidth >= 768);
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  const load = useCallback(async (silent = false, pages = loadedPages.current) => {
    if (silent && foregroundLoad.current) return;
    const version = ++loadVersion.current;
    if (!silent) {
      foregroundLoad.current = true;
      setLoading(true);
    }
    setError('');
    try {
      const all = [];
      let data = [];
      for (let i = 0; i < pages; i += 1) {
        const last = all[all.length - 1];
        if (i && (!last?.created_at || !last?.id)) throw new Error('Oudere SMS-berichten kunnen niet worden geladen.');
        const response = i
          ? await api.get('/sms/history', { params: { before: last.created_at, before_id: last.id } })
          : await api.get('/sms/history');
        data = response.data;
        if (!Array.isArray(data)) throw new Error('De SMS-dienst gaf een ongeldig antwoord.');
        all.push(...data);
        if (data.length < HISTORY_PAGE_SIZE) break;
      }
      if (version === loadVersion.current) {
        loadedPages.current = pages;
        setItems(all);
        setHasMore(data.length === HISTORY_PAGE_SIZE);
      }
    } catch (e) {
      if (version === loadVersion.current) setError(formatError(e));
    } finally {
      if (version === loadVersion.current) {
        foregroundLoad.current = false;
        setLoading(false);
      }
    }
  }, []);
  const loadOlder = () => load(false, loadedPages.current + 1);
  const refreshStatus = async (id) => {
    setRefreshing(id); setError('');
    try { await api.post(`/sms/history/${encodeURIComponent(id)}/status`); await load(); }
    catch (e) { setError(formatError(e)); }
    finally { setRefreshing(''); }
  };
  const toggle = (id) => setSelected((current) => current.includes(id) ? current.filter((value) => value !== id) : [...current, id]);
  const toggleLoaded = () => {
    const ids = items.map((item) => item.id).filter(Boolean);
    setSelected((current) => ids.every((id) => current.includes(id))
      ? current.filter((id) => !ids.includes(id))
      : [...new Set([...current, ...ids])]);
  };
  const deleteSelected = async () => {
    if (!await hostConfirm(`${selected.length} geselecteerde SMS-record(s) definitief verwijderen? De status wordt niet meer bijgehouden. Een SMS die nog onderweg is, kan alsnog worden afgeleverd.`)) return;
    setDeleting(true);
    let failure = '';
    const deleted = [];
    for (const id of selected) {
      try {
        await api.delete(`/sms/history/${encodeURIComponent(id)}`);
        deleted.push(id);
      } catch (e) {
        failure = formatError(e);
      }
    }
    setSelected((current) => current.filter((id) => !deleted.includes(id)));
    await load();
    if (failure) setError(failure);
    setDeleting(false);
  };
  useEffect(() => { load(); }, [load]);
  useAutoRefresh(() => load(true), 15000);
  if (desktopKiosk) {
    return <SmsDesktop items={items} loading={loading} error={error} load={load} hasMore={hasMore} loadOlder={loadOlder}
      filter={filter} setFilter={setFilter} query={query} setQuery={setQuery}
      page={page} setPage={setPage} refreshStatus={refreshStatus} refreshing={refreshing}
      selected={selected} toggle={toggle} toggleLoaded={toggleLoaded} deleteSelected={deleteSelected} deleting={deleting} />;
  }
  if (embedded) {
    const deliveredCount = items.filter((item) => statusGroup(item.status) === 'delivered').length;
    const issueCount = items.filter((item) => statusGroup(item.status) === 'issues').length;
    const n = query.trim().toLowerCase();
    const rows = items.filter((item) => {
      if (filter !== 'all' && statusGroup(item.status) !== filter) return false;
      if (!n) return true;
      const createdAt = item.created_at ? new Date(item.created_at).toLocaleString('nl-NL') : '';
      return `${item.purpose || ''} ${item.to || ''} ${item.apartment_number || ''} ${item.message || ''} ${LABELS[item.status] || 'Status onbekend'} ${createdAt}`
        .toLowerCase().includes(n);
    });
    const filters = [
      { id: 'all', label: 'Alle', count: items.length },
      { id: 'delivered', label: 'Afgeleverd', count: deliveredCount },
      { id: 'sending', label: 'Onderweg', count: items.filter((item) => statusGroup(item.status) === 'sending').length },
      { id: 'issues', label: 'Problemen', count: issueCount },
    ];
    return (
      <div className="space-y-4" data-testid="sms-history">
        <SmsCredit />
        <section className="space-y-3 rounded-3xl border border-slate-100 bg-white p-3 shadow-[0_8px_22px_-14px_rgba(15,23,42,0.28)]"
          data-testid="sms-list-panel">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <h2 className="font-black tracking-tight text-slate-900">SMS-status</h2>
              <p className="text-sm text-slate-500">SMS-berichten van dit bedrijf</p>
            </div>
            <button type="button" onClick={() => load()} disabled={loading} data-testid="sms-refresh"
              aria-label="SMS-status vernieuwen" title="Vernieuwen"
              className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-xl bg-orange-50 px-3 text-sm font-bold text-[#FF5C00] disabled:opacity-50">
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
              <span className="hidden sm:inline">Vernieuwen</span>
            </button>
          </div>
          <HistoryNotice items={items} />
          <DeleteSelected items={items} selected={selected} deleting={deleting} onToggleLoaded={toggleLoaded} onDelete={deleteSelected} />
          <div className="flex gap-1.5 overflow-x-auto pb-0.5 no-scrollbar" data-testid="sms-filter-bar">
            {filters.map(({ id, label, count }) => (
              <button key={id} type="button" onClick={() => setFilter(id)} data-testid={`sms-filter-${id}`}
                className={`shrink-0 rounded-full px-3 py-2 text-xs font-bold transition ${
                  filter === id ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}>
                {label}<span className="ml-1.5 opacity-80">{count}</span>
              </button>
            ))}
          </div>
          <div className="apt-search-field flex h-12 min-w-0 items-center rounded-2xl border bg-slate-50 px-3 transition focus-within:border-orange-300 focus-within:bg-white focus-within:ring-2 focus-within:ring-orange-100">
            <Search aria-hidden="true" className="h-5 w-5 shrink-0 text-slate-400" />
            <input value={query} onChange={(event) => setQuery(event.target.value)}
              placeholder="Zoek op doel, telefoonnummer of status…"
              data-testid="sms-search" aria-label="Zoek SMS-berichten"
              className="apt-search-input h-full min-w-0 flex-1 px-3 text-sm text-slate-800 outline-none placeholder:text-slate-400" />
            {query && <button type="button" onClick={() => setQuery('')} aria-label="Zoekopdracht wissen"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-400 hover:bg-slate-100 hover:text-slate-700">
              <X className="h-4 w-4" />
            </button>}
          </div>
          {error && <p role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</p>}
          {loading && <div className="flex justify-center py-8"><Loader2 className="h-6 w-6 animate-spin text-[#FF5C00]" /></div>}
          {!loading && !error && rows.length === 0 && (
            <FxEmpty text={items.length ? 'Geen SMS-berichten gevonden.' : 'Nog geen SMS-berichten.'} testId="sms-empty" />
          )}
          {!loading && !error && rows.length > 0 && (
            <div className="space-y-2">
              {rows.map((item, index) => <SmsCard key={item.id || `${item.created_at}-${index}`} item={item} index={index} refreshStatus={refreshStatus} refreshing={refreshing} selected={selected} toggle={toggle} />)}
            </div>
          )}
          {!loading && !error && <LoadOlder hasMore={hasMore} loading={loading} onLoad={loadOlder} />}
        </section>
      </div>
    );
  }
  return (
    <div className="space-y-4" data-testid="sms-history">
      <SmsCredit />
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-xl font-black text-slate-900">SMS-status</h2>
        <button type="button" onClick={() => load()} disabled={loading} className="rounded-xl bg-orange-50 px-4 py-2 font-bold text-[#FF5C00] disabled:opacity-50">Vernieuwen</button>
      </div>
      <HistoryNotice items={items} />
      <DeleteSelected items={items} selected={selected} deleting={deleting} onToggleLoaded={toggleLoaded} onDelete={deleteSelected} />
      {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
      {loading && <p className="text-sm text-slate-500">Laden…</p>}
      {!loading && !error && !items.length && <p className="text-sm text-slate-500">Nog geen SMS-berichten.</p>}
      <div className="space-y-2">
        {items.map((item, index) => (
          <div key={`${item.created_at}-${index}`} className="rounded-xl border border-slate-200 bg-white p-4">
            <div className="flex flex-wrap justify-between gap-2">
              <span className="font-bold text-slate-900">{smsTitle(item)}</span>
              <span className="font-bold text-slate-700">{LABELS[item.status] || 'Status onbekend'}</span>
              {fallbackLabel(item) && <span className="text-xs text-slate-600">{fallbackLabel(item)}</span>}
            </div>
            <p className="mt-1 text-sm text-slate-600">{item.to} · {new Date(item.created_at).toLocaleString('nl-NL')}</p>
            {item.message && <p className="mt-1 whitespace-pre-wrap break-words text-sm text-slate-700">{item.message}</p>}
            {item.cost_eur != null && <p className="text-xs text-slate-500">Kosten: € {item.cost_eur}{item.segments ? ` · ${item.segments} sms-deel/delen` : ''}</p>}
            {item.status_id && <button type="button" disabled={!!refreshing} onClick={() => refreshStatus(item.status_id)}
              className="mt-2 text-sm font-bold text-orange-700 disabled:opacity-50">Status ophalen</button>}
            {item.id && <label className="ml-3 text-sm font-bold"><input type="checkbox" checked={selected.includes(item.id)}
              onChange={() => toggle(item.id)} aria-label={`Selecteer SMS ${item.purpose || 'bericht'} ${item.to || ''}`} /> Selecteer</label>}
          </div>
        ))}
      </div>
      {!loading && !error && <LoadOlder hasMore={hasMore} loading={loading} onLoad={loadOlder} />}
    </div>
  );
}
