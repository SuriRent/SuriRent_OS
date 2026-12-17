import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { AlertCircle, ArrowRight, CheckCircle, ChevronRight, CreditCard, Download, FileText, House, Loader2, Lock, RefreshCw, ShieldCheck, Wallet } from 'lucide-react';
import { api, fmtMoney, formatError, MONTHS_NL } from '../lib/api';
import { setIosStatusBar } from '../lib/ios-status-bar';
import { createRentCheckoutReceipt } from '../lib/rentCheckoutReceipt';
import { StripePayElements } from '../components/StripePayElements';
import './RentCheckout.css';

const waiting = (status) => ['pending', 'creating', 'processing', 'cash_processing', 'retiring',
  'previous_processing', 'releasing_expired', 'transferring'].includes(status);
const noCache = { headers: { 'Cache-Control': 'no-cache' } };

export default function RentCheckout() {
  const { token } = useParams();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [pollFinished, setPollFinished] = useState(false);
  const [selectedIds, setSelectedIds] = useState([]);
  const [selectedMethod, setSelectedMethod] = useState('');
  const [acknowledgePreviousPayment, setAcknowledgePreviousPayment] = useState(false);
  const [receiptError, setReceiptError] = useState('');
  const endpoint = `/public/rent-checkouts/${encodeURIComponent(token)}`;
  const returnUrl = `${window.location.origin}${window.location.pathname}`;

  useEffect(() => {
    const html = document.documentElement;
    const body = document.body;
    const previousHtmlColor = html.style.backgroundColor;
    const previousBodyColor = body.style.backgroundColor;
    const themeColors = [...document.querySelectorAll('meta[name="theme-color"]')]
      .map((meta) => [meta, meta.getAttribute('content')]);
    html.style.backgroundColor = '#0b2f60';
    body.style.backgroundColor = '#0b2f60';
    setIosStatusBar('#0b2f60');
    document.body.classList.add('rent-checkout-page');
    return () => {
      body.classList.remove('rent-checkout-page');
      html.style.backgroundColor = previousHtmlColor;
      body.style.backgroundColor = previousBodyColor;
      themeColors.forEach(([meta, color]) => {
        if (color === null) meta.removeAttribute('content');
        else meta.setAttribute('content', color);
      });
    };
  }, []);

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
    if (data?.status === 'open') {
      const preferredMethod = data.has_previous_uni5pay
        ? data.methods.find((method) => method.id === 'uni5pay_link')?.id : null;
      setSelectedMethod((current) => data.methods.some((method) => method.id === current)
        ? current : preferredMethod || data.methods[0]?.id || '');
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
        ...(acknowledgePreviousPayment ? { acknowledge_previous_payment: true } : {}),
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

  const newPayment = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const { data: result } = await api.post(`${endpoint}/new-payment`);
      setData(result);
    } catch (err) {
      setError(formatError(err, 'Het afsluiten van het oude betaalverzoek is niet bevestigd. Betaal niet opnieuw.'));
    } finally { setBusy(false); }
  };

  const selectCurrency = async (currency) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const { data: result } = await api.post(`${endpoint}/currency`, { currency });
      setData(result);
    } catch (err) {
      setError(formatError(err, 'De facturen in deze valuta konden niet worden geopend.'));
    } finally { setBusy(false); }
  };

  const saveReceipt = async () => {
    setReceiptError('');
    try {
      const pdf = createRentCheckoutReceipt(data);
      const filename = 'SuriRent-betaalbewijs.pdf';
      if (typeof File !== 'undefined' && typeof navigator.share === 'function'
        && typeof navigator.canShare === 'function') {
        const file = new File([pdf.output('blob')], filename, { type: 'application/pdf' });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: 'Betaalbewijs' });
          return;
        }
      }
      pdf.save(filename);
    } catch (err) {
      if (err?.name !== 'AbortError') setReceiptError('Het betaalbewijs kon niet worden opgeslagen. Probeer opnieuw.');
    }
  };

  const paid = data?.status === 'paid';
  const debt = data?.kind === 'restschuld';
  const installments = data?.kind === 'termijnen';
  const selecting = data?.status === 'open' && !debt && !installments;
  const currentInvoiceAmount = data?.current_invoice_amount;
  const hasCurrentInvoices = Array.isArray(data?.current_invoices) && Number.isFinite(currentInvoiceAmount);
  const invoiceRows = hasCurrentInvoices ? data.current_invoices : data?.invoices || [];
  const visibleInvoices = selecting || hasCurrentInvoices
    ? invoiceRows.filter((invoice) => invoice.remaining_amount > 0) : invoiceRows;
  const selectedAmount = selecting
    ? data.invoices.reduce((sum, invoice) => sum + (selectedIds.includes(invoice.id) ? Math.round(invoice.remaining_amount * 100) : 0), 0) / 100
    : hasCurrentInvoices ? currentInvoiceAmount : data?.amount;
  const inactive = ['failed', 'review', 'settled'].includes(data?.status);
  const paymentUrl = data?.payment_link_hidden_reason ? null : (data?.payment?.url || data?.payment?.redirect_url);
  const method = data?.methods?.find((item) => item.id === selectedMethod);
  const formattedAmount = data ? fmtMoney(selectedAmount, data.currency) : '';

  return (
    <main className="rent-checkout" data-testid="rent-checkout">
      <meta name="referrer" content="no-referrer" />
      <meta name="robots" content="noindex,nofollow" />
      <div className="rent-checkout-top">
        <div className="rent-checkout-brand">
          <div className="rent-checkout-brand-identity">
            <div className="rent-checkout-brand-logo">
              <img src={data?.logo_url || '/kiosk-icons/mark-orange.png'} alt={data?.company_name || 'SuriRent'}
                referrerPolicy="no-referrer" />
            </div>
            <div className="rent-checkout-brand-name">
              <strong>{data?.company_name || 'SuriRent'}</strong>
              <span>Veilig betalen</span>
            </div>
          </div>
          <div className="rent-checkout-brand-security"><ShieldCheck aria-hidden="true" />
            <span>Uw betaling is<br />veilig en versleuteld</span>
          </div>
        </div>
        <svg className="rent-checkout-top-wave" viewBox="0 0 1440 72" preserveAspectRatio="none" aria-hidden="true">
          <path fill="#dbe4ef" d="M0 25C263 102 481 42 721 27S1196-6 1440 37V72H0Z" />
          <path fill="#f2f5f9" d="M0 38C275 104 501 48 733 32s471-29 707 12v28H0Z" />
        </svg>
      </div>
      <section className="rent-checkout-card">
        {error && <div role="alert" className="rent-checkout-alert rent-checkout-alert-error">
          <AlertCircle aria-hidden="true" /> <span>{error}</span>
          <button type="button" onClick={check} disabled={busy}>Opnieuw controleren</button>
        </div>}
        {!data && !error && <div role="status" className="rent-checkout-loading">
          <Loader2 className="animate-spin" /> Betaallink laden...
        </div>}
        {data && <div className="rent-checkout-grid">
          <header className="rent-checkout-intro">
            <p className="rent-checkout-badge"><Lock aria-hidden="true" /> Veilig online betalen</p>
            <h1>{debt
              ? paid ? 'Restschuldbetaling ontvangen' : 'Uw restschuld betalen'
              : installments ? paid ? 'Termijnbetaling ontvangen' : 'Achterstallige termijnen betalen'
              : paid ? 'Huurbetaling ontvangen' : 'Uw huur betalen'}</h1>
            <p className="rent-checkout-landlord">U betaalt aan {data.company_name}.</p>
            {(data.tenant_name || data.apartment_numbers?.length > 0) && <dl className="rent-checkout-person">
              {data.tenant_name && <div><dt>Huurder</dt><dd>{data.tenant_name}</dd></div>}
              {data.apartment_numbers?.length > 0 && <div>
                <dt>{data.apartment_label || 'Appartement'}</dt><dd>{data.apartment_numbers.join(', ')}</dd>
              </div>}
            </dl>}
          </header>

          <div className={`rent-checkout-total${formattedAmount.length > 11 ? ' rent-checkout-total-long' : ''}`}>
            <span className="rent-checkout-total-icon"><House aria-hidden="true" /></span>
            <div><span>{paid ? 'Betaald bedrag' : hasCurrentInvoices ? 'Actueel openstaand'
              : data.payment_link_hidden_reason === 'invoice_unavailable' ? 'Bedrag oude betaallink' : 'Te betalen'}</span>
              <strong>{formattedAmount}</strong>
            </div>
          </div>

          <div className="rent-checkout-invoices">
            {debt && <p className="rent-checkout-description">Restschuld na vertrek, inclusief de borgverrekening.</p>}
            {installments && <p className="rent-checkout-description">Alleen achterstallige termijnen zijn opgenomen; toekomstige termijnen niet.</p>}
            {!!data.currency_options?.length && <div className="rent-checkout-currencies">
              <h2>Openstaande facturen per valuta</h2>
              {data.currency_options.map((option) => <div key={option.currency} className="rent-checkout-currency">
                <div>
                  <strong>{option.available ? fmtMoney(option.amount, option.currency) : `${option.currency}: saldo niet beschikbaar`}</strong>
                  {option.available && <span>{option.invoices.map((invoice) => invoice.invoice_number).join(', ')}</span>}
                </div>
                {option.available && option.currency !== data.currency && <button type="button"
                  className="rent-checkout-secondary" disabled={busy || !data.can_select_currency}
                  onClick={() => selectCurrency(option.currency)}>Kies {option.currency}</button>}
              </div>)}
              {!data.can_select_currency && data.currency_options.some((option) => option.currency !== data.currency)
                && <p>Rond de huidige betaling eerst af of bereid een nieuwe betaling voor om een andere valuta te kiezen.</p>}
              {data.currency_options.some((option) => !option.available)
                && <p role="alert">Een factuursaldo kon niet worden gecontroleerd. Neem contact op met uw verhuurder.</p>}
            </div>}
            {hasCurrentInvoices && <p className="rent-checkout-description">Actuele stand van de facturen bij deze betaling.</p>}
            {data.payment_link_hidden_reason === 'invoice_unavailable' && <p className="rent-checkout-description">
              De actuele factuurstand kon niet worden gecontroleerd; hieronder staat de oorspronkelijke stand.
            </p>}
            {selecting && <div className="rent-checkout-list-heading">
              <h2><FileText aria-hidden="true" /> Kies de facturen die u wilt betalen</h2>
              <button type="button" disabled={busy} onClick={() =>
                setSelectedIds(data.invoices.filter((invoice) => invoice.remaining_amount > 0).map((invoice) => invoice.id))}>
                <CheckCircle aria-hidden="true" /> Alles selecteren
              </button>
            </div>}
            <div className="rent-checkout-list">
              {(data.installments || []).map((item, index) => <div key={`${item.due_date}-${item.sequence}-${index}`}
                className="rent-checkout-invoice">
                <div className="rent-checkout-invoice-details">
                  <strong>Termijn {item.sequence}</strong><span>Vervaldatum {item.due_date}</span>
                </div>
                {!paid && <strong className="rent-checkout-invoice-amount">{fmtMoney(item.amount, data.currency)}</strong>}
              </div>)}
              {visibleInvoices.map((invoice) => <label key={invoice.id} className="rent-checkout-invoice">
                {selecting && <input type="checkbox" className="rent-checkout-checkbox"
                  checked={selectedIds.includes(invoice.id)} disabled={busy || invoice.remaining_amount <= 0}
                  onChange={(event) => {
                    const checked = event.target.checked;
                    setSelectedIds((ids) => checked ? [...ids, invoice.id] : ids.filter((id) => id !== invoice.id));
                  }} />}
                <span className="rent-checkout-invoice-details">
                  <strong>{invoice.invoice_number}</strong>
                  <span>{MONTHS_NL[invoice.period_month - 1]} {invoice.period_year}</span>
                </span>
                {!paid && <strong className="rent-checkout-invoice-amount">{fmtMoney(invoice.remaining_amount, data.currency)}</strong>}
              </label>)}
            </div>
            {!!data.previous_payments?.length && <div className="rent-checkout-previous">
              <h2>Eerdere betalingen via deze link</h2>
              {data.previous_payments.map((payment) => <p key={payment.receipt_number}>
                Bonnummer {payment.receipt_number} · {fmtMoney(payment.amount_cents / 100, payment.currency || data.currency)}
              </p>)}
            </div>}
          </div>

          <div className="rent-checkout-payment">
            {paid && <div className="rent-checkout-status rent-checkout-status-success" role="status">
              <CheckCircle aria-hidden="true" />
              <h2>Betaling gelukt!</h2>
              <p>Uw betaling is bevestigd en verwerkt in uw huuradministratie.</p>
              <p><strong>{data.receipt_numbers?.length > 1
                ? `Bonnummers: ${data.receipt_numbers.join(', ')}`
                : `Bonnummer: ${data.receipt_number}`}</strong></p>
              {data.paid_at && <p>Betaald op: {new Date(data.paid_at).toLocaleString('nl-NL')}</p>}
              {data.remaining_invoices_unavailable && <p role="alert">
                Overige openstaande facturen konden niet worden gecontroleerd. Neem contact op met uw verhuurder.
              </p>}
              <div className="rent-checkout-status-actions">
                <button type="button" onClick={saveReceipt} className="rent-checkout-secondary print:hidden">
                  <Download aria-hidden="true" /> Betaalbewijs opslaan
                </button>
                {data.can_continue && <button type="button" onClick={continueCheckout} disabled={busy}
                  className="rent-checkout-secondary print:hidden">Overige facturen betalen</button>}
              </div>
              {receiptError && <p role="alert">{receiptError}</p>}
            </div>}
            {data.status === 'settled' && <p role="status" className="rent-checkout-status rent-checkout-status-success">
              {debt ? 'Deze restschuld staat niet meer open. U hoeft via deze link niet opnieuw te betalen.'
                : installments ? 'Deze achterstallige termijnen staan niet meer open. U hoeft niet opnieuw te betalen.'
                : 'Deze huurfacturen zijn inmiddels voldaan. U hoeft niet opnieuw te betalen.'}
            </p>}
            {data.status === 'review' && <p role="alert" className="rent-checkout-status rent-checkout-status-warning">
              De betaalstatus vereist controle door uw verhuurder. Betaal niet opnieuw en neem contact op.
            </p>}
            {data.status === 'failed' && <div role="alert" className="rent-checkout-status rent-checkout-status-warning">
              <p>{data.can_retry
                ? 'Deze betaling is geannuleerd. U kunt via deze link een nieuwe betaling voorbereiden.'
                : 'Deze betaling is geannuleerd of verlopen. Neem contact op met uw verhuurder.'}</p>
              {data.can_retry && <button type="button" onClick={continueCheckout} disabled={busy}
                className="rent-checkout-secondary">Nieuwe betaling voorbereiden</button>}
            </div>}
            {data.status === 'open' && <div className="rent-checkout-methods">
              {data.previous_external_payment && <label className="rent-checkout-status rent-checkout-status-warning rent-checkout-risk">
                <input type="checkbox" className="rent-checkout-checkbox" checked={acknowledgePreviousPayment} disabled={busy}
                  onChange={(event) => setAcknowledgePreviousPayment(event.target.checked)} />
                Een eerdere betaalpagina kan nog actief zijn. Ik betaal niet via beide pagina's.
              </label>}
              {data.has_previous_uni5pay && <p role="status" className="rent-checkout-status rent-checkout-status-warning">
                Het openstaande saldo is bijgewerkt.
                {data.previous_uni5pay_pending && <> Een eerder geopende Uni5Pay-pagina kan nog actief zijn; gebruik die niet om dubbel betalen te voorkomen.</>}
                {' '}Kies hieronder een nieuwe betaling voor het openstaande bedrag.
              </p>}
              <h2><CreditCard aria-hidden="true" /> {data.has_previous_uni5pay
                ? 'Nieuwe betaling voor het resterende bedrag' : 'Kies uw betaalmethode'}</h2>
              {selecting && !selectedIds.length && <p role="alert" className="rent-checkout-description">Selecteer minimaal één openstaande factuur.</p>}
              {!data.methods.length && <p role="alert" className="rent-checkout-description">
                Er zijn momenteel geen online betaalmethoden beschikbaar. Neem contact op met uw verhuurder.
              </p>}
              <div className="rent-checkout-method-list">
                {data.methods.map((option) => <button key={option.id} type="button" disabled={busy}
                  aria-pressed={selectedMethod === option.id} onClick={() => setSelectedMethod(option.id)}
                  data-testid={`rent-method-${option.id}`} className="rent-checkout-method">
                  <span className="rent-checkout-method-icon">
                    {option.id === 'uni5pay_link' ? <img src="/payment-logos/uni5pay.webp" alt="" />
                      : option.id === 'creditcard' || option.id === 'ideal' ? <CreditCard aria-hidden="true" /> : <Wallet aria-hidden="true" />}
                  </span>
                  <span className="rent-checkout-method-details"><strong>{option.label}</strong><span>Snel, veilig en betrouwbaar</span></span>
                  {option.mode === 'test' && <span className="rent-checkout-test-badge">Testmodus</span>}
                  <span className="rent-checkout-method-arrow"><ChevronRight aria-hidden="true" /></span>
                </button>)}
              </div>
              {data.methods.some((option) => ['creditcard', 'ideal'].includes(option.id)) && <p className="rent-checkout-fineprint">
                Creditcard en iDEAL worden afgerekend in EUR tegen de bedrijfswisselkoers.
              </p>}
              {data.methods.length > 0 && <button type="button" className="rent-checkout-pay"
                disabled={busy || !method || (selecting && !selectedIds.length)
                  || (data.previous_external_payment && !acknowledgePreviousPayment)} onClick={() => start(selectedMethod)}>
                {busy ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Lock aria-hidden="true" />}
                <span>{method ? (data.has_previous_uni5pay && method.id === 'uni5pay_link'
                  ? 'Nieuwe Uni5Pay-betaallink voor restbedrag'
                  : `${data.has_previous_uni5pay ? 'Nieuwe betaling voor restbedrag met' : 'Betalen met'} ${method.label}`)
                  : 'Kies een betaalmethode'}</span>
                <ArrowRight aria-hidden="true" />
              </button>}
            </div>}
            {!paid && !inactive && data.status !== 'open' && <div className="rent-checkout-pending">
              {data.legacy_other_payment ? <p role="status" className="rent-checkout-status rent-checkout-status-warning">
                Een andere betaling wordt gecontroleerd. Wacht op de uitkomst en start geen tweede betaling.
              </p> : ['lower_balance', 'balance_changed'].includes(data.payment_link_hidden_reason) ? <p role="alert" className="rent-checkout-status rent-checkout-status-warning">
                Uw openstaande bedrag is gewijzigd. De bestaande Uni5Pay-link vraagt nog {fmtMoney(data.amount, data.currency)}.
                Gebruik die link niet. Een eerder geopende Uni5Pay-pagina kan nog actief zijn.
              </p> : data.payment_link_hidden_reason === 'invoice_unavailable' ? <p role="alert" className="rent-checkout-status rent-checkout-status-warning">
                De actuele factuurstand is niet beschikbaar. Betaal niet opnieuw en neem contact op met uw verhuurder.
              </p> : data.can_start_new_payment ? <p role="status" className="rent-checkout-status rent-checkout-status-warning">
                Uw bestaande betaling wordt gecontroleerd. Een nieuwe betaling maakt een nieuwe Uni5Pay-link.
                Een eerder geopende Uni5Pay-pagina kan nog actief zijn; betaal niet via beide links.
              </p> : <p role="status">Uw bestaande betaling wordt gecontroleerd. Start geen tweede betaling.</p>}
              {data.payment?.mode === 'test' && <p className="rent-checkout-test-badge">Testmodus</p>}
              {paymentUrl && <a href={paymentUrl} rel="noreferrer noopener" className="rent-checkout-pay">
                Verder met bestaande betaling <ArrowRight aria-hidden="true" />
              </a>}
              {data.can_start_new_payment && <button type="button" onClick={newPayment} disabled={busy}
                className="rent-checkout-pay">Nieuwe betaling voorbereiden <ArrowRight aria-hidden="true" /></button>}
              {data.payment?.client_secret && !paymentUrl && <StripePayElements
                publishableKey={data.payment.publishable_key} clientSecret={data.payment.client_secret}
                amountLabel={fmtMoney(data.payment.amount_eur_cents / 100, 'EUR')}
                returnUrl={returnUrl} onPaid={check} />}
              {pollFinished && <p>Nog geen definitieve bevestiging. Controleer de bestaande betaling opnieuw.</p>}
              <button type="button" onClick={check} disabled={busy} className="rent-checkout-secondary">
                <RefreshCw className={busy ? 'animate-spin' : ''} aria-hidden="true" /> Betaalstatus controleren
              </button>
            </div>}
            <div className="rent-checkout-security rent-checkout-security-desktop">
              <ShieldCheck aria-hidden="true" /> Beveiligde betaling via SuriRent.
            </div>
          </div>
        </div>}
      </section>
      <footer className="rent-checkout-footer">
        <div className="rent-checkout-security rent-checkout-security-mobile">
          <ShieldCheck aria-hidden="true" /> Beveiligde betaling via SuriRent.
        </div>
        <p>Deel uw persoonlijke betaallink niet.</p>
      </footer>
      <div className="rent-checkout-bottom" aria-hidden="true">
        <svg viewBox="0 0 1440 110" preserveAspectRatio="none">
          <path fill="#ff7900" d="M0 42C349 135 536 69 810 42s460-44 630 8v60H0Z" />
          <path fill="#08214c" d="M0 54C367 145 582 75 845 53s405-31 595 20v37H0Z" />
          <path fill="#0b2f60" d="M0 81c341 64 598 1 852-13 226-13 438-20 588 13v29H0Z" />
        </svg>
      </div>
    </main>
  );
}
