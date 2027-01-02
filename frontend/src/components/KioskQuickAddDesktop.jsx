import { useEffect, useState } from 'react';
import { Loader2, X, Zap } from 'lucide-react';
import { api, formatError } from '../lib/api';
import KioskActionGroups from './KioskActionGroups';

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

export default function KioskQuickAddDesktop({ tiles, adminTiles, onClose, onPick, showSettings, showExit = true, liveActions, roleStatus = 'ready', roleError, onRetryRole,
  actionCategory, onActionCategoryChange, returnToStartHint = false, centralFinanceHub = false }) {
  const [localCategory, setLocalCategory] = useState(null);
  const selectedCategory = actionCategory === undefined ? localCategory : actionCategory;
  const setSelectedCategory = onActionCategoryChange || setLocalCategory;

  return (
    <div className="fixed inset-0 z-[120] flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-md"
      data-testid="kiosk-add-sheet-overlay" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-labelledby="kiosk-add-sheet-title"
        className="kiosk-management-popup kiosk-quick-actions-popup flex h-[min(94dvh,900px)] w-full max-w-[1240px] min-h-0 flex-col overflow-hidden rounded-3xl bg-white shadow-2xl"
        onClick={(event) => event.stopPropagation()}>
        <header className="kiosk-modal-head flex shrink-0 items-center gap-3 border-b border-slate-100 px-5 py-4">
          <span className="kiosk-modal-icon flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-orange-50 text-[#FF5C00]">
            <Zap className="h-6 w-6" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 id="kiosk-add-sheet-title" data-testid="kiosk-add-sheet-title" className="text-xl font-black text-slate-900">Acties en beheer</h2>
            <p className="text-sm text-slate-500">Veelgebruikte acties binnen SuriRent</p>
          </div>
          <button type="button" onClick={onClose} data-testid="kiosk-add-sheet-close" aria-label="Sluiten"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-slate-600 hover:bg-slate-200">
            <X className="h-6 w-6" />
          </button>
        </header>
        <div className="kiosk-add-sheet-scroll px-5 py-4">
          {returnToStartHint && <p className="mb-4 rounded-xl bg-orange-50 px-4 py-3 text-sm font-semibold text-slate-700">
            Voor de acties in de menubalk sluit je dit menu en ga je eerst terug naar het beginscherm via Huurder sluiten.
          </p>}
          {roleStatus === 'loading' ? (
            <div role="status" className="flex items-center justify-center gap-2 py-12 text-sm font-bold text-slate-500">
              <Loader2 className="h-5 w-5 animate-spin text-[#FF5C00]" /> Acties laden…
            </div>
          ) : roleStatus === 'error' ? (
            <div role="alert" className="rounded-2xl bg-red-50 p-4 text-sm font-semibold text-red-700">
              <p>Toegangsrechten konden niet worden geladen. {roleError}</p>
              <button type="button" onClick={onRetryRole} className="mt-3 min-h-11 rounded-xl bg-white px-4 font-bold text-red-700">Opnieuw proberen</button>
            </div>
          ) : <KioskActionGroups tiles={tiles} adminTiles={adminTiles} onPick={onPick}
            selectedId={selectedCategory} onSelectCategory={setSelectedCategory} centralFinanceHub={centralFinanceHub} />}
        </div>
        <footer className="flex shrink-0 items-center gap-3 border-t border-slate-100 px-5 py-3">
          <div className="ml-auto flex items-center gap-2">
            {showSettings && <button type="button" onClick={() => onPick('settings')} data-testid="kiosk-tile-settings" className="rounded-xl px-3 py-2 text-sm font-bold text-slate-600 hover:bg-slate-100">Instellingen</button>}
            {showExit && <button type="button" onClick={() => onPick('exit')} data-testid="kiosk-tile-exit" className="rounded-xl px-3 py-2 text-sm font-bold text-slate-600 hover:bg-slate-100">Uit</button>}
            <div className="flex items-center gap-2 [&_button]:w-11 [&_button]:flex-none">{liveActions}</div>
            <button type="button" onClick={onClose} className="flex items-center gap-2 rounded-xl px-2 py-2 text-sm text-slate-600 hover:bg-slate-100"><kbd className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 font-bold">ESC</kbd> Sluiten</button>
          </div>
        </footer>
      </div>
    </div>
  );
}
