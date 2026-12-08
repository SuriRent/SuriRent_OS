import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import {
  Banknote, CalendarDays, Check, CheckCircle2, ChevronLeft, ChevronRight,
  Clock3, CreditCard, FileText, House, Info, QrCode, ShieldCheck, Smartphone, Wallet, X,
} from 'lucide-react';
import { fmtMoney } from '../../lib/api';
import { CUSTOMER_METHOD_LABELS, customerDisplayRequest } from '../../lib/customer-display';
import CustomerDisplaySetup from '../../components/CustomerDisplaySetup';
import { StripePayElements } from '../../components/StripePayElements';
import Uni5PayQrCard from '../../components/Uni5PayQrCard';
import './CustomerDisplay.css';

const DATE_FORMAT = new Intl.DateTimeFormat('nl-NL', { day: 'numeric', month: 'short', year: 'numeric' });
const LINE_STATUS = {
  overdue: { label: 'Achterstallig', Icon: Info },
  due: { label: 'Te betalen', Icon: Clock3 },
  future: { label: 'Komende termijn', Icon: Clock3 },
};
const METHOD_ICONS = {
  contant: Banknote, creditcard: CreditCard, ideal: CreditCard, mope: Smartphone,
  uni5pay_qr: QrCode, uni5pay_link: Smartphone,
};
const METHOD_DESCRIPTIONS = {
  contant: 'Bij de medewerker', creditcard: 'Betaal met uw kaart', ideal: 'Via uw bank',
  mope: 'Betaal met Mopé', uni5pay_qr: 'Scan met Uni5Pay+', uni5pay_link: 'Via de betaalpagina',
};
const ACTIVE_DISPLAY_KEY = 'customer_display_active_id';

function DisplayClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <div className="cd-clock"><CalendarDays aria-hidden="true" size={27} />
    <time dateTime={now.toISOString()}>
      <span>{now.toLocaleDateString('nl-NL', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })}</span>
      <strong>{now.toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' })}</strong>
    </time>
  </div>;
}

function InvoicePages({ lines, currency, total, overview }) {
  const list = useRef(null);
  const [pageSize, setPageSize] = useState(3);
  const [page, setPage] = useState(0);
  const [detailKey, setDetailKey] = useState(null);
  useLayoutEffect(() => {
    const measure = () => {
      const height = list.current?.clientHeight;
      if (!height) return;
      const rowHeight = parseFloat(getComputedStyle(list.current).getPropertyValue('--cd-row-height')) || 90;
      setPageSize(Math.max(1, Math.floor((height + 8) / (rowHeight + 8))));
    };
    measure();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    if (list.current) observer?.observe(list.current);
    window.addEventListener('resize', measure);
    return () => { observer?.disconnect(); window.removeEventListener('resize', measure); };
  }, []);
  const detail = lines.find((line) => line.key === detailKey);
  const pages = Math.max(1, Math.ceil(lines.length / pageSize));
  const current = Math.min(page, pages - 1);
  return <section className={`cd-invoices ${detail ? 'is-detail' : ''}`} aria-labelledby="cd-invoices-title">
    <div className="cd-section-heading"><h2 id="cd-invoices-title">{detail ? 'Factuurdetails' : 'Financieel overzicht'}</h2><Wallet size={25} aria-hidden="true" /></div>
    {!detail && <div className="cd-invoice-total"><span>{overview ? 'Totaal openstaand' : 'Geselecteerd bedrag'}</span><strong>{fmtMoney(total, currency)}</strong></div>}
    <div className="cd-invoice-caption"><strong>Per factuur</strong><span>Oudste eerst · {lines.length} posten</span></div>
    <div ref={list} className={`cd-invoice-list ${detail ? 'has-detail' : ''}`} style={{ '--cd-page-size': pageSize }}>
      {(detail ? [detail] : lines.slice(current * pageSize, (current + 1) * pageSize)).map((line) => {
        const status = LINE_STATUS[line.status] || LINE_STATUS.due;
        const StatusIcon = status.Icon;
        return <article key={line.key} className={`cd-invoice cd-invoice-${line.status || 'due'} ${line.selected ? 'is-selected' : ''}`}>
          <button type="button" className="cd-invoice-open" onClick={() => setDetailKey(line.key)}
            aria-label={`Details ${line.label}${line.selected ? ', geselecteerd' : ''}`}>
            <span className="cd-invoice-icon"><House size={26} aria-hidden="true" /></span>
            <span className="cd-invoice-description"><strong className="cd-invoice-title">{line.label}</strong>
              <span className="cd-invoice-status"><StatusIcon size={14} aria-hidden="true" />{status.label}
                {line.selected && <><Check size={14} aria-hidden="true" />Geselecteerd</>}
              </span>
              {line.due_date && <span className="cd-invoice-date">
                {line.status === 'overdue' ? 'Vervallen op' : 'Vervalt op'} {DATE_FORMAT.format(new Date(`${line.due_date}T12:00:00`))}
              </span>}
            </span>
            <strong className="cd-invoice-amount">{fmtMoney(line.amount, currency)}</strong>
            {!detail && <ChevronRight className="cd-invoice-end" size={20} aria-hidden="true" />}
          </button>
        </article>;
      })}
      {!lines.length && <div className="cd-empty"><FileText size={28} aria-hidden="true" />Geen factuurregels om weer te geven.</div>}
    </div>
    <nav className="cd-pagination" aria-label="Factuurpagina's">
      {detail ? <button type="button" onClick={() => setDetailKey(null)}><ChevronLeft size={20} aria-hidden="true" />Terug naar facturen</button> : <>
        <button type="button" aria-label="Vorige facturen" disabled={current === 0} onClick={() => setPage(current - 1)}><ChevronLeft size={20} aria-hidden="true" />Vorige</button>
        <span aria-live="polite">Pagina {current + 1} van {pages}</span>
        <button type="button" aria-label="Volgende facturen" disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}>Volgende<ChevronRight size={20} aria-hidden="true" /></button>
      </>}
    </nav>
  </section>;
}

function PaymentError({ message }) {
  const [page, setPage] = useState(0);
  const [compact, setCompact] = useState(() => window.innerHeight < 500);
  useEffect(() => {
    const resize = () => setCompact(window.innerHeight < 500);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  const size = compact ? 160 : 320;
  const parts = message.match(new RegExp(`[\\s\\S]{1,${size}}(?:\\s|$)|[\\s\\S]{1,${size}}`, 'g')) || [''];
  const current = Math.min(page, parts.length - 1);
  return <div className="cd-payment-message cd-payment-error-message" role="alert">
    <Info size={42} aria-hidden="true" /><h2>Controleer uw betaling bij de kassa</h2>
    <p>{parts[current]}</p><strong>Heeft u al betaald? Betaal niet opnieuw.</strong>
    {parts.length > 1 && <nav className="cd-message-pages" aria-label="Betaalmelding">
      <button type="button" aria-label="Vorig deel van betaalmelding" disabled={current === 0} onClick={() => setPage(current - 1)}><ChevronLeft size={20} aria-hidden="true" /></button>
      <span>{current + 1} / {parts.length}</span>
      <button type="button" aria-label="Volgend deel van betaalmelding" disabled={current + 1 >= parts.length} onClick={() => setPage(current + 1)}><ChevronRight size={20} aria-hidden="true" /></button>
    </nav>}
  </div>;
}

function CustomerUni5PayQr({ payment, amount, currency, onClose }) {
  const dialog = useRef(null);
  const close = useRef(null);
  useEffect(() => {
    const previousFocus = document.activeElement;
    close.current?.focus();
    const keydown = (event) => {
      if (event.key === 'Escape') { event.preventDefault(); onClose(); }
      if (event.key !== 'Tab') return;
      const controls = [...dialog.current.querySelectorAll('button:not(:disabled), a[href]')];
      const first = controls[0];
      const last = controls[controls.length - 1];
      if ((event.shiftKey && document.activeElement === first) || (!event.shiftKey && document.activeElement === last)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    };
    document.addEventListener('keydown', keydown);
    return () => {
      document.removeEventListener('keydown', keydown);
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [onClose]);
  return <section className="cd-uni5pay-overlay">
      <div className="cd-uni5pay-dialog" ref={dialog} role="dialog" aria-modal="true" aria-label="Uni5Pay+ QR-code">
        <button type="button" className="cd-uni5pay-close" aria-label="Betaalvenster sluiten en facturen bekijken"
          ref={close} onClick={onClose}><X size={22} aria-hidden="true" /></button>
        <Uni5PayQrCard qrImage={payment.qr_image} mode={payment.mode} compact fullscreenMobile loading={payment.kind === 'loading'}>
          <div className="cd-uni5pay-caption">
            <p className="cd-uni5pay-amount">Betaal {fmtMoney(amount, currency)}</p>
            <p>{payment.kind === 'loading' ? 'QR-code wordt opgehaald.' : 'Scan met de Uni5Pay-app.'}</p>
            {payment.message && <p>{payment.message}</p>}
            {(payment.deep_link || payment.url) && <div className="cd-uni5pay-links">
              {payment.deep_link && <a href={payment.deep_link}>Open in Uni5Pay+</a>}
              {payment.url && <a href={payment.url} target="_blank" rel="noopener noreferrer">Betaalpagina openen</a>}
            </div>}
          </div>
        </Uni5PayQrCard>
      </div>
    </section>;
}

function DisplayPayment({ payment, amount, currency, onShowInvoices, active }) {
  if (payment.method === 'uni5pay_qr' && (payment.kind === 'loading' || (payment.kind === 'qr' && payment.qr_image))) {
    return active ? <CustomerUni5PayQr payment={payment} amount={amount} currency={currency} onClose={onShowInvoices} /> : null;
  }
  const qr = payment.kind === 'qr' ? payment.qr_image : payment.kind === 'link' ? payment.url : null;
  const unavailable = (['qr', 'link'].includes(payment.kind) && !qr)
    || (payment.kind === 'card' && (!payment.publishable_key || !payment.client_secret));
  return <section className={`cd-payment cd-payment-kind-${payment.kind}`} aria-label="Online betalen">
    <div className="cd-payment-heading"><strong>{CUSTOMER_METHOD_LABELS[payment.method]}</strong>
      {payment.mode === 'test' && <span className="cd-test-mode">Testmodus</span>}
    </div>
    {payment.kind === 'loading' && <div className="cd-payment-message" role="status"><Clock3 size={42} aria-hidden="true" /><h2>Betaling voorbereiden...</h2><p>Een ogenblik geduld.</p></div>}
    {unavailable && <div className="cd-payment-message" role="alert"><Info size={42} aria-hidden="true" />
      <h2>Betaalscherm nog niet beschikbaar</h2><p>Wacht op de kassamedewerker; betaal niet opnieuw.</p></div>}
    {qr && <div className="cd-qr-slot"><div className="cd-qr-paper">
      {payment.kind === 'qr' ? <img src={payment.qr_image} alt="Uni5Pay QR-code" data-testid="uni5pay-qr" />
        : <QRCodeSVG value={payment.url} size={320} marginSize={4} title="QR-code naar uw beveiligde betaalpagina" />}
    </div></div>}
    {payment.kind === 'card' && payment.publishable_key && payment.client_secret && <div className="cd-stripe-form">
      <StripePayElements key={payment.client_secret} publishableKey={payment.publishable_key} clientSecret={payment.client_secret}
        amountLabel={payment.amount_label || fmtMoney(amount, currency)} returnUrl={window.location.href} onPaid={() => {}} />
    </div>}
    {payment.kind === 'error' && <PaymentError key={payment.message} message={payment.message || 'Wacht op de kassamedewerker.'} />}
    {qr && <div className="cd-scan-caption"><h2>Scan om direct te betalen</h2>
      <p>{payment.kind === 'qr' ? 'Open Uni5Pay+ en scan deze QR-code.' : 'Scan met de camera van uw telefoon.'}</p>
      {payment.message && <p>{payment.message}</p>}
    </div>}
  </section>;
}

function credentials() {
  const url = new URL(window.location.href);
  const isFixedAddress = url.pathname.replace(/\/+$/, '') === '/klantenscherm';
  try {
    const id = url.searchParams.get('display') || (isFixedAddress ? localStorage.getItem(ACTIVE_DISPLAY_KEY) : '') || '';
    if (!/^[a-f0-9]{32}$/.test(id)) return null;
    const supplied = new URLSearchParams(url.hash.slice(1)).get('token');
    const key = `customer_display_token_${id}`;
    if (supplied) {
      localStorage.setItem(key, supplied);
      url.hash = '';
      window.history.replaceState(window.history.state, '', url.href);
    }
    const token = supplied || localStorage.getItem(key) || sessionStorage.getItem(key);
    if (token) {
      localStorage.setItem(key, token);
      sessionStorage.removeItem(key);
    }
    return token ? { id, token } : null;
  } catch (error) {
    console.error('[customer-display] Koppeling bewaren mislukt:', error);
    throw new Error('Sta browseropslag toe om dit klantenscherm veilig te koppelen.');
  }
}

export default function CustomerDisplay() {
  const [access, setAccess] = useState(() => {
    try { return { pair: credentials() }; } catch (error) { return { error: error.message }; }
  });
  const [data, setData] = useState(null);
  const [error, setError] = useState(access.error || '');
  const [busy, setBusy] = useState(false);
  const [chosenRevision, setChosenRevision] = useState(null);
  const [showInvoices, setShowInvoices] = useState(false);
  const showInvoiceDetails = useCallback(() => setShowInvoices(true), []);
  useEffect(() => { window.__hidePwaSplash?.(); }, []);
  useEffect(() => {
    if (!access.pair) return undefined;
    let active = true;
    let timer;
    let controller;
    const poll = async () => {
      controller = new AbortController();
      try {
        const next = await customerDisplayRequest(access.pair.id, access.pair.token, '', { signal: controller.signal });
        if (!active) return;
        setData(next); setError('');
      } catch (failure) {
        if (!active) return;
        setData(null);
        setError('Verbinding met de kassa onderbroken. Wacht op de medewerker; betaal niet opnieuw.');
        console.warn('[customer-display] Ophalen mislukt:', failure.message);
      }
      if (active) timer = setTimeout(poll, 500);
    };
    const hidePrivateData = () => { if (document.visibilityState === 'hidden') setData(null); };
    document.addEventListener('visibilitychange', hidePrivateData);
    poll();
    return () => { active = false; clearTimeout(timer); controller?.abort(); document.removeEventListener('visibilitychange', hidePrivateData); };
  }, [access.pair]);
  const state = data?.connected ? data.state : null;
  const payment = state?.payment;
  useEffect(() => setShowInvoices(false), [state?.stage, state?.tenant_name, state?.apartment, payment?.kind]);
  const choose = async (method) => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      await customerDisplayRequest(access.pair.id, access.pair.token, '/method', {
        method: 'POST', body: JSON.stringify({ revision: state.revision, method }),
      });
      setChosenRevision(state.revision);
    } catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  };
  const idle = !state || state.stage === 'idle';
  const company = data?.company_name || 'Uw verhuurbedrijf';
  const paid = state?.stage === 'receipt';
  const lines = [...(state?.lines || [])].sort((a, b) =>
    (a.due_date || '9999-12-31').localeCompare(b.due_date || '9999-12-31'));
  const itemCount = lines.filter((line) => line.amount > 0 && (state?.stage === 'overview'
    ? line.status !== 'future' : line.selected)).length;
  const invoiceView = !idle && !paid && (showInvoices || (!payment && state.stage !== 'method'));
  const canToggleInvoices = !idle && !paid && (Boolean(payment) || state.stage === 'method');
  const cardView = payment?.kind === 'card' && !showInvoices;
  const methodView = state?.stage === 'method' && !payment && !showInvoices;
  if (!access.pair && window.location.pathname.replace(/\/+$/, '') === '/klantenscherm') {
    return <CustomerDisplaySetup initialError={access.error} onPaired={(pair) => {
      setError('');
      setAccess({ pair });
    }} />;
  }
  return <main className={`customer-display ${cardView ? 'is-card-payment' : ''} ${methodView ? 'is-method-selection' : ''} ${payment?.kind === 'error' && !showInvoices ? 'is-error-payment' : ''}`} data-testid="customer-display">
    <header className="cd-header">
      <div className="cd-brand"><span className="cd-brand-mark"><House className="cd-brand-icon" size={26} strokeWidth={2.4} aria-hidden="true" /></span>
        <div><span className="cd-brand-label">Klantenscherm</span><h1>{company}</h1></div>
      </div>
      <DisplayClock />
    </header>
    <section className="cd-content" aria-label="Klantenscherm">
      {!idle && <div className="cd-tenant-heading"><div className="cd-tenant-identity">
        <div><strong>{state.tenant_name}</strong><span>Appt. {state.apartment}</span></div>
      </div>
        <b className="cd-card-amount">{fmtMoney(state.total, state.currency)}</b>
      </div>}
      {idle ? <div className="cd-welcome">
        <div className="cd-welcome-icon"><House size={72} strokeWidth={1.5} aria-hidden="true" /></div>
        <span className="cd-eyebrow">Fijn dat u er bent</span>
        <h2>Welkom bij {company}</h2>
        <p>{!access.pair ? 'Koppel dit scherm via Snel toevoegen → Klantenscherm op de kassa.' : 'De kassamedewerker helpt u zo verder.'}</p>
        <div className="cd-welcome-security"><ShieldCheck size={18} aria-hidden="true" />Persoonlijke service. Veilig geregeld.</div>
      </div> : <div className="cd-layout">
        <div className={`cd-workspace ${invoiceView ? 'is-invoice-view' : ''}`}>
          <section className={`cd-amount-card ${paid ? 'is-paid' : ''}`} aria-label={paid ? 'Betaald bedrag' : 'Te betalen bedrag'}>
            <div className="cd-amount-icon">{paid ? <CheckCircle2 size={35} aria-hidden="true" /> : <Wallet size={35} aria-hidden="true" />}</div>
            <div className="cd-amount-heading"><h2>{paid ? 'Betaald' : 'Te betalen'}</h2>
              <span className="cd-amount-status">{paid ? <CheckCircle2 size={19} aria-hidden="true" /> : <Clock3 size={19} aria-hidden="true" />}
                {paid ? 'Ontvangen' : state.total > 0 ? 'Openstaand' : 'Geen saldo'}
              </span>
            </div>
            <p className="cd-amount">{fmtMoney(state.total, state.currency)}</p>
            <p className="cd-amount-subtitle">{paid ? 'Uw betaling is verwerkt' : itemCount
              ? `${itemCount} ${state.stage === 'overview' ? 'openstaande' : 'geselecteerde'} ${itemCount === 1 ? 'post' : 'posten'}`
              : 'Uw financieel overzicht'}</p>
            <p className="cd-amount-help">{paid ? 'Bedankt voor uw betaling.' : state.total > 0 ? 'U heeft een openstaand bedrag.' : 'Er staat geen bedrag open.'}</p>
            <div className="cd-amount-security"><ShieldCheck size={18} aria-hidden="true" />Veilig betalen bij {company}</div>
          </section>
        <div className="cd-stage">
        {paid ? <div role="status" className="cd-receipt">
          <CheckCircle2 size={56} aria-hidden="true" /><div><h2>Betaling ontvangen</h2><p>Uw betaling is verwerkt. Bedankt!</p>
            {state.receipt_number && <p className="cd-receipt-number">Kwitantie {state.receipt_number}</p>}
          </div>
        </div> : <>
          {invoiceView && <InvoicePages key={`${state.tenant_name}:${state.apartment}`} lines={lines} currency={state.currency} total={state.total} overview={state.stage === 'overview'} />}
          {methodView && <section className="cd-methods" aria-labelledby="cd-methods-title">
            <div className="cd-method-heading">
              <h2 id="cd-methods-title">Hoe wilt u betalen?</h2>
              <span className="cd-method-amount" aria-label="Te betalen bedrag">{fmtMoney(state.total, state.currency)}</span>
            </div>
            <div className="cd-method-grid">{state.methods.map((method) => {
              const MethodIcon = METHOD_ICONS[method] || CreditCard;
              return <button key={method} type="button" onClick={() => choose(method)}
                disabled={busy || data.choosing || chosenRevision === state.revision} data-testid={`customer-method-${method}`}>
                <span className="cd-method-icon"><MethodIcon size={23} aria-hidden="true" /></span>
                <span className="cd-method-label"><strong>{CUSTOMER_METHOD_LABELS[method]}</strong><small>{METHOD_DESCRIPTIONS[method]}</small></span>
                <ChevronRight className="cd-method-arrow" size={18} aria-hidden="true" />
              </button>;
            })}</div>
            {(busy || data.choosing || chosenRevision === state.revision) && <p role="status">Uw keuze wordt naar de kassa gestuurd...</p>}
          </section>}
          {payment && <div className="cd-payment-host" hidden={showInvoices}><DisplayPayment payment={payment} amount={state.total} currency={state.currency} onShowInvoices={showInvoiceDetails} active={!showInvoices} /></div>}
        </>}
        </div>
        </div>
        </div>}
          {!idle && !paid && <div role="status" className="cd-notice"><span className="cd-notice-icon"><Info size={20} aria-hidden="true" /></span>
            <div><strong>{showInvoices && payment ? 'Betaalvenster verborgen. Uw betaalverzoek blijft actief.'
              : state.stage === 'confirm' ? 'Wacht op de bevestiging van de kassamedewerker.'
              : state.stage === 'pay' ? 'U ziet live welke facturen en welk bedrag de medewerker selecteert.'
                : payment ? 'Volg de betaalinstructies op dit scherm.' : state.stage === 'method' ? 'Kies uw betaalmethode op dit scherm.'
                  : 'De kassamedewerker helpt u zo verder.'}</strong><p>Dit is nog geen betaalbewijs.</p></div>
            <span className="cd-thanks">Bedankt voor uw vertrouwen in {company}.</span>
          </div>
          }
      {error && <p role="alert" className="cd-error">{error}</p>}
      {error && access.pair && window.location.pathname.replace(/\/+$/, '') === '/klantenscherm' &&
        <button type="button" className="cd-repair" onClick={() => {
          localStorage.removeItem(ACTIVE_DISPLAY_KEY);
          localStorage.removeItem(`customer_display_token_${access.pair.id}`);
          setData(null);
          setError('');
          setAccess({ pair: null });
        }}>Klantenscherm opnieuw koppelen</button>}
    </section>
    <footer className="cd-footer"><div className="cd-connection"><span className={`cd-connection-dot ${data?.connected ? 'is-connected' : ''}`} aria-hidden="true" />
        <span><strong>{data?.name || 'Klantenscherm'}</strong> · {data?.connected ? 'Verbonden' : 'Wachten op kassa'}</span></div>
      {canToggleInvoices && <nav className="cd-actions" aria-label="Klantenschermnavigatie"><button type="button" onClick={() => setShowInvoices(!showInvoices)}>
        {showInvoices ? <QrCode size={21} aria-hidden="true" /> : <FileText size={21} aria-hidden="true" />}
        {showInvoices ? 'Terug naar betalen' : 'Facturen bekijken'}<ChevronRight size={20} aria-hidden="true" />
      </button>
        {payment?.kind === 'link' && payment.url && !showInvoices && <a className="cd-payment-link" href={payment.url} target="_blank" rel="noopener noreferrer">
          Betaalpagina openen<ChevronRight size={19} aria-hidden="true" />
        </a>}
      </nav>}
      <span className="cd-footer-company">{company}</span></footer>
  </main>;
}
