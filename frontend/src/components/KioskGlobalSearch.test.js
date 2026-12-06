import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Home } from 'lucide-react';
import { api } from '../lib/api';
import KioskGlobalSearch, { isKioskSearchPageAllowed } from './KioskGlobalSearch';

test('only includes pages allowed for the actual role and enabled features', () => {
  const access = { role: 'staff', actualRole: 'boekhouder', hasPowerAccess: true, bookkeeperPages: ['facturen'] };
  expect(isKioskSearchPageAllowed('facturen', access)).toBe(true);
  expect(isKioskSearchPageAllowed('werknemers', access)).toBe(false);
  expect(isKioskSearchPageAllowed('instellingen', access)).toBe(false);
  expect(isKioskSearchPageAllowed('stroom', { ...access, role: 'admin', actualRole: 'admin', hasPowerAccess: false })).toBe(false);
  expect(isKioskSearchPageAllowed('facturen', { ...access, actualRole: null })).toBe(false);
});

test('finds pages and apartments across locations and opens the chosen result', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const onPage = jest.fn();
  const onApartment = jest.fn();
  const onLocation = jest.fn();
  const apartment = { id: 'a', number: 'A1', tenant_id: 't', tenant_name: 'Marie', location_id: 'l' };
  const props = {
    apartments: [apartment], locations: [{ id: 'l', name: 'Noord', address: 'Hoofdstraat' }],
    pages: [{ id: 'facturen', label: 'Facturen', description: 'factuur', Icon: Home }],
    roleStatus: 'ready', onPage, onApartment, onLocation,
  };
  try {
    await act(async () => root.render(<KioskGlobalSearch {...props} query="factuur" />));
    expect(host.textContent).toContain('Facturen');
    await act(async () => host.querySelector('button').click());
    expect(onPage).toHaveBeenCalledWith('facturen');
    await act(async () => root.render(<KioskGlobalSearch {...props} query="hoofdstraat" />));
    expect(host.textContent).toContain('Marie');
    await act(async () => host.querySelector('[aria-label="Locaties"] button').click());
    expect(onLocation).toHaveBeenCalledWith(props.locations[0]);
    await act(async () => host.querySelector('[aria-label="Appartementen en huurders"] button').click());
    expect(onApartment).toHaveBeenCalledWith(apartment);
    await act(async () => root.render(<KioskGlobalSearch {...props} query="onbekend" />));
    expect(host.textContent).toContain('Geen resultaten gevonden.');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('reports role lookup failures without displaying a false empty state', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const retry = jest.fn();
  try {
    await act(async () => root.render(<KioskGlobalSearch query="fact" apartments={[]} locations={[]} pages={[]}
      roleStatus="error" roleError="Netwerkfout" onRetryRole={retry} />));
    expect(host.querySelector('[role="alert"]').textContent).toContain('Netwerkfout');
    expect(host.textContent).not.toContain('Geen resultaten gevonden.');
    await act(async () => host.querySelector('button').click());
    expect(retry).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('loads management results, ignores stale searches and paginates a category', async () => {
  jest.useFakeTimers();
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let resolveOld;
  const get = jest.spyOn(api, 'get')
    .mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
    .mockResolvedValueOnce({ data: { groups: [{
      key: 'facturen', label: 'Facturen', offset: 0, has_more: true,
      items: [{ id: 'one', title: 'FACT-1', detail: 'Jan', page: 'facturen' }],
    }] } })
    .mockResolvedValueOnce({ data: { groups: [{
      key: 'facturen', label: 'Facturen', offset: 1, has_more: false,
      items: [{ id: 'two', title: 'FACT-2', detail: 'Jan', page: 'facturen' }],
    }] } });
  const onPage = jest.fn();
  const props = { apartments: [], locations: [], pages: [], roleStatus: 'ready', canSearchData: true, sessionRole: 'admin', onPage };
  try {
    await act(async () => root.render(<KioskGlobalSearch {...props} query="oud" />));
    await act(async () => jest.advanceTimersByTime(300));
    await act(async () => root.render(<KioskGlobalSearch {...props} query="jan" />));
    await act(async () => jest.advanceTimersByTime(300));
    expect(host.textContent).toContain('FACT-1');
    await act(async () => resolveOld({ data: { groups: [{
      key: 'facturen', label: 'Facturen', offset: 0, has_more: false,
      items: [{ id: 'old', title: 'VEROUDERD', page: 'facturen' }],
    }] } }));
    expect(host.textContent).not.toContain('VEROUDERD');
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Meer facturen').click());
    expect(host.textContent).toContain('FACT-2');
    expect(get.mock.calls[2][1].params).toEqual({ q: 'jan', category: 'facturen', offset: 1 });
    await act(async () => host.querySelector('[aria-label="Facturen"] button').click());
    expect(onPage).toHaveBeenCalledWith('facturen');
    await act(async () => root.render(<KioskGlobalSearch {...props} roleStatus="loading" query="jan" />));
    expect(host.textContent).not.toContain('FACT-1');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    jest.useRealTimers();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('shows search errors instead of claiming there are no results', async () => {
  jest.useFakeTimers();
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const get = jest.spyOn(api, 'get').mockRejectedValue(new Error('Niet beschikbaar'));
  try {
    await act(async () => root.render(<KioskGlobalSearch query="fact" apartments={[]} locations={[]} pages={[]}
      roleStatus="ready" canSearchData sessionRole="admin" />));
    await act(async () => jest.advanceTimersByTime(300));
    expect(host.querySelector('[role="alert"]').textContent).toContain('Niet beschikbaar');
    expect(host.textContent).not.toContain('Geen resultaten gevonden.');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    jest.useRealTimers();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
