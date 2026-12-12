import { useState, useEffect } from 'react';
import { Clock, ArrowRight, X, Sparkles } from 'lucide-react';
import { api } from '../lib/api';
import { useBrandedNavigate } from '../lib/branded-nav';
import { billingOpenInvoiceTotals, isBillingInvoiceOpen } from '../lib/billing-invoices';

const intervalLabel = (interval) => ({
  quarter: 'kwartaal',
  year: 'jaar',
  lifetime: 'eenmalig',
  once: 'eenmalig',
}[interval] || 'maand');

export default function TrialBanner({ onPay }) {
  const navigate = useBrandedNavigate();
  const [info, setInfo] = useState(null);
  const [dismissed, setDismissed] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [bank, setBank] = useState(null);
  const [invoiceTotals, setInvoiceTotals] = useState(null);
  const [invoiceError, setInvoiceError] = useState(false);

  useEffect(() => {
    const load = () => api.get('/billing/me').then((r) => setInfo(r.data)).catch(() => setInfo(null));
    load();
    window.addEventListener('focus', load);
    window.addEventListener('surirent:subscription-payment', load);
    return () => {
      window.removeEventListener('focus', load);
      window.removeEventListener('surirent:subscription-payment', load);
    };
  }, []);

  useEffect(() => {
    if (info?.status !== 'past_due') return;
    api.get('/billing/me/invoices')
      .then((r) => { setInvoiceTotals(billingOpenInvoiceTotals(r.data.filter(isBillingInvoiceOpen))); setInvoiceError(false); })
      .catch(() => setInvoiceError(true));
  }, [info]);

  if (!info || dismissed) return null;
  // Toon banner voor alle niet-actieve statussen — behalve 'active' zelf.
  // Voor 'active' en onbekende statussen geen banner.
  const NOTIFY_STATES = ['trial', 'expired', 'past_due', 'cancelled'];
  if (!NOTIFY_STATES.includes(info.status)) return null;

  const isRestricted = Boolean(info.access_restricted);
  const isBlocking = isRestricted || info.status === 'cancelled';
  const days = Math.max(0, info.days_left ?? 0);
  const billingInterval = intervalLabel(info.plan?.interval);

  const openDetails = async () => {
    if (!bank) {
      try { const r = await api.get('/billing/bank-details'); setBank(r.data); }
      catch { setBank({}); }
    }
    setShowDetails(true);
  };

  const headline = (() => {
    switch (info.status) {
      case 'expired': return isRestricted
        ? (info.trial_requires_consent ? 'Uw proefperiode is afgelopen' : 'Toegang beperkt — activeer om beheerfuncties te hervatten')
        : `Abonnement verlopen — nog ${info.grace_days_left} ${info.grace_days_left === 1 ? 'dag' : 'dagen'} volledige toegang`;
      case 'past_due': return isRestricted
        ? 'Toegang beperkt — betaal uw achterstallige facturen'
        : `Abonnementsbetaling achterstallig — nog ${info.grace_days_left} ${info.grace_days_left === 1 ? 'dag' : 'dagen'} volledige toegang`;
      case 'cancelled': return 'Abonnement opgezegd — heractiveer wanneer u wilt';
      default: return `Nog ${days} ${days === 1 ? 'dag' : 'dagen'} proefperiode`;
    }
  })();

  const gradient = isBlocking
    ? 'bg-gradient-to-r from-red-500 to-red-600 text-white'
    : 'bg-gradient-to-r from-orange-500 to-orange-600 text-white';

  return (
    <>
      <div
        data-testid="trial-banner"
        className={`relative w-full px-3 sm:px-5 py-2.5 flex items-center gap-3 ${gradient}`}
      >
        <div className="w-8 h-8 rounded-lg bg-white/20 backdrop-blur-sm flex items-center justify-center shrink-0">
          {isBlocking ? <Clock className="w-4 h-4" /> : <Sparkles className="w-4 h-4" />}
        </div>
        <div className="flex-1 min-w-0">
          <p className="font-extrabold text-sm sm:text-base leading-tight">
            {headline}
          </p>
          <p className="text-[11px] sm:text-xs text-white/90 truncate">
            {info.status === 'past_due'
              ? `${invoiceError ? 'Openstaand bedrag niet beschikbaar' : invoiceTotals?.length
                ? `Openstaand: ${invoiceTotals.map(({ currency, balance }) => `${currency} ${Number(balance).toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`).join(' · ')}`
                : 'Openstaand bedrag laden...'} · ${isRestricted ? 'Betaal om de beheerfuncties te herstellen.' : 'Betaal op tijd om beperkte toegang te voorkomen.'}`
              : info.status === 'expired' && info.trial_requires_consent
              ? 'Kies of u wilt doorgaan. Zonder uw bevestiging wordt geen abonnement gefactureerd.'
              : isRestricted
              ? 'Uw gegevens blijven bewaard. De huurderkiosk en betalingen blijven beschikbaar; exporteer uw gegevens of activeer uw abonnement.'
              : info.status === 'expired'
                ? 'Na de respijtperiode worden beheerfuncties tijdelijk beperkt. De huurderkiosk en betalingen blijven beschikbaar.'
                : `${info.plan?.name} pakket · ${info.currency} ${Number(info.monthly_amount || 0).toLocaleString('nl-NL')} / ${billingInterval} · facturen uiterlijk de 10e betalen`}
          </p>
        </div>
        <button onClick={info.status === 'past_due' || info.trial_requires_consent ? () => onPay ? onPay() : navigate('/admin/mijn_abonnement') : openDetails} data-testid="trial-upgrade-btn"
          className="px-3 sm:px-4 h-9 rounded-lg bg-white text-orange-600 hover:bg-orange-50 font-extrabold text-xs sm:text-sm flex items-center gap-1.5 whitespace-nowrap">
          {info.trial_requires_consent ? 'Bekijk uw keuze' : info.status === 'past_due' ? 'Betaal abonnement' : isBlocking ? 'Activeer' : 'Upgrade'} <ArrowRight className="w-3.5 h-3.5" />
        </button>
        {/* Sluitknop toegestaan ALTIJD — geen dwangvoering meer, alleen
            een vriendelijke reminder. De banner verschijnt weer bij de
            volgende page-load / route change. */}
        <button onClick={() => setDismissed(true)} data-testid="trial-dismiss" aria-label="Melding sluiten"
          className="w-7 h-7 rounded-full hover:bg-white/15 flex items-center justify-center shrink-0">
          <X className="w-4 h-4" />
        </button>
      </div>

      {showDetails && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4" data-testid="trial-modal">
          <div className="bg-white rounded-3xl shadow-2xl w-full max-w-md p-6 sm:p-8 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-xl font-extrabold text-slate-900">Abonnement activeren</h3>
              <button onClick={() => setShowDetails(false)} data-testid="trial-modal-close"
                className="w-9 h-9 rounded-full bg-slate-100 hover:bg-slate-200 flex items-center justify-center">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="rounded-2xl bg-gradient-to-br from-orange-50 to-orange-100 border-2 border-orange-200 p-4 mb-4">
              <p className="text-[10px] font-extrabold uppercase tracking-widest text-orange-700">Pakket {info.plan?.name}</p>
              <p className="text-2xl font-extrabold text-[#FF5C00] mt-1">
                {info.currency} {Number(info.monthly_amount || 0).toLocaleString('nl-NL')}
                <span className="text-xs font-medium text-slate-500 ml-1">/ {billingInterval}</span>
              </p>
              {(info.plan?.features || []).length > 0 && (
                <ul className="mt-2 space-y-0.5 text-xs text-slate-600">
                  {info.plan.features.map((f) => (
                    <li key={f} className="flex items-center gap-1.5">
                      <span className="w-1 h-1 rounded-full bg-orange-500" />{f}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {bank && (
              <div className="rounded-2xl bg-slate-50 border border-slate-200 p-4 mb-4">
                <p className="text-[10px] font-extrabold uppercase tracking-widest text-slate-500 mb-2">Bankoverschrijving</p>
                <div className="space-y-1.5 text-sm">
                  <Row label="Bank" value={bank.bank_name} />
                  <Row label="Tenaamstelling" value={bank.account_name} />
                  <Row label="Rekeningnummer" value={bank.account_number} mono />
                  {bank.swift && <Row label="SWIFT" value={bank.swift} mono />}
                  <Row label={`Bedrag per ${billingInterval}`} value={`${info.currency} ${Number(info.monthly_amount || 0).toLocaleString('nl-NL')}`} mono />
                </div>
                <p className="text-[11px] text-slate-400 mt-2">
                  Vermeld bij betaling: <span className="font-mono font-bold text-slate-600">ABONNEMENT — {info.plan?.name}</span>
                </p>
                <p className="text-[11px] text-slate-400 mt-2">
                  Vragen? {bank.whatsapp && <>WhatsApp <a href={`https://wa.me/${(bank.whatsapp || '').replace(/\D/g, '')}`} className="text-orange-600 font-bold">{bank.whatsapp}</a> · </>}
                  {bank.support_email && <>E-mail <a href={`mailto:${bank.support_email}`} className="text-orange-600 font-bold">{bank.support_email}</a></>}
                </p>
              </div>
            )}

            {bank && (info.currency || 'SRD') === 'SRD' && (
              <button
                type="button"
                onClick={() => navigate('/saas/bank-checkout/open?back=%2Fadmin%2Finstellingen%23abonnement')}
                data-testid="trial-upload-payment-proof"
                className="w-full h-11 rounded-xl bg-[#FF5C00] hover:bg-[#E05200] text-white font-bold text-sm mb-3 inline-flex items-center justify-center gap-2"
              >
                Bankgegevens bekijken en betalen <ArrowRight className="w-4 h-4" />
              </button>
            )}

            <button onClick={() => setShowDetails(false)}
              className="w-full h-11 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-sm">
              Sluiten
            </button>
          </div>
        </div>
      )}
    </>
  );
}

function Row({ label, value, mono }) {
  return (
    <div className="row-label-value">
      <span className="text-slate-500">{label}</span>
      <span className={`font-bold text-slate-900 ${mono ? 'font-mono' : ''}`}>{value}</span>
    </div>
  );
}
