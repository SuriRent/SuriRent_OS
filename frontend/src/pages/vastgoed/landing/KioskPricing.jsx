// Beheerderskiosk en prijsvergelijker voor de landing.
import { useEffect, useMemo, useState } from 'react';
import { ArrowRight, Building2, ChevronLeft, ChevronRight, Minus, Pause, Play, Plus, Sparkles } from 'lucide-react';
import { EditableText, EditableImage, useEditable } from '../../../lib/landing-editable';
import { translateMarketingText } from '../../../lib/marketing-language';
import { NAVY } from './LandingTop';

export function KioskShowcase({ screens }) {
  const { language, editMode } = useEditable();
  const [main, ...details] = screens;
  const [first, setFirst] = useState(0);
  const [visible, setVisible] = useState(() => typeof window !== 'undefined' && window.innerWidth >= 1024 ? 3 : typeof window !== 'undefined' && window.innerWidth >= 768 ? 2 : 1);
  const [paused, setPaused] = useState(false);
  const [interacting, setInteracting] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const last = Math.max(0, details.length - visible);
  const stacked = editMode || visible === 1;

  useEffect(() => {
    const updateWidth = () => setVisible(window.innerWidth >= 1024 ? 3 : window.innerWidth >= 768 ? 2 : 1);
    const motion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const updateMotion = () => setReducedMotion(!!motion?.matches);
    updateWidth();
    updateMotion();
    window.addEventListener('resize', updateWidth);
    motion?.addEventListener?.('change', updateMotion);
    return () => {
      window.removeEventListener('resize', updateWidth);
      motion?.removeEventListener?.('change', updateMotion);
    };
  }, []);

  useEffect(() => { setFirst((current) => Math.min(current, last)); }, [last]);

  useEffect(() => {
    if (editMode || visible !== 3 || paused || interacting || reducedMotion || last === 0) return undefined;
    const timer = window.setInterval(() => {
      if (!document.hidden) setFirst((current) => current >= last ? 0 : current + 1);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [editMode, visible, paused, interacting, reducedMotion, last]);

  return (
    <section id="kiosk" className="relative bg-[#FBF8F5] py-16 lg:py-24 overflow-hidden" data-testid="kiosk-section">
      <div className="absolute -top-32 -right-32 w-[520px] h-[520px] rounded-full opacity-25 blur-3xl pointer-events-none" style={{ background: 'radial-gradient(circle, #FF8A3D, transparent 65%)' }} />
      <div className="relative max-w-[1440px] xl:max-w-[1340px] 2xl:max-w-[1480px] mx-auto px-5 lg:px-10 2xl:px-[70px]">
        <div className="grid lg:grid-cols-[minmax(0,1fr),minmax(0,1.05fr)] gap-10 items-center">
          <div>
            <EditableText path="marketing.admin_kiosk.eyebrow" fallback="Beheerderskiosk" as="p" label="Startpagina · Beheerderskiosk label"
              className="inline-block px-3.5 py-1.5 rounded-md bg-[#FCE9DC] text-[12px] font-black tracking-[0.14em] uppercase text-[#E65300]" />
            <h2 className="mt-5 text-4xl lg:text-[52px] font-black tracking-[-0.03em] leading-[1.05]" style={{ color: NAVY }}>
              <EditableText path="marketing.admin_kiosk.title" fallback="Uw vastgoed." as="span" label="Startpagina · Beheerderskiosk titel" />
              <span className="block text-[#FF5C00]"><EditableText path="marketing.admin_kiosk.title_highlight" fallback="Direct in beeld." as="span" label="Startpagina · Beheerderskiosk titel accent" /></span>
            </h2>
            <EditableText path="marketing.admin_kiosk.subtitle" multiline as="p"
              fallback="Bekijk woningen, huurders en betalingen in één overzicht. Met de beheerderskiosk heeft u belangrijke informatie direct bij de hand."
              label="Startpagina · Beheerderskiosk toelichting"
              className="mt-5 text-lg font-semibold text-slate-500 max-w-[520px] leading-snug" />
            <EditableText path="marketing.admin_kiosk.example_note" as="p"
              fallback="Schermafbeeldingen met fictieve voorbeeldgegevens."
              label="Startpagina · Beheerderskiosk voorbeeldgegevens"
              className="mt-5 text-sm font-semibold text-slate-400" />
          </div>
          <div className="rounded-2xl bg-[#0B1B3F] p-2 sm:p-3 shadow-[0_24px_50px_-25px_rgba(11,27,63,0.5)]">
            <EditableImage path="marketing.admin_kiosk.screens.0.img" fallback={main.src}
              alt={translateMarketingText(main.label, language)} label="Startpagina · Beheerderskiosk afbeelding 1"
              className="block w-full rounded-lg" />
          </div>
        </div>
        <div className="mt-10" onMouseEnter={() => setInteracting(true)} onMouseLeave={() => setInteracting(false)}
          onFocus={() => setInteracting(true)} onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setInteracting(false); }}>
          {!stacked && <div className="mb-4 flex items-center justify-end gap-2">
            <button type="button" onClick={() => setPaused((value) => !value)} disabled={reducedMotion}
              aria-label={translateMarketingText(paused ? 'Automatisch schuiven hervatten' : 'Automatisch schuiven pauzeren', language)}
              className="hidden lg:inline-flex h-10 w-10 items-center justify-center rounded-full bg-white text-[#0B1B3F] disabled:opacity-40">
              {paused ? <Play className="h-4 w-4" /> : <Pause className="h-4 w-4" />}
            </button>
            <span className="px-2 text-sm font-bold text-slate-500" data-testid="kiosk-carousel-position">{first + 1}–{Math.min(first + visible, details.length)} / {details.length}</span>
            <button type="button" onClick={() => setFirst((current) => current <= 0 ? last : current - 1)}
              aria-label={translateMarketingText('Vorig scherm', language)} className="h-10 w-10 rounded-full bg-white text-[#0B1B3F] inline-flex items-center justify-center">
              <ChevronLeft className="h-5 w-5" />
            </button>
            <button type="button" onClick={() => setFirst((current) => current >= last ? 0 : current + 1)}
              aria-label={translateMarketingText('Volgend scherm', language)} className="h-10 w-10 rounded-full bg-white text-[#0B1B3F] inline-flex items-center justify-center">
              <ChevronRight className="h-5 w-5" />
            </button>
          </div>}
          <div className={stacked ? '' : 'overflow-hidden'}>
            <div className={stacked ? 'grid md:grid-cols-3 gap-5' : 'flex motion-safe:transition-transform motion-safe:duration-500'}
              style={stacked ? undefined : { transform: `translateX(-${first * 100 / visible}%)` }}>
              {details.map((screen, i) => (
                <div key={screen.src} data-testid={`kiosk-screen-${i + 1}`} aria-hidden={!stacked && (i < first || i >= first + visible) ? 'true' : undefined}
                  className={stacked ? '' : 'w-full md:w-1/2 lg:w-1/3 shrink-0 px-2'}>
                  <div className="h-full bg-white rounded-xl p-4 shadow-[0_8px_24px_-14px_rgba(11,27,63,0.18)]">
                    <div className="aspect-[8/5] rounded-lg overflow-hidden bg-slate-100">
                      <EditableImage path={`marketing.admin_kiosk.screens.${i + 1}.img`} fallback={screen.src}
                        alt={translateMarketingText(screen.label, language)} label={`Startpagina · Beheerderskiosk afbeelding ${i + 2}`}
                        className="block w-full h-full object-contain" wrapperClassName="block w-full h-full" />
                    </div>
                    <div className="mt-4">
                      <EditableText path={`marketing.admin_kiosk.screens.${i + 1}.label`} fallback={screen.label} as="p" label={`Startpagina · Beheerderskiosk scherm ${i + 2}`} className="text-[17px] font-black" style={{ color: NAVY }} />
                      <EditableText path={`marketing.admin_kiosk.screens.${i + 1}.desc`} fallback={screen.desc} as="p" label={`Startpagina · Beheerderskiosk scherm ${i + 2} toelichting`} className="text-[13px] text-slate-500 mt-0.5" />
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

// Kiest het goedkoopste betaalde pakket met genoeg appartementen; anders Enterprise.
export function pickPlan(plans, n) {
  const paid = plans.filter((p) => p.id && p.id !== 'lifetime' && p.id !== 'enterprise' && Number(p.amount) > 0)
    .sort((a, b) => Number(a.amount) - Number(b.amount));
  return paid.find((p) => { const m = p.limits?.max_apartments; return m === -1 || m == null || m >= n; }) || null;
}

export function PriceAdvisor({ plans, onChoose, onEnterprise }) {
  const { language } = useEditable();
  const [raw, setRaw] = useState('25');
  const n = Math.max(1, Math.min(100000, parseInt(raw, 10) || 1));
  const plan = useMemo(() => pickPlan(plans, n), [plans, n]);
  const set = (v) => setRaw(String(Math.max(1, Math.round(v) || 1)));
  const max = plan?.limits?.max_apartments;
  return (
    <div className="max-w-4xl mx-auto mb-12 lg:mb-7 rounded-2xl bg-white p-5 sm:p-7 lg:p-5 shadow-[0_18px_40px_-20px_rgba(11,27,63,0.25)] grid md:grid-cols-[1.1fr,1fr] gap-6 items-center" data-testid="price-advisor">
      <div>
        <p className="text-[12px] font-black tracking-[0.08em] uppercase text-[#FF5C00] flex items-center gap-1.5"><Sparkles className="w-4 h-4" /> <EditableText path="marketing.pricing.advisor.eyebrow" fallback="Prijsvergelijker" as="span" label="Prijzen · Vergelijkerlabel" /></p>
        <EditableText path="marketing.pricing.advisor.question" fallback="Hoeveel appartementen beheert u?" as="p" label="Prijzen · Vergelijkervraag" className="mt-1.5 text-xl font-black" style={{ color: NAVY }} />
        <div className="mt-4 flex items-center gap-2">
          <button type="button" onClick={() => set(n - 1)} data-testid="price-advisor-minus" aria-label={translateMarketingText('Minder', language)}
            className="w-12 h-12 rounded-xl bg-slate-100 hover:bg-orange-50 flex items-center justify-center" style={{ color: NAVY }}><Minus className="w-5 h-5" /></button>
          <label className="flex-1 h-12 rounded-xl border border-slate-200 focus-within:border-[#FF5C00] flex items-center gap-2 px-3">
            <Building2 className="w-5 h-5 text-slate-400" />
            <input type="number" name="apartments" id="price-advisor-apartments" inputMode="numeric" min={1} value={raw} onChange={(e) => setRaw(e.target.value.replace(/[^0-9]/g, ''))} onBlur={() => setRaw(String(n))} data-testid="price-advisor-input"
              className="w-full bg-transparent outline-none text-lg font-black tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none" style={{ color: NAVY }} />
            <EditableText path="marketing.pricing.advisor.unit" fallback="appt." as="span" label="Prijzen · Eenheid appartementen" className="text-sm font-semibold text-slate-400" />
          </label>
          <button type="button" onClick={() => set(n + 1)} data-testid="price-advisor-plus" aria-label={translateMarketingText('Meer', language)}
            className="w-12 h-12 rounded-xl bg-slate-100 hover:bg-orange-50 flex items-center justify-center" style={{ color: NAVY }}><Plus className="w-5 h-5" /></button>
        </div>
        <input type="range" name="apartments_range" id="price-advisor-range" aria-label="Aantal appartementen" min={1} max={750} value={Math.min(n, 750)} onChange={(e) => set(parseInt(e.target.value, 10))} data-testid="price-advisor-range"
          className="mt-4 w-full accent-[#FF5C00]" />
        <div className="flex justify-between text-[11px] font-semibold text-slate-400"><span>1</span><span>250</span><span>500</span><span>750+</span></div>
      </div>
      <div className="rounded-xl bg-[#FBF8F5] p-5 lg:p-4" data-testid="price-advisor-result">
        <EditableText path="marketing.pricing.advisor.result_label" fallback="Ons advies" as="p" label="Prijzen · Advieslabel" className="text-[11px] font-bold uppercase tracking-wide text-slate-400" />
        {plan ? (
          <>
            <p className="mt-1 text-2xl font-black" style={{ color: NAVY }} data-testid="price-advisor-plan">{translateMarketingText(plan.name, language)}</p>
            <p className="mt-1 flex items-baseline gap-1.5">
              <span className="text-4xl font-black tracking-tight text-[#FF5C00]" data-testid="price-advisor-price">{plan.price}</span>
              <span className="text-sm font-bold text-slate-500">{translateMarketingText(plan.sub, language)}</span>
            </p>
            <EditableText path="marketing.pricing.advisor.limit_description" fallback={max === -1 || max == null ? 'Onbeperkt appartementen' : `Tot ${new Intl.NumberFormat(language === 'en' ? 'en-US' : 'nl-NL').format(max)} appartementen`}
              as="p" label="Prijzen · Limiettoelichting" className="mt-1 text-xs text-slate-500" />
            <button type="button" onClick={() => onChoose(plan.id)} data-testid="price-advisor-cta"
              className="mt-4 lg:mt-2 w-full h-12 lg:h-10 rounded-xl bg-[#FF5C00] hover:bg-[#E65300] text-white text-sm font-black inline-flex items-center justify-center gap-2">
              <EditableText path="marketing.pricing.advisor.choose_button" fallback={`Kies ${plan.name}`} as="span" label="Prijzen · Adviesknop" /> <ArrowRight className="w-4 h-4" /></button>
          </>
        ) : (
          <>
            <EditableText path="marketing.pricing.advisor.enterprise_name" fallback="Enterprise" as="p" label="Prijzen · Maatwerkpakket" className="mt-1 text-2xl font-black" style={{ color: NAVY }} data-testid="price-advisor-plan" />
            <EditableText path="marketing.pricing.advisor.custom_price" fallback="Op maat" as="p" label="Prijzen · Maatwerkprijs" className="mt-1 text-4xl font-black tracking-tight text-[#FF5C00]" data-testid="price-advisor-price" />
            <EditableText path="marketing.pricing.advisor.enterprise_description" fallback={`Voor ${new Intl.NumberFormat(language === 'en' ? 'en-US' : 'nl-NL').format(n)} appartementen maken wij een offerte op maat.`}
              as="p" multiline label="Prijzen · Maatwerkomschrijving" className="mt-1 text-xs text-slate-500" />
            <button type="button" onClick={onEnterprise} data-testid="price-advisor-cta"
              className="mt-4 lg:mt-2 w-full h-12 lg:h-10 rounded-xl bg-[#0B1B3F] hover:bg-[#FF5C00] text-white text-sm font-black inline-flex items-center justify-center gap-2">
              <EditableText path="marketing.pricing.advisor.enterprise_button" fallback="Vraag offerte aan" as="span" label="Prijzen · Offerteknop" /> <ArrowRight className="w-4 h-4" /></button>
          </>
        )}
      </div>
    </div>
  );
}
