import { useState, useEffect, useCallback, useRef } from 'react';
import { Zap, Home, Power, Check, Loader2, X, AlertCircle, Search } from 'lucide-react';
import { api, formatError } from '../../../lib/api';

function PowerTile({ device, unlinked = false }) {
  const on = device.on;
  const state = unlinked ? 'orange' : device.online === false ? 'offline' : on == null ? 'orange' : on ? 'green' : 'red';
  const th = {
    green: { glow: '34,197,94', border: 'border-green-500', head: 'bg-green-800', ring: 'border-green-200 bg-green-500 text-white', pill: 'bg-green-100 text-green-800', dot: 'bg-green-500', label: 'Stroom aan' },
    red: { glow: '239,68,68', border: 'border-red-500', head: 'bg-red-800', ring: 'border-red-200 bg-red-500 text-white', pill: 'bg-red-100 text-red-800', dot: 'bg-red-500', label: 'Stroom uit' },
    orange: { glow: '249,115,22', border: 'border-orange-400', head: 'bg-orange-700', ring: 'border-orange-200 bg-orange-500 text-white', pill: 'bg-orange-100 text-orange-800', dot: 'bg-orange-500', label: unlinked ? 'Niet gekoppeld' : 'Status onbekend' },
    offline: { glow: '148,163,184', border: 'border-slate-300', head: 'bg-slate-700', ring: 'border-slate-200 bg-slate-500 text-white', pill: 'bg-slate-100 text-slate-700', dot: 'bg-slate-500', label: 'Offline' },
  }[state];
  return (
    <div className={`overflow-hidden rounded-2xl border-2 bg-white ${th.border}`} data-lamp={state} style={{ '--glow': th.glow }}>
      <div className={`flex items-center justify-center gap-2 px-3 py-2.5 text-white ${th.head}`}>
        <Home className="h-5 w-5 shrink-0" />
        <span className="truncate text-base font-black uppercase tracking-wide">{device.apartment_number}</span>
      </div>
      <div className="flex flex-col items-center gap-3 px-3 py-4">
        <span data-testid="power-lamp" className={`power-glow flex h-16 w-16 items-center justify-center rounded-full border-2 ${th.ring}`}>
          <Zap className="h-8 w-8" fill="currentColor" />
        </span>
        <span className={`inline-flex items-center gap-2 rounded-full px-4 py-1.5 text-sm font-bold ${th.pill}`}>
          <span className={`h-2.5 w-2.5 rounded-full animate-pulse ${th.dot}`} />
          {th.label}
        </span>
      </div>
    </div>
  );
}

function Rocker({ on, busy, onToggle, orangeMode = false, offline = false }) {
  const isOn = on === true;
  const isOff = on === false;
  const leverPosition = isOn ? '-translate-y-7 -rotate-12' : isOff ? 'translate-y-7 rotate-12' : '';
  return (
    <button type="button" onClick={onToggle} role="switch" aria-checked={isOn}
      aria-label={`Stroom ${isOn ? 'uitschakelen' : 'inschakelen'}`} data-testid="power-rocker"
      className="relative w-40 h-56 rounded-2xl border border-slate-400 bg-gradient-to-br from-slate-100 via-slate-300 to-slate-400 p-3 shadow-[inset_0_2px_5px_rgba(255,255,255,0.9),0_12px_24px_rgba(15,23,42,0.22)] disabled:opacity-80"
      disabled={busy || offline}>
      <span className="absolute left-2 top-2 h-2.5 w-2.5 rounded-full bg-slate-500 shadow-inner" />
      <span className="absolute right-2 top-2 h-2.5 w-2.5 rounded-full bg-slate-500 shadow-inner" />
      <span className="absolute bottom-2 left-2 h-2.5 w-2.5 rounded-full bg-slate-500 shadow-inner" />
      <span className="absolute bottom-2 right-2 h-2.5 w-2.5 rounded-full bg-slate-500 shadow-inner" />
      <span className={`relative flex h-full flex-col items-center rounded-xl border px-3 py-3 shadow-inner ${orangeMode ? 'border-orange-300 bg-gradient-to-b from-orange-50 to-orange-100' : 'border-slate-500 bg-gradient-to-b from-slate-700 to-slate-900'}`}>
        <span className={`flex w-full items-center justify-between text-[9px] font-black tracking-[0.18em] ${orangeMode ? 'text-orange-800' : 'text-slate-300'}`}>
          <span>BREAKER</span>
          <span className={`h-2.5 w-2.5 rounded-full ring-2 ring-black/30 ${isOn ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.9)]' : isOff ? 'bg-red-500 shadow-[0_0_8px_rgba(239,68,68,0.65)]' : 'bg-amber-300 shadow-[0_0_8px_rgba(252,211,77,0.7)]'}`} />
        </span>
        <span className={`mt-3 text-xs font-black tracking-widest ${isOn ? 'text-emerald-600' : 'text-slate-500'}`}>I&nbsp; ON</span>
        <span className={`relative my-1 flex w-20 flex-1 items-center justify-center rounded-full border shadow-inner ${orangeMode ? 'border-orange-300 bg-orange-200' : 'border-black/50 bg-black/50'}`}>
          <span className={`absolute inset-x-0 top-1/2 h-px ${orangeMode ? 'bg-orange-300' : 'bg-white/10'}`} />
          <span className={`relative z-10 flex h-16 w-12 items-center justify-center rounded-lg border border-slate-400 bg-gradient-to-br from-slate-100 via-white to-slate-400 shadow-[0_5px_8px_rgba(0,0,0,0.45)] transition-transform duration-300 ${leverPosition}`}>
            <span className="h-10 w-2 rounded-full bg-gradient-to-r from-slate-400 via-white to-slate-400 shadow-sm" />
            {busy && <Loader2 className="absolute h-5 w-5 animate-spin text-slate-700" />}
          </span>
        </span>
        <span className={`mb-1 text-xs font-black tracking-widest ${isOff ? 'text-red-500' : 'text-slate-500'}`}>O&nbsp; OFF</span>
        <span className={`text-[8px] font-bold tracking-[0.2em] ${orangeMode ? 'text-orange-700' : 'text-slate-500'}`}>SURI RENT</span>
      </span>
    </button>
  );
}

function SwitchDialog({ dev, onClose, onChanged, orangeMode = false }) {
  const [on, setOn] = useState(dev.on);
  const [st, setSt] = useState(() => (dev.online == null ? null : { online: dev.online }));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const loadStatus = useCallback(() => {
    api.get(`/power/devices/${dev.id}/status`).then(({ data }) => {
      setSt(data);
      setOn(data.online === false ? null : data.on ?? null);
    }).catch(() => {});
  }, [dev.id]);
  useEffect(() => { loadStatus(); }, [loadStatus]);
  useEffect(() => {
    const onChange = (e) => {
      const paths = e.detail?.paths || [e.detail?.path];
      if (paths.some((path) => !path || path.includes('/power'))) loadStatus();
    };
    const onVisible = () => { if (document.visibilityState === 'visible') loadStatus(); };
    window.addEventListener('surirent:live-change', onChange);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('surirent:live-change', onChange);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [loadStatus]);
  const toggle = async () => {
    setBusy(true); setErr('');
    try {
      const next = !on;
      await api.post(`/power/devices/${dev.id}/switch`, { on: next });
      setOn(next); onChanged();
    } catch (e) { setErr(formatError(e)); } finally { setBusy(false); }
  };
  return (
    <div className="fixed inset-0 z-[200] bg-black/50 flex items-center justify-center p-4" onClick={onClose} data-testid="power-dialog">
      <div className="kiosk-standard-form bg-white rounded-3xl shadow-2xl w-full max-w-sm p-6 text-center relative" onClick={(e) => e.stopPropagation()}>
        <button type="button" onClick={onClose} aria-label="Sluiten" className="absolute right-4 top-4 w-10 h-10 rounded-full bg-slate-100 flex items-center justify-center">
          <X className="w-5 h-5 text-slate-600" />
        </button>
        <p className="text-2xl font-black text-slate-900 pr-10 text-left">{dev.apartment_number}</p>
        <p className="text-sm text-slate-500 text-left mb-6">{dev.tenant_name || 'Geen huurder'}</p>
        <div className="flex justify-center mb-4"><Rocker on={on} busy={busy} onToggle={toggle} orangeMode={orangeMode} offline={st?.online === false} /></div>
        <p className={`font-black text-lg ${on ? 'text-emerald-600' : 'text-slate-500'}`}>{st?.online === false ? 'Apparaat offline' : on ? 'Stroom staat aan' : on === false ? 'Stroom staat uit' : 'Status onbekend'}</p>
        {st && (st.power_w != null || st.energy_kwh != null) && (
          <p className="mt-2 text-xs text-slate-500 tabular-nums">
            {st.power_w != null && `${st.power_w} W`}{st.power_w != null && st.energy_kwh != null && ' · '}{st.energy_kwh != null && `${st.energy_kwh} kWh`}
          </p>
        )}
        {dev.notice_at && on !== false && <p className="mt-2 text-xs font-bold text-amber-600">Afsluiting aangekondigd</p>}
        {err && <p className="mt-3 text-xs text-red-600 flex items-center justify-center gap-1"><AlertCircle className="w-4 h-4" /> {err}</p>}
      </div>
    </div>
  );
}

// Stroomschakelaar van één appartement (kiosk, gekozen huurder).
export function ApartmentPower({ apartmentId, onClose, orangeMode = false }) {
  const [dev, setDev] = useState(undefined);
  const [err, setErr] = useState('');
  const loadDevice = useCallback(() => {
    api.get('/power/devices')
      .then(({ data }) => setDev(data.find((d) => d.apartment_id === apartmentId) || null))
      .catch((e) => { setErr(formatError(e)); setDev(null); });
  }, [apartmentId]);
  useEffect(() => { loadDevice(); }, [loadDevice]);
  useEffect(() => {
    const onChange = (e) => {
      const paths = e.detail?.paths || [e.detail?.path];
      if (paths.some((path) => !path || path.includes('/power'))) loadDevice();
    };
    const onVisible = () => { if (document.visibilityState === 'visible') loadDevice(); };
    window.addEventListener('surirent:live-change', onChange);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('surirent:live-change', onChange);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [loadDevice]);
  if (dev === undefined) return null;
  if (dev) return <SwitchDialog dev={dev} onClose={onClose} onChanged={() => {}} orangeMode={orangeMode} />;
  return (
    <div className="fixed inset-0 z-[200] bg-black/50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="kiosk-standard-form bg-white rounded-3xl shadow-2xl w-full max-w-sm p-6 text-center" onClick={(e) => e.stopPropagation()}>
        <Zap className="w-10 h-10 text-slate-300 mx-auto mb-2" />
        <p className="font-black text-slate-900">{err || 'Geen schakelaar gekoppeld aan dit appartement'}</p>
        <button type="button" onClick={onClose} className="mt-4 h-11 px-6 rounded-xl bg-slate-100 font-bold text-sm">Sluiten</button>
      </div>
    </div>
  );
}

// Stroom bedienen per appartement: kies een tegel, zet de schakelaar aan of uit.
export default function PowerControl({ kiosk = false, embedded = false, orangeMode = false }) {
  const [devices, setDevices] = useState([]);
  const connectivityCache = useRef(new Map());
  const [apts, setApts] = useState([]);
  const [open, setOpen] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState('all');
  const [query, setQuery] = useState('');

  const load = useCallback(async () => {
    const [d, a] = await Promise.all([api.get('/power/devices'), api.get('/apartments')]);
    const now = Date.now();
    const withConnectivity = await Promise.all(d.data.map(async (device) => {
      const cached = connectivityCache.current.get(device.id);
      if (cached && now - cached.checkedAt < 30_000) {
        return { ...device, online: cached.online, ...(cached.online !== true ? { on: null } : {}) };
      }
      try {
        const { data: status } = await api.get(`/power/devices/${device.id}/status?connectivity_only=true`);
        connectivityCache.current.set(device.id, { online: status.online, checkedAt: Date.now() });
        return { ...device, online: status.online, ...(status.online !== true ? { on: null } : {}) };
      } catch {
        connectivityCache.current.set(device.id, { online: null, checkedAt: Date.now() });
        return { ...device, online: null, on: null };
      }
    }));
    setDevices(withConnectivity);
    setApts(Array.isArray(a.data) ? a.data : a.data?.items || []);
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(formatError(e))).finally(() => setLoading(false));
  }, [load]);
  useEffect(() => {
    const onChange = () => { load().catch((e) => setErr(formatError(e))); };
    const onVisible = () => { if (document.visibilityState === 'visible') onChange(); };
    window.addEventListener('surirent:live-change', onChange);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('surirent:live-change', onChange);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load]);

  const all = async (on) => {
    const label = on ? 'Alles aan' : 'Alles uit';
    if (!window.confirm(`${label} voor ${devices.length} appartement(en)?`)) return;
    setBusy(true); setErr('');
    try {
      const { data } = await api.post('/power/switch-all', { on });
      await load();
      if (data.failed?.length) setErr(`${data.done} gelukt, ${data.failed.length} mislukt: ${data.failed[0].error}`);
    } catch (e) { setErr(formatError(e)); } finally { setBusy(false); }
  };

  const linked = new Set(devices.map((d) => d.apartment_id));
  const free = apts.filter((a) => !linked.has(a.id));
  const light = kiosk ? 'text-white' : 'text-slate-900';

  if (loading) return <div className="py-16 flex justify-center"><Loader2 className={`w-8 h-8 animate-spin ${kiosk ? 'text-white' : 'text-orange-500'}`} /></div>;
  if (embedded) {
    const activeCount = devices.filter((d) => d.on === true).length;
    const offCount = devices.filter((d) => d.on === false).length;
    const attentionCount = devices.filter((d) => d.online === false || d.on == null).length + free.length;
    const n = query.trim().toLowerCase();
    const matches = (item) => !n || `${item.apartment_number || item.number || ''} ${item.tenant_name || ''}`.toLowerCase().includes(n);
    const visibleDevices = devices.filter((d) => matches(d) && (
      filter === 'all' || (filter === 'on' && d.on === true) || (filter === 'off' && d.on === false)
      || (filter === 'attention' && (d.online === false || d.on == null))
    ));
    const visibleFree = free.filter((a) => matches(a) && (filter === 'all' || filter === 'attention'));
    const stats = [
      { label: 'Appartementen', value: `${devices.length} / ${apts.length}`, code: 'GEKOPPELD', Icon: Home, card: 'border-blue-100 bg-gradient-to-br from-blue-50 to-white', glow: 'bg-blue-200/35', icon: 'text-blue-600', codeTone: 'text-blue-700' },
      { label: 'Stroom aan', value: String(activeCount), code: 'AAN', Icon: Zap, card: 'border-emerald-100 bg-gradient-to-br from-emerald-50 to-white', glow: 'bg-emerald-200/35', icon: 'text-emerald-600', codeTone: 'text-emerald-700' },
      { label: 'Aandacht nodig', value: String(attentionCount), code: 'OFFLINE / LOS', Icon: AlertCircle, card: 'border-orange-100 bg-gradient-to-br from-orange-50 to-white', glow: 'bg-orange-200/35', icon: 'text-orange-600', codeTone: 'text-orange-700' },
    ];
    const filters = [
      { id: 'all', label: 'Alle', count: devices.length + free.length },
      { id: 'on', label: 'Aan', count: activeCount },
      { id: 'off', label: 'Uit', count: offCount },
      { id: 'attention', label: 'Aandacht', count: attentionCount },
    ];
    return (
      <div className="space-y-4" data-testid="power-control">
        <div className="grid grid-cols-3 gap-1.5 px-0.5" data-testid="power-fx-stats">
          {stats.map(({ label, value, code, Icon, card, glow, icon, codeTone }, i) => (
            <div key={label} className={`kiosk-ui-stat relative grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 gap-y-0.5 overflow-hidden rounded-2xl border px-2 py-2 shadow-[0_10px_22px_-16px_rgba(15,23,42,0.5)] md:grid-cols-[auto_1fr_auto] md:gap-x-3 md:px-3.5 md:py-2 ${card}`}
              data-testid={`power-fx-stats-${i}`}>
              <span aria-hidden="true" className={`absolute -right-5 -top-6 h-16 w-16 rounded-full ${glow}`} />
              <span className="relative row-span-2 flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-white/80 bg-white shadow-sm md:h-9 md:w-9 md:rounded-lg">
                <Icon className={`h-4 w-4 ${icon}`} />
              </span>
              <p className="relative col-start-2 row-start-1 min-w-0 truncate text-[9px] font-semibold leading-tight text-slate-500 md:text-xs">{label}</p>
              <p className="relative col-start-2 row-start-2 min-w-0 truncate text-[11px] font-black leading-tight tabular-nums text-[#1B2A5C] md:text-base"
                title={value}>{value}</p>
              <p className={`relative hidden rounded-full bg-white/75 px-2 py-1 text-[9px] font-extrabold tracking-wider md:col-start-3 md:row-span-2 md:block md:self-center ${codeTone}`}>{code}</p>
            </div>
          ))}
        </div>
        <section className="space-y-3 rounded-3xl border border-slate-100 bg-white p-3 shadow-[0_8px_22px_-14px_rgba(15,23,42,0.28)]"
          data-testid="power-list-panel">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <h2 className="font-black tracking-tight text-slate-900">Stroom per appartement</h2>
              <p className="text-sm text-slate-500">Bekijk de status en bedien schakelaars</p>
            </div>
            <span className="shrink-0 rounded-full bg-orange-50 px-3 py-1.5 text-xs font-bold text-[#FF5C00]"
              data-testid="power-list-count">{visibleDevices.length + visibleFree.length} appartementen</span>
          </div>
          <div className="flex flex-wrap gap-2">
            {devices.length > 0 && (
              <>
                <button type="button" disabled={busy} onClick={() => all(true)} data-testid="power-all-on"
                  className="h-10 flex-1 min-w-[130px] px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-sm inline-flex items-center justify-center gap-2 disabled:opacity-50">
                  <Power className="w-4 h-4" /> Alles aan
                </button>
                <button type="button" disabled={busy} onClick={() => all(false)} data-testid="power-all-off"
                  className="h-10 flex-1 min-w-[130px] px-3 rounded-xl bg-red-500 hover:bg-red-600 text-white font-bold text-sm inline-flex items-center justify-center gap-2 disabled:opacity-50">
                  <Power className="w-4 h-4" /> Alles uit
                </button>
              </>
            )}
          </div>
          {err && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm font-semibold text-red-700">{err}</div>}
          <div className="flex gap-1.5 overflow-x-auto pb-0.5 no-scrollbar" data-testid="power-filter-bar">
            {filters.map(({ id, label, count }) => (
              <button key={id} type="button" onClick={() => setFilter(id)} data-testid={`power-filter-${id}`}
                className={`shrink-0 rounded-full px-3 py-2 text-xs font-bold transition ${
                  filter === id ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}>
                {label}<span className="ml-1.5 opacity-80">{count}</span>
              </button>
            ))}
          </div>
          <div className="apt-search-field flex h-12 min-w-0 items-center rounded-2xl border bg-slate-50 px-3 transition focus-within:border-orange-300 focus-within:bg-white focus-within:ring-2 focus-within:ring-orange-100">
            <Search aria-hidden="true" className="h-5 w-5 shrink-0 text-slate-400" />
            <input value={query} onChange={(e) => setQuery(e.target.value)}
              placeholder="Zoek appartement of huurder…" data-testid="power-search" aria-label="Zoek stroomstatus"
              className="apt-search-input h-full min-w-0 flex-1 px-3 text-sm text-slate-800 outline-none placeholder:text-slate-400" />
            {query && <button type="button" onClick={() => setQuery('')} aria-label="Zoekopdracht wissen"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-400 hover:bg-slate-100 hover:text-slate-700">
              <X className="h-4 w-4" />
            </button>}
          </div>
          {visibleDevices.length + visibleFree.length === 0 ? (
            <p className="py-8 text-center text-sm text-slate-500">
              {devices.length + free.length === 0 ? 'Geen appartementen gevonden.' : 'Geen appartementen gevonden met deze filters.'}
            </p>
          ) : (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4 md:gap-3" data-testid="power-tiles">
              {visibleDevices.map((d) => (
                <button key={d.id} type="button" onClick={() => setOpen(d)} data-testid={`power-tile-${d.id}`}
                  aria-label={`${d.apartment_number}, ${d.tenant_name || 'Geen huurder'}, stroom ${d.on === true ? 'aan' : d.on === false ? 'uit' : 'onbekend'}. Open bediening.`}
                  className="rounded-2xl border-0 bg-transparent p-0 text-left shadow-none transition active:scale-[0.98] hover:-translate-y-0.5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-orange-500">
                  <PowerTile device={d} />
                </button>
              ))}
              {visibleFree.map((a) => (
                <div key={a.id} data-testid={`power-free-${a.id}`}>
                  <PowerTile device={{ apartment_number: a.number }} unlinked />
                </div>
              ))}
            </div>
          )}
          {free.length > 0 && <p className="text-xs text-slate-500">Appartementen zonder gekoppelde schakelaar staan als ‘Niet gekoppeld’ weergegeven.</p>}
        </section>
        {open && <SwitchDialog dev={open} onClose={() => setOpen(null)} onChanged={load} orangeMode={orangeMode} />}
      </div>
    );
  }
  return (
    <div className={kiosk ? 'px-3 sm:px-4 pt-3 pb-32 md:pb-28' : 'space-y-4'} data-testid="power-control">
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <span className="inline-flex items-center gap-2 px-4 py-2 rounded-full text-sm font-bold bg-gradient-to-b from-emerald-400 to-emerald-600 text-white shadow-md"><Check className="w-4 h-4" strokeWidth={3} />Aan <span className="opacity-90">{devices.filter((d) => d.on === true).length}</span></span>
        <span className="inline-flex items-center gap-2 px-4 py-2 rounded-full text-sm font-bold bg-white text-slate-800 shadow-md"><X className="w-4 h-4 text-red-500" strokeWidth={3} />Uit <span className="text-slate-500">{devices.filter((d) => d.on === false).length}</span></span>
        <span className="flex-1" />
        {devices.length > 0 && (
          <>
            <button type="button" disabled={busy} onClick={() => all(true)} data-testid="power-all-on"
              className="h-10 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-sm flex items-center gap-2 disabled:opacity-50">
              <Power className="w-4 h-4" /> Alles aan
            </button>
            <button type="button" disabled={busy} onClick={() => all(false)} data-testid="power-all-off"
              className="h-10 px-4 rounded-xl bg-red-500 hover:bg-red-600 text-white font-bold text-sm flex items-center gap-2 disabled:opacity-50">
              <Power className="w-4 h-4" /> Alles uit
            </button>
          </>
        )}
      </div>
      {err && <div className="mb-3 rounded-xl bg-white/95 text-red-600 text-sm font-semibold p-3">{err}</div>}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-2 sm:gap-3 md:gap-4">
        {devices.map((d) => (
          <button key={d.id} type="button" onClick={() => setOpen(d)} data-testid={`power-tile-${d.id}`}
            aria-label={`${d.apartment_number}, ${d.tenant_name || 'Geen huurder'}, stroom ${d.on === true ? 'aan' : d.on === false ? 'uit' : 'onbekend'}. Open bediening.`}
            className="rounded-2xl border-0 bg-transparent p-0 text-left shadow-none transition active:scale-[0.98] hover:-translate-y-0.5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white">
            <PowerTile device={d} />
          </button>
        ))}
        {free.map((a) => (
          <div key={a.id} data-testid={`power-free-${a.id}`}>
            <PowerTile device={{ apartment_number: a.number }} unlinked />
          </div>
        ))}
      </div>
      {devices.length === 0 && free.length === 0 && <p className={`text-sm ${light}`}>Geen appartementen gevonden.</p>}
      {devices.length === 0 && free.length > 0 && (
        <p className={`mt-4 text-sm ${kiosk ? 'text-white/90' : 'text-slate-500'}`}>Koppel eerst een schakelaar per appartement via Instellingen → Stroom.</p>
      )}
      {open && <SwitchDialog dev={open} onClose={() => setOpen(null)} onChanged={load} orangeMode={orangeMode} />}
    </div>
  );
}
