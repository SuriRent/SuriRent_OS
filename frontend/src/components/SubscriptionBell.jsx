import { lazy, Suspense, useState, useEffect, useCallback, useId, useRef, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { Bell, Crown, ArrowUpDown, X, CheckCircle2, CreditCard, Landmark, AlertTriangle, Receipt, Clock, ChevronRight } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { useBrandedSlug } from '../lib/branded-nav';
import { useAdminEvents } from '../lib/admin-events';
import { billingInvoiceBalance } from '../lib/registration-payment';
import { billingInvoiceDate, billingInvoiceTitle, billingInvoiceReference, billingInvoiceOverdue, billingOpenInvoiceTotals, isBillingInvoiceOpen } from '../lib/billing-invoices';
import useVisualViewportPosition from '../lib/use-visual-viewport-position';
import Modal from './Modal';
import { EmbeddedRegistrationCheckout } from './RegistrationShell';
import { KIOSK_CHECKOUT_PARAM, clearKioskCheckout, kioskCheckoutBasePath, saveKioskCheckout } from '../lib/kiosk-subscription-checkout';

const SaaSRegistrationPayment = lazy(() => import('../pages/SaaSRegistrationPayment'));
const MijnAbonnement = lazy(() => import('../pages/vastgoed/admin/MijnAbonnement'));

function SubscriptionDialog({ id, testId, titleId, onClose, children }) {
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
      <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-slate-950/60 backdrop-blur-sm md:p-6"
        data-testid={`${testId}-backdrop`} onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
        <section ref={dialog} id={id} data-testid={testId} role="dialog" aria-modal="true" aria-labelledby={titleId}
          className="flex h-full w-full flex-col overflow-hidden bg-white shadow-2xl md:h-auto md:max-h-[calc(100dvh-48px)] md:max-w-2xl md:rounded-2xl">
          {children}
        </section>
      </div>
    </Modal>
  );
}

function SubscriptionCheckout({ invoiceId, onClose, onReset, onPaid }) {
  const embedded = useMemo(() => ({ onPaid }), [onPaid]);
  return (
    <SubscriptionDialog testId="subscription-checkout" titleId="subscription-checkout-title" onClose={onClose}>
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-100 px-5 pb-4 pt-[max(1rem,env(safe-area-inset-top,0px))]">
        <h2 id="subscription-checkout-title" className="text-xl font-black text-slate-900">Abonnement betalen</h2>
        <button type="button" onClick={onClose} aria-label="Betaalvenster sluiten"
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-slate-700 hover:bg-slate-200">
          <X className="h-5 w-5" />
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 pb-[max(1rem,env(safe-area-inset-bottom,0px))] md:p-6" data-testid="subscription-checkout-body">
        <EmbeddedRegistrationCheckout.Provider value={embedded}>
          <Suspense fallback={<p role="status">Betaalgegevens laden...</p>}>
            <SaaSRegistrationPayment invoiceId={invoiceId} embedded onBack={onClose} onReset={onReset} />
          </Suspense>
        </EmbeddedRegistrationCheckout.Provider>
      </div>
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
  : `${c} ${Number(n || 0).toLocaleString('nl-NL')}`);
const fmtDate = (s) => (s ? new Date(s).toLocaleDateString('nl-NL', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');

// Bouwt de abonnementsmeldingen: verlopen, proef/vernieuwing bijna, open facturen.
function buildAlerts(me, invoices, stripeOn, bankOn) {
  const out = [];
  if (!me) return out;
  const now = Date.now();
  if (me.status === 'expired') {
    out.push({ id: 'expired', tone: 'red', icon: AlertTriangle, title: 'Abonnement verlopen', text: 'Betaal de openstaande factuur om uw abonnement direct te heractiveren.' });
  } else if (me.status === 'trial' && me.days_left != null && me.days_left <= 7) {
    out.push({ id: 'trial', tone: 'amber', icon: Clock, title: `Proefperiode eindigt over ${me.days_left} ${me.days_left === 1 ? 'dag' : 'dagen'}`, text: `Op ${fmtDate(me.trial_ends_at)}. Rond de eerste betaling af om door te gaan.` });
  } else if (me.status === 'active' && me.renews_at && new Date(me.renews_at) - now < 7 * DAY) {
    out.push({ id: 'renew', tone: 'amber', icon: Clock, title: 'Abonnement verloopt binnenkort', text: `Vernieuwing op ${fmtDate(me.renews_at)}.` });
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
  const [stripeOn, setStripeOn] = useState(false);
  const [bankOn, setBankOn] = useState(false);
  const [open, setOpen] = useState(false);
  const [plansOpen, setPlansOpen] = useState(false);
  const [checkoutInvoice, setCheckoutInvoice] = useState(() => checkoutInPopup
    ? new URLSearchParams(location.search).get(KIOSK_CHECKOUT_PARAM) : null);
  const [checkoutError, setCheckoutError] = useState('');
  const triggerRef = useRef(null);
  const panelRef = useRef(null);
  const panelId = useId();
  const subPath = `${slug ? `/c/${slug}` : ''}/admin/instellingen#abonnement`;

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
  const count = alerts.length;
  const urgent = alerts.some((a) => a.tone === 'red');
  const invoiceTotals = billingOpenInvoiceTotals(invoices);
  const paidInvoices = invoices.filter((invoice) => invoice.status === 'paid');
  const TriggerIcon = checkoutInPopup ? Crown : Bell;
  const closePanel = useCallback(() => {
    setOpen(false);
    triggerRef.current?.querySelector('button')?.focus();
  }, []);
  const closePlans = useCallback(() => {
    setPlansOpen(false);
    load();
    triggerRef.current?.querySelector('button')?.focus();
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

  return (
    <div className="relative" ref={triggerRef} data-testid="subscription-bell-wrapper">
      <button type="button" onClick={() => setOpen((v) => !v)} data-testid="subscription-bell-btn"
        aria-expanded={open} aria-controls={open ? panelId : undefined}
        aria-label={checkoutInPopup ? `Abonnement${count > 0 ? `, ${count} ${count === 1 ? 'melding' : 'meldingen'}` : ''}` : count > 0 ? `${count} abonnementsmeldingen` : 'Geen abonnementsmeldingen'}
        className={`relative ${compact ? 'w-8 h-8 rounded-full' : 'w-12 h-12 md:w-14 md:h-14 landscape:w-10 landscape:h-10 rounded-2xl landscape:rounded-xl'} flex items-center justify-center transition-colors active:scale-95 ${
          count > 0
            ? (urgent ? 'bg-red-50 text-red-600 hover:bg-red-100' : 'bg-orange-50 text-[#FF5C00] hover:bg-orange-100')
            : 'bg-white text-slate-500 hover:bg-orange-50 hover:text-[#FF5C00] border border-slate-200/70'}`}>
        <TriggerIcon className={compact ? 'w-5 h-5' : 'w-6 h-6 md:w-7 md:h-7 landscape:w-5 landscape:h-5'} strokeWidth={count > 0 ? 2.4 : 2} />
        {count > 0 && (
          <>
            <span className={`absolute -top-1 -right-1 ${compact ? 'min-w-[16px] h-[16px] px-1 text-[9px]' : 'min-w-[20px] h-[20px] px-1.5 text-[10px]'} rounded-full text-white font-black flex items-center justify-center ring-2 ring-[#F7F8FA] ${urgent ? 'bg-red-500' : 'bg-[#FF5C00]'}`}
              data-testid="subscription-bell-count">{count > 9 ? '9+' : count}</span>
            {urgent && <span className={`absolute -top-1 -right-1 ${compact ? 'w-[16px] h-[16px]' : 'w-[20px] h-[20px]'} rounded-full bg-red-400 opacity-60 animate-ping`} />}
          </>
        )}
      </button>

      {open && (
        <SubscriptionPanel kiosk={checkoutInPopup} panelRef={panelRef} id={panelId} onClose={closePanel}>
            <div className={`shrink-0 bg-gradient-to-br from-[#FFF4EC] to-[#FFE6D3] border-b border-orange-100 flex items-center justify-between gap-2 ${checkoutInPopup ? 'px-5 pb-4 pt-[max(1rem,env(safe-area-inset-top,0px))]' : 'px-4 py-3'}`}>
              <div className="min-w-0">
                <h2 id="subscription-panel-title" className={`${checkoutInPopup ? 'text-xl' : 'text-sm'} font-black text-slate-900 truncate`}>Abonnement {count > 0 && <span className={urgent ? 'text-red-500' : 'text-[#FF5C00]'}>({count})</span>}</h2>
                {me?.plan?.name && <p className="text-[11px] text-slate-500 truncate">{me.plan.name} · {fmt(me.monthly_amount, me.currency)}/maand</p>}
              </div>
              <button type="button" onClick={closePanel} className={`${checkoutInPopup ? 'h-11 w-11 rounded-xl bg-white/70' : 'w-7 h-7 rounded-full'} shrink-0 hover:bg-white/60 flex items-center justify-center`} aria-label={checkoutInPopup ? 'Abonnement sluiten' : 'Sluiten'} data-testid="subscription-panel-close">
                <X className={checkoutInPopup ? 'h-5 w-5 text-slate-700' : 'w-3.5 h-3.5 text-slate-500'} />
              </button>
            </div>

            <div className={checkoutInPopup ? 'min-h-0 flex-1 overflow-y-auto overscroll-contain' : 'min-h-0 max-h-[60vh] overflow-y-auto'}>
              {checkoutError && <p role="alert" className="px-4 py-3 text-sm text-red-700">{checkoutError}</p>}
              {invoiceTotals.length > 0 && (
                <div className="border-b border-orange-100 bg-orange-50/50 px-4 py-3" data-testid="subscription-open-total">
                  <p className="text-xs font-bold text-slate-600">Totaal openstaand</p>
                  {invoiceTotals.map(({ currency, balance }) => <p key={currency} className="text-base font-black text-slate-900">{fmt(balance, currency)}</p>)}
                </div>
              )}
              {count === 0 ? (
                <div className="px-4 py-8 text-center" data-testid="subscription-empty">
                  <div className="w-12 h-12 rounded-full bg-emerald-50 flex items-center justify-center mx-auto mb-2">
                    <CheckCircle2 className="w-6 h-6 text-emerald-500" strokeWidth={2.4} />
                  </div>
                  <p className="text-sm font-bold text-slate-900">Alles is betaald</p>
                  <p className="text-xs text-slate-500 mt-1">Geen openstaande facturen voor uw abonnement.</p>
                </div>
              ) : (
                <ul className="divide-y divide-orange-50">
                  {alerts.map((a) => {
                    const Icon = a.icon;
                    return (
                      <li key={a.id} className="px-3 py-3 flex items-start gap-3" data-testid={`subscription-alert-${a.id}`}>
                        <span className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${TONES[a.tone]}`}><Icon className="w-4 h-4" /></span>
                        <div className="min-w-0 flex-1">
                          <p className="text-sm font-bold text-slate-900">{a.title}</p>
                          <p className="text-[11px] text-slate-500 mt-0.5">{a.text}</p>
                          {a.invoice && (
                            <div className="mt-2 space-y-0.5 text-xs text-slate-600">
                              <p>Factuurbedrag: {fmt(a.invoice.amount, a.invoice.currency)}</p>
                              <p>Betaald: {fmt(a.invoice.paid_amount ?? Math.max(Number(a.invoice.amount || 0) - billingInvoiceBalance(a.invoice), 0), a.invoice.currency)}</p>
                              <p className="font-bold text-slate-900">Openstaand: {fmt(billingInvoiceBalance(a.invoice), a.invoice.currency)}</p>
                              {a.invoice.due_date && <p className={a.overdue ? 'font-bold text-red-600' : ''}>
                                {a.overdue ? 'Achterstallig sinds' : 'Uiterlijk betalen'}: {billingInvoiceDate(a.invoice.due_date)}
                              </p>}
                            </div>
                          )}
                          {checkoutInPopup && a.invoice ? (
                            <button type="button" onClick={() => openCheckout(a.invoice)} data-testid={`subscription-pay-${a.id}`}
                              className="mt-2 inline-flex min-h-11 items-center gap-2 rounded-xl bg-[#FF5C00] px-4 py-2 text-sm font-bold text-white hover:bg-[#E05200]">
                              <CreditCard className="h-4 w-4" /> Betalen
                            </button>
                          ) : (a.pay || a.bankPay) && (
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
                <details className="border-t border-slate-100 px-4 py-3" data-testid="subscription-invoice-history">
                  <summary className="cursor-pointer text-sm font-bold text-slate-700">Betaalde facturen ({paidInvoices.length})</summary>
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
            {checkoutInPopup ? (
              <div className="shrink-0 border-t border-orange-100 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))]">
                <button type="button" onClick={() => { setOpen(false); setPlansOpen(true); }} data-testid="subscription-change-plan"
                  className="flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-[#FF5C00] px-3 py-3 text-sm font-bold text-white hover:bg-[#E05200]">
                  <ArrowUpDown className="h-4 w-4 shrink-0" /> Pakket upgraden of downgraden
                </button>
              </div>
            ) : <button onClick={goSub} data-testid="subscription-panel-open"
              className="shrink-0 w-full px-4 py-3 border-t border-orange-100 bg-slate-50/60 hover:bg-orange-50 text-sm font-bold text-[#FF5C00] flex items-center justify-center gap-1 transition-colors">
              Naar Mijn abonnement <ChevronRight className="w-4 h-4" />
            </button>}
        </SubscriptionPanel>
      )}
      {plansOpen && (
        <SubscriptionDialog testId="subscription-plans" titleId="subscription-plans-title" onClose={closePlans}>
          <header className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-100 px-5 pb-4 pt-[max(1rem,env(safe-area-inset-top,0px))]">
            <h2 id="subscription-plans-title" className="text-xl font-black text-slate-900">Pakket wijzigen</h2>
            <button type="button" onClick={closePlans} aria-label="Pakketkeuze sluiten"
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-slate-700 hover:bg-slate-200">
              <X className="h-5 w-5" />
            </button>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 pb-[max(1rem,env(safe-area-inset-bottom,0px))] md:p-6">
            <Suspense fallback={<p role="status">Pakketten laden...</p>}><MijnAbonnement plansOnly /></Suspense>
          </div>
        </SubscriptionDialog>
      )}
      {checkoutInvoice && <SubscriptionCheckout key={checkoutInvoice} invoiceId={checkoutInvoice} onClose={closeCheckout} onReset={resetCheckout} onPaid={load} />}
    </div>
  );
}
