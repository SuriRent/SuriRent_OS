import { act } from 'react';
import { createRoot } from 'react-dom/client';
import ContractSignPage from './ContractSignPage';
import { api } from '../../lib/api';

jest.mock('react-router-dom', () => ({ useParams: () => ({ token: 'secret-token' }) }));
jest.mock('../../components/SignaturePad', () => ({ onChange }) => (
  <button type="button" onClick={() => onChange('data:image/png;base64,signature', true)}>Handtekening plaatsen</button>
));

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
  const preview = host.querySelector('[data-testid="sign-preview-pdf"]').getAttribute('href');
  expect(preview).toContain('/api/contracts/sign/secret-token/pdf');
  await act(async () => {
    host.querySelector('[data-testid="sign-pad"] button').click();
    host.querySelector('[data-testid="sign-accept"]').click();
  });
  await act(async () => host.querySelector('[data-testid="sign-submit"]').click());
  expect(api.post).toHaveBeenCalledWith('/contracts/sign/secret-token', expect.objectContaining({ signed_via: 'link' }));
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
