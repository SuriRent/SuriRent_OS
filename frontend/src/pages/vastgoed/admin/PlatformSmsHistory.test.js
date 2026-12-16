import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { PlatformSmsHistory } from './SaasSettings';
import { api } from '../../../lib/api';

jest.mock('../../../lib/api', () => ({ api: { get: jest.fn() }, formatError: String }));
jest.mock('./Settings', () => ({ MessenteForm: () => null }));
jest.mock('./ApkReleases', () => () => null);

let host;
let root;
let previousActEnvironment;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  jest.clearAllMocks();
});

test('shows missing numbers and unconfirmed delivery without claiming success', async () => {
  api.get.mockResolvedValue({ data: [
    { email: 'owner@example.test', purpose: 'Proefherinnering', status: 'missing_number', created_at: '2026-12-12T12:00:00Z' },
    { email: 'admin@example.test', purpose: 'Websitecontact', status: 'unconfirmed', created_at: '2026-12-12T12:00:00Z' },
    { email: 'owner@example.test', purpose: 'Nieuwe abonnementsfactuur', status: 'not_payable', created_at: '2026-12-12T12:00:00Z' },
  ] });
  await act(async () => root.render(<PlatformSmsHistory />));
  expect(host.textContent).toContain('Geen sms-nummer');
  expect(host.textContent).toContain('Verzending niet bevestigd');
  expect(host.textContent).toContain('Factuur niet meer betaalbaar');
  expect(host.textContent).toContain('owner@example.test');
  expect(host.textContent).not.toContain('Afgeleverd');
});

test('shows an error when history cannot be loaded', async () => {
  api.get.mockRejectedValue(new Error('Niet beschikbaar'));
  await act(async () => root.render(<PlatformSmsHistory />));
  expect(host.querySelector('[role="alert"]').textContent).toContain('Niet beschikbaar');
});
