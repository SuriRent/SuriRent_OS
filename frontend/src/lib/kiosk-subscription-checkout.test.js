import {
  kioskCheckoutBasePath, kioskCheckoutPaymentPath, kioskCheckoutReturnPath, kioskCheckoutSavedPath, saveKioskCheckout, clearKioskCheckout,
} from './kiosk-subscription-checkout';

beforeEach(() => sessionStorage.clear());

test('an explicit kiosk callback does not depend on saved browser storage', () => {
  expect(kioskCheckoutPaymentPath('invoice-123', '/c/bedrijf/kiosk?terminal=2#beheer'))
    .toBe('/c/bedrijf/kiosk?terminal=2&subscription_checkout=invoice-123#beheer');
  expect(kioskCheckoutPaymentPath('invoice-123', 'https://other.invalid/kiosk')).toBeNull();
});

test('the matching kiosk remains available without provider parameters, never for another invoice', () => {
  saveKioskCheckout('invoice-123', '/c/bedrijf/kiosk?terminal=2#beheer');
  expect(kioskCheckoutSavedPath('invoice-123')).toBe('/c/bedrijf/kiosk?terminal=2#beheer');
  expect(kioskCheckoutPaymentPath('invoice-123')).toBe('/c/bedrijf/kiosk?terminal=2&subscription_checkout=invoice-123#beheer');
  expect(kioskCheckoutSavedPath('another-invoice')).toBeNull();
  expect(kioskCheckoutPaymentPath('another-invoice')).toBeNull();
  clearKioskCheckout();
  expect(kioskCheckoutSavedPath('invoice-123')).toBeNull();
});

test.each(['stripe', 'uni5pay', 'mope'])('%s resumes only the matching invoice at its original kiosk', (provider) => {
  saveKioskCheckout('invoice-123', '/c/bedrijf/kiosk?terminal=2#beheer');
  const params = new URLSearchParams({
    provider, transaction_id: 'tx-123', pi: 'pi-123', method: 'card', provider_return: 'success',
    payment_intent_client_secret: 'not-forwarded', back: 'https://other.invalid',
  });
  const path = kioskCheckoutReturnPath('invoice-123', params);
  const url = new URL(path, window.location.origin);
  expect(url.pathname).toBe('/c/bedrijf/kiosk');
  expect(url.hash).toBe('#beheer');
  expect(url.searchParams.get('terminal')).toBe('2');
  expect(url.searchParams.get('subscription_checkout')).toBe('invoice-123');
  expect(url.searchParams.get('transaction_id')).toBe('tx-123');
  expect(url.searchParams.get('provider')).toBe(provider);
  expect(url.searchParams.has('payment_intent_client_secret')).toBe(false);
  expect(url.searchParams.has('back')).toBe(false);
  expect(kioskCheckoutReturnPath('another-invoice', params)).toBeNull();
  expect(kioskCheckoutBasePath(url)).toBe('/c/bedrijf/kiosk?terminal=2#beheer');
  clearKioskCheckout();
  expect(kioskCheckoutReturnPath('invoice-123', params)).toBeNull();
});

test.each(['https://other.invalid/kiosk', '//other.invalid/kiosk', '/admin', '/kiosk/huurder'])('cannot save a non-operator kiosk return URL: %s', (path) => {
  expect(() => saveKioskCheckout('invoice-123', path)).toThrow('ongeldig');
  expect(kioskCheckoutReturnPath('invoice-123', new URLSearchParams('provider=mope'))).toBeNull();
});
