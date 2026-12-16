import { api } from './api';
import { hostConfirm } from '../components/EmbedConfirm';

export function newCashRequestId() {
  if (!globalThis.crypto?.getRandomValues) throw new Error('Deze browser kan geen veilig betaalverzoek aanmaken.');
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function postPaymentWithOnlineWarning(url, payload) {
  try {
    return await api.post(url, payload);
  } catch (error) {
    const detail = error?.response?.data?.detail;
    if (payload.method !== 'contant' || detail?.code !== 'online_payment_risk') throw error;
    if (!await hostConfirm(detail.message)) throw new Error('De contante betaling is niet geregistreerd.');
    return api.post(url, { ...payload, acknowledge_online_payment_risk: true });
  }
}
