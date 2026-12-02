import { ArrowLeft, Check } from 'lucide-react';
import { CheckoutBrandHeader } from './CheckoutBrandHeader';

export default function RegistrationShell({ phase, step, onBack, backLabel = 'Terug', lang = 'nl', children }) {
  const en = lang === 'en';
  const stages = [
    { title: en ? 'Registration' : 'Registratie', subtitle: phase === 'registration' ? (en ? 'Enter your details' : 'Vul je gegevens in') : (en ? 'Account created' : 'Account aangemaakt') },
    { title: en ? 'Payment' : 'Betaling', subtitle: en ? 'Choose a payment method' : 'Kies je betaalmethode' },
    { title: en ? 'Activation' : 'Activatie', subtitle: en ? 'Your subscription is activated' : 'Je abonnement wordt geactiveerd' },
  ];
  return (
    <main className="min-h-screen bg-[#F4F6F9] px-3 pb-5 pt-4 sm:px-6 sm:pt-6" style={{ paddingTop: 'max(env(safe-area-inset-top), 16px)' }} data-testid="registration-shell">
      <div className="mx-auto max-w-[1360px]">
        <header className="mb-4 flex items-center justify-between gap-3 sm:mb-6">
          <CheckoutBrandHeader testid="registration-payment-brand" light />
          {onBack && (
            <button type="button" onClick={onBack} data-testid={phase === 'registration' ? 'register-back' : 'registration-payment-back'}
              className="inline-flex shrink-0 items-center gap-2 rounded-xl bg-white px-3 py-2 text-sm font-bold text-slate-800 shadow-sm sm:px-4">
              <ArrowLeft className="h-4 w-4" /> {backLabel}
            </button>
          )}
        </header>
        <section className="rounded-2xl border border-slate-200 bg-white p-3 shadow-sm sm:rounded-3xl sm:p-6 lg:p-8">
          <div className="mx-auto mb-5 max-w-3xl rounded-xl bg-[#F4F6F9] p-3 sm:mb-7 sm:p-4">
            <ol className="grid grid-cols-3 gap-2 sm:gap-4" aria-label="Registratievoortgang" data-testid="registration-payment-progress">
              {stages.map((stage, index) => {
                const active = phase === 'registration' ? index === 0 : index === 1;
                const complete = phase !== 'registration' && index === 0;
                return (
                  <li key={stage.title} className="relative flex min-w-0 items-start gap-2 sm:gap-3" aria-current={active ? 'step' : undefined}>
                    {index < stages.length - 1 && <span className={`absolute left-9 right-0 top-4 hidden h-px sm:block ${complete ? 'bg-[#FF5C00]' : 'bg-slate-200'}`} />}
                    <span className={`relative z-10 flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-sm font-black sm:h-9 sm:w-9 ${
                      active || complete ? 'bg-[#FF5C00] text-white' : 'bg-slate-200 text-slate-500'
                    }`}>
                      {complete ? <Check className="h-4 w-4" strokeWidth={3} /> : index + 1}
                    </span>
                    <span className="relative z-10 min-w-0 bg-[#F4F6F9] pr-1 sm:pr-3">
                      <span className={`block truncate text-xs font-extrabold sm:text-sm ${active || complete ? 'text-slate-900' : 'text-slate-500'}`}>{stage.title}</span>
                      <span className="mt-0.5 block text-[10px] leading-tight text-slate-500 sm:text-xs">{stage.subtitle}</span>
                    </span>
                  </li>
                );
              })}
            </ol>
          </div>
          {step && <p className="mb-4 text-xs font-bold text-[#D94B00]" data-testid="register-step-label">{en ? `Step ${step} of 6` : `Stap ${step} van 6`}</p>}
          {children}
        </section>
        <footer className="mt-4 flex flex-wrap items-center justify-between gap-2 px-1 text-[11px] text-slate-600 sm:mt-8 sm:px-2">
          <span>© {new Date().getFullYear()} SuriRent. Alle rechten voorbehouden.</span>
          <span>Vragen? Neem <a className="font-semibold text-[#D94B00]" href="/contact">contact met ons op</a>.</span>
        </footer>
      </div>
    </main>
  );
}
