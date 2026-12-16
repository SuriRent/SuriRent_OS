import { act } from 'react';
import { createRoot } from 'react-dom/client';
import SaaSInvoiceCheckout from './SaaSInvoiceCheckout';

jest.mock('react-router-dom', () => ({ useParams: () => ({ invoiceId: 'invoice-123' }) }));
jest.mock('./SaaSRegistrationPayment', () => ({ guestToken }) => <span>{guestToken}</span>);

test('keeps the capability for the provider return without sending it in the URL', async () => {
  sessionStorage.clear();
  window.history.replaceState({}, '', '/saas/factuur-betalen/invoice-123#signed.token.value');
  const host = document.createElement('div');
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SaaSInvoiceCheckout />));
    expect(host.textContent).toBe('signed.token.value');
    expect(window.location.hash).toBe('');
    expect(sessionStorage.getItem('saas-invoice-checkout:invoice-123')).toBe('signed.token.value');
    await act(async () => root.unmount());
    window.history.replaceState({}, '', '/saas/factuur-betalen/invoice-123?provider=mope&transaction_id=tx');
    const returned = createRoot(host);
    await act(async () => returned.render(<SaaSInvoiceCheckout />));
    expect(host.textContent).toBe('signed.token.value');
    await act(async () => returned.unmount());
  } finally {
    sessionStorage.clear();
    window.history.replaceState({}, '', '/');
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
