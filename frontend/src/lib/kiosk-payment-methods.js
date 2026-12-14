import { useApiSWR } from './swr';

export function kioskPaymentMethods({ stripe, mope, uni5pay }, currency) {
  return [
    { v: 'contant', l: 'Contant', sub: 'Betaal met contant geld', accent: 'emerald' },
    { v: 'bank', l: 'Bankoverschrijving', sub: 'Overboeking naar bankrekening', accent: 'blue' },
    ...(stripe?.enabled && stripe.methods?.includes('card') ? [{ v: 'creditcard', l: 'Creditcard', sub: 'Direct betalen op dit scherm', accent: 'orange', stripe: 'card' }] : []),
    ...(stripe?.enabled && stripe.methods?.includes('ideal') ? [{ v: 'ideal', l: 'iDEAL', sub: 'Direct naar uw bank', accent: 'pink', stripe: 'ideal' }] : []),
    ...(mope?.enabled ? [{ v: 'mope', l: 'Mopé', sub: 'Scan de QR-code en betaal met Mopé', accent: 'orange' }] : []),
    ...(uni5pay?.enabled && currency === 'SRD' ? [
      ...(uni5pay.hosted_qr_supported && uni5pay.methods?.includes('qr') ? [{ v: 'uni5pay_qr', l: 'Uni5Pay+ QR', sub: 'Scan de QR-code met de Uni5Pay-app', accent: 'red', uni5pay: 'qr' }] : []),
      ...(uni5pay.methods?.includes('link') ? [{ v: 'uni5pay_link', l: 'Uni5Pay+', sub: 'Direct online betalen', accent: 'red', uni5pay: 'link' }] : []),
    ] : []),
  ];
}

export function useKioskPaymentMethods(currency) {
  const stripe = useApiSWR('/kiosk/stripe/config');
  const mope = useApiSWR('/kiosk/mope/config');
  const uni5pay = useApiSWR('/kiosk/uni5pay/config');
  const error = stripe.error || mope.error || uni5pay.error;
  const loading = !error && (!stripe.data || !mope.data || !uni5pay.data);
  return {
    methods: kioskPaymentMethods({
      stripe: stripe.error ? null : stripe.data,
      mope: mope.error ? null : mope.data,
      uni5pay: uni5pay.error ? null : uni5pay.data,
    }, currency),
    loading, error,
    retry: () => Promise.allSettled([stripe.mutate(), mope.mutate(), uni5pay.mutate()]),
  };
}
