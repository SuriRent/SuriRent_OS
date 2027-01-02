import { act } from 'react';
import { createRoot } from 'react-dom/client';
import PaymentPlans from './PaymentPlans';
import { ModalHostContext } from '../../../components/KeyboardSafeModal';
import { KioskAdminPopup } from '../../../components/KioskAdminPopup';
import { api, fmtMoney } from '../../../lib/api';
import { useApiSWR } from '../../../lib/swr';

Object.defineProperty(globalThis, 'crypto', { value: require('crypto').webcrypto, configurable: true });

jest.mock('../../../lib/swr', () => ({ useApiSWR: jest.fn() }));
jest.mock('../../../lib/deep-link', () => ({ useDeepLink: jest.fn() }));
jest.mock('../../../lib/tap-sounds', () => ({
  playApproveConfirm: jest.fn(), playSwoosh: jest.fn(), playErrorBuzz: jest.fn(),
}));
jest.mock('swr', () => ({ useSWRConfig: () => ({ cache: { get: () => undefined } }) }));
jest.mock('../../../components/KioskAdminInvoices', () => ({
  KIOSK_ADMIN_PAGES: {
    regelingen: { Page: require('./PaymentPlans').default, label: 'Betalingsregelingen', Icon: () => null },
  },
}));

const plans = Array.from({ length: 10 }, (_, index) => ({
  id: `plan-${index + 1}`,
  tenant_id: `tenant-${index + 1}`,
  tenant_name: `Huurder ${index + 1}`,
  apartment_number: `Huis ${index + 1}`,
  status: index === 9 ? 'completed' : 'active',
  installments: [{ sequence: 1, amount: 100, status: 'pending', due_date: '2026-01-01' }],
  total_amount: 200,
  paid_amount: 100,
  remaining_amount: 100,
  currency: 'SRD',
  overdue_count: index === 0 ? 1 : 0,
  invoice_ids: [],
}));
const reload = jest.fn().mockResolvedValue(undefined);

function setValue(input, value) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('betalingsregelingen in de desktopkiosk', () => {
  let host;
  let root;
  let previousAct;
  let previousWidth;

  beforeEach(() => {
    previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
    previousWidth = window.innerWidth;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    window.innerWidth = 1280;
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    useApiSWR.mockImplementation((key) => {
      const status = new URLSearchParams(key.split('?')[1] || '').get('status');
      return { data: status ? plans.filter((plan) => plan.status === status) : plans, mutate: reload, isLoading: false };
    });
    jest.spyOn(api, 'get').mockImplementation((path) => {
      if (path === '/tenants') return Promise.resolve({ data: [{ id: 'tenant-1', name: 'Huurder 1', apartment_id: 'apt-1' }] });
      if (path === '/invoices') return Promise.resolve({ data: [{ id: 'invoice-1', tenant_id: 'tenant-1', status: 'unpaid', amount: 200, remaining_amount: 100, currency: 'SRD' }] });
      const plan = plans.find((item) => path === `/payment-plans/${item.id}`);
      return plan ? Promise.resolve({ data: plan }) : Promise.reject(new Error('Niet gevonden'));
    });
    jest.spyOn(api, 'post').mockResolvedValue({ data: plans[0] });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    window.innerWidth = previousWidth;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  test('pagineert en behoudt zoeken, statusfilter en achterstallige status', async () => {
    await act(async () => root.render(<PaymentPlans embedded desktopPopup />));
    const table = () => host.querySelector('[data-testid="kiosk-plans-table"]');
    expect(table().querySelectorAll('[data-testid^="plan-row-"]')).toHaveLength(8);
    expect(table().textContent).toContain('1 achterstallig');
    await act(async () => host.querySelector('[aria-label="Pagina 2"]').click());
    expect(table().textContent).toContain('Huurder 9');
    await act(async () => setValue(host.querySelector('[data-testid="plan-search"]'), 'Huis 2'));
    expect(table().querySelectorAll('[data-testid^="plan-row-"]')).toHaveLength(1);
    expect(table().textContent).toContain('Huurder 2');
    await act(async () => {
      setValue(host.querySelector('[data-testid="plan-search"]'), '');
      host.querySelector('[data-testid="plan-filter-completed"]').click();
    });
    expect(table().textContent).toContain('Huurder 10');
    expect(table().querySelector('[data-testid="plan-row-plan-1"]')).toBeNull();
    await act(async () => setValue(host.querySelector('[data-testid="plan-search"]'), 'bestaat niet'));
    expect(host.querySelector('[data-testid="plans-empty"]')).not.toBeNull();
  });

  test('opent vanuit de kioskpopup het desktopoverzicht met een verborgen mobiele voetknop', async () => {
    const Shell = ({ children, footer, footerClassName }) => <div>{children}<div className={footerClassName}>{footer}</div></div>;
    await act(async () => root.render(<KioskAdminPopup id="regelingen" Shell={Shell} onClose={() => {}} />));
    expect(host.querySelector('[data-testid="kiosk-plans-table"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-popup-regelingen-new"]').parentElement.className).toContain('md:hidden');
  });

  test('gebruikt de popupkop om vanuit de desktopdetails terug te gaan', async () => {
    const Shell = ({ children, headerAction }) => <div><header>{headerAction || <span>Sluiten</span>}</header>{children}</div>;
    await act(async () => root.render(<KioskAdminPopup id="regelingen" Shell={Shell} onClose={() => {}} />));
    await act(async () => host.querySelector('[data-testid="plan-row-plan-1"]').click());
    expect(host.querySelector('[data-testid="plan-detail-back"]')).toBeNull();
    expect(host.querySelector('[data-testid="kiosk-plan-detail-back"]')).not.toBeNull();
    await act(async () => host.querySelector('[data-testid="kiosk-plan-detail-back"]').click());
    expect(host.querySelector('[data-testid="kiosk-plans-table"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-plan-detail-back"]')).toBeNull();
  });

  test('opent de regeling en keert terug naar het overzicht', async () => {
    await act(async () => root.render(<PaymentPlans embedded desktopPopup />));
    await act(async () => host.querySelector('[data-testid="plan-row-plan-1"]').click());
    expect(host.querySelector('[data-testid="plan-detail-page"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="plan-detail-page"]').textContent).toContain('Huurder 1');
    expect(host.querySelector('[data-testid="plan-detail-overview"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="plan-pay-1"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="plan-detail-tab-termijnen"]')).toBeNull();
    await act(async () => host.querySelector('[data-testid="plan-detail-back"]').click());
    expect(host.querySelector('[data-testid="kiosk-plans-table"]')).not.toBeNull();
  });

  test('toont een wachtende termijn niet als betaald', async () => {
    const installments = [
      { sequence: 1, amount: 100, status: 'pending_payment', due_date: '2026-01-01', paid_at: '2026-01-02T10:00:00Z' },
      { sequence: 2, amount: 100, status: 'paid', due_date: '2026-02-01', paid_at: '2026-02-02T10:00:00Z' },
    ];
    api.get.mockImplementation((path) => path === '/payment-plans/plan-1'
      ? Promise.resolve({ data: { ...plans[0], installments } })
      : Promise.reject(new Error('Niet gevonden')));
    await act(async () => root.render(<PaymentPlans embedded desktopPopup />));
    await act(async () => host.querySelector('[data-testid="plan-row-plan-1"]').click());
    const pending = host.querySelector('[data-testid="plan-inst-row-1"]');
    expect(pending.textContent).toContain('In verwerking of controle');
    expect(pending.textContent).not.toContain('Betaald');
    expect(pending.querySelector('[data-testid="plan-pay-1"]')).toBeNull();
    expect(host.querySelector('[data-testid="plan-inst-row-2"]').textContent).toContain('Betaald');
  });

  test('toont gekoppelde facturen en behoudt bevestiging voor betalen en annuleren', async () => {
    const plan = { ...plans[0], invoice_ids: ['invoice-1'] };
    api.get.mockImplementation((path) => {
      if (path === '/payment-plans/plan-1') return Promise.resolve({ data: plan });
      if (path === '/invoices') return Promise.resolve({ data: [{
        id: 'invoice-1', tenant_id: 'tenant-1', invoice_number: 'F-1', amount: 200, paid_amount: 100,
        remaining_amount: 100, currency: 'SRD', status: 'unpaid',
      }] });
      return Promise.reject(new Error('Niet gevonden'));
    });
    await act(async () => root.render(<PaymentPlans embedded desktopPopup />));
    await act(async () => host.querySelector('[data-testid="plan-row-plan-1"]').click());
    expect(host.querySelector('[data-testid="plan-linked-invoices"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="plan-linked-inv-invoice-1"]').textContent).toContain('F-1');
    expect(host.querySelector('[data-testid="plan-inst-row-1"]').textContent).toContain('Achterstallig');
    await act(async () => host.querySelector('[data-testid="plan-pay-1"]').click());
    await act(async () => host.querySelector('[data-testid="embed-confirm-cancel"]').click());
    expect(api.post).not.toHaveBeenCalled();
    await act(async () => host.querySelector('[data-testid="plan-pay-1"]').click());
    await act(async () => host.querySelector('[data-testid="embed-confirm-ok"]').click());
    expect(api.post).toHaveBeenCalledWith('/payment-plans/plan-1/installments/1/pay', {
      method: 'contant', amount: 100, cash_request_id: expect.any(String),
    });
    await act(async () => host.querySelector('[data-testid="plan-cancel-btn"]').click());
    await act(async () => host.querySelector('[data-testid="embed-confirm-ok"]').click());
    expect(api.post).toHaveBeenCalledWith('/payment-plans/plan-1/cancel');
  });

  test('pagineert termijnen en bewaart het effectieve bedrag van de eerstvolgende termijn', async () => {
    const installments = Array.from({ length: 10 }, (_, index) => ({
      sequence: index + 1, amount: 100, status: index < 8 ? 'paid' : 'pending', due_date: '2027-01-01',
    }));
    api.get.mockImplementation((path) => path === '/payment-plans/plan-1'
      ? Promise.resolve({ data: { ...plans[0], installments, next_due_amount: 73 } })
      : Promise.reject(new Error('Niet gevonden')));
    await act(async () => root.render(<PaymentPlans embedded desktopPopup />));
    await act(async () => host.querySelector('[data-testid="plan-row-plan-1"]').click());
    expect(host.querySelectorAll('[data-testid^="plan-inst-row-"]')).toHaveLength(8);
    await act(async () => host.querySelector('[aria-label="Pagina 2"]').click());
    expect(host.querySelector('[data-testid="plan-inst-row-9"]').textContent).toContain(fmtMoney(73, 'SRD'));
    expect(host.querySelector('[data-testid="plan-inst-row-10"]').textContent).toContain(fmtMoney(100, 'SRD'));
  });

  test('gebruikt het weergegeven aangepaste totaal voor de voortgang', async () => {
    api.get.mockImplementation((path) => path === '/payment-plans/plan-1'
      ? Promise.resolve({ data: { ...plans[0], paid_amount: 75, remaining_amount: 25, overpayment_adjustment: 100 } })
      : Promise.resolve({ data: [] }));
    await act(async () => root.render(<PaymentPlans embedded desktopPopup />));
    await act(async () => host.querySelector('[data-testid="plan-row-plan-1"]').click());
    expect(host.querySelector('[data-testid="plan-detail-overview"]').textContent).toContain('75% afbetaald');
  });

  test('opent een nieuwe regeling boven het overzicht en gebruikt het openstaande factuurbedrag', async () => {
    const modalHost = document.createElement('div');
    document.body.appendChild(modalHost);
    await act(async () => root.render(
      <ModalHostContext.Provider value={modalHost}><PaymentPlans embedded desktopPopup /></ModalHostContext.Provider>
    ));
    await act(async () => host.querySelector('[data-testid="plan-new-btn"]').click());
    const sheet = document.querySelector('[data-testid="create-plan-sheet"]');
    expect(sheet.parentElement).toBe(document.body);
    expect(host.querySelector('[data-testid="kiosk-plans-table"]')).not.toBeNull();
    const select = sheet.querySelector('[data-testid="plan-tenant-select"]');
    await act(async () => {
      select.value = 'tenant-1';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => sheet.querySelector('[data-testid="plan-create-submit"]').click());
    expect(api.post).toHaveBeenCalledWith('/payment-plans', expect.objectContaining({
      tenant_id: 'tenant-1', invoice_ids: ['invoice-1'], total_amount: 100,
    }));
    expect(document.querySelector('[data-testid="create-plan-sheet"]')).toBeNull();
    expect(host.querySelector('[data-testid="plan-detail-page"]')).not.toBeNull();
    modalHost.remove();
  });

  test('behoudt op mobiel de bestaande lijst en het formulier', async () => {
    window.innerWidth = 375;
    const modalHost = document.createElement('div');
    document.body.appendChild(modalHost);
    await act(async () => root.render(
      <ModalHostContext.Provider value={modalHost}><PaymentPlans embedded desktopPopup /></ModalHostContext.Provider>
    ));
    expect(host.querySelector('[data-testid="kiosk-plans-table"]')).toBeNull();
    expect(host.querySelector('[data-testid="plan-list-panel"]')).not.toBeNull();
    await act(async () => window.dispatchEvent(new CustomEvent('kiosk-plan-new')));
    const sheet = host.querySelector('[data-testid="create-plan-sheet"]');
    expect(sheet.className).toContain('absolute');
    expect(sheet.parentElement).not.toBe(document.body);
    modalHost.remove();
  });

  test('behoudt op mobiel de bestaande detailindeling zonder tabbladen', async () => {
    window.innerWidth = 375;
    await act(async () => root.render(<PaymentPlans embedded desktopPopup />));
    await act(async () => host.querySelector('[data-testid="plan-row-plan-1"]').click());
    expect(host.querySelector('[data-testid="plan-detail-overview"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="plan-pay-1"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="plan-detail-back"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="plan-detail-tab-termijnen"]')).toBeNull();
  });

  test('toont een laadfout niet als leeg overzicht', async () => {
    useApiSWR.mockReturnValue({ error: new Error('Regelingen niet bereikbaar'), mutate: reload, isLoading: false });
    await act(async () => root.render(<PaymentPlans embedded desktopPopup />));
    expect(host.querySelector('[role="alert"]').textContent).toContain('Regelingen niet bereikbaar');
    expect(host.querySelector('[data-testid="plans-empty"]')).toBeNull();
  });
});
