import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { AlertCircle, ArrowLeft, CheckCircle, ExternalLink, Loader2, QrCode } from 'lucide-react';
import { api, fmtMoney } from '../lib/api';
import { useAuth } from '../lib/auth';
import { CheckoutBrandHeader } from '../components/CheckoutBrandHeader';
import { downloadRegistrationCredentialsPdf, getPendingRegistrationInvoiceId } from '../lib/registrationCredentialsPdf';

function Shell({ children }) {
  return (
    <div className="min-h-screen bg-[#FF5C00] flex items-center justify-center p-4">
      <div className="max-w-md w-full">
        <CheckoutBrandHeader />
        <div className="bg-white rounded-3xl p-6 sm:p-8 text-center shadow-2xl">{children}</div>
      </div>
    </div>
  );
}

export default function SaaSUni5PayCheckout() {
  const { invoiceId } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const [payment, setPayment] = useState(null);
  const [status, setStatus] = useState('');
  const [err, setErr] = useState('');
  const [checking, setChecking] = useState(false);
  const [finished, setFinished] = useState(false);
  const [pdfError, setPdfError] = useState('');
  const transactionId = params.get('transaction_id');
  const back = params.get('back') || (user?.role === 'superadmin' ? '/admin/saas_invoices' : '/admin/mijn_abonnement');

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
      setStatus(data.status);
      setPayment((current) => ({ ...current, ...data }));
      if (data.status === 'paid' || data.status === 'failed' || data.status === 'cancelled') {
        setFinished(true);
      }
      return data.status;
    } catch (e) {
      setErr(e?.response?.data?.detail || 'De betaalstatus kon niet worden gecontroleerd.');
      return 'error';
    } finally { setChecking(false); }
  }, [transactionId]);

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
        const body = { method: params.get('method') === 'qr' ? 'qr' : 'link', return_to: back };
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
        navigate(`/saas/uni5pay/${data.transaction_id}?transaction_id=${data.transaction_id}&back=${encodeURIComponent(back)}`,
          { replace: true });
      } catch (e) {
        if (active) setErr(e?.response?.data?.detail || 'Kon Uni5Pay-betaling niet starten.');
      }
    })();
    return () => { active = false; };
  }, [checkStatus, invoiceId, params, transactionId]);

  if (err) {
    return (
      <Shell>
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
        <button type="button" onClick={() => navigate(back)}
          className="w-full h-12 rounded-xl bg-slate-900 text-white font-bold">Terug</button>
      </Shell>
    );
  }

  if (status === 'paid') {
    return (
      <Shell>
        <div data-testid="uni5pay-success">
          <CheckCircle className="w-16 h-16 text-emerald-500 mx-auto mb-4" />
          <h1 className="text-2xl font-black text-slate-900 mb-2">Betaling gelukt!</h1>
          <p className="text-slate-600 mb-6">Uni5Pay heeft de betaling bevestigd. Uw factuur wordt bijgewerkt.</p>
          {pdfError && <p className="mb-4 text-sm font-semibold text-red-600" role="alert">{pdfError}</p>}
          <button onClick={() => navigate(back)} className="w-full h-12 rounded-xl bg-slate-900 text-white font-bold">
            Terug naar abonnement
          </button>
        </div>
      </Shell>
    );
  }

  if (status === 'failed' || status === 'cancelled') {
    return (
      <Shell>
        <AlertCircle className="w-14 h-14 text-red-500 mx-auto mb-3" />
        <h1 className="text-xl font-black text-slate-900 mb-2">Betaling niet gelukt</h1>
        <p className="text-slate-600 mb-5">De betaling is niet als betaald bevestigd. U kunt het opnieuw proberen.</p>
        <button onClick={() => navigate(back)} className="w-full h-12 rounded-xl bg-slate-900 text-white font-bold">Terug</button>
      </Shell>
    );
  }

  if (!payment && !transactionId) {
    return (
      <Shell>
        <Loader2 className="w-10 h-10 text-[#FF5C00] animate-spin mx-auto mb-3" />
        <p className="text-sm font-bold text-slate-700">Uni5Pay-betaling voorbereiden…</p>
      </Shell>
    );
  }

  const invoices = payment?.invoices || (payment?.invoice ? [payment.invoice] : []);
  return (
    <div className="min-h-screen bg-[#FF5C00] p-4 sm:p-6" style={{ paddingTop: 'max(env(safe-area-inset-top), 16px)' }}>
      <div className="max-w-xl mx-auto">
        <div className="flex items-start justify-between gap-3">
          <CheckoutBrandHeader />
          <button onClick={() => navigate(back)}
            className="inline-flex items-center gap-2 text-white font-bold bg-white/15 rounded-xl px-4 py-2 shrink-0">
            <ArrowLeft className="w-4 h-4" /> Terug
          </button>
        </div>
        <div className="bg-white rounded-3xl p-6 sm:p-8 shadow-2xl">
          <h1 className="text-2xl font-black text-slate-900 mb-1">Betalen met Uni5Pay+</h1>
          <p className="text-sm text-slate-500 mb-6">
            {payment?.method === 'qr' ? 'Scan de QR-code met de Uni5Pay+ app.' : 'U wordt doorgestuurd naar de beveiligde betaalpagina.'}
          </p>
          {invoices.length > 0 && (
            <div className="bg-slate-50 rounded-2xl p-4 mb-5 text-left" data-testid="uni5pay-summary">
              <p className="text-xs font-bold uppercase tracking-widest text-slate-400 mb-2">
                {invoices.length > 1 ? 'Facturen' : 'Factuur'}
              </p>
              {invoices.map((invoice) => (
                <div key={invoice.id} className="flex items-center justify-between gap-3 py-1 text-sm">
                  <span className="font-bold text-slate-700">#{invoice.invoice_number || invoice.id.slice(0, 8).toUpperCase()}</span>
                  <span className="font-bold text-slate-900">{fmtMoney(invoice.amount, 'SRD')}</span>
                </div>
              ))}
              <div className="flex justify-between border-t border-slate-200 mt-2 pt-2 font-black">
                <span>Totaal</span><span>{fmtMoney(payment.total_amount || payment.amount, 'SRD')}</span>
              </div>
            </div>
          )}
          {payment?.qr_image && (
            <div className="mb-5">
              <img src={payment.qr_image} alt="Uni5Pay QR-code" className="w-64 h-64 mx-auto" data-testid="uni5pay-qr" />
              {payment.deep_link && (
                <a href={payment.deep_link} className="inline-flex items-center gap-2 text-sm text-[#FF5C00] font-bold mt-2">
                  Open in Uni5Pay+ <ExternalLink className="w-4 h-4" />
                </a>
              )}
            </div>
          )}
          <div className="rounded-xl bg-amber-50 border border-amber-200 p-3 text-sm text-amber-900 mb-5">
            {checking || !finished
              ? 'Wachten op betaling. De status wordt veilig bij Uni5Pay gecontroleerd.'
              : 'De betaling is nog niet bevestigd. Controleer de status opnieuw.'}
          </div>
          <button type="button" onClick={checkStatus} disabled={!transactionId || checking}
            className="w-full h-12 rounded-xl bg-[#FF5C00] text-white font-bold flex items-center justify-center gap-2 disabled:opacity-50">
            {checking ? <Loader2 className="w-5 h-5 animate-spin" /> : <QrCode className="w-5 h-5" />}
            Status controleren
          </button>
        </div>
      </div>
    </div>
  );
}
