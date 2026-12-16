import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../lib/api';
import { ModalHostContext } from './KeyboardSafeModal';
import { TenantMoveOutModal } from './TenantMoveOut';

Object.defineProperty(globalThis, 'crypto', { value: require('crypto').webcrypto, configurable: true });

jest.mock('../lib/api', () => ({
  api: { get: jest.fn(), post: jest.fn() },
  formatError: (error) => error.message,
  fmtMoney: (amount, currency) => `${currency} ${Number(amount).toFixed(2)}`,
}));
jest.mock('../lib/use-visual-viewport-position', () => () => {});
jest.mock('../lib/kiosk-payment-methods', () => ({
  useKioskPaymentMethods: () => ({ methods: [{ v: 'contant', l: 'Contant' }], loading: false, error: null }),
}));
jest.mock('./PrintChoiceMenu', () => ({ PrintChoiceMenu: () => null }));
jest.mock('./KasgeldReceipt', () => ({
  DepositReceiptScreen: ({ onDone }) => <button onClick={onDone}>Bon sluiten</button>,
}));
jest.mock('../pages/vastgoed/admin/Deposits', () => ({
  DamageRows: () => null,
  SumRow: ({ label, value }) => <p>{label}: {value}</p>,
}));

const tenant = { id: 'tenant-1', name: 'Voorbeeldhuurder', apartment_number: 'A1', currency: 'SRD' };

beforeEach(() => {
  jest.clearAllMocks();
  api.get.mockResolvedValue({ data: { deposit_amount: 100, currency: 'SRD', arrears_items: [] } });
  api.post.mockImplementation((url) => {
    if (url.endsWith('/move-out')) return Promise.resolve({ data: { deposit: { id: 'deposit-1', amount_due: 30, currency: 'SRD' } } });
    if (url.endsWith('/settle-debt')) return Promise.resolve({ data: { payment_id: 'payment-1', amount: 30, currency: 'SRD' } });
    return Promise.reject(new Error('Onverwachte aanvraag'));
  });
});

test('uitgang en vervolgstappen blijven boven de borgpagina als popup', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const modalHost = document.createElement('div');
  document.body.append(host, modalHost);
  const root = createRoot(host);
  const onDone = jest.fn();
  const find = (id) => document.querySelector(`[data-testid="${id}"]`);
  const click = async (id) => act(async () => find(id).click());
  try {
    await act(async () => root.render(<ModalHostContext.Provider value={modalHost}>
      <TenantMoveOutModal tenant={tenant} onClose={() => {}} onDone={onDone} portalToBody />
    </ModalHostContext.Provider>));
    expect(find('moveout-modal').parentElement).toBe(document.body);
    expect(modalHost.querySelector('[data-testid="moveout-modal"]')).toBeNull();
    expect(find('moveout-next').disabled).toBe(false);
    expect(api.post).not.toHaveBeenCalled();
    await click('moveout-next');
    expect(find('moveout-confirm')).not.toBeNull();
    expect(api.post).not.toHaveBeenCalled();
    await click('moveout-submit');
    expect(find('moveout-receipt-modal').parentElement).toBe(document.body);
    await click('moveout-collect-debt');
    expect(find('settle-debt-modal').parentElement).toBe(document.body);
    await click('settle-debt-confirm');
    expect(find('settle-debt-receipt').parentElement).toBe(document.body);
    await click('settle-debt-done');
    expect(onDone).toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    modalHost.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('zonder desktopoptie blijft de uitgang in de bestaande host', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const modalHost = document.createElement('div');
  document.body.append(host, modalHost);
  const root = createRoot(host);
  const onClose = jest.fn();
  try {
    await act(async () => root.render(<ModalHostContext.Provider value={modalHost}>
      <TenantMoveOutModal tenant={tenant} onClose={onClose} onDone={() => {}} />
    </ModalHostContext.Provider>));
    expect(modalHost.querySelector('[data-testid="moveout-modal"]')).not.toBeNull();
    await act(async () => modalHost.querySelector('[data-testid="moveout-close"]').click());
    expect(onClose).toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    modalHost.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
