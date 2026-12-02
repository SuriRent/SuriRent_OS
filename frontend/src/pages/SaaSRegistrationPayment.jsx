import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import {
  AlertCircle, ArrowLeft, ArrowRight, BadgeCheck, Check, CheckCircle2,
  CreditCard, FileText, Landmark, Loader2, LockKeyhole, QrCode, ShieldCheck, Wallet, Zap,
} from 'lucide-react';
import { api, formatError } from '../lib/api';
import { REGISTRATION_PAYMENT_OPTIONS, registrationCheckoutPath, registrationPaymentEnabled } from '../lib/registration-payment';
import { CheckoutBrandHeader } from '../components/CheckoutBrandHeader';

const OPTION_DETAILS = {
  'uni5pay-link': { title: 'Uni5Pay Betaallink', description: 'Direct online betalen via Uni5Pay' },
  'uni5pay-qr': { title: 'Uni5Pay QR Code', description: 'Scan de QR-code met je banking app' },
  'stripe-card': { title: 'Creditcard', description: 'Betaal veilig met Visa, Mastercard of Amex' },
  'stripe-ideal': { title: 'iDEAL', description: 'Betaal eenvoudig via je Nederlandse bank' },
  'bank-bank': { title: 'Bankoverschrijving', description: 'Maak het bedrag over vanaf je bankrekening' },
};

const OPTION_ICONS = {
  'uni5pay-link': Wallet,
  'uni5pay-qr': QrCode,
  'stripe-card': CreditCard,
  'stripe-ideal': Landmark,
  'bank-bank': Landmark,
};

function money(amount, currency = 'SRD') {
  const value = Number(amount || 0);
  return `${currency} ${value.toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function intervalLabel(interval) {
  if (interval === 'year') return 'jaar';
  if (interval === 'quarter') return 'kwartaal';
  if (interval === 'lifetime') return 'eenmalig';
  return 'maand';
}

function Progress() {
  const steps = [
    { title: 'Registratie', subtitle: 'Account aangemaakt', state: 'complete' },
    { title: 'Betaling', subtitle: 'Kies je betaalmethode', state: 'current' },
    { title: 'Activatie', subtitle: 'Je abonnement wordt geactiveerd', state: 'upcoming' },
  ];
  return (
    <ol className="grid grid-cols-3 gap-2 sm:gap-4" aria-label="Registratievoortgang" data-testid="registration-payment-progress">
      {steps.map((step, index) => (
        <li key={step.title} className="relative flex min-w-0 items-start gap-2 sm:gap-3">
          {index < steps.length - 1 && <span className={`absolute left-9 right-0 top-4 hidden h-px sm:block ${index === 0 ? 'bg-[#FF5C00]' : 'bg-slate-200'}`} />}
          <span className={`relative z-10 flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-sm font-black sm:h-9 sm:w-9 ${
            step.state === 'upcoming' ? 'bg-slate-200 text-slate-500' : 'bg-[#FF5C00] text-white'
          }`}>
            {step.state === 'complete' ? <Check className="h-4 w-4" strokeWidth={3} /> : index + 1}
          </span>
          <span className="relative z-10 min-w-0 bg-[#F4F6F9] pr-1 sm:pr-3">
            <span className={`block truncate text-xs font-extrabold sm:text-sm ${step.state === 'upcoming' ? 'text-slate-500' : 'text-slate-900'}`}>{step.title}</span>
            <span className="mt-0.5 block text-[10px] leading-tight text-slate-500 sm:text-xs">{step.subtitle}</span>
          </span>
        </li>
      ))}
    </ol>
  );
}

function CardBrands() {
  return (
    <span className="flex items-center gap-1.5" aria-label="Visa, Mastercard en American Express">
      <span className="text-sm font-black italic text-[#1434CB]">VISA</span>
      <span className="relative flex h-5 w-8 items-center">
        <span className="absolute left-0 h-5 w-5 rounded-full bg-[#EB001B]" />
        <span className="absolute right-0 h-5 w-5 rounded-full bg-[#F79E1B]/95 mix-blend-multiply" />
      </span>
      <span className="rounded-sm bg-[#1472C4] px-1 py-0.5 text-[8px] font-black text-white">AMEX</span>
    </span>
  );
}

function PaymentOption({ option, selected, onSelect }) {
  const key = `${option.provider}-${option.method}`;
  const Icon = OPTION_ICONS[key] || CreditCard;
  const details = OPTION_DETAILS[key] || { title: option.label, description: '' };
  return (
    <button type="button" onClick={onSelect} aria-pressed={selected}
      data-testid={`registration-payment-${key}`}
      className={`relative grid min-h-[76px] w-full grid-cols-[48px,112px,minmax(0,1fr),20px] items-center gap-2 rounded-2xl border-2 px-3 py-3 text-left transition sm:min-h-[82px] sm:grid-cols-[54px,160px,minmax(0,1fr),24px] sm:gap-3 sm:px-5 ${
        selected ? 'border-[#FF5C00] bg-orange-50/60 shadow-sm' : 'border-slate-200 bg-white hover:border-orange-300'
      }`}>
      {selected && key === 'uni5pay-link' && (
        <span className="absolute -top-3 right-3 rounded-full bg-[#FF5C00] px-3 py-1 text-[10px] font-black text-white sm:right-6">Meest gekozen</span>
      )}
      <span className={`flex h-11 w-11 items-center justify-center rounded-xl ${selected ? 'bg-orange-100' : 'bg-slate-50'}`}>
        <Icon className={`h-6 w-6 ${key.startsWith('uni5pay') ? 'text-[#FF5C00]' : 'text-slate-800'}`} aria-hidden="true" />
      </span>
      <span className="flex min-w-0 items-center">
        {option.provider === 'uni5pay' ? (
          <img src="/payment-logos/uni5pay.webp" alt="Uni5Pay+" className="h-7 w-auto max-w-full object-contain" />
        ) : key === 'stripe-card' ? <CardBrands /> : key === 'stripe-ideal' ? (
          <span className="flex h-8 items-center rounded border-2 border-slate-900 px-1 text-sm font-black text-slate-900">
            <span className="mr-0.5">i</span><span className="rounded-r bg-[#E6005C] px-1 text-white">DEAL</span>
          </span>
        ) : <Landmark className="h-7 w-7 text-slate-800" aria-hidden="true" />}
      </span>
      <span className="min-w-0">
        <span className="block text-sm font-extrabold leading-tight text-slate-900 sm:text-base">{details.title}</span>
        <span className="mt-1 block text-[11px] leading-snug text-slate-600 sm:text-sm">{details.description}</span>
      </span>
      <ArrowRight className={`h-5 w-5 ${selected ? 'text-[#FF5C00]' : 'text-slate-400'}`} aria-hidden="true" />
    </button>
  );
}

function SubscriptionSummary({ billing, invoice }) {
  const plan = billing?.plan || {};
  const planName = plan.name || invoice?.plan || billing?.plan_id || 'Abonnement';
  const currency = (invoice?.currency || plan.currency || billing?.currency || 'SRD').toUpperCase();
  const amount = Number(invoice?.amount_due ?? invoice?.amount ?? plan.amount ?? billing?.monthly_amount ?? 0);
  const interval = intervalLabel(plan.interval);
  const features = Array.isArray(plan.features) ? plan.features.filter(Boolean) : [];
  return (
    <section className="rounded-2xl border border-orange-100 bg-gradient-to-br from-orange-50 to-[#FFF8F4] p-4 sm:rounded-3xl sm:p-6" data-testid="registration-payment-summary">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-[#FF8A3D] to-[#FF5C00] text-white shadow-sm sm:h-14 sm:w-14">
            <BadgeCheck className="h-7 w-7" />
          </span>
          <div className="min-w-0">
            <h2 className="font-black text-slate-900 sm:text-xl">{planName}</h2>
            {plan.description && <p className="mt-1 text-xs leading-relaxed text-slate-600 sm:text-sm">{plan.description}</p>}
          </div>
        </div>
        <div className="shrink-0 text-right">
          <p className="text-lg font-black text-[#FF5C00] sm:text-2xl">{money(amount, currency)}</p>
          <p className="text-xs text-slate-500">{interval === 'eenmalig' ? interval : `/ ${interval}`}</p>
        </div>
      </div>
      {features.length > 0 && (
        <ul className="mt-4 grid gap-2 sm:grid-cols-2">
          {features.map((feature) => (
            <li key={feature} className="flex items-start gap-2 text-xs text-slate-700 sm:text-sm">
              <Check className="mt-0.5 h-4 w-4 shrink-0 text-[#FF5C00]" strokeWidth={3} />{feature}
            </li>
          ))}
        </ul>
      )}
      <div className="mt-4 flex items-center justify-between border-t border-orange-200/70 pt-3 text-sm font-extrabold text-slate-900 sm:mt-5 sm:pt-4">
        <span>{interval === 'eenmalig' ? 'Totaal eenmalig' : `Totaal per ${interval}`}</span>
        <span>{money(amount, currency)}</span>
      </div>
    </section>
  );
}

export default function SaaSRegistrationPayment() {
  const { invoiceId } = useParams();
  const navigate = useNavigate();
  const [config, setConfig] = useState(null);
  const [billing, setBilling] = useState(null);
  const [invoice, setInvoice] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState('');
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    let active = true;
    Promise.all([
      api.get('/saas-stripe/public-config'),
      api.get('/saas-uni5pay/public-config'),
      api.get('/billing/bank-details'),
      api.get('/billing/me'),
      api.get('/billing/me/invoices'),
    ]).then(([stripe, uni5pay, bank, me, invoices]) => {
      if (!active) return;
      const currentBilling = me.data || {};
      const currentInvoice = (invoices.data || []).find((item) => item.id === invoiceId)
        || (currentBilling.pending_invoice?.id === invoiceId ? currentBilling.pending_invoice : null);
      setConfig({ stripe: stripe.data, uni5pay: uni5pay.data, bank: bank.data });
      setBilling(currentBilling);
      setInvoice(currentInvoice);
    }).catch((err) => {
      if (active) setError(formatError(err, 'Betaalgegevens konden niet worden geladen.'));
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [invoiceId]);

  const availableOptions = useMemo(() => config
    ? REGISTRATION_PAYMENT_OPTIONS.filter((option) =>
      registrationPaymentEnabled(config, option.provider, option.method))
    : [], [config]);

  useEffect(() => {
    if (!selected && availableOptions.length) {
      const preferred = availableOptions.find((option) => option.provider === 'uni5pay' && option.method === 'link')
        || availableOptions[0];
      setSelected(`${preferred.provider}-${preferred.method}`);
    }
  }, [availableOptions, selected]);

  const startPayment = () => {
    const option = availableOptions.find((item) => `${item.provider}-${item.method}` === selected);
    if (!option || starting) return;
    setStarting(true);
    const back = `/saas/registration-payment/${encodeURIComponent(invoiceId)}`;
    navigate(registrationCheckoutPath(invoiceId, option.provider, option.method, back));
  };

  const amount = invoice?.amount_due ?? invoice?.amount ?? billing?.plan?.amount ?? billing?.monthly_amount ?? 0;
  const currency = (invoice?.currency || billing?.plan?.currency || billing?.currency || 'SRD').toUpperCase();

  return (
    <main className="min-h-screen bg-[#F4F6F9] px-3 pb-5 pt-4 sm:px-6 sm:pt-6" style={{ paddingTop: 'max(env(safe-area-inset-top), 16px)' }}>
      <div className="mx-auto max-w-[1360px]">
        <header className="mb-4 flex items-center justify-between gap-3 sm:mb-6">
          <CheckoutBrandHeader testid="registration-payment-brand" light />
          <button type="button" onClick={() => navigate(-1)} data-testid="registration-payment-back"
            className="inline-flex shrink-0 items-center gap-2 rounded-xl bg-white px-3 py-2 text-sm font-bold text-slate-800 shadow-sm sm:px-4">
            <ArrowLeft className="h-4 w-4" /> Terug
          </button>
        </header>

        <section className="rounded-2xl border border-slate-200 bg-white p-3 shadow-sm sm:rounded-3xl sm:p-6 lg:p-8">
          <div className="mx-auto mb-5 max-w-3xl rounded-xl bg-[#F4F6F9] p-3 sm:mb-7 sm:p-4">
            <Progress />
          </div>

          {error && (
            <div className="mb-5 flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700" role="alert">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" /> {error}
            </div>
          )}

          {loading ? (
            <div className="flex min-h-64 items-center justify-center gap-2 text-sm font-semibold text-slate-500" data-testid="registration-payment-loading">
              <Loader2 className="h-5 w-5 animate-spin text-[#FF5C00]" /> Betaalgegevens laden…
            </div>
          ) : (
            <div className="grid gap-5 lg:grid-cols-[minmax(300px,0.82fr),minmax(0,1.4fr)] lg:gap-6">
              <aside className="space-y-4 rounded-2xl bg-[#FFF9F5] p-3 sm:p-5" data-testid="registration-payment-subscription">
                <h1 className="text-lg font-black text-slate-900 sm:text-xl">Jouw abonnement</h1>
                <SubscriptionSummary billing={billing} invoice={invoice} />
                <div className="hidden rounded-2xl border border-orange-100 bg-orange-50 p-4 sm:flex sm:items-start sm:gap-3">
                  <CheckCircle2 className="mt-0.5 h-6 w-6 shrink-0 text-[#FF5C00]" />
                  <div>
                    <p className="text-sm font-extrabold text-[#D94B00]">Je account is aangemaakt!</p>
                    <p className="mt-1 text-xs leading-relaxed text-orange-900">Rond de betaling af om je abonnement te activeren.</p>
                  </div>
                </div>
              </aside>

              <section className="min-w-0 rounded-2xl border border-slate-100 bg-white p-3 sm:p-5 lg:p-6" data-testid="registration-payment">
                <h2 className="text-xl font-black text-slate-900 sm:text-2xl">Kies je betaalmethode</h2>
                <p className="mt-1 text-sm text-slate-600">Selecteer de manier waarop je wilt betalen. Alle betalingen zijn veilig en versleuteld.</p>

                {availableOptions.length === 0 && !error && (
                  <div className="mt-5 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm font-semibold text-amber-900" role="alert">
                    Er is momenteel geen betaalmethode beschikbaar. Neem contact op met support.
                  </div>
                )}
                {availableOptions.length > 0 && (
                  <>
                    <div className="mt-5 grid gap-2.5">
                      {availableOptions.map((option) => {
                        const key = `${option.provider}-${option.method}`;
                        return <PaymentOption key={key} option={option} selected={selected === key} onSelect={() => setSelected(key)} />;
                      })}
                    </div>

                    <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
                      {[
                        { icon: ShieldCheck, title: 'SSL Beveiligd', subtitle: 'Je gegevens zijn veilig', color: 'text-emerald-600' },
                        { icon: LockKeyhole, title: 'Veilige betaling', subtitle: 'Versleutelde betaling', color: 'text-emerald-600' },
                        { icon: FileText, title: 'Factuur direct', subtitle: 'Direct beschikbaar', color: 'text-emerald-600' },
                        { icon: Zap, title: 'Directe activatie', subtitle: 'Na succesvolle betaling', color: 'text-amber-500' },
                      ].map(({ icon: Icon, title, subtitle, color }) => (
                        <div key={title} className="flex items-center gap-2">
                          <Icon className={`h-6 w-6 shrink-0 ${color}`} />
                          <span className="min-w-0">
                            <span className="block text-[10px] font-extrabold leading-tight text-slate-900 sm:text-xs">{title}</span>
                            <span className="mt-0.5 block text-[9px] leading-tight text-slate-500 sm:text-[10px]">{subtitle}</span>
                          </span>
                        </div>
                      ))}
                    </div>
                  </>
                )}

                {availableOptions.length > 0 && (
                  <div className="mt-5 border-t border-slate-100 pt-4">
                    <button type="button" onClick={startPayment} disabled={!selected || starting}
                      data-testid="registration-payment-submit"
                      className="flex h-14 w-full items-center justify-center gap-3 rounded-2xl bg-gradient-to-r from-[#FF6A00] to-[#FF4E00] text-base font-black text-white shadow-[0_12px_24px_-10px_rgba(255,92,0,0.8)] transition hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-60">
                      {starting ? <Loader2 className="h-5 w-5 animate-spin" /> : <><LockKeyhole className="h-5 w-5" /> Betaal {money(amount, currency)} <ArrowRight className="h-5 w-5" /></>}
                    </button>
                    <p className="mt-3 text-center text-xs text-slate-500">
                      Door te betalen ga je akkoord met onze{' '}
                      <a className="font-semibold text-[#D94B00] underline" href="/algemene-voorwaarden">algemene voorwaarden</a>.
                    </p>
                  </div>
                )}
              </section>
            </div>
          )}
        </section>
        <footer className="mt-4 flex flex-wrap items-center justify-between gap-2 px-1 text-[11px] text-slate-600 sm:mt-8 sm:px-2">
          <span>© {new Date().getFullYear()} SuriRent. Alle rechten voorbehouden.</span>
          <span>Vragen? Neem <a className="font-semibold text-[#D94B00]" href="/contact">contact met ons op</a>.</span>
        </footer>
      </div>
    </main>
  );
}
