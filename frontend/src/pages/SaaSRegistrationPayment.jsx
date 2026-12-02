import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { AlertCircle, ArrowLeft, ArrowRight, CreditCard, Landmark, Loader2, QrCode } from 'lucide-react';
import { api, formatError } from '../lib/api';
import { REGISTRATION_PAYMENT_OPTIONS, registrationCheckoutPath, registrationPaymentEnabled } from '../lib/registration-payment';
import { CheckoutBrandHeader } from '../components/CheckoutBrandHeader';

const ICONS = {
  'stripe-card': CreditCard,
  'stripe-ideal': Landmark,
  'bank-bank': Landmark,
};

export default function SaaSRegistrationPayment() {
  const { invoiceId } = useParams();
  const navigate = useNavigate();
  const [config, setConfig] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState('');

  useEffect(() => {
    let active = true;
    Promise.all([
      api.get('/saas-stripe/public-config'),
      api.get('/saas-uni5pay/public-config'),
      api.get('/billing/bank-details'),
    ]).then(([stripe, uni5pay, bank]) => {
      if (active) setConfig({ stripe: stripe.data, uni5pay: uni5pay.data, bank: bank.data });
    }).catch((err) => {
      if (active) setError(formatError(err, 'Betaalmethoden konden niet worden geladen.'));
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, []);

  const availableOptions = useMemo(() => config
    ? REGISTRATION_PAYMENT_OPTIONS.filter((option) =>
      registrationPaymentEnabled(config, option.provider, option.method))
    : [], [config]);

  const startPayment = (option) => {
    const key = `${option.provider}-${option.method}`;
    setSelected(key);
    const back = `/saas/registration-payment/${encodeURIComponent(invoiceId)}`;
    navigate(registrationCheckoutPath(invoiceId, option.provider, option.method, back));
  };

  return (
    <main className="min-h-screen bg-[#FF5C00] p-4 sm:p-6" style={{ paddingTop: 'max(env(safe-area-inset-top), 16px)' }}>
      <div className="mx-auto max-w-xl">
        <div className="mb-5 flex items-start justify-between gap-3">
          <CheckoutBrandHeader />
          <button type="button" onClick={() => navigate(-1)} data-testid="registration-payment-back"
            className="inline-flex shrink-0 items-center gap-2 rounded-xl bg-white/15 px-4 py-2 font-bold text-white">
            <ArrowLeft className="h-4 w-4" /> Terug
          </button>
        </div>
        <section className="rounded-3xl bg-white p-6 shadow-2xl sm:p-8" data-testid="registration-payment">
          <h1 className="text-2xl font-black text-slate-900">Kies je betaalmethode</h1>
          <p className="mt-2 text-sm text-slate-600">Je account is aangemaakt. Rond de betaling af om je abonnement te activeren.</p>

          {loading && (
            <div className="flex items-center justify-center gap-2 py-10 text-sm font-semibold text-slate-500">
              <Loader2 className="h-5 w-5 animate-spin text-[#FF5C00]" /> Betaalmethoden laden…
            </div>
          )}
          {error && (
            <div className="mt-5 flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700" role="alert">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" /> {error}
            </div>
          )}
          {!loading && !error && availableOptions.length === 0 && (
            <div className="mt-5 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm font-semibold text-amber-900" role="alert">
              Er is momenteel geen betaalmethode beschikbaar. Neem contact op met support.
            </div>
          )}
          {!loading && !error && availableOptions.length > 0 && (
            <div className="mt-6 grid gap-3 sm:grid-cols-2">
              {availableOptions.map((option) => {
                const key = `${option.provider}-${option.method}`;
                const Icon = ICONS[key] || CreditCard;
                return (
                  <button key={key} type="button" onClick={() => startPayment(option)}
                    disabled={Boolean(selected)} data-testid={`registration-payment-${key}`}
                    className="flex min-h-16 items-center justify-between gap-3 rounded-xl border-2 border-slate-200 px-4 py-3 text-left font-bold text-slate-800 transition hover:border-[#FF5C00] hover:bg-orange-50 disabled:opacity-60">
                    {option.provider === 'uni5pay' ? (
                      <span className="flex items-center gap-3">
                        <img src="/payment-logos/uni5pay.webp" alt="Uni5Pay+" className="h-7 w-auto max-w-32 object-contain" />
                        {option.method === 'qr' && <QrCode className="h-6 w-6 shrink-0 text-[#FF5C00]" aria-hidden="true" />}
                        <span className="text-sm">{option.label}</span>
                      </span>
                    ) : (
                      <span className="flex items-center gap-3">
                        <Icon className="h-5 w-5 shrink-0 text-[#FF5C00]" />
                        {option.label}
                      </span>
                    )}
                    {selected === key
                      ? <Loader2 className="h-4 w-4 animate-spin text-[#FF5C00]" />
                      : <ArrowRight className="h-4 w-4 text-slate-400" />}
                  </button>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
