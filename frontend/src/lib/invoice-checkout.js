export function invoiceCheckoutApi(invoiceId, token) {
  const root = `/public/saas-invoice-checkout/${encodeURIComponent(invoiceId)}`;
  const options = { headers: { 'X-Invoice-Token': token } };
  return {
    root,
    options,
    payment: (provider, method, displayQr = false) => ({
      url: `${root}/payment`, body: { provider, method, display_qr: displayQr }, options,
    }),
    status: (provider, id) => `${root}/${provider}/status/${encodeURIComponent(id)}`,
    qr: (id) => `${root}/uni5pay/qr/${encodeURIComponent(id)}`,
  };
}
