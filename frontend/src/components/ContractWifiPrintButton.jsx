import { useEffect, useRef, useState } from 'react';
import { Loader2, Printer } from 'lucide-react';
import { api, formatError } from '../lib/api';
import { getWifiPrinter, isWifiPrinterEnabled } from '../lib/wifi-printer';
import { getWifiRemoteRegistration } from '../lib/wifi-remote-printer';

const WAIT_MS = 60000;

export default function ContractWifiPrintButton({ contract }) {
  const [choices, setChoices] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const choose = async (event) => {
    event.stopPropagation();
    if (choices) { setChoices(null); return; }
    setBusy(true); setMessage('');
    try {
      const { data } = await api.get('/settings/kiosk-printers/wifi/online');
      if (!Array.isArray(data)) throw new Error('Printerlijst is ongeldig.');
      const selected = isWifiPrinterEnabled() ? getWifiPrinter() : '';
      const own = getWifiRemoteRegistration()?.id;
      const remote = data.filter((printer) => printer.id !== own).map((printer) => ({ ...printer, remote: true }));
      const list = [...(selected ? [{ id: 'local', name: selected, remote: false }] : []), ...remote];
      if (!list.length) throw new Error('Geen wifi-printer beschikbaar. Controleer de printerinstellingen.');
      setChoices(list);
    } catch (error) {
      setMessage(formatError(error, 'Printerlijst ophalen mislukt.'));
    } finally { setBusy(false); }
  };

  const print = async (event, printer) => {
    event.stopPropagation();
    setChoices(null); setBusy(true); setMessage('');
    try {
      const id = encodeURIComponent(contract.id);
      if (!printer.remote) {
        const { data } = await api.get(`/contracts/${id}/wifi-print-pdf`, { responseType: 'arraybuffer' });
        const { printWifiContract } = await import('../lib/wifi-contract-print');
        await printWifiContract(data, printer.name);
      } else {
        const { data } = await api.post(`/contracts/${id}/wifi-remote-print`, { printer_id: printer.id });
        if (!data?.job_id) throw new Error('Opdracht niet bevestigd. Controleer de printer voordat je opnieuw probeert.');
        const deadline = Date.now() + WAIT_MS;
        let accepted = false;
        while (alive.current && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
          if (!alive.current) return;
          const result = await api.get(`/contracts/wifi-print-jobs/${encodeURIComponent(data.job_id)}`, { timeout: 10000 });
          if (result.data?.state === 'accepted') { accepted = true; break; }
          if (result.data?.state === 'failed') throw new Error('Afdruk niet bevestigd. Controleer de printer voordat je opnieuw probeert.');
        }
        if (!accepted) throw new Error('Geen antwoord van de printer. Controleer of het contract al is afgedrukt.');
      }
      if (alive.current) setMessage('Contract naar Windows verstuurd. Controleer de fysieke afdruk.');
    } catch (error) {
      if (alive.current) setMessage(`${formatError(error, 'Afdruk niet bevestigd.')} Controleer de printer voordat je opnieuw probeert.`);
    } finally { if (alive.current) setBusy(false); }
  };

  return <span className="relative inline-flex flex-col" onClick={(event) => event.stopPropagation()}>
    <button type="button" onClick={choose} disabled={busy} title="Contract op wifi-printer afdrukken"
      aria-label="Contract op wifi-printer afdrukken" data-testid={`contract-print-${contract.id}`}
      className="inline-flex min-h-10 items-center justify-center gap-1 rounded-xl bg-slate-100 px-3 text-sm font-bold text-slate-700 disabled:opacity-50">
      {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Printer className="h-4 w-4" />} Print
    </button>
    {choices && <span className="absolute right-0 top-full z-[100] min-w-[220px] rounded-xl border bg-white p-2 shadow-xl">
      {choices.map((printer) => <button key={printer.id} type="button" onClick={(event) => print(event, printer)}
        className="block w-full rounded-lg px-3 py-2 text-left text-sm text-slate-800 hover:bg-slate-100">
        {printer.name}{printer.remote ? ' (op afstand)' : ' (dit apparaat)'}
      </button>)}
    </span>}
    {message && <span role="status" className="max-w-[240px] text-xs text-slate-700">{message}</span>}
  </span>;
}
