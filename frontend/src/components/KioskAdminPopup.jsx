import { Suspense, useCallback, useEffect, useState } from 'react';
import { ArrowLeft, Loader2, Plus } from 'lucide-react';
import { KIOSK_ADMIN_PAGES } from './KioskAdminInvoices';
import { KioskFxCtx } from './KioskFx';
import { INSTELLINGEN_SECTIONS } from '../pages/vastgoed/admin/instellingenSections';

const NEW = {
  onderhoud: { label: 'Nieuw ticket', event: 'kiosk-maint-new' },
  borg: { label: 'Nieuwe borg', event: 'kiosk-dep-new' },
  contracten: { label: 'Nieuw contract', event: 'kiosk-contract-new' },
  regelingen: { label: 'Nieuwe regeling', event: 'kiosk-plan-new' },
  locaties: { label: 'Nieuwe locatie', event: 'kiosk-loc-new' },
  betalingen: { label: 'Nieuwe betaling', event: 'quick-pay-open' },
  appartementen: { label: 'Nieuw appartement', event: 'kiosk-apt-new' },
  huurders: { label: 'Nieuwe huurder', event: 'kiosk-tenant-new' },
  facturen: { label: 'Nieuwe factuur', event: 'kiosk-invoice-new' },
  werknemers: { label: 'Nieuw toevoegen', event: 'kiosk-emp-new' },
};

// Beheer-pagina's als popup met gedeelde kiosk-styling.
export function KioskAdminPopup({ id, Shell, onClose, focusEntity, onFocusEntityConsumed }) {
  const [detailBack, setDetailBack] = useState(null);
  const [editOnlyFocus] = useState(() => (
    (id === 'appartementen' && focusEntity?.type === 'apartment-edit')
      || (id === 'huurders' && focusEntity?.type === 'tenant-edit')
      ? focusEntity : null
  ));
  const onDetailNavigationChange = useCallback((back) => setDetailBack(() => back), []);
  const inst = id.startsWith('inst-') ? INSTELLINGEN_SECTIONS.find((x) => x.id === id.slice(5)) : null;
  const { Page, label, Icon } = inst
    ? { Page: KIOSK_ADMIN_PAGES.instellingen.Page, label: inst.label, Icon: inst.icon }
    : KIOSK_ADMIN_PAGES[id];
  const nw = NEW[id];
  const desktopTable = ['locaties', 'appartementen', 'huurders', 'contracten', 'regelingen'].includes(id);
  const managementPage = ['portfolio', 'locaties', 'appartementen', 'huurders', 'contracten', 'onderhoud', 'werknemers', 'notificaties', 'sms', 'stroom',
    'facturen', 'betalingen', 'bankreconciliatie', 'regelingen', 'borg'].includes(id);
  const bodyCls = inst ? 'kiosk-admin-active' : 'kiosk-popup-active';
  const closeEditOnly = () => {
    if (editOnlyFocus.type === 'tenant-edit') onFocusEntityConsumed?.();
    onClose();
  };
  useEffect(() => {
    document.body.classList.add(bodyCls);
    return () => document.body.classList.remove(bodyCls);
  }, [bodyCls]);
  if (editOnlyFocus) {
    return (
      <Suspense fallback={<div role="status" className="fixed inset-0 z-[120] flex items-center justify-center bg-slate-950/20 backdrop-blur-sm">
        <div className="flex items-center gap-2 rounded-2xl bg-white px-5 py-4 text-sm font-bold text-slate-700 shadow-xl">
          <Loader2 className="h-6 w-6 animate-spin text-[#FF5C00]" />
          {editOnlyFocus.type === 'tenant-edit' ? 'Huurder openen…' : 'Appartement openen…'}
        </div>
      </div>}>
        <Page embedded desktopPopup focusEntity={editOnlyFocus} editOnly
          onFocusEntityConsumed={onFocusEntityConsumed} onEditOnlyClose={closeEditOnly} />
      </Suspense>
    );
  }
  const footer = nw ? (
    <button type="button" onClick={() => window.dispatchEvent(new CustomEvent(nw.event))} data-testid={`kiosk-popup-${id}-new`}
      className="w-full h-12 rounded-xl bg-[#FF5C00] text-white font-black text-sm inline-flex items-center justify-center gap-2">
      <Plus className="w-4 h-4" /> {nw.label}
    </button>
  ) : null;
  const hasDetailNavigation = id === 'facturen' || id === 'betalingen' || id === 'onderhoud' || id === 'sms' || id === 'regelingen';
  const headerAction = hasDetailNavigation && detailBack ? (
    <button type="button" onClick={detailBack} data-testid={id === 'facturen' ? 'kiosk-inv-detail-back' : id === 'betalingen' ? 'kiosk-pay-detail-back' : id === 'onderhoud' ? 'kiosk-maint-detail-back' : id === 'regelingen' ? 'kiosk-plan-detail-back' : 'kiosk-sms-detail-back'}
      className="inline-flex h-14 shrink-0 items-center justify-center gap-2 rounded-2xl bg-slate-100 px-4 text-sm font-bold text-slate-700 hover:bg-slate-200">
      <ArrowLeft className="h-5 w-5" /> Terug
    </button>
  ) : null;
  return (
    <Shell title={label} subtitle={id === 'notificaties' ? '' : id === 'bankreconciliatie' ? 'MT940, OFX, CSV of PDF/afbeelding met OCR' : undefined}
      Icon={Icon} testId={`kiosk-popup-${id}`} onClose={onClose} footer={footer} headerAction={headerAction}
      footerClassName={desktopTable || id === 'borg' ? 'md:hidden' : ''}
      surfaceClassName={managementPage ? `kiosk-management-popup kiosk-workspace-compact${id === 'notificaties' ? ' kiosk-management-compact' : ''}` : ''}
      wide xwide tall fullscreenMobile>
      <Suspense fallback={<Loader2 className="w-7 h-7 text-[#FF5C00] animate-spin mx-auto my-16" />}>
        {inst ? <Page embedded section={inst.id} kioskContext /> : (
          <KioskFxCtx.Provider value>
            <div className="kiosk-fx space-y-4" data-testid={`kiosk-popup-${id}-content`}>
              <Page embedded
                {...(desktopTable || id === 'bankreconciliatie' ? { desktopPopup: true } : {})}
                {...(hasDetailNavigation ? { onDetailNavigationChange } : {})}
                {...(['huurders', 'appartementen'].includes(id) ? { focusEntity, onFocusEntityConsumed } : {})} />
            </div>
          </KioskFxCtx.Provider>
        )}
      </Suspense>
    </Shell>
  );
}
