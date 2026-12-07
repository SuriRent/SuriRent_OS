import { useEffect, useState } from 'react';
import { ChevronRight, LayoutGrid, Loader2, Search, Wallet, Wrench, X, Zap } from 'lucide-react';
import { api, formatError } from '../lib/api';

export function useKioskQuickAddRole(enabled) {
  const [state, setState] = useState({ status: 'loading', role: null, error: '' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled) {
      setState({ status: 'loading', role: null, error: '' });
      return undefined;
    }
    let active = true;
    let request = 0;
    const load = () => {
      const current = ++request;
      setState({ status: 'loading', role: null, error: '' });
      api.get('/auth/me').then(({ data }) => {
        if (!active || current !== request) return;
        const role = data?.staff ? 'staff' : data?.role;
        if (!role || !data?.role) {
          setState({ status: 'error', role: null, error: 'De gebruikersrol ontbreekt.' });
          return;
        }
        setState({ status: 'ready', role, actualRole: data?.role || null, error: '' });
      }).catch((error) => {
        if (active && current === request) setState({ status: 'error', role: null, error: formatError(error, 'Toegangsrechten laden mislukt.') });
      });
    };
    load();
    window.addEventListener('kiosk-employee-changed', load);
    return () => {
      active = false;
      window.removeEventListener('kiosk-employee-changed', load);
    };
  }, [enabled, attempt]);
  return {
    ...(enabled ? state : { status: 'ready', role: null, error: '' }),
    retry: () => setAttempt((value) => value + 1),
  };
}

const CATEGORIES = [
  { title: 'Service', description: 'Onderhoud en toegangsbeheer', Icon: Wrench, keys: ['maintenance', 'nfc'] },
  { title: 'Financieel', description: 'Kas, betalingen en verbruik', Icon: Wallet, keys: ['kasgeld', 'stroom', 'utility-orders'] },
  { title: 'Overzicht', description: 'Informatie en ondersteuning', Icon: LayoutGrid, keys: ['customer-display', 'manual'] },
];

const DESCRIPTIONS = {
  maintenance: 'Storing of onderhoud',
  nfc: 'Toegang instellen',
  kasgeld: 'Kasoverzicht openen',
  stroom: 'Stroomoverzicht openen',
  'utility-orders': 'EBS, SWM en Telesur',
  'customer-display': 'Klantoverzicht openen',
  manual: 'Hulp en instructies',
};

export default function KioskQuickAddDesktop({ tiles, adminTiles, onClose, onPick, showSettings, liveActions, roleStatus = 'ready', roleError, onRetryRole }) {
  const [query, setQuery] = useState('');
  const term = query.trim().toLocaleLowerCase('nl');
  const matches = (tile) => `${tile.label} ${DESCRIPTIONS[tile.key] || ''}`.toLocaleLowerCase('nl').includes(term);
  const groups = CATEGORIES.map((category) => ({
    ...category,
    tiles: category.keys.map((key) => tiles.find((tile) => tile.key === key)).filter((tile) => tile && matches(tile)),
  })).filter((group) => group.tiles.length);
  const filteredAdmin = adminTiles.filter(matches);
  if (filteredAdmin.length) {
    groups.push({ title: 'Beheer', description: 'Beheerpagina’s en instellingen', Icon: LayoutGrid, tiles: filteredAdmin });
  }

  return (
    <div className="fixed inset-0 z-[120] flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-md"
      data-testid="kiosk-add-sheet-overlay" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-labelledby="kiosk-add-sheet-title"
        className="flex h-[min(94dvh,900px)] w-full max-w-[1240px] min-h-0 flex-col overflow-hidden rounded-3xl bg-white shadow-2xl"
        onClick={(event) => event.stopPropagation()}>
        <header className="flex shrink-0 items-center gap-3 border-b border-slate-100 px-5 py-4">
          <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-orange-50 text-[#FF5C00]">
            <Zap className="h-6 w-6" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 id="kiosk-add-sheet-title" data-testid="kiosk-add-sheet-title" className="text-xl font-black text-slate-900">Snel toevoegen</h2>
            <p className="text-sm text-slate-500">Veelgebruikte acties binnen SuriRent</p>
          </div>
          <button type="button" onClick={onClose} data-testid="kiosk-add-sheet-close" aria-label="Sluiten"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-slate-600 hover:bg-slate-200">
            <X className="h-6 w-6" />
          </button>
        </header>
        <div className="kiosk-add-sheet-scroll px-5 py-4">
          {roleStatus === 'loading' ? (
            <div role="status" className="flex items-center justify-center gap-2 py-12 text-sm font-bold text-slate-500">
              <Loader2 className="h-5 w-5 animate-spin text-[#FF5C00]" /> Acties laden…
            </div>
          ) : roleStatus === 'error' ? (
            <div role="alert" className="rounded-2xl bg-red-50 p-4 text-sm font-semibold text-red-700">
              <p>Toegangsrechten konden niet worden geladen. {roleError}</p>
              <button type="button" onClick={onRetryRole} className="mt-3 min-h-11 rounded-xl bg-white px-4 font-bold text-red-700">Opnieuw proberen</button>
            </div>
          ) : (<>
          <h3 className="text-base font-black text-slate-900">Alle acties</h3>
          <p className="mb-3 text-sm text-slate-500">Gegroepeerd op categorie</p>
          {groups.length === 0 ? (
            <p className="py-8 text-center text-sm text-slate-500" role="status">Geen acties gevonden.</p>
          ) : (
            <div className="grid grid-cols-2 gap-3">
              {groups.map(({ title, description, Icon, tiles: groupTiles }) => (
                <section key={title} className={`rounded-2xl border border-slate-100 bg-slate-50 p-3 ${title === 'Beheer' ? 'col-span-2' : ''}`} aria-label={title}>
                  <div className="mb-3 flex items-center gap-3">
                    <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-orange-50 text-[#FF5C00]"><Icon className="h-6 w-6" /></span>
                    <div><h4 className="font-black text-slate-900">{title}</h4><p className="text-sm text-slate-500">{description}</p></div>
                  </div>
                  <div className={`grid grid-cols-1 gap-2 xl:grid-cols-2 ${title === 'Beheer' ? 'lg:grid-cols-2 xl:grid-cols-4' : ''}`}>
                    {groupTiles.map((tile) => (
                      <button key={tile.key} type="button" onClick={() => onPick(tile.key)}
                        data-testid={`kiosk-tile-${tile.key.replace(':', '-')}`}
                        className="flex min-h-[68px] min-w-0 items-center gap-2 rounded-xl border border-slate-200 bg-white p-2 text-left transition hover:border-orange-300 hover:bg-orange-50 active:scale-[0.99]">
                        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-orange-50 text-[#FF5C00]"><tile.Icon className="h-6 w-6" /></span>
                        <span className="min-w-0 flex-1"><span className="block font-bold leading-tight text-slate-900">{tile.label}</span>
                          {DESCRIPTIONS[tile.key] && <span className="mt-1 block text-xs text-slate-500">{DESCRIPTIONS[tile.key]}</span>}
                        </span>
                        <ChevronRight className="h-4 w-4 shrink-0 text-[#FF5C00]" />
                      </button>
                    ))}
                  </div>
                </section>
              ))}
            </div>
          )}
          </>)}
        </div>
        <footer className="flex shrink-0 items-center gap-3 border-t border-slate-100 px-5 py-3">
          <label className="flex h-11 min-w-0 max-w-md flex-1 items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 text-slate-500">
            <Search className="h-5 w-5 shrink-0" />
            <input type="search" value={query} onChange={(event) => setQuery(event.target.value)}
              disabled={roleStatus !== 'ready'}
              aria-label="Zoek een actie" placeholder="Zoek een actie..." className="min-w-0 flex-1 bg-transparent text-sm text-slate-900 outline-none" />
          </label>
          <div className="ml-auto flex items-center gap-2">
            {showSettings && <button type="button" onClick={() => onPick('settings')} data-testid="kiosk-tile-settings" className="rounded-xl px-3 py-2 text-sm font-bold text-slate-600 hover:bg-slate-100">Instellingen</button>}
            <button type="button" onClick={() => onPick('exit')} data-testid="kiosk-tile-exit" className="rounded-xl px-3 py-2 text-sm font-bold text-slate-600 hover:bg-slate-100">Uit</button>
            <div className="flex items-center gap-2 [&_button]:w-11 [&_button]:flex-none">{liveActions}</div>
            <button type="button" onClick={onClose} className="flex items-center gap-2 rounded-xl px-2 py-2 text-sm text-slate-600 hover:bg-slate-100"><kbd className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 font-bold">ESC</kbd> Sluiten</button>
          </div>
        </footer>
      </div>
    </div>
  );
}
