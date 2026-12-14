import { useState, useEffect, useCallback } from 'react';
import { useEmbedConfirm } from '../../../components/EmbedConfirm';
import { Bell, BellOff, Loader2, Check, AlertTriangle, Send, Shield, RotateCw, Smartphone, Trash2, Volume2, VolumeX } from 'lucide-react';
import { api, formatError } from '../../../lib/api';
import { useBadge } from '../../../lib/pwa';
import { playPendingApprovalDing } from '../../../lib/notify-sound';
import { isTapSoundsEnabled, setTapSoundsEnabled, playClickTick } from '../../../lib/tap-sounds';
import { playSuccessPing, playErrorBuzz, playSwoosh, playApproveConfirm } from '../../../lib/tap-sounds';
import { useAutoRefresh } from '../../../lib/auto-refresh';
import { AndroidAppMeldingen } from '../../../components/AndroidAppMeldingen';
import { ApprovalSignatureCard } from '../../../components/ApprovalSignatureCard';
import KioskEmployeePush from '../../../components/KioskEmployeePush';
import NotificationHistory from './NotificationHistory';
import SwitchControl from '../../../components/SwitchControl';

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const output = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) output[i] = rawData.charCodeAt(i);
  return output;
}

function waitForPushStep(promise, timeout, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeout);
    }),
  ]).finally(() => clearTimeout(timer));
}

function PushPreferences({ embedded = false, kiosk = false }) {
  const [cats, setCats] = useState([]);
  const [saving, setSaving] = useState('');
  useEffect(() => {
    api.get('/push/preferences').then((r) => setCats(r.data?.categories || [])).catch(() => {});
  }, []);
  const toggle = async (id) => {
    const next = cats.map((c) => (c.id === id ? { ...c, enabled: !c.enabled } : c));
    setCats(next);
    setSaving(id);
    try {
      await api.put('/push/preferences', { prefs: Object.fromEntries(next.map((c) => [c.id, c.enabled])) });
    } catch (e) {
      setCats(cats);
    } finally { setSaving(''); }
  };
  if (!cats.length) return null;
  return (
    <div className={kiosk ? 'border-t border-slate-100 pt-6' : `${embedded ? 'mt-0 rounded-3xl border-slate-100 p-4 shadow-[0_8px_22px_-14px_rgba(15,23,42,0.28)]' : 'mt-4 rounded-2xl border-orange-100 p-6'} bg-white border`} data-testid="push-preferences">
      <h3 className="font-black text-slate-900 mb-1">Welke meldingen wil ik ontvangen?</h3>
      <p className="text-xs text-slate-500 mb-3">Geldt alleen voor jouw account en jouw toestellen.</p>
      <ul className="divide-y divide-slate-100">
        {cats.map((c) => (
          <li key={c.id} className="flex items-center justify-between gap-3 py-2.5">
            <div className="min-w-0">
              <p className="text-sm font-bold text-slate-900">{c.label}</p>
              <p className="text-xs text-slate-500">{c.desc}</p>
            </div>
            <SwitchControl checked={c.enabled} onChange={() => toggle(c.id)} disabled={saving === c.id}
              label={c.label} testid={`push-pref-${c.id}`} size="compact" activeColor="bg-emerald-500" />
          </li>
        ))}
      </ul>
    </div>
  );
}

function BillReminders({ embedded = false, kiosk = false }) {
  const [bills, setBills] = useState([]);
  const [state, setState] = useState('');
  useEffect(() => {
    api.get('/push/bill-reminders').then((r) => setBills(r.data?.bills || [])).catch(() => {});
  }, []);
  const set = (id, patch) => setBills((b) => b.map((x) => (x.id === id ? { ...x, ...patch } : x)));
  const save = async () => {
    setState('saving');
    try {
      const r = await api.put('/push/bill-reminders', { bills });
      setBills(r.data.bills); setState('saved');
    } catch { setState('error'); }
  };
  if (!bills.length) return null;
  const inp = 'w-16 rounded-lg border border-slate-200 px-2 py-1 text-sm font-bold text-center';
  return (
    <div className={kiosk ? 'border-t border-slate-100 pt-6' : `${embedded ? 'mt-0 rounded-3xl border-slate-100 p-4 shadow-[0_8px_22px_-14px_rgba(15,23,42,0.28)]' : 'mt-4 rounded-2xl border-orange-100 p-6'} bg-white border`} data-testid="bill-reminders">
      <h3 className="font-black text-slate-900 mb-1">Vaste betalingen (stroom, water, internet)</h3>
      <p className="text-xs text-slate-500 mb-3">Elke maand een melding voor de vervaldag. Beheerders en kiosk-medewerkers ontvangen deze.</p>
      <ul className="divide-y divide-slate-100">
        {bills.map((b) => (
          <li key={b.id} className="py-3 flex flex-wrap items-center gap-3">
            <div className="min-w-[120px] flex-1">
              <p className="text-sm font-bold text-slate-900">{b.provider} · {b.label}</p>
              <p className="text-xs text-slate-500">
                Betalen voor de
                <input type="number" min="1" max="28" value={b.day} className={`${inp} mx-1`}
                  onChange={(e) => set(b.id, { day: Number(e.target.value) || 1 })} data-testid={`bill-day-${b.id}`} />
                e, melding
                <input type="number" min="0" max="14" value={b.days_before} className={`${inp} mx-1`}
                  onChange={(e) => set(b.id, { days_before: Number(e.target.value) || 0 })} />
                dagen eerder
              </p>
            </div>
            <SwitchControl checked={b.enabled} onChange={() => set(b.id, { enabled: !b.enabled })}
              label={`${b.provider} ${b.label}`} testid={`bill-enabled-${b.id}`} size="compact" activeColor="bg-emerald-500" />
          </li>
        ))}
      </ul>
      <button type="button" onClick={save} disabled={state === 'saving'} data-testid="bill-save"
        className="mt-3 px-4 py-2 rounded-xl bg-orange-500 hover:bg-orange-600 text-white text-sm font-bold">
        {state === 'saving' ? 'Opslaan…' : state === 'saved' ? 'Opgeslagen ✓' : 'Opslaan'}
      </button>
      {state === 'error' && <p className="mt-1 text-xs font-semibold text-red-600">Opslaan mislukt</p>}
    </div>
  );
}

export default function Notifications({ embedded = false, active = true, kiosk = false }) {
  const isStaff = localStorage.getItem('kiosk_staff') === '1';
  const content = isStaff ? <KioskEmployeePush embedded kiosk={kiosk} /> : <AdminNotifications embedded={embedded} active={active} kiosk={kiosk} />;
  if (!kiosk) return content;
  return (
    <div className="space-y-4" data-testid="notifications-kiosk-page">
      <div className="sticky top-0 z-10 bg-[#F4F5F7] py-3">
        <h2 className="flex items-center gap-2 text-2xl font-extrabold text-slate-900"><Bell className="h-6 w-6" /> Notificaties</h2>
        <p className="mt-0.5 text-sm text-slate-500">Beheer meldingen, geluiden en gekoppelde apparaten.</p>
      </div>
      <div className="space-y-6 rounded-2xl border border-slate-200 bg-white p-4 md:p-6" data-testid="notifications-kiosk-card">
        <p className="text-sm text-slate-500">{isStaff
          ? 'Meldingsvoorkeuren en apparaatacties worden direct toegepast.'
          : 'Meldingsvoorkeuren en apparaatacties worden direct toegepast. Vaste betalingen en handtekeningen slaat u afzonderlijk op.'}</p>
        {content}
      </div>
    </div>
  );
}

function AdminNotifications({ embedded = false, active = true, kiosk = false }) {
  const [askConfirm, confirmNode] = useEmbedConfirm(embedded);
  const { clearBadge } = useBadge();
  const desktopPush = window.surirentDesktop?.push;
  const [supported, setSupported] = useState(true);
  const [permission, setPermission] = useState('default');
  const [subscribed, setSubscribed] = useState(false);
  const [deviceCount, setDeviceCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [waitingForPermission, setWaitingForPermission] = useState(false);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [vapidKey, setVapidKey] = useState('');
  const [devices, setDevices] = useState([]);
  const [currentEndpoint, setCurrentEndpoint] = useState('');
  // Tik-geluiden zijn een client-side voorkeur, geen server-state.
  const [tapOn, setTapOn] = useState(() => isTapSoundsEnabled());
  const toggleTaps = () => {
    const next = !tapOn;
    setTapSoundsEnabled(next);
    setTapOn(next);
    if (next) playClickTick();
  };

  useEffect(() => { clearBadge(); }, [clearBadge]);

  const refreshStatus = useCallback(async () => {
    let desktopEnabled = false;
    if (desktopPush) {
      try {
        const status = await desktopPush.status();
        desktopEnabled = status.enabled;
        setSubscribed(desktopEnabled);
        setCurrentEndpoint(desktopEnabled ? 'desktop-current' : '');
      } catch (e) {
        console.warn('[Notifications] Windows push status:', e);
        setError(formatError(e, 'Windows-meldingen controleren mislukt'));
      }
    }
    try {
      const { data } = await api.get('/push/status');
      setDeviceCount((data.devices || 0) + (desktopEnabled ? 1 : 0));
    } catch (e) { console.warn('[Notifications] push status:', e); }
    try {
      const { data } = await api.get('/push/devices');
      const browserDevices = Array.isArray(data) ? data : [];
      setDevices(desktopEnabled
        ? [{ id: 'desktop-current', endpoint: 'desktop-current', label: 'Windows · SuriRent', created_at: null }, ...browserDevices]
        : browserDevices);
    } catch (e) { console.warn('[Notifications] push devices:', e); }
  }, [desktopPush]);

  useEffect(() => {
    if (desktopPush) {
      setPermission('granted');
      refreshStatus();
      return;
    }
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      setSupported(false);
      return;
    }
    setPermission(Notification.permission);
    api.get('/push/vapid-public-key').then((r) => setVapidKey(r.data?.public_key || '')).catch(() => {});
    navigator.serviceWorker.ready.then(async (reg) => {
      const sub = await reg.pushManager.getSubscription();
      setSubscribed(!!sub);
      setCurrentEndpoint(sub?.endpoint || '');
    }).catch(() => {});
    refreshStatus();
  }, [desktopPush, refreshStatus]);
  // Live-sync: apparaten van andere admin sessies (nieuw gekoppeld of
  // verwijderd) refreshen automatisch zodra de SSE-broadcast binnenkomt.
  useAutoRefresh(refreshStatus);

  // Doe de echte subscribe + opslaan naar backend. Wordt zowel gebruikt
  // voor "Activeer" als voor "Opnieuw registreren".
  const doSubscribe = async (force = false) => {
    if (desktopPush) {
      if (force) await desktopPush.disable();
      await desktopPush.enable();
      setCurrentEndpoint('desktop-current');
      return;
    }
    let perm = Notification.permission;
    if (perm === 'default') {
      setWaitingForPermission(true);
      try {
        // Vraag toestemming direct vanuit de klik, voordat andere async stappen
        // de gebruikersinteractie bij sommige browsers ongeldig maken.
        perm = await waitForPushStep(Notification.requestPermission(), 60000,
          'Geen antwoord op de toestemmingsvraag. Controleer of er een venster van de browser openstaat en probeer opnieuw.');
      } finally {
        setWaitingForPermission(false);
      }
    }
    setPermission(perm);
    if (perm !== 'granted') {
      throw new Error(perm === 'denied'
        ? 'Toestemming geweigerd. Sta meldingen toe in browserinstellingen.'
        : 'Toestemming niet gegeven. Kies Toestaan bij de vraag van de browser en probeer opnieuw.');
    }

    const workerError = 'De meldingsservice start niet. Controleer uw internetverbinding en open de app opnieuw.';
    const existing = await waitForPushStep(navigator.serviceWorker.getRegistration(), 20000, workerError);
    if (!existing) await waitForPushStep(navigator.serviceWorker.register('/sw.js'), 20000, workerError);
    const reg = await waitForPushStep(navigator.serviceWorker.ready, 20000, workerError);

    const subscriptionError = 'Het aanmelden voor meldingen duurt te lang. Controleer uw verbinding en probeer opnieuw.';
    let sub = await waitForPushStep(reg.pushManager.getSubscription(), 30000, subscriptionError);
    if (sub && force) {
      // Forceer een nieuwe subscription (handig bij "Opnieuw registreren")
      await waitForPushStep(sub.unsubscribe(), 30000, subscriptionError);
      sub = null;
    }
    if (!sub) {
      if (!vapidKey) throw new Error('VAPID public key ontbreekt — kan niet abonneren');
      sub = await waitForPushStep(reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidKey),
      }), 30000, subscriptionError);
    }
    const subJson = sub.toJSON();
    await api.post('/push/subscribe', {
      endpoint: subJson.endpoint,
      keys: subJson.keys,
      // user_agent sturen we mee zodat we in /push/devices kunnen tonen
      // welk apparaat ("iPhone · Safari", "Windows · Chrome") gekoppeld is.
      user_agent: (typeof navigator !== 'undefined' && navigator.userAgent) || '',
    }, { timeout: 20000 });
    setCurrentEndpoint(subJson.endpoint || '');
    return sub;
  };

  const enable = async () => {
    setLoading(true); setError(''); setMsg('');
    try {
      await doSubscribe(false);
      setSubscribed(true);
      setMsg('Push notificaties ingeschakeld op dit apparaat');
      refreshStatus();
    } catch (e) {
      setError(e.code === 'ECONNABORTED'
        ? 'Het opslaan van het apparaat duurt te lang. Controleer uw verbinding en probeer opnieuw.'
        : formatError(e, 'Push activeren mislukt'));
    } finally { setLoading(false); }
  };

  const reRegister = async () => {
    setLoading(true); setError(''); setMsg('');
    try {
      await doSubscribe(true);
      setSubscribed(true);
      setMsg('Apparaat opnieuw geregistreerd!');
      refreshStatus();
    } catch (e) {
      setError(e.code === 'ECONNABORTED'
        ? 'Het opslaan van het apparaat duurt te lang. Controleer uw verbinding en probeer opnieuw.'
        : formatError(e, 'Push opnieuw registreren mislukt'));
    } finally { setLoading(false); }
  };

  const disable = async () => {
    setLoading(true); setError(''); setMsg('');
    try {
      if (desktopPush) {
        await desktopPush.disable();
        setSubscribed(false);
        setCurrentEndpoint('');
        setMsg('Push notificaties uitgeschakeld');
        await refreshStatus();
        return;
      }
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg) {
        const sub = await reg.pushManager.getSubscription();
        if (sub) {
          await api.post('/push/unsubscribe', { endpoint: sub.endpoint });
          await sub.unsubscribe();
        }
      }
      setSubscribed(false);
      setMsg('Push notificaties uitgeschakeld');
      await refreshStatus();
    } catch (e) { setError(formatError(e)); }
    finally { setLoading(false); }
  };

  const test = async () => {
    setLoading(true); setError(''); setMsg('');
    try {
      const { data } = desktopPush
        ? { data: await desktopPush.test() }
        : await api.post('/push/test', { title: 'SuriRent test', body: 'Werkt het? Mooi zo!' });
      window.dispatchEvent(new CustomEvent('surirent:live-change'));
      if (data.sent === 0) {
        setError(desktopPush
          ? 'De testmelding kon niet worden verzonden naar dit Windows-apparaat.'
          : `Verzonden naar 0 apparaten. ${data.failed > 0 ? `${data.failed} verlopen subscription(s) opgeschoond. ` : ''}Klik op "Opnieuw registreren" hieronder om dit apparaat opnieuw te koppelen.`);
        await refreshStatus();
      } else {
        setMsg(`Test verzonden naar ${data.sent} apparaat${data.sent !== 1 ? 'en' : ''}!`);
      }
    } catch (e) { setError(formatError(e)); }
    finally { setLoading(false); }
  };

  const notifyOverdue = async () => {
    setLoading(true); setError(''); setMsg('');
    try {
      const { data } = await api.post('/push/notify-overdue');
      window.dispatchEvent(new CustomEvent('surirent:live-change'));
      setMsg(`${data.message} (verstuurd naar ${data.sent} apparaten)`);
    } catch (e) { setError(formatError(e)); }
    finally { setLoading(false); }
  };

  // Verwijder een specifiek apparaat uit de gekoppelde push-devices.
  // Wanneer de admin het HUIDIGE apparaat verwijdert moeten we óók de
  // browser-subscription cleanen, anders denkt de browser nog dat hij
  // geabonneerd is en zal /push/subscribe niet opnieuw worden geactiveerd
  // tot reRegister wordt gebruikt.
  const removeDevice = async (dev) => {
    if (!dev?.id) return;
    if (!(await askConfirm(`Apparaat "${dev.label}" verwijderen? Het ontvangt geen meldingen meer.`))) return;
    setLoading(true); setError(''); setMsg('');
    try {
      if (desktopPush && dev.id === 'desktop-current') {
        await desktopPush.disable();
        setSubscribed(false);
        setCurrentEndpoint('');
        setMsg(`"${dev.label}" verwijderd.`);
        await refreshStatus();
        return;
      }
      await api.delete(`/push/devices/${dev.id}`);
      // Is dit het huidige apparaat? Dan ook lokaal unsubscriben.
      if (dev.endpoint && dev.endpoint === currentEndpoint) {
        try {
          const reg = await navigator.serviceWorker.getRegistration();
          const sub = reg && (await reg.pushManager.getSubscription());
          if (sub) await sub.unsubscribe();
        } catch (e) { console.warn('[Notifications] unsubscribe:', e); }
        setSubscribed(false);
        setCurrentEndpoint('');
      }
      setMsg(`"${dev.label}" verwijderd.`);
      await refreshStatus();
    } catch (e) { setError(formatError(e, 'Verwijderen mislukt')); }
    finally { setLoading(false); }
  };

  // UA-detectie zodat we per browser/OS de juiste deblokkeer-stappen tonen.
  const browserInfo = (() => {
    if (typeof navigator === 'undefined') return { os: 'unknown', browser: 'unknown', isStandalone: false };
    const ua = navigator.userAgent.toLowerCase();
    let os = 'unknown';
    if (/iphone|ipad|ipod/.test(ua)) os = 'ios';
    else if (/android/.test(ua)) os = 'android';
    else if (/macintosh|mac os/.test(ua)) os = 'macos';
    else if (/windows/.test(ua)) os = 'windows';
    let browser = 'unknown';
    if (/edg\//.test(ua)) browser = 'edge';
    else if (/chrome\//.test(ua) && !/chromium/.test(ua)) browser = 'chrome';
    else if (/firefox\//.test(ua)) browser = 'firefox';
    else if (/safari\//.test(ua)) browser = 'safari';
    else if (/samsungbrowser/.test(ua)) browser = 'samsung';
    const isStandalone = (typeof window !== 'undefined') && (
      window.matchMedia?.('(display-mode: standalone)')?.matches ||
      window.navigator?.standalone === true
    );
    return { os, browser, isStandalone };
  })();
  const [showUnblockGuide, setShowUnblockGuide] = useState(false);
  const panelClass = kiosk ? 'border-t border-slate-100 pt-6' : embedded
    ? 'bg-white border border-slate-100 rounded-3xl p-4 shadow-[0_8px_22px_-14px_rgba(15,23,42,0.28)]'
    : 'bg-white border border-orange-100 rounded-2xl p-6';
  const sectionMargin = embedded ? 'mt-0' : 'mt-4';

  return (
    <div data-testid="notifications-page" className={kiosk ? 'space-y-6' : embedded ? 'space-y-3' : ''}>
      {confirmNode}
      <div className={embedded ? 'hidden' : 'mb-6'}>
        <h1 className="text-2xl md:text-3xl font-black text-slate-900 tracking-tight">Notificaties & Beveiliging</h1>
        <p className="text-sm text-slate-500 mt-1">Push notificaties, geluiden en gekoppelde apparaten</p>
      </div>

      <NotificationHistory embedded={embedded} active={active} kiosk={kiosk} />

      <div className={embedded ? 'hidden' : 'grid sm:grid-cols-2 gap-4 mb-6'}>
        <div className="bg-white border border-orange-100 rounded-2xl p-5">
          <div className="flex items-center gap-3 mb-3">
            <div className={`w-10 h-10 rounded-xl flex items-center justify-center ${subscribed ? 'bg-emerald-100 text-emerald-600' : 'bg-slate-100 text-slate-500'}`}>
              {subscribed ? <Bell className="w-5 h-5" /> : <BellOff className="w-5 h-5" />}
            </div>
            <div>
              <p className="text-xs font-bold uppercase tracking-widest text-slate-500">Dit apparaat</p>
              <p className="font-black text-slate-900">{subscribed ? 'Ingeschakeld' : 'Uitgeschakeld'}</p>
            </div>
          </div>
          <p className="text-xs text-slate-500">{desktopPush ? 'Status van de Windows-app op dit toestel.' : 'Status van de browser/PWA op dit toestel.'}</p>
        </div>

        <div className="bg-white border border-orange-100 rounded-2xl p-5">
          <div className="flex items-center gap-3 mb-3">
            <div className="w-10 h-10 rounded-xl bg-orange-100 text-[#FF5C00] flex items-center justify-center">
              <Smartphone className="w-5 h-5" />
            </div>
            <div>
              <p className="text-xs font-bold uppercase tracking-widest text-slate-500">Apparaten</p>
              <p className="font-black text-slate-900" data-testid={embedded ? undefined : 'device-count'}>{deviceCount}</p>
            </div>
          </div>
          <p className="text-xs text-slate-500">{desktopPush ? 'Deze Windows-app en gekoppelde browserapparaten.' : 'Totaal aantal apparaten geregistreerd op dit account.'}</p>
        </div>

      </div>

      {!supported ? (
        <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4 flex items-start gap-3 mb-4">
          <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
          <div className="text-sm text-amber-800">
            Push notificaties worden niet ondersteund in deze browser. Probeer Chrome, Edge of Firefox op desktop,
            of installeer de PWA via &quot;Voeg toe aan beginscherm&quot; op iOS Safari (Push werkt vanaf iOS 16.4+).
          </div>
        </div>
      ) : (
        <>
          {error && <div className="mb-4 p-3 bg-red-50 border border-red-200 text-red-600 rounded-xl text-sm" data-testid="notify-error">{error}</div>}
          {msg && <div className="mb-4 p-3 bg-emerald-50 border border-emerald-200 text-emerald-700 rounded-xl text-sm flex items-center gap-2" data-testid="notify-success"><Check className="w-4 h-4 shrink-0" />{msg}</div>}

          <div className={panelClass}>
            <h3 className="font-black text-slate-900 mb-1">Push notificaties</h3>
            <p className="text-sm text-slate-500 mb-4">
              Schakel meldingen in om herinneringen te ontvangen voor openstaande huur en belangrijke updates.
              Klik op een melding om direct naar de juiste pagina te springen.
            </p>
            {waitingForPermission && (
              <p className="mb-3 text-sm font-semibold text-slate-600" role="status">
                Kies Toestaan in de toestemmingsvraag van uw browser. Controleer ook of deze achter een ander venster staat.
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              {!subscribed ? (
                <button onClick={enable} disabled={loading || (!desktopPush && !vapidKey)} data-testid="push-enable"
                  className="inline-flex items-center gap-2 px-5 py-2.5 bg-[#FF5C00] hover:bg-[#E05200] text-white font-bold rounded-xl shadow-[0_10px_25px_-5px_rgba(255,92,0,0.5)] disabled:opacity-50">
                  {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Bell className="w-4 h-4" />}
                  Activeer notificaties
                </button>
              ) : (
                <>
                  <button onClick={test} disabled={loading} data-testid="push-test"
                    className="inline-flex items-center gap-2 px-5 py-2.5 bg-[#FF5C00] hover:bg-[#E05200] text-white font-bold rounded-xl disabled:opacity-50">
                    {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                    Test push
                  </button>
                  {!desktopPush && <button onClick={notifyOverdue} disabled={loading} data-testid="push-overdue"
                    className="inline-flex items-center gap-2 px-5 py-2.5 bg-amber-500 hover:bg-amber-600 text-white font-bold rounded-xl disabled:opacity-50">
                    <AlertTriangle className="w-4 h-4" />
                    Overdue overzicht
                  </button>}
                  <button onClick={() => playPendingApprovalDing()} data-testid="ding-test"
                    className="inline-flex items-center gap-2 px-5 py-2.5 bg-emerald-50 hover:bg-emerald-100 border-2 border-emerald-200 text-emerald-700 font-bold rounded-xl">
                    <Volume2 className="w-4 h-4" />
                    Test geluid
                  </button>
                  <button onClick={reRegister} disabled={loading} data-testid="push-reregister"
                    className="inline-flex items-center gap-2 px-5 py-2.5 bg-blue-50 hover:bg-blue-100 border-2 border-blue-200 text-blue-700 font-bold rounded-xl disabled:opacity-50">
                    <RotateCw className="w-4 h-4" />
                    Opnieuw registreren
                  </button>
                  <button onClick={disable} disabled={loading} data-testid="push-disable"
                    className="inline-flex items-center gap-2 px-5 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded-xl disabled:opacity-50">
                    <BellOff className="w-4 h-4" />
                    Uitschakelen
                  </button>
                </>
              )}
            </div>
            {permission === 'denied' && (
              <div className="mt-3 p-3 bg-amber-50 border border-amber-200 rounded-xl" data-testid="permission-blocked-card">
                <div className="flex items-start gap-3">
                  <div className="w-9 h-9 rounded-lg bg-amber-200/60 text-amber-700 flex items-center justify-center shrink-0">
                    <AlertTriangle className="w-5 h-5" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-bold text-amber-900">
                      Meldingen geblokkeerd op dit apparaat
                    </p>
                    <p className="text-xs text-amber-800 mt-1">
                      Eerder hebt u "Niet toestaan" gekozen. Browser-instellingen moet u handmatig
                      aanpassen — wij kunnen niet opnieuw vragen vanuit de app.
                    </p>
                    <button onClick={() => setShowUnblockGuide(true)} data-testid="unblock-guide-open"
                      className="mt-3 inline-flex items-center gap-1.5 px-3 py-2 bg-amber-500 hover:bg-amber-600 text-white font-bold rounded-lg text-xs">
                      <Shield className="w-3.5 h-3.5" />
                      Toon instructies voor mijn apparaat
                    </button>
                  </div>
                </div>
              </div>
            )}
            {subscribed && deviceCount === 0 && (
              <p className="mt-3 text-xs text-blue-700 bg-blue-50 border border-blue-200 rounded-lg p-2">
                Browser zegt dat dit apparaat geabonneerd is, maar de server heeft de registratie niet.
                Klik op <b>Opnieuw registreren</b> om het te herstellen.
              </p>
            )}
          </div>


          <AndroidAppMeldingen embedded={embedded} kiosk={kiosk} />
          <ApprovalSignatureCard embedded={embedded} kiosk={kiosk} />

          <PushPreferences embedded={embedded} kiosk={kiosk} />
          <BillReminders embedded={embedded} kiosk={kiosk} />

          <div className={`${sectionMargin} ${panelClass}`} data-testid="tap-sounds-section">
            <div className="flex items-center gap-3 mb-2">
              <div className={`w-10 h-10 rounded-xl flex items-center justify-center ${tapOn ? 'bg-emerald-100 text-emerald-600' : 'bg-slate-100 text-slate-400'}`}>
                {tapOn ? <Volume2 className="w-5 h-5" /> : <VolumeX className="w-5 h-5" />}
              </div>
              <div className="flex-1 min-w-0">
                <h3 className="font-black text-slate-900">Tik-geluiden</h3>
                <p className="text-xs text-slate-500">
                  Kort tik-geluid bij elke knop + toets. Werkt op telefoon (PWA) en desktop.
                </p>
              </div>
              <SwitchControl checked={tapOn} onChange={toggleTaps} label="Tik-geluiden"
                testid="tap-sounds-toggle" size="inset" activeColor="bg-emerald-500" />
            </div>
            <p className="text-xs text-slate-500 mt-1 ml-13">
              {tapOn
                ? 'Aan — tik op een knop hierboven om te horen.'
                : 'Uit — de app is volledig stil bij klikken.'}
            </p>
            {tapOn && (
              <div className="mt-4 pt-4 border-t border-slate-100">
                <p className="text-[11px] font-black uppercase tracking-widest text-slate-400 mb-2">
                  Geluiden voorbeluisteren
                </p>
                <div className="flex flex-wrap gap-2">
                  <button onClick={playClickTick} data-testid="sound-test-click"
                    className="px-3 py-2 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-lg text-xs font-bold text-slate-700">
                    Tik (knop)
                  </button>
                  <button onClick={playSwoosh} data-testid="sound-test-swoosh"
                    className="px-3 py-2 bg-sky-50 hover:bg-sky-100 border border-sky-200 rounded-lg text-xs font-bold text-sky-700">
                    Swoosh (sheet)
                  </button>
                  <button onClick={playSuccessPing} data-testid="sound-test-success"
                    className="px-3 py-2 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 rounded-lg text-xs font-bold text-emerald-700">
                    Succes-ping
                  </button>
                  <button onClick={playApproveConfirm} data-testid="sound-test-approve"
                    className="px-3 py-2 bg-orange-50 hover:bg-orange-100 border border-orange-200 rounded-lg text-xs font-bold text-orange-700">
                    Goedkeuring
                  </button>
                  <button onClick={playErrorBuzz} data-testid="sound-test-error"
                    className="px-3 py-2 bg-red-50 hover:bg-red-100 border border-red-200 rounded-lg text-xs font-bold text-red-700">
                    Fout-buzz
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className={`${sectionMargin} ${panelClass}`} data-testid="devices-section">
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <Smartphone className="w-5 h-5 text-[#FF5C00]" />
                <h3 className="font-black text-slate-900">{desktopPush ? 'Deze Windows-app en browsers' : 'Gekoppelde apparaten'}</h3>
              </div>
              <span className="text-xs font-bold text-slate-500 bg-slate-100 px-2 py-1 rounded-full" data-testid="devices-list-count">
                {devices.length}
              </span>
            </div>
            {devices.length === 0 ? (
              <p className="text-sm text-slate-500">
                Nog geen apparaten gekoppeld. Klik op <b>Activeer notificaties</b> hierboven om dit apparaat te koppelen.
              </p>
            ) : (
              <ul className="divide-y divide-slate-100 -mx-2">
                {devices.map((d) => {
                  const isCurrent = d.endpoint && d.endpoint === currentEndpoint;
                  const addedAt = d.created_at ? new Date(d.created_at).toLocaleDateString('nl-NL', {
                    day: '2-digit', month: 'short', year: 'numeric',
                  }) : '—';
                  return (
                    <li key={d.id} className="flex items-center gap-3 px-2 py-3" data-testid={`device-row-${d.id}`}>
                      <div className="w-10 h-10 rounded-xl bg-slate-100 flex items-center justify-center shrink-0">
                        <Smartphone className="w-5 h-5 text-slate-600" />
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <p className="font-bold text-slate-900 text-sm truncate">{d.label}</p>
                          {isCurrent && (
                            <span className="text-[10px] font-black uppercase tracking-widest bg-emerald-100 text-emerald-700 px-2 py-0.5 rounded-full">
                              Dit toestel
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-slate-500 mt-0.5">Gekoppeld op {addedAt}</p>
                      </div>
                      <button onClick={() => removeDevice(d)} disabled={loading}
                        data-testid={`device-delete-${d.id}`}
                        className="shrink-0 inline-flex items-center gap-1.5 px-3 py-2 bg-red-50 hover:bg-red-100 active:bg-red-200 text-red-700 font-bold rounded-lg text-xs disabled:opacity-50 min-h-[40px]">
                        <Trash2 className="w-3.5 h-3.5" /> Verwijder
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            <p className="mt-3 text-xs text-slate-500">
              Verwijder een apparaat hier als je het niet meer gebruikt (oude telefoon, gedeeld toestel).
              Het ontvangt dan geen meldingen meer.
            </p>
          </div>

        </>
      )}

      {showUnblockGuide && (
        <UnblockGuideModal info={browserInfo} onClose={() => setShowUnblockGuide(false)} />
      )}
    </div>
  );
}

// =====================================================================
// UnblockGuideModal — toont per browser/OS de exacte stappen om meldingen
// weer toe te staan + een "Ik heb het gedaan" knop die de pagina herlaadt.
// =====================================================================
function UnblockGuideModal({ info, onClose }) {
  // Bouw stap-lijst op basis van OS + browser.
  const steps = (() => {
    const { os, browser, isStandalone } = info;
    // iOS PWA (Add to Home Screen)
    if (os === 'ios' && isStandalone) {
      return [
        'Sluit deze app (swipe omhoog of druk thuisknop)',
        'Open de Instellingen-app op uw iPhone',
        'Scroll naar beneden en tik op "Berichtgeving"',
        'Tik op de SuriRent / Vastgoed app',
        'Zet "Sta berichtgeving toe" AAN',
        'Open de app opnieuw vanaf het beginscherm',
        'Kom terug naar deze pagina en tik op "Klaar — laad opnieuw"',
      ];
    }
    if (os === 'ios') {
      return [
        'Tik op het AA-icoon links in de adresbalk (Safari)',
        'Kies "Website-instellingen"',
        'Stel "Berichtgeving" in op "Toestaan"',
        'Of: Instellingen-app → Safari → Geavanceerd → Websitegegevens → zoek deze site → verwijder',
        'Laad de pagina opnieuw',
        'Klik op "Klaar — laad opnieuw" hieronder',
      ];
    }
    if (os === 'android') {
      if (browser === 'chrome' || isStandalone) {
        return [
          'Tik op de drie puntjes rechtsboven (menu)',
          'Kies "Instellingen" → "Site-instellingen"',
          'Tik op "Meldingen"',
          'Zoek deze app/site en zet meldingen op "Toestaan"',
          'Of bij PWA: Instellingen-app → Apps → SuriRent → Meldingen → AAN',
          'Kom terug en tik op "Klaar — laad opnieuw"',
        ];
      }
      return [
        'Tik op het slot-icoon links in de adresbalk',
        'Tik op "Toestemmingen" of "Site-instellingen"',
        'Zet "Meldingen" op "Toestaan"',
        'Laad de pagina opnieuw',
      ];
    }
    // Desktop browsers
    if (browser === 'chrome' || browser === 'edge') {
      return [
        'Klik op het slot-icoon links in de adresbalk',
        'Klik op "Site-instellingen"',
        'Zoek "Meldingen" en zet het op "Toestaan"',
        'Sluit het tabblad en open deze pagina opnieuw',
        'Klik op "Klaar — laad opnieuw" hieronder',
      ];
    }
    if (browser === 'firefox') {
      return [
        'Klik op het slot-icoon links in de adresbalk',
        'Klik op "Toestemmingen wissen voor deze site"',
        'Laad de pagina opnieuw',
        'Wanneer gevraagd, klik op "Toestaan"',
      ];
    }
    if (browser === 'safari') {
      return [
        'Klik op "Safari" in de menubalk',
        'Kies "Voorkeuren" → "Websites" → "Meldingen"',
        'Stel deze website in op "Toestaan"',
        'Laad de pagina opnieuw',
      ];
    }
    return [
      'Klik op het slot-/info-icoon links in de adresbalk',
      'Open de site-instellingen',
      'Zet "Meldingen" op "Toestaan"',
      'Laad de pagina opnieuw',
    ];
  })();
  const deviceLabel = (() => {
    const { os, browser, isStandalone } = info;
    const osName = { ios: 'iPhone/iPad', android: 'Android', macos: 'Mac', windows: 'Windows', unknown: 'Apparaat' }[os] || 'Apparaat';
    const brName = { chrome: 'Chrome', edge: 'Edge', firefox: 'Firefox', safari: 'Safari', samsung: 'Samsung Internet', unknown: '' }[browser] || '';
    if (isStandalone) return `${osName} PWA`;
    return brName ? `${osName} · ${brName}` : osName;
  })();

  return (
    <div className="fixed inset-0 z-[200] bg-black/50 flex items-end sm:items-center justify-center p-0 sm:p-4"
      data-testid="unblock-guide-modal" onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()}
        className="w-full sm:max-w-lg bg-white rounded-t-3xl sm:rounded-3xl p-6 shadow-2xl max-h-[90vh] overflow-y-auto"
        style={{ paddingBottom: 'max(env(safe-area-inset-bottom, 24px), 24px)' }}>
        <div className="w-12 h-1.5 bg-slate-300 rounded-full mx-auto mb-4 sm:hidden" />
        <div className="flex items-start gap-3 mb-4">
          <div className="w-12 h-12 rounded-xl bg-orange-100 text-[#FF5C00] flex items-center justify-center shrink-0">
            <Shield className="w-6 h-6" />
          </div>
          <div className="flex-1 min-w-0">
            <h2 className="text-lg font-black text-slate-900">Meldingen weer toestaan</h2>
            <p className="text-xs text-slate-500 mt-0.5">Detectie: <span className="font-bold text-slate-700">{deviceLabel}</span></p>
          </div>
          <button onClick={onClose} data-testid="unblock-guide-close" className="text-slate-400 hover:text-slate-700 p-1">
            ✕
          </button>
        </div>
        <ol className="space-y-3 mb-5">
          {steps.map((s, i) => (
            <li key={i} className="flex gap-3" data-testid={`unblock-step-${i + 1}`}>
              <div className="w-7 h-7 rounded-full bg-orange-100 text-[#FF5C00] flex items-center justify-center shrink-0 font-black text-sm">
                {i + 1}
              </div>
              <p className="text-sm text-slate-700 pt-0.5 leading-relaxed">{s}</p>
            </li>
          ))}
        </ol>
        <div className="flex gap-2">
          <button onClick={onClose}
            className="flex-1 px-4 py-3 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded-xl text-sm">
            Sluiten
          </button>
          <button onClick={() => window.location.reload()} data-testid="unblock-guide-reload"
            className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-3 bg-[#FF5C00] hover:bg-[#E05200] text-white font-bold rounded-xl text-sm">
            <RotateCw className="w-4 h-4" /> Klaar — laad opnieuw
          </button>
        </div>
      </div>
    </div>
  );
}
