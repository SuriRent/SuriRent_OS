import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../../../lib/api';
import { KioskAdminPopup } from '../../../components/KioskAdminPopup';
import { ModalHostContext } from '../../../components/KeyboardSafeModal';
import Employees from './Employees';
import { PayoutHistory } from '../../../components/EmployeePayout';

const mockRefetch = jest.fn().mockResolvedValue(undefined);
let mockEmployees;
let mockError;
let mockPayroll;
let originalMatchMedia;
jest.mock('../../../lib/swr', () => ({
  useApiSWR: (url) => ({ data: url === '/employees' ? mockEmployees : mockPayroll, error: url === '/employees' ? mockError : null, mutate: mockRefetch }),
}));

beforeEach(() => {
  originalMatchMedia = window.matchMedia;
  window.matchMedia = () => ({ matches: true });
  mockEmployees = Array.from({ length: 9 }, (_, i) => ({
    id: `e${i}`, name: i === 1 ? 'Persoon 0' : `Persoon ${i}`, role: 'Beheer', app_role: 'admin',
    phone: '12345', email: 'test@example.com', monthly_salary: 1000, currency: 'SRD', active: true,
  }));
  mockError = null;
  mockPayroll = { periods: [], cash_enabled: false };
  localStorage.clear();
});

afterEach(() => {
  window.matchMedia = originalMatchMedia;
});

test.each([400, 1280])('salarismaand en werknemers zoeken blijven werken bij breedte %i', async (width) => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const originalWidth = window.innerWidth;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Employees embedded />));
    const period = host.querySelector('[data-testid="salary-period"]');
    const initialPeriod = period.textContent;
    await act(async () => host.querySelector('[aria-label="Volgende salarismaand"]').click());
    expect(period.textContent).not.toBe(initialPeriod);
    await act(async () => host.querySelector('[aria-label="Vorige salarismaand"]').click());
    expect(period.textContent).toBe(initialPeriod);

    const search = host.querySelector('[data-testid="employee-search"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'Persoon 2');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelectorAll('[data-testid^="emp-card-"]')).toHaveLength(1);
    await act(async () => host.querySelector('[aria-label="Zoekopdracht wissen"]').click());
    expect(host.querySelectorAll('[data-testid^="emp-card-"]').length).toBeGreaterThan(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('nieuwe werknemer opent op desktop boven de personeelslijst', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const width = window.innerWidth;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const post = jest.spyOn(api, 'post').mockResolvedValue({ data: { id: 'new-employee' } });
  try {
    await act(async () => root.render(<ModalHostContext.Provider value={host}><Employees embedded /></ModalHostContext.Provider>));
    await act(async () => host.querySelector('[data-testid="emp-new-btn"]').click());
    const popup = document.querySelector('[data-testid="employee-modal"]');
    expect(popup.parentElement).toBe(document.body);
    expect(host.querySelector('[data-testid="employee-modal"]')).toBeNull();
    expect(host.querySelector('[data-testid="emp-card-e0"]')).not.toBeNull();
    expect(popup.querySelector('[data-testid="emp-save"]').disabled).toBe(true);
    const setInput = async (id, value) => act(async () => {
      const input = popup.querySelector(`[data-testid="${id}"]`);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await setInput('emp-name', 'Test werknemer');
    await act(async () => popup.querySelector('[data-testid="emp-save"]').click());
    expect(popup.textContent).toContain('PIN is verplicht');
    expect(post).not.toHaveBeenCalled();
    await setInput('emp-pin', '1234');
    await act(async () => popup.querySelector('[data-testid="emp-approle-kiosk"]').click());
    await act(async () => popup.querySelector('[data-testid="emp-save"]').click());
    expect(post).toHaveBeenCalledWith('/employees', expect.objectContaining({ name: 'Test werknemer', pin: '1234', app_role: 'kiosk' }));
    expect(document.querySelector('[data-testid="employee-modal"]')).toBeNull();
    expect(mockRefetch).toHaveBeenCalled();
    await act(async () => host.querySelector('[data-testid="emp-new-btn"]').click());
    await act(async () => document.querySelector('[data-testid="employee-modal"] [aria-label="Sluiten"]').click());
    expect(document.querySelector('[data-testid="employee-modal"]')).toBeNull();
    expect(host.querySelector('[data-testid="emp-card-e0"]')).not.toBeNull();
    await act(async () => host.querySelector('[data-testid="emp-edit-e0"]').click());
    expect(host.querySelector('[data-testid="employee-modal"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    post.mockRestore();
    host.remove();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('mobiel behoudt het ingebedde formulier voor een nieuwe werknemer', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const width = window.innerWidth;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 400 });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ModalHostContext.Provider value={host}><Employees embedded /></ModalHostContext.Provider>));
    await act(async () => window.dispatchEvent(new Event('kiosk-emp-new')));
    expect(host.querySelector('[data-testid="employee-modal"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('salarisbon via WhatsApp wordt niet als aangeboden SMS getoond', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<PayoutHistory period={{ currency: 'SRD', payouts: [{
      id: 'payout', amount: 100, created_at: '2026-03-01', delivery: {
        sms: { status: 'whatsapp_accepted' }, print: { status: 'unavailable' },
      },
    }] }} onReverse={jest.fn()} />));
    expect(host.textContent).toContain('WhatsApp aangeboden na mislukte SMS');
    expect(host.textContent).not.toContain('SMS aangeboden');
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('uitbetaling opent als aparte popup boven de personeelslijst', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const width = window.innerWidth;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ModalHostContext.Provider value={host}><Employees embedded /></ModalHostContext.Provider>));
    await act(async () => host.querySelector('[data-testid="salary-payout-open-e0"]').click());
    const popup = document.querySelector('[data-testid="salary-payout-modal"]');
    expect(popup.parentElement).toBe(document.body);
    expect(host.querySelector('[data-testid="salary-payout-modal"]')).toBeNull();
    expect(popup.textContent).toContain('Voer het uitbetalingsbedrag in');
    expect(popup.firstElementChild.className).toContain('items-end');
    for (const key of ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'dot', '0', 'back']) {
      expect(popup.querySelector(`[data-testid="salary-payout-npad-key-${key}"]`)).not.toBeNull();
    }
    await act(async () => popup.querySelector('[aria-label="Sluiten"]').click());
    expect(document.querySelector('[data-testid="salary-payout-modal"]')).toBeNull();
    expect(host.querySelector('[data-testid="emp-card-e0"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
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
    const key = async (value) => act(async () => document.body.querySelector(`[data-testid="salary-payout-npad-key-${value}"]`).click());
    await key('2'); await key('5'); await key('0'); await key('dot'); await key('7'); await key('3'); await key('4');
    expect(document.body.querySelector('[data-testid="salary-payout-amount-display"]').textContent).toContain('250.73');
    await key('back');
    expect(document.body.querySelector('[data-testid="salary-payout-amount-display"]').textContent).toContain('250.7');
    await act(async () => document.body.querySelector('[data-testid="salary-payout-save"]').click());
    expect(document.body.textContent).toContain('Netwerkfout');
    const first = post.mock.calls[0][1];
    expect(first.amount).toBe('250.7');
    await act(async () => document.body.querySelector('[aria-label="Sluiten"]').click());
    await act(async () => host.querySelector('[data-testid="salary-payout-open-e0"]').click());
    expect(document.body.querySelector('[data-testid="salary-payout-npad-key-2"]').disabled).toBe(true);
    await act(async () => document.body.querySelector('[data-testid="salary-payout-save"]').click());
    expect(post.mock.calls[1][1]).toEqual(first);
    expect(document.body.textContent).toContain('eerdere poging blijft onbevestigd');
    expect(document.body.querySelector('[data-testid="salary-payout-npad-key-2"]').disabled).toBe(true);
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

test('kioskuitbetaling weigert bedragen boven het openstaande salaris', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const post = jest.spyOn(api, 'post');
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    mockPayroll.periods = [{ id: 'period-e0', employee_id: 'e0', salary: 1000, paid: 250, remaining: 750, currency: 'SRD', payouts: [] }];
    await act(async () => root.render(<Employees embedded />));
    await act(async () => host.querySelector('[data-testid="salary-payout-open-e0"]').click());
    for (const digit of ['7', '5', '1']) {
      await act(async () => document.body.querySelector(`[data-testid="salary-payout-npad-key-${digit}"]`).click());
    }
    await act(async () => document.body.querySelector('[data-testid="salary-payout-save"]').click());
    expect(document.body.querySelector('[role="alert"]').textContent).toContain('niet hoger dan het openstaande salaris');
    expect(post).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    post.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each([
  [{ sms: { status: 'accepted' }, print: { status: 'queued' } }, 'SMS met bon aangeboden', 'afdrukken is nog niet bevestigd'],
  [{ sms: { status: 'unavailable' }, print: { status: 'unavailable' } }, 'SMS niet verzonden', 'Geen actieve kioskprinter'],
])('toont de status van salarisbon en printopdracht', async (delivery, smsText, printText) => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { randomUUID: () => '12345678-1234-4234-8234-123456789abc' } });
  const post = jest.spyOn(api, 'post').mockResolvedValue({ data: { payouts: [{ id: '12345678-1234-4234-8234-123456789abc', delivery }] } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Employees embedded />));
    await act(async () => host.querySelector('[data-testid="salary-payout-open-e0"]').click());
    await act(async () => document.body.querySelector('[data-testid="salary-payout-npad-key-1"]').click());
    await act(async () => document.body.querySelector('[data-testid="salary-payout-save"]').click());
    const result = document.body.querySelector('[data-testid="salary-payout-delivery"]');
    expect(result.textContent).toContain(smsText);
    expect(result.textContent).toContain(printText);
    expect(document.body.querySelector('[data-testid="salary-payout-save"]')).toBeNull();
    expect(localStorage.length).toBe(0);
    await act(async () => [...document.querySelectorAll('[data-testid="salary-payout-modal"] button')].find((button) => button.textContent === 'Klaar').click());
    expect(document.body.querySelector('[data-testid="salary-payout-modal"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    post.mockRestore();
    if (cryptoDescriptor) Object.defineProperty(globalThis, 'crypto', cryptoDescriptor);
    else delete globalThis.crypto;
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
    expect(host.querySelectorAll('[data-testid^="emp-card-"]')).toHaveLength(8);
    await act(async () => host.querySelector('[aria-label="Pagina 2"]').click());
    expect(host.querySelectorAll('[data-testid^="emp-card-"]')).toHaveLength(1);
    await act(async () => host.querySelector('[aria-label="Pagina 1"]').click());
    expect(host.textContent).not.toMatch(/loonstrook/i);
    const row = host.querySelector('[data-testid="emp-card-e0"]');
    expect([...row.querySelectorAll('button')].map((button) => button.dataset.testid)).toEqual([
      'salary-payout-open-e0', 'emp-pin-e0', 'emp-edit-e0', 'emp-delete-e0',
    ]);
    expect(host.querySelector('[data-testid="emp-open-e0"]')).toBeNull();
    await click('salary-payout-open-e0');
    await act(async () => document.body.querySelector('[data-testid="salary-payout-history"]').click());
    expect(document.body.querySelector('[data-testid="salary-payout-payout-e0"]').textContent).toContain('250');
    await act(async () => document.body.querySelector('[data-testid="salary-reverse-payout-e0"]').click());
    expect(document.body.querySelector('[data-testid="salary-reverse-confirm"]')).not.toBeNull();
    await act(async () => [...document.querySelectorAll('[data-testid="salary-payout-modal"] button')].find((button) => button.textContent === 'Terug').click());
    expect(document.body.querySelector('[data-testid="salary-payout-npad-grid"]')).not.toBeNull();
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
    expect(host.querySelectorAll('[data-testid^="emp-card-"]')).toHaveLength(1);
    expect(host.querySelector('[data-testid="emp-card-e2"]')).not.toBeNull();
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
