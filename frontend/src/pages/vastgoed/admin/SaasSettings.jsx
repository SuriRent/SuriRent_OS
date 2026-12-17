import { useState, useEffect, useCallback } from 'react';
import {
  Landmark, Mail, Globe, Check, Loader2, Save, AlertCircle, Send, RefreshCw, UserCog, CreditCard, Zap, Bell, Smartphone, QrCode,
} from 'lucide-react';
import { api, formatError } from '../../../lib/api';
import { useAutoRefresh } from '../../../lib/auto-refresh';
import ApkReleases from './ApkReleases';
import { BudgetSmsForm } from './Settings';
import SaasPageHeader from './SaasPageHeader';
import SmsCredit from './SmsCredit';

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const rawData = window.atob((base64String + padding).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(rawData, (char) => char.charCodeAt(0));
}

function Section({ title, icon: Icon, children }) {
  return (
    <div className="overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-sm">
      <div className="flex items-center gap-3 border-b border-slate-100 bg-[#FAF9F7] px-5 py-4">
        <div className="w-10 h-10 rounded-xl flex items-center justify-center bg-orange-50 text-orange-600">
          <Icon className="w-5 h-5" />
        </div>
        <h3 className="text-base font-extrabold text-slate-900">{title}</h3>
      </div>
      <div className="p-5 space-y-3">{children}</div>
    </div>
  );
}

function Field({ label, value, onChange, type = 'text', placeholder, hint, mono, testid, inputMode, maxLength }) {
  return (
    <div>
      <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 mb-1">{label}</label>
      <input type={type} value={value ?? ''} onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder} data-testid={testid} inputMode={inputMode} maxLength={maxLength}
        className={`w-full h-11 px-3 rounded-xl border-2 border-slate-200 focus:border-orange-500 outline-none ${mono ? 'font-mono text-sm' : ''}`} />
      {hint && <p className="text-[11px] text-slate-400 mt-1">{hint}</p>}
    </div>
  );
}

function Toggle({ label, value, onChange, hint, testid }) {
  return (
    <button type="button" onClick={() => onChange(!value)} data-testid={testid}
      className="w-full flex items-center justify-between p-3 rounded-xl bg-slate-50 hover:bg-slate-100 transition">
      <div className="text-left">
        <p className="text-sm font-bold text-slate-900">{label}</p>
        {hint && <p className="text-[11px] text-slate-500 mt-0.5">{hint}</p>}
      </div>
      <div className={`relative w-10 h-6 rounded-full transition ${value ? 'bg-orange-500' : 'bg-slate-300'}`}>
        <span className={`absolute top-0.5 w-5 h-5 rounded-full bg-white transition-all ${value ? 'left-[18px]' : 'left-0.5'}`} />
      </div>
    </button>
  );
}

export function PlatformSmsHistory() {
  const [items, setItems] = useState([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState('');
  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError('');
    try {
      const { data } = await api.get('/superadmin/platform-sms-history');
      setItems(data);
    } catch (e) { setError(formatError(e)); }
    finally { if (!silent) setLoading(false); }
  }, []);
  const refreshStatus = async (id) => {
    setRefreshing(id); setError('');
    try { await api.post(`/superadmin/platform-sms-history/${encodeURIComponent(id)}/status`); await load(); }
    catch (e) { setError(formatError(e)); }
    finally { setRefreshing(''); }
  };
  useEffect(() => { load(); }, [load]);
  useAutoRefresh(() => load(true), 15000);
  const labels = {
    preparing: 'Wordt voorbereid', sending: 'Wordt verzonden',
    accepted: 'Aangenomen door aanbieder', status_unavailable: 'Afleverstatus niet beschikbaar',
    unconfirmed: 'Verzending niet bevestigd', missing_number: 'Geen sms-nummer',
    invalid_number: 'Ongeldig sms-nummer', disabled: 'Platform-sms uitgeschakeld',
    not_payable: 'Factuur niet meer betaalbaar',
    failed: 'Mislukt', rejected: 'Geweigerd', ACK: 'Onderweg', ACCEPTD: 'Onderweg',
    DELIVRD: 'Afgeleverd', SEEN: 'Afgeleverd', UNDELIV: 'Niet afgeleverd',
    FAILED: 'Mislukt', REJECTD: 'Geweigerd', EXPIRED: 'Verlopen', NACK: 'Geweigerd',
    UNKNOWN: 'Status onbekend',
  };
  return <div className="space-y-2 border-t border-slate-100 pt-4" data-testid="platform-sms-history">
    <SmsCredit platform />
    <div className="flex items-center justify-between gap-2">
      <h4 className="text-sm font-bold text-slate-900">Platform-sms: laatste 100 gebeurtenissen</h4>
      <button type="button" onClick={() => load()} disabled={loading} className="text-xs font-bold text-orange-700">
        {loading ? 'Laden...' : 'Vernieuwen'}
      </button>
    </div>
    <p className="text-xs text-slate-500">
      Overgeslagen of onbevestigde berichten worden niet automatisch opnieuw verstuurd.
      Een sms aan de eigenaar gebruikt eerst het abonnementsnummer; anders het nummer van het account.
    </p>
    {error && <p role="alert" className="text-xs text-red-700">{error}</p>}
    {!loading && !items.length && !error && <p className="text-xs text-slate-500">Nog geen platform-sms-gebeurtenissen.</p>}
    <div className="max-h-80 overflow-y-auto space-y-2">
      {items.map((item, index) => <div key={`${item.created_at}-${item.email}-${index}`} className="rounded-xl bg-slate-50 p-3 text-xs">
        <p className="font-bold text-slate-800">{item.purpose} · {labels[item.status] || 'Status onbekend'}</p>
        <p className="break-all text-slate-500">{item.email} · {new Date(item.created_at).toLocaleString('nl-NL')}</p>
        {item.cost_eur != null && <p className="text-slate-500">Kosten: € {item.cost_eur}{item.segments ? ` · ${item.segments} sms-deel/delen` : ''}</p>}
        {item.status_id && <button type="button" disabled={!!refreshing} onClick={() => refreshStatus(item.status_id)}
          className="mt-1 font-bold text-orange-700 disabled:opacity-50">Status ophalen</button>}
      </div>)}
    </div>
  </div>;
}

function StripeSection() {
  const [cfg, setCfg] = useState(null);
  const [mode, setMode] = useState('test');
  const [keys, setKeys] = useState({ test: {}, live: {} });
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState({ type: '', text: '' });
  const webhookUrl = `${process.env.REACT_APP_BACKEND_URL}/api/saas-stripe/webhook`;

  const load = useCallback(async () => {
    const { data } = await api.get('/superadmin/stripe-config');
    setCfg(data); setMode(data.mode);
    setKeys({ test: { publishable_key: data.test.publishable_key }, live: { publishable_key: data.live.publishable_key } });
  }, []);
  useEffect(() => { load().catch((e) => setMsg({ type: 'err', text: formatError(e) })); }, [load]);

  const run = async (kind, fn, ok) => {
    setBusy(kind); setMsg({ type: '', text: '' });
    try { const r = await fn(); setMsg({ type: 'ok', text: ok(r) }); } catch (e) { setMsg({ type: 'err', text: formatError(e) }); }
    finally { setBusy(''); }
  };
  const save = () => run('save', async () => { await api.put('/superadmin/stripe-config', { mode, ...keys }); await load(); },
    () => `Stripe-instellingen opgeslagen (${mode === 'live' ? 'LIVE' : 'test'}-modus).`);
  const test = () => run('test', () => api.post('/superadmin/stripe-config/test'),
    ({ data }) => `Verbonden met ${data.name} (${data.mode === 'live' ? 'LIVE' : 'test'}).`);
  const setK = (m, f, v) => setKeys((k) => ({ ...k, [m]: { ...k[m], [f]: v } }));

  if (!cfg) return null;
  const k = cfg[mode];
  return (
    <Section title="Stripe betalingen (Creditcard & iDEAL)" icon={CreditCard}>
      <div className="flex gap-2" data-testid="stripe-mode-toggle">
        {['test', 'live'].map((m) => (
          <button key={m} type="button" onClick={() => setMode(m)} data-testid={`stripe-mode-${m}`}
            className={`flex-1 h-11 rounded-xl font-bold text-sm transition-colors ${mode === m
              ? (m === 'live' ? 'bg-emerald-600 text-white' : 'bg-amber-500 text-white')
              : 'bg-slate-100 hover:bg-slate-200 text-slate-700'}`}>
            {m === 'live' ? 'Live (echte betalingen)' : 'Testmodus'}
          </button>
        ))}
      </div>
      {mode === 'live' && cfg.mode !== 'live' && (
        <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-xl p-2.5">
          Na opslaan worden alle klantbetalingen echt afgeschreven. Vul eerst uw live sleutels in.
        </p>
      )}
      <Field label={`Publishable key (${mode})`} mono value={keys[mode].publishable_key}
        placeholder={`pk_${mode}_...`} onChange={(v) => setK(mode, 'publishable_key', v)} testid={`stripe-${mode}-pk`} />
      <Field label={k.secret_key_set ? `Secret key (${mode}) — ingesteld: ${k.secret_key_masked}` : `Secret key (${mode})`}
        type="password" mono value={keys[mode].secret_key} placeholder={k.secret_key_set ? 'Laat leeg om te behouden' : `sk_${mode}_...`}
        onChange={(v) => setK(mode, 'secret_key', v)} testid={`stripe-${mode}-sk`} />
      <Field label={k.webhook_secret_set ? `Webhook secret (${mode}) — ingesteld` : `Webhook secret (${mode})`}
        type="password" mono value={keys[mode].webhook_secret} placeholder={k.webhook_secret_set ? 'Laat leeg om te behouden' : 'whsec_...'}
        onChange={(v) => setK(mode, 'webhook_secret', v)} testid={`stripe-${mode}-whsec`}
        hint="Stripe Dashboard → Developers → Webhooks → endpoint toevoegen met events payment_intent.succeeded / payment_failed." />
      <div className="text-[11px] bg-slate-50 border border-slate-200 rounded-xl p-2.5">
        <p className="font-bold text-slate-600 mb-0.5">Webhook URL</p>
        <p className="font-mono text-slate-800 break-all" data-testid="stripe-webhook-url">{webhookUrl}</p>
      </div>
      {msg.text && (
        <div className={`rounded-xl p-2.5 text-xs flex items-center gap-2 border ${msg.type === 'ok'
          ? 'bg-emerald-50 border-emerald-200 text-emerald-700' : 'bg-red-50 border-red-200 text-red-700'}`} data-testid="stripe-msg">
          {msg.type === 'ok' ? <Check className="w-4 h-4 shrink-0" /> : <AlertCircle className="w-4 h-4 shrink-0" />} {msg.text}
        </div>
      )}
      <div className="grid grid-cols-2 gap-2">
        <button type="button" onClick={test} disabled={!!busy} data-testid="stripe-test-btn"
          className="h-11 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-sm flex items-center justify-center gap-2 disabled:opacity-50">
          {busy === 'test' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Zap className="w-4 h-4" />} Test verbinding
        </button>
        <button type="button" onClick={save} disabled={!!busy} data-testid="stripe-save-btn"
          className="h-11 rounded-xl bg-orange-500 hover:bg-orange-600 text-white font-bold text-sm flex items-center justify-center gap-2 disabled:opacity-50">
          {busy === 'save' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />} Stripe opslaan
        </button>
      </div>
    </Section>
  );
}

function Uni5PaySection() {
  const [cfg, setCfg] = useState(null);
  const [mode, setMode] = useState('test');
  const [enabled, setEnabled] = useState(false);
  const [keys, setKeys] = useState({ test: '', live: '' });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState({ type: '', text: '' });

  const load = useCallback(async () => {
    const { data } = await api.get('/superadmin/uni5pay-config');
    setCfg(data);
    setMode(data.mode);
    setEnabled(data.enabled);
    setKeys({ test: '', live: '' });
  }, []);
  useEffect(() => { load().catch((e) => setMsg({ type: 'err', text: formatError(e) })); }, [load]);

  const save = async () => {
    setBusy(true); setMsg({ type: '', text: '' });
    try {
      await api.put('/superadmin/uni5pay-config', {
        mode, enabled, test_api_key: keys.test, live_api_key: keys.live,
      });
      await load();
      setMsg({ type: 'ok', text: `Uni5Pay-instellingen opgeslagen (${mode === 'live' ? 'LIVE' : 'test'}-modus).` });
    } catch (e) {
      setMsg({ type: 'err', text: formatError(e) });
    } finally { setBusy(false); }
  };

  if (!cfg) return null;
  const keyInfo = mode === 'live'
    ? { set: cfg.live_api_key_set, masked: cfg.live_api_key_masked }
    : { set: cfg.test_api_key_set, masked: cfg.test_api_key_masked };

  return (
    <Section title="Uni5Pay+ (QR & betaallink)" icon={QrCode}>
      <p className="text-xs text-slate-500">
        Betalingen worden in SRD aangemaakt. De API-key blijft versleuteld op de server en wordt niet naar de browser teruggestuurd.
      </p>
      <div className="flex gap-2" data-testid="uni5pay-mode-toggle">
        {['test', 'live'].map((value) => (
          <button key={value} type="button" onClick={() => setMode(value)} data-testid={`uni5pay-mode-${value}`}
            className={`flex-1 h-11 rounded-xl font-bold text-sm transition-colors ${mode === value
              ? (value === 'live' ? 'bg-emerald-600 text-white' : 'bg-amber-500 text-white')
              : 'bg-slate-100 hover:bg-slate-200 text-slate-700'}`}>
            {value === 'live' ? 'Live (echte betalingen)' : 'Testmodus'}
          </button>
        ))}
      </div>
      {mode === 'live' && (
        <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-xl p-2.5">
          Live-modus gebruikt echte betalingen. Test eerst met de door Uni5Pay verstrekte test-key.
        </p>
      )}
      <Field label={keyInfo.set ? `API-key (${mode}) — ingesteld: ${keyInfo.masked}` : `API-key (${mode})`}
        type="password" mono value={keys[mode]}
        placeholder={keyInfo.set ? 'Laat leeg om te behouden' : 'Plak de Uni5Pay API-key'}
        onChange={(value) => setKeys((current) => ({ ...current, [mode]: value }))}
        testid={`uni5pay-${mode}-key`} />
      <Toggle label="Uni5Pay-betalingen activeren" value={enabled} onChange={setEnabled}
        hint="Toont QR- en betaallinkopties bij openstaande SaaS-facturen."
        testid="uni5pay-enabled" />
      {msg.text && (
        <div className={`rounded-xl p-2.5 text-xs flex items-center gap-2 border ${msg.type === 'ok'
          ? 'bg-emerald-50 border-emerald-200 text-emerald-700' : 'bg-red-50 border-red-200 text-red-700'}`}
          data-testid="uni5pay-msg">
          {msg.type === 'ok' ? <Check className="w-4 h-4 shrink-0" /> : <AlertCircle className="w-4 h-4 shrink-0" />} {msg.text}
        </div>
      )}
      <button type="button" onClick={save} disabled={busy} data-testid="uni5pay-save-btn"
        className="w-full h-11 rounded-xl bg-orange-500 hover:bg-orange-600 text-white font-bold text-sm flex items-center justify-center gap-2 disabled:opacity-50">
        {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />} Uni5Pay opslaan
      </button>
    </Section>
  );
}

function MopeSection() {
  const [cfg, setCfg] = useState(null);
  const [enabled, setEnabled] = useState(false);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState({ type: '', text: '' });
  const load = useCallback(async () => {
    const { data } = await api.get('/superadmin/saas-mope-config');
    setCfg(data);
    setEnabled(data.enabled);
    setToken('');
  }, []);
  useEffect(() => { load().catch((e) => setMsg({ type: 'err', text: formatError(e) })); }, [load]);
  const save = async () => {
    setBusy(true); setMsg({ type: '', text: '' });
    try {
      await api.put('/superadmin/saas-mope-config', { enabled, api_token: token });
      await load();
      setMsg({ type: 'ok', text: 'Mopé-instellingen opgeslagen.' });
    } catch (e) {
      setMsg({ type: 'err', text: formatError(e) });
    } finally { setBusy(false); }
  };
  return (
    <Section title="Mopé abonnementsbetalingen" icon={Landmark}>
      <p className="text-xs text-slate-500">Gebruik het live webshoptoken van het SuriRent-bedrijfsaccount. Een testtoken kan geen echte facturen betalen.</p>
      {cfg && <>
        <Field label={cfg.token_set ? 'Webshoptoken — ingesteld' : 'Live webshoptoken'} type="password" mono value={token}
          placeholder={cfg.token_set ? 'Laat leeg om te behouden' : 'Plak het live Mopé-token'}
          onChange={setToken} testid="saas-mope-token" />
        <Toggle label="Mopé-betalingen activeren" value={enabled} onChange={setEnabled}
          hint="Beschikbaar bij registratie en het hervatten van een registratiebetaling." testid="saas-mope-enabled" />
        <p className="break-all text-xs text-slate-500">Webhook: {(process.env.REACT_APP_BACKEND_URL || window.location.origin).replace(/\/$/, '')}/api/saas-mope/notify</p>
        <button type="button" onClick={save} disabled={busy} data-testid="saas-mope-save"
          className="w-full h-11 rounded-xl bg-orange-500 hover:bg-orange-600 text-white font-bold text-sm flex items-center justify-center gap-2 disabled:opacity-50">
          {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />} Mopé opslaan
        </button>
      </>}
      {msg.text && <p role={msg.type === 'err' ? 'alert' : 'status'} className={`text-xs ${msg.type === 'err' ? 'text-red-700' : 'text-emerald-700'}`}>{msg.text}</p>}
    </Section>
  );
}

export default function SaasSettings() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [pushDeviceCount, setPushDeviceCount] = useState(0);
  const [pushDeviceBusy, setPushDeviceBusy] = useState(false);
  const [pushDeviceError, setPushDeviceError] = useState('');

  // --- Mijn Account (superadmin login-gegevens) ---
  const [account, setAccount] = useState(null);
  const [accName, setAccName] = useState('');
  const [accEmail, setAccEmail] = useState('');
  const [accPhone, setAccPhone] = useState('');
  const [accSaving, setAccSaving] = useState(false);
  const [accError, setAccError] = useState('');
  const [accSuccess, setAccSuccess] = useState('');
  const [pinConfigured, setPinConfigured] = useState(false);
  const [pin, setPin] = useState('');
  const [pinConfirm, setPinConfirm] = useState('');
  const [pinSaving, setPinSaving] = useState(false);
  const [pinError, setPinError] = useState('');
  const [pinSuccess, setPinSuccess] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [{ data: r }, { data: acc }, { data: pinStatus }] = await Promise.all([
        api.get('/superadmin/settings'),
        api.get('/superadmin/account'),
        api.get('/auth/personal-pin/status'),
      ]);
      setData(r);
      setAccount(acc);
      setAccName(acc.name || '');
      setAccEmail(acc.email || '');
      setAccPhone(acc.phone || '');
      setPinConfigured(!!pinStatus.has_pin);
    } catch (e) {
      setError(formatError(e));
    } finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const save = async () => {
    setSaving(true); setError(''); setSuccess('');
    try {
      // Only send password/api_key fields if user actually typed something
      const payload = {
        banking: data.banking,
        branding: data.branding,
        push_notifications: data.push_notifications,
        fx: {
          mode: data.fx?.mode || 'auto',
          manual_eur_per_srd: Number(data.fx?.manual_eur_per_srd) || 0,
        },
        smtp: {
          enabled: data.smtp.enabled,
          host: data.smtp.host,
          port: data.smtp.port,
          username: data.smtp.username,
          from_name: data.smtp.from_name,
          from_email: data.smtp.from_email,
          use_tls: data.smtp.use_tls,
          ...(data.smtp.password ? { password: data.smtp.password } : {}),
        },
      };
      await api.put('/superadmin/settings', payload);
      setSuccess('Instellingen opgeslagen.');
      setTimeout(() => setSuccess(''), 3000);
      await load();
    } catch (e) {
      setError(formatError(e));
    } finally { setSaving(false); }
  };

  const testSmtp = async () => {
    setTesting(true); setError(''); setSuccess('');
    try {
      await api.post('/superadmin/settings/test-smtp');
      setSuccess('Test-mail verzonden! Controleer uw inbox.');
      setTimeout(() => setSuccess(''), 5000);
    } catch (e) {
      setError(formatError(e));
    } finally { setTesting(false); }
  };

  const saveAccount = async () => {
    setAccSaving(true); setAccError(''); setAccSuccess('');
    try {
      const payload = {};
      if (accName !== (account?.name || '')) payload.name = accName;
      if (accEmail.toLowerCase() !== (account?.email || '').toLowerCase()) {
        payload.email = accEmail;
      }
      if (accPhone !== (account?.phone || '')) payload.phone = accPhone;
      if (Object.keys(payload).length === 0) {
        setAccError('Geen wijzigingen om op te slaan.');
        setAccSaving(false);
        return;
      }
      const { data: r } = await api.put('/superadmin/account', payload);
      setAccount(r);
      setAccEmail(r.email);
      setAccName(r.name);
      setAccPhone(r.phone || '');
      setAccSuccess('Account-instellingen opgeslagen.');
      setTimeout(() => setAccSuccess(''), 4000);
    } catch (e) {
      setAccError(formatError(e));
    } finally { setAccSaving(false); }
  };

  const savePin = async () => {
    setPinError(''); setPinSuccess('');
    if (!/^\d{4}$/.test(pin)) {
      setPinError('De pincode moet precies 4 cijfers bevatten.');
      return;
    }
    if (pin !== pinConfirm) {
      setPinError('De pincodes komen niet overeen.');
      return;
    }
    setPinSaving(true);
    try {
      await api.post('/auth/personal-pin/setup', { pin });
      setPin('');
      setPinConfirm('');
      setPinConfigured(true);
      setPinSuccess('Superadmin-pincode opgeslagen.');
      setTimeout(() => setPinSuccess(''), 4000);
    } catch (e) {
      setPinError(formatError(e, 'Pincode kon niet worden opgeslagen.'));
    } finally { setPinSaving(false); }
  };

  const enablePushOnDevice = async () => {
    setPushDeviceBusy(true);
    setPushDeviceError('');
    try {
      if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
        throw new Error('Pushmeldingen worden niet ondersteund in deze browser.');
      }
      let registration = await navigator.serviceWorker.getRegistration();
      if (!registration) registration = await navigator.serviceWorker.register('/sw.js');
      await navigator.serviceWorker.ready;
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') throw new Error('Sta meldingen toe in de browserinstellingen.');

      const { data: vapid } = await api.get('/push/vapid-public-key');
      if (!vapid.public_key) {
        throw new Error('Push is nog niet geconfigureerd: stel VAPID_PRIVATE_KEY_B64 in bij de backendomgeving van Coolify.');
      }
      let subscription = await registration.pushManager.getSubscription();
      if (!subscription) {
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(vapid.public_key),
        });
      }
      const value = subscription.toJSON();
      await api.post('/push/subscribe', {
        endpoint: value.endpoint,
        keys: value.keys,
        user_agent: navigator.userAgent || '',
      });
      const { data: status } = await api.get('/push/status');
      setPushDeviceCount(status.devices || 0);
    } catch (e) {
      setPushDeviceError(e.response?.data?.detail || e.message || formatError(e, 'Pushmeldingen activeren is mislukt.'));
    } finally { setPushDeviceBusy(false); }
  };

  useEffect(() => {
    api.get('/push/status').then(({ data: status }) => setPushDeviceCount(status.devices || 0))
      .catch(() => {});
  }, []);

  if (loading || !data) {
    return <div className="py-16 flex items-center justify-center"><Loader2 className="w-8 h-8 text-orange-500 animate-spin" /></div>;
  }

  const upd = (section, patch) => setData({ ...data, [section]: { ...data[section], ...patch } });

  return (
    <div className="space-y-4">
      <SaasPageHeader title="Instellingen" icon={UserCog}
        description="Beheer uw account, betaalmethoden en platforminstellingen."
        action={
        <button onClick={save} disabled={saving} data-testid="saas-save"
          className="flex h-11 items-center gap-2 rounded-xl bg-orange-500 px-5 font-extrabold text-white hover:bg-orange-600 disabled:opacity-50">
          {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
          Opslaan
        </button>} />

      {error && (
        <div className="bg-red-50 border border-red-200 text-red-700 rounded-xl p-3 text-sm flex items-center gap-2" data-testid="saas-error">
          <AlertCircle className="w-4 h-4 shrink-0" /> {error}
        </div>
      )}
      {success && (
        <div className="bg-emerald-50 border border-emerald-200 text-emerald-700 rounded-xl p-3 text-sm flex items-center gap-2" data-testid="saas-success">
          <Check className="w-4 h-4 shrink-0" /> {success}
        </div>
      )}

      <div className="grid lg:grid-cols-2 gap-4">
        <Section title="Mijn Account" icon={UserCog}>
          <p className="text-xs text-slate-500 -mt-1">
            Beheer je accountnaam en e-mailadres. Inloggen gaat uitsluitend met je superadmin-pincode.
          </p>
          <Field label="Naam" value={accName} placeholder="bv. Superadmin"
            onChange={setAccName} testid="acc-name" />
          <Field label="Account e-mailadres" type="email" value={accEmail}
            placeholder="bv. jij@bedrijf.sr"
            onChange={setAccEmail} testid="acc-email"
            hint="Accountcontactgegevens; aanmelden op het superadmin-portaal gebeurt uitsluitend met de pincode." />
          <Field label="Sms-nummer" type="tel" value={accPhone} onChange={setAccPhone}
            placeholder="+597..." testid="acc-phone"
            hint="Voor platformmeldingen aan dit account. Gebruik een nummer met landcode." />
          {accError && (
            <div className="bg-red-50 border border-red-200 text-red-700 rounded-xl p-2.5 text-xs flex items-center gap-2" data-testid="acc-error">
              <AlertCircle className="w-4 h-4 shrink-0" /> {accError}
            </div>
          )}
          {accSuccess && (
            <div className="bg-emerald-50 border border-emerald-200 text-emerald-700 rounded-xl p-2.5 text-xs flex items-center gap-2" data-testid="acc-success">
              <Check className="w-4 h-4 shrink-0" /> {accSuccess}
            </div>
          )}
          <button type="button" onClick={saveAccount} disabled={accSaving} data-testid="acc-save"
            className="w-full h-11 rounded-xl bg-orange-500 hover:bg-orange-600 text-white font-bold text-sm flex items-center justify-center gap-2 disabled:opacity-50">
            {accSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
            Account opslaan
          </button>
          <div className="border-t border-slate-100 pt-4 mt-4 space-y-3" data-testid="superadmin-pin-settings">
            <div>
              <p className="text-sm font-bold text-slate-900">Inloggen met pincode</p>
              <p className="text-xs text-slate-500 mt-1">
                {pinConfigured
                  ? 'Er is een pincode ingesteld. Stel hieronder een nieuwe pincode in om deze te wijzigen.'
                  : 'Stel een 4-cijferige pincode in. Dit is de enige manier om in te loggen op het superadmin-portaal.'}
              </p>
            </div>
            <Field label="Nieuwe pincode" type="password" value={pin} placeholder="4 cijfers"
              onChange={setPin} testid="superadmin-pin" inputMode="numeric" maxLength={4}
              hint="De pincode wordt beveiligd opgeslagen." />
            <Field label="Pincode bevestigen" type="password" value={pinConfirm} placeholder="Herhaal de pincode"
              onChange={setPinConfirm} testid="superadmin-pin-confirm" inputMode="numeric" maxLength={4} />
            {pinError && (
              <div className="bg-red-50 border border-red-200 text-red-700 rounded-xl p-2.5 text-xs flex items-center gap-2" role="alert" data-testid="superadmin-pin-error">
                <AlertCircle className="w-4 h-4 shrink-0" /> {pinError}
              </div>
            )}
            {pinSuccess && (
              <div className="bg-emerald-50 border border-emerald-200 text-emerald-700 rounded-xl p-2.5 text-xs flex items-center gap-2" role="status" data-testid="superadmin-pin-success">
                <Check className="w-4 h-4 shrink-0" /> {pinSuccess}
              </div>
            )}
            <button type="button" onClick={savePin} disabled={pinSaving} data-testid="superadmin-pin-save"
              className="w-full h-11 rounded-xl border border-orange-200 bg-orange-50 hover:bg-orange-100 text-orange-800 font-bold text-sm flex items-center justify-center gap-2 disabled:opacity-50">
              {pinSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
              {pinConfigured ? 'Pincode wijzigen' : 'Pincode instellen'}
            </button>
          </div>
        </Section>

        <Section title="Bankoverschrijving" icon={Landmark}>
          <Field label="Banknaam" value={data.banking?.bank_name} placeholder="bv. DSB Bank N.V."
            onChange={(v) => upd('banking', { bank_name: v })} testid="bank-name" />
          <Field label="Tenaamstelling" value={data.banking?.account_name} placeholder="bv. SuriRent N.V."
            onChange={(v) => upd('banking', { account_name: v })} testid="bank-account-name" />
          <Field label="Rekeningnummer" value={data.banking?.account_number} mono placeholder="bv. 12.34.56.789"
            onChange={(v) => upd('banking', { account_number: v })} testid="bank-account-number" />
          <Field label="SWIFT/BIC" value={data.banking?.swift} mono placeholder="bv. DSBBSRPA"
            onChange={(v) => upd('banking', { swift: v })} testid="bank-swift" />
          <Field label="Support e-mail" value={data.banking?.support_email} placeholder="billing@uwbedrijf.sr"
            onChange={(v) => upd('banking', { support_email: v })} testid="bank-support-email" />
          <Field label="WhatsApp" value={data.banking?.whatsapp} placeholder="+597 ..."
            type="tel" onChange={(v) => upd('banking', { whatsapp: v })} testid="bank-whatsapp"
            hint="Ook gebruikt voor de zwevende WhatsApp-knop op de marketingwebsite. Vul het nummer met landcode in. Laat leeg om de knop te verbergen." />
        </Section>

        <StripeSection />
        <Uni5PaySection />
        <MopeSection />

        <Section title="BudgetSMS" icon={Smartphone}>
          <BudgetSmsForm initial={data.messente} platform />
          <PlatformSmsHistory />
        </Section>

        <Section title="Superadmin pushmeldingen" icon={Bell}>
          <p className="text-xs text-slate-500">
            Kies van welke gebeurtenissen je een pushmelding ontvangt. Meldingen komen alleen op apparaten
            waarop je hieronder push hebt ingeschakeld.
          </p>
          <Toggle label="Pushmeldingen in- of uitschakelen"
            hint="Hoofdschakelaar voor alle onderstaande categorieën"
            value={data.push_notifications?.enabled}
            onChange={(v) => upd('push_notifications', { enabled: v })}
            testid="saas-push-enabled" />
          {[
            ['new_customers', 'Nieuwe klantregistraties'],
            ['payments', 'Ontvangen betalingen'],
            ['open_invoices', 'Openstaande facturen'],
            ['arrears', 'Vervallen facturen en achterstanden'],
            ['trials_expired', 'Verlopen proefperiodes'],
          ].map(([key, label]) => (
            <Toggle key={key} label={label}
              value={data.push_notifications?.[key]}
              onChange={(v) => upd('push_notifications', { [key]: v })}
              testid={`saas-push-${key}`} />
          ))}
          <div className="rounded-xl border border-emerald-100 bg-emerald-50 p-3 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-sm text-emerald-900">
              <Smartphone className="w-4 h-4 shrink-0" />
              <span>{pushDeviceCount} superadmin-apparaat{pushDeviceCount === 1 ? '' : 'en'} gekoppeld</span>
            </div>
            <button type="button" onClick={enablePushOnDevice} disabled={pushDeviceBusy}
              data-testid="saas-push-device-enable"
              className="shrink-0 h-10 px-3 rounded-xl bg-orange-500 hover:bg-orange-600 text-white text-xs font-bold disabled:opacity-50">
              {pushDeviceBusy ? 'Bezig…' : 'Dit apparaat koppelen'}
            </button>
          </div>
          {pushDeviceError && (
            <p className="text-xs text-red-700" role="alert" data-testid="saas-push-device-error">{pushDeviceError}</p>
          )}
          <p className="text-[11px] text-slate-400">
            Facturen en achterstanden worden dagelijks samengevat. De publieke VAPID-sleutel wordt
            automatisch afgeleid van de privésleutel in Coolify. Geef de privésleutel nooit door aan de browser.
          </p>
        </Section>

        <Section title="Wisselkoers SRD → EUR" icon={RefreshCw}>
          <div className="flex gap-2">
            {['auto', 'manual'].map((m) => (
              <button key={m} type="button" onClick={() => upd('fx', { mode: m })}
                data-testid={`fx-mode-${m}`}
                className={`flex-1 h-11 rounded-xl font-bold text-sm transition ${
                  (data.fx?.mode || 'auto') === m ? 'bg-orange-500 text-white' : 'bg-slate-100 hover:bg-slate-200 text-slate-700'
                }`}>
                {m === 'auto' ? 'Automatisch (live)' : 'Handmatig'}
              </button>
            ))}
          </div>
          {(data.fx?.mode || 'auto') === 'auto' && (
            <div className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-xl p-3 space-y-1">
              <p><strong>Live koers</strong> wordt elk 6 uur opgehaald van open.er-api.com (gratis).</p>
              {data.fx?.cached_rate > 0 && (
                <p>Laatst opgehaald: <span className="font-mono">1 SRD = €{Number(data.fx.cached_rate).toFixed(4)}</span>
                  {data.fx?.cached_at && <> · {new Date(data.fx.cached_at).toLocaleString('nl-NL')}</>}
                </p>
              )}
            </div>
          )}
          {(data.fx?.mode || 'auto') === 'manual' && (
            <Field label="Vaste koers — EUR per 1 SRD" type="number" mono
              value={data.fx?.manual_eur_per_srd || ''} placeholder="bv. 0.023"
              onChange={(v) => upd('fx', { manual_eur_per_srd: v })} testid="fx-manual-rate"
              hint="Wordt gebruikt voor EUR-equivalent op facturen. Sla op om te activeren." />
          )}
        </Section>

        <Section title="Platform e-mail (SMTP)" icon={Mail}>
          <Toggle label="SMTP ingeschakeld" hint="Wordt gebruikt voor welkom-mails en facturen"
            value={data.smtp?.enabled} onChange={(v) => upd('smtp', { enabled: v })} testid="smtp-enabled" />
          <div className="grid grid-cols-3 gap-2">
            <div className="col-span-2">
              <Field label="SMTP Host" value={data.smtp?.host} placeholder="smtp.gmail.com"
                onChange={(v) => upd('smtp', { host: v })} testid="smtp-host" />
            </div>
            <Field label="Poort" type="number" value={data.smtp?.port}
              onChange={(v) => upd('smtp', { port: Number(v) || 587 })} testid="smtp-port" />
          </div>
          <Field label="Gebruikersnaam" value={data.smtp?.username}
            onChange={(v) => upd('smtp', { username: v })} testid="smtp-username" />
          <Field label={data.smtp?.password_set ? 'Wachtwoord (vervang om te wijzigen)' : 'Wachtwoord'} type="password"
            value={data.smtp?.password || ''} placeholder={data.smtp?.password_set ? '••••••••••••' : ''}
            onChange={(v) => upd('smtp', { password: v })} testid="smtp-password" />
          <div className="grid grid-cols-2 gap-2">
            <Field label="Afzender naam" value={data.smtp?.from_name}
              onChange={(v) => upd('smtp', { from_name: v })} testid="smtp-from-name" />
            <Field label="Afzender e-mail" value={data.smtp?.from_email} placeholder="no-reply@uwbedrijf.sr"
              onChange={(v) => upd('smtp', { from_email: v })} testid="smtp-from-email" />
          </div>
          <Toggle label="STARTTLS gebruiken" hint="Aanbevolen voor poort 587"
            value={data.smtp?.use_tls} onChange={(v) => upd('smtp', { use_tls: v })} testid="smtp-use-tls" />
          <button type="button" onClick={testSmtp} disabled={testing || !data.smtp?.enabled} data-testid="smtp-test"
            className="w-full h-11 rounded-xl bg-orange-500 hover:bg-orange-600 text-white font-bold text-sm flex items-center justify-center gap-2 disabled:opacity-50">
            {testing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
            Verstuur test-mail naar mijzelf
          </button>
        </Section>

        <Section title="Platform branding" icon={Globe}>
          <Field label="Platform naam" value={data.branding?.platform_name} placeholder="SuriRent"
            onChange={(v) => upd('branding', { platform_name: v })} testid="branding-name" />
          <Field label="App URL" value={data.branding?.app_url} placeholder="https://app.surirent.sr" mono
            onChange={(v) => upd('branding', { app_url: v })} testid="branding-app-url"
            hint="Gebruikt in welkom-mails en kwitanties. Override van APP_PUBLIC_URL env." />
        </Section>

        <ApkReleases />
        <ApkReleases type="exe" />
        <ApkReleases type="huurder-exe" />
        <ApkReleases type="huurder-apk" />
        <ApkReleases type="klantenscherm-exe" />
        <ApkReleases type="klantenscherm-apk" />
      </div>
    </div>
  );
}
