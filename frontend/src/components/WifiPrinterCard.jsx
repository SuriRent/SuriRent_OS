import { useEffect, useState } from 'react';
import { connectWifiHelper, getWifiPrinter, listWifiPrinters, printWifiLines, saveWifiPrinter } from '../lib/wifi-printer';
import { paperWidth } from '../lib/bt-printer';
import { disconnectWifiRemotePrinter, getWifiRemoteRegistration, getWifiRemoteStatus, registerWifiRemotePrinter } from '../lib/wifi-remote-printer';

export function WifiPrinterCard() {
  const [printer, setPrinter] = useState(getWifiPrinter);
  const [printers, setPrinters] = useState([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [remote, setRemote] = useState(getWifiRemoteRegistration);
  const [remoteStatus, setRemoteStatus] = useState(getWifiRemoteStatus);
  useEffect(() => {
    const update = () => { setRemote(getWifiRemoteRegistration()); setRemoteStatus(getWifiRemoteStatus()); };
    window.addEventListener('wifi-remote-printer-status', update);
    return () => window.removeEventListener('wifi-remote-printer-status', update);
  }, []);

  const run = async (action) => {
    setBusy(true);
    setMessage('');
    try { await action(); } catch (error) { setMessage(error.message); } finally { setBusy(false); }
  };
  const connect = () => run(async () => {
    await connectWifiHelper();
    const list = await listWifiPrinters();
    setPrinters(list);
    setMessage(list.length ? 'Kies de printer voor dit toestel.' : 'Windows heeft geen printers gevonden.');
  });
  const test = () => run(async () => {
    await printWifiLines([
      { text: 'TESTBON', align: 'center', bold: true, size: 'large' },
      { text: `Printer: ${printer}` },
      { text: 'De printer werkt!', align: 'center', bold: true },
    ], paperWidth());
    setMessage('Testbon naar Windows verstuurd.');
  });

  return <div className="space-y-3" data-testid="wifi-printer-card">
    <p className="text-sm text-slate-600">Installeer de printer in Windows en laat de SuriRent Windows-app actief, ook wanneer je deze browser of PWA gebruikt. Sta de browser toegang tot dit apparaat of het lokale netwerk toe als daarom wordt gevraagd.</p>
    <button type="button" disabled={busy} onClick={connect} className="h-10 px-4 rounded-xl font-bold text-sm bg-blue-600 text-white disabled:opacity-50">
      Printerhulp verbinden en printers ophalen
    </button>
    {(printers.length > 0 || printer) && <label className="block text-sm font-bold">
      Windows-printer op dit toestel
      <select value={printer} disabled={!!remote || busy} onChange={(event) => { setPrinter(event.target.value); saveWifiPrinter(event.target.value); }}
        className="block w-full mt-2 p-2 rounded-lg border border-slate-200">
        <option value="">Kies een printer</option>
        {printer && !printers.some((item) => item.name === printer) && <option value={printer}>{printer}</option>}
        {printers.map((item) => <option key={item.name} value={item.name}>{item.displayName || item.name}</option>)}
      </select>
    </label>}
    {remote && <p className="text-xs text-slate-500">Verwijder eerst de koppeling voor andere apparaten om een andere Windows-printer te kiezen.</p>}
    {printer && <button type="button" disabled={busy} onClick={test} className="h-10 px-4 rounded-xl font-bold text-sm bg-slate-900 text-white disabled:opacity-50">Testbon</button>}
    <div className="border-t border-slate-200 pt-3 space-y-2">
      <p className="text-sm font-bold">Printen vanaf andere apparaten</p>
      <p className="text-sm text-slate-600">Laat deze browser of de Windows-app open en verbonden met internet. Opdrachten gaan alleen naar deze gekozen Windows-printer.</p>
      {remote ? <>
        <p className="text-sm" role="status">{remote.name}: {remoteStatus.message || 'niet verbonden'}</p>
        <button type="button" disabled={busy} onClick={() => run(disconnectWifiRemotePrinter)}
          className="h-10 px-4 rounded-xl font-bold text-sm bg-slate-100 text-slate-800 disabled:opacity-50">Koppeling verwijderen</button>
      </> : <button type="button" disabled={busy || !printer} onClick={() => run(registerWifiRemotePrinter)}
        className="h-10 px-4 rounded-xl font-bold text-sm bg-blue-600 text-white disabled:opacity-50">Beschikbaar maken voor andere apparaten</button>}
    </div>
    {message && <p role="status" className="text-sm text-slate-700">{message}</p>}
  </div>;
}
