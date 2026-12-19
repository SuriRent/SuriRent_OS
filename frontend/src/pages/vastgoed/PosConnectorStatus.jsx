import { useEffect, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { CreditCard, X } from 'lucide-react';
import { api } from '../../lib/api';
import { getKioskLiveState, subscribeKioskLive } from '../../lib/kiosk-live';
import { posConnectorIdPattern, posConnectorPreferenceChanged, posConnectorPreferenceKey } from '../../lib/pos-connector-preference';

export function usePosConnectorPreference(companyId) {
  const key = posConnectorPreferenceKey(companyId);
  const [preference, setPreference] = useState({ key: null, value: null });
  useEffect(() => {
    const read = () => {
      if (!key) { setPreference({ key, value: null }); return; }
      try {
        const value = window.localStorage.getItem(key);
        setPreference({ key, value: value && posConnectorIdPattern.test(value) ? value : value ? 'invalid' : null });
      } catch {
        setPreference({ key, value: 'invalid' });
      }
    };
    const onStorage = event => { if (event.key === key || event.key === null) read(); };
    const onPreferenceChanged = event => { if (event.detail?.key === key) read(); };
    read();
    window.addEventListener('storage', onStorage);
    window.addEventListener(posConnectorPreferenceChanged, onPreferenceChanged);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(posConnectorPreferenceChanged, onPreferenceChanged);
    };
  }, [key]);
  return preference.key === key ? preference.value : null;
}

export default function PosConnectorStatus({ connectorId, className = '' }) {
  const [status, setStatus] = useState('unknown');
  const [open, setOpen] = useState(false);
  const kioskConnected = useSyncExternalStore(subscribeKioskLive, getKioskLiveState).connected;

  useEffect(() => {
    let active = true;
    let pollTimer;
    let expiryTimer;
    let inFlight = false;

    const poll = async () => {
      if (!active || inFlight || !posConnectorIdPattern.test(connectorId)) return;
      inFlight = true;
      const start = Date.now();
      try {
        const { data } = await api.get(`/kiosk/pos-live-connectors/${connectorId}/status`, { timeout: 8000 });
        if (!active) return;
        if (typeof data?.online !== 'boolean' || !Number.isInteger(data.fresh_for_ms)
            || data.fresh_for_ms < 0 || data.fresh_for_ms > 30000
            || (data.online !== (data.fresh_for_ms > 0))) {
          throw new Error('Ongeldige connectorstatus.');
        }
        window.clearTimeout(expiryTimer);
        const elapsed = Date.now() - start;
        const remaining = elapsed < 0 ? 0 : data.fresh_for_ms - elapsed;
        if (data.online && remaining > 0) {
          setStatus('connected');
          expiryTimer = window.setTimeout(() => setStatus('unknown'), Math.min(remaining, 10000));
        } else {
          setStatus(data.online ? 'unknown' : 'disconnected');
        }
      } catch {
        if (active) {
          window.clearTimeout(expiryTimer);
          setStatus('unknown');
        }
      } finally {
        inFlight = false;
        if (active) pollTimer = window.setTimeout(poll, 5000);
      }
    };

    const onVisibilityChange = () => {
      if (document.hidden) return;
      window.clearTimeout(pollTimer);
      window.clearTimeout(expiryTimer);
      setStatus('unknown');
      if (!inFlight) poll();
    };
    setStatus('unknown');
    document.addEventListener('visibilitychange', onVisibilityChange);
    poll();
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.clearTimeout(pollTimer);
      window.clearTimeout(expiryTimer);
    };
  }, [connectorId]);

  const level = !kioskConnected ? 'disconnected' : status;
  const label = !kioskConnected ? 'Kiosk niet verbonden'
    : level === 'connected' ? 'Kiosk en connector verbonden'
      : level === 'disconnected' ? 'Connector niet verbonden' : 'Connectorstatus onbekend';
  return <>
    <button type="button" onClick={() => setOpen(true)} title={label} aria-label={label}
      data-testid="kiosk-connector-lamp" data-level={level}
      className={`relative flex h-8 w-8 items-center justify-center rounded-full text-white hover:bg-white/15 ${className}`}>
      <CreditCard className="h-4 w-4" aria-hidden="true" />
      <span aria-hidden="true" className={`absolute bottom-1 right-1 h-3 w-3 rounded-full ring-2 ring-white ${
        level === 'connected' ? 'bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.9)] motion-safe:animate-pulse'
          : level === 'disconnected' ? 'bg-red-500 shadow-[0_0_8px_rgba(239,68,68,0.9)]' : 'bg-amber-400'
      }`} />
    </button>
    <span className="sr-only" role="status">{label}</span>
    {open && createPortal(
      <div className="fixed inset-0 z-[130] flex items-start justify-end bg-black/40 p-3"
        onClick={() => setOpen(false)} data-testid="kiosk-connector-lamp-panel">
        <div className="mt-12 w-full max-w-xs rounded-2xl bg-white p-4 shadow-xl"
          onClick={event => event.stopPropagation()}>
          <div className="mb-2 flex items-center justify-between">
            <p className="font-black text-slate-900">SuriRent POS Connector</p>
            <button type="button" onClick={() => setOpen(false)} aria-label="Sluiten"
              className="flex h-8 w-8 items-center justify-center rounded-lg hover:bg-slate-100"><X className="h-4 w-4" /></button>
          </div>
          <p className="text-sm font-bold text-slate-900">{label}</p>
          <p className="mt-1 text-xs text-slate-600">Kiosk en gekozen connector worden afzonderlijk via de cloud gecontroleerd; de pinautomaat en betaling zijn niet gecontroleerd.</p>
        </div>
      </div>, document.body,
    )}
  </>;
}
