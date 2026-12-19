import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../lib/api';
import TenantTransferModal from './TenantTransferModal';

jest.mock('../lib/cash-payment', () => ({ newCashRequestId: () => '0123456789abcdef0123456789abcdef' }));

const Shell = ({ children, footer }) => <div>{children}{footer}</div>;
const apartment = { id: 'a1', number: '1', currency: 'SRD' };

test('herhaalt na een onbevestigde fout exact dezelfde overzetaanvraag', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const saved = jest.fn();
  const post = jest.spyOn(api, 'post')
    .mockRejectedValueOnce(new Error('Netwerkfout'))
    .mockResolvedValueOnce({ data: { tenant_id: 't1' } });
  const select = (id) => host.querySelector(`[data-testid="${id}"]`);
  const change = async (id, value) => {
    const element = select(id);
    const prototype = element.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, value);
      element.dispatchEvent(new Event(element.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
    });

  };
  try {
    await act(async () => root.render(<TenantTransferModal Shell={Shell} apartment={apartment}
      tenant={{ id: 't1', name: 'Huurder' }} onClose={jest.fn()} onSaved={saved} />));
    await change('transfer-contract-start', '2020-01-01');
    await change('transfer-billing-start', '2030-01');
    await change('transfer-deposit-status', 'paid');
    await change('transfer-deposit-amount', '500');
    const file = select('transfer-contract-file');
    Object.defineProperty(file, 'files', { value: [new File(['%PDF-1.4'], 'contract.pdf', { type: 'application/pdf' })] });
    await act(async () => file.dispatchEvent(new Event('change', { bubbles: true })));
    await act(async () => select('transfer-confirmed').click());
    await act(async () => {
      select('transfer-tenant-save').click();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    expect(post).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[role="alert"]').textContent).toContain('uitkomst is niet bevestigd');
    expect(host.querySelector('fieldset').disabled).toBe(true);
    await act(async () => select('transfer-tenant-save').click());
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1][1]).toEqual(post.mock.calls[0][1]);
    expect(saved).toHaveBeenCalledWith({ tenant_id: 't1' }, expect.objectContaining({ depositStatus: 'paid' }));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    post.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('zet een huurder over zonder contract wanneer dit expliciet is aangegeven', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const post = jest.spyOn(api, 'post').mockResolvedValue({ data: { tenant_id: 't1' } });
  const select = (id) => host.querySelector(`[data-testid="${id}"]`);
  const change = async (id, value) => {
    const element = select(id);
    const prototype = element.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, value);
      element.dispatchEvent(new Event(element.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
    });
  };
  try {
    await act(async () => root.render(<TenantTransferModal Shell={Shell} apartment={apartment}
      tenant={{ id: 't1', name: 'Huurder' }} onClose={jest.fn()} onSaved={jest.fn()} />));
    await change('transfer-contract-start', '2020-01-01');
    await change('transfer-billing-start', '2030-01');
    await change('transfer-deposit-status', 'none');
    await act(async () => select('transfer-contract-missing').click());
    expect(host.textContent).toContain('als ontbrekend gemarkeerd');
    expect(select('transfer-contract-file')).toBeNull();
    await act(async () => select('transfer-confirmed').click());
    await act(async () => select('transfer-tenant-save').click());
    expect(post).toHaveBeenCalledWith('/tenants/transfer-existing', expect.objectContaining({
      contract_missing: true, contract_pdf_base64: null,
    }));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    post.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
