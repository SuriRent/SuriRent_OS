import { api } from './api';
import { getWifiPrinter, isWifiHelperPaired, isWifiPrinterEnabled, listWifiPrinters, printWifiLines } from './wifi-printer';
import { paperWidth } from './bt-printer';

const KEY = 'surirent_wifi_remote_printer';
const RETRY_MS = 10000;
const PING_MS = 20000;
let socket = null;
let timer = null;
let ping = null;
let started = false;
let generation = 0;
let connectingGeneration = null;
const jobs = new Map();
let status = { state: 'off', message: '' };

export function getWifiRemoteRegistration() {
  try {
    const data = JSON.parse(localStorage.getItem(KEY) || 'null');
    return data?.id && data?.token && data?.name ? data : null;
  } catch { return null; }
}
export const getWifiRemoteStatus = () => status;
function setStatus(state, message = '') {
  status = { state, message };
  window.dispatchEvent(new CustomEvent('wifi-remote-printer-status', { detail: status }));
}
function clearConnection() {
  clearTimeout(timer); timer = null;
  clearInterval(ping); ping = null;
  if (socket) {
    socket.onclose = null;
    socket.close();
    socket = null;
  }
}
function schedule() {
  if (started && getWifiRemoteRegistration() && isWifiPrinterEnabled()) {
    clearTimeout(timer);
    timer = setTimeout(connect, RETRY_MS);
  }
}
function send(message, connection = socket) {
  if (socket === connection && connection?.readyState === WebSocket.OPEN) {
    try { connection.send(JSON.stringify(message)); }
    catch (error) { console.warn('[wifi-printer] Status niet bevestigd:', error); }
  }
}
async function helperReady(expectedPrinter) {
  const selected = getWifiPrinter();
  if (!isWifiHelperPaired() || !selected) throw new Error('Koppel eerst de printerhulp en kies een Windows-printer.');
  if (expectedPrinter && selected !== expectedPrinter) throw new Error('De gekozen Windows-printer is gewijzigd. Verwijder de koppeling en koppel opnieuw.');
  const printers = await listWifiPrinters();
  if (!printers.some((printer) => printer.name === selected)) throw new Error('De gekozen Windows-printer is niet beschikbaar.');
}
async function handleJob(message, connection, registration) {
  const jobId = message.job_id;
  if (typeof jobId !== 'string' || !jobId || jobs.has(jobId)) return;
  jobs.set(jobId, true);
  if (jobs.size > 256) jobs.delete(jobs.keys().next().value);
  if (message.data?.template === 'contract_pdf') {
    const url = `${process.env.REACT_APP_BACKEND_URL || ''}/api/kiosk/wifi-contract-jobs/${encodeURIComponent(jobId)}`;
    const headers = { Authorization: `Bearer ${registration.token}` };
    let ok = false;
    try {
      if (registration.printer && getWifiPrinter() !== registration.printer) throw new Error('De gekozen Windows-printer is gewijzigd.');
      const response = await fetch(`${url}/pdf`, { headers, cache: 'no-store', credentials: 'omit' });
      if (!response.ok) throw new Error('Contract ophalen mislukt.');
      const { printWifiContract } = await import('./wifi-contract-print');
      await printWifiContract(await response.arrayBuffer(), registration.printer);
      ok = true;
    } catch (error) {
      console.warn('[wifi-printer] Contractafdruk niet bevestigd:', error);
    }
    try {
      const response = await fetch(`${url}/result`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ok }), cache: 'no-store', credentials: 'omit',
      });
      if (!response.ok) throw new Error('Status niet bevestigd.');
    } catch (error) {
      console.warn('[wifi-printer] Contractstatus niet bevestigd:', error);
    }
    return;
  }
  try {
    if (!Array.isArray(message.data?.lines) || !message.data.lines.length) throw new Error('Bongegevens zijn niet beschikbaar.');
    if (registration.printer && getWifiPrinter() !== registration.printer) throw new Error('De gekozen Windows-printer is gewijzigd.');
    await printWifiLines(message.data.lines, paperWidth());
    send({ type: 'REMOTE_PRINT_DONE', job_id: jobId, payment_id: message.payment_id, ok: true }, connection);
  } catch (error) {
    send({ type: 'REMOTE_PRINT_DONE', job_id: jobId, payment_id: message.payment_id, ok: false,
      error: `Afdruk niet bevestigd: ${error?.message || 'printerfout'}` }, connection);
  }
}
async function connect() {
  const registration = getWifiRemoteRegistration();
  if (!started || !registration || !isWifiPrinterEnabled() || socket) return;
  const current = generation;
  if (connectingGeneration === current) return;
  connectingGeneration = current;
  try {
    await helperReady(registration.printer);
    if (!started || current !== generation || socket) return;
    const url = `${(process.env.REACT_APP_BACKEND_URL || window.location.origin).replace(/^http/, 'ws')}/api/kiosk/ws`;
    const connection = new WebSocket(url);
    socket = connection;
    setStatus('connecting', 'Verbinding maken met SuriRent…');
    connection.onopen = () => {
      if (socket !== connection) return;
      send({ type: 'auth', role: 'printer', device_token: registration.token });
      ping = setInterval(async () => {
        try {
          await helperReady(registration.printer);
          if (socket === connection) send({ type: 'ping' });
        } catch (error) {
          if (socket !== connection) return;
          setStatus('error', error.message);
          clearConnection();
          schedule();
        }
      }, PING_MS);
    };
    connection.onmessage = (event) => {
      if (socket !== connection) return;
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message.type === 'printer_ready') setStatus('online', 'Beschikbaar voor andere apparaten.');
      else if (message.type === 'REMOTE_PRINT') handleJob(message, connection, registration);
    };
    connection.onclose = (event) => {
      if (socket !== connection) return;
      socket = null; clearInterval(ping); ping = null;
      if (event.code === 4401) {
        localStorage.removeItem(KEY);
        setStatus('error', 'De printerkoppeling is ingetrokken. Koppel opnieuw.');
      } else {
        setStatus('error', 'Printerverbinding verbroken; opnieuw verbinden…');
        schedule();
      }
    };
  } catch (error) {
    if (current !== generation) return;
    setStatus('error', error?.message || 'Printerverbinding mislukt.');
    schedule();
  } finally {
    if (connectingGeneration === current) connectingGeneration = null;
  }
}
function refresh() {
  generation += 1;
  clearConnection();
  if (!isWifiPrinterEnabled() || !getWifiRemoteRegistration()) {
    setStatus('off');
    return;
  }
  connect();
}
function onStorage(event) {
  if ([KEY, 'surirent_wifi_printer_enabled', 'surirent_printer_helper_token', 'surirent_wifi_printer'].includes(event.key)) refresh();
}
export function startWifiRemotePrinter() {
  if (started) return;
  started = true;
  window.addEventListener('wifi-printer-changed', refresh);
  window.addEventListener('storage', onStorage);
  refresh();
}
export function stopWifiRemotePrinter() {
  started = false;
  generation += 1;
  window.removeEventListener('wifi-printer-changed', refresh);
  window.removeEventListener('storage', onStorage);
  clearConnection();
  setStatus('off');
}
export async function registerWifiRemotePrinter() {
  if (getWifiRemoteRegistration()) throw new Error('Deze browser is al als printer gekoppeld.');
  const printer = getWifiPrinter();
  await helperReady(printer);
  const { data } = await api.post('/settings/kiosk-printers/wifi/register', { name: `Wifi: ${printer}`.slice(0, 40) });
  if (!data?.printer_id || !data?.device_token || !data?.name) throw new Error('Koppeling niet bevestigd. Controleer de printerlijst voordat je opnieuw probeert.');
  localStorage.setItem(KEY, JSON.stringify({ id: data.printer_id, token: data.device_token, name: data.name, printer }));
  refresh();
}
export async function disconnectWifiRemotePrinter() {
  const registration = getWifiRemoteRegistration();
  if (!registration) return;
  await api.delete(`/settings/kiosk-printers/${encodeURIComponent(registration.id)}`);
  localStorage.removeItem(KEY);
  refresh();
}
