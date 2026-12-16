import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { AlertCircle, CheckCircle, Loader2 } from 'lucide-react';
import { api, formatError } from '../lib/api';
import { invoiceCheckoutApi } from '../lib/invoice-checkout';
import { downloadRegistrationCredentialsPdf, getPendingRegistrationInvoiceId } from '../lib/registrationCredentialsPdf';
import RegistrationShell, { EmbeddedRegistrationCheckout } from '../components/RegistrationShell';
import RegistrationPaymentLayout from '../components/RegistrationPaymentLayout';

export default function SaaSMopeCheckout({ invoiceId, onBack, onFailure, autoStart = false, registrationLinkLayout = false, registrationInvoice, guestToken }) {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const embeddedCheckout = useContext(EmbeddedRegistrationCheckout);
  const goDone = embeddedCheckout?.onDone || (() => navigate('/admin/mijn_abonnement'));
  const transactionId = params.get('provider') === 'mope' ? params.get('transaction_id') : null;
  const [status, setStatus] = useState('pending');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [pdfError, setPdfError] = useState('');
  const started = useRef(false);
  const styledCheckout = registrationLinkLayout && registrationInvoice && status !== 'paid';

  const checkStatus = useCallback(async () => {
    setBusy(true);
    try {
      const guest = guestToken && invoiceCheckoutApi(invoiceId, guestToken);
      const { data } = guest ? await api.get(guest.status('mope', transactionId), guest.options)
        : await api.get(`/saas-mope/payment-status/${encodeURIComponent(transactionId)}`);
      if (!(data.invoice_ids || []).includes(invoiceId)) {
        setError('Deze betaling hoort niet bij deze factuur. Neem contact op met support.');
        return 'error';
      }
      setError('');
      setStatus(data.status);
      if (data.status === 'expired') onFailure();
      return data.status;
    } catch (e) {
      setError(formatError(e, 'De Mopé-betaalstatus kon niet worden gecontroleerd.'));
      return 'error';
    } finally { setBusy(false); }
  }, [invoiceId, onFailure, transactionId, guestToken]);

  useEffect(() => {
    if (!transactionId) return undefined;
    let active = true;
    let timer;
    const poll = async () => {
      const result = await checkStatus();
      if (active && result === 'pending') timer = setTimeout(poll, 5000);
    };
    poll();
    return () => { active = false; clearTimeout(timer); };
  }, [checkStatus, transactionId]);

  useEffect(() => {
    if (status !== 'paid' || getPendingRegistrationInvoiceId() !== invoiceId) return undefined;
    let active = true;
    downloadRegistrationCredentialsPdf(invoiceId).then((downloaded) => {
      if (active && !downloaded) setPdfError('De PDF met je accountgegevens kon niet worden klaargezet.');
    }).catch(() => {
      if (active) setPdfError('De PDF kon niet automatisch worden gedownload.');
    });
    return () => { active = false; };
  }, [invoiceId, status]);

  const start = useCallback(async () => {
    setBusy(true); setError('');
    try {
      const guest = guestToken && invoiceCheckoutApi(invoiceId, guestToken).payment('mope', 'link');
      const { data } = guest ? await api.post(guest.url, guest.body, guest.options)
        : await api.post('/saas-mope/create-payment', { invoice_id: invoiceId });
      window.location.assign(data.payment_url);
    } catch (e) {
      setError(formatError(e, 'De Mopé-betaling kon niet worden gestart.'));
      setBusy(false);
    }
  }, [invoiceId, guestToken]);

  useEffect(() => {
    if (!autoStart || transactionId || started.current) return;
    started.current = true;
    start();
  }, [autoStart, start, transactionId]);

  const checkoutContent = (
    <>
        {status === 'paid' ? <>
          <CheckCircle className="mx-auto mb-4 h-16 w-16 text-emerald-500" />
          <h1 className="mb-2 text-2xl font-black text-slate-900">Betaling gelukt!</h1>
          <p className="mb-5 text-slate-600">Mopé heeft je betaling bevestigd.</p>
          {pdfError && <p role="alert" className="mb-4 text-sm text-red-700">{pdfError}</p>}
          <button type="button" onClick={goDone} className="h-12 w-full rounded-xl bg-slate-900 font-bold text-white">{embeddedCheckout?.doneLabel || 'Terug naar abonnement'}</button>
        </> : <>
          {!styledCheckout && <h1 className="mb-2 text-2xl font-black text-slate-900">Betalen met Mopé</h1>}
          {(transactionId || !styledCheckout) && <p className="mb-5 text-sm text-slate-600">{transactionId
            ? 'De betaling wordt veilig bij Mopé gecontroleerd.'
            : 'Je gaat naar de beveiligde betaalpagina van Mopé.'}</p>}
          {error && <p role="alert" className="mb-4 flex items-center justify-center gap-2 text-sm text-red-700"><AlertCircle className="h-4 w-4 shrink-0" />{error}</p>}
          {transactionId ? (
            <button type="button" onClick={checkStatus} disabled={busy} aria-busy={busy}
              className={`${styledCheckout ? 'registration-card-submit ' : ''}h-12 w-full rounded-xl bg-[#FF5C00] font-bold text-white disabled:opacity-50`}>
              {busy ? 'Controleren…' : 'Status opnieuw controleren'}
            </button>
          ) : (
            <button type="button" onClick={start} disabled={busy} aria-busy={busy}
              className={styledCheckout
                ? 'registration-card-submit inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-2xl px-4 py-3 font-black text-white disabled:opacity-50'
                : 'inline-flex min-h-12 items-center justify-center disabled:opacity-50'}>
              {busy ? <><Loader2 className={`h-7 w-7 shrink-0 animate-spin ${styledCheckout ? 'text-white' : 'text-[#FF5C00]'}`} />{styledCheckout && <span>Mopé-betaling voorbereiden…</span>}</>
                : styledCheckout ? 'Betalen met Mopé' : <img src="/payment-logos/mope-orange.png" alt="Betaal met Mopé" className="h-12 w-auto" />}
            </button>
          )}
        </>}
    </>
  );
  return (
    <RegistrationShell phase="payment" step={status === 'paid' ? 6 : 5} onBack={status === 'paid' ? goDone : onBack}>
      {styledCheckout ? <RegistrationPaymentLayout provider="mope" payment={{
        invoices: [registrationInvoice], currency: registrationInvoice.currency, total_amount: registrationInvoice.amount,
      }}>{checkoutContent}</RegistrationPaymentLayout>
        : <div className="mx-auto max-w-xl rounded-2xl bg-white p-5 text-center sm:border sm:border-slate-100 sm:p-6">{checkoutContent}</div>}
    </RegistrationShell>
  );
}
