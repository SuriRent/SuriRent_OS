import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Check, Eye, EyeOff, Loader2 } from 'lucide-react';
import { useRegisterWizard } from './MobileAuthShell';
import { savePendingGoogleRegistration } from '../lib/registration-payment';
import { useAuth } from '../lib/auth';
import RegistrationShell from './RegistrationShell';
import PasswordStrength from './PasswordStrength';
import SaaSRegistrationPayment from '../pages/SaaSRegistrationPayment';

const STEPS = ['Bedrijf', 'Persoon', 'Account', 'Pakket'];
const TITLES = ['Hoe heet je bedrijf?', 'Hoe mogen we je noemen?', 'Maak je account aan', 'Kies je pakket'];
const SUBTITLES = [
  'Vul de bedrijfsgegevens in om je SuriRent-account aan te maken.',
  'Wie is de contactpersoon van het bedrijf?',
  'Stel je e-mailadres, wachtwoord en persoonlijke PIN in.',
  'Kies je land en pakket. Daarna ga je verder naar betalen.',
];
const EN_STEPS = ['Company', 'Person', 'Account', 'Plan'];
const EN_TITLES = ['What is your company called?', 'What should we call you?', 'Create your account', 'Choose your plan'];
const EN_SUBTITLES = [
  'Enter your company details to create your SuriRent account.',
  'Who is the contact person for the company?',
  'Set your email, password and personal PIN.',
  'Choose your country and plan, then continue to payment.',
];

const inputClass = 'h-12 w-full rounded-xl border border-slate-200 bg-white px-4 text-sm text-slate-900 outline-none transition focus:border-[#FF5C00] focus:ring-4 focus:ring-orange-100';

function Field({ label, optional, lang, children }) {
  return (
    <label className="block text-sm font-bold text-slate-800">
      {label} {optional ? <span className="font-normal text-slate-400">{lang === 'en' ? '(optional)' : '(optioneel)'}</span> : <span className="text-[#FF5C00]">*</span>}
      <span className="mt-2 block">{children}</span>
    </label>
  );
}

function Registration({ onClose, initialPlan, onRegistered, scrollRef }) {
  const w = useRegisterWizard({ onClose, initialPlan, onRegistered });
  const [lang, setLang] = useState(() => {
    try { return localStorage.getItem('register_lang') === 'en' ? 'en' : 'nl'; } catch { return 'nl'; }
  });
  const tr = (nl, en) => lang === 'en' ? en : nl;
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [w.step, scrollRef]);
  const selectedPlan = w.plans.find((item) => item.id === w.plan);
  const money = (plan) => `${plan.currency || 'SRD'} ${Number(plan.amount).toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const google = () => {
    savePendingGoogleRegistration(w.plan);
    window.location.href = `https://auth.emergentagent.com/?redirect=${encodeURIComponent(`${window.location.origin}/auth/callback`)}`;
  };
  return (
    <RegistrationShell phase="registration" step={w.step + 1} lang={lang} onBack={w.prev} backLabel={w.step === 0 ? tr('Sluiten', 'Close') : tr('Vorige', 'Back')}>
      <div className="mb-5 grid grid-cols-4 gap-1.5" aria-label={lang === 'en' ? `Registration step ${w.step + 1} of 4` : `Registratiestap ${w.step + 1} van 4`} data-testid="register-stepper">
        {(lang === 'en' ? EN_STEPS : STEPS).map((label, index) => (
          <div key={label} data-testid={`register-stepper-${index}`}>
            <div className={`h-1.5 rounded-full ${index <= w.step ? 'bg-[#FF5C00]' : 'bg-slate-200'}`} />
            <span className={`mt-1 block text-[10px] font-bold sm:text-xs ${index === w.step ? 'text-[#D94B00]' : 'text-slate-500'}`}>{label}</span>
          </div>
        ))}
      </div>
      <div className="grid gap-5 lg:grid-cols-[minmax(300px,0.82fr),minmax(0,1.4fr)] lg:gap-6" data-testid="register-card">
        <aside className="order-2 rounded-2xl bg-[#FFF9F5] p-4 sm:p-5 lg:order-1">
          <h2 className="text-lg font-black text-slate-900">{tr('Jouw abonnement', 'Your subscription')}</h2>
          <div className="mt-3 rounded-2xl border border-orange-100 bg-gradient-to-br from-orange-50 to-[#FFF8F4] p-4 sm:p-6">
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
          <p className="mt-4 rounded-xl bg-orange-50 p-4 text-sm leading-relaxed text-orange-900">{tr('Vul je gegevens in. Na registratie kies je direct je betaalmethode.', 'Enter your details, then choose your payment method.')}</p>
        </aside>
        <section className="order-1 min-w-0 rounded-2xl border border-slate-100 p-4 sm:p-6 lg:order-2">
          <div className="flex items-start justify-between gap-3">
            <h1 className="text-2xl font-black text-slate-900" data-testid="register-title">{(lang === 'en' ? EN_TITLES : TITLES)[w.step]}</h1>
            <select aria-label="Language / taal" value={lang} data-testid="register-lang-toggle" onChange={(e) => {
              setLang(e.target.value);
              try { localStorage.setItem('register_lang', e.target.value); } catch { /* preference is optional */ }
            }} className="rounded-xl border border-slate-200 bg-white px-2 py-2 text-sm font-bold text-slate-700">
              <option value="nl">NL</option><option value="en">EN</option>
            </select>
          </div>
          <p className="mt-1 text-sm text-slate-600">{(lang === 'en' ? EN_SUBTITLES : SUBTITLES)[w.step]}</p>
          {w.error && <div role="alert" data-testid="register-error" className="mt-4 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">{w.error}</div>}
          <div className="mt-5 space-y-4">
            {w.step === 0 && (
              <>
                <button type="button" onClick={google} data-testid="register-google-btn"
                  className="flex h-12 w-full items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white text-sm font-bold text-slate-800 hover:border-orange-300">
                  <span className="text-lg font-black text-[#4285F4]">G</span> {tr('Snel registreren met Google', 'Quick sign-up with Google')} <ArrowRight className="h-4 w-4" />
                </button>
                <div className="flex items-center gap-3 text-xs font-bold text-slate-400"><span className="h-px flex-1 bg-slate-200" /> {tr('OF', 'OR')} <span className="h-px flex-1 bg-slate-200" /></div>
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label={tr('Bedrijfsnaam', 'Company name')} lang={lang}>
                    <input className={inputClass} value={w.companyName} onChange={(e) => w.setCompanyName(e.target.value)} data-testid="register-company" autoComplete="organization" placeholder="Bijv. Demo Vastgoed N.V." />
                  </Field>
                  <Field label={tr('Adres', 'Address')} optional lang={lang}>
                    <input className={inputClass} value={w.address} onChange={(e) => w.setAddress(e.target.value)} data-testid="register-address" autoComplete="street-address" placeholder={tr('Straat, huisnummer en plaats', 'Street, house number and city')} />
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
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label={tr('Voor- en achternaam', 'Full name')} lang={lang}><input className={inputClass} value={w.name} onChange={(e) => w.setName(e.target.value)} data-testid="register-name" autoComplete="name" placeholder={tr('Voor- en achternaam', 'Full name')} /></Field>
                <Field label={tr('Telefoonnummer', 'Phone')} optional lang={lang}><input className={inputClass} type="tel" value={w.telefoon} onChange={(e) => w.setTelefoon(e.target.value)} data-testid="register-phone" autoComplete="tel" placeholder="+597 880 1001" /></Field>
              </div>
            )}
            {w.step === 2 && (
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label={tr('E-mailadres', 'Email address')} lang={lang}><input className={inputClass} type="email" value={w.email} onChange={(e) => w.setEmail(e.target.value)} data-testid="register-email" autoComplete="email" placeholder="naam@bedrijf.sr" /></Field>
                <Field label={tr('Wachtwoord', 'Password')} lang={lang}>
                  <span className="relative block"><input className={`${inputClass} pr-12`} type={w.showPw ? 'text' : 'password'} value={w.password} onChange={(e) => w.setPassword(e.target.value)} data-testid="register-password" autoComplete="new-password" placeholder={tr('Minimaal 6 tekens', 'At least 6 characters')} />
                    <button type="button" onClick={() => w.setShowPw(!w.showPw)} aria-label={w.showPw ? tr('Wachtwoord verbergen', 'Hide password') : tr('Wachtwoord tonen', 'Show password')} className="absolute right-4 top-3 text-slate-500">{w.showPw ? <EyeOff className="h-5 w-5" /> : <Eye className="h-5 w-5" />}</button>
                  </span>
                  <span className="mt-2 block"><PasswordStrength password={w.password} lang={lang} /></span>
                </Field>
                <Field label={tr('Persoonlijke PIN (4 cijfers)', 'Personal PIN (4 digits)')} lang={lang}><input className={inputClass} type="password" inputMode="numeric" autoComplete="new-password" maxLength={4} value={w.personalPin} onChange={(e) => w.setPersonalPin(e.target.value.replace(/\D/g, '').slice(0, 4))} data-testid="register-personal-pin" placeholder={tr('Kies een PIN', 'Choose a PIN')} /></Field>
                <Field label={tr('Bevestig je PIN', 'Confirm your PIN')} lang={lang}><input className={inputClass} type="password" inputMode="numeric" autoComplete="new-password" maxLength={4} value={w.confirmPersonalPin} onChange={(e) => w.setConfirmPersonalPin(e.target.value.replace(/\D/g, '').slice(0, 4))} data-testid="register-personal-pin-confirm" placeholder={tr('Herhaal je PIN', 'Repeat your PIN')} /></Field>
                {w.personalPin.length === 4 && w.confirmPersonalPin.length === 4 && w.personalPin !== w.confirmPersonalPin && <p role="alert" className="text-sm text-red-600">{tr('De PIN-codes komen niet overeen.', 'PINs do not match.')}</p>}
              </div>
            )}
            {w.step === 3 && (
              <div className="space-y-4">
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
                    <div className="grid gap-2 sm:grid-cols-2">
                      {w.plans.filter((plan) => Number(plan.amount) > 0).map((plan) => (
                        <button key={plan.id} type="button" onClick={() => w.setPlan(plan.id)} data-testid={`register-plan-${plan.id}`} aria-pressed={w.plan === plan.id}
                          className={`rounded-xl border-2 p-4 text-left ${w.plan === plan.id ? 'border-[#FF5C00] bg-orange-50' : 'border-slate-200 bg-white hover:border-orange-300'}`}>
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
          <button type="button" onClick={w.next} disabled={!w.stepValid || w.loading} data-testid="register-next"
            className="mt-6 flex h-14 w-full items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-[#FF6A00] to-[#FF4E00] text-base font-black text-white shadow-[0_12px_24px_-10px_rgba(255,92,0,0.8)] disabled:cursor-not-allowed disabled:opacity-50">
            {w.loading ? <><Loader2 className="h-5 w-5 animate-spin" /> {tr('Account aanmaken...', 'Creating account...')}</> : <>{w.step < 3 ? tr('Volgende', 'Next') : tr('Account aanmaken & betalen', 'Create account & pay')} <ArrowRight className="h-5 w-5" /></>}
          </button>
        </section>
      </div>
    </RegistrationShell>
  );
}

export default function RegisterModal({ open, onClose, initialPlan }) {
  const [invoiceId, setInvoiceId] = useState(null);
  const { user } = useAuth();
  const company = user?.active_company || user?.company;
  const pendingInvoiceId = (user?._billing_status === 'pending_payment' || company?.billing_status === 'pending_payment')
    ? company?.pending_invoice_id : null;
  const activeInvoiceId = invoiceId || pendingInvoiceId;
  const scrollRef = useRef(null);
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [activeInvoiceId]);
  if (!open) return null;
  return (
    <div ref={scrollRef} className="fixed inset-0 z-[200] overflow-y-auto" data-testid="registration-flow">
      {activeInvoiceId
        ? <SaaSRegistrationPayment invoiceId={activeInvoiceId} onBack={onClose} />
        : <Registration onClose={onClose} initialPlan={initialPlan} onRegistered={setInvoiceId} scrollRef={scrollRef} />}
    </div>
  );
}
