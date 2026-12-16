import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import SaaSRegistrationPayment from './SaaSRegistrationPayment';

export default function SaaSInvoiceCheckout() {
  const { invoiceId } = useParams();
  const [token] = useState(() => {
    const key = `saas-invoice-checkout:${invoiceId}`;
    try {
      const fragment = window.location.hash.slice(1);
      if (fragment && fragment.length <= 2048 && /^[A-Za-z0-9._-]+$/.test(fragment)) {
        sessionStorage.setItem(key, fragment);
        window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
        return fragment;
      }
      return sessionStorage.getItem(key) || '';
    } catch {
      return '';
    }
  });
  useEffect(() => {
    if (typeof window.__hidePwaSplash === 'function') window.__hidePwaSplash();
  }, []);
  if (!token) return <main className="p-8" role="alert">
    De betaallink ontbreekt of kan niet worden bewaard. Open de link opnieuw vanuit de factuur.
  </main>;
  return <SaaSRegistrationPayment guestToken={token} />;
}
