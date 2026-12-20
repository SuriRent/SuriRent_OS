const BASE = 'http://127.0.0.1:39871';
const TOKEN = 'surirent_printer_helper_token';
const PRINTER = 'surirent_wifi_printer';
const ENABLED = 'surirent_wifi_printer_enabled';

export const isWifiPrinterEnabled = () => localStorage.getItem(ENABLED) === '1';
export const isWifiHelperPaired = () => !!localStorage.getItem(TOKEN);
export function setWifiPrinterEnabled(enabled) {
  if (enabled) localStorage.setItem(ENABLED, '1');
  else localStorage.removeItem(ENABLED);
  window.dispatchEvent(new Event('wifi-printer-changed'));
}

async function request(path, options = {}) {
  let response;
  try {
    response = await fetch(`${BASE}${path}`, {
      ...options, credentials: 'omit', cache: 'no-store',
      headers: { ...options.headers, ...(localStorage.getItem(TOKEN) ? { Authorization: `Bearer ${localStorage.getItem(TOKEN)}` } : {}) },
    });
  } catch {
    throw new Error('De printerhulp is niet bereikbaar. Start de SuriRent Windows-app en sta in je browser toegang tot dit apparaat of het lokale netwerk toe.');
  }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'De printerhulp kon de opdracht niet uitvoeren.');
  return data;
}

export async function connectWifiHelper() {
  const data = await request('/pair', { method: 'POST' });
  localStorage.setItem(TOKEN, data.token);
}

export async function listWifiPrinters() {
  return (await request('/printers')).printers;
}

export const getWifiPrinter = () => localStorage.getItem(PRINTER) || '';
export function saveWifiPrinter(printer) {
  localStorage.setItem(PRINTER, printer);
  window.dispatchEvent(new Event('wifi-printer-changed'));
}

export async function printWifiLines(lines, width) {
  const printer = getWifiPrinter();
  if (!printer) throw new Error('Kies eerst een Windows-printer op dit toestel.');
  await request('/print', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ printer, width, lines }),
  });
}

export async function printWifiDocument(pages, expectedPrinter) {
  const printer = getWifiPrinter();
  if (!printer) throw new Error('Kies eerst een Windows-printer op dit toestel.');
  if (expectedPrinter && printer !== expectedPrinter) throw new Error('De gekozen Windows-printer is gewijzigd. Probeer opnieuw.');
  await request('/print-document', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ printer, pages }),
  });
}
