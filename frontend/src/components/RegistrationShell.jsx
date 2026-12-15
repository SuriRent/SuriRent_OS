import { createContext, useContext, useEffect } from 'react';
import { ArrowLeft, Check, X } from 'lucide-react';
import { CheckoutBrandHeader } from './CheckoutBrandHeader';
import { RegistrationLanguageSwitch, RegistrationSidePanel } from './DesktopRegisterWizard';
import { publicMarketingUrl } from '../lib/env';
import './RegistrationShell.css';

export const EmbeddedRegistrationCheckout = createContext(null);

export default function RegistrationShell({ phase, step, onBack, onClose, backLabel = 'Terug', lang = 'nl', onLangChange, desktopFooter, fillHeight = false, trial = false, children }) {
  const embedded = useContext(EmbeddedRegistrationCheckout);
  useEffect(() => {
    if (embedded && step === 6) embedded.onPaid();
  }, [embedded, step]);
  if (embedded) return children;

  const en = lang === 'en';
  const allStages = en
    ? ['Company', 'Person', 'Account', 'Plan', 'Payment', 'Activation']
    : ['Bedrijf', 'Persoon', 'Account', 'Pakket', 'Betaling', 'Activatie'];
  const stages = trial ? allStages.slice(0, 4) : allStages;
  const phases = trial ? [en ? 'Registration' : 'Registratie'] : en ? ['Registration', 'Payment', 'Activation'] : ['Registratie', 'Betaling', 'Activatie'];
  const currentPhase = step <= 4 ? 1 : step === 5 ? 2 : 3;
  const brandSubtitle = trial ? (en ? 'Free trial' : 'Gratis proberen') : undefined;
  return (
    <main className={`${step ? 'registration-desktop-layout' : ''} bg-[#F4F6F9] px-3 pt-4 sm:px-6 ${fillHeight ? 'registration-checkout flex min-h-[100dvh] pb-4' : 'min-h-screen pb-5 lg:pb-0'}`} style={{ paddingTop: 'max(env(safe-area-inset-top), 12px)' }} data-testid="registration-shell">
      {step && <div className="registration-desktop-sidebar hidden lg:block"><RegistrationSidePanel lang={lang} footer={desktopFooter} /></div>}
      <div className={`registration-desktop-main mx-auto w-full max-w-[1360px] ${fillHeight ? 'flex min-w-0 flex-1 flex-col' : ''}`}>
        {step && <header className="registration-desktop-header hidden lg:flex">
          {onBack ? <button type="button" onClick={onBack} data-testid="register-desktop-back" className="registration-desktop-header-button">
            <ArrowLeft className="h-4 w-4" /> {backLabel}
          </button> : <span />}
          <CheckoutBrandHeader testid="registration-desktop-brand" light subtitle={brandSubtitle} />
          <div className="flex items-center justify-end gap-3">
            {onLangChange && <RegistrationLanguageSwitch lang={lang} setLang={onLangChange} testId="register-desktop-lang-toggle" />}
            {(onClose || onBack) && <button type="button" onClick={onClose || onBack} aria-label={en ? 'Close' : 'Sluiten'} data-testid="register-desktop-close" className="registration-desktop-header-button registration-desktop-close">
              <X className="h-5 w-5" />
            </button>}
          </div>
        </header>}
        <header className={`mb-3 flex shrink-0 items-center justify-between gap-3 sm:mb-4 lg:mb-3 ${step ? 'lg:hidden' : ''}`}>
          <div className="[&>div]:mb-0"><CheckoutBrandHeader testid="registration-payment-brand" light subtitle={brandSubtitle} /></div>
          {onBack && (
            <button type="button" onClick={onBack} data-testid={phase === 'registration' ? 'register-back' : 'registration-payment-back'}
              className="inline-flex shrink-0 items-center gap-2 rounded-xl bg-white px-3 py-2 text-sm font-bold text-slate-800 shadow-sm sm:px-4">
              <ArrowLeft className="h-4 w-4" /> {backLabel}
            </button>
          )}
        </header>
        <section className={`registration-shell-card ${phase === 'registration' ? 'registration-shell-form' : ''} sm:rounded-3xl sm:border sm:border-slate-200 sm:bg-white sm:p-6 sm:shadow-sm lg:p-4 ${fillHeight ? 'flex flex-1 flex-col 2xl:[@media(min-height:1080px)]:p-6' : ''}`}>
          {step && <ol className={`mb-3 grid ${trial ? 'grid-cols-1' : 'grid-cols-3'} gap-1 border-y border-slate-200 py-2 sm:hidden`} aria-label={en ? 'Registration phases' : 'Registratiefasen'}>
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
          {step && <div className="registration-checkout-progress mb-4 hidden rounded-xl bg-[#F4F6F9] p-3 sm:block lg:mb-3 lg:p-2">
            <ol className={`grid grid-cols-3 gap-2 ${trial ? 'sm:grid-cols-4' : 'sm:grid-cols-6'} sm:gap-3`} aria-label={en ? 'Registration progress' : 'Registratievoortgang'} data-testid="registration-payment-progress">
              {stages.map((stage, index) => {
                const active = index + 1 === step;
                const complete = index + 1 < step;
                return (
                  <li key={stage} className="registration-progress-item flex min-w-0 items-center gap-2" aria-current={active ? 'step' : undefined} data-complete={complete ? 'true' : undefined} data-testid={`registration-progress-step-${index + 1}`}>
                    <span className={`registration-progress-number flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-sm font-black ${
                      active || complete ? 'bg-[#FF5C00] text-white' : 'bg-slate-200 text-slate-500'
                    }`}>
                      {index + 1}
                    </span>
                    <span className="min-w-0">
                      <span className="registration-progress-caption block text-[10px] font-bold text-slate-500">{en ? `Step ${index + 1}` : `Stap ${index + 1}`}</span>
                      <span className={`registration-progress-label block truncate text-xs font-extrabold sm:text-sm ${active || complete ? 'text-slate-900' : 'text-slate-500'}`}>{stage}</span>
                    </span>
                  </li>
                );
              })}
            </ol>
          </div>}
          {step && <p className="mb-3 text-xs font-bold text-[#D94B00]" data-testid="register-step-label">{en ? `Step ${step} of ${stages.length}` : `Stap ${step} van ${stages.length}`}<span className="sm:hidden"> · {stages[step - 1]}</span></p>}
          {children}
        </section>
        <footer className={`shrink-0 flex-wrap items-center justify-between gap-2 px-1 text-[11px] text-slate-600 sm:px-2 ${fillHeight ? 'mt-3 flex' : 'mt-4 hidden sm:flex lg:mt-1'}`} data-testid="registration-footer">
          <span>© {new Date().getFullYear()} SuriRent. Alle rechten voorbehouden.</span>
          <span>Vragen? Neem <a className="font-semibold text-[#D94B00]" href={`${publicMarketingUrl()}/contact`}>contact met ons op</a>.</span>
        </footer>
      </div>
    </main>
  );
}
