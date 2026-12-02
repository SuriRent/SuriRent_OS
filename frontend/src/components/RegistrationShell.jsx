import { ArrowLeft } from 'lucide-react';
import { CheckoutBrandHeader } from './CheckoutBrandHeader';

export default function RegistrationShell({ phase, step, onBack, backLabel = 'Terug', lang = 'nl', children }) {
  const en = lang === 'en';
  const stages = en
    ? ['Company', 'Person', 'Account', 'Plan', 'Payment', 'Activation']
    : ['Bedrijf', 'Persoon', 'Account', 'Pakket', 'Betaling', 'Activatie'];
  return (
    <main className="min-h-screen bg-[#F4F6F9] px-3 pb-5 pt-4 sm:px-6 lg:pb-0" style={{ paddingTop: 'max(env(safe-area-inset-top), 12px)' }} data-testid="registration-shell">
      <div className="mx-auto max-w-[1360px]">
        <header className="mb-4 flex items-center justify-between gap-3 lg:mb-3">
          <div className="[&>div]:mb-0"><CheckoutBrandHeader testid="registration-payment-brand" light /></div>
          {onBack && (
            <button type="button" onClick={onBack} data-testid={phase === 'registration' ? 'register-back' : 'registration-payment-back'}
              className="inline-flex shrink-0 items-center gap-2 rounded-xl bg-white px-3 py-2 text-sm font-bold text-slate-800 shadow-sm sm:px-4">
              <ArrowLeft className="h-4 w-4" /> {backLabel}
            </button>
          )}
        </header>
        <section className="rounded-2xl border border-slate-200 bg-white p-3 shadow-sm sm:rounded-3xl sm:p-6 lg:p-4">
          {step && <div className="mb-4 rounded-xl bg-[#F4F6F9] p-3 lg:mb-3 lg:p-2">
            <ol className="grid grid-cols-3 gap-2 sm:grid-cols-6 sm:gap-3" aria-label={en ? 'Registration progress' : 'Registratievoortgang'} data-testid="registration-payment-progress">
              {stages.map((stage, index) => {
                const active = index + 1 === step;
                const complete = index + 1 < step;
                return (
                  <li key={stage} className="flex min-w-0 items-center gap-2" aria-current={active ? 'step' : undefined} data-testid={`registration-progress-step-${index + 1}`}>
                    <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-sm font-black ${
                      active || complete ? 'bg-[#FF5C00] text-white' : 'bg-slate-200 text-slate-500'
                    }`}>
                      {index + 1}
                    </span>
                    <span className="min-w-0">
                      <span className="block text-[10px] font-bold text-slate-500">{en ? `Step ${index + 1}` : `Stap ${index + 1}`}</span>
                      <span className={`block truncate text-xs font-extrabold sm:text-sm ${active || complete ? 'text-slate-900' : 'text-slate-500'}`}>{stage}</span>
                    </span>
                  </li>
                );
              })}
            </ol>
          </div>}
          {step && <p className="mb-3 text-xs font-bold text-[#D94B00]" data-testid="register-step-label">{en ? `Step ${step} of 6` : `Stap ${step} van 6`}</p>}
          {children}
        </section>
        <footer className="mt-4 flex flex-wrap items-center justify-between gap-2 px-1 text-[11px] text-slate-600 sm:px-2 lg:mt-1">
          <span>© {new Date().getFullYear()} SuriRent. Alle rechten voorbehouden.</span>
          <span>Vragen? Neem <a className="font-semibold text-[#D94B00]" href="/contact">contact met ons op</a>.</span>
        </footer>
      </div>
    </main>
  );
}
