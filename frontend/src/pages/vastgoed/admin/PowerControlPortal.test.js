import { act } from 'react';
import { createRoot } from 'react-dom/client';
import PowerControl from './PowerControl';
import { api } from '../../../lib/api';

test('desktop-stroom behoudt de tegels en opent de bediening boven het venster', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const get = jest.spyOn(api, 'get').mockImplementation((url) => {
    if (url === '/power/devices') return Promise.resolve({ data: [{ id: 'one', apartment_id: 'a', apartment_number: 'A1', on: true }] });
    if (url === '/apartments') return Promise.resolve({ data: [] });
    return Promise.resolve({ data: { online: true, on: true } });
  });
  const post = jest.spyOn(api, 'post');
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<PowerControl kiosk portalToBody lightBackground />));
    expect(host.querySelector('[data-testid="power-tile-one"]')).not.toBeNull();
    await act(async () => host.querySelector('[data-testid="power-tile-one"]').click());
    const dialog = document.body.querySelector('[data-testid="power-dialog"]');
    expect(dialog).not.toBeNull();
    expect(host.contains(dialog)).toBe(false);
    expect(post).not.toHaveBeenCalled();
    await act(async () => dialog.querySelector('[aria-label="Sluiten"]').click());
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    post.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('meldingen blijven leesbaar op de lichte achtergrond', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: [] });
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<PowerControl kiosk lightBackground />));
    expect(host.querySelector('p').className).toContain('text-slate-900');
    expect(host.textContent).toContain('Geen appartementen gevonden.');
  } finally {
    await act(async () => root.unmount());
    get.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
