import { useCallback, useEffect, useState } from 'react';
import { FxEmpty, FxRow } from '../../../components/KioskFx';
import { AlertTriangle, CheckCircle2, Loader2, MessageSquare, RefreshCw, Search, X } from 'lucide-react';
import { api, formatError } from '../../../lib/api';

const LABELS = {
  sending: 'Bezig met verzenden',
  accepted: 'Aangenomen door Messente',
  status_unavailable: 'Afleverstatus niet beschikbaar',
  unconfirmed: 'Verzending niet bevestigd',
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

const FAILED_STATUSES = new Set(['UNDELIV', 'FAILED', 'REJECTD', 'EXPIRED', 'NACK']);
const DELIVERED_STATUSES = new Set(['DELIVRD', 'SEEN']);
const SENDING_STATUSES = new Set(['sending', 'accepted', 'ACK', 'ACCEPTD']);
const statusGroup = (status) => (
  DELIVERED_STATUSES.has(status) ? 'delivered'
    : FAILED_STATUSES.has(status) ? 'issues'
      : SENDING_STATUSES.has(status) ? 'sending' : 'other'
);

export default function SmsHistory({ embedded = false }) {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('all');
  const [query, setQuery] = useState('');
  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const { data } = await api.get('/sms/history');
      setItems(data);
    } catch (e) {
      setError(formatError(e));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);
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
    const stats = [
      { label: 'SMS-berichten', value: String(items.length), code: 'LAATSTE 100', Icon: MessageSquare, card: 'border-orange-100 bg-gradient-to-br from-orange-50 to-white', glow: 'bg-orange-200/35', icon: 'text-orange-600', codeTone: 'text-orange-700' },
      { label: 'Afgeleverd', value: String(deliveredCount), code: 'BEZORGD', Icon: CheckCircle2, card: 'border-emerald-100 bg-gradient-to-br from-emerald-50 to-white', glow: 'bg-emerald-200/35', icon: 'text-emerald-600', codeTone: 'text-emerald-700' },
      { label: 'Problemen', value: String(issueCount), code: 'STATUS', Icon: AlertTriangle, card: 'border-red-100 bg-gradient-to-br from-red-50 to-white', glow: 'bg-red-200/35', icon: 'text-red-600', codeTone: 'text-red-700' },
    ];
    const filters = [
      { id: 'all', label: 'Alle', count: items.length },
      { id: 'delivered', label: 'Afgeleverd', count: deliveredCount },
      { id: 'sending', label: 'Onderweg', count: items.filter((item) => statusGroup(item.status) === 'sending').length },
      { id: 'issues', label: 'Problemen', count: issueCount },
    ];
    return (
      <div className="space-y-4" data-testid="sms-history">
        <div className="grid grid-cols-3 gap-1.5 px-0.5" data-testid="sms-fx-stats">
          {stats.map(({ label, value, code, Icon, card, glow, icon, codeTone }, i) => (
            <div key={label} className={`kiosk-ui-stat relative grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 gap-y-0.5 overflow-hidden rounded-2xl border px-2 py-2 shadow-[0_10px_22px_-16px_rgba(15,23,42,0.5)] md:grid-cols-[auto_1fr_auto] md:gap-x-3 md:px-3.5 md:py-2 ${card}`}
              data-testid={`sms-fx-stats-${i}`}>
              <span aria-hidden="true" className={`absolute -right-5 -top-6 h-16 w-16 rounded-full ${glow}`} />
              <span className="relative row-span-2 flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-white/80 bg-white shadow-sm md:h-9 md:w-9 md:rounded-lg">
                <Icon className={`h-4 w-4 ${icon}`} />
              </span>
              <p className="relative col-start-2 row-start-1 min-w-0 truncate text-[9px] font-semibold leading-tight text-slate-500 md:text-xs">{label}</p>
              <p className="relative col-start-2 row-start-2 min-w-0 truncate text-[11px] font-black leading-tight tabular-nums text-[#1B2A5C] md:text-base">{value}</p>
              <p className={`relative hidden rounded-full bg-white/75 px-2 py-1 text-[9px] font-extrabold tracking-wider md:col-start-3 md:row-span-2 md:block md:self-center ${codeTone}`}>{code}</p>
            </div>
          ))}
        </div>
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
                    status={LABELS[item.status] || 'Status onbekend'} tone={tone} />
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
            </div>
            <p className="mt-1 text-sm text-slate-600">{item.to} · {new Date(item.created_at).toLocaleString('nl-NL')}</p>
          </div>
        ))}
      </div>
    </div>
  );
}
