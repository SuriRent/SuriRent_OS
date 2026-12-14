import { forwardRef, useCallback, useEffect, useId, useImperativeHandle, useRef, useState } from 'react';
import { AlertCircle, Check, Loader2, Save } from 'lucide-react';
import { api, formatError } from '../../../lib/api';

const Uni5PayCompanySettings = forwardRef(function Uni5PayCompanySettings({ kiosk = false }, ref) {
  const keyId = useId();
  const [config, setConfig] = useState(null);
  const [mode, setMode] = useState('test');
  const [enabled, setEnabled] = useState(false);
  const [keys, setKeys] = useState({ test: '', live: '' });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState({ type: '', text: '' });
  const dirtyRef = useRef(false);
  const load = useCallback(async () => {
    const { data } = await api.get('/company/uni5pay-config');
    setConfig(data);
    setMode(data.mode);
    setEnabled(data.enabled);
    setKeys({ test: '', live: '' });
  }, []);
  useEffect(() => {
    load().catch((error) => setMessage({ type: 'err', text: formatError(error) }));
  }, [load]);
  const persist = async () => {
    await api.put('/company/uni5pay-config', {
      mode, enabled, test_api_key: keys.test, live_api_key: keys.live,
    });
    dirtyRef.current = false;
    if (kiosk) setKeys({ test: '', live: '' });
    try { await load(); }
    catch (error) {
      if (kiosk) throw new Error(`Opgeslagen, maar vernieuwen mislukt: ${formatError(error)}`);
      throw error;
    }
  };
  useImperativeHandle(ref, () => ({
    hasChanges: () => dirtyRef.current && !!config && (
      mode !== config.mode || enabled !== config.enabled || !!keys.test || !!keys.live
    ),
    isBusy: () => busy,
    saveChanges: persist,
  }));
  const save = async () => {
    setBusy(true);
    setMessage({ type: '', text: '' });
    try {
      await persist();
      setMessage({ type: 'ok', text: 'Uni5Pay-instellingen opgeslagen.' });
    } catch (error) {
      setMessage({ type: 'err', text: formatError(error) });
    } finally { setBusy(false); }
  };
  return (
    <div className={kiosk ? 'space-y-4' : 'max-w-4xl space-y-4 rounded-2xl border border-orange-100 bg-white p-5'} data-testid="company-uni5pay-settings">
      <p className="text-sm text-slate-600">
        Ontvang betalingen in SRD rechtstreeks op uw eigen Uni5Pay-account via QR-code of betaallink, in de operator- en huurderskiosk.
        Uw API-keys worden versleuteld op de server bewaard en niet opnieuw getoond.
      </p>
      {!config && !message.text && <Loader2 className="h-6 w-6 animate-spin text-orange-500" aria-label="Instellingen laden" />}
      {config && <>
        <div className="flex gap-2" aria-label="Uni5Pay-modus">
          {['test', 'live'].map((value) => (
            <button key={value} type="button" onClick={() => { dirtyRef.current = true; setMode(value); }} disabled={busy}
              aria-pressed={mode === value} data-testid={`company-uni5pay-mode-${value}`}
              className={`h-11 flex-1 rounded-xl text-sm font-bold ${mode === value
                ? (value === 'live' ? 'bg-emerald-600 text-white' : 'bg-amber-500 text-white')
                : 'bg-slate-100 text-slate-700 hover:bg-slate-200'}`}>
              {value === 'live' ? 'Live (echte betalingen)' : 'Testmodus'}
            </button>
          ))}
        </div>
        {mode === 'live' && <p className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
          Live-modus gebruikt echte betalingen. Test eerst met uw eigen Uni5Pay test-key.
        </p>}
        <div>
          <label htmlFor={keyId} className="mb-1 block text-xs font-bold text-slate-600">
            API-key ({mode}){config[`${mode}_api_key_set`] ? ` - ingesteld: ${config[`${mode}_api_key_masked`]}` : ''}
          </label>
          <input id={keyId} type="password" autoComplete="new-password" value={keys[mode]} disabled={busy}
            onChange={(event) => { dirtyRef.current = true; setKeys((current) => ({ ...current, [mode]: event.target.value })); }}
            placeholder={config[`${mode}_api_key_set`] ? 'Laat leeg om te behouden' : 'Plak uw Uni5Pay API-key'}
            data-testid={`company-uni5pay-${mode}-key`}
            className="h-11 w-full rounded-xl border-2 border-slate-200 px-3 font-mono text-sm outline-none focus:border-[#FF5C00]" />
        </div>
        <label className="flex cursor-pointer items-center gap-3">
          <input type="checkbox" checked={enabled} disabled={busy} onChange={(event) => { dirtyRef.current = true; setEnabled(event.target.checked); }}
            data-testid="company-uni5pay-enabled" className="h-5 w-5 accent-[#FF5C00]" />
          <span className="text-sm font-bold text-slate-900">Uni5Pay+ (QR &amp; betaallink) activeren</span>
        </label>
        {!kiosk && <button type="button" onClick={save} disabled={busy} data-testid="company-uni5pay-save"
          className="flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-[#FF5C00] text-sm font-bold text-white hover:bg-[#E05200] disabled:opacity-50">
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Uni5Pay opslaan
        </button>}
      </>}
      {message.text && <div role={message.type === 'err' ? 'alert' : 'status'} data-testid="company-uni5pay-message"
        className={`flex items-center gap-2 rounded-xl border p-3 text-xs ${message.type === 'ok'
          ? 'border-emerald-200 bg-emerald-50 text-emerald-700' : 'border-red-200 bg-red-50 text-red-700'}`}>
        {message.type === 'ok' ? <Check className="h-4 w-4 shrink-0" /> : <AlertCircle className="h-4 w-4 shrink-0" />} {message.text}
      </div>}
    </div>
  );
});

export default Uni5PayCompanySettings;
