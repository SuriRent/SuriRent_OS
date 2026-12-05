import { kioskPaymentMethods } from './kiosk-payment-methods';

test('only configured online methods augment the kiosk cash and bank methods', () => {
  expect(kioskPaymentMethods({
    stripe: { enabled: false, methods: ['card', 'ideal'] },
    mope: { enabled: false }, uni5pay: { enabled: false, methods: ['qr', 'link'] },
  }, 'SRD').map((method) => method.v)).toEqual(['contant', 'bank']);
  expect(kioskPaymentMethods({
    stripe: { enabled: true, methods: ['ideal'] },
    mope: { enabled: true }, uni5pay: { enabled: true, methods: ['qr'] },
  }, 'SRD').map((method) => method.v)).toEqual(['contant', 'bank', 'ideal', 'mope', 'uni5pay_qr']);
});

test.each(['EUR', 'USD'])('hides SRD-only Uni5Pay for %s without hiding Stripe', (currency) => {
  expect(kioskPaymentMethods({
    stripe: { enabled: true, methods: ['card', 'ideal'] },
    uni5pay: { enabled: true, methods: ['qr', 'link'] },
  }, currency).map((method) => method.v)).toEqual(['contant', 'bank', 'creditcard', 'ideal']);
});
