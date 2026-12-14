import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../lib/api';
import KioskTenantDossier from './KioskTenantDossier';

const Shell = ({ children, title, subtitle, onClose }) => (
  <div><h1>{title} · {subtitle}</h1><button onClick={onClose}>Sluiten</button>{children}</div>
);
const tenant = { id: 'tenant-1', name: 'Huurder 1' };
const selector = (id) => `[data-testid="${id}"]`;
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

test('dossier toont alleen de gekozen huurder voor facturen, contracten en borg', async () => {
  get.mockImplementation(async (url) => {
    if (url === '/invoices/grouped') return { data: { invoices: [
      { id: 'i1', tenant_id: tenant.id, invoice_number: 'F1', status: 'partial', amount: 100, paid_amount: 40, currency: 'SRD' },
      { id: 'i2', tenant_id: 'tenant-2', invoice_number: 'Andere factuur', amount: 50 },
    ] } };
    if (url === '/contracts') return { data: [
      { id: 'c1', tenant_id: tenant.id, contract_number: 'C1', status: 'active' },
      { id: 'c2', tenant_id: 'tenant-2', contract_number: 'Ander contract' },
    ] };
    return { data: [
      { id: 'd1', tenant_id: tenant.id, amount: 100, currency: 'SRD', status: 'held' },
      { id: 'd2', tenant_id: 'tenant-2', amount: 500, currency: 'SRD', status: 'held' },
    ] };
  });
  await act(async () => root.render(<KioskTenantDossier Shell={Shell} tenant={tenant} canViewContracts onClose={jest.fn()} />));
  expect(get).toHaveBeenCalledWith('/invoices/grouped', { params: { tenant_id: tenant.id, tab: 'all', limit: 1 } });
  expect(host.querySelector(selector('tenant-dossier-item-i1')).textContent).toContain('60,00');
  expect(host.textContent).not.toContain('Andere factuur');
  await act(async () => host.querySelector(selector('tenant-dossier-tab-contracts')).click());
  expect(get).toHaveBeenCalledWith('/contracts', { params: { tenant_id: tenant.id } });
  expect(host.textContent).toContain('C1');
  expect(host.textContent).not.toContain('Ander contract');
  await act(async () => host.querySelector(selector('tenant-dossier-tab-deposits')).click());
  expect(get).toHaveBeenCalledWith('/deposits', { params: { tenant_id: tenant.id } });
  expect(host.querySelector(selector('tenant-dossier-item-d1'))).not.toBeNull();
  expect(host.querySelector(selector('tenant-dossier-item-d2'))).toBeNull();
});

test('beperkt contracttoegang en toont laadfouten met herstelmogelijkheid', async () => {
  get.mockRejectedValueOnce(new Error('Netwerkfout')).mockResolvedValueOnce({ data: { invoices: [] } });
  await act(async () => root.render(<KioskTenantDossier Shell={Shell} tenant={tenant} canViewContracts={false} onClose={jest.fn()} />));
  expect(host.querySelector(selector('tenant-dossier-tab-contracts'))).toBeNull();
  expect(host.querySelector('[role="alert"]').textContent).toContain('Netwerkfout');
  await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Opnieuw proberen').click());
  expect(host.textContent).toContain('Geen gegevens gevonden voor deze huurder');
});

test('waarschuwt bij mogelijk afgekapt borgoverzicht van oudere backend', async () => {
  get.mockResolvedValueOnce({ data: { invoices: [] } }).mockResolvedValueOnce({
    data: Array.from({ length: 500 }, (_, index) => ({ id: `d${index}`, tenant_id: 'andere-huurder' })),
  });
  await act(async () => root.render(<KioskTenantDossier Shell={Shell} tenant={tenant} canViewContracts onClose={jest.fn()} />));
  await act(async () => host.querySelector(selector('tenant-dossier-tab-deposits')).click());
  expect(host.textContent).toContain('Mogelijk ontbreken oudere gegevens');
});

test('een laat antwoord van een vorig tabblad overschrijft de nieuwe keuze niet', async () => {
  let resolveInvoices;
  get.mockImplementation((url) => url === '/invoices/grouped'
    ? new Promise((resolve) => { resolveInvoices = resolve; })
    : Promise.resolve({ data: [{ id: 'd1', tenant_id: tenant.id, amount: 10, currency: 'SRD', status: 'held' }] }));
  await act(async () => root.render(<KioskTenantDossier Shell={Shell} tenant={tenant} canViewContracts onClose={jest.fn()} />));
  await act(async () => host.querySelector(selector('tenant-dossier-tab-deposits')).click());
  await act(async () => resolveInvoices({ data: { invoices: [{ id: 'i1', tenant_id: tenant.id }] } }));
  expect(host.querySelector(selector('tenant-dossier-item-d1'))).not.toBeNull();
  expect(host.querySelector(selector('tenant-dossier-item-i1'))).toBeNull();
});
