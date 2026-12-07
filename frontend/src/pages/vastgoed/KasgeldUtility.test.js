import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../../lib/api';
import { KasgeldEditModal, KasgeldMutationModal } from './KioskLayout';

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
