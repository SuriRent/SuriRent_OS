import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../../../lib/api';
import { KioskAdminPopup } from '../../../components/KioskAdminPopup';
import * as embedConfirm from '../../../components/EmbedConfirm';
import Payments, { ApprovePaymentSheet } from './Payments';

const mockRefetch = jest.fn().mockResolvedValue(undefined);
let mockPagedItems = [];
let mockReviewData = { items: [] };
let mockReviewError = null;
let mockUser = { role: 'admin' };
const mockPending = [{ id: 'pending', tenant_id: 'p', tenant_name: 'Bo', receipt_number: 'KW-P', amount: 25, currency: 'SRD' }];
jest.mock('../../../lib/use-paged-list', () => ({
  usePagedList: () => ({ items: mockPagedItems, summary: {}, loading: false, refetch: mockRefetch, hasMore: false, loadMore: jest.fn() }),
  useDebounced: (value) => value,
  LoadMoreSentinel: () => null,
}));
jest.mock('../../../lib/swr', () => ({
  useApiSWR: (url) => ({
    data: url.includes('review-needed') ? mockReviewData : url.includes('pending_approval') ? mockPending : [],
    error: url.includes('review-needed') ? mockReviewError : null,
    mutate: mockRefetch,
  }),
}));
jest.mock('../../../lib/admin-events', () => ({ useAdminEvents: () => {} }));
jest.mock('../../../lib/auth', () => ({ useAuth: () => ({ user: mockUser }) }));
jest.mock('../../../lib/deep-link', () => ({ useDeepLink: () => {} }));
jest.mock('../../../lib/tap-sounds', () => ({ playSwoosh: jest.fn(), playApproveConfirm: jest.fn(), playErrorBuzz: jest.fn() }));
jest.mock('../../../components/SignaturePad', () => () => null);
jest.mock('../../../components/KioskReceiptImageButton', () => ({
  KioskReceiptImageButton: ({ children, testId }) => <button data-testid={testId}>{children}</button>,
}));
jest.mock('../../../components/EmailDialog', () => ({ SendDialog: () => <div>Verstuur kwitantie</div> }));
jest.mock('../../../components/KioskFx', () => ({
  KioskFxCtx: require('react').createContext(false),
  TenantPhoto: ({ tenantId, name }) => <span data-testid="tenant-photo" data-tenant-id={tenantId}>{name}</span>,
  FxEmpty: ({ text }) => <p>{text}</p>,
  FxRow: ({ testId, onClick, title, sub, status, tenantId }) => <button data-testid={testId} onClick={onClick}>
    {tenantId && <span data-testid="tenant-photo" data-tenant-id={tenantId} />}{title} {sub} {status}
  </button>,
}));
jest.mock('../../../components/KeyboardSafeModal', () => {
  const Modal = ({ children, testId, portalToBody }) => <div data-testid={testId} data-portal-to-body={String(!!portalToBody)}>{children}</div>;
  Modal.Header = ({ children }) => <div>{children}</div>;
  Modal.Body = ({ children }) => <div>{children}</div>;
  Modal.Footer = ({ children }) => <div>{children}</div>;
  return Modal;
});

const payments = [
  { id: 'a', tenant_id: 'ada', tenant_name: 'Ada', apartment_number: 'A1', receipt_number: 'KW-101', amount: 100, currency: 'SRD', status: 'approved', method: 'contant', paid_at: '2026-12-05T12:00:00Z' },
  { id: 'b', tenant_id: 'ada', tenant_name: 'Ada', apartment_number: 'A1', receipt_number: 'KW-102', amount: 50, currency: 'SRD', status: 'approved', method: 'bank', paid_at: '2026-12-04T12:00:00Z' },
  { id: 'c', tenant_id: 'bo', tenant_name: 'Bo', apartment_number: 'B1', receipt_number: 'KW-103', amount: 30, currency: 'USD', status: 'rejected', method: 'bank', paid_at: '2026-12-03T12:00:00Z' },
];

test.each([['pin', true], ['contant', false]])('approval warns about unconfirmed PIN only (method=%s)', async (method, warning) => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ApprovePaymentSheet
      payment={{ id: 'pending', tenant_name: 'Bo', amount: 25, currency: 'SRD', method,
        pos_terminal_operation_id: method === 'pin' ? 'txn-123' : undefined,
        note: method === 'pin' ? 'Terminalmelding is niet onafhankelijk geverifieerd.' : undefined }}
      onCancel={() => {}} onApproved={() => {}} />));
    const alert = host.querySelector('[data-testid="approve-pin-warning"]');
    expect(Boolean(alert)).toBe(warning);
    if (warning) {
      expect(alert.textContent).toContain('geen betaalbevestiging');
      expect(alert.textContent).toContain('voordat u goedkeurt');
      expect(host.querySelector('[data-testid="approve-payment-note"]').textContent)
        .toContain('niet onafhankelijk geverifieerd');
      expect(host.textContent).toContain('txn-123');
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each([400, 1280])('unapproved PIN has no receipt actions in payment details at width %i', async (width) => {
  const previousWidth = window.innerWidth;
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  const pin = { ...payments[0], id: 'pin', method: 'pin', status: 'pending_approval' };
  mockPagedItems = [pin];
  const get = jest.spyOn(api, 'get').mockImplementation((url) => Promise.resolve({
    data: url === '/payments/paged' ? { items: [pin], has_more: false } : [],
  }));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Payments embedded />));
    await act(async () => host.querySelector('[data-testid="payment-row-pin"]').click());
    const actionsTab = host.querySelector('[data-testid="payment-detail-tab-acties"]');
    if (actionsTab) await act(async () => actionsTab.click());
    expect(host.querySelector('[data-testid="payment-pin-receipt-unavailable"]').textContent).toContain('geen goedgekeurde betaling');
    expect(host.querySelector('[data-testid="payment-image-pin"]')).toBeNull();
    expect(host.querySelector('[data-testid="payment-email-pin"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    mockPagedItems = [];
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: previousWidth });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('mobile payment list does not offer a receipt for an unapproved PIN', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  mockPagedItems = [{ ...payments[0], id: 'pin', method: 'pin', status: 'pending_approval', paid_at: new Date().toISOString() }];
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: [] });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Payments />));
    await act(async () => host.querySelector('[data-testid="mp-row-pin"] button').click());
    expect(host.querySelector('[data-testid="mp-detail-pin"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="mp-image-pin"]')).toBeNull();
    expect(host.querySelector('[data-testid="mp-email-pin"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    mockPagedItems = [];
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each([[1280, 'true'], [400, 'false']])(
  'new payment uses the desktop popup only at width %i and keeps invoice details',
  async (width, popup) => {
    const previousWidth = window.innerWidth;
    const previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    const get = jest.spyOn(api, 'get').mockImplementation((url) => Promise.resolve({
      data: url === '/payments/paged' ? { items: [], has_more: false } : [],
    }));
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<Payments embedded />));
      if (width >= 768) {
        await act(async () => host.querySelector('[data-testid="kiosk-pay-new"]').click());
        expect(host.querySelector('[data-testid="payment-modal"]').dataset.portalToBody).toBe(popup);
        await act(async () => host.querySelector('[data-testid="payment-modal"] button').click());
      }
      await act(async () => window.dispatchEvent(new CustomEvent('quick-pay-open', { detail: {
        invoice: { tenant_id: 'ada', amount: 125, invoice_number: 'INV-1', period_month: 1, period_year: 2026 },
      } })));
      const modal = host.querySelector('[data-testid="payment-modal"]');
      expect(modal.dataset.portalToBody).toBe(popup);
      expect(modal.querySelector('[data-testid="pay-amount"]').textContent).toBe('125');
      await act(async () => modal.querySelector('button').click());
      expect(host.querySelector('[data-testid="payment-modal"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      get.mockRestore();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: previousWidth });
      globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
    }
  },
);

test('desktop toont iedere betaling en opent direct de mobiele details met acties', async () => {
  const width = window.innerWidth;
  const actEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  const get = jest.spyOn(api, 'get').mockImplementation((url, options) => {
    if (url !== '/payments/paged') return Promise.resolve({ data: [] });
    const offset = options.params.offset;
    return Promise.resolve({ data: offset === 0
      ? { items: payments.slice(0, 1), has_more: true }
      : { items: payments.slice(1), has_more: false } });
  });
  const onClose = jest.fn();
  const Shell = ({ children, headerAction }) => (
    <div><header>{headerAction || <button onClick={onClose}>Sluiten</button>}</header>{children}</div>
  );
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const click = async (id) => act(async () => host.querySelector(`[data-testid="${id}"]`).click());
  try {
    await act(async () => { root.render(<KioskAdminPopup id="betalingen" Shell={Shell} onClose={onClose} />); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    expect(host.querySelector('[data-testid="online-rent-payments"] details').open).toBe(false);
    expect(get).toHaveBeenCalledWith('/payments/paged', expect.objectContaining({ params: expect.objectContaining({ offset: 1, limit: 100, q: '' }) }));
    expect(host.querySelectorAll('[data-testid^="payment-row-"]')).toHaveLength(3);
    expect(host.querySelector('[data-testid="payment-row-a"] [data-testid="tenant-photo"]').dataset.tenantId).toBe('ada');
    expect(host.querySelector('[data-testid="payment-row-c"]').textContent).toContain('Afgekeurd');
    expect(host.querySelector('[data-testid="pending-approve-pending"]')).not.toBeNull();
    await click('pending-approve-pending');
    expect(host.querySelector('[data-testid="approve-modal"]')).not.toBeNull();
    await act(async () => host.querySelector('[data-testid="approve-modal"] button').click());
    const search = host.querySelector('[data-testid="payment-search"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'KW-102');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelectorAll('[data-testid^="payment-row-"]')).toHaveLength(1);
    expect(host.querySelector('[data-testid="payment-row-b"]').textContent).toContain('KW-102');
    await click('payment-row-b');
    expect(host.querySelector('[data-testid="payment-detail-page-b"]')).not.toBeNull();
    expect(host.querySelector('header [data-testid="kiosk-pay-detail-back"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="payment-detail-tab-acties"]')).toBeNull();
    await click('kiosk-pay-detail-back');
    expect(host.querySelector('[data-testid="payment-row-b"]')).not.toBeNull();
    await click('payment-row-b');
    expect(host.querySelector('[data-testid="payment-image-b"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="payment-email-b"]')).not.toBeNull();
    await click('payment-delete-b');
    expect(host.querySelector('[data-testid="payment-delete-modal"]')).not.toBeNull();
    await click('payment-delete-cancel');
    expect(host.querySelector('[data-testid="kiosk-pay-table"]')).not.toBeNull();
    expect(host.querySelector('header').textContent).toContain('Sluiten');
    expect(onClose).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
  }
});

test('mobile embedded payments keep their existing payment list', async () => {
  const width = window.innerWidth;
  const actEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 400 });
  mockPagedItems = [payments[0]];
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: [] });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<Payments embedded />); });
    expect(host.querySelector('[data-testid="payment-row-a"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-pay-table"]')).toBeNull();
    expect(get).not.toHaveBeenCalledWith('/payments/paged', expect.anything());
    await act(async () => host.querySelector('[data-testid="payment-row-a"]').click());
    expect(host.querySelector('[data-testid="payment-detail-back"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    mockPagedItems = [];
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
  }
});

test('payments requiring allocation review are not shown as received', async () => {
  const width = window.innerWidth;
  const actEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 400 });
  mockPagedItems = [{ ...payments[0], status: 'allocation_review' }];
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: [] });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<Payments embedded />); });
    expect(host.querySelector('[data-testid="payment-row-a"]').textContent).toContain('Controle nodig');
    await act(async () => host.querySelector('[data-testid="payment-row-a"]').click());
    expect(host.querySelector('[data-testid="payment-detail-page-a"]').textContent).toContain('Controle nodig');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    mockPagedItems = [];
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
  }
});

test('shows financial review items and reports an unavailable review overview', async () => {
  const width = window.innerWidth;
  const actEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 400 });
  mockReviewData = { items: [{
    id: 'review', kind: 'betaallink', reference: 'checkout-1', reason: 'Controle nodig.',
    provider_reference: 'provider-1', method: 'mope', amount_cents: 10000, currency: 'SRD',
  }, {
    id: 'duplicate', kind: 'betaling', reference: 'B124', reason: 'Mogelijke dubbele online ontvangst.',
    duplicate_receipt_amount: 20, currency: 'SRD',
  }, {
    id: 'attempt', kind: 'online-betaalpoging', reference: 'Online betaalpoging',
    reason: 'De ontvangen betaling is nog niet volledig in de administratie geboekt.',
    provider_reference: 'attempt-ref', provider_transaction_id: 'pi-paid', method: 'creditcard',
    amount_cents: 10000, recorded_amount_cents: 4000, currency: 'SRD',
  }] };
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: [] });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<Payments embedded />); });
    const notice = host.querySelector('[data-testid="payment-review-notice"]');
    expect(notice.textContent).toContain('checkout-1');
    expect(notice.textContent).not.toContain('Betaal niet opnieuw');
    expect(notice.textContent).toContain('provider-1');
    expect(notice.textContent).toContain('Providertransactie: pi-paid');
    expect(notice.textContent).toContain('Nog niet geboekt:');
    expect(notice.textContent).toContain('Mogelijk terug te betalen');
    expect(notice.textContent).toContain('20');
    const guidance = notice.querySelector('[data-testid="duplicate-receipt-guidance"]');
    expect(guidance.textContent).toContain('niet als beschikbaar tegoed');
    expect(guidance.textContent).toContain('bewijst niet dat terugbetaling nodig is');
    expect(guidance.textContent).toContain('betaalt niet automatisch terug');
    expect(notice.textContent).toContain('betalingshistorie');
    expect(notice.textContent).toContain('Geef geen reservering vrij');
    mockReviewError = new Error('offline');
    await act(async () => { root.render(<Payments embedded />); });
    expect(host.querySelector('[data-testid="payment-review-error"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    mockReviewData = { items: [] };
    mockReviewError = null;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
  }
});

test('administrator confirms a manually completed duplicate refund', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  mockReviewData = { items: [{
    id: 'duplicate', kind: 'betaling', reference: 'B124', reason: 'Controle nodig.',
    duplicate_receipt_amount: 20, currency: 'SRD',
  }] };
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { items: [], has_more: false } });
  const post = jest.spyOn(api, 'post').mockResolvedValue({ data: { ok: true } });
  const confirm = jest.spyOn(embedConfirm, 'hostConfirm').mockResolvedValue(true);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Payments embedded />));
    const button = [...host.querySelectorAll('button')].find((item) => item.textContent.includes('Handmatige terugbetaling bevestigen'));
    await act(async () => button.click());
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('SuriRent voert geen terugbetaling uit'));
    expect(post).toHaveBeenCalledWith('/payments/duplicate/confirm-duplicate-refund', { amount: 20, currency: 'SRD' });
    expect(mockRefetch).toHaveBeenCalled();
    mockUser = { role: 'admin', staff: true };
    await act(async () => root.render(<Payments embedded />));
    expect(host.textContent).not.toContain('Handmatige terugbetaling bevestigen');
  } finally {
    mockUser = { role: 'admin' };
    mockReviewData = { items: [] };
    await act(async () => root.unmount());
    host.remove();
    confirm.mockRestore();
    get.mockRestore();
    post.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each([
  ['desktop', 1280, { embedded: true }],
  ['kiosk', 400, { kioskLayout: true }],
])('shows financial review warnings in %s layout', async (_label, width, props) => {
  const previousWidth = window.innerWidth;
  const actEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  mockReviewData = { items: [
    { id: 'check-1', kind: 'betaallink', reference: 'checkout-1', reason: 'Controle nodig.' },
    ...['uni5pay', 'mope', 'stripe', '__proto__'].map((provider) => ({
      id: `online-${provider}`, kind: 'online-huurbetaling', reference: 'Huurder', reason: 'Controle nodig.', provider,
    })),
  ] };
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { items: [], has_more: false } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<Payments {...props} />); });
    const notice = host.querySelector('[data-testid="payment-review-notice"]');
    expect(notice.textContent).toContain('checkout-1');
    expect(notice.textContent).toContain('Betaalprovider volgens aanvraag: Uni5Pay');
    expect(notice.textContent).toContain('Betaalprovider volgens aanvraag: Mopé');
    expect(notice.textContent).toContain('Betaalprovider volgens aanvraag: Stripe');
    expect(notice.textContent).toContain('Betaalprovider volgens aanvraag: Onbekend');
    expect(notice.textContent).toContain('Dit bevestigt niet dat een betaling is gestart of ontvangen');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    mockReviewData = { items: [] };
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: previousWidth });
    globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
  }
});

test.each([
  ['desktop kiosk', 1280, { embedded: true }],
  ['mobile kiosk', 400, { embedded: true }],
  ['kiosk layout', 400, { kioskLayout: true }],
])('shows online payments to an administrator in %s', async (_label, width, props) => {
  const previousWidth = window.innerWidth;
  const previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { items: [], has_more: false } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Payments {...props} />));
    const panel = host.querySelector('[data-testid="online-rent-payments"]');
    expect(panel.querySelector('details').open).toBe(false);
    await act(async () => panel.querySelector('summary').click());
    expect(panel.querySelector('details').open).toBe(true);
    expect(get).toHaveBeenCalledWith('/rent-checkouts/active', { params: { offset: 0 } });
    expect(panel.textContent).toContain('Geen lopende online betalingen');
    mockUser = { role: 'admin', staff: true };
    await act(async () => root.render(<Payments {...props} />));
    expect(host.querySelector('[data-testid="online-rent-payments"]')).toBeNull();
  } finally {
    mockUser = { role: 'admin' };
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: previousWidth });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
  }
});

test('desktop pagineert afzonderlijke betalingen en bewaart de pagina na details', async () => {
  const width = window.innerWidth;
  const actEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  const many = [
    ...Array.from({ length: 10 }, (_, index) => ({ ...payments[0], id: `a${index}`, receipt_number: `KW-A${index}` })),
    ...Array.from({ length: 8 }, (_, index) => ({ ...payments[2], id: `b${index}`, tenant_id: `b${index}` })),
  ];
  const get = jest.spyOn(api, 'get').mockImplementation((url) => Promise.resolve({ data:
    url === '/payments/paged' ? { items: many, has_more: false } : [],
  }));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<Payments embedded />); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(host.querySelectorAll('[data-testid^="payment-row-"]')).toHaveLength(8);
    await act(async () => host.querySelector('[aria-label="Pagina 2"]').click());
    expect(host.querySelectorAll('[data-testid^="payment-row-"]')).toHaveLength(8);
    await act(async () => host.querySelector('[data-testid="payment-row-a8"]').click());
    await act(async () => host.querySelector('[data-testid="payment-detail-back"]').click());
    expect(host.textContent).toContain('Toont 9 tot 16 van 18 betalingen');
    expect(host.querySelector('[data-testid="kiosk-pay-table"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
  }
});

test('desktop reports payment page failures rather than showing partial groups', async () => {
  const width = window.innerWidth;
  const actEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  const get = jest.spyOn(api, 'get').mockImplementation((url, options) => {
    if (url === '/rent-checkouts/active') return Promise.resolve({ data: { items: [] } });
    if (url !== '/payments/paged') return Promise.resolve({ data: [] });
    return options.params.offset === 0
      ? Promise.resolve({ data: { items: [payments[0]], has_more: true } })
      : Promise.reject(new Error('Pagina laden mislukt'));
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<KioskAdminPopup id="betalingen" Shell={({ children }) => <div>{children}</div>} onClose={() => {}} />); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    expect(host.querySelector('[role="alert"]').textContent).toContain('Pagina laden mislukt');
    expect(host.querySelectorAll('[data-testid^="payment-row-"]')).toHaveLength(0);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
  }
});
