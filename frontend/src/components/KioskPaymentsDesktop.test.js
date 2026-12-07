import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../lib/api';
import KioskPaymentsDesktop from './KioskPaymentsDesktop';

test('desktop toont de huurdersfoto en initialen als geen foto beschikbaar is', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: [
    { id: 'a', name: 'Ada Lovelace', avatar_url: '/images/ada.jpg' },
    { id: 'b', name: 'Bo Bakker' },
  ] });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<KioskPaymentsDesktop
      items={[
        { id: '1', tenant_id: 'a', tenant_name: 'Ada Lovelace', amount: 10, currency: 'SRD' },
        { id: '2', tenant_id: 'b', tenant_name: 'Bo Bakker', amount: 20, currency: 'SRD' },
      ]}
      pending={[]} search="" year={2026} month={0} methodLabels={{}} page={1} detailPage={1}
      setPage={() => {}} setDetailPage={() => {}} />));
    const ada = host.querySelector('[data-testid="kiosk-pay-tenant-tenant:a"] [data-testid="tenant-photo"]');
    const bo = host.querySelector('[data-testid="kiosk-pay-tenant-tenant:b"] [data-testid="tenant-photo"]');
    expect(get).toHaveBeenCalledWith('/tenants');
    expect(ada.querySelector('img').getAttribute('src')).toContain('/images/ada.jpg');
    expect(bo.textContent).toBe('BB');
    await act(async () => ada.querySelector('img').dispatchEvent(new Event('error')));
    expect(ada.textContent).toBe('AL');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
