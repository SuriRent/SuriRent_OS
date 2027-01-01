import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../../../lib/api';
import NotificationHistory from './NotificationHistory';

let host, root, get, previous;

beforeEach(() => {
  previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  get = jest.spyOn(api, 'get');
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  get.mockRestore();
  globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
});

test('shows history and loads older messages', async () => {
  get.mockResolvedValueOnce({ data: { items: [{ id: '1', category: 'payments', title: 'Betaling', body: 'Ontvangen', created_at: '2026-01-01T10:00:00Z' }], next_before: '1' } })
    .mockResolvedValueOnce({ data: { items: [{ id: '2', category: 'overdue', title: 'Achterstand', body: 'Herinnering', created_at: '2025-12-01T10:00:00Z' }], next_before: null } });
  await act(async () => root.render(<NotificationHistory />));
  expect(host.textContent).not.toContain('Meldingenoverzicht');
  expect(host.textContent).toContain('Betalingen');
  expect(host.textContent).toContain('Ontvangen');
  await act(async () => Array.from(host.querySelectorAll('button')).find((b) => b.textContent === 'Meer meldingen').click());
  expect(get).toHaveBeenLastCalledWith('/push/history', { params: { before: '1' } });
  expect(host.textContent).toContain('Herinnering');
  expect(host.textContent).toContain('Ontvangen');
});

test('shows an error and reloads when the tab is reopened', async () => {
  get.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ data: { items: [], next_before: null } });
  await act(async () => root.render(<NotificationHistory active />));
  expect(host.querySelector('[role="alert"]').textContent).toContain('niet worden geladen');
  await act(async () => root.render(<NotificationHistory active={false} />));
  await act(async () => root.render(<NotificationHistory active />));
  expect(host.textContent).toContain('Nog geen meldingen');
  expect(get).toHaveBeenCalledTimes(2);
});
