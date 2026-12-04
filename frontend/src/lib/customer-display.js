import { useEffect, useMemo, useRef, useState } from 'react';
import { api, formatError, MONTHS_NL } from './api';

const STORAGE_KEY = 'surirent_customer_display_pair';
export const CUSTOMER_METHOD_LABELS = {
  contant: 'Contant', creditcard: 'Creditcard', ideal: 'iDEAL', mope: 'Mopé',
  uni5pay_qr: 'Uni5Pay+ QR', uni5pay_link: 'Uni5Pay+',
};
const number = (value) => Math.max(0, Number(value) || 0);

export function customerDisplayState({ step, apartment, overview, selection, payload, payment, result, methods = [] }) {
  if (!['overview', 'pay', 'method', 'confirm', 'receipt'].includes(step)
      || !apartment?.tenant_id || overview?.tenant?.id !== apartment.tenant_id) return { stage: 'idle' };
  const currency = overview.balance?.currency || apartment.currency || 'SRD';
  const invoices = [
    ...(overview.open_invoices || []).map((invoice) => ({ ...invoice, display_status: 'overdue' })),
    ...(overview.current_invoices || []).map((invoice) => ({ ...invoice, display_status: 'due' })),
    ...(overview.future_invoices || []).map((invoice) => ({ ...invoice, display_status: 'future' })),
  ];
  const invoiceById = new Map(invoices.map((invoice) => [invoice.id, invoice]));
  const selectionMatches = selection?.tenant_id === apartment.tenant_id;
  const lines = step !== 'overview' && selectionMatches ? selection.lines : invoices.map((invoice) => ({
    key: invoice.id, label: invoice.description || `Huur ${MONTHS_NL[invoice.period_month - 1] || ''} ${invoice.period_year || ''}`.trim(),
    amount: number(invoice.outstanding), selected: false,
  }));
  return {
    stage: step, tenant_name: overview.tenant.name || '', apartment: apartment.number || '', currency,
    apartment_photo: /^(https:\/\/|\/api\/landing\/asset\/)/.test(apartment.photo_url || '') ? apartment.photo_url : '',
    total: number(step === 'overview' ? overview.total_due : step === 'pay'
      ? (selectionMatches ? selection.amount : 0) : payload?.amount),
    lines: lines.slice(0, 200).map((line) => {
      const invoice = invoiceById.get(String(line.key).replace(/^inv:/, ''));
      return {
        key: String(line.key).slice(0, 180), label: String(line.label).slice(0, 240),
        amount: number(line.amount), selected: Boolean(line.selected),
        due_date: String(invoice?.due_date || '').slice(0, 10), status: invoice?.display_status || 'due',
      };
    }),
    methods: step === 'method' ? methods.map((method) => method.v).filter((method) => CUSTOMER_METHOD_LABELS[method]) : [],
    payment: step === 'method' && payment ? {
      ...payment, ...(payment.message ? { message: String(payment.message).slice(0, 600) } : {}),
    } : null,
    receipt_number: step === 'receipt' ? String(result?.receipt_number || result?.payment?.receipt_number || '') : '',
  };
}

export function customerDisplayUrl(pair) {
  const url = new URL(window.location.href);
  url.pathname = url.pathname.replace(/\/kiosk\/?$/, '/kiosk/klant');
  url.search = `?display=${encodeURIComponent(pair.id)}`;
  url.hash = `token=${encodeURIComponent(pair.token)}`;
  return url.href;
}

export async function customerDisplayRequest(id, token, suffix = '', options = {}) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) controller.abort();
  const timer = setTimeout(abort, 6000);
  try {
    const response = await fetch(`${process.env.REACT_APP_BACKEND_URL || ''}/api/public/customer-displays/${encodeURIComponent(id)}${suffix}`, {
      ...options, signal: controller.signal, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
      headers: { 'X-Customer-Display-Token': token, ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
    });
    const data = await response.json();
    if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Klantenscherm niet beschikbaar.');
    return data;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
  }
}

function savedPair() {
  try { return JSON.parse(sessionStorage.getItem(STORAGE_KEY) || 'null'); }
  catch (error) { console.warn('[customer-display] Koppeling lezen mislukt:', error); return null; }
}

export function useCashierDisplay(state) {
  const [pair, setPair] = useState(savedPair);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState('');
  const [command, setCommand] = useState(null);
  const json = JSON.stringify(state);
  const snapshot = useMemo(() => ({
    ...JSON.parse(json),
    revision: Array.from(crypto.getRandomValues(new Uint32Array(4)), (value) => value.toString(16)).join('-'),
  }), [json]);
  const latest = useRef(snapshot);
  latest.current = snapshot;

  useEffect(() => {
    if (!pair) return undefined;
    let active = true;
    let timer;
    const controller = new AbortController();
    const publish = async () => {
      try {
        const { data } = await api.put(`/kiosk/customer-displays/${pair.id}`, latest.current, {
          signal: controller.signal, timeout: 6000,
        });
        if (!active) return;
        setConnected(data.connected);
        setError('');
        setCommand(data.command);
      } catch (failure) {
        if (!active) return;
        setConnected(false);
        setError(formatError(failure, 'Verbinding met klantenscherm onderbroken.'));
      }
      if (active) timer = setTimeout(publish, 500);
    };
    timer = setTimeout(publish, 0);
    return () => { active = false; clearTimeout(timer); controller.abort(); };
  }, [pair]);

  const create = async (name) => {
    let data;
    try { ({ data } = await api.post('/kiosk/customer-displays', { name })); }
    catch (failure) {
      if (failure.response?.status === 404) throw new Error('De klantenscherm-backend is nog niet beschikbaar. Rol eerst de backendupdate uit.');
      throw failure;
    }
    try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(data)); }
    catch (failure) { console.warn('[customer-display] Koppeling opslaan mislukt:', failure); }
    setPair(data);
    setCommand(null);
    setError('');
  };
  const disconnect = async () => {
    await api.delete(`/kiosk/customer-displays/${pair.id}`);
    try { sessionStorage.removeItem(STORAGE_KEY); }
    catch (failure) { console.warn('[customer-display] Koppeling verwijderen mislukt:', failure); }
    setPair(null);
    setConnected(false);
    setCommand(null);
    setError('');
  };
  return {
    pair, connected, error, create, disconnect,
    command: command?.revision === snapshot.revision && state.stage === 'method' && !state.payment ? command : null,
  };
}
