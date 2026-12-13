import { act } from 'react';
import { createRoot } from 'react-dom/client';
import MyUrlCard from './MyUrlCard';
import { api } from '../lib/api';

test('keeps the tenant portal link and QR code without the A6 poster action', async () => {
  const previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const get = jest.spyOn(api, 'get').mockResolvedValue({
    data: { company_name: 'Voorbeeld', tenant_portal_url: 'https://example.com/huurder' },
  });
  try {
    await act(async () => root.render(<MyUrlCard />));
    const portal = host.querySelector('[data-testid="my-url-tenant-portal"]');
    expect(portal).not.toBeNull();
    expect(portal.querySelector('[data-testid="my-url-tenant-portal-qr"]')).not.toBeNull();
    expect(portal.querySelector('a').getAttribute('href')).toBe('https://example.com/huurder');
    expect(portal.querySelector('[data-testid="my-url-tenant-portal-print"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    get.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
  }
});
