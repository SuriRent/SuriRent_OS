// Landing (v3) — header, hero met laptop/telefoon-mockups en functiekaarten.
import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  ArrowRight, ChevronRight, Download, Lock, Menu, User, X, ShieldCheck, Cloud, Headphones,
  Users, CreditCard, BarChart3, Receipt, UserCheck, Tablet, Smartphone, ClipboardList,
} from 'lucide-react';
import { EditableText, EditableImage, EditableLink, getPath, useEditable } from '../../../lib/landing-editable';
import { MARKETING_HERO_BACKGROUND } from '../../../lib/marketing-assets';
import { translateMarketingText } from '../../../lib/marketing-language';
import { MarketingTrialRequest } from '../../../components/MarketingWhatsAppButton';

export const NAVY = '#0B1B3F';
const APK_URL = `${process.env.REACT_APP_BACKEND_URL || ''}/api/public/apk/download`;

export const goToSection = (id) => {
  if (id === 'home') { window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
  if (id.startsWith('feature-')) {
    const params = new URLSearchParams(window.location.search);
    const editing = params.get('edit') === '1';
    window.location.assign(`/functies${editing ? '?edit=1&landing=1' : ''}#${id}`);
    return;
  }
  const el = document.getElementById(id);
  if (el) window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - 84, behavior: 'smooth' });
};
const SPY = ['home', 'features', 'kiosk', 'pricing', 'faq'];

const NAV = [
  { id: 'home', label: 'Home', href: '/', fieldIndex: 0 },
  { id: 'features', label: 'Functies', href: '/functies', fieldIndex: 1 },
  { id: 'kiosk', label: 'Kiosk', href: '/#kiosk', fieldIndex: 2 },
  { id: 'pricing', label: 'Prijzen', href: '/#pricing', fieldIndex: 3 },
  { id: 'over-ons', label: 'Over ons', href: '/over-ons', fieldIndex: 7 },
  { id: 'handleiding', label: 'Handleiding', href: '/handleiding', fieldIndex: 5 },
  { id: 'faq', label: 'FAQ', href: '/#faq', fieldIndex: 4 },
  { id: 'contact', label: 'Contact', href: '/contact', fieldIndex: 6 },
  { id: 'download', label: 'Download', href: '/app/download', fieldIndex: 8 },
];

export const FEATURES = [
  { Icon: Users, title: 'Huurdersbeheer', desc: 'Beheer huurders, contracten en gegevens.', target: 'feature-2' },
  { Icon: CreditCard, title: 'Betalingen', desc: 'Automatiseer huurbetalingen en volg achterstanden.', target: 'feature-3' },
  { Icon: BarChart3, title: 'Boekhouding', desc: 'Inkomsten, uitgaven en belastingoverzicht.', target: 'feature-0' },
  { Icon: Receipt, title: 'Kwitanties', desc: 'Digitale betalingsbewijzen met QR en handtekening.', target: 'feature-4' },
  { Icon: UserCheck, title: 'Loonstroken', desc: 'Verwerk en verstuur loonstroken eenvoudig.', target: 'feature-0' },
  { Icon: Tablet, title: 'Kiosk PWA', desc: 'Selfservice huurbetalingen via kiosk of app.', target: 'kiosk' },
  { Icon: Smartphone, title: 'PWA app', desc: 'Beheer je vastgoed op elk moment, overal.', target: 'download' },
  { Icon: ClipboardList, title: 'Rapportage', desc: 'Inzicht in prestaties en financiële overzichten.', target: 'feature-1' },
];

function Logo() {
  const navigate = useNavigate();
  const location = useLocation();
  const { editMode } = useEditable();
  return (
    <button onClick={() => (location.pathname === '/' ? goToSection('home') : navigate(editMode ? '/?edit=1&landing=1' : '/'))} className="flex items-center gap-2.5 shrink-0" data-testid="topheader-logo">
      <span className="w-12 h-12 xl:w-[47px] xl:h-[47px] 2xl:w-[50px] 2xl:h-[50px] rounded-xl shrink-0 shadow-[0_6px_14px_-6px_rgba(255,92,0,0.7)]">
        <EditableImage path="v2.brand.logo_url" fallback="/kiosk-icons/kioskapp-512.png" alt="" className="w-full h-full object-contain rounded-xl" />
      </span>
      <span className="text-[26px] lg:text-[28px] xl:text-[28px] 2xl:text-[30px] font-extrabold tracking-[-0.035em] leading-none" style={{ color: NAVY }}>
        <EditableText path="v2.brand.name_prefix" fallback="Suri" as="span" />
        <EditableText path="v2.brand.name_suffix" fallback="Rent" as="span" className="text-[#E65300]" />
      </span>
    </button>
  );
}

export function LandingHeader({ onLogin, onRegister }) {
  const navigate = useNavigate();
  const location = useLocation();
  const { editMode, language } = useEditable();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState('home');
  const pick = (event) => {
    event.preventDefault();
    setOpen(false);
    const target = new URL(event.currentTarget.href, window.location.origin);
    if (editMode) {
      target.searchParams.set('edit', '1');
      target.searchParams.set('landing', '1');
    }
    navigate(`${target.pathname}${target.search}${target.hash}`);
  };
  useEffect(() => {
    const pageNavigation = {
      '/functies': 'features',
      '/handleiding': 'handleiding',
      '/contact': 'contact',
      '/over-ons': 'over-ons',
      '/app/download': 'download',
    };
    if (pageNavigation[location.pathname]) {
      setActive(pageNavigation[location.pathname]);
      return undefined;
    }
    const onScroll = () => {
      let cur = 'home';
      SPY.forEach((id) => { const el = document.getElementById(id); if (el && el.getBoundingClientRect().top <= 84) cur = id; });
      setActive(cur);
    };
    const timer = location.hash ? setTimeout(() => {
      const target = document.getElementById(decodeURIComponent(location.hash.slice(1)));
      if (target) window.scrollTo({ top: target.getBoundingClientRect().top + window.scrollY - 84, behavior: 'smooth' });
      onScroll();
    }, 100) : null;
    if (!location.hash) onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener('scroll', onScroll);
    };
  }, [location.pathname, location.hash]);
  return (
    <header className="sticky top-0 z-40 border-b border-[#F2EBE5] bg-white/95 shadow-[0_8px_24px_-22px_rgba(11,27,63,0.3)] backdrop-blur-md" data-testid="landing-header">
      <div className="max-w-[1440px] xl:max-w-[1340px] 2xl:max-w-[1480px] mx-auto px-5 lg:px-10 2xl:px-[70px] h-[76px] xl:h-[74px] 2xl:h-[78px] flex items-center justify-between xl:justify-start gap-4">
        <Logo />
        <nav className="hidden xl:flex items-center gap-2.5 xl:ml-2" aria-label="Hoofdnavigatie">
          {NAV.map((n) => (
            <EditableLink key={n.id} path={`v3.nav.items.${n.fieldIndex}.href`} href={n.href} label={`Navigatie · ${n.label}`}
              onClick={pick} data-testid={`secnav-${n.id}`}
              aria-current={active === n.id ? 'location' : undefined}
              className={`flex items-center rounded-lg px-2 xl:px-2.5 2xl:px-3 py-2.5 xl:py-2 2xl:py-2.5 text-[14px] xl:text-[14px] 2xl:text-[15px] font-bold whitespace-nowrap transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#FF5C00] ${active === n.id ? 'bg-[#FFF2E9] text-[#E65300]' : 'text-[#0B1B3F]/75 hover:bg-[#FBF8F5] hover:text-[#E65300]'}`}>
              <EditableText path={`v3.nav.items.${n.fieldIndex}.label`} fallback={n.label} as="span" label={`Navigatie · ${n.label}`} />
            </EditableLink>
          ))}
        </nav>
        <div className="flex items-center gap-2 sm:gap-3 shrink-0 xl:ml-auto">
          <button onClick={onLogin} data-testid="topheader-login"
            className="hidden sm:inline-flex h-[44px] xl:h-[44px] 2xl:h-12 px-4 xl:px-3 2xl:px-4 rounded-xl border border-[#E8E2DC] bg-white hover:border-[#FF5C00] hover:text-[#E65300] text-[15px] xl:text-[15px] 2xl:text-[16px] text-[#0B1B3F] font-bold items-center gap-2 transition-colors">
            <Lock className="w-4 h-4" /><EditableText path="v2.brand.cta_login" fallback="Inloggen" as="span" />
          </button>
          <button onClick={() => onRegister()} data-testid="topheader-register"
            className="hidden sm:inline-flex h-[44px] xl:h-[44px] 2xl:h-12 px-4 xl:px-3 2xl:px-4 rounded-xl bg-[#FF5C00] hover:bg-[#E65300] text-white text-[15px] xl:text-[15px] 2xl:text-[16px] font-bold items-center gap-2 shadow-[0_8px_18px_-8px_rgba(255,92,0,0.8)] transition-colors">
            <User className="w-5 h-5" /><EditableText path="v2.brand.cta_register" fallback="Registreren" as="span" />
          </button>
          <button onClick={() => setOpen(!open)} data-testid="topheader-mobile-menu" aria-label={translateMarketingText(open ? 'Sluit menu' : 'Open menu', language)}
            aria-expanded={open} aria-controls="landing-mobile-menu"
            className="xl:hidden w-11 h-11 rounded-xl border border-slate-200 bg-white flex items-center justify-center">
            {open ? <X className="w-5 h-5" style={{ color: NAVY }} /> : <Menu className="w-5 h-5" style={{ color: NAVY }} />}
          </button>
        </div>
      </div>
      {open && (
        <div id="landing-mobile-menu" className="xl:hidden max-h-[calc(100dvh-76px)] overflow-y-auto overscroll-contain border-t border-[#F2EBE5] bg-white px-5 py-4 space-y-1" data-testid="topheader-mobile-drawer">
          {NAV.map((n) => (
            <EditableLink key={n.id} path={`v3.nav.items.${n.fieldIndex}.href`} href={n.href} label={`Navigatie · ${n.label}`}
              onClick={pick} data-testid={`mobile-nav-${n.id}`}
              aria-current={active === n.id ? 'location' : undefined}
              className={`flex w-full text-left px-4 py-3 text-base font-bold rounded-xl transition-colors ${active === n.id ? 'bg-orange-50 text-[#E65300]' : 'text-[#0B1B3F] hover:bg-[#FBF8F5]'}`}>
              <EditableText path={`v3.nav.items.${n.fieldIndex}.label`} fallback={n.label} as="span" label={`Navigatie · ${n.label}`} />
            </EditableLink>
          ))}
          <div className="grid grid-cols-2 gap-2 pt-3">
            <button onClick={onLogin} data-testid="mobile-login" className="h-11 rounded-xl border border-slate-300 font-bold inline-flex items-center justify-center gap-2" style={{ color: NAVY }}><Lock className="w-4 h-4" /><EditableText path="v2.brand.cta_login" fallback="Inloggen" as="span" /></button>
            <button onClick={() => { setOpen(false); onRegister(); }} data-testid="mobile-register" className="h-11 rounded-xl bg-[#FF5C00] text-white font-bold inline-flex items-center justify-center gap-2"><User className="w-4 h-4" /><EditableText path="v2.brand.cta_register" fallback="Registreren" as="span" /></button>
          </div>
        </div>
      )}
    </header>
  );
}

function LaptopMockup() {
  return (
    <div className="w-[600px]" data-testid="hero-laptop">
      <div className="rounded-t-[22px] bg-gradient-to-b from-[#272B31] to-[#090B0E] px-[11px] pt-[11px] pb-[16px] shadow-[0_40px_80px_-30px_rgba(11,27,63,0.55)]">
        <div className="relative aspect-video overflow-hidden rounded-[8px] bg-white">
          <EditableImage path="v3.hero.devices.laptop_screen" fallback="/marketing/device-laptop-screen.png"
            alt="SuriRent dashboard op een laptopscherm" label="Startpagina · Laptopscherm"
            wrapperClassName="block h-full w-full" className="block h-full w-full object-cover"
            data-testid="hero-laptop-screen" />
          <span aria-hidden className="pointer-events-none absolute left-1/2 top-[3px] h-1 w-1 -translate-x-1/2 rounded-full bg-[#08090B]/70" />
        </div>
      </div>
      <div className="relative mx-[-36px] h-[30px] rounded-b-[18px] border-t border-[#F8FAFC] bg-gradient-to-b from-[#E5E7EB] via-[#C4C8CE] to-[#858A92] shadow-[0_22px_30px_-20px_rgba(11,27,63,0.55)]">
        <div aria-hidden className="absolute left-[22%] right-[22%] top-[4px] h-[8px] rounded-sm opacity-40"
          style={{ backgroundImage: 'repeating-linear-gradient(90deg, #30343a 0 3px, transparent 3px 7px), repeating-linear-gradient(0deg, #30343a 0 2px, transparent 2px 6px)' }} />
        <span aria-hidden className="absolute left-1/2 top-0 h-[3px] w-[104px] -translate-x-1/2 rounded-b-md bg-[#777D85]/80" />
        <span aria-hidden className="absolute bottom-[3px] left-1/2 h-[8px] w-[104px] -translate-x-1/2 rounded-md border border-white/40 bg-white/20" />
      </div>
    </div>
  );
}

function PhoneMockup() {
  return (
    <div className="h-[340px] w-[164px] rotate-[3deg] rounded-[31px] border border-[#54575D] bg-gradient-to-br from-[#4B4D52] via-[#08090C] to-[#31343A] p-[5px] shadow-[0_30px_60px_-20px_rgba(11,27,63,0.65)]" data-testid="hero-phone">
      <div className="relative h-full w-full overflow-hidden rounded-[25px] bg-white">
        <EditableImage path="v3.hero.devices.phone_screen" fallback="/marketing/device-phone-screen.jpg"
          alt="SuriRent-app op een telefoonscherm" label="Startpagina · Telefoonscherm"
          wrapperClassName="block h-full w-full" className="block h-full w-full object-cover"
          data-testid="hero-phone-screen" />
        <span aria-hidden className="pointer-events-none absolute left-1/2 top-[6px] z-10 h-[10px] w-[52px] -translate-x-1/2 rounded-full bg-[#08090C]" />
      </div>
    </div>
  );
}

// Schaalt de vaste mockup-compositie mee met de beschikbare breedte.
function DeviceStage() {
  const ref = useRef(null);
  const [scale, setScale] = useState(1);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const ro = new ResizeObserver(([e]) => setScale(Math.min(1.25, e.contentRect.width / 700)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <div ref={ref} className="w-full relative" style={{ height: 440 * scale }} data-testid="hero-devices">
      <div className="absolute left-0 top-0 origin-top-left" style={{ width: 700, height: 440, transform: `scale(${scale})` }}>
        <div className="absolute left-[30px] top-[20px]">
          <LaptopMockup />
        </div>
        <div className="absolute right-0 top-[100px] z-[15]">
          <PhoneMockup />
        </div>
      </div>
    </div>
  );
}

function HeroVisual() {
  return <div className="relative w-full"><DeviceStage /></div>;
}

function ApkCard({ rel }) {
  const v = rel ? `v${rel.version}` : 'Gratis';
  const mb = rel ? `${(rel.size / 1024 / 1024).toFixed(0)} MB` : 'App';
  const link = rel ? { href: APK_URL, download: true } : { href: '#download', onClick: (e) => { e.preventDefault(); goToSection('download'); } };
  return (
    <EditableLink path="marketing.download.hero.href" href={link.href} download={link.download} onClick={link.onClick}
      label="Startpagina · Androiddownloadlink" data-testid="hero-apk-download"
      className="inline-flex items-center h-[56px] xl:h-[54px] 2xl:h-[58px] sm:whitespace-nowrap rounded-xl bg-white border border-slate-200 hover:border-[#FF5C00] shadow-[0_6px_16px_-10px_rgba(11,27,63,0.3)] transition-colors">
      <span className="flex-1 flex items-center gap-2.5 px-4 sm:px-5 xl:px-5 2xl:px-5 text-[14px] sm:text-[15px] xl:text-[15px] 2xl:text-[16px] font-bold" style={{ color: NAVY }}>
        <svg viewBox="0 0 24 24" className="w-5 h-5" fill={NAVY} aria-hidden="true"><path d="M17.6 9.48l1.84-3.18a.38.38 0 10-.66-.38l-1.86 3.22a11.4 11.4 0 00-9.84 0L5.22 5.92a.38.38 0 10-.66.38L6.4 9.48A10.8 10.8 0 001 18h22a10.8 10.8 0 00-5.4-8.52zM7 15.25a1.25 1.25 0 110-2.5 1.25 1.25 0 010 2.5zm10 0a1.25 1.25 0 110-2.5 1.25 1.25 0 010 2.5z" /></svg>
        <EditableText path="marketing.download.hero.label" fallback="Download de Android-app" as="span" label="Startpagina · Androiddownload knop" /> <Download className="w-4 h-4" />
      </span>
      <span className="h-8 w-px bg-slate-200" />
      <span className="px-4 leading-tight">
        <span className="block text-[12px] font-bold" style={{ color: NAVY }}>{v}</span>
        {mb && <span className="block text-[11px] text-slate-400">{mb}</span>}
      </span>
    </EditableLink>
  );
}

const TRUST = [[ShieldCheck, 'Veilig & betrouwbaar', 'Jouw gegevens zijn goed beschermd'], [Cloud, 'Altijd en overal', 'Toegang via web en mobiel'], [Headphones, 'Nederlandse support', 'Wij staan voor je klaar']];

export function LandingHero({ onDemo, apk }) {
  return (
    <section id="home" className="relative overflow-hidden bg-[#FBF8F5]" data-testid="hero-canvas">
      <EditableImage path="v3.hero.background" fallback={MARKETING_HERO_BACKGROUND} alt=""
        label="Startpagina · Achtergrondafbeelding"
        className="absolute inset-y-0 right-0 h-full w-full lg:w-[72%] object-cover object-right opacity-40 lg:opacity-100" />
      <div className="absolute inset-0 bg-gradient-to-r from-[#FBF8F5] via-[#FBF8F5]/90 lg:via-[#FBF8F5]/60 to-transparent" />
      <div className="relative max-w-[1440px] xl:max-w-[1340px] 2xl:max-w-[1480px] mx-auto px-5 lg:px-10 2xl:px-[70px] pt-10 lg:pt-12 xl:pt-11 2xl:pt-12 pb-12 lg:pb-14 xl:pb-[50px] 2xl:pb-14 grid grid-cols-[minmax(0,1fr)] lg:grid-cols-[minmax(0,640px),minmax(0,1fr)] xl:grid-cols-[minmax(0,55%),minmax(0,1fr)] gap-8 xl:gap-10 2xl:gap-12 items-center">
        <div>
          <EditableText path="v3.hero.eyebrow" fallback="Vastgoed Suite · Suriname 2026" as="p"
            className="inline-block px-3.5 py-1.5 rounded-md bg-[#FCE9DC] text-[12px] font-black tracking-[0.14em] uppercase text-[#E65300]" />
          <h1 className="mt-5 font-black tracking-[-0.035em] leading-[1.02] text-[clamp(2.5rem,4.6vw,4.1rem)] xl:text-[clamp(2.5rem,4.8vw,4.3rem)] 2xl:text-[clamp(2.5rem,4.9vw,4.4rem)]" style={{ color: NAVY }} data-testid="hero-title">
            <EditableText path="v3.hero.title_line1" fallback="Beheer al uw" as="span" />
            <br /><EditableText path="v3.hero.title_highlight" fallback="appartementen." as="span" className="text-[#FF5C00]" />
            <br /><EditableText path="v3.hero.title_line3" fallback="Snel, overzichtelijk." as="span" />
          </h1>
          <EditableText path="v3.hero.subtitle" multiline as="p"
            fallback="Huuradministratie, betalingen, contracten, herinneringen en rapportage – allemaal in één systeem."
            className="mt-6 xl:mt-5 2xl:mt-6 text-lg lg:text-[19px] xl:text-[19px] 2xl:text-[20px] font-semibold text-slate-500 max-w-[480px] xl:max-w-[540px] leading-snug" />
          <div className="mt-7 xl:mt-6 2xl:mt-7 flex flex-col sm:flex-row sm:flex-wrap gap-4">
            <button onClick={onDemo} data-testid="hero-cta-action"
              className="inline-flex items-center justify-center gap-3 h-[56px] xl:h-[54px] 2xl:h-[58px] px-10 xl:px-10 2xl:px-12 whitespace-nowrap rounded-xl bg-[#FF5C00] hover:bg-[#E65300] text-white text-[17px] xl:text-[16px] 2xl:text-[18px] font-black shadow-[0_12px_24px_-10px_rgba(255,92,0,0.8)] transition-colors">
              <EditableText path="v3.hero.cta_primary" fallback="Bekijk de demo" as="span" /><ArrowRight className="w-5 h-5" />
            </button>
            <MarketingTrialRequest />
            <ApkCard rel={apk} />
          </div>
          <EditableText path="marketing.trial_request.description" fallback="Vraag uw proefaccount aan via WhatsApp. Wij maken het account voor u aan." as="p"
            className="mt-3 text-sm text-slate-600" label="Startpagina · Proefaccount toelichting" />
          <div className="mt-9 xl:mt-8 2xl:mt-9 grid sm:grid-cols-3 gap-y-4">
            {TRUST.map(([I, t, s], i) => (
              <div key={t} className={`flex items-center gap-3 pr-3 ${i ? 'sm:pl-4 sm:border-l border-slate-200' : ''}`} data-testid={`hero-trust-${i}`}>
                <I className="w-9 h-9 xl:w-9 xl:h-9 2xl:w-10 2xl:h-10 shrink-0 text-[#FF5C00]" strokeWidth={1.8} />
                <div className="min-w-0">
                  <EditableText path={`v3.hero.trust.${i}.title`} fallback={t} as="div" label={`Startpagina · Vertrouwen ${i + 1}`} className="text-[13px] xl:text-[14px] font-bold" style={{ color: NAVY }} />
                  <EditableText path={`v3.hero.trust.${i}.desc`} fallback={s} as="div" label={`Startpagina · Vertrouwen ${i + 1} toelichting`} className="text-[11px] xl:text-[13px] text-slate-500" />
                </div>
              </div>
            ))}
          </div>
        </div>
        <HeroVisual />
      </div>
    </section>
  );
}

export function LandingFeatures() {
  const { editMode } = useEditable();
  return (
    <section id="features" className="bg-[#F8FAFC] py-8 lg:py-10" data-testid="landing-features">
      <div className="max-w-[1440px] xl:max-w-[1340px] 2xl:max-w-[1480px] mx-auto px-5 lg:px-10 2xl:px-[70px]">
        <div className={`text-center max-w-3xl mx-auto ${editMode ? '' : 'xl:sr-only'}`}>
          <EditableText path="v3.features.eyebrow" fallback="Onze functies" as="p" className="text-[12px] font-black tracking-[0.08em] uppercase text-[#FF5C00]" />
          <EditableText path="v3.features.title" fallback="Alles wat je nodig hebt voor slim huurbeheer" as="h2"
            className="mt-2 text-3xl lg:text-[34px] font-black tracking-[-0.02em]" style={{ color: NAVY }} />
          <EditableText path="v3.features.subtitle" multiline as="p"
            fallback="SuriRent is de complete oplossing voor verhuurders in Suriname. Of je nu 5 of 50+ appartementen beheert, wij maken het eenvoudig, efficiënt en overzichtelijk."
            className="mt-3 text-[15px] text-slate-500 leading-relaxed" />
        </div>
        <div className={`mt-8 grid sm:grid-cols-2 xl:grid-cols-4 gap-5 ${editMode ? '' : 'xl:mt-0'}`}>
          {FEATURES.map((f) => (
            <button key={f.title} onClick={() => goToSection(f.target)} data-testid={`product-card-${f.title.toLowerCase().replace(/\s+/g, '-')}`}
              className="group bg-white rounded-xl px-5 py-6 xl:px-[18px] xl:py-[22px] 2xl:px-5 2xl:py-6 flex items-start gap-4 xl:gap-3 2xl:gap-4 text-left shadow-[0_8px_24px_-14px_rgba(11,27,63,0.18)] hover:-translate-y-0.5 hover:shadow-[0_18px_36px_-16px_rgba(11,27,63,0.28)] transition-[transform,box-shadow]">
              <span className="w-12 h-12 xl:w-11 xl:h-11 2xl:w-12 2xl:h-12 rounded-xl bg-orange-50 flex items-center justify-center shrink-0"><f.Icon className="w-6 h-6 text-[#FF5C00]" strokeWidth={1.9} /></span>
              <span className="flex-1 min-w-0">
                <EditableText path={`v3.features.items.${f.target}.title`} fallback={f.title} as="span" label={`Functiekaart · ${f.title}`} className="block text-[17px] xl:text-[17.5px] font-black" style={{ color: NAVY }} />
                <EditableText path={`v3.features.items.${f.target}.desc`} fallback={f.desc} as="span" label={`Functiekaart · ${f.title} toelichting`} className="block mt-2 text-[13px] xl:text-[14px] text-slate-600 leading-relaxed" />
              </span>
              <ChevronRight className="w-5 h-5 mt-3 shrink-0 group-hover:text-[#FF5C00] group-hover:translate-x-0.5 transition-transform" style={{ color: NAVY }} />
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}
