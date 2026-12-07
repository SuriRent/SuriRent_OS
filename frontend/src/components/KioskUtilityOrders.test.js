import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../lib/api';
import KioskUtilityOrders from './KioskUtilityOrders';

const account = { provider: 'ebs', customer_number: '001', connection_number: '002', address: 'Straat', name: '' };
const overview = {
  company_id: 'test-company', accounts: [{ ...account, id: 'a1' }],
  bills: [{ id: 'b1', account_id: 'a1', account, period: '2026-03', amount_cents: 1025, status: 'open' }],
  employees: [{ id: 'e1', name: 'Werknemer', phone: '+5971234567' },
    { id: 'e2', name: 'Collega', phone: '+5971234568' }], orders: [],
};
const shell = ({ children }) => <div>{children}</div>;
const clickText = (host, text) => [...host.querySelectorAll('button')].find((item) => item.textContent === text).click();

test('retries an uncertain order using the same stored request and shows delivery status', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousCrypto = globalThis.crypto;
  const previousCreateObjectURL = URL.createObjectURL;
  const previousRevokeObjectURL = URL.revokeObjectURL;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.crypto = { randomUUID: () => '820cc141-4bd0-4c33-80b1-e77bb38747a9' };
  URL.createObjectURL = jest.fn(() => 'blob:receipt');
  URL.revokeObjectURL = jest.fn();
  const order = { id: 'order-1', created_at: '2026-03-01', bills: overview.bills,
    recipients: [{ employee_id: 'e1', name: 'Werknemer', sms: { status: 'accepted' } }], printing: { status: 'unavailable' } };
  const get = jest.spyOn(api, 'get').mockImplementation((url) => Promise.resolve({
    data: url.endsWith('/receipt') ? { lines: [{ text: 'BETAALOPDRACHT', bold: true, align: 'center' }] }
      : url.endsWith('/receipt-image') ? new Blob(['image']) : overview,
  }));
  const post = jest.spyOn(api, 'post').mockRejectedValueOnce(new Error('Netwerkfout'))
    .mockImplementationOnce(() => { overview.orders = [order]; return Promise.resolve({ data: order }); });
  try {
    await act(async () => root.render(<KioskUtilityOrders Shell={shell} onClose={jest.fn()} />));
    await act(async () => clickText(host, 'Betaalopdracht'));
    const checks = host.querySelectorAll('input[type="checkbox"]');
    await act(async () => { checks[0].click(); checks[1].click(); checks[2].click(); });
    await act(async () => clickText(host, 'Betaalopdracht maken en versturen'));
    expect(host.querySelector('[role="alert"]')?.textContent || '').toBe('Netwerkfout');
    expect(post).toHaveBeenCalled();
    const first = post.mock.calls[0][1];
    expect(first.bill_ids).toEqual(['b1']);
    expect(first.employee_ids).toEqual(['e1', 'e2']);
    expect(JSON.parse(localStorage.getItem('utility-order-pending:test-company'))).toEqual(first);
    expect(host.textContent).toContain('eerdere opdracht is onbevestigd');
    await act(async () => clickText(host, 'Opdracht opnieuw controleren'));
    expect(post.mock.calls[1][1]).toEqual(first);
    expect(localStorage.getItem('utility-order-pending:test-company')).toBeNull();
    expect(host.textContent).toContain('Aangeboden aan sms-provider');
    expect(host.textContent).toContain('Niet beschikbaar');
    expect(host.textContent).toContain('BETAALOPDRACHT');
    expect(host.querySelector('img[alt^="Betaalopdracht"]').getAttribute('src')).toBe('blob:receipt');
    expect(get).toHaveBeenCalledWith('/utility-orders/order-1/receipt-image', { responseType: 'blob' });
  } finally {
    await act(async () => root.unmount());
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:receipt');
    host.remove(); get.mockRestore(); post.mockRestore(); localStorage.removeItem('utility-order-pending:test-company');
    overview.orders = [];
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    globalThis.crypto = previousCrypto;
    URL.createObjectURL = previousCreateObjectURL;
    URL.revokeObjectURL = previousRevokeObjectURL;
  }
});

test('paid status is changed without creating a cash transaction', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: overview });
  const put = jest.spyOn(api, 'put').mockResolvedValue({ data: {} });
  try {
    await act(async () => root.render(<KioskUtilityOrders Shell={shell} onClose={jest.fn()} />));
    await act(async () => clickText(host, 'Markeer als betaald'));
    expect(put).toHaveBeenCalledWith('/utility-orders/bills/b1/paid', { paid: true });
    expect(host.textContent).toContain('Het kasgeld is niet gewijzigd.');
  } finally {
    await act(async () => root.unmount());
    host.remove(); get.mockRestore(); put.mockRestore(); localStorage.removeItem('utility-order-pending:test-company');
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
