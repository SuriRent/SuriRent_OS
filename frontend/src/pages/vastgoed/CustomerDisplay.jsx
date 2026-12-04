import { useEffect, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import {
  ArrowDownUp, Banknote, Building2, CalendarDays, Check, CheckCircle2, ChevronRight,
  Clock3, Coins, CreditCard, FileText, House, Info, QrCode, ShieldCheck, Smartphone, UserRound,
} from 'lucide-react';
import { fmtMoney } from '../../lib/api';
import { CUSTOMER_METHOD_LABELS, customerDisplayRequest } from '../../lib/customer-display';
import Uni5PayQrCard from '../../components/Uni5PayQrCard';
import { StripePayElements } from '../../components/StripePayElements';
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

function PropertyPhoto({ src, apartment }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);
  const url = src?.startsWith('/') ? `${process.env.REACT_APP_BACKEND_URL || ''}${src}` : src;
  return <div className="cd-property-photo">
    {url && !failed
      ? <img src={url} alt={`Object ${apartment}`} onError={() => setFailed(true)} referrerPolicy="no-referrer" />
      : <div className="cd-property-placeholder"><Building2 size={100} strokeWidth={1.2} aria-hidden="true" /><span>Uw woning, onze zorg</span></div>}
    <span className="cd-property-label"><House size={17} aria-hidden="true" />{apartment}</span>
  </div>;
}

function credentials() {
  const url = new URL(window.location.href);
  const id = url.searchParams.get('display') || '';
  if (!/^[a-f0-9]{32}$/.test(id)) return null;
  const supplied = new URLSearchParams(url.hash.slice(1)).get('token');
  const key = `customer_display_token_${id}`;
  try {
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
  const [access] = useState(() => {
    try { return { pair: credentials() }; } catch (error) { return { error: error.message }; }
  });
  const [data, setData] = useState(null);
  const [error, setError] = useState(access.error || '');
  const [busy, setBusy] = useState(false);
  const [chosenRevision, setChosenRevision] = useState(null);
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
  return <main className="customer-display" data-testid="customer-display">
    <header className="cd-header">
      <div className="cd-brand"><House className="cd-brand-icon" size={51} strokeWidth={2.8} aria-hidden="true" />
        <div><h1>{company}</h1><span>Huren · Verhuren · Beheren</span></div>
      </div>
      <div className="cd-header-caption"><strong>Klantenscherm</strong><span>Samen bouwen aan beter wonen.</span></div>
      <div className="cd-connection"><span className={`cd-connection-dot ${data?.connected ? 'is-connected' : ''}`} aria-hidden="true" />
        <span><strong>{data?.name || 'Klantenscherm'}</strong> · {data?.connected ? 'Verbonden' : 'Wachten op kassa'}</span>
      </div>
      <DisplayClock />
      <House className="cd-header-watermark" aria-hidden="true" />
    </header>
    <section className="cd-content">
      {idle ? <div className="cd-welcome">
        <div className="cd-welcome-icon"><House size={72} strokeWidth={1.5} aria-hidden="true" /></div>
        <span className="cd-eyebrow">Fijn dat u er bent</span>
        <h2>Welkom bij {company}</h2>
        <p>{!access.pair ? 'Koppel dit scherm via Snel toevoegen → Klantenscherm op de kassa.' : 'De kassamedewerker helpt u zo verder.'}</p>
        <div className="cd-welcome-security"><ShieldCheck size={18} aria-hidden="true" />Persoonlijke service. Veilig geregeld.</div>
      </div> : <>
        <div className="cd-summary">
          <section className="cd-tenant-card" aria-label="Uw financieel overzicht">
            <div className="cd-tenant-info"><span className="cd-eyebrow">Klant</span>
              <h2>{state.tenant_name}</h2><p className="cd-apartment">Appartement {state.apartment}</p>
              <div className="cd-tenant-details">
                <div><span className="cd-detail-icon"><House aria-hidden="true" /></span><span><small>Object</small><strong>{state.apartment}</strong></span></div>
                <div><span className="cd-detail-icon"><UserRound aria-hidden="true" /></span><span><small>Overzicht</small><strong>Persoonlijk</strong></span></div>
                <div><span className="cd-detail-icon"><FileText aria-hidden="true" /></span><span><small>Facturen</small><strong>{lines.length} {lines.length === 1 ? 'post' : 'posten'}</strong></span></div>
              </div>
            </div>
            <PropertyPhoto src={state.apartment_photo} apartment={state.apartment} />
          </section>
          <section className={`cd-amount-card ${paid ? 'is-paid' : ''}`} aria-label={paid ? 'Betaald bedrag' : 'Te betalen bedrag'}>
            <div className="cd-amount-heading"><h2>{paid ? 'Betaald' : state.stage === 'overview' ? 'Totaal openstaand' : 'Te betalen'}</h2>
              <span className="cd-amount-status">{paid ? <CheckCircle2 size={19} aria-hidden="true" /> : <Clock3 size={19} aria-hidden="true" />}
                {paid ? 'Ontvangen' : state.total > 0 ? 'Openstaand' : 'Geen saldo'}
              </span>
            </div>
            <p className="cd-amount">{fmtMoney(state.total, state.currency)}</p>
            <p className="cd-amount-subtitle">{paid ? 'Uw betaling is verwerkt' : itemCount
              ? `${itemCount} ${state.stage === 'overview' ? 'openstaande' : 'geselecteerde'} ${itemCount === 1 ? 'post' : 'posten'}`
              : 'Uw financieel overzicht'}</p>
            <div className="cd-amount-divider" />
            <p className="cd-amount-note"><Coins size={25} aria-hidden="true" />{paid ? 'Bedankt voor uw betaling.' : 'Houd uw gegevens bij de hand voor een snelle afhandeling.'}</p>
            <House className="cd-amount-watermark" aria-hidden="true" />
          </section>
        </div>
        {paid ? <div role="status" className="cd-receipt">
          <CheckCircle2 size={56} aria-hidden="true" /><div><h2>Betaling ontvangen</h2><p>Uw betaling is verwerkt. Bedankt!</p>
            {state.receipt_number && <p className="cd-receipt-number">Kwitantie {state.receipt_number}</p>}
          </div>
        </div> : <>
          {!payment && <section className="cd-invoices" aria-labelledby="cd-invoices-title">
            <div className="cd-section-heading"><h2 id="cd-invoices-title">Huurfacturen</h2>
              <span><ArrowDownUp size={18} aria-hidden="true" />Oudste eerst</span></div>
            <div className="cd-invoice-list">{lines.map((line) => {
              const status = LINE_STATUS[line.status] || LINE_STATUS.due;
              const StatusIcon = status.Icon;
              return <article key={line.key} className={`cd-invoice cd-invoice-${line.status || 'due'} ${line.selected ? 'is-selected' : ''}`} aria-label={`${line.label}${line.selected ? ', geselecteerd' : ''}`}>
                <span className="cd-invoice-icon"><House size={32} aria-hidden="true" /></span>
                <div className="cd-invoice-description"><div className="cd-invoice-title"><h3>{line.label}</h3>
                  <span className="cd-invoice-status"><StatusIcon size={17} aria-hidden="true" />{status.label}</span>
                  {line.selected && <span className="cd-selected"><Check size={15} aria-hidden="true" />Geselecteerd</span>}
                </div>
                  {line.due_date && <p className="cd-invoice-date"><CalendarDays size={20} aria-hidden="true" />
                    {line.status === 'overdue' ? 'Vervallen op' : 'Vervalt op'} {DATE_FORMAT.format(new Date(`${line.due_date}T12:00:00`))}
                  </p>}
                </div>
                <strong className="cd-invoice-amount">{fmtMoney(line.amount, state.currency)}</strong>
                {line.selected ? <CheckCircle2 className="cd-invoice-end is-selected" size={24} aria-hidden="true" />
                  : <ChevronRight className="cd-invoice-end" size={24} aria-hidden="true" />}
              </article>;
            })}</div>
            {!lines.length && <div className="cd-empty"><FileText size={28} aria-hidden="true" />Geen factuurregels om weer te geven.</div>}
          </section>}
          {state.stage === 'method' && !payment && <section className="cd-methods" aria-labelledby="cd-methods-title">
            <h2 id="cd-methods-title">Hoe wilt u betalen?</h2><p>Kies hieronder uw betaalmethode.</p>
            <div className="cd-method-grid">{state.methods.map((method) => {
              const MethodIcon = METHOD_ICONS[method] || CreditCard;
              return <button key={method} type="button" onClick={() => choose(method)}
                disabled={busy || data.choosing || chosenRevision === state.revision} data-testid={`customer-method-${method}`}>
                <MethodIcon size={31} aria-hidden="true" /><span>{CUSTOMER_METHOD_LABELS[method]}</span><ChevronRight size={20} aria-hidden="true" />
              </button>;
            })}</div>
            {(busy || data.choosing || chosenRevision === state.revision) && <p role="status">Uw keuze wordt naar de kassa gestuurd...</p>}
          </section>}
          {payment && <section className="cd-payment" aria-label="Online betalen">
            {payment.kind === 'loading' && <p role="status" className="py-12 text-center font-bold">Betaling voorbereiden...</p>}
            {payment.kind === 'qr' && payment.qr_image && <Uni5PayQrCard qrImage={payment.qr_image} mode={payment.mode} />}
            {payment.kind !== 'qr' && payment.mode === 'test' && <p className="mb-3 text-center text-xs font-bold uppercase text-amber-700">Testmodus</p>}
            {payment.url && <>
              {payment.method === 'mope' && <div className="my-4 flex justify-center"><QRCodeSVG value={payment.url} size={240} /></div>}
              <a href={payment.url} target="_blank" rel="noopener noreferrer"
                className="my-4 flex min-h-14 items-center justify-center rounded-xl bg-orange-500 px-4 font-black text-white">
                Open {CUSTOMER_METHOD_LABELS[payment.method]} betaalpagina
              </a>
            </>}
            {payment.kind === 'card' && payment.publishable_key && payment.client_secret && <StripePayElements
              key={payment.client_secret} publishableKey={payment.publishable_key} clientSecret={payment.client_secret}
              amountLabel={payment.amount_label} returnUrl={window.location.href} onPaid={() => {}} />}
            {payment.message && <p role={payment.kind === 'error' ? 'alert' : 'status'} className="mt-4 text-center text-sm text-slate-600">{payment.message}</p>}
            {payment.kind === 'error' && <p className="mt-3 text-center text-sm font-bold text-red-700">Heeft u al betaald? Betaal niet opnieuw en meld dit aan de kassamedewerker.</p>}
            {payment.kind !== 'error' && <p className="mt-4 text-center text-sm text-slate-500">De kassa controleert uw betaling automatisch. Sluit dit scherm niet tijdens het betalen.</p>}
          </section>}
          <div role="status" className="cd-notice"><span className="cd-notice-icon"><Info size={26} aria-hidden="true" /></span>
            <div><strong>{state.stage === 'confirm' ? 'Wacht op de bevestiging van de kassamedewerker.'
              : state.stage === 'pay' ? 'U ziet live welke facturen en welk bedrag de medewerker selecteert.'
                : payment ? 'Volg de betaalinstructies op dit scherm.' : state.stage === 'method' ? 'Kies uw betaalmethode op dit scherm.'
                  : 'De kassamedewerker helpt u zo verder.'}</strong><p>Dit is nog geen betaalbewijs.</p></div>
            <span className="cd-thanks">Bedankt voor uw vertrouwen in {company}.</span>
          </div>
        </>}
      </>}
      {error && <p role="alert" className="cd-error">{error}</p>}
    </section>
    <footer className="cd-footer"><div><House size={24} aria-hidden="true" /><strong>{company}</strong></div>
      <span>Huren · Verhuren · Beheren</span><i aria-hidden="true" /></footer>
  </main>;
}
