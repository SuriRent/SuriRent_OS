/**
 * SaaS Stripe Checkout — eigen pagina in SuriRent huisstijl (oranje+wit).
 * Stripe Elements inline (geen hosted checkout). Ondersteunt Creditcard en
 * iDEAL (?method=card|ideal). `:invoiceId` = 'open' → oudste open factuur.
 */
import { useContext, useEffect, useId, useState } from 'react';
import { createPortal } from 'react-dom';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import { loadStripe } from '@stripe/stripe-js';
import { Elements, PaymentElement, useStripe, useElements } from '@stripe/react-stripe-js';
import { Loader2, CheckCircle, AlertCircle, Lock, CreditCard, Landmark, ChevronRight } from 'lucide-react';
import { api, fmtMoney } from '../lib/api';
import { invoiceCheckoutApi } from '../lib/invoice-checkout';
import { useAuth } from '../lib/auth';
import RegistrationShell, { EmbeddedRegistrationCheckout } from '../components/RegistrationShell';
import { downloadRegistrationCredentialsPdf, getPendingRegistrationInvoiceId } from '../lib/registrationCredentialsPdf';
import RegistrationPaymentLayout from '../components/RegistrationPaymentLayout';

const stripeCache = {};
const getStripe = (pk) => {
  if (!stripeCache[pk]) stripeCache[pk] = loadStripe(pk);
  return stripeCache[pk];
};

const METHOD_LABEL = { card: 'Creditcard', ideal: 'iDEAL' };
const euro = (cents) => (cents / 100).toLocaleString('nl-NL', { style: 'currency', currency: 'EUR' });

async function pollPaid(intentId, tries = 20, expectedInvoiceId, guestToken) {
  for (let i = 0; i < tries; i++) {
    try {
      const guest = guestToken && invoiceCheckoutApi(expectedInvoiceId, guestToken);
      const { data } = guest ? await api.get(guest.status('stripe', intentId), guest.options)
        : await api.get(`/saas-stripe/intent-status/${intentId}`);
      if (expectedInvoiceId && !(data.invoice_ids || [data.invoice_id]).includes(expectedInvoiceId)) return 'mismatch';
      if (data.status === 'paid') return 'paid';
      if (data.status === 'failed' || data.status === 'canceled') return data.status;
    } catch { /* opnieuw proberen */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return 'timeout';
}

function CheckoutForm({ intent, onDone, onFailure, returnUrl, expectedInvoiceId, guestToken, registrationPaymentLayout = false }) {
  const formId = useId();
  const embeddedCheckout = useContext(EmbeddedRegistrationCheckout);
  const stripe = useStripe();
  const elements = useElements();
  const [paying, setPaying] = useState(false);
  const [err, setErr] = useState('');

  const submit = async (e) => {
    e.preventDefault();
    if (!stripe || !elements) return;
    setPaying(true); setErr('');
    const ret = new URL(returnUrl || window.location.href, window.location.origin);
    ret.searchParams.set('pi', intent.payment_intent_id);
    let error;
    try {
      ({ error } = await stripe.confirmPayment({
        elements,
        confirmParams: { return_url: ret.toString() },
        redirect: 'if_required',
      }));
    } catch {
      setErr('De betaalstatus kon niet worden gecontroleerd. Controleer je factuur voordat je opnieuw betaalt.');
      setPaying(false);
      return;
    }
    if (error) {
      if (onFailure && (error.type === 'card_error' || error.payment_intent?.status === 'requires_payment_method')) {
        onFailure(error.message || 'Betaling mislukt — probeer het opnieuw.');
        return;
      }
      setErr(error.message || 'Betaling mislukt — probeer het opnieuw.');
      setPaying(false);
      return;
    }
    const res = await pollPaid(intent.payment_intent_id, 20, expectedInvoiceId, guestToken);
    if (res === 'paid') { onDone(); return; }
    if (res !== 'timeout' && res !== 'mismatch' && onFailure) { onFailure('Betaling is niet gelukt — probeer het opnieuw.'); return; }
    setErr(res === 'timeout'
      ? 'Betaling verwerkt maar bevestiging duurt langer dan verwacht. Controleer de factuurstatus over enkele seconden.'
      : res === 'mismatch' ? 'Deze betaling hoort niet bij deze factuur. Neem contact op met support.'
        : 'Betaling is niet gelukt — probeer het opnieuw.');
    setPaying(false);
  };

  const paymentButton = <button type="submit" form={formId} disabled={!stripe || paying} data-testid="checkout-pay-btn"
    className={`${registrationPaymentLayout ? 'registration-card-submit ' : ''}w-full h-14 rounded-2xl bg-[#FF5C00] hover:bg-[#E05200] disabled:bg-slate-300 text-white font-black text-base inline-flex items-center justify-center gap-2 shadow-[0_10px_25px_-5px_rgba(255,92,0,0.5)] active:scale-[0.98] transition-transform`}>
    {paying
      ? (<><Loader2 className="w-5 h-5 animate-spin" /> Betaling verwerken…</>)
      : registrationPaymentLayout
        ? (<><Lock className="w-5 h-5" /> Betalen · {euro(intent.amount_eur_cents)} <ChevronRight className="w-5 h-5" aria-hidden="true" /></>)
        : (<><Lock className="w-5 h-5" /> Betaal €{(intent.amount_eur_cents / 100).toFixed(2)} met {METHOD_LABEL[intent.method]}</>)}
  </button>;
  return (
    <form id={formId} onSubmit={submit} className={registrationPaymentLayout ? 'registration-card-form' : 'space-y-5'} data-testid="checkout-form">
      <PaymentElement options={{
        layout: 'tabs',
        defaultValues: { billingDetails: { address: { country: 'SR' } } },
        wallets: { link: 'never' },
      }} />
      {intent.can_save_card && <SaveCardToggle intent={intent} />}
      {err && (
        <div className="flex items-start gap-2 bg-red-50 border border-red-200 rounded-xl p-3 text-sm text-red-700" data-testid="checkout-err">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" /> {err}
        </div>
      )}
      {embeddedCheckout?.footerHost
        ? createPortal(<div className="px-5 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))]">{paymentButton}</div>, embeddedCheckout.footerHost)
        : paymentButton}
      <p className="text-xs text-slate-400 text-center">Veilige betaling · Uw betaalgegevens worden nooit op onze servers opgeslagen.</p>
    </form>
  );
}

function SaveCardToggle({ intent }) {
  const [params] = useSearchParams();
  const [on, setOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const toggle = async (v) => {
    setBusy(true);
    try { await api.post('/saas-stripe/intent-save-card', { payment_intent_id: intent.payment_intent_id, save: v }); setOn(v); }
    catch { /* laat ongewijzigd */ } finally { setBusy(false); }
  };
  useEffect(() => { if (params.get('save') === '1') toggle(true); }, []);
  return (
    <label className={`checkout-save-card flex items-start gap-3 rounded-2xl border-2 p-3.5 cursor-pointer transition-colors ${on ? 'border-[#FF5C00] bg-orange-50/60' : 'border-slate-200 hover:border-orange-200'}`}
      data-testid="checkout-save-card">
      <input type="checkbox" checked={on} disabled={busy} onChange={(e) => toggle(e.target.checked)}
        className="mt-0.5 w-5 h-5 accent-[#FF5C00]" data-testid="checkout-save-card-input" />
      <span>
        <span className="block text-sm font-bold text-slate-900">Kaart bewaren voor automatisch betalen</span>
        <span className="block text-xs text-slate-500 mt-0.5">Nieuwe abonnementsfacturen worden dan direct van deze kaart afgeschreven. U kunt dit altijd uitzetten.</span>
      </span>
    </label>
  );
}

function Shell({ children, onBack, step, wide = false }) {
  return (
    <RegistrationShell phase="payment" step={step} onBack={onBack}>
      {wide ? children : <div className="mx-auto max-w-xl rounded-2xl border border-slate-100 bg-white p-5 sm:p-6">{children}</div>}
    </RegistrationShell>
  );
}

export default function SaaSStripeCheckout({ invoiceId: suppliedInvoiceId, method: suppliedMethod, onBack, onFailure, returnUrl, registration = false, registrationPaymentLayout = false, guestToken } = {}) {
  const { invoiceId: routeInvoiceId } = useParams();
  const invoiceId = suppliedInvoiceId || routeInvoiceId;
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const embeddedCheckout = useContext(EmbeddedRegistrationCheckout);
  const { user } = useAuth();
  const method = (suppliedMethod || params.get('method')) === 'ideal' ? 'ideal' : 'card';
  const returnedPi = params.get('pi') || params.get('payment_intent');
  const back = params.get('back') || (user?.role === 'superadmin' ? '/admin/saas_invoices' : '/admin/mijn_abonnement');
  const goDone = embeddedCheckout?.onDone || (() => navigate(registration ? '/admin/mijn_abonnement' : back));
  const [intent, setIntent] = useState(null);
  const [err, setErr] = useState('');
  const [done, setDone] = useState(false);
  const [checking, setChecking] = useState(!!returnedPi);
  const [pdfError, setPdfError] = useState('');

  useEffect(() => {
    if (!done || getPendingRegistrationInvoiceId() !== invoiceId) return undefined;
    let active = true;
    downloadRegistrationCredentialsPdf(invoiceId)
      .then((downloaded) => {
        if (active && !downloaded) setPdfError('De PDF met je accountgegevens kon niet worden klaargezet.');
      })
      .catch(() => {
        if (active) setPdfError('De PDF kon niet automatisch worden gedownload.');
      });
    return () => { active = false; };
  }, [done, invoiceId]);

  useEffect(() => {
    if (returnedPi) {
      // Terug van iDEAL/3DS-redirect: status controleren i.p.v. nieuwe betaling
      (async () => {
        const res = await pollPaid(returnedPi, 15, registration ? invoiceId : undefined, guestToken);
        setChecking(false);
        if (res === 'paid') setDone(true);
        else if (res !== 'timeout' && res !== 'mismatch' && onFailure) onFailure('De betaling is geannuleerd of mislukt. U kunt het opnieuw proberen.');
        else setErr(res === 'timeout'
          ? 'We hebben uw betaling nog niet ontvangen. Controleer over een minuut uw factuurstatus.'
          : res === 'mismatch' ? 'Deze betaling hoort niet bij deze factuur. Neem contact op met support.'
            : 'De betaling is geannuleerd of mislukt. U kunt het opnieuw proberen.');
      })();
      return;
    }
    (async () => {
      try {
        const ids = (params.get('ids') || '').split(',').filter(Boolean);
        const body = { method };
        if (invoiceId === 'alle') body.all_open = true;
        else if (invoiceId === 'selectie' && ids.length) body.invoice_ids = ids;
        else if (invoiceId && invoiceId !== 'open') body.invoice_id = invoiceId;
        const guest = guestToken && invoiceCheckoutApi(invoiceId, guestToken).payment('stripe', method);
        const { data } = guest ? await api.post(guest.url, guest.body, guest.options)
          : await api.post('/saas-stripe/create-intent', body);
        setIntent(data);
      } catch (e) {
        setErr(e?.response?.data?.detail || 'Kon betaling niet starten.');
      }
    })();
  }, [invoiceId, method, returnedPi, guestToken]);

  if (done) {
    return (
      <Shell step={registration ? 6 : undefined} onBack={goDone}>
        <div data-testid="checkout-success" className="text-center">
          <div className="w-20 h-20 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center mx-auto mb-4">
            <CheckCircle className="w-11 h-11" />
          </div>
          <h1 className="text-2xl font-black text-slate-900 mb-2">Betaling gelukt!</h1>
          <p className="text-slate-600 mb-6">Uw abonnement is direct geactiveerd. U ontvangt een bevestiging per e-mail.</p>
          {pdfError && <p className="mb-4 text-sm font-semibold text-red-600" role="alert">{pdfError}</p>}
          <button onClick={goDone} data-testid="checkout-done-btn"
            className="w-full h-12 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold transition-colors">
            {embeddedCheckout?.doneLabel || 'Terug naar abonnement'}
          </button>
        </div>
      </Shell>
    );
  }

  if (err) {
    return (
      <Shell step={registration ? 5 : undefined} onBack={onBack || (() => navigate(back))}>
        <div data-testid="checkout-error-screen" className="text-center">
          <AlertCircle className="w-14 h-14 text-red-500 mx-auto mb-3" />
          <h1 className="text-xl font-black text-slate-900 mb-2">Oeps…</h1>
          <p className="text-slate-600 mb-5" data-testid="checkout-error-msg">{err}</p>
          <button onClick={onBack || (() => navigate(back))} data-testid="checkout-error-back"
            className="w-full h-12 rounded-xl bg-slate-900 text-white font-bold">Terug</button>
        </div>
      </Shell>
    );
  }

  if (checking || !intent) {
    return (
      <Shell step={registration ? 5 : undefined} onBack={onBack || (() => navigate(back))}>
        <div className="flex min-h-48 flex-col items-center justify-center gap-3" data-testid="checkout-loading">
          <Loader2 className="w-10 h-10 text-[#FF5C00] animate-spin" />
          {checking && <p className="text-slate-700 font-bold">Betaling controleren…</p>}
        </div>
      </Shell>
    );
  }

  const MIcon = intent.method === 'ideal' ? Landmark : CreditCard;
  const styledCheckout = registration && registrationPaymentLayout && ['card', 'ideal'].includes(intent.method);
  const paymentForm = <Elements stripe={getStripe(intent.publishable_key)} options={{
    clientSecret: intent.client_secret,
    locale: 'nl',
    appearance: {
      theme: 'flat',
      variables: {
        colorPrimary: '#FF5C00', colorBackground: '#FFFFFF', colorText: styledCheckout ? '#0B1B3F' : '#0F172A',
        colorDanger: '#EF4444', fontFamily: 'Outfit, system-ui, sans-serif', borderRadius: '12px',
        ...(styledCheckout ? { fontSizeBase: '15px', spacingUnit: '3px' } : {}),
      },
      ...(styledCheckout ? { rules: {
        '.Input': { border: '1px solid #DCE2EC', boxShadow: 'none', padding: '12px' },
        '.Input:focus': { borderColor: '#FF5C00', boxShadow: '0 0 0 3px rgba(255,92,0,0.12)' },
        '.Label': { color: '#0B1B3F', fontWeight: '600', marginBottom: '6px' },
      } } : {}),
    },
  }}>
    <CheckoutForm intent={intent} onDone={() => setDone(true)} onFailure={onFailure} returnUrl={returnUrl}
      expectedInvoiceId={registration ? invoiceId : undefined} guestToken={guestToken} registrationPaymentLayout={styledCheckout} />
  </Elements>;
  if (styledCheckout) {
    return (
      <Shell step={5} onBack={onBack || (() => navigate(back))} wide>
        <RegistrationPaymentLayout payment={intent}>{paymentForm}</RegistrationPaymentLayout>
      </Shell>
    );
  }
  return (
    <Shell step={registration ? 5 : undefined} onBack={onBack || (() => navigate(back))} wide>
      <div className="grid gap-5 lg:grid-cols-[minmax(300px,0.82fr),minmax(0,1.4fr)] lg:gap-4">
        <aside className="rounded-2xl bg-[#FFF9F5] p-4">
          <h2 className="mb-3 text-lg font-black text-slate-900">Jouw factuur</h2>
          <div className="rounded-2xl border border-orange-100 bg-orange-50 p-4" data-testid="checkout-summary">
            <p className="text-xs font-bold uppercase tracking-widest text-slate-400 mb-2">{(intent.invoices || []).length > 1 ? 'Facturen' : 'Factuur'}</p>
            {(intent.invoices || [intent.invoice]).map((iv) => (
              <div key={iv.id} className="row-label-value py-1" data-testid={`checkout-inv-${iv.id}`}>
                <span className="font-bold text-slate-700">#{iv.invoice_number || iv.id.slice(0, 8).toUpperCase()}{iv.plan ? ` · ${iv.plan}` : ''}</span>
                <span className="font-bold text-slate-900">{iv.currency} {Number(iv.amount).toLocaleString('nl-NL', { minimumFractionDigits: 2 })}</span>
              </div>
            ))}
            {(intent.invoices || []).length > 1 && (
              <div className="row-label-value pt-1 mt-1 border-t border-slate-200" data-testid="checkout-total">
                <span className="text-sm font-bold text-slate-700">Totaal ({intent.invoices.length} facturen)</span>
                <span className="font-black text-slate-900">{intent.currency} {Number(intent.total_amount).toLocaleString('nl-NL', { minimumFractionDigits: 2 })}</span>
              </div>
            )}
            <div className="row-label-value mt-2 pt-2 border-t border-slate-200">
              <span className="text-sm text-slate-500">Afrekening in EUR</span>
              <span className="text-xl font-black text-[#FF5C00]" data-testid="checkout-eur-amount">€{(intent.amount_eur_cents / 100).toFixed(2)}</span>
            </div>
          </div>
        </aside>
        <section className="min-w-0 rounded-2xl border border-slate-100 bg-white p-4 sm:p-5">
          <div className="mb-5 flex items-start justify-between gap-3">
            <div>
              <h1 className="text-2xl font-black text-slate-900 mb-1 tracking-tight">Afrekenen</h1>
              <p className="text-sm text-slate-500 inline-flex items-center gap-1.5" data-testid="checkout-method">
                <MIcon className="w-4 h-4 text-[#FF5C00]" /> {METHOD_LABEL[intent.method]}
              </p>
            </div>
            {intent.mode === 'test' && (
              <span className="text-[10px] font-black uppercase tracking-widest bg-amber-100 text-amber-800 px-2 py-1 rounded-lg" data-testid="checkout-test-badge">Testmodus</span>
            )}
          </div>
          {paymentForm}
        </section>
      </div>
    </Shell>
  );
}
