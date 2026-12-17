import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { KioskCompanyOverview } from './KioskCompanyOverview';
import { api } from '../lib/api';

jest.mock('../lib/api', () => ({
  ...jest.requireActual('../lib/api'),
  api: { get: jest.fn() },
}));

const detailsFor = (period) => ({
  period, methods: [], recent_payments: [], months: [], locations: [],
  occupancy: { occupied: 0, vacant: 0, other: 0 },
  invoices: { open_count: 0, overdue_count: 0, items: [] },
});

test('retries the selected month after a loading error without showing old totals', async () => {
  api.get.mockReset();
  let octoberRequests = 0;
  api.get.mockImplementation((path, { params = {} }) => {
    if (path === '/kiosk/kasgeld/method-summary') return Promise.resolve({ data: { cash: { SRD: 500, USD: 10, EUR: 0 } } });
    const period = params.period || '2026-11';
    if (path === '/kiosk/company-overview-details') return Promise.resolve({ data: detailsFor(period) });
    if (period === '2026-10' && octoberRequests++ === 0) return Promise.reject(new Error('Netwerkfout'));
    return Promise.resolve({ data: {
      period, current_period: '2026-11',
      paid: { SRD: period === '2026-11' ? 100 : 75 }, outstanding: {}, overdue: {},
    } });
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<KioskCompanyOverview Shell={({ children }) => children} onClose={jest.fn()} />));
    const month = host.querySelector('input[type="month"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(month, '2026-10');
      month.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelector('[role="alert"]').textContent).toContain('Netwerkfout');
    expect(host.querySelector('[data-testid="kiosk-overview-paid"]')).toBeNull();
    await act(async () => host.querySelector('[role="alert"] button').click());
    expect(api.get).toHaveBeenCalledWith('/kiosk/company-overview', expect.objectContaining({ params: { period: '2026-10' } }));
    expect(host.querySelector('[data-testid="kiosk-overview-paid"]').textContent).toContain('SRD 75,00');
    expect(host.querySelector('[role="alert"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  }
});

test('shows only financial totals and reloads them for the selected month', async () => {
  api.get.mockReset();
  api.get.mockImplementation((path, { params = {} }) => {
    if (path === '/kiosk/kasgeld/method-summary') return Promise.resolve({ data: { cash: { SRD: 500, USD: 10, EUR: 0 } } });
    const period = params.period || '2026-11';
    if (path === '/kiosk/company-overview-details') return Promise.resolve({ data: detailsFor(period) });
    if (path !== '/kiosk/company-overview') throw new Error(`Unexpected request: ${path}`);
    return Promise.resolve({ data: {
      period, current_period: '2026-11',
      paid: { USD: period === '2026-11' ? 100 : 75 },
      outstanding: { SRD: 600 }, overdue: { SRD: 200 },
    } });
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<KioskCompanyOverview Shell={({ children }) => children} onClose={jest.fn()} />));
    const paid = () => host.querySelector('[data-testid="kiosk-overview-paid"]').textContent;
    expect(paid()).toContain('USD 100,00');
    expect(host.querySelector('[data-testid="kiosk-overview-outstanding"]').textContent).toContain('SRD 600,00');
    expect(host.querySelector('[data-testid="kiosk-overview-overdue"]').textContent).toContain('SRD 200,00');
    expect(host.textContent).not.toMatch(/Vaste lasten|EBS|SWM|Telesur/);
    const month = host.querySelector('input[type="month"]');
    expect(month.value).toBe('2026-11');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(month, '2026-10');
      month.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(api.get).toHaveBeenCalledWith('/kiosk/company-overview', expect.objectContaining({ params: { period: '2026-10' } }));
    expect(paid()).toContain('USD 75,00');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  }
});

test('shows detailed payment, location and invoice data without mixing currencies', async () => {
  api.get.mockReset();
  const details = {
    ...detailsFor('2026-11'),
    occupancy: { occupied: 3, vacant: 2, other: 0 },
    months: [{ period: '2026-10', paid: { USD: 10, SRD: 20 } }],
    methods: [{ method: 'contant', count: 1, amounts: { SRD: 20 } }],
    recent_payments: [{ id: 'p1', tenant_name: 'Demo huurder', amount: 20, currency: 'SRD', method: 'contant', paid_at: '2026-11-03T12:00:00Z' }],
    locations: [{ id: 'loc1', name: 'Voorbeeldlocatie', occupied: 3, vacant: 2, other: 0, paid: { USD: 10 } }],
    invoices: { open_count: 7, overdue_count: 1, items: Array.from({ length: 7 }, (_, i) => ({
      id: `i${i + 1}`, invoice_number: `F-${i + 1}`, tenant_name: 'Demo huurder', balance: 30,
      currency: 'SRD', bucket: i === 0 ? 'overdue' : 'current', due_date: '2026-11-03',
    })) },
  };
  api.get.mockImplementation((path) => {
    if (path === '/kiosk/kasgeld/method-summary') return Promise.resolve({ data: {
      cash: { SRD: 500, USD: 10, EUR: 0 }, registered_total: { SRD: 700 },
    } });
    if (path === '/kiosk/kasgeld') return Promise.resolve({ data: [
      { id: 'cash1', type: 'out', amount: 25, currency: 'SRD', description: 'Schoonmaak', entry_date: '2026-11-03' },
      { id: 'cash2', type: 'out', amount: 10, currency: 'USD', description: 'Borgverrekening', excluded_from_balance: true },
    ] });
    return Promise.resolve({ data: path.endsWith('-details') ? details : {
      period: '2026-11', current_period: '2026-11', paid: {}, outstanding: {}, overdue: {},
    } });
  });

  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const clickTab = async (label) => act(async () => [...host.querySelectorAll('nav button')].find((button) => button.textContent === label).click());
  try {
    await act(async () => root.render(<KioskCompanyOverview Shell={({ children }) => children} onClose={jest.fn()} />));
    expect(host.querySelector('[data-testid="kiosk-overview-occupancy"]').textContent).toContain('3 verhuurd');
    expect(host.querySelector('[data-testid="kiosk-overview-cash-balance"]').textContent).toContain('SRD 500,00');
    expect(host.querySelector('[data-testid="kiosk-overview-cash-balance"]').textContent).not.toContain('SRD 700,00');
    expect(host.querySelector('[data-testid="kiosk-overview-cash-balance"]').textContent).toContain('USD 10,00');
    await clickTab('Betalingen');
    expect(host.querySelector('[data-testid="kiosk-overview-methods"]').textContent).toContain('Contant');
    expect(host.querySelector('[data-testid="kiosk-overview-recent"]').textContent).toContain('Demo huurder');
    await clickTab('Per maand');
    expect(host.querySelector('[data-testid="kiosk-overview-months"]').textContent).toContain('USD 10,00');
    expect(host.querySelector('[data-testid="kiosk-overview-months"]').textContent).toContain('SRD 20,00');
    await clickTab('Locaties');
    expect(host.querySelector('[data-testid="kiosk-overview-locations"]').textContent).toContain('Voorbeeldlocatie');
    await clickTab('Facturen');
    expect(host.querySelector('[data-testid="kiosk-overview-invoices"]').textContent).toContain('Achterstallig');
    expect(host.querySelector('[data-testid="kiosk-overview-invoices"]').textContent).toContain('3-11-2026');
    expect(host.querySelector('[data-testid="kiosk-overview-invoices"]').textContent).not.toContain('F-7');
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Volgende').click());
    expect(host.querySelector('[data-testid="kiosk-overview-invoices"]').textContent).toContain('F-7');
    await clickTab('Kasgeld');
    expect(host.querySelector('[data-testid="kiosk-overview-cash-entries"]').textContent).toContain('Schoonmaak');
    expect(host.querySelector('[data-testid="kiosk-overview-cash-entries"]').textContent).toContain('Niet in saldo');
    expect(host.querySelector('[data-testid="kiosk-overview-cash-balance"]').textContent).toContain('ongeacht de gekozen maand');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  }
});

test('reports and retries an unavailable cash balance without hiding the financial overview', async () => {
  api.get.mockReset();
  let attempts = 0;
  api.get.mockImplementation((path) => {
    if (path === '/kiosk/kasgeld/method-summary') {
      return attempts++ === 0 ? Promise.reject(new Error('Netwerkfout')) : Promise.resolve({ data: { cash: { SRD: 125 } } });
    }
    if (path.endsWith('-details')) return Promise.resolve({ data: detailsFor('2026-11') });
    return Promise.resolve({ data: { period: '2026-11', current_period: '2026-11', paid: {}, outstanding: {}, overdue: {} } });
  });

  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<KioskCompanyOverview Shell={({ children }) => children} onClose={jest.fn()} />));
    const balance = () => host.querySelector('[data-testid="kiosk-overview-cash-balance"]');
    expect(balance().textContent).toContain('Netwerkfout');
    expect(host.querySelector('[data-testid="kiosk-overview-paid"]')).not.toBeNull();
    await act(async () => balance().querySelector('button').click());
    expect(balance().textContent).toContain('SRD 125,00');
    expect(balance().querySelector('[role="alert"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  }
});

test('shows reconciliation errors instead of a misleading zero cash balance', async () => {
  api.get.mockReset();
  api.get.mockImplementation((path) => {
    if (path === '/kiosk/kasgeld/method-summary') {
      return Promise.resolve({ data: { cash: null, cash_error: 'Controleer de eerdere kluistelling.' } });
    }
    if (path.endsWith('-details')) return Promise.resolve({ data: detailsFor('2026-11') });
    return Promise.resolve({ data: { period: '2026-11', current_period: '2026-11', paid: {}, outstanding: {}, overdue: {} } });
  });
  const host = document.createElement('div');
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<KioskCompanyOverview Shell={({ children }) => children} onClose={jest.fn()} />));
    const balance = host.querySelector('[data-testid="kiosk-overview-cash-balance"]');
    expect(balance.textContent).toContain('Controleer de eerdere kluistelling.');
    expect(balance.textContent).not.toContain('SRD 0,00');
    expect(host.querySelector('[data-testid="kiosk-overview-paid"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
