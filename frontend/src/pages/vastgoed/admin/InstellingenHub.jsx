import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Check, CreditCard, Loader2, Save } from 'lucide-react';
import { formatError } from '../../../lib/api';
import { useLocation } from 'react-router-dom';
import { useBrandedNavigate } from '../../../lib/branded-nav';
import { useAuth } from '../../../lib/auth';
import BusinessInfo from './BusinessInfo';
import Branding from './Branding';
import BackupRestore from './BackupRestore';
import Notifications from './Notifications';
import SettingsPage from './Settings';
import StripeCompanySettings from './StripeCompanySettings';
import MopeCompanySettings from './MopeCompanySettings';
import Uni5PayCompanySettings from './Uni5PayCompanySettings';
import PosConnectorSettings from './PosConnectorSettings';
import PosLiveConnectorSettings from './PosLiveConnectorSettings';
import PowerSettings from './PowerSettings';
import KioskDevices from './KioskDevices';
import BonPrinter from './BonPrinter';
import TenantSiteEditor from './TenantSiteEditor';
import { availableInstellingenSections, activeInstellingenSection } from './instellingenSections';

function WebsiteSettings() {
  const [open, setOpen] = useState(false);
  return (
    <div className="bg-white border border-gray-200 rounded-2xl p-5 space-y-3" data-testid="website-settings">
      <p className="text-sm text-gray-600">
        Bewerk teksten en afbeeldingen van je publieke website, bekijk het resultaat op mobiel, tablet en desktop en publiceer wanneer je klaar bent.
      </p>
      <button type="button" onClick={() => setOpen(true)} data-testid="open-site-editor"
        className="h-11 px-5 rounded-xl bg-[#FF5C00] hover:bg-[#e65300] text-white font-bold">
        Open website-editor
      </button>
      {open && <TenantSiteEditor onClose={() => setOpen(false)} />}
    </div>
  );
}

export function PaymentMethodsSettings({ kiosk = false, showPosWhenUnavailable = kiosk }) {
  const { activeCompany, activeCompanyId, user } = useAuth();
  const limits = activeCompany?.limits || {};
  const uni5payRef = useRef(null);
  const stripeRef = useRef(null);
  const mopeRef = useRef(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState(null);
  const providers = [
    { name: 'Uni5Pay', enabled: limits.allow_uni5pay === true, ref: uni5payRef },
    { name: 'Stripe', enabled: limits.allow_stripe === true, ref: stripeRef },
    { name: 'Mopé', enabled: limits.allow_mope === true, ref: mopeRef },
  ];
  const save = async () => {
    const changed = providers.filter((provider) => provider.enabled && provider.ref.current?.hasChanges());
    if (!changed.length) {
      setMessage({ type: 'ok', text: 'Geen wijzigingen om op te slaan.' });
      return;
    }
    if (providers.some((provider) => provider.enabled && provider.ref.current?.isBusy())) {
      setMessage({ type: 'err', text: 'Wacht tot de verbindingstest klaar is voordat u opslaat.' });
      return;
    }
    setSaving(true); setMessage(null);
    const saved = [];
    const failed = [];
    for (const provider of changed) {
      try {
        await provider.ref.current.saveChanges();
        saved.push(provider.name);
      } catch (error) {
        failed.push(`${provider.name}: ${formatError(error)}`);
      }
    }
    setMessage(failed.length
      ? { type: 'err', text: `${saved.length ? `${saved.join(', ')} opgeslagen. ` : ''}${failed.join(' ')}` }
      : { type: 'ok', text: `${saved.join(', ')} opgeslagen.` });
    setSaving(false);
  };
  const content = (
    <>
      {limits.allow_uni5pay === true && (
        <section className="space-y-3">
          <h2 className={kiosk ? 'text-sm font-extrabold text-slate-900' : 'text-lg font-black text-slate-900'}>Uni5Pay+ (QR &amp; betaallink)</h2>
          <Uni5PayCompanySettings ref={uni5payRef} kiosk={kiosk} />
        </section>
      )}
      {limits.allow_stripe === true && (
        <section className="space-y-3">
          {kiosk && limits.allow_uni5pay === true && <div className="border-t border-slate-100 pb-3" />}
          <h2 className={kiosk ? 'text-sm font-extrabold text-slate-900' : 'text-lg font-black text-slate-900'}>Stripe betalingen</h2>
          <StripeCompanySettings ref={stripeRef} kiosk={kiosk} />
        </section>
      )}
      {limits.allow_mope === true && (
        <section className="space-y-3">
          {kiosk && (limits.allow_uni5pay === true || limits.allow_stripe === true) && <div className="border-t border-slate-100 pb-3" />}
          <h2 className={kiosk ? 'text-sm font-extrabold text-slate-900' : 'text-lg font-black text-slate-900'}>Mopé betalingen</h2>
          <MopeCompanySettings ref={mopeRef} kiosk={kiosk} />
        </section>
      )}
      {['admin', 'owner'].includes(user?.role) && !user?.staff && !user?.original_user_id && (
        <>
          <PosConnectorSettings key={`simulation-${user.id}-${activeCompanyId || ''}-${activeCompany?.id || ''}`} />
          <PosLiveConnectorSettings key={`live-${user.id}-${activeCompanyId || ''}-${activeCompany?.id || ''}`}
            showWhenUnavailable={showPosWhenUnavailable} kiosk={kiosk}
            companyId={activeCompanyId && activeCompanyId !== activeCompany?.id ? null : activeCompany?.id} />
        </>
      )}
    </>
  );
  if (kiosk) return (
    <div className="space-y-4" data-testid="payment-methods-settings">
      <div className="sticky top-0 z-10 bg-[#F4F5F7] py-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-2xl font-extrabold text-slate-900"><CreditCard className="h-6 w-6" /> Betaalmethoden</h2>
            <p className="mt-0.5 text-sm text-slate-500">Beheer uw online betaalmethoden voor de kiosk.</p>
          </div>
          <button type="button" onClick={save} disabled={saving} data-testid="payment-methods-save"
            className="flex h-11 items-center gap-2 rounded-xl bg-gradient-to-r from-[#FF8A3D] to-[#FF5C00] px-5 font-bold text-white shadow-md transition active:scale-95 disabled:opacity-50">
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Opslaan
          </button>
        </div>
        {message && <div role={message.type === 'err' ? 'alert' : 'status'}
          className={`mt-3 flex items-center gap-2 rounded-xl border px-3 py-2 text-sm font-bold ${message.type === 'err' ? 'border-red-200 bg-red-50 text-red-600' : 'border-emerald-200 bg-emerald-50 text-emerald-700'}`}>
          {message.type === 'err' ? <AlertCircle className="h-4 w-4 shrink-0" /> : <Check className="h-4 w-4 shrink-0" />}{message.text}
        </div>}
      </div>
      <fieldset disabled={saving} className="space-y-6 rounded-2xl border border-slate-200 bg-white p-4 md:p-6" data-testid="payment-methods-card">
        {content}
      </fieldset>
    </div>
  );
  return (
    <div className="space-y-8" data-testid="payment-methods-settings">{content}</div>
  );
}

// Navigatie tussen onderdelen gebeurt via de Instellingen-dropdown in het
// zijmenu (desktop) of de mobiele sheet; de sectie volgt de URL-hash.
export const RENDER = {
  bedrijf: (_visible, options) => <BusinessInfo kiosk={options?.kiosk} />,
  branding: (_visible, options) => <Branding kiosk={options?.kiosk} />,
  smtp: (_visible, options) => <SettingsPage initialSection="smtp" hideSubNav kiosk={options?.kiosk} />,
  messente: () => <SettingsPage initialSection="messente" hideSubNav />,
  invoicing: () => <SettingsPage initialSection="invoicing" hideSubNav />,
  deposit: () => <SettingsPage initialSection="deposit" hideSubNav />,
  betaalmethoden: (_visible, options) => <PaymentMethodsSettings kiosk={options?.kiosk} showPosWhenUnavailable={options?.kiosk || options?.embedded} />,
  stroom: (_visible, options) => <PowerSettings kiosk={options?.kiosk} />,
  bon: () => <SettingsPage initialSection="receipts" hideSubNav />,
  'bon-printer': () => <BonPrinter />,
  'kiosk-apparaten': () => <KioskDevices />,
  website: () => <WebsiteSettings />,
  notificaties: (visible, options) => <Notifications embedded active={visible} kiosk={options?.kiosk} />,
  backup: () => <BackupRestore />,
  domein: (_visible, options) => <SettingsPage initialSection="domain" hideSubNav kiosk={options?.kiosk} />,
};

export default function InstellingenHub({ embedded = false, section = null, visible = true }) {
  const location = useLocation();
  const navigate = useBrandedNavigate();
  const { activeCompany } = useAuth();
  const [sec, setSec] = useState(section || 'bedrijf');
  const sections = useMemo(
    () => availableInstellingenSections(activeCompany?.limits),
    [activeCompany?.limits],
  );
  const requestedSection = embedded ? (section || sec) : activeInstellingenSection(location.hash, activeCompany?.limits);
  const active = sections.some((s) => s.id === requestedSection) ? requestedSection : 'bedrijf';
  const current = sections.find((s) => s.id === active) || sections[0];
  const Icon = current.icon;

  // Deep-link vanuit andere pagina's:
  //   window.dispatchEvent(new CustomEvent('go-instellingen-section', { detail: { section } }))
  useEffect(() => {
    const onDeepLink = (ev) => {
      let s = ev?.detail?.section;
      const sub = ev?.detail?.integrationsSection;
      if (s === 'integraties') s = sub || 'smtp';
      if (s === 'stripe' || s === 'mope' || s === 'uni5pay') s = 'betaalmethoden';
      if (!sections.some((item) => item.id === s)) return;
      if (embedded) window.dispatchEvent(new CustomEvent('kiosk-nav', { detail: `admin:inst-${s}` }));
      else navigate(`/admin/instellingen#${s}`, { replace: true });
    };
    window.addEventListener('go-instellingen-section', onDeepLink);
    return () => window.removeEventListener('go-instellingen-section', onDeepLink);
  }, [navigate, embedded, sections]);

  return (
    <div data-testid="instellingen-hub" className="w-full max-w-none">
      {embedded && !section && (
        <div className="-mx-1 mb-4 flex gap-2 overflow-x-auto pb-1" data-testid="instellingen-tabs">
          {sections.map((s) => {
            const I = s.icon;
            return (
              <button key={s.id} type="button" onClick={() => setSec(s.id)} data-testid={`instellingen-tab-${s.id}`}
                className={`shrink-0 inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold transition-colors ${active === s.id ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-700 hover:bg-orange-50'}`}>
                <I className="w-4 h-4" /> {s.label}
              </button>
            );
          })}
        </div>
      )}
      <div className={`${section ? 'hidden' : embedded ? 'mb-4 flex' : 'mb-6 flex'} items-start gap-3`}>
        <div className="w-11 h-11 rounded-2xl bg-gradient-to-br from-[#FF8A3D] to-[#C74600] flex items-center justify-center shadow-[0_8px_18px_-6px_rgba(255,92,0,0.45)] shrink-0">
          <Icon className="w-5 h-5 text-white" strokeWidth={2.4} />
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-[10px] font-black uppercase tracking-[0.22em] text-slate-400">Instellingen</p>
          <h1 className="text-2xl md:text-3xl font-black text-slate-900 tracking-tight" data-testid="instellingen-title">{current.label}</h1>
          <p className="text-sm text-slate-500 mt-0.5 max-w-2xl">{current.desc}</p>
        </div>
      </div>
      <div className="min-w-0 w-full" data-testid={`instellingen-content-${current.id}`} key={current.id}>
        {RENDER[current.id](visible, { embedded })}
      </div>
    </div>
  );
}
