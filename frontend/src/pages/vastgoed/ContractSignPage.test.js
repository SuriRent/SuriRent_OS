import { act } from 'react';
import { createRoot } from 'react-dom/client';
import ContractSignPage from './ContractSignPage';
import { api } from '../../lib/api';
import { setIosStatusBar } from '../../lib/ios-status-bar';

jest.mock('react-router-dom', () => ({ useParams: () => ({ token: 'secret-token' }) }));
jest.mock('../../lib/ios-status-bar', () => ({ setIosStatusBar: jest.fn() }));
jest.mock('../../components/ContractPdfViewer', () => ({ url, onClose }) => (
  <div role="dialog" aria-label="Contract bekijken">
    <span data-testid="contract-preview-url">{url}</span>
    <button type="button" onClick={onClose}>Contract sluiten</button>
  </div>
));
jest.mock('../../components/SignaturePad', () => ({ onChange }) => (
  <button type="button" onClick={() => onChange('data:image/png;base64,signature', true)}>Handtekening plaatsen</button>
));

test('matches the browser background to the contract page and restores it on exit', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const htmlColor = document.documentElement.style.backgroundColor;
  const bodyColor = document.body.style.backgroundColor;
  const meta = document.createElement('meta');
  meta.name = 'theme-color';
  meta.content = '#FF5C00';
  document.head.appendChild(meta);
  document.documentElement.style.backgroundColor = '#FF5C00';
  document.body.style.backgroundColor = '#FF5C00';
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  let mounted = true;
  jest.spyOn(api, 'get').mockResolvedValue({ data: {
    contract: {}, tenant: {}, apartment: {}, already_signed: false,
  } });
  setIosStatusBar.mockImplementation((color) => { meta.content = color; });
  try {
    await act(async () => root.render(<ContractSignPage />));
    expect(document.documentElement.style.backgroundColor).toBe('rgb(255, 247, 240)');
    expect(document.body.style.backgroundColor).toBe('rgb(255, 247, 240)');
    expect(setIosStatusBar).toHaveBeenCalledWith('#FFF7F0');
    expect(meta.content).toBe('#FFF7F0');
    await act(async () => root.unmount());
    mounted = false;
    expect(document.documentElement.style.backgroundColor).toBe('rgb(255, 92, 0)');
    expect(document.body.style.backgroundColor).toBe('rgb(255, 92, 0)');
    expect(meta.content).toBe('#FF5C00');
  } finally {
    if (mounted) await act(async () => root.unmount());
    document.documentElement.style.backgroundColor = htmlColor;
    document.body.style.backgroundColor = bodyColor;
    meta.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    setIosStatusBar.mockReset();
    jest.restoreAllMocks();
  }
});

test('shows the same token-protected PDF before and after signing', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  jest.spyOn(api, 'get').mockResolvedValue({ data: {
    contract: { id: 'contract-id', contract_number: 'HC1', start_date: '2026-01-01' },
    tenant: { name: 'Test huurder' }, apartment: { number: '1' }, already_signed: false,
  } });
  jest.spyOn(api, 'post').mockResolvedValue({ data: {} });

  await act(async () => root.render(<ContractSignPage />));
  expect(host.querySelector('[data-testid="sign-accept"]')).toBeNull();
  expect(host.textContent).toContain('Door op Ondertekenen te drukken gaat u akkoord');
  expect(host.querySelector('[data-testid="sign-submit"]').disabled).toBe(true);
  await act(async () => host.querySelector('[data-testid="sign-pad"] button').click());
  expect(host.querySelector('[data-testid="sign-submit"]').disabled).toBe(false);
  await act(async () => host.querySelector('[data-testid="sign-preview-pdf"]').click());
  const preview = host.querySelector('[data-testid="contract-preview-url"]').textContent;
  expect(preview).toContain('/api/contracts/sign/secret-token/pdf');
  await act(async () => host.querySelector('[role="dialog"] button').click());
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  expect(host.querySelector('[data-testid="sign-submit"]').disabled).toBe(false);
  expect(api.post).not.toHaveBeenCalled();
  await act(async () => host.querySelector('[data-testid="sign-submit"]').click());
  expect(api.post).toHaveBeenCalledWith('/contracts/sign/secret-token', expect.objectContaining({
    signed_via: 'link', accept: true, signature_png: 'data:image/png;base64,signature',
  }));
  expect(host.querySelector('[data-testid="sign-download"]').getAttribute('href')).toBe(preview);

  await act(async () => root.unmount());
  host.remove();
  globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  jest.restoreAllMocks();
});

test('warns before signing when the recorded deposit differs', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  jest.spyOn(api, 'get').mockResolvedValue({ data: {
    contract: { id: 'contract-id', contract_number: 'HC1', start_date: '2026-01-01' },
    tenant: { name: 'Test huurder' }, apartment: { number: '1' }, already_signed: false,
    deposit_warning: 'De geregistreerde borg verschilt van het contract.',
  } });
  try {
    await act(async () => root.render(<ContractSignPage />));
    expect(host.querySelector('[data-testid="sign-deposit-warning"]').textContent).toContain('Neem contact op');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    jest.restoreAllMocks();
  }
});
