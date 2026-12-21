import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Loader2, X } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { api, formatError, fmtMoney } from '../lib/api';
import { playSuccessPing } from '../lib/tap-sounds';
import { StripePayElements } from './StripePayElements';
import { openKioskPaymentPage } from '../lib/kiosk-payment-window';
import { directRentIntent } from '../lib/direct-rent-intent';

export function KioskMopePanel({ payload, tenantName, autoOpen = false, onPaymentView, onClose, onPaid, zIndex = 80 }) {
  const [request, setRequest] = useState(null);
  const [error, setError] = useState('');
  const [launchError, setLaunchError] = useState('');
  const requestRef = useRef(null);
  const currency = payload.currency || 'SRD';

  useEffect(() => {
    let stopped = false;
    let timer;
    const poll = async (paymentId) => {
      try {
        const { data } = await api.get(`/kiosk/mope/status/${paymentId}`);
        if (stopped) return;
        if (data.status === 'paid') {
          stopped = true;
          playSuccessPing();
          onPaid(paymentId);
          return;
        }
        if (data.status === 'expired') {
          setError('Dit Mopé-betaalverzoek is verlopen. Sluit dit venster en probeer opnieuw.');
          onPaymentView?.({ kind: 'error', method: 'mope', message: 'Dit Mopé-betaalverzoek is verlopen.' });
          return;
        }
      } catch (e) {
        if (stopped) return;
        setError(formatError(e, 'De Mopé-betaalstatus kon niet worden gecontroleerd.'));
        onPaymentView?.({ kind: 'error', method: 'mope', message: formatError(e, 'De betaalstatus kon niet worden gecontroleerd.') });
        return;
      }
      if (!stopped) timer = setTimeout(() => poll(paymentId), 2500);
    };
    if (!requestRef.current) {
      requestRef.current = api.post('/kiosk/mope/request', {
        tenant_id: payload.tenant_id, amount: payload.amount, currency, booking_intent: directRentIntent(payload),
      });
    }
    requestRef.current.then(({ data }) => {
      if (stopped) return;
      if (!data.payment_id || !data.url) throw new Error('Mopé gaf geen geldige betaalgegevens terug.');
      if (autoOpen && !openKioskPaymentPage(data.url)) {
        setLaunchError('De betaalpagina kon niet automatisch worden geopend. Sta pop-ups toe of gebruik de betaallink hieronder.');
      }
      setRequest(data);
      onPaymentView?.({ kind: 'link', method: 'mope', url: data.url, ...(data.mode ? { mode: data.mode } : {}) });
      poll(data.payment_id);
    }).catch((e) => {
      if (!stopped) {
        setError(formatError(e, 'Kon het Mopé-betaalverzoek niet starten'));
        onPaymentView?.({ kind: 'error', method: 'mope', message: formatError(e, 'Kon het Mopé-betaalverzoek niet starten') });
      }
    });
    return () => { stopped = true; if (timer) clearTimeout(timer); };
  }, []);

  return createPortal(
    <div style={{ zIndex }} className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4" data-testid="kiosk-mope-panel">
      <div className="bg-white rounded-3xl w-full max-w-lg max-h-[92vh] overflow-auto shadow-2xl p-6 text-center">
        <div className="flex items-start justify-between gap-3 mb-4 text-left">
          <div>
            <p className="text-xs font-bold uppercase tracking-widest text-slate-400">Mopé · {tenantName}</p>
            <p className="text-2xl font-black text-slate-900">{fmtMoney(payload.amount, currency)}</p>
          </div>
          <button onClick={onClose} data-testid="kiosk-mope-close" className="w-10 h-10 rounded-full bg-slate-100 hover:bg-slate-200 flex items-center justify-center"><X className="w-5 h-5 text-slate-600" /></button>
        </div>
        {error && <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-xl p-3 mb-3" data-testid="kiosk-mope-error">{error}</p>}
        {!request && !error && <div role="status" className="py-12 flex items-center justify-center gap-2 text-sm text-slate-500"><Loader2 className="w-8 h-8 text-orange-500 animate-spin" /> Mopé betaalpagina openen...</div>}
        {launchError && <p role="alert" className="mb-3 text-sm text-red-700">{launchError}</p>}
        {request && !error && (
          <>
            <div className="inline-block p-4 bg-white rounded-2xl border-2 border-slate-200">
              <QRCodeSVG value={request.url} size={240} />
            </div>
            <p className="text-sm font-bold text-slate-900 mt-4">Scan de QR-code met de Mopé-app</p>
            <p className="text-xs text-slate-500 mt-1 inline-flex items-center gap-1.5"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Wachten op bevestiging van Mopé…</p>
            <a href={request.url} target="_blank" rel="noreferrer" className="mt-4 block text-sm font-bold text-[#FF5C00] underline">Open Mopé-betaallink</a>
            <p className="text-[11px] text-slate-400 mt-3">Het verzoek blijft maximaal 24 uur actief; sluiten annuleert het niet.</p>
          </>
        )}
        <button onClick={onClose} data-testid="kiosk-mope-cancel" className="mt-6 w-full h-12 rounded-2xl bg-slate-100 text-slate-700 font-bold">Sluiten</button>
      </div>
    </div>,
    document.body,
  );
}

export function KioskStripePanel({ payload, method, tenantName, autoOpen = true, customerCheckout = false, onPaymentView, onClose, onPaid, zIndex = 80 }) {
  const [intent, setIntent] = useState(null);
  const [err, setErr] = useState('');
  const [launchError, setLaunchError] = useState('');
  const requestRef = useRef(null);
  const cur = payload.currency || 'SRD';
  const openBank = (url) => {
    setLaunchError(openKioskPaymentPage(url) ? '' : 'De bankpagina kon niet automatisch worden geopend. Sta pop-ups toe of gebruik de knop hieronder.');
  };
  useEffect(() => {
    let active = true;
    if (!requestRef.current) {
      requestRef.current = api.post('/kiosk/stripe/intent', { tenant_id: payload.tenant_id, amount: payload.amount, currency: cur, method, origin: window.location.origin, booking_intent: directRentIntent(payload) });
    }
    requestRef.current.then(({ data }) => {
      if (!active) return;
      if (!data.payment_intent_id) throw new Error('Stripe gaf geen geldige betaalgegevens terug.');
      if (data.redirect_url && autoOpen) openBank(data.redirect_url);
      setIntent(data);
      onPaymentView?.({
        method: method === 'ideal' ? 'ideal' : 'creditcard', kind: data.redirect_url ? 'link' : 'card',
        ...(data.mode ? { mode: data.mode } : {}),
        ...(data.redirect_url ? { url: data.redirect_url } : {
          publishable_key: data.publishable_key, client_secret: data.client_secret,
          amount_label: `€${(data.amount_eur_cents / 100).toFixed(2)}`,
        }),
      });
    }).catch((e) => {
      if (active) {
        setErr(formatError(e));
        onPaymentView?.({ kind: 'error', method: method === 'ideal' ? 'ideal' : 'creditcard', message: formatError(e) });
      }
    });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (!intent) return undefined;
    let stop = false;
    let timer;
    const tick = async () => {
      try {
        const { data } = await api.get(`/kiosk/stripe/status/${intent.payment_intent_id}`);
        if (stop) return;
        if (data.status === 'paid') { stop = true; playSuccessPing(); onPaid(intent.payment_intent_id); return; }
        if (data.status === 'failed' || data.status === 'canceled') {
          setErr('Betaling mislukt of geannuleerd — probeer opnieuw.');
          onPaymentView?.({ kind: 'error', method: method === 'ideal' ? 'ideal' : 'creditcard', message: 'Betaling mislukt of geannuleerd.' });
          return;
        }
      } catch (e) {
        if (!stop) {
          setErr(formatError(e, 'De Stripe-betaalstatus kon niet worden gecontroleerd.'));
          onPaymentView?.({ kind: 'error', method: method === 'ideal' ? 'ideal' : 'creditcard', message: formatError(e, 'De betaalstatus kon niet worden gecontroleerd.') });
        }
        return;
      }
      if (!stop) timer = setTimeout(tick, 2000);
    };
    tick();
    return () => { stop = true; clearTimeout(timer); };
  }, [intent]);
  const eur = intent ? `€${(intent.amount_eur_cents / 100).toFixed(2)}` : '';
  return createPortal(
    <div style={{ zIndex }} className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4" data-testid="kiosk-stripe-panel">
      <div className="bg-white rounded-3xl w-full max-w-lg max-h-[92vh] overflow-auto shadow-2xl p-6">
        <div className="flex items-start justify-between gap-3 mb-4">
          <div>
            <p className="text-xs font-bold uppercase tracking-widest text-slate-400">{method === 'ideal' ? 'iDEAL' : 'Creditcard'} · {tenantName}</p>
            <p className="text-2xl font-black text-slate-900">{fmtMoney(payload.amount, cur)} {eur && <span className="text-base font-bold text-[#FF5C00]">({eur})</span>}</p>
          </div>
          <button onClick={onClose} data-testid="kiosk-stripe-close" className="w-10 h-10 rounded-full bg-slate-100 hover:bg-slate-200 flex items-center justify-center"><X className="w-5 h-5 text-slate-600" /></button>
        </div>
        {err && <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-xl p-3 mb-3" data-testid="kiosk-stripe-error">{err}</p>}
        {launchError && <p role="alert" className="mb-3 text-sm text-red-700">{launchError}</p>}
        {!err && !intent && <div role="status" className="py-12 flex items-center justify-center gap-2 text-sm text-slate-500"><Loader2 className="w-8 h-8 text-orange-500 animate-spin" /> {method === 'ideal' ? 'Bankpagina openen...' : 'Betaalformulier laden...'}</div>}
        {intent && intent.redirect_url && (
          <div className="text-center py-4" data-testid="kiosk-stripe-ideal">
            <p className="text-sm font-bold text-slate-900">Rond de betaling af op de iDEAL-pagina</p>
            <p className="text-xs text-slate-500 mt-1 inline-flex items-center gap-1.5"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Wacht op betaling…</p>
            <button onClick={() => openBank(intent.redirect_url)} data-testid="kiosk-stripe-ideal-open"
              className="mt-4 w-full h-14 rounded-2xl bg-[#CC0066] hover:bg-[#B3005A] text-white font-black">Open iDEAL-betaalpagina</button>
          </div>
        )}
        {intent && !intent.redirect_url && !customerCheckout && (
          <StripePayElements publishableKey={intent.publishable_key} clientSecret={intent.client_secret} amountLabel={eur}
            returnUrl={`${window.location.origin}/betalen/${intent.token}`} onPaid={() => {}} />
        )}
        {intent && !intent.redirect_url && customerCheckout && <p role="status" className="py-6 text-center font-bold">De huurder vult de kaartgegevens in op het klantenscherm. Wachten op betaalbevestiging...</p>}
        {intent?.mode === 'test' && <p className="text-[10px] text-center font-bold uppercase tracking-widest text-amber-600 mt-4">Testmodus</p>}
      </div>
    </div>,
    document.body,
  );
}
