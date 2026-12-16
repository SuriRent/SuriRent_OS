import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { AlertCircle, CheckCircle, Clock3, ExternalLink, Loader2, QrCode, RefreshCw, Wallet } from 'lucide-react';
import { api, fmtMoney } from '../lib/api';
import { invoiceCheckoutApi } from '../lib/invoice-checkout';
import { useAuth } from '../lib/auth';
import Uni5PayQrCard from '../components/Uni5PayQrCard';
import RegistrationShell, { EmbeddedRegistrationCheckout } from '../components/RegistrationShell';
import RegistrationPaymentLayout from '../components/RegistrationPaymentLayout';
import { downloadRegistrationCredentialsPdf, getPendingRegistrationInvoiceId } from '../lib/registrationCredentialsPdf';

function Shell({ children, onBack, step, wide = false, linkPayment }) {
  return (
    <RegistrationShell phase="payment" step={step} onBack={onBack}>
      {linkPayment ? <RegistrationPaymentLayout provider="uni5pay" payment={linkPayment}>{children}</RegistrationPaymentLayout>
        : wide ? children : <div className="mx-auto max-w-xl rounded-2xl border border-slate-100 bg-white p-5 text-center sm:p-6">{children}</div>}
    </RegistrationShell>
  );
}

export default function SaaSUni5PayCheckout({ invoiceId: suppliedInvoiceId, method: suppliedMethod, onBack, onFailure, registration = false, showHostedQr = false, registrationLinkLayout = false, registrationInvoice, guestToken } = {}) {
  const { invoiceId: routeInvoiceId } = useParams();
  const invoiceId = suppliedInvoiceId || routeInvoiceId;
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const embeddedCheckout = useContext(EmbeddedRegistrationCheckout);
  const { user } = useAuth();
  const [payment, setPayment] = useState(null);
  const [status, setStatus] = useState('');
  const [err, setErr] = useState('');
  const [checking, setChecking] = useState(false);
  const [retryingQr, setRetryingQr] = useState(false);
  const qrRetryCount = useRef(0);
  const [finished, setFinished] = useState(false);
  const [pdfError, setPdfError] = useState('');
  const [localTransactionId, setLocalTransactionId] = useState('');
  const transactionId = localTransactionId || params.get('transaction_id');
  const back = registration ? `/saas/registration-payment/${encodeURIComponent(invoiceId)}`
    : params.get('back') || (user?.role === 'superadmin' ? '/admin/saas_invoices' : '/admin/mijn_abonnement');
  const goBack = onBack || (() => navigate(back));
  const goDone = embeddedCheckout?.onDone || (() => navigate(registration ? '/admin/mijn_abonnement' : back));
  const linkPayment = registration && registrationLinkLayout && !showHostedQr && registrationInvoice ? {
    ...payment,
    invoices: payment?.invoices?.length ? payment.invoices : (payment?.invoice ? [payment.invoice] : [registrationInvoice]),
    currency: payment?.currency || registrationInvoice.currency,
    total_amount: payment?.total_amount ?? payment?.amount ?? registrationInvoice.amount,
  } : null;

  useEffect(() => {
    if (status !== 'paid') return undefined;
    let active = true;
    const paidInvoiceId = payment?.invoice_ids?.[0] || invoiceId;
    if (getPendingRegistrationInvoiceId() !== paidInvoiceId) return undefined;
    downloadRegistrationCredentialsPdf(paidInvoiceId)
      .then((downloaded) => {
        if (active && !downloaded) setPdfError('De PDF met je accountgegevens kon niet worden klaargezet.');
      })
      .catch(() => {
        if (active) setPdfError('De PDF kon niet automatisch worden gedownload.');
      });
    return () => { active = false; };
  }, [invoiceId, payment?.invoice_ids, status]);

  const checkStatus = useCallback(async () => {
    if (!transactionId) return null;
    setChecking(true);
    try {
      const guest = guestToken && invoiceCheckoutApi(invoiceId, guestToken);
      const { data } = guest ? await api.get(guest.status('uni5pay', transactionId), guest.options)
        : await api.get(`/saas-uni5pay/payment-status/${transactionId}`);
      if (registration && !(data.invoice_ids || []).includes(invoiceId)) {
        setErr('Deze betaling hoort niet bij deze factuur. Neem contact op met support.');
        return 'error';
      }
      setStatus(data.status);
      setPayment((current) => ({
        ...current, ...data,
        qr_image: data.qr_image || current?.qr_image,
        deep_link: data.deep_link || current?.deep_link,
        qr_error: (data.qr_image || current?.qr_image) ? null : current?.qr_error,
      }));
      if (data.status === 'paid' || data.status === 'failed' || data.status === 'cancelled') {
        setFinished(true);
      }
      if ((data.status === 'failed' || data.status === 'cancelled') && onFailure) {
        onFailure('De betaling is niet gelukt. Kies een betaalmethode om het opnieuw te proberen.');
      }
      return data.status;
    } catch (e) {
      setErr(e?.response?.data?.detail || 'De betaalstatus kon niet worden gecontroleerd.');
      return 'error';
    } finally { setChecking(false); }
  }, [transactionId, onFailure, registration, invoiceId, guestToken]);

  useEffect(() => { qrRetryCount.current = 0; }, [transactionId]);

  useEffect(() => {
    if (!registration || !showHostedQr || !transactionId || !payment || payment.qr_image || status !== 'pending') return undefined;
    let active = true;
    let timer;
    setRetryingQr(true);
    const retry = async () => {
      if (!active) return;
      qrRetryCount.current += 1;
      try {
        const guest = guestToken && invoiceCheckoutApi(invoiceId, guestToken);
        const { data } = guest ? await api.post(guest.qr(transactionId), undefined, guest.options)
          : await api.post(`/saas-uni5pay/payment-qr/${encodeURIComponent(transactionId)}`);
        if (!data?.qr_image) throw new Error('Uni5Pay gaf geen geldige QR-code terug.');
        if (!active) return;
        setPayment((current) => ({ ...current, ...data, qr_error: null }));
        setRetryingQr(false);
      } catch (e) {
        if (!active) return;
        setPayment((current) => ({ ...current, qr_error: e?.response?.data?.detail || e?.message || 'De QR-code kon niet worden opgehaald.' }));
        if (qrRetryCount.current < 2) timer = setTimeout(retry, 3000);
        else setRetryingQr(false);
      }
    };
    if (qrRetryCount.current < 2) timer = setTimeout(retry, 3000);
    else setRetryingQr(false);
    return () => { active = false; clearTimeout(timer); };
  }, [registration, showHostedQr, transactionId, payment?.qr_image, status, invoiceId, guestToken]);

  useEffect(() => {
    if (transactionId) {
      let active = true;
      (async () => {
        for (let attempt = 0; attempt < 60 && active; attempt += 1) {
          const result = await checkStatus();
          if (!active || ['paid', 'failed', 'cancelled', 'error'].includes(result)) break;
          await new Promise((resolve) => setTimeout(resolve, 3000));
        }
        if (active) setFinished(true);
      })();
      return () => { active = false; };
    }

    if ((suppliedMethod || params.get('method')) === 'qr') {
      setErr('Uni5Pay QR is uitgeschakeld. Kies de Uni5Pay-betaallink.');
      return undefined;
    }

    let active = true;
    (async () => {
      try {
        const ids = (params.get('ids') || '').split(',').filter(Boolean);
        const body = {
          method: (suppliedMethod || params.get('method')) === 'qr' ? 'qr' : 'link',
          return_to: registration && embeddedCheckout?.returnPath ? embeddedCheckout.returnPath : back,
        };
        if (registration && showHostedQr && body.method === 'link') body.display_qr = true;
        if (invoiceId === 'alle') body.all_open = true;
        else if (invoiceId === 'selectie' && ids.length) body.invoice_ids = ids;
        else if (invoiceId && invoiceId !== 'open') body.invoice_id = invoiceId;
        const guest = guestToken && invoiceCheckoutApi(invoiceId, guestToken).payment('uni5pay', 'link', Boolean(body.display_qr));
        const { data } = guest ? await api.post(guest.url, guest.body, guest.options)
          : await api.post('/saas-uni5pay/create-payment', body);
        if (!active) return;
        setPayment(data);
        if (body.method === 'link') {
          if (body.display_qr) {
            if (!data.transaction_id) {
              setErr('Uni5Pay gaf geen geldige betaalreferentie terug.');
              return;
            }
            setStatus('pending');
            setLocalTransactionId(data.transaction_id);
            return;
          }
          window.location.assign(data.payment_link);
          return;
        }
        setStatus('pending');
        if (registration) setLocalTransactionId(data.transaction_id);
        else navigate(`/saas/uni5pay/${data.transaction_id}?transaction_id=${data.transaction_id}&back=${encodeURIComponent(back)}`,
          { replace: true });
      } catch (e) {
        if (active) setErr(e?.response?.data?.detail || 'Kon Uni5Pay-betaling niet starten.');
      }
    })();
    return () => { active = false; };
  }, [checkStatus, invoiceId, params, transactionId, suppliedMethod, registration, showHostedQr, back, navigate, embeddedCheckout?.returnPath, guestToken]);

  if (err) {
    return (
      <Shell step={registration ? 5 : undefined} onBack={goBack} linkPayment={linkPayment}>
        <AlertCircle className="w-14 h-14 text-red-500 mx-auto mb-3" />
        <h1 className="text-xl font-black text-slate-900 mb-2">
          {transactionId ? 'Betaling controleren' : 'Betaling starten mislukt'}
        </h1>
        <p className="text-slate-600 mb-5" role="alert">{err}</p>
        {transactionId && (
          <button type="button" onClick={() => { setErr(''); checkStatus(); }}
            className="w-full h-12 rounded-xl bg-[#FF5C00] text-white font-bold mb-2">
            Opnieuw controleren
          </button>
        )}
        <button type="button" onClick={goBack}
          className="w-full h-12 rounded-xl bg-slate-900 text-white font-bold">Terug</button>
      </Shell>
    );
  }

  if (status === 'paid') {
    return (
      <Shell step={registration ? 6 : undefined} onBack={goDone}>
        <div data-testid="uni5pay-success">
          <CheckCircle className="w-16 h-16 text-emerald-500 mx-auto mb-4" />
          <h1 className="text-2xl font-black text-slate-900 mb-2">Betaling gelukt!</h1>
          <p className="text-slate-600 mb-6">Uni5Pay heeft de betaling bevestigd. Uw factuur wordt bijgewerkt.</p>
          {pdfError && <p className="mb-4 text-sm font-semibold text-red-600" role="alert">{pdfError}</p>}
          <button onClick={goDone} className="w-full h-12 rounded-xl bg-slate-900 text-white font-bold">
            {embeddedCheckout?.doneLabel || 'Terug naar abonnement'}
          </button>
        </div>
      </Shell>
    );
  }

  if (status === 'failed' || status === 'cancelled') {
    return (
      <Shell step={registration ? 5 : undefined} onBack={goBack}>
        <AlertCircle className="w-14 h-14 text-red-500 mx-auto mb-3" />
        <h1 className="text-xl font-black text-slate-900 mb-2">Betaling niet gelukt</h1>
        <p className="text-slate-600 mb-5">De betaling is niet als betaald bevestigd. U kunt het opnieuw proberen.</p>
        <button onClick={goBack} className="w-full h-12 rounded-xl bg-slate-900 text-white font-bold">Terug</button>
      </Shell>
    );
  }

  if (!payment) {
    return (
      <Shell step={registration ? 5 : undefined} onBack={goBack} linkPayment={linkPayment}>
        <Loader2 className="w-10 h-10 text-[#FF5C00] animate-spin mx-auto mb-3" />
        <p className="text-sm font-bold text-slate-700">{transactionId ? 'Betaalstatus controleren…' : 'Uni5Pay-betaling voorbereiden…'}</p>
      </Shell>
    );
  }

  const invoices = payment?.invoices || (payment?.invoice ? [payment.invoice] : []);
  const hostedQr = registration && showHostedQr && payment.method === 'link';
  const isQr = payment.method === 'qr' || hostedQr;
  const qrOnly = isQr && registration;
  const qrCard = isQr ? (
    <Uni5PayQrCard qrImage={payment.qr_image} mode={payment.mode} compact={qrOnly}>
      {hostedQr && <p className="mt-3 text-xl font-black text-white">Betaal {fmtMoney(payment.total_amount ?? payment.amount, payment.currency || 'SRD')}</p>}
      {qrOnly && finished ? (
        <button type="button" onClick={checkStatus} disabled={checking} aria-busy={checking}
          className="mt-3 min-h-11 w-full rounded-xl px-2 text-lg font-black text-white underline underline-offset-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:cursor-wait">
          Opnieuw controleren
        </button>
      ) : <p className="mt-4 text-xl font-black tracking-tight text-white sm:text-2xl">Scan om te betalen</p>}
      {hostedQr && payment.deep_link && <a href={payment.deep_link}
        className="mt-3 inline-flex min-h-11 items-center justify-center rounded-xl border border-white/60 px-3 text-sm font-bold text-white">
        Open in Uni5Pay+
      </a>}
    </Uni5PayQrCard>
  ) : null;
  if (qrOnly) {
    return (
      <Shell step={5} onBack={goBack} wide>
        {hostedQr && !payment.qr_image && retryingQr ? <p className="p-5 text-sm text-slate-600" role="status">
          QR-code wordt automatisch opnieuw opgehaald…
        </p> : hostedQr && !payment.qr_image ? <p className="p-5 text-sm text-red-700" role="alert">
          {payment.qr_error || 'De betaalserver leverde geen QR-code voor deze betaallink.'} Open de betaalpagina om dezelfde betaling af te ronden.
        </p> : qrCard}
        {hostedQr && payment.payment_link && <a href={payment.payment_link} target="_blank" rel="noopener noreferrer"
          data-testid="uni5pay-hosted-fallback"
          className="flex min-h-11 items-center justify-center gap-2 bg-white px-3 py-2 text-sm font-bold text-[#D94B00] underline">
          Betaalpagina openen <ExternalLink className="h-4 w-4" aria-hidden="true" />
        </a>}
        {hostedQr && !payment.qr_image && <button type="button" onClick={checkStatus} disabled={checking}
          className="min-h-11 w-full px-3 text-sm font-bold text-slate-700 underline disabled:opacity-50">
          Status controleren
        </button>}
        <p className="sr-only" role="status" aria-live="polite">
          {finished ? 'Nog geen bevestiging. Controleer de betaalstatus opnieuw.' : 'Wachten op betaling. Je betaalstatus wordt automatisch gecontroleerd.'}
        </p>
      </Shell>
    );
  }

  const invoiceSummary = (
    <aside className="min-w-0 rounded-2xl bg-[#FFF9F5] p-4">
      <h2 className="mb-3 text-lg font-black text-slate-900">Jouw factuur</h2>
      <div className="rounded-2xl border border-orange-100 bg-orange-50 p-4" data-testid="uni5pay-summary">
        {invoices.length > 0 && <p className="mb-2 text-xs font-bold uppercase tracking-widest text-slate-400">
          {invoices.length > 1 ? 'Facturen' : 'Factuur'}
        </p>}
        {invoices.map((invoice) => <div key={invoice.id} className="row-label-value py-1">
          <span className="font-bold text-slate-700">#{invoice.invoice_number || invoice.id.slice(0, 8).toUpperCase()}{invoice.plan ? ` · ${invoice.plan}` : ''}</span>
          <span className="font-bold text-slate-900">{fmtMoney(invoice.amount, 'SRD')}</span>
        </div>)}
        <div className={`row-label-value ${invoices.length ? 'mt-2 border-t border-slate-200 pt-2' : ''}`}>
          <span className="text-sm text-slate-500">Totaal te betalen</span>
          <span className="text-xl font-black text-[#FF5C00]">{fmtMoney(payment.total_amount || payment.amount, 'SRD')}</span>
        </div>
      </div>
    </aside>
  );
  const paymentStatus = (
    <>
      <p className={`text-sm leading-relaxed text-slate-500 ${isQr ? 'mt-4' : ''}`}>
        {payment.method === 'qr'
          ? 'Scan de QR-code met de Uni5Pay+ app. Je betaalstatus wordt automatisch bijgewerkt.'
          : 'Heb je betaald via Uni5Pay+? Je betaalstatus wordt hier automatisch bijgewerkt.'}
      </p>
      {isQr && payment.deep_link && (
        <a href={payment.deep_link} className="mt-4 inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl border border-red-100 bg-red-50 px-3 py-2 text-sm font-bold text-red-700 transition-colors hover:bg-red-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600">
          Open in Uni5Pay+ <ExternalLink className="h-4 w-4" aria-hidden="true" />
        </a>
      )}
      <div className="mt-5 flex items-start gap-3 rounded-2xl border border-orange-100 bg-orange-50/70 p-4" role="status" aria-live="polite" aria-atomic="true">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white text-[#D94B00]">
          <Clock3 className="h-4 w-4" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <p className="text-sm font-bold text-slate-900">{finished ? 'Nog geen bevestiging' : 'Wachten op betaling'}</p>
          <p className="mt-1 text-xs leading-relaxed text-slate-600">
            {finished ? 'Controleer de status opnieuw als je de betaling hebt afgerond.' : 'Je kunt dit venster open laten. We controleren de betaling veilig bij Uni5Pay+.'}
          </p>
        </div>
      </div>
      <button type="button" onClick={checkStatus} disabled={!transactionId || checking}
        aria-busy={checking}
        className={`${linkPayment ? 'registration-card-submit ' : ''}mt-5 inline-flex h-14 w-full items-center justify-center gap-2 rounded-2xl bg-[#FF5C00] px-4 text-base font-black text-white shadow-[0_10px_25px_-5px_rgba(255,92,0,0.5)] transition-colors hover:bg-[#E05200] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#FF5C00] disabled:cursor-not-allowed disabled:bg-[#FF5C00]`}>
        <RefreshCw className="h-5 w-5 shrink-0" aria-hidden="true" />
        Status controleren
      </button>
      <p className="mt-4 text-center text-xs text-slate-400">Veilige betaling · Je betaalstatus wordt rechtstreeks bij Uni5Pay+ gecontroleerd.</p>
    </>
  );
  if (linkPayment) {
    return <Shell step={5} onBack={goBack} linkPayment={linkPayment}>{paymentStatus}</Shell>;
  }
  return (
    <Shell step={registration ? 5 : undefined} onBack={goBack} wide>
      <div className={`grid items-start gap-5 lg:gap-4 ${isQr ? 'md:grid-cols-2' : 'lg:grid-cols-[minmax(300px,0.82fr),minmax(0,1.4fr)]'}`}>
        {isQr ? qrCard : invoiceSummary}
        <section className="min-w-0 rounded-2xl border border-slate-100 bg-white p-4 sm:p-5">
          <div className="mb-5 flex items-start justify-between gap-3">
            <div>
              <h1 className="mb-1 text-2xl font-black tracking-tight text-slate-900">Afrekenen</h1>
              <p className="inline-flex items-center gap-1.5 text-sm text-slate-500">
                {payment.method === 'qr'
                  ? <QrCode className="h-4 w-4 text-[#FF5C00]" aria-hidden="true" />
                  : <Wallet className="h-4 w-4 text-[#FF5C00]" aria-hidden="true" />}
                {payment.method === 'qr' ? 'Uni5Pay+ QR-code' : 'Uni5Pay+'}
              </p>
            </div>
            {payment.mode === 'test' && !isQr && <span className="rounded-lg bg-amber-100 px-2 py-1 text-[10px] font-black uppercase tracking-widest text-amber-800">Testmodus</span>}
          </div>
          {isQr && invoiceSummary}
          {paymentStatus}
        </section>
      </div>
    </Shell>
  );
}
