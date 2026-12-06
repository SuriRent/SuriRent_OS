import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Loader2 } from 'lucide-react';
import { api, formatError } from '../lib/api';

export function isKioskSearchPageAllowed(id, { role, actualRole, hasPowerAccess, bookkeeperPages }) {
  if (!role || !actualRole) return false;
  if (actualRole === 'boekhouder' && !bookkeeperPages.includes(id)) return false;
  if ((id === 'instellingen' || id.startsWith('inst-')) && ['staff', 'boekhouder'].includes(role)) return false;
  return id !== 'stroom' || hasPowerAccess;
}

function readGroups(data) {
  if (!Array.isArray(data?.groups) || data.groups.some((group) =>
    typeof group?.key !== 'string' || typeof group.label !== 'string' || !Array.isArray(group.items)
      || typeof group.offset !== 'number' || typeof group.has_more !== 'boolean'
      || group.items.some((item) => typeof item?.title !== 'string' || typeof item.page !== 'string'))) {
    throw new Error('De zoekdienst gaf een ongeldig antwoord.');
  }
  return data.groups;
}

function searchError(error) {
  return error?.response?.status === 404
    ? 'De zoekdienst is niet beschikbaar op deze server.'
    : formatError(error);
}

export default function KioskGlobalSearch({ query, apartments, locations, pages, roleStatus, roleError, onRetryRole, onApartment, onLocation, onPage, canSearchData = false, sessionRole }) {
  const rawTerm = query.trim();
  const term = rawTerm.toLocaleLowerCase('nl');
  const [results, setResults] = useState({ term: '', status: 'idle', groups: [], error: '', moreKey: '', moreError: '' });
  const [attempt, setAttempt] = useState(0);
  const generation = useRef(0);
  const moreController = useRef(null);
  useEffect(() => {
    const current = ++generation.current;
    if (moreController.current) moreController.current.abort();
    moreController.current = null;
    if (!canSearchData || roleStatus !== 'ready' || rawTerm.length < 2 || rawTerm.length > 100) {
      setResults({ term: rawTerm, status: 'idle', groups: [], error: '', moreKey: '', moreError: '' });
      return undefined;
    }
    const controller = new AbortController();
    setResults({ term: rawTerm, status: 'loading', groups: [], error: '', moreKey: '', moreError: '' });
    const timer = setTimeout(() => {
      const kioskToken = localStorage.getItem('kiosk_token');
      api.get('/kiosk-search', {
        params: { q: rawTerm }, signal: controller.signal,
        headers: kioskToken ? { 'x-kiosk-token': kioskToken } : {},
      }).then(({ data }) => {
        if (generation.current === current) {
          setResults({ term: rawTerm, status: 'ready', groups: readGroups(data), error: '', moreKey: '', moreError: '' });
        }
      }).catch((error) => {
        if (generation.current === current && error?.code !== 'ERR_CANCELED') {
          setResults({ term: rawTerm, status: 'error', groups: [], error: searchError(error), moreKey: '', moreError: '' });
        }
      });
    }, 300);
    return () => {
      generation.current++;
      clearTimeout(timer);
      controller.abort();
      if (moreController.current) moreController.current.abort();
    };
  }, [rawTerm, canSearchData, roleStatus, sessionRole, attempt]);

  const loadMore = async (group) => {
    if (moreController.current) return;
    const current = generation.current;
    const controller = new AbortController();
    moreController.current = controller;
    setResults((previous) => ({ ...previous, moreKey: group.key, moreError: '' }));
    try {
      const kioskToken = localStorage.getItem('kiosk_token');
      const { data } = await api.get('/kiosk-search', {
        params: { q: rawTerm, category: group.key, offset: group.offset + group.items.length },
        signal: controller.signal, headers: kioskToken ? { 'x-kiosk-token': kioskToken } : {},
      });
      if (generation.current !== current) return;
      const groups = readGroups(data);
      const next = groups[0];
      if (groups.length !== 1 || next.key !== group.key || next.offset !== group.items.length) {
        throw new Error('De zoekdienst gaf een ongeldige vervolgpagina.');
      }
      setResults((previous) => ({
        ...previous, moreKey: '', groups: previous.groups.map((item) => item.key === group.key
          ? { ...next, offset: 0, items: [...item.items, ...next.items] } : item),
      }));
    } catch (error) {
      if (generation.current === current && error?.code !== 'ERR_CANCELED') {
        setResults((previous) => ({ ...previous, moreKey: '', moreError: formatError(error) }));
      }
    } finally {
      if (moreController.current === controller) moreController.current = null;
    }
  };
  if (!term) return null;

  const locationsById = new Map(locations.map((location) => [location.id, location]));
  const matches = (value) => String(value || '').toLocaleLowerCase('nl').includes(term);
  const foundApartments = apartments.filter((apartment) =>
    [apartment.number, apartment.tenant_name, locationsById.get(apartment.location_id)?.name,
      locationsById.get(apartment.location_id)?.address].some(matches));
  const foundLocations = locations.filter((location) => [location.name, location.address].some(matches));
  const foundPages = pages.filter((page) => matches(page.label) || matches(page.description));
  const currentResults = results.term === rawTerm && canSearchData && roleStatus === 'ready'
    ? results : { status: canSearchData && roleStatus === 'ready' && rawTerm.length >= 2 ? 'loading' : 'idle', groups: [] };
  const dataGroups = currentResults.groups.filter((group) => group.items.length);

  return (
    <div className="flex-1 min-h-0 overflow-y-auto px-1 pb-32 pt-2 md:pb-4" data-testid="kiosk-global-search-results">
      <div className="mx-auto max-w-5xl space-y-4 rounded-2xl bg-white p-4 shadow-lg">
        <p className="text-sm text-slate-600">Zoek in kioskgegevens en toegankelijke pagina’s{canSearchData ? ' en beheerinformatie' : ''}.</p>
        {roleStatus === 'loading' && <p role="status" className="flex items-center gap-2 text-sm text-slate-600"><Loader2 className="h-4 w-4 animate-spin" /> Toegangsrechten laden…</p>}
        {roleStatus === 'error' && (
          <div role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">
            Pagina’s konden niet worden geladen. {roleError}
            <button type="button" onClick={onRetryRole} className="ml-2 font-bold underline">Opnieuw proberen</button>
          </div>
        )}
        {foundPages.length > 0 && (
          <section aria-label="Pagina’s">
            <h2 className="mb-2 font-black text-slate-900">Pagina’s</h2>
            <div className="grid gap-2 sm:grid-cols-2">
              {foundPages.map((page) => (
                <button key={page.id} type="button" onClick={() => onPage(page.id)}
                  className="flex min-h-12 items-center gap-3 rounded-xl border border-slate-200 px-3 text-left font-bold text-slate-800 hover:bg-orange-50">
                  <page.Icon className="h-5 w-5 shrink-0 text-[#FF5C00]" />
                  <span className="min-w-0 flex-1">{page.label}</span><ArrowRight className="h-4 w-4" />
                </button>
              ))}
            </div>
          </section>
        )}
        {foundLocations.length > 0 && (
          <section aria-label="Locaties">
            <h2 className="mb-2 font-black text-slate-900">Locaties</h2>
            <div className="grid gap-2 sm:grid-cols-2">
              {foundLocations.map((location) => (
                <button key={location.id} type="button" onClick={() => onLocation(location)}
                  className="flex min-h-12 items-center gap-3 rounded-xl border border-slate-200 px-3 text-left hover:bg-orange-50">
                  <span className="min-w-0 flex-1"><span className="block font-bold text-slate-900">{location.name}</span>
                    {location.address && <span className="block text-sm text-slate-500">{location.address}</span>}</span>
                  <ArrowRight className="h-4 w-4 shrink-0 text-[#FF5C00]" />
                </button>
              ))}
            </div>
          </section>
        )}
        {foundApartments.length > 0 && (
          <section aria-label="Appartementen en huurders">
            <h2 className="mb-2 font-black text-slate-900">Appartementen en huurders</h2>
            <div className="grid gap-2 sm:grid-cols-2">
              {foundApartments.map((apartment) => (
                <button key={apartment.id} type="button" onClick={() => onApartment(apartment)}
                  className="flex min-h-14 items-center gap-3 rounded-xl border border-slate-200 px-3 text-left hover:bg-orange-50">
                  <span className="min-w-0 flex-1">
                    <span className="block font-bold text-slate-900">{apartment.number}</span>
                    <span className="block text-sm text-slate-500">{[apartment.tenant_name || 'Beschikbaar', locationsById.get(apartment.location_id)?.name].filter(Boolean).join(' · ')}</span>
                  </span>
                  <ArrowRight className="h-4 w-4 shrink-0 text-[#FF5C00]" />
                </button>
              ))}
            </div>
          </section>
        )}
        {canSearchData && roleStatus === 'ready' && rawTerm.length < 2 && <p className="text-sm text-slate-500">Vul minstens twee tekens in om beheerinformatie te doorzoeken.</p>}
        {canSearchData && rawTerm.length > 100 && <p role="alert" className="text-sm text-red-700">De zoekopdracht mag maximaal 100 tekens bevatten.</p>}
        {currentResults.status === 'loading' && <p role="status" className="flex items-center gap-2 text-sm text-slate-600"><Loader2 className="h-4 w-4 animate-spin" /> Beheerinformatie zoeken…</p>}
        {currentResults.status === 'error' && (
          <div role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">
            Beheerinformatie kon niet worden doorzocht. {currentResults.error}
            <button type="button" onClick={() => setAttempt((value) => value + 1)} className="ml-2 font-bold underline">Opnieuw proberen</button>
          </div>
        )}
        {dataGroups.map((group) => (
          <section key={group.key} aria-label={group.label}>
            <h2 className="mb-2 font-black text-slate-900">{group.label}</h2>
            <div className="grid gap-2 sm:grid-cols-2">
              {group.items.map((item, index) => (
                <div key={`${item.id || item.title}-${index}`} className="flex min-h-14 items-center gap-3 rounded-xl border border-slate-200 px-3 py-2">
                  <span className="min-w-0 flex-1"><span className="block font-bold text-slate-900">{item.title}</span>
                    {item.detail && <span className="block break-words text-sm text-slate-500">{item.detail}</span>}</span>
                  <button type="button" onClick={() => onPage(item.page)} className="shrink-0 rounded-lg bg-orange-50 px-3 py-2 text-xs font-bold text-[#C54B00]">
                    Open overzicht
                  </button>
                </div>
              ))}
            </div>
            {group.has_more && <button type="button" disabled={!!currentResults.moreKey} onClick={() => loadMore(group)}
              className="mt-2 min-h-11 rounded-xl px-3 text-sm font-bold text-[#C54B00] disabled:opacity-50">
              {currentResults.moreKey === group.key ? 'Laden…' : `Meer ${group.label.toLocaleLowerCase('nl')}`}
            </button>}
          </section>
        ))}
        {currentResults.moreError && <p role="alert" className="text-sm text-red-700">Meer resultaten laden mislukt: {currentResults.moreError}</p>}
        {!foundApartments.length && !foundLocations.length && !foundPages.length && !dataGroups.length
          && roleStatus === 'ready' && (!canSearchData || currentResults.status === 'ready') && (
          <p role="status" className="py-4 text-center text-sm text-slate-500">Geen resultaten gevonden.</p>
        )}
        {canSearchData && <p className="text-xs text-slate-500">Beheerzoeken omvat huurders, vastgoed, facturen, betalingen, contracten, regelingen, borg, onderhoud, kasgeld, personeel, SMS-status en stroombeheer volgens uw rechten. Configuratie en niet-genoemde gegevens worden niet doorzocht.</p>}
      </div>
    </div>
  );
}
