import { act } from 'react';
import { createRoot } from 'react-dom/client';
import InvoiceForm from './InvoiceForm';
import { ModalHostContext } from '../../../../components/KeyboardSafeModal';
import { api } from '../../../../lib/api';

jest.mock('../../../../lib/use-visual-viewport-position', () => () => {});

describe('nieuwe factuur in de kiosk', () => {
  let host;
  let modalHost;
  let root;
  let previousAct;
  let post;
  const tenant = { id: 'tenant-1', name: 'Huurder', apartment_id: 'apt-1', apartment_number: 'A1' };

  beforeEach(() => {
    previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement('div');
    modalHost = document.createElement('div');
    document.body.append(host, modalHost);
    root = createRoot(host);
    post = jest.spyOn(api, 'post').mockResolvedValue({ data: { id: 'invoice-1' } });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    modalHost.remove();
    post.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
  });

  test('opent boven de kioskpopup en maakt de gekozen factuur aan', async () => {
    const saved = jest.fn();
    await act(async () => root.render(
      <ModalHostContext.Provider value={modalHost}>
        <InvoiceForm tenants={[tenant]} initialTenantId="tenant-1" onCancel={() => {}} onSaved={saved} portalToBody />
      </ModalHostContext.Provider>
    ));
    const modal = document.querySelector('[data-testid="invoice-modal"]');
    expect(modal.parentElement).toBe(document.body);
    expect(modalHost.querySelector('[data-testid="invoice-modal"]')).toBeNull();
    const toggle = modal.querySelector('[data-testid="invoice-mode-toggle"]');
    expect(toggle.closest('.ksm-body')).not.toBeNull();
    expect(toggle.closest('.ksm-header')).toBeNull();
    const normal = toggle.querySelector('[data-testid="invoice-mode-normal"]');
    const historical = toggle.querySelector('[data-testid="invoice-mode-historical"]');
    await act(async () => historical.click());
    expect(historical.getAttribute('aria-pressed')).toBe('true');
    expect(modal.querySelector('[data-testid="hist-month"]')).not.toBeNull();
    await act(async () => normal.click());
    expect(normal.getAttribute('aria-pressed')).toBe('true');
    expect(modal.querySelector('[data-testid="invoice-month"]')).not.toBeNull();
    await act(async () => modal.querySelector('[data-testid="invoice-save"]').click());
    expect(post).toHaveBeenCalledWith('/invoices', expect.objectContaining({ tenant_id: 'tenant-1' }));
    expect(saved).toHaveBeenCalledWith({ id: 'invoice-1' });
  });

  test('behoudt de bestaande gehoste weergave zonder desktopoptie', async () => {
    await act(async () => root.render(
      <ModalHostContext.Provider value={modalHost}>
        <InvoiceForm tenants={[tenant]} onCancel={() => {}} onSaved={() => {}} />
      </ModalHostContext.Provider>
    ));
    const modal = modalHost.querySelector('[data-testid="invoice-modal"]');
    expect(modal).not.toBeNull();
    expect(modal.querySelector('[data-testid="invoice-mode-toggle"]').closest('.ksm-header')).not.toBeNull();
  });

  test('behoudt de keuze in de kop van het inline formulier', async () => {
    await act(async () => root.render(
      <InvoiceForm tenants={[tenant]} onCancel={() => {}} onSaved={() => {}} inline portalToBody />
    ));
    const inline = host.querySelector('[data-testid="invoice-inline"]');
    const toggle = inline.querySelector('[data-testid="invoice-mode-toggle"]');
    expect(toggle.parentElement.querySelector('h3').textContent).toBe('Nieuwe factuur');
    await act(async () => toggle.querySelector('[data-testid="invoice-mode-historical"]').click());
    expect(inline.querySelector('[data-testid="hist-month"]')).not.toBeNull();
  });

  test('toont de gekozen huurder zonder appartement en blokkeert een normale factuur', async () => {
    const unassigned = { id: 'tenant-2', name: 'Nieuwe huurder' };
    await act(async () => root.render(
      <InvoiceForm tenants={[unassigned]} initialTenantId={unassigned.id} onCancel={() => {}} onSaved={() => {}} inline />
    ));
    const select = host.querySelector('[data-testid="invoice-tenant"]');
    expect(select.selectedOptions[0].textContent).toContain('Nieuwe huurder');
    expect(host.querySelector('[data-testid="invoice-save"]').disabled).toBe(true);
    expect(host.textContent).toContain('geen gekoppeld appartement');
    await act(async () => host.querySelector('[data-testid="invoice-mode-historical"]').click());
    expect(select.selectedOptions[0].textContent).toContain('Nieuwe huurder');
  });
});
