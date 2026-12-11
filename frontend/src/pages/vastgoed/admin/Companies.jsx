import { useState, useEffect, useCallback, useRef, Fragment } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Plus, Trash2, Pencil, X, Check, Loader2, Building2, Users, KeySquare,
  Search, RefreshCw, ArrowUpRight, CalendarDays,
  Banknote, CheckCircle2, CreditCard, Mail, Phone, MapPin, AlertCircle, LogIn, Clock3,
  Landmark, Receipt, Upload, QrCode,
} from 'lucide-react';
import { api, formatError } from '../../../lib/api';
import { useAuth } from '../../../lib/auth';
import { getKioskApartmentPage, getKioskSwipePage } from '../kiosk-apartment-pagination';
import SaasPageHeader from './SaasPageHeader';

const BILLING_STATUSES = {
  pending_payment: { label: 'Wacht op betaling', className: 'bg-amber-50 text-amber-700 ring-amber-200' },
  trial: { label: 'Proefperiode', className: 'bg-amber-50 text-amber-700 ring-amber-200' },
  active: { label: 'Actief abonnement', className: 'bg-emerald-50 text-emerald-700 ring-emerald-200' },
  expired: { label: 'Verlopen', className: 'bg-red-50 text-red-700 ring-red-200' },
  past_due: { label: 'Betaling open', className: 'bg-amber-50 text-amber-700 ring-amber-200' },
  cancelled: { label: 'Opgezegd', className: 'bg-slate-100 text-slate-600 ring-slate-200' },
};
const PLATFORM_COMPANY_SLUG = 'surirent';

const formatDate = (value) => {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleDateString('nl-NL', { day: 'numeric', month: 'long', year: 'numeric' });
};
const OPEN_INVOICE_EXCLUDED_STATUSES = ['paid', 'merged', 'superseded', 'cancelled', 'void'];
const invoiceBalance = (invoice) => {
  const balance = Number(invoice.balance_due ?? (Number(invoice.amount || 0) - Number(invoice.paid_amount || 0)));
  return Number.isFinite(balance) ? Math.max(0, balance) : 0;
};
const invoiceBankPaymentAmount = (invoice) => {
  const plans = [...(invoice.payment_plans || [])]
    .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
  for (const plan of plans) {
    const next = [...(plan.schedule || [])]
      .sort((a, b) => (a.due_date || '').localeCompare(b.due_date || '') || (a.seq || 0) - (b.seq || 0))
      .find((term) => term.status !== 'paid' && Number(term.amount || 0) > Number(term.paid_amount || 0));
    if (next) return Number(next.amount) - Number(next.paid_amount || 0);
  }
  return invoiceBalance(invoice);
};
const formatInvoiceAmount = (amount, currency) => `${currency || 'SRD'} ${Number(amount || 0).toLocaleString('nl-NL', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
})}`;

function CompanyPaymentWizard({ company, onClose, onPaid }) {
  const navigate = useNavigate();
  const fileRef = useRef(null);
  const [step, setStep] = useState(1);
  const [invoices, setInvoices] = useState([]);
  const [selectedIds, setSelectedIds] = useState([]);
  const [methods, setMethods] = useState([]);
  const [method, setMethod] = useState('card');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [bankDetails, setBankDetails] = useState(null);
  const [paymentResult, setPaymentResult] = useState(null);

  useEffect(() => {
    let active = true;
    Promise.all([
      api.get('/superadmin/subscription-invoices'),
      api.get('/saas-stripe/public-config'),
      api.get('/saas-uni5pay/public-config').catch(() => ({ data: {} })),
    ]).then(([invoiceResponse, stripeResponse, uni5payResponse]) => {
      if (!active) return;
      const openInvoices = (Array.isArray(invoiceResponse.data) ? invoiceResponse.data : [])
        .filter((invoice) => invoice.company_id === company.id
          && !OPEN_INVOICE_EXCLUDED_STATUSES.includes(invoice.status)
          && invoiceBalance(invoice) > 0)
        .sort((a, b) => String(a.period_start || a.created_at).localeCompare(String(b.period_start || b.created_at)));
      setInvoices(openInvoices);
      const availableMethods = stripeResponse.data?.enabled
        ? (stripeResponse.data.methods || []).filter((item) => ['card', 'ideal'].includes(item))
        : [];
      const uni5payMethods = uni5payResponse.data?.enabled
        ? (uni5payResponse.data.methods || []).map((item) => `uni5pay_${item}`)
        : [];
      setMethods([...availableMethods, ...uni5payMethods]);
      setMethod(availableMethods[0] || 'bank');
    }).catch((e) => {
      if (active) setError(formatError(e, 'Facturen of betaalmethoden konden niet worden geladen.'));
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [company.id]);

  const selectedInvoices = invoices.filter((invoice) => selectedIds.includes(invoice.id));
  const currency = selectedInvoices[0]?.currency || 'SRD';
  const total = selectedInvoices.reduce((sum, invoice) => sum + invoiceBalance(invoice), 0);
  const confirmationAmount = method === 'bank' && selectedInvoices.length === 1
    ? invoiceBankPaymentAmount(selectedInvoices[0]) : total;

  const toggleInvoice = (invoice) => {
    setError('');
    if (selectedIds.includes(invoice.id)) {
      setSelectedIds((ids) => ids.filter((id) => id !== invoice.id));
      return;
    }
    if (selectedInvoices.length > 0 && selectedInvoices[0].currency !== invoice.currency) {
      setError('Facturen met verschillende valuta kunnen niet samen worden betaald.');
      return;
    }
    setSelectedIds((ids) => [...ids, invoice.id]);
  };

  const continueToCheckout = async () => {
    setError('');
    if (selectedIds.length === 0) return;
    if (method.startsWith('uni5pay_')) {
      if (currency.toUpperCase() !== 'SRD') {
        setError('Uni5Pay+ is alleen beschikbaar voor facturen in SRD.');
        return;
      }
      const back = encodeURIComponent('/admin/companies');
      const ids = encodeURIComponent(selectedIds.join(','));
      navigate(`/saas/uni5pay/selectie?ids=${ids}&method=${method.slice('uni5pay_'.length)}&back=${back}`);
      return;
    }
    if (methods.includes(method)) {
      const back = encodeURIComponent('/admin/companies');
      const ids = encodeURIComponent(selectedIds.join(','));
      navigate(`/saas/checkout/selectie?ids=${ids}&method=${method}&back=${back}`);
      return;
    }
    if (!['bank', 'cash'].includes(method)) return;
    if (selectedInvoices.length !== 1) {
      setError('Bankoverschrijving en contant betalen verwerken één factuur tegelijk. Selecteer één factuur.');
      return;
    }
    if (method === 'cash') {
      setBusy(true);
      try {
        const { data } = await api.post(`/superadmin/subscription-invoices/${selectedInvoices[0].id}/cash-payment`);
        setPaymentResult({ ...data, method: 'cash' });
        setStep(4);
        await onPaid?.();
      } catch (e) {
        setError(formatError(e, 'De contante betaling kon niet worden geregistreerd.'));
      } finally {
        setBusy(false);
      }
      return;
    }
    if (currency.toUpperCase() !== 'SRD') {
      setError('Bankoverschrijving is momenteel alleen beschikbaar voor facturen in SRD.');
      return;
    }
    setBusy(true);
    try {
      const { data } = await api.get('/billing/bank-details');
      setBankDetails(data);
      setPaymentResult(null);
      setStep(4);
    } catch (e) {
      setError(formatError(e, 'Bankgegevens konden niet worden geladen.'));
    } finally {
      setBusy(false);
    }
  };

  const uploadBankProof = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      setError('Het betaalbewijs mag maximaal 5 MB zijn.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const form = new FormData();
      form.append('file', file);
      form.append('invoice_id', selectedInvoices[0].id);
      form.append('target_company_id', company.id);
      const { data } = await api.post('/billing/me/bank-confirm', form, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      setPaymentResult({ ...data, method: 'bank' });
      if (data.status === 'paid') await onPaid?.();
    } catch (e) {
      setError(formatError(e, 'Het betaalbewijs kon niet worden gecontroleerd.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[70] bg-[#f0f1f3] flex"
      data-testid="company-payment-wizard">
      <section role="dialog" aria-modal="true" aria-labelledby="company-payment-title"
        className="company-payment-shell">
        <div className="company-payment-header">
          <div className="company-payment-brand"><Building2 size={30} /><strong>SuriRent N.V.</strong></div>
          <p className="company-payment-stage">{step === 1 ? 'Wat wilt u betalen?' : step === 2 ? 'Betaalmethode' : step === 3 ? 'Bevestigen' : 'Betaling'}</p>
          <h2 id="company-payment-title" className="ml-auto truncate text-sm font-black text-slate-900">{company.name}</h2>
          <button type="button" onClick={onClose} disabled={busy} aria-label="Betaalvenster sluiten"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl hover:bg-slate-100">
            <X className="h-5 w-5 text-slate-500" />
          </button>
        </div>

        <div className="company-payment-content">
          {error && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div>}

          {loading ? (
            <div className="rounded-2xl bg-white p-10 text-center text-sm text-slate-500">
              <Loader2 className="mx-auto mb-2 h-6 w-6 animate-spin text-orange-500" />Facturen laden…
            </div>
          ) : error && invoices.length === 0 ? null : invoices.length === 0 ? (
            <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center">
              <Receipt className="mx-auto mb-3 h-10 w-10 text-slate-300" />
              <p className="font-bold text-slate-800">Geen openstaande facturen</p>
              <p className="mt-1 text-sm text-slate-500">Voor {company.name} zijn er geen abonnementsfacturen om te betalen.</p>
            </div>
          ) : step === 1 ? (
            <div className="company-payment-selection">
              <div className="company-payment-list">
              <div className="mb-4 flex items-center gap-3"><span className="company-kiosk-avatar"><Building2 size={24} /></span><div><p className="text-xs font-bold uppercase tracking-wider text-slate-400">Wat wilt u betalen?</p><p className="font-black text-slate-900">{company.name}</p></div></div>
              <div className="space-y-2">
                {invoices.map((invoice) => {
                  const checked = selectedIds.includes(invoice.id);
                  return (
                    <label key={invoice.id}
                      className={`flex cursor-pointer items-start gap-3 rounded-2xl border-2 bg-white p-4 transition ${checked ? 'border-orange-400 ring-2 ring-orange-50' : 'border-slate-200 hover:border-slate-300'}`}
                      data-testid={`company-payment-invoice-${invoice.id}`}>
                      <input type="checkbox" checked={checked} onChange={() => toggleInvoice(invoice)}
                        className="mt-1 h-5 w-5 accent-[#FF5C00]" />
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-black text-slate-900">Factuur #{(invoice.invoice_number || invoice.id.slice(0, 8)).toUpperCase()}</span>
                          <span className="font-black text-orange-600">{formatInvoiceAmount(invoiceBalance(invoice), invoice.currency)}</span>
                        </span>
                        <span className="mt-1 block text-xs text-slate-500">
                          {invoice.plan || company.plan || 'Abonnement'} · {formatDate(invoice.period_start)} – {formatDate(invoice.period_end)}
                          {invoice.due_date ? ` · Vervaldatum ${formatDate(invoice.due_date)}` : ''}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
              <div className="mt-auto flex items-center justify-between rounded-xl bg-slate-100 px-4 py-3">
                <span className="text-sm font-bold text-slate-600">{selectedInvoices.length} factuur{selectedInvoices.length === 1 ? '' : 'en'} geselecteerd</span>
                <span className="font-black text-slate-900">{formatInvoiceAmount(total, currency)}</span>
              </div>
              <button type="button" onClick={() => { setError(''); setStep(2); }} disabled={!selectedIds.length}
                data-testid="company-payment-next"
                className="mt-2 flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-[#FF5C00] font-bold text-white hover:bg-[#E05200] disabled:cursor-not-allowed disabled:opacity-50">
                Direct betalen — {formatInvoiceAmount(total, currency)} <ArrowUpRight className="h-4 w-4" />
              </button>
              </div>
              <aside className="company-payment-summary">
                <p className="font-black text-slate-900">Geselecteerde facturen</p>
                <p className="mt-1 text-sm text-slate-500">Kies de facturen die u wilt betalen.</p>
                <p className="company-kiosk-amount">{formatInvoiceAmount(total, currency)}</p>
                <p className="mt-2 text-xs text-slate-500">De beschikbare betaalmethoden bepalen of meerdere facturen tegelijk kunnen worden betaald.</p>
              </aside>
            </div>
          ) : step === 2 ? (
            <>
              <div className="space-y-2">
                {selectedInvoices.map((invoice) => (
                  <div key={invoice.id} className="flex items-center justify-between gap-3 rounded-xl bg-white px-4 py-3 text-sm">
                    <span className="min-w-0 truncate font-bold text-slate-700">
                      #{(invoice.invoice_number || invoice.id.slice(0, 8)).toUpperCase()} · {invoice.plan || company.plan || 'Abonnement'}
                    </span>
                    <span className="shrink-0 font-black text-slate-900">{formatInvoiceAmount(invoiceBalance(invoice), invoice.currency)}</span>
                  </div>
                ))}
                <div className="flex items-center justify-between rounded-xl bg-slate-950 px-4 py-3 text-white">
                  <span className="font-bold">Totaal te betalen</span>
                  <span className="text-lg font-black">{formatInvoiceAmount(total, currency)}</span>
                </div>
              </div>

              {methods.length === 0 && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
                  Online betalen is niet geactiveerd. Bankoverschrijving en contant blijven beschikbaar.
                </div>
              )}
              <div className="company-payment-method-grid">
                {[
                  ...methods.map((item) => ({
                    id: item,
                    label: item === 'ideal' ? 'iDEAL via Stripe'
                      : item === 'card' ? 'Creditcard via Stripe'
                        : item === 'uni5pay_qr' ? 'Uni5Pay+ QR'
                          : 'Uni5Pay+ betaallink',
                    Icon: item === 'ideal' ? Landmark : item === 'uni5pay_qr' ? QrCode : CreditCard,
                  })),
                  { id: 'bank', label: 'Bankoverschrijving', Icon: Landmark },
                  { id: 'cash', label: 'Contant', Icon: Banknote },
                ].map(({ id, label, Icon }) => {
                  const selected = method === id;
                  return (
                    <button key={id} type="button" onClick={() => { setMethod(id); setError(''); }}
                      className={`company-payment-method ${selected ? 'is-selected' : ''}`}
                      data-testid={`company-payment-method-${id}`}>
                      <span className="flex h-16 w-16 items-center justify-center rounded-full bg-orange-50 text-orange-600"><Icon className="h-8 w-8" /></span>
                      <span className="flex-1 font-black text-slate-900">{label}</span>
                      <span className={`h-5 w-5 rounded-full border-2 ${selected ? 'border-orange-500 bg-orange-500 ring-2 ring-orange-100' : 'border-slate-300'}`} />
                    </button>
                  );
                })}
              </div>

              {['bank', 'cash'].includes(method) && selectedInvoices.length !== 1 && (
                <p className="rounded-xl bg-slate-100 px-3 py-2 text-xs text-slate-600">
                  Kies voor deze betaalmethode één factuur tegelijk.
                </p>
              )}
              {method === 'bank' && currency.toUpperCase() !== 'SRD' && (
                <p className="rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-800">
                  Bankoverschrijving is alleen beschikbaar voor SRD-facturen.
                </p>
              )}
              {method.startsWith('uni5pay_') && currency.toUpperCase() !== 'SRD' && (
                <p className="rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-800">
                  Uni5Pay+ is alleen beschikbaar voor SRD-facturen.
                </p>
              )}

              <div className="flex gap-2">
                <button type="button" onClick={() => { setError(''); setStep(1); }}
                  className="h-12 flex-1 rounded-xl border border-slate-200 bg-white font-bold text-slate-700 hover:bg-slate-50">
                  Terug
                </button>
                <button type="button" onClick={() => { setError(''); setStep(3); }}
                  disabled={busy || selectedIds.length === 0
                    || (['bank', 'cash'].includes(method) && selectedInvoices.length !== 1)
                    || (method === 'bank' && currency.toUpperCase() !== 'SRD')
                    || (method.startsWith('uni5pay_') && currency.toUpperCase() !== 'SRD')
                    || (!methods.includes(method) && !['bank', 'cash'].includes(method))}
                  className="flex h-12 flex-[2] items-center justify-center gap-2 rounded-xl bg-[#FF5C00] font-bold text-white hover:bg-[#E05200] disabled:cursor-not-allowed disabled:opacity-50">
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" />
                    : method === 'cash' ? <Banknote className="h-4 w-4" />
                    : method === 'bank' ? <Landmark className="h-4 w-4" />
                    : <CreditCard className="h-4 w-4" />}
                  Verder naar bevestigen
                </button>
              </div>
              {methods.includes(method) && <p className="text-center text-xs text-slate-500">
                {method.startsWith('uni5pay_')
                  ? 'De betaling wordt veilig verwerkt via Uni5Pay+ in SRD.'
                  : 'De veilige betaling wordt verwerkt via Stripe.'}
              </p>}
            </>
          ) : step === 3 ? (
            <div className="company-payment-confirm">
              <h3 className="mb-4 text-center text-base font-bold text-slate-900">Bevestig betaling</h3>
              <div className="rounded-3xl bg-white p-5 shadow-sm sm:p-8">
                <div className="rounded-2xl bg-slate-900 p-6 text-center">
                  <p className="text-xs font-bold uppercase tracking-widest text-slate-400">Te betalen</p>
                  <p className="mt-2 text-3xl font-black text-orange-400 sm:text-5xl">{formatInvoiceAmount(confirmationAmount, currency)}</p>
                </div>
                <div className="mt-4 space-y-2 text-sm">
                  <p className="flex justify-between gap-3 rounded-lg bg-slate-50 p-3"><span>Bedrijf</span><strong>{company.name}</strong></p>
                  <p className="flex justify-between gap-3 rounded-lg bg-slate-50 p-3"><span>Facturen</span><strong>{selectedInvoices.length}</strong></p>
                  <p className="flex justify-between gap-3 rounded-lg bg-slate-50 p-3"><span>Betaalwijze</span><strong>{method === 'cash' ? 'Contant' : method === 'bank' ? 'Bankoverschrijving' : method === 'ideal' ? 'iDEAL' : method === 'card' ? 'Creditcard' : 'Uni5Pay+'}</strong></p>
                </div>
                <button type="button" onClick={continueToCheckout} disabled={busy} data-testid="company-payment-confirm"
                  className="mt-4 flex min-h-14 w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-4 font-black text-white hover:bg-emerald-600 disabled:opacity-50">
                  {busy ? <Loader2 className="h-5 w-5 animate-spin" /> : <CheckCircle2 className="h-5 w-5" />} Bevestig betaling
                </button>
              </div>
            </div>
          ) : method === 'bank' ? (
            <div className="space-y-4">
              <div className="rounded-2xl border border-slate-200 bg-white p-4" data-testid="company-bank-details">
                <h3 className="font-black text-slate-900">Maak de overschrijving</h3>
                <p className="mt-1 text-sm text-slate-500">Bedrag: {formatInvoiceAmount(invoiceBankPaymentAmount(selectedInvoices[0]), selectedInvoices[0]?.currency)}</p>
                <div className="mt-3 space-y-2 text-sm">
                  <p><span className="text-slate-500">Bank:</span> <b>{bankDetails?.bank_name || '—'}</b></p>
                  <p><span className="text-slate-500">Tenaamstelling:</span> <b>{bankDetails?.account_name || '—'}</b></p>
                  <p><span className="text-slate-500">Rekeningnummer:</span> <b>{bankDetails?.account_number || '—'}</b></p>
                  {bankDetails?.swift && <p><span className="text-slate-500">SWIFT:</span> <b>{bankDetails.swift}</b></p>}
                  <p className="break-all"><span className="text-slate-500">Omschrijving:</span> <b>ABONNEMENT — {company.name} — {selectedInvoices[0]?.invoice_number || selectedInvoices[0]?.id.slice(0, 8).toUpperCase()}</b></p>
                </div>
                <p className="mt-3 text-xs text-slate-500">Upload daarna het betaalbewijs. OCR keurt een duidelijke match automatisch goed; onduidelijke bewijzen verschijnen bij Superadmin → OCR-goedkeuring.</p>
              </div>

              {paymentResult?.status === 'paid' ? (
                <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4" role="status" data-testid="company-bank-payment-paid">
                  <p className="flex items-center gap-2 font-black text-emerald-800"><CheckCircle2 className="h-5 w-5" /> Betaling is goedgekeurd</p>
                  <p className="mt-1 text-sm text-emerald-700">{paymentResult.invoice_paid ? 'Factuur betaald; abonnement geactiveerd.' : 'Betaling verwerkt; het resterende saldo blijft open.'}</p>
                  <button type="button" onClick={onClose} className="mt-3 h-10 rounded-xl bg-emerald-600 px-4 font-bold text-white">Sluiten</button>
                </div>
              ) : paymentResult?.status === 'pending_approval' ? (
                <div className="rounded-xl border border-amber-200 bg-amber-50 p-4" role="status" data-testid="company-bank-payment-pending">
                  <p className="font-black text-amber-900">Bewijs wacht op goedkeuring</p>
                  <p className="mt-1 text-sm text-amber-800">De OCR-controle kon de betaling niet met voldoende zekerheid bevestigen. Beoordeel het verzoek bij Superadmin → OCR-goedkeuring.</p>
                  <button type="button" onClick={onClose} className="mt-3 h-10 rounded-xl border border-amber-300 px-4 font-bold text-amber-900">Sluiten</button>
                </div>
              ) : (
                <>
                  <input ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp,application/pdf"
                    onChange={uploadBankProof} className="hidden" data-testid="company-bank-proof-file" />
                  <div className="flex gap-2">
                    <button type="button" onClick={() => setStep(2)} disabled={busy}
                      className="h-12 flex-1 rounded-xl border border-slate-200 bg-white font-bold text-slate-700 hover:bg-slate-50">Terug</button>
                    <button type="button" onClick={() => fileRef.current?.click()} disabled={busy}
                      className="flex h-12 flex-[2] items-center justify-center gap-2 rounded-xl bg-[#FF5C00] font-bold text-white hover:bg-[#E05200] disabled:opacity-50"
                      data-testid="company-bank-proof-upload">
                      {busy ? <><Loader2 className="h-4 w-4 animate-spin" /> OCR controleert…</> : <><Upload className="h-4 w-4" /> Upload betaalbewijs</>}
                    </button>
                  </div>
                  <p className="text-center text-xs text-slate-500">JPG, PNG, WEBP of PDF · maximaal 5 MB</p>
                </>
              )}
            </div>
          ) : (
            <div className="space-y-4 rounded-2xl border border-emerald-200 bg-emerald-50 p-5" role="status" data-testid="company-cash-payment-success">
              <p className="flex items-center gap-2 font-black text-emerald-800"><CheckCircle2 className="h-5 w-5" /> Contante betaling geregistreerd</p>
              <p className="text-sm text-emerald-700">{paymentResult?.invoice_paid ? 'De factuur is betaald en het abonnement is geactiveerd.' : 'De betaling is geboekt; het resterende factuursaldo blijft open.'}</p>
              <button type="button" onClick={onClose} className="h-10 rounded-xl bg-emerald-600 px-4 font-bold text-white">Sluiten</button>
            </div>
          )}
        </div>
        <nav className="company-payment-dock" aria-label="Betaalstappen">
          <button type="button" disabled={busy} onClick={() => {
            setError('');
            if (step === 1 || (step === 4 && paymentResult)) onClose();
            else setStep(step === 4 ? 2 : step - 1);
          }}><ArrowUpRight size={20} className="rotate-180" />Terug</button>
          <button type="button" disabled={busy} onClick={onClose}><CreditCard size={20} />Overzicht</button>
          <button type="button" className="is-active" disabled={busy}><Banknote size={20} />Betalen</button>
          <button type="button" disabled={busy} onClick={onClose}><X size={20} />Sluiten</button>
        </nav>
      </section>
    </div>
  );
}

function CompanyDetails({ company, plan, selected, onClose, onEdit, onSelect, onOpenAsCustomer, onChanged, onPay, onDelete, invoices, invoicesLoading, invoicesError, onRetryInvoices }) {
  const [busy, setBusy] = useState('');
  const [view, setView] = useState('overview');
  const [error, setError] = useState('');
  const [days, setDays] = useState(14);
  const [copyStatus, setCopyStatus] = useState('');
  const status = BILLING_STATUSES[company.billing_status] || {
    label: company.billing_status || 'Onbekend',
    className: 'bg-slate-100 text-slate-600 ring-slate-200',
  };
  const companyInvoices = invoices.filter((invoice) => invoice.company_id === company.id
    && !OPEN_INVOICE_EXCLUDED_STATUSES.includes(String(invoice.status || '').toLowerCase())
    && invoiceBalance(invoice) > 0);
  const totals = companyInvoices.reduce((result, invoice) => {
    const currency = invoice.currency || 'SRD';
    result[currency] = (result[currency] || 0) + invoiceBalance(invoice);
    return result;
  }, {});

  const runAction = async (action, path, body) => {
    setBusy(action);
    setError('');
    try {
      await api.post(path, body);
      await onChanged();
    } catch (e) {
      setError(formatError(e));
    } finally {
      setBusy('');
    }
  };

  const cancelSubscription = () => {
    if (!window.confirm(`Weet je zeker dat je het abonnement van ${company.name} wilt opzeggen?`)) return;
    runAction('cancel', `/companies/${company.id}/cancel-subscription`);
  };

  const openCustomerEnvironment = async () => {
    setError('');
    try {
      await onOpenAsCustomer(company);
    } catch (e) {
      setError(formatError(e, 'Klantomgeving kon niet worden geopend'));
    }
  };

  const copyCompanyId = async () => {
    try {
      await navigator.clipboard.writeText(company.id);
      setCopyStatus('Bedrijfs-ID gekopieerd');
    } catch {
      setCopyStatus('Kopiëren is niet gelukt. Selecteer de bedrijfs-ID en kopieer deze handmatig.');
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-[#f0f1f3] flex" data-testid="company-details-overlay">
      <section role="dialog" aria-modal="true" aria-labelledby="company-details-title"
        className="relative w-full h-full overflow-y-auto bg-[#f0f1f3] pb-24">
        <div className="sticky top-0 z-10 bg-white/95 backdrop-blur border-b border-slate-200 px-5 sm:px-6 py-3 flex items-center justify-between">
          <div className="min-w-0">
            <p className="text-xs uppercase tracking-[0.18em] font-extrabold text-orange-600">Bedrijfsbeheer</p>
            <h2 id="company-details-title" className="text-xl font-black text-slate-900 truncate">{company.name}</h2>
          </div>
          <button type="button" onClick={onClose} aria-label="Sluiten" className="w-10 h-10 rounded-xl hover:bg-slate-100 flex items-center justify-center">
            <X className="w-5 h-5 text-slate-500" />
          </button>
        </div>

        <div className="p-4 sm:p-5 space-y-3">
          {error && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>}
          <div className="company-kiosk-panels" hidden={view !== 'overview'}>
            <div className="company-kiosk-detail">
              <div className="flex items-center gap-3">
                <span className="company-kiosk-avatar"><Building2 size={26} /></span>
                <div className="min-w-0"><p className="text-xs font-bold uppercase tracking-wider text-slate-400">Financieel overzicht</p>
                  <p className="text-lg font-black text-slate-900 break-words">{company.name}</p>
                  <p className="text-xs text-slate-500">{plan?.name || company.plan || 'Geen pakket'} · {status.label}</p>
                </div>
              </div>
              <div className="mt-4">
                {invoicesLoading && <p className="text-sm text-slate-500">Facturen laden…</p>}
                {invoicesError && <div role="alert" className="text-sm text-red-700">{invoicesError} <button type="button" onClick={onRetryInvoices} className="font-bold underline">Opnieuw proberen</button></div>}
                {!invoicesLoading && !invoicesError && companyInvoices.length === 0 && <p className="text-sm text-slate-500">Geen openstaande facturen.</p>}
                {!invoicesLoading && !invoicesError && companyInvoices.map((invoice) => (
                  <div key={invoice.id} className="flex items-center gap-3 border-b border-slate-100 py-3">
                    <span className="rounded-lg bg-orange-50 p-2 text-orange-600"><Receipt size={17} /></span>
                    <div className="min-w-0 flex-1"><p className="text-sm font-bold text-slate-900">{invoice.invoice_number || 'Abonnementsfactuur'}</p><p className="text-xs text-slate-500">Vervaldatum: {formatDate(invoice.due_date)}</p></div>
                    <strong className="text-sm text-slate-900">{formatInvoiceAmount(invoiceBalance(invoice), invoice.currency)}</strong>
                  </div>
                ))}
              </div>
              <div className="mt-auto border-t-2 border-slate-200 pt-3">
                <div className="flex flex-wrap justify-between gap-2 text-sm font-bold"><span>Totaal openstaand</span><span>{invoicesLoading || invoicesError ? '—' : Object.keys(totals).length ? Object.entries(totals).map(([currency, amount]) => formatInvoiceAmount(amount, currency)).join(' · ') : formatInvoiceAmount(0, company.currency)}</span></div>
                <button type="button" onClick={openCustomerEnvironment} className="mt-3 flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border border-slate-200 bg-slate-50 text-sm font-bold text-slate-700"><LogIn size={16} /> Klantomgeving openen</button>
              </div>
            </div>
            <div className="company-kiosk-payment">
              <span className="company-kiosk-wallet"><CreditCard size={30} /></span>
              <p className="mt-4 text-xs font-bold uppercase tracking-wider text-slate-400">Te betalen</p>
              {invoicesLoading ? <p className="mt-2 text-slate-500">Facturen laden…</p> : invoicesError ? <p className="mt-2 text-sm text-red-700">Bedrag niet beschikbaar</p> : Object.keys(totals).length ? Object.entries(totals).map(([currency, amount]) => <p key={currency} className="company-kiosk-amount">{formatInvoiceAmount(amount, currency)}</p>) : <p className="company-kiosk-amount">{formatInvoiceAmount(0, company.currency)}</p>}
              <button type="button" onClick={onPay} disabled={invoicesLoading || !!invoicesError || companyInvoices.length === 0}
                className="mt-5 min-h-12 w-full max-w-xs rounded-xl bg-orange-500 px-4 font-bold text-white hover:bg-orange-600 disabled:opacity-50">Volgende →</button>
            </div>
          </div>
          <div hidden={view !== 'details'} className="space-y-3">
          <h3 id="company-kiosk-management" className="pt-2 text-lg font-black text-slate-900">Bedrijfsgegevens en beheer</h3>
          <div className="rounded-2xl bg-slate-950 p-4 text-white">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="text-[11px] font-bold uppercase tracking-wider text-white/60">Pakket</p>
                <p className="text-xl font-black mt-0.5 break-words">{plan?.name || company.plan || 'Geen pakket'}</p>
                <p className="text-sm text-white/80">{company.currency || 'SRD'} {Number(company.monthly_amount || 0).toLocaleString('nl-NL')} / {company.plan_interval || 'maand'}</p>
              </div>
              <CreditCard className="w-6 h-6 text-orange-300 shrink-0" />
            </div>
            <div className="flex flex-wrap gap-2 mt-3">
              <span className={`inline-flex rounded-full px-3 py-1.5 text-xs font-extrabold ring-1 ring-inset ${status.className}`}>Abonnement: {status.label}</span>
              {company.active === false && <span className="rounded-full bg-white/10 px-3 py-1.5 text-xs font-bold text-white/90">Platformtoegang uit</span>}
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2">
            {[
              { label: 'Appartementen', value: company.stats?.apartments ?? '—', icon: Building2 },
              { label: 'Huurders', value: company.stats?.tenants ?? '—', icon: Users },
              { label: 'Gebruikers', value: company.stats?.admins ?? '—', icon: KeySquare },
            ].map((item) => {
              const Icon = item.icon;
              return <div key={item.label} className="rounded-xl bg-white border border-slate-200 p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xl font-black text-slate-900">{item.value}</p>
                  <Icon className="w-4 h-4 text-orange-600 shrink-0" />
                </div>
                <p className="text-[11px] font-bold uppercase tracking-wide text-slate-600 leading-tight">{item.label}</p>
              </div>;
            })}
          </div>

          <div className="rounded-2xl bg-white border border-slate-200 grid sm:grid-cols-2">
            <div className="p-3 flex items-start gap-2.5 border-b border-slate-100 sm:border-r">
              <Building2 className="w-4 h-4 mt-0.5 text-slate-400 shrink-0" />
              <div className="min-w-0">
                <p className="text-xs font-bold text-slate-600">Bedrijf</p>
                <p className="text-sm font-semibold text-slate-900 break-words">{company.name} <span className="text-slate-500 font-normal">/{company.slug}</span></p>
                <p className="mt-2 text-xs font-bold text-slate-600">Bedrijfs-ID</p>
                <p className="select-all break-all text-xs text-slate-700" data-testid="company-id">{company.id}</p>
                <button type="button" onClick={copyCompanyId} className="mt-1 text-xs font-bold text-orange-600 hover:underline">Kopieer bedrijfs-ID</button>
                {copyStatus && <p role="status" className="mt-1 text-xs text-slate-600">{copyStatus}</p>}
              </div>
            </div>
            <div className="p-3 flex items-start gap-2.5 border-b border-slate-100">
              <Mail className="w-4 h-4 mt-0.5 text-slate-400 shrink-0" />
              <div className="min-w-0"><p className="text-xs font-bold text-slate-600">Contact</p><p className="text-sm text-slate-900 break-all">{company.contact_email || company.owner_email || 'Geen e-mailadres opgegeven'}</p></div>
            </div>
            {company.contact_phone && <div className="p-3 flex items-start gap-2.5 border-b border-slate-100 sm:border-r"><Phone className="w-4 h-4 mt-0.5 text-slate-400 shrink-0" /><div className="min-w-0"><p className="text-xs font-bold text-slate-600">Telefoon</p><p className="text-sm text-slate-900 break-words">{company.contact_phone}</p></div></div>}
            {company.address && <div className="p-3 flex items-start gap-2.5 border-b border-slate-100"><MapPin className="w-4 h-4 mt-0.5 text-slate-400 shrink-0" /><div className="min-w-0"><p className="text-xs font-bold text-slate-600">Adres</p><p className="text-sm text-slate-900 break-words">{company.address}</p></div></div>}
            <div className="p-3 grid grid-cols-2 gap-2 sm:col-span-2">
              <div className="flex items-start gap-2"><CalendarDays className="w-4 h-4 mt-0.5 text-slate-400 shrink-0" /><div className="min-w-0"><p className="text-xs font-bold text-slate-600">Proefperiode tot</p><p className="text-sm text-slate-900">{formatDate(company.trial_ends_at)}</p></div></div>
              <div className="flex items-start gap-2"><Clock3 className="w-4 h-4 mt-0.5 text-slate-400 shrink-0" /><div className="min-w-0"><p className="text-xs font-bold text-slate-600">Verlenging</p><p className="text-sm text-slate-900">{formatDate(company.subscription_renews_at || company.next_billing_date)}</p></div></div>
            </div>
          </div>

          <div className="rounded-2xl bg-white border border-slate-200 p-3">
            <div className="grid sm:grid-cols-2 gap-2">
              <button type="button" onClick={openCustomerEnvironment} disabled={!!busy}
                className="sm:col-span-2 w-full min-h-10 rounded-xl bg-slate-950 hover:bg-slate-800 text-white font-bold text-sm flex items-center justify-center gap-2 disabled:opacity-50">
                <LogIn className="w-4 h-4" /> Klantomgeving openen
              </button>
              <button type="button" onClick={onEdit} disabled={!!busy} className="h-10 rounded-xl border border-slate-200 hover:bg-slate-50 text-sm font-bold text-slate-700 flex items-center justify-center gap-2 disabled:opacity-50">
                <Pencil className="w-4 h-4" /> Gegevens wijzigen
              </button>
              <button type="button" onClick={onDelete} disabled={!!busy} data-testid={`company-delete-${company.slug}`}
                className="h-10 rounded-xl border border-red-200 text-sm font-bold text-red-700 hover:bg-red-50 disabled:opacity-50"><Trash2 className="mr-2 inline h-4 w-4" />Bedrijf verwijderen</button>
              <button type="button" onClick={() => onSelect(selected ? null : company)} disabled={!!busy} className="h-10 rounded-xl border border-orange-200 bg-orange-50 hover:bg-orange-100 text-sm font-bold text-orange-700 flex items-center justify-center gap-2 disabled:opacity-50">
                {selected ? <Check className="w-4 h-4" /> : <Building2 className="w-4 h-4" />}
                {selected ? 'Wis bedrijfsscope' : 'Selecteer bedrijfsscope'}
              </button>
              {company.billing_status === 'trial' && (
                <div className="sm:col-span-2 flex gap-2 pt-2 border-t border-slate-100">
                  <select aria-label="Dagen proefperiode verlengen" value={days} onChange={(e) => setDays(Number(e.target.value))} className="h-10 flex-1 rounded-xl border border-slate-200 px-3 text-sm">
                    {[7, 14, 30, 60, 90].map((value) => <option key={value} value={value}>{value} dagen</option>)}
                  </select>
                  <button type="button" onClick={() => runAction('extend', `/companies/${company.id}/extend-trial`, { days })} disabled={!!busy}
                    className="h-10 px-4 rounded-xl bg-amber-500 hover:bg-amber-600 text-white text-sm font-bold disabled:opacity-50">
                    {busy === 'extend' ? 'Bezig…' : 'Proef verlengen'}
                  </button>
                </div>
              )}
              {['cancelled', 'expired'].includes(company.billing_status) && (
                <button type="button" onClick={() => {
                  if (window.confirm(`Heractiveer het abonnement en de toegang voor ${company.name}?`)) {
                    runAction('reactivate', `/companies/${company.id}/reactivate-subscription`);
                  }
                }} disabled={!!busy} data-testid="company-reactivate"
                  className="sm:col-span-2 w-full h-10 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-bold disabled:opacity-50">
                  {busy === 'reactivate' ? 'Bezig…' : 'Abonnement heractiveren'}
                </button>
              )}
              {['active', 'trial'].includes(company.billing_status) && (
                <button type="button" onClick={cancelSubscription} disabled={!!busy}
                  className="sm:col-span-2 w-full h-10 rounded-xl border border-red-200 hover:bg-red-50 text-red-700 text-sm font-bold disabled:opacity-50">
                  {busy === 'cancel' ? 'Bezig…' : 'Abonnement opzeggen'}
                </button>
              )}
            </div>
          </div>
          </div>
        </div>
        <nav className="company-kiosk-dock" aria-label="Bedrijfsnavigatie">
          <button type="button" onClick={() => view === 'overview' ? onClose() : setView('overview')}><ArrowUpRight size={20} className="rotate-180" />Terug</button>
          <button type="button" onClick={() => setView('overview')} data-active={view === 'overview' ? 'true' : undefined}><CreditCard size={20} />Overzicht</button>
          <button type="button" onClick={onPay}><Banknote size={20} />Betalen</button>
          <button type="button" onClick={() => setView('details')} data-active={view === 'details' ? 'true' : undefined}><Pencil size={20} />Gegevens</button>
          <button type="button" onClick={openCustomerEnvironment}><LogIn size={20} />Klantomgeving</button>
          <button type="button" onClick={onClose}><X size={20} />Sluiten</button>
        </nav>
      </section>
    </div>
  );
}

function CompanyForm({ initial, onCancel, onSaved }) {
  const isEdit = !!initial;
  const [form, setForm] = useState(initial || {
    name: '', slug: '', contact_email: '', contact_phone: '',
    address: '', plan: 'starter', active: true,
  });
  const [seedAdmin, setSeedAdmin] = useState({ name: '', email: '', password: '' });
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  // Dynamische plans uit de SaaS Pakketten catalog (endpoint
  // `/superadmin/plans`). Voorheen was de dropdown hardcoded op
  // free/starter/pro terwijl de superadmin in Pakketten andere plans kan
  // aanmaken — waardoor selectie hier niet klopte met de echte pakketten.
  const [plans, setPlans] = useState([]);
  const [plansLoading, setPlansLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const { data } = await api.get('/superadmin/plans');
        if (!alive) return;
        const list = Array.isArray(data) ? data : [];
        setPlans(list);
        // Als het huidige plan van de company niet meer in de catalog staat
        // (bv. hernoemd/verwijderd), val terug op het eerste actieve plan
        // zodat we geen "ghost" waarde in de dropdown houden.
        if (list.length > 0) {
          const hasCurrent = list.some((p) => p.id === form.plan);
          if (!hasCurrent) {
            const firstActive = list.find((p) => p.active !== false) || list[0];
            if (firstActive) setForm((f) => ({ ...f, plan: firstActive.id }));
          }
        }
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn('[companies] kon plans niet laden', e);
      } finally {
        if (alive) setPlansLoading(false);
      }
    })();
    return () => { alive = false; };
  }, []); // eslint-disable-line

  const submit = async () => {
    setErr(''); setLoading(true);
    try {
      let company;
      if (isEdit) {
        const { data } = await api.put(`/companies/${initial.id}`, form);
        company = data;
      } else {
        const { data } = await api.post('/companies', form);
        company = data;
        // Optional seed admin
        if (seedAdmin.email && seedAdmin.password && seedAdmin.name) {
          await api.post(`/companies/${company.id}/seed-admin`, seedAdmin);
        }
      }
      onSaved(company);
    } catch (e) { setErr(formatError(e)); }
    finally { setLoading(false); }
  };

  return (
    <div className="fixed inset-0 z-50 bg-white/30 backdrop-blur-md flex items-center justify-center p-4 modal-sheet-auto"
      data-testid="company-form-modal" data-superadmin-fullscreen-dialog="true">
      <div className="bg-white rounded-2xl w-full max-w-2xl max-h-[90vh] overflow-auto">
        <div className="sticky top-0 bg-white border-b border-slate-100 px-6 py-4 flex items-center justify-between">
          <h2 className="text-xl font-black text-slate-900">{isEdit ? 'Bedrijf bewerken' : 'Nieuw bedrijf'}</h2>
          <button onClick={onCancel} data-testid="company-form-close" className="w-9 h-9 rounded-lg hover:bg-slate-100 flex items-center justify-center">
            <X className="w-5 h-5 text-slate-500" />
          </button>
        </div>
        <div className="p-6 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Bedrijfsnaam *</label>
              <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })}
                data-testid="company-name"
                className="w-full mt-1 h-11 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none" />
            </div>
            <div>
              <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Slug (URL-vriendelijk) *</label>
              <input value={form.slug} onChange={(e) => setForm({ ...form, slug: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-') })}
                data-testid="company-slug"
                className="w-full mt-1 h-11 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none" />
              {isEdit && <p className="text-[11px] text-slate-500 mt-1">Let op: bij wijzigen verandert de inloglink (/{form.slug || 'slug'}/login). Oude links werken dan niet meer.</p>}
            </div>
            <div>
              <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Contact e-mail</label>
              <input type="email" value={form.contact_email} onChange={(e) => setForm({ ...form, contact_email: e.target.value })}
                data-testid="company-email"
                className="w-full mt-1 h-11 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none" />
            </div>
            <div>
              <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Contact telefoon</label>
              <input value={form.contact_phone} onChange={(e) => setForm({ ...form, contact_phone: e.target.value })}
                data-testid="company-phone"
                className="w-full mt-1 h-11 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none" />
            </div>
            <div className="sm:col-span-2">
              <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Adres</label>
              <input value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })}
                data-testid="company-address"
                className="w-full mt-1 h-11 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none" />
            </div>
            <div>
              <label className="text-xs font-bold uppercase tracking-widest text-slate-500">
                Plan {plansLoading && <span className="text-slate-400">(laden…)</span>}
              </label>
              <select value={form.plan} onChange={(e) => setForm({ ...form, plan: e.target.value })}
                data-testid="company-plan"
                disabled={plansLoading}
                className="w-full mt-1 h-11 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none bg-white disabled:opacity-60">
                {plans.length === 0 && !plansLoading && (
                  <option value={form.plan}>{form.plan}</option>
                )}
                {plans.map((p) => {
                  const price = p.amount != null
                    ? ` — ${p.currency || 'SRD'} ${Number(p.amount).toLocaleString('nl-NL')}${p.interval ? '/' + p.interval : ''}`
                    : '';
                  const inactiveTag = p.active === false ? ' (inactief)' : '';
                  return (
                    <option key={p.id} value={p.id}>
                      {(p.name || p.id) + price + inactiveTag}
                    </option>
                  );
                })}
              </select>
              {plans.length > 0 && (() => {
                const cur = plans.find((p) => p.id === form.plan);
                return cur?.description ? (
                  <p className="text-[11px] text-slate-500 mt-1 leading-snug">{cur.description}</p>
                ) : null;
              })()}
            </div>
            <div className="flex items-center gap-3 pt-6">
              <input type="checkbox" id="company-active" checked={form.active}
                onChange={(e) => setForm({ ...form, active: e.target.checked })}
                data-testid="company-active"
                className="w-5 h-5 accent-[#FF5C00]" />
              <label htmlFor="company-active" className="text-sm font-semibold text-slate-700">Actief</label>
            </div>
          </div>

          {!isEdit && (
            <div className="border-t border-slate-100 pt-4">
              <p className="text-xs font-bold uppercase tracking-widest text-slate-500 mb-3">Eerste admin (optioneel)</p>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <input placeholder="Naam" value={seedAdmin.name} onChange={(e) => setSeedAdmin({ ...seedAdmin, name: e.target.value })}
                  data-testid="seed-admin-name"
                  className="h-11 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none" />
                <input placeholder="E-mail" type="email" value={seedAdmin.email} onChange={(e) => setSeedAdmin({ ...seedAdmin, email: e.target.value })}
                  data-testid="seed-admin-email"
                  className="h-11 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none" />
                <input placeholder="Wachtwoord" type="password" value={seedAdmin.password} onChange={(e) => setSeedAdmin({ ...seedAdmin, password: e.target.value })}
                  data-testid="seed-admin-password"
                  className="h-11 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none" />
              </div>
              <p className="text-[11px] text-slate-400 mt-2">Vul in om direct een admin login aan te maken voor dit bedrijf.</p>
            </div>
          )}

          {err && <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-xl px-3 py-2">{err}</p>}

          <div className="flex gap-3 pt-2">
            <button onClick={onCancel} data-testid="company-form-cancel"
              className="flex-1 h-11 rounded-xl border-2 border-slate-200 text-slate-700 font-bold hover:bg-slate-50">
              Annuleren
            </button>
            <button onClick={submit} disabled={loading || !form.name || !form.slug} data-testid="company-form-submit"
              className="flex-1 h-11 rounded-xl bg-[#FF5C00] hover:bg-[#E05200] text-white font-bold flex items-center justify-center gap-2 disabled:opacity-50">
              {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
              {isEdit ? 'Opslaan' : 'Aanmaken'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export default function Companies({
  searchQuery, onSearchQueryChange, statusFilter, onStatusFilterChange, createRequest, refreshRequest,
}) {
  const { user, setActiveCompany, activeCompanyId } = useAuth();
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState(null);
  const [selectedCompany, setSelectedCompany] = useState(null);
  const [paymentCompany, setPaymentCompany] = useState(null);
  const [impersonating, setImpersonating] = useState(false);
  const [page, setPage] = useState(1);
  const [viewport, setViewport] = useState(() => typeof window.matchMedia === 'function'
    ? { desktop: window.matchMedia('(min-width: 768px)').matches, wide: window.matchMedia('(min-width: 1024px)').matches }
    : { desktop: true, wide: true });
  const touchStart = useRef(null);
  const suppressClickUntil = useRef(0);
  const [invoices, setInvoices] = useState([]);
  const [invoicesLoading, setInvoicesLoading] = useState(true);
  const [invoicesError, setInvoicesError] = useState('');
  const [invoiceRequest, setInvoiceRequest] = useState(0);
  // Plan-catalog ook op lijst-niveau ophalen zodat we op elke bedrijfskaart
  // de LEESBARE plan-naam kunnen tonen i.p.v. de plan_id ("professional"
  // → "Professional"). Voorkomt verwarring met de SaaS Pakketten labels.
  const [planMap, setPlanMap] = useState({});

  const load = useCallback(async () => {
    setLoading(true); setErr('');
    try {
      const { data } = await api.get('/companies');
      setItems(Array.isArray(data) ? data : []);
    } catch (e) { setErr(formatError(e)); }
    finally { setLoading(false); }
  }, []);
  const refresh = useCallback(() => {
    load();
    setInvoiceRequest((request) => request + 1);
  }, [load]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    let active = true;
    setInvoicesLoading(true);
    setInvoicesError('');
    api.get('/superadmin/subscription-invoices').then(({ data }) => {
      if (active) setInvoices(Array.isArray(data) ? data : []);
    }).catch((error) => {
      if (active) setInvoicesError(formatError(error, 'Facturen konden niet worden geladen.'));
    }).finally(() => { if (active) setInvoicesLoading(false); });
    return () => { active = false; };
  }, [invoiceRequest]);
  useEffect(() => { setPage(1); }, [searchQuery, statusFilter, activeCompanyId]);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const desktop = window.matchMedia('(min-width: 768px)');
    const wide = window.matchMedia('(min-width: 1024px)');
    const update = () => { setViewport({ desktop: desktop.matches, wide: wide.matches }); setPage(1); };
    desktop.addEventListener('change', update);
    wide.addEventListener('change', update);
    return () => { desktop.removeEventListener('change', update); wide.removeEventListener('change', update); };
  }, []);
  useEffect(() => {
    if (refreshRequest > 0) refresh();
  }, [refreshRequest, refresh]);
  useEffect(() => {
    if (createRequest > 0) {
      setEditing(null);
      setShowForm(true);
    }
  }, [createRequest]);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const { data } = await api.get('/superadmin/plans');
        if (!alive) return;
        const map = {};
        (Array.isArray(data) ? data : []).forEach((p) => { map[p.id] = p; });
        setPlanMap(map);
      } catch (_) { /* stil falen — kaart valt terug op id */ }
    })();
    return () => { alive = false; };
  }, []);

  const onDelete = async (c) => {
    if (!window.confirm(`Bedrijf "${c.name}" verwijderen?\n\nDit kan alleen als er geen data (appartementen, huurders, etc.) meer is.`)) return;
    try {
      await api.delete(`/companies/${c.id}`);
      if (selectedCompany?.id === c.id) setSelectedCompany(null);
      await load();
    } catch (e) { alert(formatError(e)); }
  };

  const openCustomerEnvironment = async (company) => {
    if (!window.confirm(`Open de klantomgeving van ${company.name} in supportmodus? Deze actie wordt vastgelegd.`)) return;
    setImpersonating(true);
    setErr('');
    try {
      const { data } = await api.post(`/superadmin/companies/${company.id}/impersonate`);
      if (!data?.token) throw new Error('De support-sessie kon niet worden gestart.');
      try { sessionStorage.setItem('superadmin_impersonation', JSON.stringify({ returnPath: '/admin/companies' })); } catch { /* non-blocking */ }
      localStorage.setItem('admin_token', data.token);
      localStorage.removeItem('active_company_id');
      window.location.assign('/admin');
    } catch (e) {
      setImpersonating(false);
      throw e;
    }
  };

  const isSuper = user?.role === 'superadmin';
  const customerItems = items.filter((company) => String(company.slug || '').toLowerCase() !== PLATFORM_COMPANY_SLUG);
  const activeCompanyIsPlatform = customerItems.length !== items.length
    && items.some((company) => company.id === activeCompanyId && String(company.slug || '').toLowerCase() === PLATFORM_COMPANY_SLUG);
  const scopedItems = activeCompanyId && !activeCompanyIsPlatform
    ? customerItems.filter((company) => company.id === activeCompanyId)
    : customerItems;
  const searchTerm = searchQuery.trim().toLowerCase();
  const visibleItems = scopedItems.filter((company) => {
    const matchesQuery = !searchTerm || [
      company.name, company.slug, company.contact_email, company.owner_email, company.contact_phone,
      company.plan, planMap[company.plan]?.name,
    ].some((value) => String(value || '').toLowerCase().includes(searchTerm));
    const status = company.billing_status || 'active';
    const matchesFilter = statusFilter === 'all'
      || (statusFilter === 'trial' && status === 'trial')
      || (statusFilter === 'active' && status === 'active')
      || (statusFilter === 'payment_open' && ['pending_payment', 'past_due'].includes(status))
      || (statusFilter === 'expired' && status === 'expired')
      || (statusFilter === 'attention' && ['pending_payment', 'expired', 'past_due', 'cancelled'].includes(status))
      || (statusFilter === 'disabled' && company.active === false);
    return matchesQuery && matchesFilter;
  });
  const { items: desktopItems, pageCount, currentPage } = getKioskApartmentPage(visibleItems, page, viewport.wide ? 10 : 6);
  const pageItems = viewport.desktop ? desktopItems : visibleItems;
  if (!isSuper) {
    return (
      <div className="bg-amber-50 border border-amber-200 rounded-2xl p-6 text-sm text-amber-800">
        Deze sectie is alleen beschikbaar voor superadmins.
      </div>
    );
  }

  return (
    <div data-testid="companies-management-page" className="company-kiosk-page">
      <div className="xl:hidden"><SaasPageHeader title="Overzicht bedrijven" icon={Building2}
        description="Bekijk en beheer de aangesloten bedrijven."
        badge={!loading && !err ? `${visibleItems.length} ${visibleItems.length === 1 ? 'bedrijf' : 'bedrijven'}` : null} /></div>
      <div className="flex justify-end gap-2 xl:hidden">
        <button onClick={() => { setEditing(null); setShowForm(true); }}
          data-testid="company-new-btn"
          className="h-10 px-3 sm:px-4 rounded-xl bg-[#FF5C00] hover:bg-[#E05200] text-white text-sm font-bold flex items-center gap-2 shadow-[0_6px_15px_-3px_rgba(255,92,0,0.5)]">
          <Plus className="w-4 h-4" /> Nieuw bedrijf
        </button>
        <button onClick={refresh} disabled={loading || invoicesLoading} data-testid="company-refresh"
          aria-label="Bedrijven vernieuwen"
          className="h-10 w-10 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 flex items-center justify-center disabled:opacity-50">
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {err && <div role="alert" className="flex items-center gap-2 text-sm text-red-700 bg-red-50 border border-red-200 rounded-xl px-3 py-2"><AlertCircle className="w-4 h-4 shrink-0" />{err}</div>}
      {invoicesError && <div role="alert" className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">Openstaande bedragen konden niet worden geladen. <button type="button" onClick={() => setInvoiceRequest((request) => request + 1)} className="font-bold underline">Opnieuw proberen</button></div>}

      <div className="grid grid-cols-[minmax(0,1fr)_138px] gap-2 sm:grid-cols-[minmax(0,1fr)_auto] xl:hidden">
        <div className="relative min-w-0">
          <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
          <input type="search" value={searchQuery} onChange={(e) => onSearchQueryChange(e.target.value)} placeholder="Zoek naam, e-mail, pakket of slug"
            aria-label="Bedrijven zoeken" data-testid="company-search"
            className="w-full h-9 rounded-xl border border-slate-200 bg-white pl-10 pr-3 text-xs sm:text-sm outline-none focus:border-orange-500 focus:ring-2 focus:ring-orange-100" />
        </div>
        <select value={statusFilter} onChange={(e) => onStatusFilterChange(e.target.value)} aria-label="Filter bedrijven"
          className="h-9 w-full rounded-xl border border-slate-200 bg-white px-2 text-xs font-semibold text-slate-700 sm:px-3 sm:text-sm xl:w-48">
          <option value="all">Alle status</option>
          <option value="active">Actief abonnement</option>
          <option value="trial">Proefperiode</option>
          <option value="payment_open">Betaling open</option>
          <option value="expired">Verlopen</option>
          <option value="attention">Aandacht nodig</option>
          <option value="disabled">Toegang uitgeschakeld</option>
        </select>
      </div>
      <div className="company-kiosk-filters" aria-label="Snelfilters bedrijven">
        {[
          ['all', 'Alle', () => true],
          ['active', 'Actief', (company) => company.billing_status === 'active'],
          ['trial', 'Proefperiode', (company) => company.billing_status === 'trial'],
          ['payment_open', 'Betaling open', (company) => ['pending_payment', 'past_due'].includes(company.billing_status)],
          ['expired', 'Verlopen', (company) => company.billing_status === 'expired'],
          ['attention', 'Aandacht nodig', (company) => ['pending_payment', 'expired', 'past_due', 'cancelled'].includes(company.billing_status)],
          ['disabled', 'Toegang uitgeschakeld', (company) => company.active === false],
        ].map(([value, label, matches]) => <button type="button" key={value} onClick={() => onStatusFilterChange(value)}
          aria-pressed={statusFilter === value}>{label} <span>{scopedItems.filter(matches).length}</span></button>)}
        <button type="button" onClick={refresh} disabled={loading || invoicesLoading} aria-label="Bedrijven en facturen vernieuwen"><RefreshCw size={16} /></button>
      </div>

      {loading ? (
        <div className="rounded-2xl bg-white border border-slate-100 p-12 text-center text-slate-400 text-sm"><Loader2 className="w-6 h-6 animate-spin mx-auto mb-2" />Bedrijven laden…</div>
      ) : err && items.length === 0 ? (
        <div className="rounded-2xl bg-white border border-red-100 p-10 text-center">
          <AlertCircle className="w-10 h-10 text-red-300 mx-auto mb-3" />
          <p className="font-bold text-slate-700">Bedrijven konden niet worden geladen.</p>
          <button type="button" onClick={load} className="mt-4 h-10 px-4 rounded-xl bg-slate-900 text-white text-sm font-bold">Opnieuw proberen</button>
        </div>
      ) : scopedItems.length === 0 ? (
        <div className="bg-white rounded-2xl border border-orange-100 p-10 text-center">
          <Building2 className="w-12 h-12 text-slate-300 mx-auto mb-3" />
          <p className="text-slate-500 text-sm">Nog geen bedrijven. Maak het eerste bedrijf aan.</p>
        </div>
      ) : visibleItems.length === 0 ? (
        <div className="bg-white rounded-2xl border border-slate-200 p-10 text-center">
          <Search className="w-10 h-10 text-slate-300 mx-auto mb-3" />
          <p className="font-bold text-slate-700">Geen bedrijven gevonden</p>
          <p className="text-sm text-slate-500 mt-1">Pas je zoekopdracht of filter aan.</p>
        </div>
      ) : (
        <>
        <div className="company-kiosk-grid"
          onTouchStart={(event) => { suppressClickUntil.current = 0; const touch = event.touches[0]; touchStart.current = { x: touch.clientX, y: touch.clientY }; }}
          onTouchEnd={(event) => {
            const start = touchStart.current;
            touchStart.current = null;
            if (!start || !viewport.desktop) return;
            const touch = event.changedTouches[0];
            const next = getKioskSwipePage(currentPage, touch.clientX - start.x, touch.clientY - start.y, pageCount);
            if (next !== currentPage) { suppressClickUntil.current = Date.now() + 300; setPage(next); }
          }}
          onTouchCancel={() => { touchStart.current = null; }}
          onClickCapture={(event) => { if (Date.now() <= suppressClickUntil.current) { event.preventDefault(); event.stopPropagation(); suppressClickUntil.current = 0; } }}>
          {pageItems.map((c) => {
            const isActive = c.id === activeCompanyId;
            const billing = BILLING_STATUSES[c.billing_status] || { label: c.billing_status || 'Onbekend', className: 'bg-slate-100 text-slate-600 ring-slate-200' };
            const openInvoices = invoices.filter((invoice) => invoice.company_id === c.id && !OPEN_INVOICE_EXCLUDED_STATUSES.includes(String(invoice.status || '').toLowerCase()) && invoiceBalance(invoice) > 0);
            const totals = openInvoices.reduce((result, invoice) => {
              const currency = invoice.currency || 'SRD';
              result[currency] = (result[currency] || 0) + invoiceBalance(invoice);
              return result;
            }, {});
            return (
              <button type="button" key={c.id} onClick={() => setSelectedCompany(c)} data-testid={`company-manage-${c.slug}`}
                className={`company-kiosk-card ${isActive ? 'is-scoped' : ''}`}>
                <span className="company-kiosk-avatar"><Building2 size={29} /></span>
                <strong className="company-kiosk-name">{c.name}</strong>
                <span className="company-kiosk-plan">{planMap[c.plan]?.name || c.plan || 'Geen pakket'} · {c.currency || 'SRD'} {Number(c.monthly_amount || 0).toLocaleString('nl-NL')}/{c.plan_interval || 'maand'}</span>
                <span className={`rounded-full px-3 py-1 text-xs font-extrabold ring-1 ring-inset ${billing.className}`}>{billing.label}</span>
                {isActive && <span className="text-xs font-bold text-orange-700">Scope actief</span>}
                {c.active === false && <span className="text-xs font-bold text-slate-500">Toegang uit</span>}
                <span className="company-kiosk-outstanding">Openstaand: {invoicesLoading || invoicesError ? '—' : Object.keys(totals).length ? Object.entries(totals).map(([currency, amount]) => formatInvoiceAmount(amount, currency)).join(' · ') : formatInvoiceAmount(0, c.currency)}</span>
              </button>
            );
          })}
        </div>
        {viewport.desktop && pageCount > 1 && <nav className="company-kiosk-pagination" aria-label="Bedrijven pagina's">
          <button type="button" disabled={currentPage === 1} onClick={() => setPage(currentPage - 1)} aria-label="Vorige pagina">‹</button>
          {Array.from({ length: pageCount }, (_, index) => index + 1).filter((number) => number === 1 || number === pageCount || Math.abs(number - currentPage) <= 1).map((number, index, pages) => <Fragment key={number}>{index > 0 && number - pages[index - 1] > 1 && <span>…</span>}<button type="button" onClick={() => setPage(number)} aria-current={currentPage === number ? 'page' : undefined}>{number}</button></Fragment>)}
          <button type="button" disabled={currentPage === pageCount} onClick={() => setPage(currentPage + 1)} aria-label="Volgende pagina">›</button>
        </nav>}
        </>
      )}

      {showForm && (
        <CompanyForm
          initial={editing}
          onCancel={() => setShowForm(false)}
          onSaved={() => { setShowForm(false); load(); }}
        />
      )}
      {selectedCompany && (
        <CompanyDetails
          company={items.find((company) => company.id === selectedCompany.id) || selectedCompany}
          plan={planMap[selectedCompany.plan]}
          selected={selectedCompany.id === activeCompanyId}
          onClose={() => setSelectedCompany(null)}
          onEdit={() => { setEditing(items.find((company) => company.id === selectedCompany.id) || selectedCompany); setSelectedCompany(null); setShowForm(true); }}
          onSelect={(company) => setActiveCompany(company?.id || null)}
          onOpenAsCustomer={openCustomerEnvironment}
          onChanged={async () => { await load(); setInvoiceRequest((request) => request + 1); }}
          onPay={() => setPaymentCompany(items.find((company) => company.id === selectedCompany.id) || selectedCompany)}
          onDelete={() => onDelete(selectedCompany)}
          invoices={invoices}
          invoicesLoading={invoicesLoading}
          invoicesError={invoicesError}
          onRetryInvoices={() => setInvoiceRequest((request) => request + 1)}
        />
      )}
      {paymentCompany && (
        <CompanyPaymentWizard company={paymentCompany} onClose={() => setPaymentCompany(null)} onPaid={async () => { await load(); setInvoiceRequest((request) => request + 1); }} />
      )}
      {impersonating && (
        <div className="fixed inset-0 z-[60] bg-slate-950/60 flex items-center justify-center p-5" role="status">
          <div className="rounded-2xl bg-white p-6 text-center shadow-xl"><Loader2 className="w-8 h-8 animate-spin text-orange-500 mx-auto mb-3" /><p className="font-bold text-slate-900">Klantomgeving openen…</p></div>
        </div>
      )}
    </div>
  );
}
