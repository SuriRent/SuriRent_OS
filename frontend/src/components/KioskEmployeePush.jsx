import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Bell, BellOff, Loader2, Smartphone, X } from 'lucide-react';
import { api, formatError } from '../lib/api';
import { getKioskEmployee } from './KioskEmployee';
import { hostConfirm } from './EmbedConfirm';

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = window.atob(base64);
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

const auth = (emp) => ({ employee_id: emp.id, pin: emp.pin });

// Medewerker zet meldingen aan op dit toestel en kiest welke meldingen binnenkomen.
export default function KioskEmployeePush({ className = '', embedded = false, kiosk = false }) {
  const [emp, setEmp] = useState(getKioskEmployee);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState('checking');
  const [statusError, setStatusError] = useState('');
  const [endpoint, setEndpoint] = useState('');
  const [devices, setDevices] = useState([]);
  const [devicesLoading, setDevicesLoading] = useState(false);
  const [deviceError, setDeviceError] = useState('');
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [cats, setCats] = useState([]);
  const statusRequest = useRef(0);
  const employeeGeneration = useRef(0);
  const supported = typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

  useEffect(() => {
    const refresh = () => {
      employeeGeneration.current += 1;
      statusRequest.current += 1;
      setEndpoint(''); setDevices([]); setCats([]); setMsg(''); setStatusError(''); setDeviceError('');
      setStatus('checking'); setBusy(false);
      setEmp(getKioskEmployee());
    };
    window.addEventListener('kiosk-employee-changed', refresh);
    return () => {
      employeeGeneration.current += 1;
      window.removeEventListener('kiosk-employee-changed', refresh);
    };
  }, []);

  const refreshStatus = useCallback(async () => {
    const request = ++statusRequest.current;
    if (!emp) return;
    if (!supported) { setEndpoint(''); setStatus('unsupported'); return; }
    setStatus('checking');
    setStatusError('');
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = reg ? await reg.pushManager.getSubscription() : null;
      if (request !== statusRequest.current) return;
      setEndpoint(sub?.endpoint || '');
      if (Notification.permission === 'denied') { setStatus('blocked'); return; }
      if (Notification.permission !== 'granted') { setStatus('permission'); return; }
      if (!sub) { setStatus('off'); return; }
      const { data } = await api.post('/kiosk/push/status', { ...auth(emp), endpoint: sub.endpoint });
      if (request === statusRequest.current) setStatus(data.subscribed === true ? 'on' : 'off');
    } catch (error) {
      if (request === statusRequest.current) {
        setStatus('error');
        setStatusError(formatError(error, 'Meldingsstatus laden mislukt.'));
      }
    }
  }, [emp, supported]);

  useEffect(() => {
    if (!emp) return undefined;
    const refresh = () => { refreshStatus(); setRefreshVersion((v) => v + 1); };
    const onVisible = () => { if (document.visibilityState === 'visible') refresh(); };
    refreshStatus();
    window.addEventListener('focus', refresh);
    window.addEventListener('kiosk-employee-push-changed', refresh);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      statusRequest.current += 1;
      window.removeEventListener('focus', refresh);
      window.removeEventListener('kiosk-employee-push-changed', refresh);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [emp, refreshStatus]);

  useEffect(() => {
    if ((!open && !embedded) || !emp) return undefined;
    let active = true;
    api.post('/kiosk/push/preferences', auth(emp))
      .then(({ data }) => { if (active) setCats(data.categories || []); })
      .catch((error) => { if (active) setMsg(formatError(error, 'Meldingsvoorkeuren laden mislukt.')); });
    return () => { active = false; };
  }, [open, embedded, emp, refreshVersion]);

  useEffect(() => {
    if ((!open && !embedded) || !emp) return undefined;
    let active = true;
    setDeviceError('');
    setDevicesLoading(true);
    api.post('/kiosk/push/devices', { ...auth(emp), endpoint: endpoint || null })
      .then(({ data }) => { if (active) setDevices(data); })
      .catch((error) => { if (active) setDeviceError(formatError(error, 'Apparaten laden mislukt.')); })
      .finally(() => { if (active) setDevicesLoading(false); });
    return () => { active = false; };
  }, [open, embedded, emp, endpoint, refreshVersion]);

  if (!emp) return embedded
    ? <p role="alert" className="rounded-xl bg-amber-50 p-4 text-sm text-amber-800">Log opnieuw in met uw medewerkers-PIN om meldingen in te stellen.</p>
    : null;

  const enable = async () => {
    const generation = employeeGeneration.current;
    setBusy(true); setMsg('');
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') throw new Error('Toestemming voor meldingen is niet gegeven. Controleer de instellingen van uw telefoon of browser.');
      const { data: vapid } = await api.get('/push/vapid-public-key');
      if (!vapid.public_key) throw new Error('Meldingen zijn nog niet beschikbaar.');
      let reg = await navigator.serviceWorker.getRegistration();
      if (!reg) reg = await navigator.serviceWorker.register('/sw.js');
      reg = await navigator.serviceWorker.ready;
      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(vapid.public_key),
        });
      }
      const j = sub.toJSON();
      if (generation !== employeeGeneration.current) return;
      await api.post('/kiosk/push/subscribe', {
        ...auth(emp), endpoint: j.endpoint, keys: j.keys, user_agent: navigator.userAgent || '',
      });
      if (generation !== employeeGeneration.current) return;
      setEndpoint(j.endpoint);
      setMsg('Dit apparaat is gekoppeld aan uw meldingen.');
      window.dispatchEvent(new CustomEvent('kiosk-employee-push-changed'));
    } catch (e) {
      if (generation === employeeGeneration.current) {
        setMsg(formatError(e, 'Aanzetten mislukt.'));
        refreshStatus();
      }
    } finally { if (generation === employeeGeneration.current) setBusy(false); }
  };

  const disable = async () => {
    const generation = employeeGeneration.current;
    setBusy(true); setMsg('');
    try {
      if (!endpoint) throw new Error('Dit apparaat kon niet worden herkend. Controleer de status opnieuw.');
      await api.post('/kiosk/push/unsubscribe', { ...auth(emp), endpoint });
      if (generation !== employeeGeneration.current) return;
      setMsg('Meldingen zijn uitgezet voor dit apparaat.');
      window.dispatchEvent(new CustomEvent('kiosk-employee-push-changed'));
    } catch (error) { if (generation === employeeGeneration.current) setMsg(formatError(error, 'Uitzetten mislukt')); }
    finally { if (generation === employeeGeneration.current) setBusy(false); }
  };

  const toggleCat = async (id, enabled) => {
    const generation = employeeGeneration.current;
    const next = cats.map((c) => (c.id === id ? { ...c, enabled } : c));
    setCats(next); setBusy(true); setMsg('');
    const prefs = Object.fromEntries(next.map((c) => [c.id, c.enabled]));
    try {
      await api.post('/kiosk/push/preferences', { ...auth(emp), prefs });
      if (generation === employeeGeneration.current) window.dispatchEvent(new CustomEvent('kiosk-employee-push-changed'));
    } catch (error) {
      if (generation === employeeGeneration.current) {
        setCats(cats);
        setMsg(formatError(error, 'Meldingsvoorkeuren opslaan mislukt.'));
      }
    } finally { if (generation === employeeGeneration.current) setBusy(false); }
  };

  const test = async () => {
    const generation = employeeGeneration.current;
    setBusy(true); setMsg('');
    try {
      if (!endpoint) throw new Error('Dit apparaat kon niet worden herkend. Controleer de status opnieuw.');
      const { data } = await api.post('/kiosk/push/test-device', { ...auth(emp), endpoint });
      if (data.sent !== 1) throw new Error('De testmelding kon niet worden aangeboden. Probeer het opnieuw.');
      if (generation !== employeeGeneration.current) return;
      setMsg('Testmelding aangeboden aan de meldingsdienst voor dit apparaat. Controleer of deze is aangekomen.');
    } catch (error) {
      if (generation === employeeGeneration.current) {
        setMsg(formatError(error, 'Testmelding mislukt.'));
        if (error?.response?.status === 404 || error?.response?.status === 410) {
          window.dispatchEvent(new CustomEvent('kiosk-employee-push-changed'));
        }
      }
    } finally { if (generation === employeeGeneration.current) setBusy(false); }
  };

  const removeDevice = async (device) => {
    const generation = employeeGeneration.current;
    const confirmed = await hostConfirm(`Meldingen uitschakelen voor ${device.label}${device.current ? ' (dit apparaat)' : ''}?`);
    if (!confirmed || generation !== employeeGeneration.current) return;
    setBusy(true); setMsg('');
    try {
      await api.post('/kiosk/push/devices/remove', { ...auth(emp), device_id: device.id });
      if (generation !== employeeGeneration.current) return;
      setMsg('Het apparaat is verwijderd uit uw meldingen.');
      window.dispatchEvent(new CustomEvent('kiosk-employee-push-changed'));
    } catch (error) {
      if (generation === employeeGeneration.current) setMsg(formatError(error, 'Apparaat verwijderen mislukt.'));
    } finally { if (generation === employeeGeneration.current) setBusy(false); }
  };

  const statusText = {
    checking: 'Status van dit apparaat controleren…',
    on: 'Meldingen staan aan op dit apparaat.',
    off: 'Dit apparaat is niet gekoppeld. Zet meldingen aan om het te registreren.',
    permission: 'Geef toestemming voor meldingen op dit apparaat.',
    blocked: 'Meldingen zijn geblokkeerd. Sta meldingen toe in de instellingen van uw browser of telefoon en controleer opnieuw.',
    unsupported: 'Meldingen zijn niet beschikbaar op dit toestel. Voeg de app op een iPhone eerst toe aan het beginscherm en open die vanaf daar.',
    error: `De status kon niet worden gecontroleerd: ${statusError}`,
  };

  const content = (
          <div className={`w-full min-h-full ${embedded ? '' : 'p-5 pb-24'} text-slate-900 ${kiosk ? '' : 'max-w-2xl mx-auto'}`} onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-lg font-black">Meldingen · {emp.name || 'Medewerker'}</h3>
              {!embedded && <button type="button" onClick={() => setOpen(false)} aria-label="Sluiten" className="w-9 h-9 rounded-full bg-slate-100 flex items-center justify-center">
                <X className="w-4 h-4" />
              </button>}
            </div>
            <p className="mb-3 text-sm text-slate-600" role="status">{statusText[status]}</p>
            {['on', 'off', 'permission'].includes(status) && <button type="button" onClick={status === 'on' ? disable : enable} disabled={busy}
              className={`w-full rounded-xl flex items-center justify-center gap-2 py-3 text-sm font-bold ${
                status === 'on' ? 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100' : 'bg-orange-500 text-white hover:bg-orange-600'}`}>
              {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : status === 'on' ? <Bell className="w-4 h-4" /> : <BellOff className="w-4 h-4" />}
              {status === 'on' ? 'Meldingen aan (tik om uit te zetten)' : 'Meldingen aanzetten'}
            </button>}
            {['blocked', 'error'].includes(status) && <button type="button" onClick={refreshStatus} disabled={busy}
              className="w-full rounded-xl bg-slate-100 py-3 text-sm font-bold text-slate-700">Status opnieuw controleren</button>}
            {status === 'on' && (
              <button type="button" onClick={test} disabled={busy} className="mt-2 w-full text-xs font-bold text-slate-500 hover:text-slate-700 disabled:opacity-50">
                Stuur testmelding naar dit apparaat
              </button>
            )}
            {msg && <p role="status" className="mt-2 text-xs font-semibold text-slate-600">{msg}</p>}
            <div className="mt-5 rounded-xl border border-slate-200 p-3">
              <h4 className="flex items-center gap-2 font-black"><Smartphone className="h-4 w-4" /> Mijn apparaten</h4>
              {deviceError ? <p role="alert" className="mt-2 text-sm text-red-700">{deviceError}</p> : devicesLoading
                ? <p className="mt-2 text-sm text-slate-500">Apparaten laden…</p> : devices.length === 0
                ? <p className="mt-2 text-sm text-slate-500">Geen apparaten geregistreerd.</p>
                : <ul className="mt-2 divide-y divide-slate-100">{devices.map((device) => <li key={device.id} className="flex items-center justify-between gap-2 py-2">
                  <span className="min-w-0 text-sm"><strong>{device.label}</strong>{device.current && ' · Dit apparaat'}
                    {device.created_at && <span className="block text-xs text-slate-500">Geregistreerd: {new Date(device.created_at).toLocaleDateString('nl-NL')}</span>}</span>
                  <button type="button" disabled={busy} onClick={() => removeDevice(device)}
                    aria-label={`Verwijder ${device.label}${device.current ? ', dit apparaat' : ''}`}
                    className="min-h-11 rounded-lg bg-red-50 px-3 text-xs font-bold text-red-700 disabled:opacity-50">Verwijderen</button>
                </li>)}</ul>}
            </div>
            <div className="mt-4 space-y-2">
              {cats.map((c) => (
                <label key={c.id} className="flex items-start justify-between gap-3 rounded-xl bg-slate-50 px-3 py-2 cursor-pointer">
                  <span>
                    <span className="block text-sm font-bold">{c.label}</span>
                    <span className="block text-[11px] text-slate-500">{c.desc}</span>
                  </span>
                  <input type="checkbox" className="mt-1 w-5 h-5 accent-orange-500" checked={c.enabled} disabled={busy}
                    onChange={(e) => toggleCat(c.id, e.target.checked)} />
                </label>
              ))}
            </div>
          </div>
  );
  if (embedded) return <div data-testid="kiosk-emp-push-settings">{content}</div>;
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} aria-label={`Meldingen: ${statusText[status]}`} data-testid="kiosk-emp-push-btn"
        className={`w-10 h-10 rounded-full flex items-center justify-center text-white bg-white/15 hover:bg-white/25 ${className}`}>
        {status === 'checking' ? <Loader2 className="w-5 h-5 animate-spin" /> : status === 'on'
          ? <Bell className="w-5 h-5" /> : ['error', 'blocked', 'unsupported'].includes(status)
            ? <AlertTriangle className="w-5 h-5" /> : <BellOff className="w-5 h-5" />}
      </button>
      {open && (
        <div className="fixed inset-0 z-[200] bg-white overflow-y-auto" data-testid="kiosk-emp-push-modal">
          {content}
        </div>
      )}
    </>
  );
}
