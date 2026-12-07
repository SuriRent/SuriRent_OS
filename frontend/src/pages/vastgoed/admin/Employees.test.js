import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../../../lib/api';
import { KioskAdminPopup } from '../../../components/KioskAdminPopup';
import Employees from './Employees';

const mockRefetch = jest.fn().mockResolvedValue(undefined);
let mockEmployees;
let mockError;
let mockPayroll;
jest.mock('../../../lib/swr', () => ({
  useApiSWR: (url) => ({ data: url === '/employees' ? mockEmployees : mockPayroll, error: url === '/employees' ? mockError : null, mutate: mockRefetch }),
}));

beforeEach(() => {
  mockEmployees = Array.from({ length: 9 }, (_, i) => ({
    id: `e${i}`, name: i === 1 ? 'Persoon 0' : `Persoon ${i}`, role: 'Beheer', app_role: 'admin',
    phone: '12345', email: 'test@example.com', monthly_salary: 1000, currency: 'SRD', active: true,
  }));
  mockError = null;
  mockPayroll = { periods: [], cash_enabled: false };
  localStorage.clear();
});

test('kioskmedewerker kan personeel beheren zonder beheerderlogin te wijzigen', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.setItem('kiosk_staff', '1');
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Employees embedded />));
    expect(host.querySelector('[data-testid="emp-pin-e0"]')).toBeNull();
    expect(host.querySelector('[data-testid="emp-delete-e0"]')).toBeNull();
    expect(host.querySelector('[data-testid="salary-cash-setting"]').disabled).toBe(true);
    await act(async () => host.querySelector('[data-testid="emp-edit-e0"]').click());
    expect(document.body.querySelector('[data-testid="emp-email"]').disabled).toBe(true);
    expect(document.body.querySelector('[data-testid="emp-login-fields"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    localStorage.clear();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('een onzekere uitbetaling wordt na sluiten met dezelfde aanvraag opnieuw geprobeerd', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { randomUUID: () => '12345678-1234-4234-8234-123456789abc' } });
  const matchMedia = window.matchMedia;
  window.matchMedia = () => ({ matches: true });
  const conflict = Object.assign(new Error('Instelling gewijzigd'), { response: { status: 409 } });
  const post = jest.spyOn(api, 'post').mockRejectedValueOnce(new Error('Netwerkfout')).mockRejectedValueOnce(conflict).mockResolvedValueOnce({});
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Employees embedded />));
    await act(async () => host.querySelector('[data-testid="salary-payout-open-e0"]').click());
    const input = document.body.querySelector('[data-testid="salary-payout-amount"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '250');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => document.body.querySelector('[data-testid="salary-payout-save"]').click());
    expect(document.body.textContent).toContain('Netwerkfout');
    const first = post.mock.calls[0][1];
    await act(async () => document.body.querySelector('[aria-label="Sluiten"]').click());
    await act(async () => host.querySelector('[data-testid="salary-payout-open-e0"]').click());
    expect(document.body.querySelector('[data-testid="salary-payout-amount"]').disabled).toBe(true);
    await act(async () => document.body.querySelector('[data-testid="salary-payout-save"]').click());
    expect(post.mock.calls[1][1]).toEqual(first);
    expect(document.body.textContent).toContain('eerdere poging blijft onbevestigd');
    expect(document.body.querySelector('[data-testid="salary-payout-amount"]').disabled).toBe(true);
    await act(async () => document.body.querySelector('[data-testid="salary-payout-save"]').click());
    expect(post.mock.calls[2][1]).toEqual(first);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    post.mockRestore();
    localStorage.clear();
    if (cryptoDescriptor) Object.defineProperty(globalThis, 'crypto', cryptoDescriptor);
    else delete globalThis.crypto;
    window.matchMedia = matchMedia;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('desktop toont personeel en uitbetalingen zonder loonstroken', async () => {
  const width = window.innerWidth;
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const remove = jest.spyOn(api, 'delete').mockRejectedValue(new Error('Verwijderen mislukt'));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const onClose = jest.fn();
  const Shell = ({ children, headerAction }) => <div><header>{headerAction || <button onClick={onClose}>Sluiten</button>}</header>{children}</div>;
  const click = async (id) => act(async () => host.querySelector(`[data-testid="${id}"]`).click());
  try {
    mockPayroll.periods = [{ id: 'period-e0', employee_id: 'e0', salary: 1000, paid: 250, remaining: 750, currency: 'SRD',
      payouts: [{ id: 'payout-e0', created_at: '2026-12-01T10:00:00Z', amount: 250, reversed: false, cash_enabled: false }] }];
    await act(async () => root.render(<KioskAdminPopup id="werknemers" Shell={Shell} onClose={onClose} />));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(host.querySelectorAll('[data-testid^="emp-row-"]')).toHaveLength(8);
    await act(async () => host.querySelector('[aria-label="Pagina 2"]').click());
    expect(host.querySelectorAll('[data-testid^="emp-row-"]')).toHaveLength(1);
    await act(async () => host.querySelector('[aria-label="Pagina 1"]').click());
    expect(host.textContent).not.toMatch(/loonstrook/i);
    const row = host.querySelector('[data-testid="emp-row-e0"]');
    expect([...row.querySelectorAll('button')].map((button) => button.dataset.testid)).toEqual([
      'salary-payout-open-e0', 'emp-pin-e0', 'emp-edit-e0', 'emp-delete-e0',
    ]);
    expect(host.querySelector('[data-testid="emp-open-e0"]')).toBeNull();
    await click('salary-payout-open-e0');
    expect(document.body.querySelector('[data-testid="salary-payout-payout-e0"]')).not.toBeNull();
    await act(async () => document.body.querySelector('[data-testid="salary-payout-modal"] [aria-label="Sluiten"]').click());
    await click('emp-pin-e0');
    expect(document.body.querySelector('[data-testid="kiosk-pin-modal"]').textContent).toContain('Persoon 0');
    await act(async () => [...document.body.querySelectorAll('[data-testid="kiosk-pin-modal"] button')].find((button) => button.textContent === 'Annuleer').click());
    await click('emp-edit-e0');
    expect(document.body.querySelector('[data-testid="emp-name"]').value).toBe('Persoon 0');
    await act(async () => [...document.body.querySelectorAll('[data-testid="employee-modal"] button')].find((button) => button.textContent === 'Annuleren').click());
    await click('emp-delete-e0');
    await click('embed-confirm-ok');
    expect(remove).toHaveBeenCalledWith('/employees/e0');
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-emp-table"]')).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    const search = host.querySelector('[data-testid="employee-search"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'Persoon 2');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelectorAll('[data-testid^="emp-row-"]')).toHaveLength(1);
    expect(host.querySelector('[data-testid="emp-row-e2"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    remove.mockRestore();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('mobiele kiosk behoudt personeelskaarten zonder loonstroken', async () => {
  const width = window.innerWidth;
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 400 });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Employees embedded />));
    expect(host.querySelector('[data-testid="emp-card-e0"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="emp-ai-toggle-e0"]')).toBeNull();
    expect(host.querySelector('[data-testid="emp-pin-e0"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="emp-edit-e0"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="emp-delete-e0"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-emp-table"]')).toBeNull();
    expect(host.textContent).not.toMatch(/loonstrook/i);
    expect(host.querySelector('[data-testid="salary-payout-open-e0"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('reguliere werknemerspagina toont geen loonstroken', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Employees />));
    expect(host.textContent).not.toMatch(/loonstrook/i);
    expect(host.querySelector('[data-testid="salary-payout-open-e0"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="emp-ai-toggle-e0"]')).toBeNull();
    expect(host.querySelector('[data-testid="emp-pin-e0"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="emp-edit-e0"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="emp-delete-e0"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('desktop toont fout als personeelsgegevens niet kunnen worden geladen', async () => {
  const width = window.innerWidth;
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  mockError = new Error('Laden mislukt');
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Employees embedded />));
    expect(host.querySelector('[role="alert"]').textContent).toContain('Laden mislukt');
    expect(host.querySelector('[data-testid="kiosk-emp-table"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
