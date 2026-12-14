import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../lib/api';
import { KioskContractSignModal } from './KioskContractSign';

jest.mock('./SignaturePad', () => () => <div />);

test.each([
  [null, false],
  [10, true],
])('requires an explicit payment day before signing: %s', async (paymentDay, canSign) => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  jest.spyOn(api, 'get').mockResolvedValue({ data: {
    contract: { payment_day: paymentDay, sign_token: 'token' },
    apartment: {}, tenant: { name: 'Demo' },
  } });
  const Shell = ({ children, footer }) => <div>{children}{footer}</div>;
  await act(async () => root.render(<KioskContractSignModal Shell={Shell} tenantId="tenant" onClose={() => {}} />));
  expect(!!host.querySelector('[data-testid="contract-sign-submit"]')).toBe(canSign);
  expect(!!host.querySelector('[role="alert"]')).toBe(!canSign);
  await act(async () => root.unmount());
  host.remove();
  globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  jest.restoreAllMocks();
});
