import { act } from 'react';
import { createRoot } from 'react-dom/client';
import SettingsPage from './Settings';
import { api } from '../../../lib/api';
import { useAutoRefresh } from '../../../lib/auto-refresh';

jest.mock('../../../lib/api', () => ({
  api: { get: jest.fn(), put: jest.fn(), post: jest.fn() },
  formatError: (error) => error.message,
}));
jest.mock('../../../lib/swr', () => ({ readSeed: () => null, writeSeed: (_key, value) => value }));
jest.mock('../../../lib/auto-refresh', () => ({ useAutoRefresh: jest.fn() }));

const smtp = {
  enabled: true, host: 'smtp.example.com', port: 587, username: 'info@example.com',
  password: '', from_name: 'Voorbeeld', from_email: 'info@example.com', use_tls: true,
};

test('kiosk bewaart en test de SMTP-instellingen zonder invoer bij verversen te verliezen', async () => {
  api.get.mockResolvedValue({ data: { smtp } });
  let finishSave;
  api.put.mockImplementation(() => new Promise((resolve) => { finishSave = resolve; }));
  api.post.mockResolvedValue({ data: { ok: true, detail: 'Test e-mail verzonden' } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SettingsPage initialSection="smtp" hideSubNav kiosk />));
    const enabled = host.querySelector('[data-testid="smtp-enabled"]');
    expect(enabled.getAttribute('aria-checked')).toBe('true');
    await act(async () => enabled.click());
    expect(enabled.getAttribute('aria-checked')).toBe('false');
    await act(async () => enabled.click());
    expect(enabled.getAttribute('aria-checked')).toBe('true');
    const hostInput = host.querySelector('[data-testid="smtp-host"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(hostInput, 'mail.voorbeeld.sr');
      hostInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const refresh = useAutoRefresh.mock.calls[useAutoRefresh.mock.calls.length - 1][0];
    await act(async () => refresh());
    expect(hostInput.value).toBe('mail.voorbeeld.sr');

    await act(async () => host.querySelector('[data-testid="settings-save"]').click());
    expect(api.put).toHaveBeenCalledWith('/settings/smtp', expect.objectContaining({ host: 'mail.voorbeeld.sr' }));
    expect(host.querySelector('[data-testid="smtp-kiosk-card"]').disabled).toBe(true);
    await act(async () => finishSave({ data: { data: { ...smtp, host: 'mail.voorbeeld.sr' } } }));
    expect(host.querySelector('[data-testid="smtp-kiosk-card"]').disabled).toBe(false);
    await act(async () => host.querySelector('[data-testid="settings-test"]').click());
    expect(api.post).toHaveBeenCalledWith('/settings/smtp/test', undefined);
    expect(host.querySelector('[role="status"]').textContent).toContain('Test e-mail verzonden');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('gewone instellingen behouden hun oorspronkelijke SMTP-weergave', async () => {
  api.get.mockResolvedValue({ data: { smtp } });
  const host = document.createElement('div');
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SettingsPage initialSection="smtp" hideSubNav />));
    expect(host.querySelector('[data-testid="smtp-kiosk-page"]')).toBeNull();
    expect(host.querySelector('[data-testid="settings-save"]').textContent).toContain('Bewaar');
    expect(host.querySelector('[data-testid="smtp-password"]').type).toBe('password');
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
