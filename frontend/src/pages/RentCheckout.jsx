import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { AlertCircle, ArrowRight, CheckCircle, CreditCard, Loader2, Lock, Printer, RefreshCw, Wallet } from 'lucide-react';
import { api, fmtMoney, formatError, MONTHS_NL } from '../lib/api';
import { CheckoutBrandHeader } from '../components/CheckoutBrandHeader';
import { StripePayElements } from '../components/StripePayElements';

const waiting = (status) => ['pending', 'creating', 'processing'].includes(status);
const noCache = { headers: { 'Cache-Control': 'no-cache' } };

export default function RentCheckout() {
  const { token } = useParams();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [pollFinished, setPollFinished] = useState(false);
  const [selectedIds, setSelectedIds] = useState([]);
  const endpoint = `/public/rent-checkouts/${encodeURIComponent(token)}`;
  const returnUrl = `${window.location.origin}${window.location.pathname}`;

  useEffect(() => {
    window.__hidePwaSplash?.();
    let active = true;
    api.get(endpoint, noCache).then(({ data: result }) => {
      if (active) { setData(result); setError(''); }
    }).catch((err) => {
      if (active) setError(formatError(err, 'De betaallink kon niet worden geopend.'));
    });
    return () => { active = false; };
  }, [endpoint]);

  useEffect(() => {
    if (data?.status === 'open' && !['restschuld', 'termijnen'].includes(data.kind)) {
      setSelectedIds(data.invoices.filter((invoice) => invoice.remaining_amount > 0).map((invoice) => invoice.id));
    }
  }, [data]);

  useEffect(() => {
    if (!waiting(data?.status)) return undefined;
    let active = true;
    let timer;
    let attempts = 0;
    setPollFinished(false);
    const poll = async () => {
      try {
        const { data: result } = await api.get(endpoint, noCache);
        if (!active) return;
        setData(result);
        setError('');
        attempts += 1;
        if (!waiting(result.status)) return;
        if (attempts >= 60) { setPollFinished(true); return; }
        timer = setTimeout(poll, 4000);
      } catch (err) {
        if (active) {
          setError(formatError(err, 'De betaalstatus kon niet worden gecontroleerd. Betaal niet opnieuw.'));
          setPollFinished(true);
        }
      }
    };
    timer = setTimeout(poll, 4000);
    return () => { active = false; clearTimeout(timer); };
  }, [data?.status, endpoint]);

  const check = async () => {
    setBusy(true);
    try {
      const { data: current } = await api.get(endpoint, noCache);
      setData(current);
      setError('');
    }
    catch (err) { setError(formatError(err)); }
    finally { setBusy(false); }
  };

  const start = async (method) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const { data: result } = await api.post(`${endpoint}/payment`, {
        method, ...(!['restschuld', 'termijnen'].includes(data.kind) ? { invoice_ids: selectedIds } : {}),
      });
      setData(result);
      const redirect = result.payment?.url || result.payment?.redirect_url;
      if (result.status === 'pending' && redirect) window.location.assign(redirect);
    } catch (err) {
      setError(formatError(err, 'Het starten van de betaling is niet bevestigd. Betaal niet opnieuw.'));
      // Reload the existing request after an uncertain response; never create a second payment.
      try {
        const { data: current } = await api.get(endpoint, noCache);
        setData(current);
      }
      catch (reloadError) { setError(formatError(reloadError, 'De betaalstatus kon niet worden opgehaald.')); }
    } finally { setBusy(false); }
  };

  const continueCheckout = async () => {
    setBusy(true);
    setError('');
    try {
      const { data: result } = await api.post(`${endpoint}/continue`);
      setData(result);
      if (result.status === 'paid') setError('Uw betaling is verwerkt. De overige facturen worden nog voorbereid; probeer later opnieuw.');
    } catch (err) {
      setError(formatError(err, 'De overige facturen konden niet worden opgehaald.'));
    } finally { setBusy(false); }
  };

  const paid = data?.status === 'paid';
  const debt = data?.kind === 'restschuld';
  const installments = data?.kind === 'termijnen';
  const selecting = data?.status === 'open' && !debt && !installments;
  const selectedAmount = selecting
    ? data.invoices.reduce((sum, invoice) => sum + (selectedIds.includes(invoice.id) ? Math.round(invoice.remaining_amount * 100) : 0), 0) / 100
    : data?.amount;
  const inactive = ['failed', 'review', 'settled'].includes(data?.status);
  const paymentUrl = data?.payment?.url || data?.payment?.redirect_url;

  return (
    <main className="min-h-screen bg-slate-50 px-4 py-8 sm:py-12" data-testid="rent-checkout">
      <meta name="referrer" content="no-referrer" />
      <meta name="robots" content="noindex,nofollow" />
      <div className="mx-auto max-w-2xl">
        <CheckoutBrandHeader name={data?.company_name} logoUrl={data?.logo_url} light />
        <section className="overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-xl">
          <header className="border-b border-orange-100 bg-orange-50 p-5 sm:p-7">
            <p className="mb-2 flex items-center gap-2 text-xs font-bold uppercase tracking-widest text-orange-700">
              <Lock className="h-4 w-4" /> Veilig online betalen
            </p>
            <h1 className="text-2xl font-black text-slate-900">{debt
              ? paid ? 'Restschuldbetaling ontvangen' : 'Uw restschuld betalen'
              : installments ? paid ? 'Termijnbetaling ontvangen' : 'Achterstallige termijnen betalen'
              : paid ? 'Huurbetaling ontvangen' : 'Uw huur betalen'}</h1>
            {data && <p className="mt-1 text-sm text-slate-600">U betaalt aan {data.company_name}.</p>}
          </header>
          <div className="space-y-5 p-5 sm:p-7">
            {error && <div role="alert" className="rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">
              <AlertCircle className="mb-2 h-5 w-5" />{error}
              <button type="button" onClick={check} disabled={busy} className="mt-3 block font-bold underline">
                Opnieuw controleren
              </button>
            </div>}
            {!data && !error && <div role="status" className="flex items-center justify-center gap-3 py-10">
              <Loader2 className="h-6 w-6 animate-spin text-orange-500" /> Betaallink laden...
            </div>}
            {data && <>
              <div className="flex flex-wrap items-end justify-between gap-3 rounded-2xl bg-slate-50 p-5">
                <span className="text-sm font-semibold text-slate-600">{paid ? 'Betaald bedrag' : 'Te betalen'}</span>
                <strong className="text-3xl font-black text-slate-900">{fmtMoney(selectedAmount, data.currency)}</strong>
              </div>
              <div className="divide-y divide-slate-100">
                {debt && <p className="py-3 text-sm text-slate-600">Restschuld na vertrek, inclusief de borgverrekening.</p>}
                {installments && <p className="py-3 text-sm text-slate-600">Alleen achterstallige termijnen zijn opgenomen; toekomstige termijnen niet.</p>}
                {(data.installments || []).map((item, index) => <div key={`${item.due_date}-${item.sequence}-${index}`}
                  className="flex items-center justify-between gap-3 py-3 text-sm">
                  <div>
                    <p className="font-bold text-slate-900">Termijn {item.sequence}</p>
                    <p className="text-slate-500">Vervaldatum {item.due_date}</p>
                  </div>
                  {!paid && <span className="whitespace-nowrap font-semibold">{fmtMoney(item.amount, data.currency)}</span>}
                </div>)}
                {selecting && <div className="flex items-center justify-between gap-3 py-3">
                  <p className="font-bold text-slate-900">Kies de facturen die u wilt betalen</p>
                  <button type="button" disabled={busy} className="text-sm font-bold text-orange-700 underline disabled:opacity-50" onClick={() =>
                    setSelectedIds(data.invoices.filter((invoice) => invoice.remaining_amount > 0).map((invoice) => invoice.id))}>
                    Alles selecteren
                  </button>
                </div>}
                {data.invoices.map((invoice) => <label key={invoice.id} className="flex items-center justify-between gap-3 py-3 text-sm">
                  {selecting && <input type="checkbox" className="h-5 w-5 accent-orange-600"
                    checked={selectedIds.includes(invoice.id)} disabled={busy || invoice.remaining_amount <= 0}
                    onChange={(event) => setSelectedIds((ids) => event.target.checked
                      ? [...ids, invoice.id] : ids.filter((id) => id !== invoice.id))} />}
                  <div className="flex-1">
                    <p className="font-bold text-slate-900">{invoice.invoice_number}</p>
                    <p className="text-slate-500">{MONTHS_NL[invoice.period_month - 1]} {invoice.period_year}</p>
                  </div>
                  {!paid && <span className="whitespace-nowrap font-semibold">{fmtMoney(invoice.remaining_amount, data.currency)}</span>}
                </label>)}
              </div>
              {!!data.previous_payments?.length && <div className="rounded-2xl bg-slate-50 p-4 text-sm">
                <h2 className="font-bold text-slate-900">Eerdere betalingen via deze link</h2>
                {data.previous_payments.map((payment) => <p key={payment.receipt_number} className="mt-1 text-slate-600">
                  Bonnummer {payment.receipt_number} · {fmtMoney(payment.amount_cents / 100, data.currency)}
                </p>)}
              </div>}
              {paid && <div className="rounded-2xl bg-emerald-50 p-5 text-emerald-900" role="status">
                <CheckCircle className="mb-3 h-10 w-10" />
                <h2 className="text-xl font-black">Betaling gelukt!</h2>
                <p className="mt-2 text-sm">Uw betaling is bevestigd en verwerkt in uw huuradministratie.</p>
                <p className="mt-2 font-bold">{data.receipt_numbers?.length > 1
                  ? `Bonnummers: ${data.receipt_numbers.join(', ')}`
                  : `Bonnummer: ${data.receipt_number}`}</p>
                {data.paid_at && <p className="mt-1 text-sm">Betaald op: {new Date(data.paid_at).toLocaleString('nl-NL')}</p>}
                <button type="button" onClick={() => window.print()} className="mt-4 inline-flex items-center gap-2 rounded-xl bg-white px-4 py-3 font-bold print:hidden">
                  <Printer className="h-4 w-4" /> Betaalbewijs afdrukken
                </button>
                {data.can_continue && <button type="button" onClick={continueCheckout} disabled={busy}
                  className="mt-4 ml-2 inline-flex items-center gap-2 rounded-xl bg-emerald-800 px-4 py-3 font-bold text-white disabled:opacity-50 print:hidden">
                  Overige facturen betalen
                </button>}
              </div>}
              {data.status === 'settled' && <p role="status" className="rounded-2xl bg-emerald-50 p-4 text-emerald-900">
                {debt ? 'Deze restschuld staat niet meer open. U hoeft via deze link niet opnieuw te betalen.'
                  : installments ? 'Deze achterstallige termijnen staan niet meer open. U hoeft niet opnieuw te betalen.'
                  : 'Deze huurfacturen zijn inmiddels voldaan. U hoeft niet opnieuw te betalen.'}
              </p>}
              {data.status === 'review' && <p role="alert" className="rounded-2xl bg-amber-50 p-4 text-amber-900">
                De betaalstatus vereist controle door uw verhuurder. Betaal niet opnieuw en neem contact op.
              </p>}
              {data.status === 'failed' && <p role="alert" className="rounded-2xl bg-amber-50 p-4 text-amber-900">
                Deze betaling is geannuleerd of verlopen. Vraag uw verhuurder om een nieuwe betaallink.
              </p>}
              {data.status === 'open' && <div className="space-y-3">
                <h2 className="font-black text-slate-900">Kies uw betaalmethode</h2>
                {selecting && !selectedIds.length && <p role="alert" className="text-sm text-slate-600">Selecteer minimaal één openstaande factuur.</p>}
                {!data.methods.length && <p role="alert" className="text-sm text-slate-600">
                  Er zijn momenteel geen online betaalmethoden beschikbaar. Neem contact op met uw verhuurder.
                </p>}
                {data.methods.map((method) => <button key={method.id} type="button" disabled={busy || (selecting && !selectedIds.length)}
                  onClick={() => start(method.id)} data-testid={`rent-method-${method.id}`}
                  className="flex min-h-16 w-full items-center gap-4 rounded-2xl border-2 border-slate-100 px-5 py-4 text-left hover:border-orange-400 disabled:opacity-50">
                  {method.id === 'creditcard' || method.id === 'ideal' ? <CreditCard className="h-6 w-6 text-orange-600" /> : <Wallet className="h-6 w-6 text-orange-600" />}
                  <span className="flex-1 font-bold text-slate-900">{method.label}</span>
                  {method.mode === 'test' && <span className="rounded-lg bg-amber-100 px-2 py-1 text-xs font-bold text-amber-800">Testmodus</span>}
                  {busy ? <Loader2 className="h-5 w-5 animate-spin" /> : <ArrowRight className="h-5 w-5" />}
                </button>)}
                {data.methods.some((method) => ['creditcard', 'ideal'].includes(method.id)) && <p className="text-xs text-slate-500">
                  Creditcard en iDEAL worden afgerekend in EUR tegen de bedrijfswisselkoers.
                </p>}
              </div>}
              {!paid && !inactive && data.status !== 'open' && <div className="space-y-4">
                <p role="status" className="text-sm text-slate-600">
                  Uw bestaande betaling wordt gecontroleerd. Start geen tweede betaling.
                </p>
                {data.payment?.mode === 'test' && <p className="text-sm font-bold text-amber-700">Testmodus</p>}
                {paymentUrl && <a href={paymentUrl} rel="noreferrer noopener"
                  className="block rounded-2xl bg-[#FF5C00] px-5 py-4 text-center font-black text-white">
                  Verder met bestaande betaling
                </a>}
                {data.payment?.client_secret && !paymentUrl && <StripePayElements
                  publishableKey={data.payment.publishable_key} clientSecret={data.payment.client_secret}
                  amountLabel={fmtMoney(data.payment.amount_eur_cents / 100, 'EUR')}
                  returnUrl={returnUrl} onPaid={check} />}
                {pollFinished && <p className="text-sm text-slate-600">Nog geen definitieve bevestiging. Controleer de bestaande betaling opnieuw.</p>}
                <button type="button" onClick={check} disabled={busy}
                  className="inline-flex items-center gap-2 rounded-xl border border-slate-200 px-4 py-3 font-bold disabled:opacity-50">
                  <RefreshCw className={`h-4 w-4 ${busy ? 'animate-spin' : ''}`} /> Betaalstatus controleren
                </button>
              </div>}
            </>}
          </div>
        </section>
        <p className="mt-5 text-center text-xs text-slate-500 print:hidden">Beveiligde betaling via SuriRent. Deel uw persoonlijke betaallink niet.</p>
      </div>
    </main>
  );
}
