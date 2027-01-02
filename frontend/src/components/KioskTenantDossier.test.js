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
  get = jest.spyOn(api, 'get').mockImplementation(async (url) => {
    if (url === '/invoices/grouped') return { data: { invoices: [] } };
    if (['/payments', '/payment-plans', '/deposits', '/contracts', '/maintenance'].includes(url)) return { data: [] };
    return { data: [] };
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  get.mockRestore();
  globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
});

test('financiën in het dossier tonen alleen de gekozen huurder', async () => {
  get.mockImplementation(async (url) => {
    if (url === '/invoices/grouped') return { data: { invoices: [
      { id: 'i1', tenant_id: tenant.id, invoice_number: 'F1', status: 'partial', amount: 100, paid_amount: 40, currency: 'SRD' },
      { id: 'i2', tenant_id: 'tenant-2', invoice_number: 'Andere factuur', amount: 50 },
    ] } };
    if (url === '/payments') return { data: [
      { id: 'p1', tenant_id: tenant.id, category: 'Huur', amount: 40, currency: 'SRD' },
      { id: 'p2', tenant_id: 'tenant-2', category: 'Andere betaling', amount: 500, currency: 'SRD' },
    ] };
    if (url === '/payment-plans') return { data: [
      { id: 'r1', tenant_id: tenant.id, status: 'active', amount: 100, currency: 'SRD' },
      { id: 'r2', tenant_id: 'tenant-2', amount: 500, currency: 'SRD' },
    ] };
    if (url === '/deposits') return { data: [
      { id: 'd1', tenant_id: tenant.id, amount: 100, currency: 'SRD', status: 'held' },
      { id: 'd2', tenant_id: 'tenant-2', amount: 500, currency: 'SRD', status: 'held' },
    ] };
    if (url === '/contracts') return { data: [
      { id: 'c1', tenant_id: tenant.id, contract_number: 'C1', status: 'active' },
      { id: 'c2', tenant_id: 'tenant-2', contract_number: 'Ander contract' },
    ] };
    return { data: [] };
  });
  await act(async () => root.render(<KioskTenantDossier Shell={Shell} tenant={tenant} canViewContracts onClose={jest.fn()} />));
  expect(get).toHaveBeenCalledWith('/invoices/grouped', { params: { tenant_id: tenant.id, tab: 'all', limit: 1 } });
  expect(host.querySelector(selector('tenant-dossier-finance-item-invoices-i1'))).not.toBeNull();
  expect(host.textContent).not.toContain('Andere factuur');
  expect(host.querySelector(selector('tenant-dossier-finance-item-payments-p1'))).not.toBeNull();
  expect(host.textContent).not.toContain('Andere betaling');
  expect(host.querySelector(selector('tenant-dossier-finance-item-plans-r1'))).not.toBeNull();
  expect(host.querySelector(selector('tenant-dossier-finance-item-deposits-d1'))).not.toBeNull();
  expect(host.querySelector(selector('tenant-dossier-finance-summary-outstanding')).textContent).toContain('60,00');
  expect(host.querySelector(selector('tenant-dossier-panel-finance'))).not.toBeNull();
  expect(host.textContent).not.toContain('d2');
  await act(async () => host.querySelector(selector('tenant-dossier-tab-contracts')).click());
  expect(get).toHaveBeenCalledWith('/contracts', { params: { tenant_id: tenant.id } });
  expect(host.textContent).toContain('C1');
  expect(host.textContent).not.toContain('Ander contract');
});

test('beperkt contracttoegang en toont laadfouten met herstelmogelijkheid', async () => {
  get.mockRejectedValueOnce(new Error('Netwerkfout')).mockResolvedValueOnce({ data: { invoices: [] } });
  await act(async () => root.render(<KioskTenantDossier Shell={Shell} tenant={tenant} canViewContracts={false} onClose={jest.fn()} />));
  expect(host.querySelector(selector('tenant-dossier-tab-contracts'))).toBeNull();
  expect(host.querySelector('[role="alert"]').textContent).toContain('Netwerkfout');
  await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Opnieuw proberen').click());
  expect(host.textContent).toContain('Geen facturen voor deze huurder.');
});

test('waarschuwt bij mogelijk afgekapt contractoverzicht van oudere backend', async () => {
  get.mockImplementation(async (url) => url === '/contracts'
    ? { data: Array.from({ length: 500 }, (_, index) => ({ id: `c${index}`, tenant_id: tenant.id })) }
    : url === '/invoices/grouped' ? { data: { invoices: [] } } : { data: [] });
  await act(async () => root.render(<KioskTenantDossier Shell={Shell} tenant={tenant} canViewContracts onClose={jest.fn()} />));
  await act(async () => host.querySelector(selector('tenant-dossier-tab-contracts')).click());
  expect(host.textContent).toContain('Mogelijk ontbreken oudere gegevens');
});

test('een laat antwoord van een vorig tabblad overschrijft de nieuwe keuze niet', async () => {
  let resolveInvoices;
  get.mockImplementation((url) => url === '/invoices/grouped'
    ? new Promise((resolve) => { resolveInvoices = resolve; })
    : url === '/contracts' ? Promise.resolve({ data: [{ id: 'c1', tenant_id: tenant.id, contract_number: 'C1' }] })
      : Promise.resolve({ data: [] }));
  await act(async () => root.render(<KioskTenantDossier Shell={Shell} tenant={tenant} canViewContracts onClose={jest.fn()} />));
  await act(async () => host.querySelector(selector('tenant-dossier-tab-contracts')).click());
  await act(async () => resolveInvoices({ data: { invoices: [{ id: 'i1', tenant_id: tenant.id }] } }));
  expect(host.textContent).toContain('C1');
  expect(host.querySelector(selector('tenant-dossier-finance-item-invoices-i1'))).toBeNull();
});

test('beheeracties vanuit het huurderdossier geven de geselecteerde records door', async () => {
  const onManageTenant = jest.fn();
  const onManageApartment = jest.fn();
  const onNewContract = jest.fn();
  const onNewMaintenance = jest.fn();
  const tenantWithApartment = { ...tenant, apartment_id: 'apt-1' };
  await act(async () => root.render(<KioskTenantDossier Shell={Shell} tenant={tenantWithApartment}
    apartmentId="apt-1" canViewContracts canManageRecords
    onManageTenant={onManageTenant} onManageApartment={onManageApartment}
    onNewContract={onNewContract} onNewMaintenance={onNewMaintenance} onClose={jest.fn()} />));
  expect(host.querySelector(selector('tenant-dossier-new-invoice'))).not.toBeNull();
  expect(host.querySelector(selector('tenant-dossier-new-payment'))).not.toBeNull();
  expect(host.querySelector(selector('tenant-dossier-new-plan'))).not.toBeNull();
  expect(host.querySelector(selector('tenant-dossier-new-deposit'))).not.toBeNull();
  await act(async () => host.querySelector(selector('tenant-dossier-manage-tenant')).click());
  await act(async () => host.querySelector(selector('tenant-dossier-manage-apartment')).click());
  await act(async () => host.querySelector(selector('tenant-dossier-new-contract')).click());
  await act(async () => host.querySelector(selector('tenant-dossier-new-maintenance')).click());
  expect(onManageTenant).toHaveBeenCalledWith(tenant.id);
  expect(onManageApartment).toHaveBeenCalledWith('apt-1');
  expect(onNewContract).toHaveBeenCalledTimes(1);
  expect(onNewMaintenance).toHaveBeenCalledTimes(1);
});

test('beheerkoppelingen zijn verborgen zonder beheerrechten', async () => {
  await act(async () => root.render(<KioskTenantDossier Shell={Shell} tenant={tenant}
    canViewContracts onManageTenant={jest.fn()} onNewContract={jest.fn()} onClose={jest.fn()} />));
  expect(host.querySelector(selector('tenant-dossier-manage-tenant'))).toBeNull();
  expect(host.querySelector(selector('tenant-dossier-new-contract'))).toBeNull();
  expect(host.querySelector(selector('tenant-dossier-new-invoice'))).toBeNull();
});

test('onderhoudsdossier toont alleen meldingen van het geselecteerde appartement', async () => {
  get.mockImplementation(async (url) => url === '/invoices/grouped'
    ? { data: { invoices: [] } }
    : { data: [
      { id: 'm1', apartment_id: 'apt-1', title: 'Lekkage', status: 'open' },
      { id: 'm2', apartment_id: 'apt-2', title: 'Andere woning', status: 'done' },
    ] });
  await act(async () => root.render(<KioskTenantDossier Shell={Shell} tenant={tenant}
    apartmentId="apt-1" canViewContracts canManageRecords onNewMaintenance={jest.fn()} onClose={jest.fn()} />));
  await act(async () => host.querySelector(selector('tenant-dossier-tab-maintenance')).click());
  expect(get).toHaveBeenCalledWith('/maintenance', undefined);
  expect(host.querySelector(selector('tenant-dossier-item-m1'))).not.toBeNull();
  expect(host.textContent).toContain('Lekkage');
  expect(host.textContent).not.toContain('Andere woning');
});

test('beheerder kan de onderhoudsstatus van het geselecteerde appartement bijwerken', async () => {
  let tickets = [{ id: 'm1', apartment_id: 'apt-1', title: 'Lekkage', status: 'open' }];
  get.mockImplementation(async (url) => url === '/invoices/grouped'
    ? { data: { invoices: [] } }
    : { data: tickets });
  const post = jest.spyOn(api, 'post').mockImplementation(async (_url, body) => {
    tickets = tickets.map((ticket) => ({ ...ticket, status: body.status }));
    return { data: tickets[0] };
  });
  await act(async () => root.render(<KioskTenantDossier Shell={Shell} tenant={tenant}
    apartmentId="apt-1" canViewContracts canManageRecords onClose={jest.fn()} />));
  await act(async () => host.querySelector(selector('tenant-dossier-tab-maintenance')).click());
  await act(async () => host.querySelector(selector('tenant-dossier-maintenance-status-m1')).click());
  expect(post).toHaveBeenCalledWith('/maintenance/m1/status', { status: 'in_progress' });
  expect(host.querySelector(selector('tenant-dossier-item-m1')).textContent).toContain('In behandeling');
  post.mockRestore();
});
