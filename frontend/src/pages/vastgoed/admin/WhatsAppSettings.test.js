import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../../../lib/api';
import { availableInstellingenSections } from './instellingenSections';
import { BudgetSmsForm } from './Settings';

jest.mock('react-router-dom', () => ({
  useLocation: jest.fn(), useNavigate: jest.fn(), useSearchParams: jest.fn(), Link: () => null,
}));
jest.mock('../../../lib/api', () => ({
  api: { get: jest.fn(), post: jest.fn(), put: jest.fn() },
  formatError: (error) => error?.message || 'Fout',
}));
jest.mock('../../../lib/swr', () => ({
  readSeed: () => null, writeSeed: (key, data) => data, prefetchApi: jest.fn(),
}));
jest.mock('../../../lib/auto-refresh', () => ({ useAutoRefresh: jest.fn() }));

test.each([false, true])('BudgetSMS wordt opgeslagen en veilig getest (platform=%s)', async (platform) => {
  expect(availableInstellingenSections({}).find((section) => section.id === 'messente').label).toBe('BudgetSMS');
  api.put.mockImplementation(async (path, data) => ({ data: { data } }));
  api.post.mockResolvedValue({ data: { ok: true, detail: 'Simulatie geslaagd' } });
  api.get.mockImplementation(async (path) => path.endsWith('/templates')
    ? { data: { password_reset: { label: 'Wachtwoordherstel', default: 'Code: {code}', fields: ['code'], required: ['code'], note: '' } } }
    : { data: { url: 'https://app.example.com/api/public/budgetsms/dlr' } });
  const host = document.createElement('div');
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<BudgetSmsForm initial={{ enabled: true, sms_provider: 'messente' }} platform={platform} />));
    const template = host.querySelector('[data-testid="sms-template-password_reset"]');
    expect(template.value).toBe('Code: {code}');
    if (platform) {
      expect(host.textContent).not.toContain('SMS-berichten aan huurders beginnen automatisch');
    } else {
      expect(host.textContent).toContain('SMS-berichten aan huurders beginnen automatisch');
    }
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(template, 'Herstel: {code}');
      template.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.textContent).not.toContain('GatewayAPI');
    expect(host.textContent).not.toContain('WhatsApp');
    expect(host.querySelector('[data-testid="budgetsms-handle"]').type).toBe('password');
    for (const [id, value] of [['budgetsms-username', 'user'], ['budgetsms-userid', '123'],
      ['budgetsms-handle', 'secret'], ['budgetsms-sender', 'SuriRent'], ['messente-test-number', '+5971234567']]) {
      const input = host.querySelector(`[data-testid="${id}"]`);
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }
    const prefix = platform ? '/superadmin' : '';
    await act(async () => host.querySelector('[data-testid="budgetsms-callback"]').click());
    expect(api.get).toHaveBeenLastCalledWith(`${prefix}/settings/messente/callback-url`);
    expect(host.querySelector('[aria-label="DLR-callback URL"]').value).toBe('https://app.example.com/api/public/budgetsms/dlr');
    await act(async () => host.querySelector('[data-testid="settings-save"]').click());
    expect(api.put).toHaveBeenLastCalledWith(`${prefix}/settings/messente`,
      expect.objectContaining({ budgetsms_userid: '123', budgetsms_handle: 'secret',
        sms_templates: { password_reset: 'Herstel: {code}' } }));
    expect(host.querySelector('[data-testid="budgetsms-simulate"]').checked).toBe(true);
    await act(async () => host.querySelector('[data-testid="settings-test"]').click());
    expect(api.post).toHaveBeenLastCalledWith(`${prefix}/settings/messente/test`,
      { to: '+5971234567', channel: 'sms', simulate: true, expected_sms_provider: 'budgetsms' });
    await act(async () => host.querySelector('[data-testid="budgetsms-simulate"]').click());
    await act(async () => host.querySelector('[data-testid="settings-test"]').click());
    expect(api.post).toHaveBeenLastCalledWith(`${prefix}/settings/messente/test`,
      { to: '+5971234567', channel: 'sms', simulate: false, expected_sms_provider: 'budgetsms' });
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
