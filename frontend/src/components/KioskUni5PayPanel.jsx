import { useEffect, useId, useRef, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import { api, formatError, fmtMoney } from '../lib/api';
import Modal from './Modal';
import Uni5PayQrCard from './Uni5PayQrCard';
import useVisualViewportPosition from '../lib/use-visual-viewport-position';
import { openKioskPaymentPage } from '../lib/kiosk-payment-window';
import { directRentIntent } from '../lib/direct-rent-intent';

export default function KioskUni5PayPanel({ payload, method, tenantPortal = false, autoOpen = false, onPaymentView, onClose, onPaid }) {
  const [payment, setPayment] = useState(null);
  const [error, setError] = useState('');
  const [finished, setFinished] = useState(false);
  const [checking, setChecking] = useState(false);
  const [launchError, setLaunchError] = useState('');
  const [retryingQr, setRetryingQr] = useState(false);
  const requestRef = useRef(null);
  const checkRef = useRef(null);
  const closeRef = useRef(null);
  const dialogRef = useRef(null);
  const mountedRef = useRef(false);
  const completedRef = useRef(false);
  const callbacks = useRef({ onClose, onPaid, onPaymentView });
  callbacks.current = { onClose, onPaid, onPaymentView };
  const titleId = useId();
  const prefix = tenantPortal ? '/tenant-portal' : '/kiosk';
  const qrOnly = method === 'qr';
  useVisualViewportPosition(dialogRef, qrOnly ? 768 : 0);

  useEffect(() => {
    mountedRef.current = true;
    const previousFocus = document.activeElement;
    closeRef.current?.focus();
    const keydown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        callbacks.current.onClose();
      }
      if (event.key !== 'Tab') return;
      const buttons = [...dialogRef.current.querySelectorAll('button:not(:disabled), a[href]')];
      const first = buttons[0];
      const last = buttons[buttons.length - 1];
      if ((event.shiftKey && document.activeElement === first)
          || (!event.shiftKey && document.activeElement === last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    };
    document.addEventListener('keydown', keydown);
    return () => {
      mountedRef.current = false;
      document.removeEventListener('keydown', keydown);
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, []);

  useEffect(() => {
    let active = true;
    let completed = false;
    let timer;
    let attempts = 0;
    const check = async (id) => {
      setChecking(true);
      setError('');
      try {
        const { data } = await api.get(`${prefix}/uni5pay/status/${encodeURIComponent(id)}`);
        if (!active || completed) return;
        if (data.status === 'paid') {
          completed = true;
          completedRef.current = true;
          setRetryingQr(false);
          callbacks.current.onPaid(id);
          return;
        }
        if (data.status !== 'pending') {
          completedRef.current = true;
          setRetryingQr(false);
          throw new Error('De Uni5Pay-betaling is mislukt of geannuleerd. Sluit dit venster en probeer opnieuw.');
        }
        attempts += 1;
        if (attempts < 60) timer = setTimeout(() => check(id), 3000);
        else setFinished(true);
      } catch (err) {
        if (active) {
          const message = formatError(err, 'De betaalstatus kon niet worden gecontroleerd.');
          setError(message);
          onPaymentView?.({ kind: 'error', method: `uni5pay_${method}`, message });
          setFinished(true);
        }
      } finally { if (active) setChecking(false); }
    };
    if (!requestRef.current) {
      requestRef.current = api.post(`${prefix}/uni5pay/request`, {
        amount: payload.amount, currency: payload.currency || 'SRD', method,
        ...(!tenantPortal ? { tenant_id: payload.tenant_id } : {}),
        booking_intent: directRentIntent(payload),
      });
    }
    requestRef.current.then(({ data }) => {
      if (!active) return;
      if (!data.id || data.method !== method
          || (method === 'qr' ? !data.qr_image && !(data.qr_error && data.payment_link) : !data.payment_link)) {
        throw new Error('Uni5Pay gaf geen geldige betaalgegevens terug.');
      }
      if (method === 'link' && autoOpen && !openKioskPaymentPage(data.payment_link)) {
        setLaunchError('De betaalpagina kon niet automatisch worden geopend. Sta pop-ups toe of gebruik de knop hieronder.');
      }
      setPayment(data);
      const nativeQr = method === 'qr' && !!data.qr_image;
      onPaymentView?.({
        kind: nativeQr ? 'qr' : 'link', method: `uni5pay_${method}`,
        ...(data.mode ? { mode: data.mode } : {}),
        ...(nativeQr ? {
          qr_image: data.qr_image,
          ...(data.payment_link ? { url: data.payment_link } : {}),
          ...(data.deep_link ? { deep_link: data.deep_link } : {}),
        } : { url: data.payment_link }),
        ...(data.qr_error ? { message: data.qr_error } : {}),
      });
      checkRef.current = () => check(data.id);
      check(data.id);
    }).catch((err) => {
      if (active) {
        const message = formatError(err, 'De Uni5Pay-betaling kon niet worden gestart.');
        setError(message);
        onPaymentView?.({ kind: 'error', method: `uni5pay_${method}`, message });
      }
    });
    return () => { active = false; clearTimeout(timer); };
  }, [method, payload.amount, payload.currency, payload.tenant_id, prefix, tenantPortal, autoOpen]);

  useEffect(() => {
    if (!qrOnly || !payment?.id || payment.qr_image || !payment.qr_error || completedRef.current) return undefined;
    let active = true;
    let timer;
    let attempts = 0;
    setRetryingQr(true);
    const retry = async () => {
      if (!active || completedRef.current) return;
      attempts += 1;
      try {
        const { data } = await api.post(`${prefix}/uni5pay/qr/${encodeURIComponent(payment.id)}`);
        if (!data?.qr_image) throw new Error('Uni5Pay gaf geen geldige QR-code terug.');
        if (!active || !mountedRef.current || completedRef.current) return;
        setPayment((current) => ({ ...current, ...data, qr_error: null }));
        callbacks.current.onPaymentView?.({ kind: 'qr', method: `uni5pay_${method}`, qr_image: data.qr_image,
          ...(payment.payment_link ? { url: payment.payment_link } : {}),
          ...(data.deep_link ? { deep_link: data.deep_link } : {}),
          ...(payment.mode ? { mode: payment.mode } : {}) });
        setRetryingQr(false);
      } catch (err) {
        if (!active || !mountedRef.current || completedRef.current) return;
        setPayment((current) => ({ ...current, qr_error: formatError(err, 'De QR-code kon niet worden opgehaald.') }));
        if (attempts < 2) timer = setTimeout(retry, 3000);
        else setRetryingQr(false);
      }
    };
    timer = setTimeout(retry, 3000);
    return () => { active = false; clearTimeout(timer); };
  }, [method, payment?.id, payment?.qr_image, prefix, qrOnly]);

  const status = <>
    {error && <p role="alert" className={`mt-3 text-sm ${qrOnly ? 'text-white' : 'text-red-700'}`}>{error}</p>}
    {finished && <button type="button" disabled={checking} onClick={() => checkRef.current?.()}
      className={`mt-3 min-h-11 rounded-xl px-3 text-sm font-bold underline disabled:opacity-50 ${qrOnly ? 'text-white' : 'text-[#D94B00]'}`}>
      Opnieuw controleren
    </button>}
  </>;
  return (
    <Modal>
      <div data-testid="kiosk-uni5pay-overlay" className={`fixed inset-0 z-[9999] isolate flex items-center justify-center ${qrOnly ? 'md:p-6' : 'p-2 sm:p-6'}`}>
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 bg-slate-950/40 backdrop-blur-sm" />
        <section ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId} data-testid="kiosk-uni5pay-panel"
          className={`relative w-full overflow-y-auto overscroll-contain bg-white shadow-2xl ${qrOnly ? 'kiosk-uni5pay-qr flex h-full max-h-full flex-col md:h-auto md:max-h-[calc(100dvh-48px)] md:max-w-sm md:rounded-[2rem]' : 'max-h-[calc(100dvh-16px)] max-w-sm rounded-3xl p-6 pt-14'}`}>
          <button ref={closeRef} type="button" onClick={onClose} aria-label="Betaalvenster sluiten"
            className="absolute right-2 top-[max(0.5rem,env(safe-area-inset-top,0px))] z-10 flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-slate-200 bg-white text-slate-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#FF5C00] md:top-2">
            <X className="h-5 w-5" />
          </button>
          <h2 id={titleId} className={qrOnly ? 'sr-only' : 'text-xl font-black text-slate-900'}>
            {method === 'qr' ? 'Uni5Pay+ QR-code' : 'Uni5Pay+ betaallink'}
          </h2>
          {qrOnly ? (
            <Uni5PayQrCard qrImage={payment?.qr_image} mode={payment?.mode} compact fullscreenMobile loading={(!payment && !error) || retryingQr}>
              {payment ? <div className="shrink-0 px-3 pt-3 text-white">
                <p className="text-xl font-black">Betaal {fmtMoney(payload.amount, payload.currency || 'SRD')}</p>
                <p className="mt-1 text-sm">{payment.qr_image ? 'Scan met de Uni5Pay-app.' : retryingQr ? 'QR-code wordt automatisch opnieuw opgehaald.' : 'Open de betaalpagina om dezelfde betaling af te ronden.'}</p>
                {payment.qr_error && !retryingQr && <p role="alert" className="mt-2 text-sm">{payment.qr_error}</p>}
                <div className="mt-1 flex flex-wrap justify-center gap-x-3">
                  {payment.deep_link && <a href={payment.deep_link}
                    className="inline-flex min-h-11 items-center text-sm font-bold underline">Open in Uni5Pay+</a>}
                  {payment.payment_link && <a href={payment.payment_link} target="_blank" rel="noopener noreferrer"
                    className="inline-flex min-h-11 items-center text-sm font-bold underline">Betaalpagina openen</a>}
                </div>
                {status}
              </div> : error || finished ? status : null}
            </Uni5PayQrCard>
          ) : <>
            <p className="mt-2 text-xl font-black text-[#FF5C00]">{fmtMoney(payload.amount, payload.currency || 'SRD')}</p>
            {!payment && !error && <p className="flex items-center gap-2 py-6 text-sm text-slate-500">
              <Loader2 className="h-5 w-5 animate-spin" /> Uni5Pay+ betaalpagina openen...
            </p>}
            {launchError && <p role="alert" className="mt-3 text-sm text-red-700">{launchError}</p>}
            {payment?.payment_link && <a href={payment.payment_link} target="_blank" rel="noopener noreferrer"
              className="mt-5 flex min-h-12 items-center justify-center rounded-xl bg-[#FF5C00] px-3 font-bold text-white">
              Open Uni5Pay+ betaalpagina
            </a>}
            {payment?.mode === 'test' && <p className="mt-3 text-xs font-bold uppercase text-amber-700">Testmodus</p>}
            {payment && <p className="mt-3 text-sm text-slate-500">De betaalstatus wordt automatisch gecontroleerd.</p>}
            {status}
          </>}
        </section>
      </div>
    </Modal>
  );
}
