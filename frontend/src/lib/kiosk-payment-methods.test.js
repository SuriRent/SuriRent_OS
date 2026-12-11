import { kioskPaymentMethods } from './kiosk-payment-methods';

test('only configured online methods augment the kiosk cash and bank methods', () => {
  expect(kioskPaymentMethods({
    stripe: { enabled: false, methods: ['card', 'ideal'] },
    mope: { enabled: false }, uni5pay: { enabled: false, methods: ['qr', 'link'] },
  }, 'SRD').map((method) => method.v)).toEqual(['contant', 'bank']);
  expect(kioskPaymentMethods({
    stripe: { enabled: true, methods: ['ideal'] },
    mope: { enabled: true }, uni5pay: { enabled: true, methods: ['qr'], hosted_qr_supported: true },
  }, 'SRD').map((method) => method.v)).toEqual(['contant', 'bank', 'ideal', 'mope', 'uni5pay_qr']);
});

test.each(['EUR', 'USD'])('hides SRD-only Uni5Pay for %s without hiding Stripe', (currency) => {
  expect(kioskPaymentMethods({
    stripe: { enabled: true, methods: ['card', 'ideal'] },
    uni5pay: { enabled: true, methods: ['qr', 'link'], hosted_qr_supported: true },
  }, currency).map((method) => method.v)).toEqual(['contant', 'bank', 'creditcard', 'ideal']);
});

test('an older backend cannot offer the legacy direct QR while the payment link remains available', () => {
  expect(kioskPaymentMethods({
    uni5pay: { enabled: true, methods: ['qr', 'link'] },
  }, 'SRD').map((method) => method.v)).toEqual(['contant', 'bank', 'uni5pay_link']);
});

test('keeps both Uni5Pay methods available to other payment flows', () => {
  expect(kioskPaymentMethods({
    uni5pay: { enabled: true, methods: ['qr', 'link'], hosted_qr_supported: true },
  }, 'SRD').map((method) => method.v)).toEqual(['contant', 'bank', 'uni5pay_qr', 'uni5pay_link']);
});
