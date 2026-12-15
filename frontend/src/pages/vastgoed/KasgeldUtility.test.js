import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { SWRConfig } from 'swr';
import { api } from '../../lib/api';
import { KasgeldEditModal, KasgeldMutationModal, KasgeldPanel, KioskThemeCtx } from './KioskLayout';

jest.mock('react-router-dom', () => ({
  useNavigate: () => jest.fn(), useLocation: () => ({ pathname: '/kiosk' }),
  useParams: () => ({}), Link: ({ children }) => children,
}));
jest.mock('../../components/KasgeldReceipt', () => ({ KasgeldReceiptScreen: () => <div>Opgeslagen</div> }));
jest.mock('../../lib/kiosk-cache', () => ({
  prefetchKioskSelect: jest.fn(), readKioskSelectCache: jest.fn(), fetchKioskSelect: jest.fn(),
  clearKioskSelectCache: jest.fn(), invalidateKioskSelect: jest.fn(),
}));

const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
const originalMatchMedia = window.matchMedia;
beforeEach(() => {
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { randomUUID: () => '820cc141-4bd0-4c33-80b1-e77bb38747a9' } });
  window.matchMedia = () => ({ matches: false, addListener: jest.fn(), removeListener: jest.fn() });
});
afterEach(() => {
  if (originalCrypto) Object.defineProperty(globalThis, 'crypto', originalCrypto);
  else delete globalThis.crypto;
  window.matchMedia = originalMatchMedia;
});

function setValue(input, value) {
  const prototype = input.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, 'value').set.call(input, value);
  input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
}

test.each([
  ['mobile', { ui: true }],
  ['desktop', { desktop: true }],
])('%s cash separates payment methods and retains the month accordion', async (layout, props) => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const now = new Date();
  const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const items = [
    { id: 'm0', source: 'kasgeld', type: 'out', description: 'Uitgave', entry_date: `${currentMonth}-01`, amount: 25, currency: 'SRD' },
    { id: 'p0', source: 'payment', payment_id: 'p1', payment_ref: 'KW-42', method: 'uni5pay_link', type: 'in', description: 'Huur', entry_date: `${currentMonth}-01`, amount: 10, currency: 'SRD' },
    { id: 'unknown', source: 'salary', type: 'out', description: 'Zonder datum', entry_date: 'invalid', amount: 1, currency: 'SRD' },
  ];
  const get = jest.spyOn(api, 'get').mockImplementation((url) => {
    if (url === '/auth/me') return Promise.resolve({ data: { role: 'admin' } });
    if (url === '/kiosk/kasgeld/balance') return Promise.resolve({ data: { SRD: 125, USD: 10, EUR: 5 } });
    if (url === '/kiosk/kasgeld/method-summary') return Promise.resolve({ data: {
      cash: { SRD: 125, USD: 10, EUR: 5 }, bank: { SRD: 50, USD: 0, EUR: 0 },
      registered_total: { SRD: 185, USD: 10, EUR: 5 },
      pin: { SRD: 0, USD: 0, EUR: 0 }, online: { SRD: 10, USD: 0, EUR: 0 },
      unknown: { SRD: 20, USD: 0, EUR: 0 },
      online_details: {
        creditcard: { SRD: 0, USD: 0, EUR: 0 }, ideal: { SRD: 0, USD: 0, EUR: 0 },
        mope: { SRD: 10, USD: 0, EUR: 0 }, uni5pay: { SRD: 0, USD: 0, EUR: 0 },
        stripe: { SRD: 0, USD: 0, EUR: 0 },
      },
    } });
    if (url === '/kasgeld/reconciliation') return Promise.resolve({
      data: { expected_balances: { SRD: 125, USD: 10, EUR: 5 }, counts: [] },
    });
    return Promise.resolve({ data: url === '/kiosk/kasgeld' ? items : [] });
  });
  const host = document.createElement('div');
  const header = document.createElement('header');
  document.body.appendChild(header);
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<KioskThemeCtx.Provider value={{ isAdmin: true }}><KasgeldPanel embedded {...props} cashHeaderTarget={header} /></KioskThemeCtx.Provider>));
    expect(host.querySelector('[data-testid="kasgeld-fx"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="cash-reconciliation"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="cash-reconciliation-start"]')).toBeNull();
    expect(header.querySelector('[data-testid="cash-reconciliation-start"]').disabled).toBe(false);
    expect(header.querySelector('[data-testid="cash-reconciliation-start"]').querySelector('svg')).not.toBeNull();
    expect(header.querySelector('[data-testid="cash-reconciliation-start"]').getAttribute('aria-label')).toContain('Kascontrole');
    expect(header.querySelector('[data-testid="cash-reconciliation-start"]').getAttribute('aria-label')).toContain('Nog niet geteld');
    expect(header.querySelector('[data-testid="cash-reconciliation-indicator"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="cash-reconciliation-status"]')).toBeNull();
    expect(host.querySelector('[data-testid="cash-vault-expected"]')).toBeNull();
    expect(host.querySelector('[data-testid="cash-reconciliation-dialog"]')).toBeNull();
    expect(host.querySelector('[data-testid="cash-change-history-control"]')).toBeNull();
    expect(host.querySelector('[data-testid="cash-registered-total-SRD"]').textContent).toContain('185,00');
    expect(host.querySelector('[data-testid="cash-method-SRD-cash"]')).toBeNull();
    expect(host.querySelector('[data-testid="cash-method-SRD-bank"]')).toBeNull();
    const methodsToggle = host.querySelector('[data-testid="cash-methods-toggle"]');
    expect(host.querySelector('[data-testid="cash-balance-history-control"]')).toBeNull();
    expect(methodsToggle.closest('div').textContent).toContain('Kasgeld per valuta');
    expect(methodsToggle.compareDocumentPosition(host.querySelector('[data-testid="kasgeld-bal-SRD"]')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(methodsToggle.textContent).toContain('Details tonen');
    expect(methodsToggle.getAttribute('aria-label')).toBe('Betaalmethoden tonen');
    expect(methodsToggle.getAttribute('aria-expanded')).toBe('false');
    await act(async () => methodsToggle.click());
    expect(methodsToggle.getAttribute('aria-expanded')).toBe('true');
    expect(methodsToggle.textContent).toContain('Details verbergen');
    expect(methodsToggle.getAttribute('aria-label')).toBe('Betaalmethoden verbergen');
    expect(host.querySelector('[data-testid="cash-method-SRD-cash"]').textContent).toContain('125,00');
    expect(host.querySelector('[data-testid="cash-method-SRD-bank"]').textContent).toContain('50,00');
    expect(host.querySelector('[data-testid="cash-method-SRD-mope"]').textContent).toContain('10,00');
    expect(host.querySelector('[data-testid="cash-method-SRD-unknown"]').textContent).toContain('20,00');
    expect(host.querySelector('[data-testid="cash-method-SRD-pin"]')).toBeNull();
    expect(host.querySelector('[data-testid="cash-method-USD-bank"]')).toBeNull();
    expect(host.querySelector('[data-testid="cash-method-USD-cash"]').textContent).toContain('10,00');
    expect(host.querySelector('[data-testid="kasgeld-bal-EUR"]')).not.toBeNull();
    await act(async () => methodsToggle.click());
    expect(host.querySelector('[data-testid="cash-method-SRD-bank"]')).toBeNull();
    expect(host.querySelector(`[data-testid="kasgeld-month-toggle-${currentMonth}"]`).getAttribute('aria-expanded')).toBe('true');
    expect(host.querySelector('[data-testid="kasgeld-row-m0"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kasgeld-filter-deposit"]')).not.toBeNull();
    await act(async () => header.querySelector('[data-testid="cash-reconciliation-start"]').click());
    expect(host.querySelector('[data-testid="cash-reconciliation-dialog"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="cash-reconciliation-status"]').textContent).toContain('Nog niet geteld');
    await act(async () => host.querySelector('[data-testid="cash-reconciliation-close"]').click());
    expect(host.querySelector('[data-testid="cash-reconciliation-dialog"]')).toBeNull();
    if (layout === 'desktop') {
      expect(host.querySelector('[data-testid="kasgeld-payment-image-p0"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="kasgeld-row-p0"]').textContent).toContain('Online betaling');
      await act(async () => host.querySelector('[data-testid="kasgeld-row-delete-p0"]').click());
      expect(document.querySelector('[data-testid="kasgeld-payment-delete-confirm"]')).not.toBeNull();
      await act(async () => document.querySelector('[data-testid="kasgeld-payment-delete-cancel"]').click());
      await act(async () => setValue(host.querySelector('[data-testid="kasgeld-search"]'), 'KW-42'));
      expect(host.querySelector('[data-testid="kasgeld-row-p0"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="kasgeld-row-m0"]')).toBeNull();
      await act(async () => setValue(host.querySelector('[data-testid="kasgeld-search"]'), 'Online betaling'));
      expect(host.querySelector('[data-testid="kasgeld-row-p0"]')).not.toBeNull();
      await act(async () => setValue(host.querySelector('[data-testid="kasgeld-search"]'), 'Zonder datum'));
      await act(async () => host.querySelector('[data-testid="kasgeld-month-toggle-unknown"]').click());
      expect(host.querySelector('[data-testid="kasgeld-row-unknown"]').textContent).toContain('Datum onbekend');
    } else {
      expect(host.querySelector('[data-testid="kasgeld-payment-image-p0"]')).toBeNull();
      await act(async () => setValue(host.querySelector('[data-testid="kasgeld-search"]'), 'Uitgave'));
      expect(host.querySelector('[data-testid="kasgeld-row-p0"]')).toBeNull();
    }
    await act(async () => window.dispatchEvent(new CustomEvent('kiosk-kasgeld-new')));
    expect(document.querySelector('[data-testid="kasgeld-type-out"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    header.remove();
    get.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('staff can view and submit a cash count without approving or deleting it', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const get = jest.spyOn(api, 'get').mockImplementation((url) => {
    if (url === '/auth/me') return Promise.resolve({ data: { role: 'admin', staff: true } });
    if (url === '/kasgeld/reconciliation') return Promise.resolve({ data: {
      expected_balances: { SRD: 125, USD: 10, EUR: 5 },
      counts: [{ id: 'pending', status: 'pending_approval', counted_balances: {}, differences: {} }],
    } });
    return Promise.resolve({ data: url === '/kiosk/kasgeld' ? [] : {} });
  });
  const post = jest.spyOn(api, 'post').mockResolvedValue({ data: {} });
  const header = document.createElement('header');
  const host = document.createElement('div');
  document.body.append(header, host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<SWRConfig value={{ provider: () => new Map() }}>
      <KioskThemeCtx.Provider value={{ isAdmin: true }}>
        <KasgeldPanel embedded ui cashHeaderTarget={header} />
      </KioskThemeCtx.Provider>
    </SWRConfig>));
    const start = header.querySelector('[data-testid="cash-reconciliation-start"]');
    expect(start.disabled).toBe(false);
    await act(async () => start.click());
    expect(host.querySelector('[data-testid="cash-reconciliation-status"]').textContent).toContain('Wacht op goedkeuring');
    expect(host.querySelector('[data-testid="cash-reconciliation-dialog"]').textContent).toContain('Alleen een beheerder');
    expect(host.querySelector('[data-testid="cash-reconciliation-approve-pending"]')).toBeNull();
    expect(host.querySelector('[data-testid="cash-reconciliation-delete-pending"]')).toBeNull();
    await act(async () => {
      setValue(host.querySelector('[data-testid="cash-reconciliation-count-SRD"]'), '120');
      setValue(host.querySelector('[data-testid="cash-reconciliation-count-USD"]'), '10');
      setValue(host.querySelector('[data-testid="cash-reconciliation-count-EUR"]'), '5');
      setValue(host.querySelector('[data-testid="cash-reconciliation-note"]'), 'Kluis geteld');
    });
    await act(async () => host.querySelector('[data-testid="cash-reconciliation-form"]').requestSubmit());
    expect(post).toHaveBeenCalledWith('/kasgeld/reconciliation', expect.objectContaining({
      counted_balances: { SRD: 120, USD: 10, EUR: 5 }, note: 'Kluis geteld',
    }));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    header.remove();
    get.mockRestore();
    post.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('utility cash requires the exact total and retries with the same request id', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { count: 2, total_cents: '425' } });
  const post = jest.spyOn(api, 'post').mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ data: { id: 'entry', type: 'out', amount: 4.25, currency: 'SRD' } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const element = (id) => document.querySelector(`[data-testid="${id}"]`);
  const click = async (id) => act(async () => element(id).click());
  try {
    await act(async () => root.render(<KasgeldMutationModal onClose={() => {}} onSaved={() => {}} />));
    await click('kasgeld-type-out');
    await click('kasgeld-npad-key-4');
    await click('kasgeld-next-btn');
    const categories = [...element('kasgeld-input-cat').options].map((option) => option.textContent);
    expect(categories).toEqual(['Onderhoud & reparaties', 'Nutsvoorzieningen', 'Schoonmaak & terreinonderhoud', 'Beheer & administratie', 'Overige kosten']);
    await act(async () => {
      setValue(element('kasgeld-input-desc'), 'Nutsrekeningen');
      setValue(element('kasgeld-input-cat'), 'nutsvoorzieningen');
    });
    expect(element('kasgeld-utility-total').textContent).toContain('2 openstaand · SRD 4,25');
    await click('kasgeld-save');
    expect(post).not.toHaveBeenCalled();
    expect(element('kasgeld-err').textContent).toContain('exact');
    await click('kasgeld-back-btn');
    await click('kasgeld-npad-key-dot');
    await click('kasgeld-npad-key-2');
    await click('kasgeld-npad-key-5');
    await click('kasgeld-next-btn');
    await click('kasgeld-save');
    expect(element('kasgeld-err').textContent).toContain('Geen antwoord ontvangen');
    await click('kasgeld-save');
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[0][1].request_id).toBe(post.mock.calls[1][1].request_id);
    expect(post.mock.calls[0][1]).toMatchObject({ type: 'out', currency: 'SRD', amount: 4.25, category: 'nutsvoorzieningen' });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    post.mockRestore();
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
});

test('editing a historical expense retains its original category', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const put = jest.spyOn(api, 'put').mockResolvedValue({});
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<KasgeldEditModal entry={{
      id: 'old', type: 'out', amount: 1, currency: 'SRD', category: 'bankkosten', description: 'Oud',
    }} onClose={() => {}} onSaved={() => {}} />));
    const select = document.querySelector('[data-testid="kasgeld-edit-cat"]');
    expect(select.value).toBe('bankkosten');
    await act(async () => document.querySelector('[data-testid="kasgeld-edit-save"]').click());
    expect(put).toHaveBeenCalledWith('/kasgeld/old', expect.objectContaining({ category: 'bankkosten' }));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    put.mockRestore();
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
});

test('utility cash rejects other currencies and an empty bill list', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { count: 0, total_cents: '0' } });
  const post = jest.spyOn(api, 'post');
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const element = (id) => document.querySelector(`[data-testid="${id}"]`);
  const click = async (id) => act(async () => element(id).click());
  try {
    await act(async () => root.render(<KasgeldMutationModal onClose={() => {}} onSaved={() => {}} />));
    await click('kasgeld-type-out');
    await click('kasgeld-cur-USD');
    await click('kasgeld-npad-key-4');
    await click('kasgeld-next-btn');
    await act(async () => {
      setValue(element('kasgeld-input-desc'), 'Nuts');
      setValue(element('kasgeld-input-cat'), 'nutsvoorzieningen');
    });
    await click('kasgeld-save');
    expect(element('kasgeld-err').textContent).toContain('alleen in SRD');
    await click('kasgeld-back-btn');
    await click('kasgeld-cur-SRD');
    await click('kasgeld-next-btn');
    await click('kasgeld-save');
    expect(element('kasgeld-err').textContent).toContain('geen openstaande');
    expect(post).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    post.mockRestore();
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
});

test('linked cash entries cannot change financial fields while editing', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<KasgeldEditModal entry={{
      id: 'linked', type: 'out', amount: 4, currency: 'SRD', category: 'nutsvoorzieningen',
      description: 'Nuts', utility_linked: true,
    }} onClose={() => {}} onSaved={() => {}} />));
    for (const id of ['kasgeld-edit-amount', 'kasgeld-edit-currency', 'kasgeld-edit-cat', 'kasgeld-edit-type-in']) {
      expect(document.querySelector(`[data-testid="${id}"]`).disabled).toBe(true);
    }
    expect(document.querySelector('[data-testid="kasgeld-edit-desc"]').disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
});
