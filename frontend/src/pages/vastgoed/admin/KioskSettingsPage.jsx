import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Bell, Building2, ChevronDown, ChevronRight, LayoutDashboard, Search } from 'lucide-react';
import { useAuth } from '../../../lib/auth';
import { KIOSK_ADMIN_PAGES } from '../../../components/KioskAdminInvoices';
import { RENDER } from './InstellingenHub';
import { availableInstellingenSections } from './instellingenSections';
import './KioskSettingsPage.css';

const BOOKKEEPER_PAGES = new Set(['huurders', 'betalingen', 'facturen', 'regelingen', 'borg', 'notificaties']);

// Full-screen instellingenvenster voor desktop; bezochte onderdelen blijven
// gemount zodat secties wisselen zonder opnieuw laden of flikkeren.
export default function KioskSettingsPage({ id, onBack, user }) {
  const { activeCompany } = useAuth();
  const sectionId = id === 'stripe' || id === 'mope' || id === 'uni5pay' ? 'betaalmethoden' : id;
  const sections = useMemo(
    () => availableInstellingenSections(activeCompany?.limits),
    [activeCompany?.limits],
  );
  const [sec, setSec] = useState(sections.some((s) => s.id === sectionId) ? sectionId : 'bedrijf');
  const [visited, setVisited] = useState(() => new Set([sec]));
  const [query, setQuery] = useState('');
  const [pageMenuOpen, setPageMenuOpen] = useState(false);
  useEffect(() => {
    if (sections.some((s) => s.id === sectionId)) setSec(sectionId);
  }, [sectionId, sections]);
  useEffect(() => {
    if (!sections.some((s) => s.id === sec)) setSec('bedrijf');
  }, [sections, sec]);
  useEffect(() => {
    setVisited((v) => (v.has(sec) ? v : new Set(v).add(sec)));
  }, [sec]);
  const current = sections.find((s) => s.id === sec) || sections[0];
  const Icon = current.icon;
  const filteredSections = sections.filter((section) => (
    `${section.label} ${section.desc}`.toLowerCase().includes(query.trim().toLowerCase())
  ));
  const userName = user?.name || user?.email || 'Gebruiker';
  const initials = userName.split(/\s+/).filter(Boolean).map((part) => part[0]).join('').slice(0, 2).toUpperCase() || 'G';
  const roleLabels = { admin: 'Beheerder', superadmin: 'Superbeheerder', employee: 'Medewerker' };
  const userRole = roleLabels[user?.role] || 'Gebruiker';
  const pageItems = Object.entries(KIOSK_ADMIN_PAGES)
    .filter(([pageId]) => pageId !== 'instellingen' && pageId !== 'overzicht')
    .filter(([pageId]) => user?.role !== 'boekhouder' || BOOKKEEPER_PAGES.has(pageId))
    .filter(([pageId]) => pageId !== 'stroom' || activeCompany?.limits?.allow_power === true);
  const contentHasHeading = ['bedrijf', 'branding', 'smtp', 'betaalmethoden', 'stroom', 'domein', 'notificaties', 'bon', 'backup'].includes(current.id);
  const selectSection = (sectionId) => {
    setSec(sectionId);
    setQuery('');
  };

  return createPortal(
    <div className="kiosk-settings-touch fixed inset-0 z-[400] flex flex-col bg-[#F4F5F7]" data-testid="kiosk-settings-panel"
      role="dialog" aria-modal="true" aria-label="Instellingen">
      <header className="flex h-20 shrink-0 items-center border-b border-slate-200 bg-white shadow-sm">
        <div className="flex h-full w-[248px] shrink-0 items-center gap-3 px-5 xl:w-[280px] xl:px-7">
          <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-orange-50 text-[#FF5C00]">
            <Building2 className="h-6 w-6" />
          </span>
          <div className="min-w-0">
            <h1 className="truncate text-lg font-black tracking-tight text-slate-900">SuriRent</h1>
            <p className="truncate text-xs font-semibold text-slate-500">Kioskbeheer</p>
          </div>
        </div>
        <div className="flex min-w-0 flex-1 items-center px-2 lg:px-5">
          <label className="flex h-12 w-full max-w-[620px] items-center gap-3 rounded-xl border border-slate-200 bg-slate-50 px-3.5 text-slate-400 transition focus-within:border-orange-400 focus-within:bg-white">
            <Search className="h-5 w-5 shrink-0" />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && filteredSections[0]) selectSection(filteredSections[0].id);
              }}
              placeholder="Zoek in instellingen..."
              aria-label="Zoek in instellingen"
              data-testid="kiosk-settings-search"
              className="min-w-0 flex-1 bg-transparent text-sm text-slate-900 outline-none placeholder:text-slate-500"
            />
            <kbd className="hidden rounded border border-slate-200 bg-white px-1.5 py-0.5 text-xs text-slate-500 lg:block">Enter</kbd>
          </label>
        </div>
        <div className="flex shrink-0 items-center gap-2 px-3 lg:gap-3 lg:px-5">
          <div className="relative">
            <button type="button" onClick={() => setPageMenuOpen((open) => !open)}
              aria-label="Andere beheerpagina openen" aria-expanded={pageMenuOpen}
              data-testid="kiosk-settings-pages-toggle"
              className="flex h-12 min-w-12 items-center justify-center gap-2 rounded-xl px-3 text-sm font-bold text-slate-600 transition hover:bg-orange-50 hover:text-[#FF5C00] focus-visible:outline focus-visible:outline-2 focus-visible:outline-orange-500">
              <LayoutDashboard className="h-5 w-5" />
              <span className="hidden lg:inline">Pagina's</span>
              <ChevronDown className="h-4 w-4" />
            </button>
            {pageMenuOpen && (
              <div className="absolute right-0 top-full z-[401] mt-2 max-h-[min(70vh,28rem)] w-64 overflow-y-auto rounded-xl border border-slate-200 bg-white p-2 text-slate-700 shadow-xl"
                data-testid="kiosk-settings-pages-menu">
                {pageItems.map(([pageId, page]) => {
                  const PageIcon = page.Icon;
                  return (
                    <button key={pageId} type="button"
                      onClick={() => {
                        setPageMenuOpen(false);
                        window.dispatchEvent(new CustomEvent('kiosk-nav', { detail: `admin:${pageId}` }));
                      }}
                      data-testid={`kiosk-settings-page-${pageId}`}
                      className="flex min-h-12 w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm font-semibold hover:bg-orange-50 hover:text-[#FF5C00] focus-visible:outline focus-visible:outline-2 focus-visible:outline-orange-500">
                      <PageIcon className="h-5 w-5 shrink-0" />
                      <span>{page.label}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
          <button type="button" onClick={() => selectSection('notificaties')}
            aria-label="Notificatie-instellingen openen" title="Notificatie-instellingen"
            className="flex h-12 w-12 items-center justify-center rounded-xl text-slate-600 transition hover:bg-orange-50 hover:text-[#FF5C00] focus-visible:outline focus-visible:outline-2 focus-visible:outline-orange-500">
            <Bell className="h-5 w-5" />
          </button>
          <span className="hidden h-8 w-px bg-slate-200 lg:block" aria-hidden="true" />
          <div className="flex items-center gap-2.5">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-orange-100 text-xs font-black text-[#FF5C00]">
              {initials}
            </span>
            <div className="hidden min-w-0 xl:block">
              <p className="max-w-40 truncate text-sm font-bold text-slate-900">{userName}</p>
              <p className="text-xs text-slate-500">{userRole}</p>
            </div>
          </div>
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        <aside className="flex w-[248px] shrink-0 flex-col border-r border-slate-200 bg-white xl:w-[280px]"
          data-testid="kiosk-settings-nav">
          <div className="px-4 pb-3 pt-5">
            <button type="button" onClick={onBack} data-testid="kiosk-settings-exit"
              className="flex min-h-12 w-full items-center gap-3 rounded-xl border border-orange-200 bg-orange-50 px-3 py-2 text-left text-sm font-bold text-[#C74600] transition hover:bg-orange-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-orange-500">
              <ArrowLeft className="h-5 w-5 shrink-0" /> Terug naar kiosk
            </button>
          </div>
          <div className="px-6 pb-2 pt-3">
            <h2 className="text-xs font-extrabold uppercase tracking-[0.12em] text-slate-500">Instellingen</h2>
          </div>
          <nav aria-label="Instellingen" className="min-h-0 flex-1 space-y-1 overflow-y-auto px-3 pb-5 sm:px-4">
            {filteredSections.map((s) => {
              const I = s.icon;
              const active = s.id === sec;
              return (
                <button key={s.id} type="button" onClick={() => selectSection(s.id)} data-testid={`kiosk-settings-nav-${s.id}`}
                  aria-current={active ? 'page' : undefined}
                  className={`flex min-h-12 w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-orange-500 ${
                    active
                      ? 'bg-orange-50 font-bold text-[#C74600] ring-1 ring-orange-200'
                      : 'font-semibold text-slate-600 hover:bg-slate-50 hover:text-slate-900'
                  }`}>
                  <I className={`h-5 w-5 shrink-0 ${active ? 'text-[#FF5C00]' : 'text-slate-400'}`} />
                  <span className="min-w-0 break-words leading-snug">{s.label}</span>
                </button>
              );
            })}
            {filteredSections.length === 0 && (
              <p className="px-3 py-5 text-sm text-slate-500">Geen instellingen gevonden.</p>
            )}
          </nav>
        </aside>

        <main className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-[#F4F5F7] px-5 pb-6 lg:px-8 xl:px-10"
          data-testid={`kiosk-settings-${current.id}`}>
          <div className="mx-auto max-w-[1400px]">
            <nav aria-label="Kruimelpad" className="flex items-center gap-2 pt-6 text-sm text-slate-500">
              <span>Instellingen</span>
              <ChevronRight className="h-4 w-4" aria-hidden="true" />
              <span className="font-semibold text-slate-700">{current.label}</span>
            </nav>
            {!contentHasHeading && (
              <div className="mb-6 mt-5 rounded-2xl border border-white bg-white px-5 py-4 shadow-sm">
                <div className="flex items-center gap-3">
                  <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-orange-50 text-[#FF5C00]">
                    <Icon className="h-6 w-6" />
                  </span>
                  <div className="min-w-0">
                    <h2 className="break-words text-xl font-black tracking-tight text-slate-900">{current.label}</h2>
                    <p className="mt-1 text-sm text-slate-500">{current.desc}</p>
                  </div>
                </div>
              </div>
            )}
            {sections.filter((s) => visited.has(s.id)).map((s) => (
              <div key={s.id} className={s.id === sec ? '' : 'hidden'}>{RENDER[s.id](undefined, { kiosk: true })}</div>
            ))}
          </div>
        </main>
      </div>
    </div>,
    document.body,
  );
}
