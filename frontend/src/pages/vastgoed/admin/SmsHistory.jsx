import { useCallback, useEffect, useState } from 'react';
import { FxEmpty, FxRow } from '../../../components/KioskFx';
import { ArrowLeft, ChevronDown, Loader2, RefreshCw, Search, X } from 'lucide-react';
import { api, formatError } from '../../../lib/api';
import KioskTablePagination, { KIOSK_TABLE_PAGE_SIZE } from '../../../components/KioskTablePagination';

const LABELS = {
  sending: 'Bezig met verzenden',
  accepted: 'Aangenomen door Messente',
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
  pending: 'WhatsApp na mislukte SMS',
  sending: 'WhatsApp wordt verzonden',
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

const smsRecipientKey = (item, index) => item.to ? `phone:${item.to}` : `unknown:${index}`;
const smsDate = (date) => date ? new Date(date).toLocaleString('nl-NL') : '—';

function SmsDesktop({ items, loading, error, load, filter, setFilter, query, setQuery, selected, setSelected,
  onBack, showBackButton, page, setPage, detailPage, setDetailPage }) {
  const term = query.trim().toLowerCase();
  const matches = (item) => (filter === 'all' || statusGroup(item.status) === filter)
    && (!term || `${item.purpose || ''} ${item.to || ''} ${LABELS[item.status] || 'Status onbekend'} ${item.created_at ? smsDate(item.created_at) : ''}`.toLowerCase().includes(term));
  const grouped = new Map();
  items.forEach((item, index) => {
    const key = smsRecipientKey(item, index);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(item);
  });
  const groups = [...grouped].map(([key, messages]) => ({ key, messages, matching: messages.filter(matches) }))
    .filter((group) => group.matching.length);
  const messages = selected !== null ? grouped.get(selected) : null;
  const detailRows = messages ? [...messages].sort((a, b) => Number(matches(b)) - Number(matches(a))) : [];
  const count = messages ? detailRows.length : groups.length;
  const currentPage = messages ? detailPage : page;
  const start = (Math.min(currentPage, Math.max(1, Math.ceil(count / KIOSK_TABLE_PAGE_SIZE))) - 1) * KIOSK_TABLE_PAGE_SIZE;
  const filters = [
    ['all', 'Alle', items.length],
    ['delivered', 'Afgeleverd', items.filter((item) => statusGroup(item.status) === 'delivered').length],
    ['sending', 'Onderweg', items.filter((item) => statusGroup(item.status) === 'sending').length],
    ['issues', 'Problemen', items.filter((item) => statusGroup(item.status) === 'issues').length],
  ];
  const statusClass = (status) => {
    const group = statusGroup(status);
    return group === 'delivered' ? 'bg-emerald-50 text-emerald-700'
      : group === 'issues' ? 'bg-red-50 text-red-700'
        : group === 'sending' ? 'bg-amber-50 text-amber-700' : 'bg-slate-100 text-slate-700';
  };
  const statusBadge = (item) => <div>
    <span className={`inline-block rounded-full px-3 py-1 text-xs font-bold ${statusClass(item.status)}`}>{LABELS[item.status] || 'Status onbekend'}</span>
    {fallbackLabel(item) && <p className="mt-1 text-xs text-slate-600">{fallbackLabel(item)}</p>}
  </div>;
  return <section className="space-y-4 pb-2" data-testid={messages ? 'kiosk-sms-detail' : 'kiosk-sms-list'}>
    {messages ? <div className="flex items-center gap-3 rounded-2xl border border-slate-100 bg-white p-4 shadow-sm">
      <div className="min-w-0 flex-1">
        <p className="text-xs font-black uppercase tracking-widest text-[#FF5C00]">Ontvanger · SMS-status</p>
        <h1 className="mt-0.5 truncate text-xl font-black text-slate-900">{messages[0].to || 'Ontvanger onbekend'}</h1>
      </div>
      {showBackButton && <button type="button" onClick={onBack} data-testid="kiosk-sms-detail-back"
        className="inline-flex h-11 items-center gap-2 rounded-xl border border-slate-200 px-3 font-bold text-slate-700"><ArrowLeft className="h-4 w-4" /> Terug</button>}
    </div> : <div className="flex flex-wrap gap-3">
      <label className="flex min-h-14 min-w-[220px] flex-1 items-center rounded-xl border border-slate-200 bg-slate-50 px-3">
        <Search className="h-5 w-5 shrink-0 text-slate-400" />
        <input value={query} onChange={(event) => { setQuery(event.target.value); setPage(1); }} aria-label="Zoek SMS-berichten"
          placeholder="Zoek op doel, telefoonnummer of status…" data-testid="sms-search"
          className="min-w-0 flex-1 !border-0 !bg-transparent !px-3 text-sm outline-none !shadow-none" />
        {query && <button type="button" onClick={() => { setQuery(''); setPage(1); }} aria-label="Zoekopdracht wissen" className="flex h-11 w-11 items-center justify-center"><X className="h-4 w-4" /></button>}
      </label>
      <button type="button" onClick={load} disabled={loading} data-testid="sms-refresh" aria-label="SMS-status vernieuwen"
        className="inline-flex min-h-12 items-center gap-2 rounded-2xl bg-[#FF5C00] px-4 text-sm font-black text-white disabled:opacity-50">
        {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />} Vernieuwen
      </button>
    </div>}
    {!messages && <div className="flex flex-wrap gap-2" data-testid="sms-filter-bar">
      {filters.map(([id, label, total]) => <button key={id} type="button" onClick={() => { setFilter(id); setPage(1); }}
        data-testid={`sms-filter-${id}`} aria-pressed={filter === id}
        className={`min-h-11 rounded-xl px-4 text-sm font-bold ${filter === id ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-700'}`}>
        {label} <span>{total}</span></button>)}
    </div>}
    {messages && <div className="rounded-2xl border border-slate-100 bg-white p-2 text-sm font-bold"><span className="inline-flex min-h-11 items-center rounded-xl bg-[#FF5C00] px-4 text-white">SMS-berichten ({messages.length})</span></div>}
    <p className="text-xs text-slate-500">De laatste 100 SMS-berichten van dit bedrijf. Alleen berichten vanaf de invoering van dit overzicht worden getoond.</p>
    {error && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm font-semibold text-red-700">{error}</p>}
    {loading && <Loader2 className="mx-auto my-8 h-7 w-7 animate-spin text-[#FF5C00]" />}
    {!loading && !error && <>
      <div className="overflow-x-auto rounded-xl border border-slate-200" data-testid={messages ? 'kiosk-sms-detail-table' : 'kiosk-sms-table'}>
        <table className="w-full min-w-[950px] table-fixed text-left">
          <thead className="bg-slate-100 text-sm font-bold text-slate-700"><tr>
            {(messages ? ['Doel', 'Status', 'Verzonden', 'Status bijgewerkt'] : ['Telefoonnummer', 'Doel', 'Status', 'Verzonden', 'Acties']).map((label) =>
              <th key={label} scope="col" className="border-r border-slate-200 px-3 py-4 last:border-r-0">{label}</th>)}
          </tr></thead>
          <tbody>{messages ? detailRows.slice(start, start + KIOSK_TABLE_PAGE_SIZE).map((item, index) =>
            <tr key={start + index} className="border-t border-slate-100 bg-white text-sm text-slate-900" data-testid="sms-detail-row">
              <td className="break-words border-r border-slate-100 px-3 py-3">{item.purpose || 'SMS-bericht'}</td>
              <td className="border-r border-slate-100 px-3 py-3">{statusBadge(item)}</td>
              <td className="border-r border-slate-100 px-3 py-3">{smsDate(item.created_at)}</td>
              <td className="px-3 py-3">{smsDate(item.status_at)}</td>
            </tr>) : groups.slice(start, start + KIOSK_TABLE_PAGE_SIZE).map((group) => {
              const item = group.matching[0];
              return <tr key={group.key} className="border-t border-slate-100 bg-white text-sm text-slate-900" data-testid="sms-recipient-row">
                <td className="break-words border-r border-slate-100 px-3 py-3">{item.to || 'Ontvanger onbekend'}</td>
                <td className="break-words border-r border-slate-100 px-3 py-3">{item.purpose || 'SMS-bericht'}</td>
                <td className="border-r border-slate-100 px-3 py-3">{statusBadge(item)}</td>
                <td className="border-r border-slate-100 px-3 py-3">{smsDate(item.created_at)}</td>
                <td className="px-3 py-3"><button type="button" onClick={() => { setDetailPage(1); setSelected(group.key); }}
                  aria-label={`Bekijk SMS-berichten voor ${item.to || 'onbekende ontvanger'}`}
                  className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-orange-200 px-3 text-sm font-bold text-[#FF5C00]">Bekijk <ChevronDown className="h-4 w-4" /></button></td>
              </tr>;
            })}</tbody>
        </table>
      </div>
      {!count && <p className="rounded-2xl bg-slate-50 py-12 text-center text-sm font-semibold text-slate-500" data-testid="sms-empty">{items.length ? 'Geen SMS-berichten gevonden.' : 'Nog geen SMS-berichten.'}</p>}
      <KioskTablePagination count={count} page={currentPage} setPage={messages ? setDetailPage : setPage}
        unit={messages ? 'SMS-berichten' : 'ontvangers'} label={messages ? "Pagina's SMS-berichten" : "Pagina's ontvangers"} />
    </>}
  </section>;
}

export default function SmsHistory({ embedded = false, onDetailNavigationChange }) {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [desktopViewport, setDesktopViewport] = useState(() => typeof window !== 'undefined' && window.innerWidth >= 768);
  const [selected, setSelected] = useState(null);
  const [page, setPage] = useState(1);
  const [detailPage, setDetailPage] = useState(1);
  const desktopKiosk = embedded && desktopViewport;
  const closeDetail = useCallback(() => setSelected(null), []);
  useEffect(() => {
    const update = () => setDesktopViewport(window.innerWidth >= 768);
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  useEffect(() => {
    if (!onDetailNavigationChange) return undefined;
    onDetailNavigationChange(desktopKiosk && selected !== null ? closeDetail : null);
    return () => onDetailNavigationChange(null);
  }, [onDetailNavigationChange, desktopKiosk, selected, closeDetail]);
  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const { data } = await api.get('/sms/history');
      if (!Array.isArray(data)) throw new Error('De SMS-dienst gaf een ongeldig antwoord.');
      setItems(data);
    } catch (e) {
      setError(formatError(e));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (!loading && !error && selected !== null && !items.some((item, index) => smsRecipientKey(item, index) === selected)) {
      setSelected(null);
    }
  }, [loading, error, items, selected]);
  if (desktopKiosk) {
    return <SmsDesktop items={items} loading={loading} error={error} load={load}
      filter={filter} setFilter={setFilter} query={query} setQuery={setQuery}
      selected={selected} setSelected={setSelected} onBack={closeDetail} showBackButton={!onDetailNavigationChange}
      page={page} setPage={setPage} detailPage={detailPage} setDetailPage={setDetailPage} />;
  }
  if (embedded) {
    const deliveredCount = items.filter((item) => statusGroup(item.status) === 'delivered').length;
    const issueCount = items.filter((item) => statusGroup(item.status) === 'issues').length;
    const n = query.trim().toLowerCase();
    const rows = items.filter((item) => {
      if (filter !== 'all' && statusGroup(item.status) !== filter) return false;
      if (!n) return true;
      const createdAt = item.created_at ? new Date(item.created_at).toLocaleString('nl-NL') : '';
      return `${item.purpose || ''} ${item.to || ''} ${LABELS[item.status] || 'Status onbekend'} ${createdAt}`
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
        <section className="space-y-3 rounded-3xl border border-slate-100 bg-white p-3 shadow-[0_8px_22px_-14px_rgba(15,23,42,0.28)]"
          data-testid="sms-list-panel">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <h2 className="font-black tracking-tight text-slate-900">SMS-status</h2>
              <p className="text-sm text-slate-500">De laatste 100 SMS-berichten van dit bedrijf</p>
            </div>
            <button type="button" onClick={load} disabled={loading} data-testid="sms-refresh"
              aria-label="SMS-status vernieuwen" title="Vernieuwen"
              className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-xl bg-orange-50 px-3 text-sm font-bold text-[#FF5C00] disabled:opacity-50">
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
              <span className="hidden sm:inline">Vernieuwen</span>
            </button>
          </div>
          <p className="text-xs text-slate-500">Alleen berichten vanaf de invoering van dit overzicht worden getoond.</p>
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
              {rows.map((item, index) => {
                const group = statusGroup(item.status);
                const tone = group === 'delivered' ? 'green' : group === 'issues' ? 'red' : group === 'sending' ? 'orange' : 'slate';
                return (
                  <FxRow key={`${item.created_at}-${index}`} testId={`sms-row-${index}`}
                    title={item.purpose || 'SMS-bericht'}
                    sub={item.to || 'Ontvanger onbekend'}
                    meta={item.created_at ? new Date(item.created_at).toLocaleString('nl-NL') : undefined}
                    status={[LABELS[item.status] || 'Status onbekend', fallbackLabel(item)].filter(Boolean).join(' · ')} tone={tone} />
                );
              })}
            </div>
          )}
        </section>
      </div>
    );
  }
  return (
    <div className="space-y-4" data-testid="sms-history">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-xl font-black text-slate-900">SMS-status</h2>
        <button type="button" onClick={load} disabled={loading} className="rounded-xl bg-orange-50 px-4 py-2 font-bold text-[#FF5C00] disabled:opacity-50">Vernieuwen</button>
      </div>
      <p className="text-sm text-slate-500">De laatste 100 SMS-berichten van dit bedrijf. Alleen berichten vanaf de invoering van dit overzicht worden getoond.</p>
      {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
      {loading && <p className="text-sm text-slate-500">Laden…</p>}
      {!loading && !error && !items.length && <p className="text-sm text-slate-500">Nog geen SMS-berichten.</p>}
      <div className="space-y-2">
        {items.map((item, index) => (
          <div key={`${item.created_at}-${index}`} className="rounded-xl border border-slate-200 bg-white p-4">
            <div className="flex flex-wrap justify-between gap-2">
              <span className="font-bold text-slate-900">{item.purpose}</span>
              <span className="font-bold text-slate-700">{LABELS[item.status] || 'Status onbekend'}</span>
              {fallbackLabel(item) && <span className="text-xs text-slate-600">{fallbackLabel(item)}</span>}
            </div>
            <p className="mt-1 text-sm text-slate-600">{item.to} · {new Date(item.created_at).toLocaleString('nl-NL')}</p>
          </div>
        ))}
      </div>
    </div>
  );
}
