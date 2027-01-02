import { lazy, Suspense, useState, useEffect, useCallback, useId, useRef, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { Bell, Crown, ArrowUpDown, X, CheckCircle2, CreditCard, Landmark, AlertTriangle, Receipt, Clock, ChevronRight } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { useBrandedSlug } from '../lib/branded-nav';
import { useAdminEvents } from '../lib/admin-events';
import { billingInvoiceBalance } from '../lib/registration-payment';
import { billingInvoiceDate, billingNextInvoiceDate, billingInvoiceTitle, billingInvoiceReference, billingInvoiceOverdue, billingOpenInvoiceTotals, isBillingInvoiceOpen } from '../lib/billing-invoices';
import useVisualViewportPosition from '../lib/use-visual-viewport-position';
import Modal from './Modal';
import { EmbeddedRegistrationCheckout } from './RegistrationShell';
import { KIOSK_CHECKOUT_PARAM, clearKioskCheckout, kioskCheckoutBasePath, saveKioskCheckout } from '../lib/kiosk-subscription-checkout';

const SaaSRegistrationPayment = lazy(() => import('../pages/SaaSRegistrationPayment'));
const MijnAbonnement = lazy(() => import('../pages/vastgoed/admin/MijnAbonnement'));

function SubscriptionDialog({ id, testId, titleId, onClose, children, wide = false }) {
  const dialog = useRef(null);
  useVisualViewportPosition(dialog, 768);
  useEffect(() => {
    const previousFocus = document.activeElement;
    dialog.current?.querySelector('button')?.focus();
    const onKey = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      } else if (event.key === 'Tab') {
        const items = [...dialog.current.querySelectorAll('button:not(:disabled),a[href],input:not(:disabled):not([type="hidden"]),select:not(:disabled),textarea:not(:disabled),iframe,[tabindex="0"]')];
        const first = items[0];
        const last = items[items.length - 1];
        if (event.shiftKey && (document.activeElement === first || !dialog.current.contains(document.activeElement))) {
          event.preventDefault(); last?.focus();
        } else if (!event.shiftKey && (document.activeElement === last || !dialog.current.contains(document.activeElement))) {
          event.preventDefault(); first?.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [onClose]);
  return (
    <Modal>
      <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-white md:bg-black/50 md:backdrop-blur-md md:p-4"
        data-testid={`${testId}-backdrop`} onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
        <section ref={dialog} id={id} data-testid={testId} role="dialog" aria-modal="true" aria-labelledby={titleId}
          className={`flex h-full w-full flex-col overflow-hidden bg-white md:shadow-2xl md:h-auto md:max-h-[90dvh] ${wide ? 'md:max-w-4xl' : 'md:max-w-2xl'} md:rounded-2xl`}>
          {children}
        </section>
      </div>
    </Modal>
  );
}

function SubscriptionCheckout({ invoiceId, onClose, onReset, onPaid, returnPath }) {
  const [footerHost, setFooterHost] = useState(null);
  const embedded = useMemo(() => ({ onPaid, footerHost, returnPath }), [onPaid, footerHost, returnPath]);
  return (
    <SubscriptionDialog testId="subscription-checkout" titleId="subscription-checkout-title" onClose={onClose} wide>
      <header className="kiosk-theme-header flex shrink-0 items-center justify-between gap-3 border-b border-slate-100 px-5 pb-4 pt-[max(1rem,env(safe-area-inset-top,0px))]">
        <h2 id="subscription-checkout-title" className="text-xl font-black text-slate-900">Abonnement betalen</h2>
        <button type="button" onClick={onClose} aria-label="Betaalvenster sluiten"
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-slate-700 hover:bg-slate-200">
          <X className="h-5 w-5" />
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4" data-testid="subscription-checkout-body">
        <EmbeddedRegistrationCheckout.Provider value={embedded}>
          <Suspense fallback={<p role="status">Betaalgegevens laden...</p>}>
            <SaaSRegistrationPayment invoiceId={invoiceId} embedded onBack={onClose} onReset={onReset} />
          </Suspense>
        </EmbeddedRegistrationCheckout.Provider>
      </div>
      <div ref={setFooterHost} data-testid="subscription-checkout-footer"
        className="shrink-0 border-t border-slate-100 bg-white empty:hidden" />
    </SubscriptionDialog>
  );
}

function SubscriptionPanel({ kiosk, panelRef, id, onClose, children }) {
  if (kiosk) return (
    <SubscriptionDialog id={id} testId="subscription-panel" titleId="subscription-panel-title" onClose={onClose}>
      {children}
    </SubscriptionDialog>
  );
  return createPortal(
    <div ref={panelRef} id={id} className="fixed inset-x-3 z-[150] sm:left-auto sm:right-3 sm:w-[380px]"
      style={{ top: 'calc(env(safe-area-inset-top, 0px) + 68px)', maxHeight: 'calc(100dvh - env(safe-area-inset-top, 0px) - 80px)' }} data-testid="subscription-panel">
      <div className="flex max-h-[inherit] flex-col bg-white rounded-2xl border border-orange-100 shadow-[0_24px_48px_-12px_rgba(15,23,42,0.25)] overflow-hidden animate-slide-up">
        {children}
      </div>
    </div>,
    document.body,
  );
}

const DAY = 86400000;
const fmt = (n, c = 'SRD') => (String(c).toUpperCase() === 'EUR'
  ? `€${Number(n || 0).toLocaleString('nl-NL', { minimumFractionDigits: 2 })}`
  : `${c} ${Number(n || 0).toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const fmtDate = (s) => (s ? new Date(s).toLocaleDateString('nl-NL', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');

// Bouwt de abonnementsmeldingen: verlopen, proef/vernieuwing bijna, open facturen.
function buildAlerts(me, invoices, stripeOn, bankOn) {
  const out = [];
  if (!me) return out;
  const now = Date.now();
  const nextInvoiceAt = billingNextInvoiceDate(me, invoices);
  if (me.status === 'expired' && me.trial_requires_consent && !me.trial_consent_recorded) {
    out.push({ id: 'expired-trial', tone: 'red', icon: AlertTriangle, title: 'Proefperiode afgelopen', text: 'Kies of u wilt doorgaan. Zonder bevestiging wordt geen abonnement gefactureerd.' });
  } else if (me.status === 'expired') {
    out.push({ id: 'expired', tone: 'red', icon: AlertTriangle, title: 'Abonnement verlopen', text: 'Betaal alle achterstallige facturen om uw abonnement te heractiveren.' });
  } else if (me.status === 'past_due') {
    out.push({ id: 'past-due', tone: 'red', icon: AlertTriangle, title: 'Abonnementsbetaling achterstallig', text: me.access_restricted
      ? 'Beheerfuncties zijn beperkt. Betaal alle achterstallige facturen om toegang te herstellen.'
      : `Betaal binnen ${me.grace_days_left} ${me.grace_days_left === 1 ? 'dag' : 'dagen'} om beperkte toegang te voorkomen.` });
  } else if (me.status === 'trial' && ((me.trial_requires_consent && !me.trial_consent_recorded)
    || (me.days_left != null && me.days_left <= 7))) {
    const trialDate = me.trial_ends_at ? `Op ${fmtDate(me.trial_ends_at)}. ` : '';
    out.push({ id: 'trial', tone: 'amber', icon: Clock,
      title: me.days_left != null ? `Proefperiode eindigt over ${me.days_left} ${me.days_left === 1 ? 'dag' : 'dagen'}` : 'Uw proefperiode',
      text: me.trial_requires_consent && !me.trial_consent_recorded ? `${trialDate}Kies zelf of u wilt doorgaan.` : `${trialDate}Rond de eerste betaling af om door te gaan.` });
  } else if (me.status === 'active' && nextInvoiceAt && new Date(nextInvoiceAt) - now < 7 * DAY) {
    out.push({ id: 'renew', tone: 'amber', icon: Clock, title: 'Volgende factuur binnenkort', text: `Factuurdatum: ${billingInvoiceDate(nextInvoiceAt)}.` });
  }
  const open = invoices.filter(isBillingInvoiceOpen)
    .sort((a, b) => String(a.period_start || a.created_at).localeCompare(String(b.period_start || b.created_at)));
  for (const inv of open) {
    const overdue = billingInvoiceOverdue(inv, now);
    out.push({
      id: inv.id, invoice: inv, tone: overdue ? 'red' : 'orange', icon: Receipt,
      pay: stripeOn, bankPay: bankOn && (inv.currency || me.currency || 'SRD').toUpperCase() === 'SRD',
      title: billingInvoiceTitle(inv),
      text: `${billingInvoiceReference(inv)} · ${billingInvoiceDate(inv.period_start)} t/m ${billingInvoiceDate(inv.period_end)}`,
      overdue,
    });
  }
  return out;
}

const TONES = {
  red: 'bg-red-50 text-red-600',
  amber: 'bg-amber-50 text-amber-600',
  orange: 'bg-orange-50 text-[#FF5C00]',
};

export default function SubscriptionBell({ onOpenSub, backPath, compact = false, checkoutInPopup = false } = {}) {
  const navigate = useNavigate();
  const location = useLocation();
  const slug = useBrandedSlug();
  const [me, setMe] = useState(null);
  const [invoices, setInvoices] = useState([]);
  const [selectedInvoiceId, setSelectedInvoiceId] = useState(null);
  const [stripeOn, setStripeOn] = useState(false);
  const [bankOn, setBankOn] = useState(false);
  const [open, setOpen] = useState(false);
  const [plansOpen, setPlansOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [checkoutInvoice, setCheckoutInvoice] = useState(() => checkoutInPopup
    ? new URLSearchParams(location.search).get(KIOSK_CHECKOUT_PARAM) : null);
  const [checkoutError, setCheckoutError] = useState('');
  const triggerRef = useRef(null);
  const panelRef = useRef(null);
  const panelId = useId();
  const subPath = `${slug ? `/c/${slug}` : ''}/admin/mijn_abonnement`;
  const returnParams = new URLSearchParams(location.search);
  returnParams.set('subscription', '1');
  const subscriptionReturnPath = `${location.pathname}?${returnParams.toString()}${location.hash}`;

  const load = useCallback(async () => {
    try {
      const [m, inv, cfg] = await Promise.all([
        api.get('/billing/me'), api.get('/billing/me/invoices'),
        api.get('/saas-stripe/public-config').catch(() => ({ data: {} })),
      ]);
      const bank = (m.data.currency || 'SRD').toUpperCase() === 'SRD';
      setMe(m.data); setInvoices(inv.data || []); setStripeOn(!!cfg.data?.enabled); setBankOn(bank);
    } catch { /* stil falen */ }
  }, []);

  useEffect(() => {
    load();
    const onFocus = () => load();
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [load]);

  useAdminEvents((evt) => { if (evt?.type === 'notification' || evt?.type === 'subscription_updated') load(); });

  useEffect(() => {
    if (!checkoutInPopup) return;
    const params = new URLSearchParams(location.search);
    if (params.has(KIOSK_CHECKOUT_PARAM)) return;
    const legacy = params.get('admin') === 'instellingen' && location.hash === '#abonnement';
    if (params.get('subscription') !== '1' && !legacy) return;
    setOpen(true);
    if (legacy) {
      params.delete('admin');
      params.set('subscription', '1');
      navigate(`${location.pathname}?${params.toString()}`, { replace: true });
    }
  }, [checkoutInPopup, location.pathname, location.search, location.hash, navigate]);

  useEffect(() => {
    if (!open || checkoutInPopup) return undefined;
    const onClick = (e) => {
      if (!panelRef.current?.contains(e.target) && !triggerRef.current?.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onClick);
    document.addEventListener('touchstart', onClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onClick);
      document.removeEventListener('touchstart', onClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, checkoutInPopup]);

  const alerts = useMemo(() => buildAlerts(me, invoices, stripeOn, bankOn), [me, invoices, stripeOn, bankOn]);
  const payableInvoices = alerts.filter((alert) => alert.invoice).map((alert) => alert.invoice);
  const invoiceToPay = payableInvoices.find((invoice) => invoice.id === selectedInvoiceId) || payableInvoices[0];
  const count = alerts.length;
  const urgent = alerts.some((a) => a.tone === 'red');
  const invoiceTotals = billingOpenInvoiceTotals(invoices);
  const paidInvoices = invoices.filter((invoice) => invoice.status === 'paid');
  const nextInvoiceAt = billingNextInvoiceDate(me, invoices);
  const overdueAlert = alerts.find((alert) => alert.id === 'past-due');
  const planName = String(me?.plan?.name || '').trim().toLowerCase();
  const isLifetimePlan = ['lifetime', 'once'].includes(String(me?.plan?.interval || '').toLowerCase())
    || String(me?.plan_id || '').toLowerCase() === 'lifetime'
    || planName.startsWith('lifetime');
  const showCrown = checkoutInPopup && Boolean(me);
  const TriggerIcon = showCrown ? Crown : Bell;
  const closePanel = useCallback(() => {
    setOpen(false);
    const params = new URLSearchParams(location.search);
    if (checkoutInPopup && params.has('subscription')) {
      params.delete('subscription');
      const query = params.toString();
      navigate(`${location.pathname}${query ? `?${query}` : ''}${location.hash}`, { replace: true });
    }
    triggerRef.current?.querySelector('button')?.focus();
  }, [checkoutInPopup, location.pathname, location.search, location.hash, navigate]);
  const closePlans = useCallback(() => {
    setPlansOpen(false);
    closePanel();
    load();
  }, [closePanel, load]);
  const closeDetails = useCallback(() => {
    setDetailsOpen(false);
    setOpen(true);
    load();
  }, [load]);

  const resetCheckout = useCallback(() => {
    if (new URLSearchParams(location.search).has(KIOSK_CHECKOUT_PARAM)) {
      navigate(kioskCheckoutBasePath(location), { replace: true });
    }
  }, [location, navigate]);
  const closeCheckout = useCallback(() => {
    try {
      clearKioskCheckout();
    } catch (error) {
      setCheckoutError('Het opgeslagen betaalvenster kon niet worden gewist. Vernieuw de kiosk.');
      setOpen(true);
      console.error('[kiosk-checkout] Betaalvenster wissen mislukt:', error);
    }
    setCheckoutInvoice(null);
    resetCheckout();
    load();
    triggerRef.current?.querySelector('button')?.focus();
  }, [load, resetCheckout]);
  const openCheckout = (inv) => {
    try {
      saveKioskCheckout(inv.id, kioskCheckoutBasePath(location));
      setCheckoutError('');
      setOpen(false);
      setCheckoutInvoice(inv.id);
    } catch (error) {
      setCheckoutError('Het betaalvenster kon niet worden geopend. Sta sessieopslag toe en probeer opnieuw.');
      console.error('[kiosk-checkout] Betaalvenster openen mislukt:', error);
    }
  };
  const pay = (inv, method) => {
    setOpen(false);
    navigate(`/saas/checkout/${inv.id}?method=${method}&back=${encodeURIComponent(backPath || subPath)}`);
  };
  const payByBank = (inv) => {
    setOpen(false);
    navigate(`/saas/bank-checkout/${inv.id}?back=${encodeURIComponent(backPath || subPath)}`);
  };
  const goSub = () => { setOpen(false); if (onOpenSub) onOpenSub(); else navigate(subPath); };

  if (checkoutInPopup && isLifetimePlan) return null;

  return (
    <div className="relative" ref={triggerRef} data-testid="subscription-bell-wrapper">
      <button type="button" onClick={() => setOpen((v) => !v)} data-testid="subscription-bell-btn"
        aria-expanded={open} aria-controls={open ? panelId : undefined}
        aria-label={checkoutInPopup ? `Abonnement${count > 0 ? `, ${count} ${count === 1 ? 'melding' : 'meldingen'}` : ''}` : count > 0 ? `${count} abonnementsmeldingen` : 'Geen abonnementsmeldingen'}
        className={`relative ${compact ? 'w-8 h-8 rounded-full' : 'w-12 h-12 md:w-14 md:h-14 landscape:w-10 landscape:h-10 rounded-2xl landscape:rounded-xl'} flex items-center justify-center transition-colors active:scale-95 ${
          count > 0
            ? (urgent ? 'bg-red-50 text-red-600 hover:bg-red-100' : 'bg-orange-50 text-[#FF5C00] hover:bg-orange-100')
            : 'bg-white text-slate-500 hover:bg-orange-50 hover:text-[#FF5C00] border border-slate-200/70'}`}>
        <TriggerIcon className={compact ? (checkoutInPopup ? 'w-4 h-4' : 'w-5 h-5') : 'w-6 h-6 md:w-7 md:h-7 landscape:w-5 landscape:h-5'} strokeWidth={count > 0 ? 2.4 : 2} />
        {count > 0 && (
          <>
            <span className={`absolute -top-1 -right-1 ${compact ? 'min-w-[16px] h-[16px] px-1 text-[9px]' : 'min-w-[20px] h-[20px] px-1.5 text-[10px]'} rounded-full text-white font-black flex items-center justify-center ring-2 ring-[#F7F8FA] ${checkoutInPopup || urgent ? 'bg-red-500' : 'bg-[#FF5C00]'}`}
              data-testid="subscription-bell-count">{count > 9 ? '9+' : count}</span>
            {urgent && <span className={`absolute -top-1 -right-1 ${compact ? 'w-[16px] h-[16px]' : 'w-[20px] h-[20px]'} rounded-full bg-red-400 opacity-60 animate-ping`} />}
          </>
        )}
      </button>

      {open && (
        <SubscriptionPanel kiosk={checkoutInPopup} panelRef={panelRef} id={panelId} onClose={closePanel}>
            <div className={`${checkoutInPopup ? 'kiosk-theme-header ' : ''}shrink-0 border-b flex items-center justify-between gap-3 ${checkoutInPopup ? 'border-slate-100 bg-white px-5 pb-4 pt-[max(1rem,env(safe-area-inset-top,0px))]' : 'border-orange-100 bg-gradient-to-br from-[#FFF4EC] to-[#FFE6D3] px-4 py-3'}`}>
              <div className="flex min-w-0 items-center gap-3">
                {showCrown && <span className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-orange-100"><Crown className="h-7 w-7 text-orange-600" strokeWidth={2.5} /></span>}
                <div className="min-w-0">
                  <h2 id="subscription-panel-title" className={`${checkoutInPopup ? 'text-xl font-black leading-tight' : 'text-sm font-black'} text-slate-900 truncate`}>Abonnement {!checkoutInPopup && count > 0 && <span className={urgent ? 'text-red-500' : 'text-[#FF5C00]'}>({count})</span>}</h2>
                  {checkoutInPopup && <p className="mt-1 text-sm leading-tight text-slate-500">Uw pakket en facturen</p>}
                  {!checkoutInPopup && me?.plan?.name && <p className="text-[11px] text-slate-500 truncate">{me.plan.name} · {fmt(me.monthly_amount, me.currency)}/maand</p>}
                </div>
              </div>
              <button type="button" onClick={closePanel} className={`${checkoutInPopup ? 'h-14 w-14 rounded-2xl bg-slate-100 hover:bg-slate-200' : 'w-7 h-7 rounded-full hover:bg-white/60'} shrink-0 flex items-center justify-center`} aria-label={checkoutInPopup ? 'Abonnement sluiten' : 'Sluiten'} data-testid="subscription-panel-close">
                <X className={checkoutInPopup ? 'h-7 w-7 text-slate-700' : 'w-3.5 h-3.5 text-slate-500'} />
              </button>
            </div>

            <div data-testid="subscription-panel-body" className={checkoutInPopup ? 'min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain bg-white px-5 py-4' : 'min-h-0 max-h-[60vh] overflow-y-auto'}>
              {overdueAlert && (
                <div role="alert" data-testid="subscription-alert-past-due"
                  className={`flex items-start gap-3 rounded-xl border p-4 ${me.access_restricted ? 'border-red-300 bg-red-50 text-red-800' : 'border-orange-300 bg-orange-50 text-orange-900'}`}>
                  <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" />
                  <div>
                    <p className="text-sm font-black">{overdueAlert.title}</p>
                    <p className="mt-1 text-xs leading-relaxed">{overdueAlert.text}</p>
                  </div>
                </div>
              )}
              {checkoutInPopup && (
                <div className="rounded-xl border border-orange-200 bg-orange-50/50 p-4" data-testid="subscription-current-plan">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <p className="text-[11px] font-bold uppercase tracking-wide text-orange-600">Huidig pakket</p>
                      {me?.plan?.name && <p className="mt-1 text-xl font-black text-slate-900">{me.plan.name}</p>}
                    </div>
                    {me && <p className="text-xl font-black tabular-nums text-slate-900">{fmt(me.monthly_amount, me.currency)}<span className="ml-1 text-xs font-medium text-slate-500">/ maand</span></p>}
                  </div>
                  {nextInvoiceAt && <div className="mt-3 border-t border-orange-200/60 pt-3 text-xs text-slate-600" data-testid="subscription-next-invoice">
                    <p className="flex flex-wrap items-center gap-1.5"><Clock className="h-4 w-4 shrink-0 text-orange-600" /> Volgende factuurdatum: <span className="font-bold text-slate-900">{billingInvoiceDate(nextInvoiceAt)}</span></p>
                    <p className="mt-1 text-[11px] text-slate-500">{Date.parse(nextInvoiceAt) > Date.parse(me?.renews_at) && 'Uw huidige periode is al gefactureerd. '}Dit is niet de betaaldeadline van uw openstaande factuur.</p>
                  </div>}
                  {me?.pending_plan_id && <div className="mt-3 border-t border-orange-200/60 pt-3 text-xs text-slate-600" data-testid="subscription-pending-change">
                    <p className="font-bold text-slate-900">Pakketwijziging naar {me.pending_plan?.name || me.pending_plan_id}</p>
                    <p className="mt-1">{me.pending_plan_effective_at
                      ? `Gaat in op ${billingInvoiceDate(me.pending_plan_effective_at)}. Tot die tijd houdt u uw huidige pakket.`
                      : 'Nog niet actief. Uw pakket verandert na volledige betaling van de pakketwijzigingsfactuur.'}</p>
                  </div>}
                  {!me?.trial_requires_consent && <button type="button" onClick={() => { setOpen(false); setPlansOpen(true); }} data-testid="subscription-change-plan"
                    className="mt-4 flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-orange-50 px-3 py-2 text-sm font-black text-[#FF5C00] transition-colors hover:bg-orange-100">
                    <ArrowUpDown className="h-4 w-4 shrink-0" /> Pakket upgraden of downgraden
                  </button>}
                </div>
              )}
              {checkoutError && <p role="alert" className="px-4 py-3 text-sm text-red-700">{checkoutError}</p>}
              {checkoutInPopup && me?.trial_requires_consent && !payableInvoices.length && (
                <Suspense fallback={<p role="status">Proefperiode laden...</p>}>
                  <MijnAbonnement trialOnly onTrialChoice={load} />
                </Suspense>
              )}
              {checkoutInPopup && <button type="button" onClick={() => { setOpen(false); setDetailsOpen(true); }}
                data-testid="subscription-manage"
                className="flex min-h-12 w-full items-center justify-center gap-2 rounded-xl border border-orange-200 bg-white px-3 py-2 text-sm font-black text-[#FF5C00] hover:bg-orange-50">
                Abonnement beheren <ChevronRight className="h-4 w-4" />
              </button>}
              {invoiceTotals.length > 0 && (
                <div className={checkoutInPopup ? 'flex flex-wrap items-center justify-between gap-3 rounded-xl bg-slate-50 px-4 py-3' : 'border-b border-orange-100 bg-orange-50/50 px-4 py-3'} data-testid="subscription-open-total">
                  <div>
                    {checkoutInPopup && <p className="text-sm font-bold text-slate-900">Openstaande facturen</p>}
                    <p className="text-xs font-medium text-slate-500">Totaal openstaand</p>
                  </div>
                  <div>
                    {invoiceTotals.map(({ currency, balance }) => <p key={currency} className={checkoutInPopup ? 'text-right text-xl font-semibold tracking-tight tabular-nums text-slate-900' : 'text-base font-black text-slate-900'}>{fmt(balance, currency)}</p>)}
                  </div>
                </div>
              )}
              {count === 0 ? (
                <div className="px-4 py-8 text-center" data-testid="subscription-empty">
                  <div className="w-12 h-12 rounded-full bg-emerald-50 flex items-center justify-center mx-auto mb-2">
                    <CheckCircle2 className="w-6 h-6 text-emerald-500" strokeWidth={2.4} />
                  </div>
                  <p className="text-sm font-bold text-slate-900">{me?.trial_requires_consent ? 'Nog geen facturen' : 'Alles is betaald'}</p>
                  <p className="text-xs text-slate-500 mt-1">Geen openstaande facturen voor uw abonnement.</p>
                </div>
              ) : (
                <ul className={checkoutInPopup ? 'space-y-4' : 'divide-y divide-orange-50'}>
                  {alerts.filter((a) => a.id !== 'past-due').map((a) => {
                    const Icon = a.icon;
                    return (
                      <li key={a.id} className={`${checkoutInPopup ? 'overflow-hidden rounded-xl border border-slate-200 bg-white' : 'px-3 py-3 flex items-start gap-3'}`} data-testid={`subscription-alert-${a.id}`}>
                        {!checkoutInPopup && <span className={`w-9 h-9 flex items-center justify-center shrink-0 rounded-xl ${TONES[a.tone]}`}><Icon className="w-4 h-4" /></span>}
                        <div className="min-w-0 flex-1">
                          <div className={checkoutInPopup ? 'border-b border-slate-100 px-4 py-3' : ''}>
                            {checkoutInPopup && <div className="mb-3 flex items-center justify-between gap-2">
                              <span className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wide text-slate-500"><Icon className="h-4 w-4 text-orange-600" /> {a.invoice ? 'Abonnementsfactuur' : 'Abonnementsmelding'}</span>
                              <span className={`rounded-full px-2 py-1 text-[10px] font-semibold ${TONES[a.tone]}`}>{a.invoice ? a.overdue ? 'Achterstallig' : 'Openstaand' : 'Let op'}</span>
                            </div>}
                            <p className="text-sm font-bold text-slate-900">{a.title}</p>
                            {checkoutInPopup && a.invoice?.kind === 'plan_change' && <p className="mt-1 text-xs font-medium text-orange-600">
                              Aangevraagd pakket: {a.invoice.plan === me?.pending_plan_id ? me.pending_plan?.name || a.invoice.plan : a.invoice.plan}
                            </p>}
                            {checkoutInPopup && a.invoice ? (
                              <div className="mt-2 flex flex-wrap justify-between gap-2 text-[11px] text-slate-500">
                                <p className="font-mono">{billingInvoiceReference(a.invoice)}</p>
                                <p>{billingInvoiceDate(a.invoice.period_start)} t/m {billingInvoiceDate(a.invoice.period_end)}</p>
                              </div>
                            ) : <p className="text-[11px] text-slate-500 mt-0.5">{a.text}</p>}
                          </div>
                          {a.invoice && (
                            <div className={checkoutInPopup ? 'space-y-2 px-4 py-3 text-xs tabular-nums text-slate-500' : 'mt-2 space-y-0.5 text-xs text-slate-600'}>
                              <p className={checkoutInPopup ? 'flex flex-wrap justify-between gap-x-3' : ''}><span>Factuurbedrag: </span><span>{fmt(a.invoice.amount, a.invoice.currency)}</span></p>
                              <p className={checkoutInPopup ? 'flex flex-wrap justify-between gap-x-3' : ''}><span>Betaald: </span><span>{fmt(a.invoice.paid_amount ?? Math.max(Number(a.invoice.amount || 0) - billingInvoiceBalance(a.invoice), 0), a.invoice.currency)}</span></p>
                              <p className={checkoutInPopup ? 'flex flex-wrap items-center justify-between gap-x-3 border-t border-slate-200 pt-3 font-semibold text-slate-900' : 'font-bold text-slate-900'}><span>Openstaand: </span><span className={checkoutInPopup ? 'text-xl font-bold tracking-tight' : ''}>{fmt(billingInvoiceBalance(a.invoice), a.invoice.currency)}</span></p>
                              {a.invoice.due_date && <p className={a.overdue ? 'font-bold text-red-600' : ''}>
                                {a.overdue ? 'Achterstallig sinds' : 'Uiterlijk betalen'}: {billingInvoiceDate(a.invoice.due_date)}
                                {checkoutInPopup && <span className="mt-1 block text-[11px] font-normal text-slate-500">Betaaltermijn voor deze factuur.</span>}
                              </p>}
                            </div>
                          )}
                          {!checkoutInPopup && (a.pay || a.bankPay) && (
                            <div className="flex flex-wrap gap-1.5 mt-2">
                              {a.pay && <>
                                <button onClick={() => pay(a.invoice, 'card')} data-testid={`subscription-pay-card-${a.id}`}
                                  className="h-8 px-2.5 rounded-lg bg-[#FF5C00] hover:bg-[#E05200] text-white text-[11px] font-bold inline-flex items-center gap-1 transition-colors">
                                  <CreditCard className="w-3.5 h-3.5" /> Creditcard
                                </button>
                                <button onClick={() => pay(a.invoice, 'ideal')} data-testid={`subscription-pay-ideal-${a.id}`}
                                  className="h-8 px-2.5 rounded-lg bg-[#CC0066] hover:bg-[#B0005A] text-white text-[11px] font-bold inline-flex items-center gap-1 transition-colors">
                                  <Landmark className="w-3.5 h-3.5" /> iDEAL
                                </button>
                              </>}
                              {a.bankPay && (
                                <button onClick={() => payByBank(a.invoice)} data-testid={`subscription-pay-bank-${a.id}`}
                                  className="h-8 px-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-white text-[11px] font-bold inline-flex items-center gap-1 transition-colors">
                                  <Landmark className="w-3.5 h-3.5" /> Bankoverschrijving
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
              {checkoutInPopup && paidInvoices.length > 0 && (
                <details className="rounded-xl border border-slate-200 bg-white px-5 py-4" data-testid="subscription-invoice-history">
                  <summary className="cursor-pointer text-xs font-medium text-slate-600">Betaalde facturen ({paidInvoices.length})</summary>
                  <ul className="mt-3 space-y-3">
                    {paidInvoices.map((invoice) => <li key={invoice.id} className="text-xs text-slate-500">
                      <p className="font-bold text-slate-900">{billingInvoiceTitle(invoice)}</p>
                      <p>{billingInvoiceReference(invoice)} · {billingInvoiceDate(invoice.period_start)} t/m {billingInvoiceDate(invoice.period_end)}</p>
                      <p className="font-bold text-emerald-700">Betaald: {fmt(invoice.amount, invoice.currency)}</p>
                    </li>)}
                  </ul>
                </details>
              )}
            </div>
            {checkoutInPopup ? invoiceToPay && (
              <div data-testid="subscription-panel-footer" className="shrink-0 border-t border-slate-100 bg-white px-5 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))]">
                {payableInvoices.length > 1 && <label className="mb-3 block text-xs font-bold text-slate-600">
                  Te betalen factuur
                  <select value={invoiceToPay.id} onChange={(event) => setSelectedInvoiceId(event.target.value)} data-testid="subscription-invoice-select"
                    className="mt-1 block min-h-11 w-full min-w-0 rounded-xl border border-slate-200 bg-white px-3 text-sm text-slate-900">
                    {payableInvoices.map((invoice) => <option key={invoice.id} value={invoice.id}>
                      {billingInvoiceTitle(invoice)} · {billingInvoiceReference(invoice)} · {fmt(billingInvoiceBalance(invoice), invoice.currency)}
                    </option>)}
                  </select>
                </label>}
                <button type="button" onClick={() => openCheckout(invoiceToPay)} data-testid={`subscription-pay-${invoiceToPay.id}`}
                  className="inline-flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-[#FF5C00] px-5 text-sm font-black text-white transition-colors hover:bg-[#E05200]">
                  <CreditCard className="h-4 w-4" /> Betalen <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            ) : <button onClick={goSub} data-testid="subscription-panel-open"
              className="shrink-0 w-full px-4 py-3 border-t border-orange-100 bg-slate-50/60 hover:bg-orange-50 text-sm font-bold text-[#FF5C00] flex items-center justify-center gap-1 transition-colors">
              Naar Mijn abonnement <ChevronRight className="w-4 h-4" />
            </button>}
        </SubscriptionPanel>
      )}
      {plansOpen && (
        <SubscriptionDialog testId="subscription-plans" titleId="subscription-plans-title" onClose={closePlans} wide>
          <header className="kiosk-theme-header flex shrink-0 items-center justify-between gap-3 border-b border-slate-100 px-5 pb-4 pt-[max(1rem,env(safe-area-inset-top,0px))]">
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-orange-100"><ArrowUpDown className="h-7 w-7 text-orange-600" strokeWidth={2.5} /></span>
              <div>
                <h2 id="subscription-plans-title" className="text-xl font-black leading-tight text-slate-900">Pakket wijzigen</h2>
                <p className="mt-1 text-sm leading-tight text-slate-500">Vergelijk uw pakketten</p>
              </div>
            </div>
            <button type="button" onClick={closePlans} aria-label="Pakketkeuze sluiten"
              className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-slate-100 text-slate-700 hover:bg-slate-200">
              <X className="h-7 w-7" />
            </button>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-white px-5 py-4 pb-[max(1rem,env(safe-area-inset-bottom,0px))]">
            <Suspense fallback={<p role="status">Pakketten laden...</p>}><MijnAbonnement plansOnly /></Suspense>
          </div>
        </SubscriptionDialog>
      )}
      {detailsOpen && (
        <SubscriptionDialog testId="subscription-details" titleId="subscription-details-title" onClose={closeDetails} wide>
          <header className="kiosk-theme-header flex shrink-0 items-center justify-between gap-3 border-b border-slate-100 px-5 pb-4 pt-[max(1rem,env(safe-area-inset-top,0px))]">
            <h2 id="subscription-details-title" className="text-xl font-black text-slate-900">Abonnement beheren</h2>
            <button type="button" onClick={closeDetails} aria-label="Abonnementsbeheer sluiten"
              className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-slate-100 text-slate-700 hover:bg-slate-200">
              <X className="h-7 w-7" />
            </button>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-white px-5 py-4 pb-[max(1rem,env(safe-area-inset-bottom,0px))]">
            <Suspense fallback={<p role="status">Abonnement laden...</p>}>
              <MijnAbonnement returnTo={subscriptionReturnPath} onTrialChoice={load} />
            </Suspense>
          </div>
        </SubscriptionDialog>
      )}
      {checkoutInvoice && <SubscriptionCheckout key={checkoutInvoice} invoiceId={checkoutInvoice} onClose={closeCheckout} onReset={resetCheckout} onPaid={() => { load(); window.dispatchEvent(new Event('surirent:subscription-payment')); }} returnPath={kioskCheckoutBasePath(location)} />}
    </div>
  );
}
