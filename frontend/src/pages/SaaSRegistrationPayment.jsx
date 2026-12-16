import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  AlertCircle, ArrowRight, BadgeCheck, Check, CheckCircle2,
  CreditCard, FileText, Landmark, Loader2, LockKeyhole, QrCode, ShieldCheck, Wallet, X, Zap,
} from 'lucide-react';
import { api, formatError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { publicMarketingUrl } from '../lib/env';
import { REGISTRATION_PAYMENT_OPTIONS, billingInvoiceBalance, registrationPaymentEnabled } from '../lib/registration-payment';
import { invoiceCheckoutApi } from '../lib/invoice-checkout';
import { kioskCheckoutPaymentPath, kioskCheckoutReturnPath, kioskCheckoutSavedPath } from '../lib/kiosk-subscription-checkout';
import Modal from '../components/Modal';
import CardBrands from '../components/CardBrands';
import IdealBrand from '../components/IdealBrand';
import BankBrand from '../components/BankBrand';
import RegistrationShell, { EmbeddedRegistrationCheckout } from '../components/RegistrationShell';
import SaaSStripeCheckout from './SaaSStripeCheckout';
import SaaSUni5PayCheckout from './SaaSUni5PayCheckout';
import SaaSBankCheckout from './SaaSBankCheckout';
import SaaSMopeCheckout from './SaaSMopeCheckout';

const OPTION_DETAILS = {
  'uni5pay-link': { title: 'Uni5Pay +', description: 'Direct online betalen via Uni5Pay' },
  'uni5pay-qr': { title: 'Uni5Pay QR Code', description: 'Scan de QR-code met je banking app' },
  'uni5pay-hosted-qr': { title: 'Uni5Pay+ QR-code', description: 'Scan en betaal met de Uni5Pay-app' },
  'stripe-card': { title: 'Creditcard', description: 'Betaal veilig met Visa, Mastercard of UnionPay' },
  'stripe-ideal': { title: 'iDEAL', description: 'Betaal eenvoudig via je Nederlandse bank' },
  'bank-bank': { title: 'Bankoverschrijving', description: 'Maak het bedrag over vanaf je bankrekening' },
  'dsb-epay': { title: 'Pay via DSB e-Pay', description: 'Niet beschikbaar' },
  'mope-link': { title: 'Mopé', description: 'Veilig betalen met Mopé' },
};

const OPTION_ICONS = {
  'uni5pay-link': Wallet,
  'uni5pay-qr': QrCode,
  'uni5pay-hosted-qr': QrCode,
  'stripe-card': CreditCard,
  'stripe-ideal': Landmark,
  'bank-bank': Landmark,
  'dsb-epay': Landmark,
  'mope-link': Wallet,
};

const HOSTED_QR_OPTION = { provider: 'uni5pay', method: 'hosted-qr' };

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

function PaymentBrand({ option, compact = false }) {
  const key = `${option.provider}-${option.method}`;
  if (option.provider === 'uni5pay') {
    return <img src="/payment-logos/uni5pay.webp" alt="Uni5Pay+" className={`h-5 w-auto max-w-full object-contain ${compact ? '' : 'sm:h-7'}`} />;
  }
  if (option.provider === 'dsb') {
    return <img src="/payment-logos/dsb-epay.png" alt="DSB e-Pay" className={`h-7 w-auto max-w-full rounded object-contain ${compact ? '' : 'sm:h-10'}`} />;
  }
  if (option.provider === 'mope') {
    return <img src="/payment-logos/mope-orange.png" alt="Betaal met Mopé" className={`h-7 w-auto max-w-full object-contain ${compact ? '' : 'sm:h-10'}`} />;
  }
  if (key === 'stripe-card') return <CardBrands compact={compact} />;
  if (key === 'stripe-ideal') return <IdealBrand compact={compact} />;
  return <BankBrand compact={compact} />;
}

function PaymentOption({ option, selected, onSelect, disabled = false, disabledLabel = 'Niet beschikbaar' }) {
  const key = `${option.provider}-${option.method}`;
  const Icon = OPTION_ICONS[key] || CreditCard;
  const details = OPTION_DETAILS[key] || { title: option.label, description: '' };
  return (
    <button type="button" onClick={onSelect} disabled={disabled} aria-pressed={disabled ? undefined : selected}
      data-testid={`registration-payment-${key}`}
      className={`registration-payment-option relative grid min-h-[54px] w-full grid-cols-[32px,72px,minmax(0,1fr),16px] items-center gap-1.5 rounded-xl border-2 px-2 py-1.5 text-left transition sm:min-h-[82px] sm:grid-cols-[54px,160px,minmax(0,1fr),24px] sm:gap-3 sm:rounded-2xl sm:px-5 sm:py-3 lg:min-h-[54px] lg:grid-cols-[40px,130px,minmax(0,1fr),20px] lg:px-3 lg:py-1.5 ${
        disabled ? 'cursor-not-allowed border-slate-200 bg-slate-50' : selected ? 'border-[#FF5C00] bg-orange-50/60 shadow-sm' : 'border-slate-200 bg-white hover:border-orange-300'
      }`}>
      {selected && key === 'uni5pay-link' && (
        <span className="registration-payment-badge absolute -top-2 right-2 rounded-full bg-[#FF5C00] px-2 py-0.5 text-[8px] font-black text-white sm:-top-3 sm:right-6 sm:px-3 sm:py-1 sm:text-[10px]">Meest gekozen</span>
      )}
      <span className={`registration-payment-icon flex h-8 w-8 items-center justify-center rounded-lg sm:h-11 sm:w-11 sm:rounded-xl lg:h-9 lg:w-9 ${selected ? 'bg-orange-100' : 'bg-slate-50'}`}>
        <Icon className={`h-5 w-5 sm:h-6 sm:w-6 ${key.startsWith('uni5pay') || key === 'mope-link' ? 'text-[#FF5C00]' : 'text-slate-800'}`} aria-hidden="true" />
      </span>
      <span className="registration-payment-logo flex min-w-0 items-center">
        <PaymentBrand option={option} />
      </span>
      <span className="min-w-0">
        <span className={`registration-payment-title block text-xs font-extrabold leading-tight sm:text-base ${disabled ? 'text-slate-500' : 'text-slate-900'}`}>{details.title}</span>
        <span className="registration-payment-description mt-0.5 block text-[10px] leading-snug text-slate-600 sm:mt-1 sm:text-sm lg:mt-0 lg:text-xs 2xl:[@media(min-height:1080px)]:mt-1 2xl:[@media(min-height:1080px)]:text-sm">{disabled ? disabledLabel : details.description}</span>
      </span>
      {!disabled && <ArrowRight className={`h-4 w-4 sm:h-5 sm:w-5 ${selected ? 'text-[#FF5C00]' : 'text-slate-400'}`} aria-hidden="true" />}
    </button>
  );
}

function PaymentModal({ option, amount, currency, paid, onClose, children }) {
  const titleId = useId();
  const dialogRef = useRef(null);
  const closeRef = useRef(null);
  const title = OPTION_DETAILS[`${option.provider}-${option.method}`]?.title || option.label || 'Betalen';
  const qrOnly = option.provider === 'uni5pay' && (option.method === 'qr' || option.method === 'hosted-qr') && !paid;
  const stripeCheckout = option.provider === 'stripe' && ['card', 'ideal'].includes(option.method) && !paid;
  const styledCheckout = !paid && (stripeCheckout
    || (['uni5pay', 'mope'].includes(option.provider) && option.method === 'link')
    || (option.provider === 'bank' && option.method === 'bank'));

  useEffect(() => {
    const previousFocus = document.activeElement;
    closeRef.current?.focus();
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      } else if (event.key === 'Tab') {
        const focusable = Array.from(dialogRef.current.querySelectorAll('button:not([disabled]), a[href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), iframe, [tabindex]:not([tabindex="-1"])'));
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [onClose]);

  return (
    <Modal>
      <div className="fixed inset-0 z-[9999] isolate flex items-center justify-center bg-slate-950/40 p-2 backdrop-blur sm:p-6">
        <section ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId} data-testid="registration-payment-modal"
          className={`relative flex max-h-[calc(100dvh-16px)] w-full flex-col overflow-hidden shadow-[0_32px_120px_-24px_rgba(0,0,0,0.65)] sm:max-h-[calc(100dvh-48px)] ${qrOnly ? 'max-w-sm rounded-[2rem] bg-white' : styledCheckout ? 'registration-card-payment-modal max-w-6xl' : 'max-w-4xl rounded-3xl border border-white/60 bg-white'}`}>
          <button ref={closeRef} type="button" onClick={onClose} aria-label="Betaalvenster sluiten"
            className={`absolute z-10 flex h-10 w-10 items-center justify-center rounded-full border border-slate-200 bg-white/90 text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#FF5C00] ${qrOnly ? 'right-2 top-2' : 'right-3 top-3 sm:right-5 sm:top-5'}`}>
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
          {qrOnly || styledCheckout ? <h2 id={titleId} className="sr-only">{title}</h2> : <header className="relative shrink-0 border-b border-orange-100 bg-gradient-to-br from-orange-50 via-white to-orange-50/60 px-5 pb-5 pt-6 sm:px-8 sm:pb-6 sm:pt-8">
            <div className="absolute inset-x-0 top-0 h-1 bg-gradient-to-r from-[#FF8A3D] via-[#FF5C00] to-amber-300" />
            <p className="mb-4 flex items-center gap-1.5 pr-10 text-[10px] font-extrabold uppercase tracking-[0.18em] text-[#D94B00]">
              <LockKeyhole className="h-3.5 w-3.5" aria-hidden="true" /> Beveiligd afrekenen
            </p>
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex min-w-0 max-w-full items-center gap-3 sm:gap-4">
                <span className="flex h-14 w-20 shrink-0 items-center justify-center rounded-2xl border border-slate-100 bg-white px-2 shadow-sm sm:w-24">
                  <PaymentBrand option={option} compact />
                </span>
                <div className="min-w-0">
                  <h2 id={titleId} className="break-words text-xl font-black tracking-tight text-slate-900 sm:text-2xl">{paid ? 'Betaling afgerond' : title}</h2>
                  <p className="mt-1 text-xs text-slate-500 sm:text-sm">{paid ? 'Je abonnement is geactiveerd' : 'Rond je registratie veilig af'}</p>
                </div>
              </div>
              <div className="rounded-2xl border border-orange-100 bg-white/80 px-4 py-2.5">
                <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">{paid ? 'Betaald' : 'Te betalen'}</p>
                <p className="mt-0.5 text-xl font-black tracking-tight text-slate-900">{money(amount, currency)}</p>
              </div>
            </div>
          </header>}
          <div className={`min-h-0 overflow-y-auto overscroll-contain ${qrOnly ? '' : styledCheckout ? 'registration-card-payment-content' : 'bg-slate-50/60 p-3 sm:p-6'}`}>{children}</div>
          {!qrOnly && !styledCheckout && <footer className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-slate-100 bg-white px-5 py-3 text-[11px] text-slate-500 sm:px-8">
            <span className="flex items-center gap-1.5"><ShieldCheck className="h-4 w-4 text-emerald-600" aria-hidden="true" /> Versleutelde betaling</span>
            <span className="font-bold text-slate-700">SuriRent</span>
          </footer>}
        </section>
      </div>
    </Modal>
  );
}

function RegistrationAssurances({ sidebar = false }) {
  return (
    <div data-testid={sidebar ? 'registration-sidebar-assurances' : 'registration-payment-assurances'}
      className={sidebar ? 'registration-sidebar-assurances' : 'mt-3 grid grid-cols-2 gap-2 min-[380px]:grid-cols-4 sm:mt-5 sm:gap-3 lg:hidden'}>
      {[
        { icon: ShieldCheck, title: 'SSL Beveiligd', subtitle: 'Je gegevens zijn veilig', color: 'text-emerald-600' },
        { icon: LockKeyhole, title: 'Veilige betaling', subtitle: 'Versleutelde betaling', color: 'text-emerald-600' },
        { icon: FileText, title: 'Factuur direct', subtitle: 'Direct beschikbaar', color: 'text-emerald-600' },
        { icon: Zap, title: 'Directe activatie', subtitle: 'Na succesvolle betaling', color: 'text-amber-500' },
      ].map(({ icon: Icon, title, subtitle, color }) => (
        <div key={title} className="flex items-center gap-2">
          <Icon className={`h-5 w-5 shrink-0 sm:h-6 sm:w-6 ${color}`} />
          <span className="min-w-0">
            <span className="registration-assurance-title block text-[10px] font-extrabold leading-tight text-slate-900 sm:text-xs">{title}</span>
            <span className="registration-assurance-subtitle mt-0.5 block text-[9px] leading-tight text-slate-500 sm:text-[10px]">{subtitle}</span>
          </span>
        </div>
      ))}
    </div>
  );
}

function SubscriptionSummary({ billing, invoice }) {
  const plan = billing?.plan || {};
  const planName = plan.name || invoice?.plan || billing?.plan_id || 'Abonnement';
  const currency = (invoice?.currency || plan.currency || billing?.currency || 'SRD').toUpperCase();
  const amount = invoice ? billingInvoiceBalance(invoice) : Number(plan.amount ?? billing?.monthly_amount ?? 0);
  const interval = intervalLabel(plan.interval);
  const features = Array.isArray(plan.features) ? plan.features.filter(Boolean) : [];
  return (
    <section className="registration-subscription-summary rounded-2xl border border-orange-100 bg-gradient-to-br from-orange-50 to-[#FFF8F4] p-3 sm:rounded-3xl sm:p-6 lg:p-4 2xl:[@media(min-height:1080px)]:p-6" data-testid="registration-payment-summary">
      <div className="registration-summary-header flex items-start justify-between gap-3">
        <div className="registration-summary-plan flex min-w-0 items-start gap-3">
          <span className="registration-summary-icon flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-[#FF8A3D] to-[#FF5C00] text-white shadow-sm sm:h-14 sm:w-14">
            <BadgeCheck className="h-6 w-6 sm:h-7 sm:w-7" />
          </span>
          <div className="min-w-0">
            <h2 className="registration-summary-name font-black text-slate-900 sm:text-xl">{planName}</h2>
            {plan.description && <p className="registration-summary-description mt-1 text-xs leading-snug text-slate-600 sm:text-sm sm:leading-relaxed">{plan.description}</p>}
          </div>
        </div>
        <div className="registration-summary-price shrink-0 text-right">
          <p className="registration-summary-price-label hidden">Te betalen</p>
          <p className="registration-summary-amount text-sm font-black text-[#FF5C00] sm:text-2xl">{money(amount, currency)}</p>
          <p className="text-xs text-slate-500">{interval === 'eenmalig' ? interval : `/ ${interval}`}</p>
        </div>
      </div>
      {features.length > 0 && (
        <ul className="registration-summary-features mt-2 grid grid-cols-2 gap-x-2 gap-y-1 sm:mt-4 sm:gap-2 lg:mt-3 lg:gap-1">
          {features.map((feature) => (
            <li key={feature} className="flex items-start gap-2 text-xs leading-tight text-slate-700 sm:text-sm sm:leading-normal">
              <Check className="mt-0.5 h-4 w-4 shrink-0 text-[#FF5C00]" strokeWidth={3} />{feature}
            </li>
          ))}
        </ul>
      )}
      <div className="registration-summary-total mt-2 flex items-center justify-between border-t border-orange-200/70 pt-2 text-sm font-extrabold text-slate-900 sm:mt-5 sm:pt-4 lg:mt-3 lg:pt-3">
        <span>{interval === 'eenmalig' ? 'Totaal eenmalig' : `Totaal per ${interval}`}</span>
        <span>{money(amount, currency)}</span>
      </div>
    </section>
  );
}

function RegistrationAccountNotice({ customer }) {
  const details = [
    ['Bedrijf', customer?.company_name],
    ['Contactpersoon', customer?.name],
    ['E-mailadres', customer?.email],
    ['Telefoon', customer?.phone],
    ['Adres', customer?.address],
  ].filter(([, value]) => value);
  return (
    <section className="registration-created-notice rounded-xl border border-orange-200 bg-orange-50 px-3 py-2.5 sm:px-4" data-testid="registration-created-notice">
      <div className="flex items-start gap-2">
        <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-[#FF5C00]" aria-hidden="true" />
        <div className="min-w-0">
          <p className="text-sm font-extrabold text-slate-900">Je account is aangemaakt.</p>
          <p className="text-xs leading-relaxed text-slate-700">Betaal de eerste factuur om je abonnement te activeren. Bij bankoverschrijving gebeurt dit na bevestiging van de betaling.</p>
        </div>
      </div>
      {details.length > 0 && <dl className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs text-slate-700" data-testid="registration-customer-details">
        {details.map(([label, value]) => <div key={label} className="min-w-0 break-words"><dt className="inline font-bold">{label}: </dt><dd className="inline">{value}</dd></div>)}
      </dl>}
    </section>
  );
}

export default function SaaSRegistrationPayment({ invoiceId: suppliedInvoiceId, onBack, embedded = false, onReset, guestToken }) {
  const { user } = useAuth();
  const { invoiceId: routeInvoiceId } = useParams();
  const invoiceId = suppliedInvoiceId || routeInvoiceId;
  const guestApi = useMemo(() => guestToken ? invoiceCheckoutApi(invoiceId, guestToken) : null, [invoiceId, guestToken]);
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const returningProvider = params.get('provider');
  const returningMethod = params.get('method');
  const parentCheckout = useContext(EmbeddedRegistrationCheckout);
  const kioskReturnPath = embedded ? null : kioskCheckoutReturnPath(invoiceId, params);
  const kioskBackPath = embedded ? null : kioskCheckoutSavedPath(invoiceId);
  const kioskPaymentPath = embedded ? kioskCheckoutPaymentPath(invoiceId, parentCheckout?.returnPath) : null;
  const [config, setConfig] = useState(null);
  const [billing, setBilling] = useState(null);
  const [invoice, setInvoice] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState('');
  const [paid, setPaid] = useState(false);
  const [failed, setFailed] = useState(false);
  const notifiedPaid = useRef(false);
  const markPaid = useCallback(() => {
    setPaid(true);
    if (!notifiedPaid.current) {
      notifiedPaid.current = true;
      if (embedded) parentCheckout?.onPaid();
    }
  }, [embedded, parentCheckout]);
  const doneCheckout = useCallback(() => {
    if (embedded) onBack();
    else if (guestToken) {
      setInvoice((current) => current && { ...current, status: 'paid', balance_due: 0 });
      setCheckout(null);
      navigate(`/saas/factuur-betalen/${encodeURIComponent(invoiceId)}`, { replace: true });
    }
    else navigate(kioskBackPath || '/admin/mijn_abonnement');
  }, [embedded, guestToken, invoiceId, kioskBackPath, navigate, onBack]);
  const embeddedCheckout = useMemo(() => ({
    onPaid: markPaid, onDone: doneCheckout, doneLabel: guestToken ? 'Terug naar factuur' : embedded || kioskBackPath ? 'Terug naar kiosk' : undefined,
    footerHost: embedded ? parentCheckout?.footerHost : null,
    returnPath: kioskPaymentPath,
  }), [doneCheckout, embedded, guestToken, kioskBackPath, kioskPaymentPath, markPaid, parentCheckout?.footerHost]);
  const [checkout, setCheckout] = useState(() => {
    if (returningProvider === 'stripe' && (params.get('pi') || params.get('payment_intent'))) {
      return { provider: 'stripe', method: returningMethod === 'ideal' ? 'ideal' : 'card' };
    }
    if (returningProvider === 'uni5pay' && params.get('transaction_id')) {
      return { provider: 'uni5pay', method: returningMethod === 'qr' ? 'qr' : 'link' };
    }
    if (returningProvider === 'mope' && params.get('transaction_id')) {
      return { provider: 'mope', method: 'link' };
    }
    return null;
  });
  const retryPath = `/saas/checkout/${encodeURIComponent(invoiceId)}?retry=1`;
  const handleFailure = useCallback(() => {
    setCheckout(null);
    if (embedded) {
      setFailed(true);
      onReset?.();
      return;
    }
    navigate(guestToken ? `/saas/factuur-betalen/${encodeURIComponent(invoiceId)}?retry=1` : retryPath, { replace: true });
  }, [embedded, guestToken, invoiceId, navigate, onReset, retryPath]);
  const backToMethods = useCallback(() => {
    if (paid) {
      doneCheckout();
      return;
    }
    setCheckout(null);
    if (embedded) {
      onReset?.();
      return;
    }
    if (returningProvider) navigate(`/saas/${guestToken ? 'factuur-betalen' : 'registration-payment'}/${encodeURIComponent(invoiceId)}`, { replace: true });
  }, [doneCheckout, embedded, guestToken, invoiceId, navigate, onReset, paid, returningProvider]);

  useEffect(() => {
    const scrollContainer = embedded
      ? document.querySelector('[data-testid="subscription-checkout-body"]')
      : document.querySelector('[data-testid="registration-flow"]') || document.scrollingElement;
    if (scrollContainer) scrollContainer.scrollTop = 0;
  }, [checkout, embedded]);

  useEffect(() => {
    let active = true;
    Promise.all([
      api.get('/saas-stripe/public-config'),
      api.get('/saas-uni5pay/public-config'),
      api.get('/saas-mope/public-config'),
      api.get('/billing/bank-details'),
      guestApi ? Promise.resolve({ data: {} }) : api.get('/billing/me'),
      guestApi ? api.get(guestApi.root, guestApi.options).then(({ data }) => ({ data: [data.invoice] })) : api.get('/billing/me/invoices'),
    ]).then(([stripe, uni5pay, mope, bank, me, invoices]) => {
      if (!active) return;
      const currentBilling = me.data || {};
      const currentInvoice = (invoices.data || []).find((item) => item.id === invoiceId)
        || (currentBilling.pending_invoice?.id === invoiceId ? currentBilling.pending_invoice : null);
      if (!currentInvoice) {
        setError('De factuur kon niet worden gevonden. Neem contact op met support.');
        return;
      }
      setConfig({ stripe: stripe.data, uni5pay: uni5pay.data, mope: mope.data,
        bank: guestApi && (currentInvoice.currency || 'SRD').toUpperCase() !== 'SRD'
          ? { ...bank.data, enabled: false } : bank.data });
      setBilling(currentBilling);
      setInvoice(currentInvoice);
    }).catch((err) => {
      if (active) setError(formatError(err, 'Betaalgegevens konden niet worden geladen.'));
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [invoiceId, guestApi]);

  const availableOptions = useMemo(() => {
    if (!config) return [];
    const options = REGISTRATION_PAYMENT_OPTIONS.filter((option) =>
      registrationPaymentEnabled(config, option.provider, option.method));
    if (!embedded && config.uni5pay?.hosted_qr_supported
        && options.some((option) => option.provider === 'uni5pay' && option.method === 'link')) {
      options.push(HOSTED_QR_OPTION);
    }
    return options;
  }, [config, embedded]);
  const displayOptions = [
    ...availableOptions.filter((option) => option.provider === 'uni5pay' && option.method !== 'hosted-qr'),
    ...(!embedded ? [HOSTED_QR_OPTION] : []),
    { provider: 'dsb', method: 'epay' },
    { provider: 'mope', method: 'link' },
    ...availableOptions.filter((option) => option.provider !== 'uni5pay' && option.provider !== 'mope'),
  ];

  useEffect(() => {
    if (!selected && availableOptions.length) {
      const preferred = availableOptions.find((option) => option.provider === 'uni5pay' && option.method === 'link')
        || availableOptions[0];
      setSelected(`${preferred.provider}-${preferred.method}`);
    }
  }, [availableOptions, selected]);

  const invoiceClosed = invoice && (
    ['paid', 'superseded', 'cancelled', 'void', 'merged', 'archived'].includes(invoice.status)
    || !Number.isFinite(billingInvoiceBalance(invoice))
    || billingInvoiceBalance(invoice) <= 0
  );
  const startPayment = () => {
    if (checkout || paid || invoiceClosed) return;
    const option = availableOptions.find((item) => `${item.provider}-${item.method}` === selected);
    if (option) { setFailed(false); setCheckout(option); }
  };

  const amount = invoice ? billingInvoiceBalance(invoice) : billing?.plan?.amount ?? billing?.monthly_amount ?? 0;
  const currency = (invoice?.currency || billing?.plan?.currency || billing?.currency || 'SRD').toUpperCase();
  const selectedOption = availableOptions.find((option) => `${option.provider}-${option.method}` === selected);
  const terms = <p className={embedded ? 'mb-3 text-center text-xs text-slate-500' : 'mt-2 text-center text-xs text-slate-500 sm:mt-3 lg:mt-2'}>
    Door te betalen ga je akkoord met onze{' '}
    <a className="font-semibold text-[#D94B00] underline" href={`${publicMarketingUrl()}/algemene-voorwaarden`}
      target={embedded ? '_blank' : undefined} rel={embedded ? 'noopener noreferrer' : undefined}>algemene voorwaarden</a>.
  </p>;
  const paymentActions = availableOptions.length > 0 && (
    <div data-testid="registration-payment-actions"
      className={embedded ? 'px-5 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))]' : 'mt-3 border-t border-slate-200 pt-3 sm:mt-5 sm:border-slate-100 sm:pt-4 lg:mt-3 lg:pt-3 2xl:[@media(min-height:1080px)]:mt-5 2xl:[@media(min-height:1080px)]:pt-4'}>
      {embedded && terms}
      {invoiceClosed && <p role="status" className="mb-3 text-center text-sm text-slate-600">
        Deze factuur staat niet meer open. Bekijk uw actuele facturen in Mijn Abonnement.
      </p>}
      <button type="button" onClick={startPayment} disabled={!selected || !!checkout || paid || !!invoiceClosed}
        data-testid="registration-payment-submit"
        className="flex h-12 w-full items-center justify-center gap-3 rounded-2xl bg-gradient-to-r from-[#FF6A00] to-[#FF4E00] text-base font-black text-white shadow-[0_12px_24px_-10px_rgba(255,92,0,0.8)] transition hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-60 sm:h-14 lg:h-12 2xl:[@media(min-height:1080px)]:h-14">
        {selectedOption && <span className="flex max-w-[90px] shrink-0 items-center justify-center rounded-md bg-white px-1.5 py-1" aria-hidden="true"><PaymentBrand option={selectedOption} compact /></span>}
        <span>Betaal {money(amount, currency)}</span> <ArrowRight className="h-5 w-5 shrink-0" aria-hidden="true" />
      </button>
      {!embedded && terms}
    </div>
  );

  let checkoutContent = null;
  if (checkout) {
    const props = { invoiceId, onBack: backToMethods, onFailure: handleFailure, registration: true, guestToken };
    if (checkout.provider === 'stripe') {
      const returnUrl = `/saas/${guestToken ? 'factuur-betalen' : 'registration-payment'}/${encodeURIComponent(invoiceId)}?provider=stripe&method=${encodeURIComponent(checkout.method)}`;
      checkoutContent = <SaaSStripeCheckout {...props} method={checkout.method} returnUrl={returnUrl}
        registrationPaymentLayout={!embedded} />;
    } else if (checkout.provider === 'uni5pay') {
      checkoutContent = <SaaSUni5PayCheckout {...props} method={checkout.method === 'hosted-qr' ? 'link' : checkout.method}
        showHostedQr={checkout.method === 'hosted-qr'}
        registrationLinkLayout={!embedded && checkout.method === 'link'}
        registrationInvoice={invoice ? { ...invoice, amount } : undefined} />;
    } else if (checkout.provider === 'mope') {
      checkoutContent = <SaaSMopeCheckout invoiceId={invoiceId} onBack={backToMethods} onFailure={handleFailure} autoStart guestToken={guestToken}
        registrationLinkLayout={!embedded} registrationInvoice={invoice ? { ...invoice, amount } : undefined} />;
    } else {
      checkoutContent = guestToken ? <div className="p-6 text-slate-900">
        <h2 className="text-xl font-bold">Bankoverschrijving</h2>
        <p className="mt-3">Maak {money(amount, currency)} over naar {config.bank.account_name}, {config.bank.bank_name}, rekening {config.bank.account_number}.</p>
        <p className="mt-2">Vermeld factuur {invoice.invoice_number || invoice.id} als omschrijving.</p>
        <p className="mt-2">De betaling wordt na controle verwerkt. Neem contact op met {config.bank.support_email} voor uw betaalbewijs.</p>
      </div> : <SaaSBankCheckout {...props} registrationPaymentLayout={!embedded} />;
    }
  }

  if (kioskReturnPath) return <Navigate to={kioskReturnPath} replace />;

  if (embedded && checkout) {
    return (
      <EmbeddedRegistrationCheckout.Provider value={embeddedCheckout}>
        {!paid && <button type="button" onClick={backToMethods} data-testid="subscription-checkout-methods"
          className="mb-4 rounded-xl bg-slate-100 px-4 py-3 text-sm font-bold text-slate-800">
          Andere betaalmethode
        </button>}
        {checkoutContent}
      </EmbeddedRegistrationCheckout.Provider>
    );
  }

  return (
    <>
    <div inert={checkout ? true : undefined}>
    <RegistrationShell phase="payment" step={paid ? 6 : 5} fillHeight onBack={onBack || (() => navigate(-1))} backLabel={onBack ? 'Sluiten' : 'Terug'}
      desktopFooter={!embedded && availableOptions.length > 0 ? <RegistrationAssurances sidebar /> : undefined}>
          {error && (
            <div className="mb-5 flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700" role="alert">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" /> {error}
            </div>
          )}
          {(failed || params.get('retry') === '1') && (
            <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900" role="status">
              Je betaling is nog niet afgerond. Kies een betaalmethode om te betalen.
            </div>
          )}

          {loading ? (
            <div className="flex min-h-64 items-center justify-center gap-2 text-sm font-semibold text-slate-500" data-testid="registration-payment-loading">
              <Loader2 className="h-5 w-5 animate-spin text-[#FF5C00]" /> Betaalgegevens laden…
            </div>
          ) : !error && (
            <div className={`registration-payment-layout grid gap-4 sm:gap-5 lg:flex-1 lg:gap-4 ${embedded ? 'grid-cols-1' : 'lg:grid-cols-[minmax(300px,0.82fr),minmax(0,1.4fr)]'}`}>
              {!embedded && !paid && billing?.status === 'pending_payment' && billing?.pending_invoice?.id === invoiceId
                && <RegistrationAccountNotice customer={billing.registration_customer || {
                  company_name: billing.company_name, name: user?.name, email: user?.email,
                }} />}
              {!embedded && <aside className="sm:space-y-4 sm:rounded-2xl sm:bg-[#FFF9F5] sm:p-5 lg:space-y-3 lg:p-4 2xl:[@media(min-height:1080px)]:space-y-5 2xl:[@media(min-height:1080px)]:p-6" data-testid="registration-payment-subscription">
                <h1 className="hidden text-lg font-black text-slate-900 sm:block sm:text-xl">Jouw abonnement</h1>
                <SubscriptionSummary billing={billing} invoice={invoice} />
              </aside>}

              <section className={embedded ? 'registration-payment-methods kiosk-payment-methods min-w-0' : 'registration-payment-methods min-w-0 sm:rounded-2xl sm:border sm:border-slate-100 sm:bg-white sm:p-5 lg:flex lg:flex-col lg:p-4 2xl:[@media(min-height:1080px)]:p-6'} data-testid="registration-payment">
                <h2 className="text-xl font-black text-slate-900 sm:text-2xl">Kies je betaalmethode</h2>
                <p className="mt-1 text-xs text-slate-600 sm:text-sm">Kies een betaalmethode. Start daarna met de betaalknop onderaan.</p>

                {availableOptions.length === 0 && !error && (
                  <div className="mt-5 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm font-semibold text-amber-900" role="alert">
                    Er is momenteel geen betaalmethode beschikbaar. Neem contact op met support.
                  </div>
                )}
                <div data-has-hosted-qr={!embedded ? 'true' : undefined} className="registration-payment-options mt-3 grid gap-1.5 sm:mt-5 sm:gap-2.5 lg:mt-3 lg:gap-1.5 2xl:[@media(min-height:1080px)]:mt-5 2xl:[@media(min-height:1080px)]:gap-3">
                  {displayOptions.map((option) => {
                    const key = `${option.provider}-${option.method}`;
                    const hostedQr = key === 'uni5pay-hosted-qr';
                    const disabled = option.provider === 'dsb' || (option.provider === 'mope' && !availableOptions.some((item) => item.provider === 'mope'))
                      || (hostedQr && !availableOptions.includes(HOSTED_QR_OPTION));
                    const disabledLabel = hostedQr && !config?.uni5pay?.hosted_qr_supported ? 'Backendupdate vereist' : 'Niet beschikbaar';
                    return <PaymentOption key={key} option={option} disabled={disabled} disabledLabel={disabledLabel}
                      selected={selected === key} onSelect={() => setSelected(key)} />;
                  })}
                </div>
                {!embedded && availableOptions.length > 0 && <RegistrationAssurances />}

                {embedded && parentCheckout?.footerHost
                  ? createPortal(paymentActions, parentCheckout.footerHost)
                  : paymentActions}
              </section>
            </div>
          )}
    </RegistrationShell>
    </div>
    {checkout && (
      <PaymentModal option={checkout} amount={amount} currency={currency} paid={paid} onClose={backToMethods}>
        <EmbeddedRegistrationCheckout.Provider value={embeddedCheckout}>{checkoutContent}</EmbeddedRegistrationCheckout.Provider>
      </PaymentModal>
    )}
    </>
  );
}
