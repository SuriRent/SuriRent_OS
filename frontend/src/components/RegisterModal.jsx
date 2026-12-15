import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Building2, Check, Eye, EyeOff, Info, KeyRound, Loader2, Lock, Mail, MapPin, Package, Phone, User } from 'lucide-react';
import { useRegisterWizard } from './MobileAuthShell';
import { savePendingGoogleRegistration, validRegistrationPhone } from '../lib/registration-payment';
import { useAuth } from '../lib/auth';
import RegistrationShell from './RegistrationShell';
import PasswordStrength from './PasswordStrength';
import SaaSRegistrationPayment from '../pages/SaaSRegistrationPayment';

const TITLES = ['Hoe heet je bedrijf?', 'Hoe mogen we je noemen?', 'Maak je account aan', 'Kies je pakket'];
const SUBTITLES = [
  'Vul de bedrijfsgegevens in om je SuriRent-account aan te maken.',
  'Wie is de contactpersoon van het bedrijf?',
  'Stel je e-mailadres, wachtwoord en persoonlijke PIN in.',
  'Kies je land en pakket.',
];
const EN_TITLES = ['What is your company called?', 'What should we call you?', 'Create your account', 'Choose your plan'];
const EN_SUBTITLES = [
  'Enter your company details to create your SuriRent account.',
  'Who is the contact person for the company?',
  'Set your email, password and personal PIN.',
  'Choose your country and plan.',
];
const STEP_ICONS = [Building2, User, Lock, Package];

const inputClass = 'h-11 w-full rounded-xl border border-slate-200 bg-white px-3 text-base text-slate-900 outline-none transition focus:border-[#FF5C00] focus:ring-4 focus:ring-orange-100 sm:h-12 sm:px-4 sm:text-sm';

function Field({ icon: Icon, label, optional, hint, lang, children }) {
  return (
    <label className="block text-sm font-bold text-slate-800">
      <span className="registration-field-label">
        {Icon && <Icon aria-hidden="true" className="hidden h-5 w-5 shrink-0 lg:block" />}
        {label} {optional ? <span className="font-normal text-slate-400">{lang === 'en' ? '(optional)' : '(optioneel)'}</span> : <span className="text-[#FF5C00]">*</span>}
      </span>
      <span className="registration-field-control relative mt-1 block sm:mt-2">
        {Icon && <Icon aria-hidden="true" className="registration-input-icon hidden h-5 w-5 lg:block" />}
        {children}
      </span>
      {hint && <span className="registration-field-hint hidden"><Info aria-hidden="true" className="h-4 w-4 shrink-0" />{hint}</span>}
    </label>
  );
}

function Registration({ onClose, initialPlan, initialMode, onRegistered, scrollRef, restartNotice }) {
  const w = useRegisterWizard({ onClose, initialPlan, initialMode, onRegistered });
  const [googleError, setGoogleError] = useState('');
  const [lang, setLang] = useState(() => {
    try { return localStorage.getItem('register_lang') === 'en' ? 'en' : 'nl'; } catch { return 'nl'; }
  });
  const tr = (nl, en) => lang === 'en' ? en : nl;
  const changeLang = (value) => {
    setLang(value);
    try { localStorage.setItem('register_lang', value); } catch { /* preference is optional */ }
  };
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [w.step, scrollRef]);
  const selectedPlan = w.plans.find((item) => item.id === w.plan);
  const money = (plan) => `${plan.currency || 'SRD'} ${Number(plan.amount).toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const google = () => {
    if (!savePendingGoogleRegistration(w.plan, w.registrationMode, {
      telefoon: w.telefoon.trim(), address: w.address.trim(), company_name: w.companyName.trim(),
    })) {
      setGoogleError(tr('Registratie met Google is niet beschikbaar. Sta sessieopslag toe en probeer opnieuw.', 'Google registration is unavailable. Allow session storage and try again.'));
      return;
    }
    window.location.href = `https://auth.emergentagent.com/?redirect=${encodeURIComponent(`${window.location.origin}/auth/callback`)}`;
  };
  const StepIcon = STEP_ICONS[w.step];
  if (w.success) {
    return (
      <RegistrationShell phase="registration" lang={lang} onClose={onClose} trial>
        <div className="mx-auto max-w-lg rounded-2xl bg-white p-8 text-center" data-testid="register-trial-success">
          <Check className="mx-auto h-12 w-12 text-emerald-500" />
          <h1 className="mt-4 text-2xl font-black text-slate-900">{tr('Je proefperiode is gestart', 'Your trial has started')}</h1>
          <p className="mt-3 text-slate-600">{tr('Je kunt SuriRent 14 dagen proberen. Daarna kies je zelf of je wilt doorgaan; zonder bevestiging volgt geen factuur.', 'Try SuriRent for 14 days. Afterwards you decide whether to continue; no invoice is created without your confirmation.')}</p>
          <button type="button" onClick={w.goToPortal} className="mt-6 rounded-xl bg-[#FF5C00] px-6 py-3 font-bold text-white" data-testid="register-success-continue">{tr('Naar mijn dashboard', 'Go to my dashboard')}</button>
        </div>
      </RegistrationShell>
    );
  }
  return (
    <RegistrationShell phase="registration" step={w.step + 1} trial={w.registrationMode === 'trial'} lang={lang} onLangChange={changeLang} onBack={w.prev} onClose={onClose} backLabel={w.step === 0 ? tr('Sluiten', 'Close') : tr('Vorige', 'Back')}>
      <div className="grid gap-5 lg:grid-cols-[minmax(300px,0.82fr),minmax(0,1.4fr)] lg:gap-4" data-testid="register-card">
        <aside className="registration-plan-preview order-2 hidden rounded-2xl bg-[#FFF9F5] p-4 sm:block sm:p-5 lg:order-1 lg:p-4">
          <h2 className="text-lg font-black text-slate-900">{tr('Jouw abonnement', 'Your subscription')}</h2>
          <div className="mt-3 rounded-2xl border border-orange-100 bg-gradient-to-br from-orange-50 to-[#FFF8F4] p-4 sm:p-6 lg:p-4">
            {selectedPlan ? (
              <>
                <h3 className="text-xl font-black text-slate-900">{selectedPlan.name}</h3>
                {selectedPlan.description && <p className="mt-2 text-sm leading-relaxed text-slate-600">{selectedPlan.description}</p>}
                <p className="mt-4 text-xl font-black text-[#FF5C00]">{money(selectedPlan)}</p>
                <ul className="mt-4 space-y-2">
                  {(selectedPlan.features || []).map((feature) => (
                    <li key={feature} className="flex items-start gap-2 text-sm text-slate-700"><Check className="mt-0.5 h-4 w-4 shrink-0 text-[#FF5C00]" />{feature}</li>
                  ))}
                </ul>
              </>
            ) : (
              <p className="text-sm text-slate-600">{tr('Kies je pakket bij stap 4.', 'Choose your plan in step 4.')}</p>
            )}
          </div>
          <p className="mt-4 rounded-xl bg-orange-50 p-4 text-sm leading-relaxed text-orange-900">{w.registrationMode === 'trial'
            ? tr('14 dagen proberen zonder vooraf te betalen. Daarna kies je zelf of je doorgaat.', 'Try for 14 days without paying upfront. Afterwards you decide whether to continue.')
            : tr('Vul je gegevens in. Na registratie kies je direct je betaalmethode.', 'Enter your details, then choose your payment method.')}</p>
        </aside>
        <section className="registration-form-panel order-1 min-w-0 rounded-2xl bg-white p-4 sm:border sm:border-slate-100 sm:p-6 lg:order-2 lg:p-4">
          <div className="registration-form-heading">
            <span className="registration-step-icon hidden" aria-hidden="true"><StepIcon className="h-8 w-8" /></span>
            <div className="min-w-0 flex-1">
              <span className="registration-step-badge hidden" data-testid="register-desktop-step-label">{tr(`Stap ${w.step + 1} van ${w.registrationMode === 'trial' ? 4 : 6}`, `Step ${w.step + 1} of ${w.registrationMode === 'trial' ? 4 : 6}`)}</span>
              <div className="flex items-start justify-between gap-3">
                <h1 className="text-xl font-black text-slate-900 sm:text-2xl" data-testid="register-title">{(lang === 'en' ? EN_TITLES : TITLES)[w.step]}</h1>
                <select aria-label="Language / taal" value={lang} data-testid="register-lang-toggle" onChange={(e) => changeLang(e.target.value)}
                  className="rounded-xl border border-slate-200 bg-white px-2 py-2 text-sm font-bold text-slate-700 lg:hidden">
                  <option value="nl">NL</option><option value="en">EN</option>
                </select>
              </div>
              <p className="registration-form-subtitle mt-1 text-sm text-slate-600">{(lang === 'en' ? EN_SUBTITLES : SUBTITLES)[w.step]}</p>
            </div>
          </div>
          {w.error && <div role="alert" data-testid="register-error" className="mt-4 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">{w.error}</div>}
          {restartNotice && <div role="status" className="mt-4 rounded-xl border border-orange-200 bg-orange-50 p-3 text-sm text-orange-900">{tr('Je vorige registratie is verwijderd. Je kunt je bedrijf opnieuw registreren.', 'Your previous registration was removed. You can register your company again.')}</div>}
          {googleError && <div role="alert" className="mt-4 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">{googleError}</div>}
          <div className="registration-fields mt-4 space-y-3 sm:mt-5 sm:space-y-4 lg:mt-3 lg:space-y-3">
            {w.step === 0 && (
              <>
                <fieldset>
                  <legend className="mb-2 text-sm font-bold text-slate-800">{tr('Hoe wil je starten?', 'How would you like to start?')}</legend>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {[['trial', tr('14 dagen proberen', 'Try for 14 days'), tr('Geen betaling vooraf; daarna kies je zelf.', 'No payment upfront; you decide afterwards.')], ['paid', tr('Direct betalen', 'Pay now'), tr('Start na betaling met je abonnement.', 'Start your subscription after payment.')]].map(([value, title, description]) => (
                      <label key={value} className={`flex cursor-pointer gap-3 rounded-xl border-2 p-3 ${w.registrationMode === value ? 'border-[#FF5C00] bg-orange-50' : 'border-slate-200'}`}>
                        <input type="radio" name="registration-mode" value={value} checked={w.registrationMode === value} onChange={() => w.setRegistrationMode(value)} data-testid={`register-mode-${value}`} />
                        <span><span className="block text-sm font-bold">{title}</span><span className="block text-xs text-slate-600">{description}</span></span>
                      </label>
                    ))}
                  </div>
                </fieldset>
                <div className="grid gap-3 sm:grid-cols-2 sm:gap-4">
                  <Field icon={Building2} label={tr('Bedrijfsnaam', 'Company name')} hint={tr('Vul de volledige bedrijfsnaam in.', 'Enter the full company name.')} lang={lang}>
                    <input className={inputClass} value={w.companyName} onChange={(e) => w.setCompanyName(e.target.value)} data-testid="register-company" autoComplete="organization" placeholder="Bijv. Demo Vastgoed N.V." />
                  </Field>
                  <Field icon={MapPin} label={tr('Adres', 'Address')} lang={lang}>
                    <input required className={inputClass} value={w.address} onChange={(e) => w.setAddress(e.target.value)} data-testid="register-address" autoComplete="street-address" placeholder={tr('Straat, huisnummer en plaats', 'Street, house number and city')} />
                  </Field>
                </div>
                {w.portalPreview.slug && (
                  <p className={`text-xs font-semibold ${w.slugStatus === 'taken' ? 'text-red-600' : 'text-slate-500'}`} data-testid="register-slug-preview">
                    {w.portalPreview.host}/{w.portalPreview.slug} {w.slugStatus === 'taken' ? tr('· Bezet', '· Taken') : w.slugStatus === 'available' ? tr('· Vrij', '· Available') : ''}
                  </p>
                )}
              </>
            )}
            {w.step === 1 && (
              <>
                <div className="grid gap-3 sm:grid-cols-2 sm:gap-4">
                  <Field icon={User} label={tr('Voor- en achternaam', 'Full name')} hint={tr('Deze naam zie je terug in je account.', 'This name is shown in your account.')} lang={lang}><input className={inputClass} value={w.name} onChange={(e) => w.setName(e.target.value)} data-testid="register-name" autoComplete="name" placeholder={tr('Voor- en achternaam', 'Full name')} /></Field>
                  <Field icon={Phone} label={tr('Telefoonnummer', 'Phone')} hint={tr('Vul 6 tot 15 cijfers in.', 'Enter 6 to 15 digits.')} lang={lang}><input required className={inputClass} type="tel" value={w.telefoon} onChange={(e) => w.setTelefoon(e.target.value)} data-testid="register-phone" autoComplete="tel" placeholder="+597 880 1001" /></Field>
                </div>
                {w.telefoon && !validRegistrationPhone(w.telefoon) && <p role="alert" className="text-xs font-semibold text-red-700">
                  {tr('Vul een geldig telefoonnummer in met 6 tot 15 cijfers.', 'Enter a valid phone number with 6 to 15 digits.')}
                </p>}
                <button type="button" onClick={google} disabled={!w.stepValid} data-testid="register-google-btn"
                  className="flex h-12 w-full items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white text-sm font-bold text-slate-800 hover:border-orange-300 disabled:cursor-not-allowed disabled:opacity-50">
                  <span className="text-lg font-black text-[#4285F4] lg:hidden">G</span>
                  <svg aria-hidden="true" className="hidden h-6 w-6 shrink-0 lg:block" viewBox="0 0 24 24">
                    <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" />
                    <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" />
                    <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" />
                    <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" />
                  </svg>
                  {tr('Snel registreren met Google', 'Quick sign-up with Google')} <ArrowRight className="h-4 w-4" />
                </button>
              </>
            )}
            {w.step === 2 && (
              <div className="grid gap-3 sm:grid-cols-2 sm:gap-4">
                <Field icon={Mail} label={tr('E-mailadres', 'Email address')} hint={tr('Hier ontvang je bevestigingen.', 'Confirmations are sent here.')} lang={lang}><input className={inputClass} type="email" value={w.email} onChange={(e) => w.setEmail(e.target.value)} data-testid="register-email" autoComplete="email" placeholder="naam@bedrijf.sr" /></Field>
                <Field icon={Lock} label={tr('Wachtwoord', 'Password')} lang={lang}>
                  <span className="relative block"><input className={`${inputClass} pr-12`} type={w.showPw ? 'text' : 'password'} value={w.password} onChange={(e) => w.setPassword(e.target.value)} data-testid="register-password" autoComplete="new-password" placeholder={tr('Minimaal 6 tekens', 'At least 6 characters')} />
                    <button type="button" onClick={() => w.setShowPw(!w.showPw)} aria-label={w.showPw ? tr('Wachtwoord verbergen', 'Hide password') : tr('Wachtwoord tonen', 'Show password')} className="absolute right-4 top-3 text-slate-500">{w.showPw ? <EyeOff className="h-5 w-5" /> : <Eye className="h-5 w-5" />}</button>
                  </span>
                  <span className="mt-2 block"><PasswordStrength password={w.password} lang={lang} /></span>
                </Field>
                <div className="grid grid-cols-2 items-end gap-3 sm:contents">
                  <Field icon={KeyRound} label={tr('Persoonlijke PIN (4 cijfers)', 'Personal PIN (4 digits)')} lang={lang}><input className={inputClass} type="password" inputMode="numeric" autoComplete="new-password" maxLength={4} value={w.personalPin} onChange={(e) => w.setPersonalPin(e.target.value.replace(/\D/g, '').slice(0, 4))} data-testid="register-personal-pin" placeholder={tr('Kies een PIN', 'Choose a PIN')} /></Field>
                  <Field icon={KeyRound} label={tr('Bevestig je PIN', 'Confirm your PIN')} lang={lang}><input className={inputClass} type="password" inputMode="numeric" autoComplete="new-password" maxLength={4} value={w.confirmPersonalPin} onChange={(e) => w.setConfirmPersonalPin(e.target.value.replace(/\D/g, '').slice(0, 4))} data-testid="register-personal-pin-confirm" placeholder={tr('Herhaal je PIN', 'Repeat your PIN')} /></Field>
                </div>
                {w.personalPin.length === 4 && w.confirmPersonalPin.length === 4 && w.personalPin !== w.confirmPersonalPin && <p role="alert" className="text-sm text-red-600">{tr('De PIN-codes komen niet overeen.', 'PINs do not match.')}</p>}
              </div>
            )}
            {w.step === 3 && (
              <div className="space-y-3 sm:space-y-4">
                <div>
                  <p className="mb-2 text-sm font-bold text-slate-800">{tr('Land en valuta', 'Country and currency')}</p>
                  <button type="button" onClick={() => w.setCountry('SR')} data-testid="register-country-sr" aria-pressed={w.country === 'SR'} className="flex w-full items-center justify-between rounded-xl border-2 border-[#FF5C00] bg-orange-50 px-4 py-3 text-sm font-bold text-slate-800"><span>Suriname · SRD</span><Check className="h-4 w-4 text-[#FF5C00]" /></button>
                </div>
                <div>
                  <p className="mb-2 text-sm font-bold text-slate-800">{tr('Kies je pakket', 'Choose your plan')}</p>
                  {w.plansLoading && w.plans.length === 0 ? <p className="flex items-center gap-2 py-4 text-sm text-slate-500"><Loader2 className="h-5 w-5 animate-spin text-[#FF5C00]" /> {tr('Pakketten laden...', 'Loading plans...')}</p> : w.plansError ? (
                    <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700" role="alert">
                      {w.plansError} <button type="button" onClick={w.retryPlans} className="font-bold underline">{tr('Opnieuw proberen', 'Try again')}</button>
                    </div>
                  ) : w.plans.filter((plan) => Number(plan.amount) > 0).length === 0 ? (
                    <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-900" role="alert">{tr('Er zijn momenteel geen betaalde pakketten beschikbaar. Neem contact op met support.', 'No paid plans are currently available. Please contact support.')}</p>
                  ) : (
                    <div className="grid gap-2 min-[380px]:grid-cols-2 xl:grid-cols-3">
                      {w.plans.filter((plan) => Number(plan.amount) > 0).map((plan) => (
                        <button key={plan.id} type="button" onClick={() => w.setPlan(plan.id)} data-testid={`register-plan-${plan.id}`} aria-pressed={w.plan === plan.id}
                          className={`rounded-xl border-2 p-3 text-left sm:p-4 lg:p-2 ${w.plan === plan.id ? 'border-[#FF5C00] bg-orange-50' : 'border-slate-200 bg-white hover:border-orange-300'}`}>
                          <span className="block font-black text-slate-900">{plan.name}</span>
                          <span className="mt-1 block text-xs text-slate-600">{plan.description}</span>
                          <span className="mt-2 block font-black text-[#FF5C00]">{money(plan)}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
          <div className="registration-form-actions">
            <button type="button" onClick={w.prev} data-testid="register-prev" className="hidden items-center justify-center gap-3 border border-slate-200 bg-white text-base font-bold text-[#0B1B3F] hover:border-[#FF5C00] lg:flex">
              <ArrowLeft className="h-5 w-5" />{w.step === 0 ? tr('Sluiten', 'Close') : tr('Vorige', 'Back')}
            </button>
            <button type="button" onClick={w.next} disabled={!w.stepValid || w.loading} data-testid="register-next"
              className="mt-4 flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-[#FF6A00] to-[#FF4E00] text-base font-black text-white shadow-[0_12px_24px_-10px_rgba(255,92,0,0.8)] disabled:cursor-not-allowed disabled:opacity-50 sm:mt-6 sm:h-14 lg:mt-4 lg:h-12">
              {w.loading ? <><Loader2 className="h-5 w-5 animate-spin" /> {tr('Account aanmaken...', 'Creating account...')}</> : <>{w.step < 3 ? tr('Volgende', 'Next') : w.registrationMode === 'trial' ? tr('Proefperiode starten', 'Start trial') : tr('Account aanmaken & betalen', 'Create account & pay')} <ArrowRight className="h-5 w-5" /></>}
            </button>
          </div>
        </section>
      </div>
    </RegistrationShell>
  );
}

export default function RegisterModal({ open, onClose, initialPlan, initialMode = 'trial' }) {
  const [invoiceId, setInvoiceId] = useState(null);
  const { user, registrationReset } = useAuth();
  const company = user?.active_company || user?.company;
  const pendingInvoiceId = (user?._billing_status === 'pending_payment' || company?.billing_status === 'pending_payment')
    ? company?.pending_invoice_id : null;
  const activeInvoiceId = registrationReset ? null : invoiceId || pendingInvoiceId;
  const scrollRef = useRef(null);
  useEffect(() => {
    if (registrationReset) setInvoiceId(null);
  }, [registrationReset]);
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [activeInvoiceId]);
  if (!open) return null;
  return (
    <div ref={scrollRef} className="fixed inset-0 z-[200] overflow-y-auto" data-testid="registration-flow">
      {activeInvoiceId
        ? <SaaSRegistrationPayment invoiceId={activeInvoiceId} onBack={onClose} />
        : <Registration onClose={onClose} initialPlan={initialPlan} initialMode={registrationReset ? 'paid' : initialMode} onRegistered={setInvoiceId} scrollRef={scrollRef} restartNotice={registrationReset} />}
    </div>
  );
}
