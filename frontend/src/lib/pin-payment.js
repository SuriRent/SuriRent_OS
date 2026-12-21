export function isUnconfirmedPin(payment) {
  return payment?.method === 'pin' && payment.status !== 'approved';
}

export function unconfirmedPinLabel(payment) {
  if (payment.status === 'pending_approval') return 'Wacht op controle';
  if (payment.status === 'rejected') return 'Afgewezen';
  return 'Controle nodig';
}
