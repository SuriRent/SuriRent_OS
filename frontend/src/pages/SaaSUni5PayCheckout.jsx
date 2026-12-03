import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { AlertCircle, CheckCircle, Clock3, ExternalLink, Loader2, ReceiptText, RefreshCw, ShieldCheck } from 'lucide-react';
import { api, fmtMoney } from '../lib/api';
import { useAuth } from '../lib/auth';
import RegistrationShell from '../components/RegistrationShell';
import { downloadRegistrationCredentialsPdf, getPendingRegistrationInvoiceId } from '../lib/registrationCredentialsPdf';

function Shell({ children, onBack, step, centered = true }) {
  return (
    <RegistrationShell phase="payment" step={step} onBack={onBack}>
      <div className={centered
        ? 'mx-auto max-w-xl rounded-2xl border border-slate-100 bg-white p-5 text-center sm:p-6'
        : 'mx-auto w-full max-w-3xl overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-sm'}>{children}</div>
    </RegistrationShell>
  );
}

export default function SaaSUni5PayCheckout({ invoiceId: suppliedInvoiceId, method: suppliedMethod, onBack, onFailure, registration = false } = {}) {
  const { invoiceId: routeInvoiceId } = useParams();
  const invoiceId = suppliedInvoiceId || routeInvoiceId;
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const [payment, setPayment] = useState(null);
  const [status, setStatus] = useState('');
  const [err, setErr] = useState('');
  const [checking, setChecking] = useState(false);
  const [finished, setFinished] = useState(false);
  const [pdfError, setPdfError] = useState('');
  const [localTransactionId, setLocalTransactionId] = useState('');
  const transactionId = localTransactionId || params.get('transaction_id');
  const back = registration ? `/saas/registration-payment/${encodeURIComponent(invoiceId)}`
    : params.get('back') || (user?.role === 'superadmin' ? '/admin/saas_invoices' : '/admin/mijn_abonnement');
  const goBack = onBack || (() => navigate(back));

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
      const { data } = await api.get(`/saas-uni5pay/payment-status/${transactionId}`);
      if (registration && !(data.invoice_ids || []).includes(invoiceId)) {
        setErr('Deze betaling hoort niet bij deze factuur. Neem contact op met support.');
        return 'error';
      }
      setStatus(data.status);
      setPayment((current) => ({ ...current, ...data }));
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
  }, [transactionId, onFailure, registration, invoiceId]);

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

    let active = true;
    (async () => {
      try {
        const ids = (params.get('ids') || '').split(',').filter(Boolean);
        const body = { method: (suppliedMethod || params.get('method')) === 'qr' ? 'qr' : 'link', return_to: back };
        if (invoiceId === 'alle') body.all_open = true;
        else if (invoiceId === 'selectie' && ids.length) body.invoice_ids = ids;
        else if (invoiceId && invoiceId !== 'open') body.invoice_id = invoiceId;
        const { data } = await api.post('/saas-uni5pay/create-payment', body);
        if (!active) return;
        setPayment(data);
        if (body.method === 'link') {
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
  }, [checkStatus, invoiceId, params, transactionId, suppliedMethod, registration, back, navigate]);

  if (err) {
    return (
      <Shell step={registration ? 5 : undefined} onBack={goBack}>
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
      <Shell step={registration ? 6 : undefined} onBack={() => navigate(registration ? '/admin/mijn_abonnement' : back)}>
        <div data-testid="uni5pay-success">
          <CheckCircle className="w-16 h-16 text-emerald-500 mx-auto mb-4" />
          <h1 className="text-2xl font-black text-slate-900 mb-2">Betaling gelukt!</h1>
          <p className="text-slate-600 mb-6">Uni5Pay heeft de betaling bevestigd. Uw factuur wordt bijgewerkt.</p>
          {pdfError && <p className="mb-4 text-sm font-semibold text-red-600" role="alert">{pdfError}</p>}
          <button onClick={() => navigate(registration ? '/admin/mijn_abonnement' : back)} className="w-full h-12 rounded-xl bg-slate-900 text-white font-bold">
            Terug naar abonnement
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
      <Shell step={registration ? 5 : undefined} onBack={goBack}>
        <Loader2 className="w-10 h-10 text-[#FF5C00] animate-spin mx-auto mb-3" />
        <p className="text-sm font-bold text-slate-700">{transactionId ? 'Betaalstatus controleren…' : 'Uni5Pay-betaling voorbereiden…'}</p>
      </Shell>
    );
  }

  const invoices = payment?.invoices || (payment?.invoice ? [payment.invoice] : []);
  return (
    <Shell step={registration ? 5 : undefined} onBack={goBack} centered={false}>
      <div className="grid sm:grid-cols-[minmax(0,0.85fr),minmax(0,1.15fr)]">
        <aside className="min-w-0 bg-slate-900 p-5 text-white sm:p-6" data-testid="uni5pay-summary">
          <div className="mb-6 flex items-center gap-2 text-xs font-bold uppercase tracking-widest text-orange-300">
            <ReceiptText className="h-4 w-4 shrink-0" aria-hidden="true" /> Betaaloverzicht
          </div>
          <p className="text-xs font-medium text-slate-400">Totaal te betalen</p>
          <p className="mt-1 break-words text-2xl font-black tracking-tight sm:text-3xl">
            {fmtMoney(payment?.total_amount || payment?.amount, 'SRD')}
          </p>
          {invoices.length > 0 && <div className="mt-6 border-t border-white/10 pt-4">
            <p className="mb-2 text-[10px] font-bold uppercase tracking-widest text-slate-400">
              {invoices.length > 1 ? 'Facturen' : 'Factuur'}
            </p>
            <div className="space-y-2">
              {invoices.map((invoice) => <div key={invoice.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs">
                <span className="min-w-0 break-all font-semibold text-slate-200">#{invoice.invoice_number || invoice.id.slice(0, 8).toUpperCase()}</span>
                <span className="shrink-0 text-slate-400">{fmtMoney(invoice.amount, 'SRD')}</span>
              </div>)}
            </div>
          </div>}
          <div className="mt-6 flex items-center gap-2 text-xs text-slate-400">
            <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden="true" /> Veilig via Uni5Pay+
          </div>
        </aside>
        <div className="min-w-0 p-5 sm:p-6">
          <h1 className="text-xl font-black tracking-tight text-slate-900">Voltooi je betaling</h1>
          <p className="mt-2 text-sm leading-relaxed text-slate-500">
            {payment?.method === 'qr'
              ? 'Scan de QR-code met de Uni5Pay+ app. Je betaalstatus wordt automatisch bijgewerkt.'
              : 'Heb je betaald via Uni5Pay+? Je betaalstatus wordt hier automatisch bijgewerkt.'}
          </p>
          {payment?.qr_image && <div className="mt-5 text-center">
            <div className="mx-auto w-fit max-w-full rounded-2xl border border-slate-200 bg-white p-3">
              <img src={payment.qr_image} alt="Uni5Pay QR-code" className="aspect-square w-48 max-w-full object-contain" data-testid="uni5pay-qr" />
            </div>
            {payment.deep_link && <a href={payment.deep_link} className="mt-3 inline-flex items-center gap-2 text-sm font-bold text-[#D94B00] hover:underline">
              Open in Uni5Pay+ <ExternalLink className="h-4 w-4" aria-hidden="true" />
            </a>}
          </div>}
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
            className="mt-5 flex min-h-12 w-full items-center justify-center gap-2 rounded-2xl bg-slate-900 px-4 py-3 text-sm font-bold text-white transition-colors hover:bg-slate-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#FF5C00] disabled:cursor-not-allowed disabled:bg-slate-900">
            <RefreshCw className="h-4 w-4 shrink-0" aria-hidden="true" />
            Status controleren
          </button>
        </div>
      </div>
    </Shell>
  );
}
