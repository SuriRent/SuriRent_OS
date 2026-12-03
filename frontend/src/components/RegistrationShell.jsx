import { createContext, useContext, useEffect } from 'react';
import { ArrowLeft, Check } from 'lucide-react';
import { CheckoutBrandHeader } from './CheckoutBrandHeader';

export const EmbeddedRegistrationCheckout = createContext(null);

export default function RegistrationShell({ phase, step, onBack, backLabel = 'Terug', lang = 'nl', fillHeight = false, children }) {
  const embedded = useContext(EmbeddedRegistrationCheckout);
  useEffect(() => {
    if (embedded && step === 6) embedded.onPaid();
  }, [embedded, step]);
  if (embedded) return children;

  const en = lang === 'en';
  const stages = en
    ? ['Company', 'Person', 'Account', 'Plan', 'Payment', 'Activation']
    : ['Bedrijf', 'Persoon', 'Account', 'Pakket', 'Betaling', 'Activatie'];
  const phases = en ? ['Registration', 'Payment', 'Activation'] : ['Registratie', 'Betaling', 'Activatie'];
  const currentPhase = step <= 4 ? 1 : step === 5 ? 2 : 3;
  return (
    <main className={`min-h-screen bg-[#F4F6F9] px-3 pb-5 pt-4 sm:px-6 lg:pb-0 ${fillHeight ? 'lg:[@media(min-height:850px)]:flex lg:[@media(min-height:850px)]:pb-4' : ''}`} style={{ paddingTop: 'max(env(safe-area-inset-top), 12px)' }} data-testid="registration-shell">
      <div className={`mx-auto w-full max-w-[1360px] ${fillHeight ? 'lg:[@media(min-height:850px)]:flex lg:[@media(min-height:850px)]:flex-1 lg:[@media(min-height:850px)]:flex-col' : ''}`}>
        <header className="mb-3 flex items-center justify-between gap-3 sm:mb-4 lg:mb-3">
          <div className="[&>div]:mb-0"><CheckoutBrandHeader testid="registration-payment-brand" light /></div>
          {onBack && (
            <button type="button" onClick={onBack} data-testid={phase === 'registration' ? 'register-back' : 'registration-payment-back'}
              className="inline-flex shrink-0 items-center gap-2 rounded-xl bg-white px-3 py-2 text-sm font-bold text-slate-800 shadow-sm sm:px-4">
              <ArrowLeft className="h-4 w-4" /> {backLabel}
            </button>
          )}
        </header>
        <section className={`sm:rounded-3xl sm:border sm:border-slate-200 sm:bg-white sm:p-6 sm:shadow-sm lg:p-4 ${fillHeight ? 'lg:[@media(min-height:850px)]:flex lg:[@media(min-height:850px)]:flex-1 lg:[@media(min-height:850px)]:flex-col lg:[@media(min-height:850px)]:p-6' : ''}`}>
          {step && <ol className="mb-3 grid grid-cols-3 gap-1 border-y border-slate-200 py-2 sm:hidden" aria-label={en ? 'Registration phases' : 'Registratiefasen'}>
            {phases.map((label, index) => {
              const phaseNumber = index + 1;
              const active = phaseNumber === currentPhase;
              const complete = phaseNumber < currentPhase;
              return (
                <li key={label} className="flex min-w-0 items-center gap-1.5" aria-current={active ? 'step' : undefined}>
                  <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-black ${active || complete ? 'bg-[#FF5C00] text-white' : 'bg-slate-200 text-slate-500'}`}>
                    {complete ? <Check className="h-4 w-4" aria-hidden="true" /> : phaseNumber}
                  </span>
                  <span className={`truncate text-xs font-extrabold ${active || complete ? 'text-slate-900' : 'text-slate-500'}`}>{label}</span>
                </li>
              );
            })}
          </ol>}
          {step && <div className="mb-4 hidden rounded-xl bg-[#F4F6F9] p-3 sm:block lg:mb-3 lg:p-2">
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
          {step && <p className="mb-3 text-xs font-bold text-[#D94B00]" data-testid="register-step-label">{en ? `Step ${step} of 6` : `Stap ${step} van 6`}<span className="sm:hidden"> · {stages[step - 1]}</span></p>}
          {children}
        </section>
        <footer className="mt-4 hidden flex-wrap items-center justify-between gap-2 px-1 text-[11px] text-slate-600 sm:flex sm:px-2 lg:mt-1">
          <span>© {new Date().getFullYear()} SuriRent. Alle rechten voorbehouden.</span>
          <span>Vragen? Neem <a className="font-semibold text-[#D94B00]" href="/contact">contact met ons op</a>.</span>
        </footer>
      </div>
    </main>
  );
}
