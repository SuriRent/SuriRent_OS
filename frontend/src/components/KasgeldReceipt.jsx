import { useEffect, useRef, useState } from 'react';
import { Bluetooth, CheckCircle2, Loader2, Printer, Wifi } from 'lucide-react';
import { api, fmtMoney } from '../lib/api';
import { apkBridge, apkPrintMessage } from '../lib/kiosk-print';
import { paperWidth, printLinesBluetooth } from '../lib/bt-printer';
import { printWifiLines } from '../lib/wifi-printer';
import { usePrintOptions } from './PrintChoiceMenu';
import { trackKtpJob } from './KtpPrintToast';

const base = () => process.env.REACT_APP_BACKEND_URL || window.location.origin;

// Print-acties voor een kasgeld-bon: automatisch één keer naar alle actieve printers, plus handmatig opnieuw.
function useKasgeldPrint(entryId, kind = 'kasgeld') {
  const { builtIn, others, bt, wifi, remoteWifi = [] } = usePrintOptions(true);
  const [status, setStatus] = useState({});
  const set = (k, v) => setStatus((s) => ({ ...s, [k]: v }));
  const ktpJobs = useRef(new Set());
  const remoteJobs = useRef(new Map());

  // KT-V520 knopstatus volgt de bevestiging van de printer, niet alleen het verzenden.
  useEffect(() => {
    const onDone = (e) => {
      const d = e.detail || {};
      if (remoteJobs.current.has(d.job_id)) {
        const key = remoteJobs.current.get(d.job_id);
        remoteJobs.current.delete(d.job_id);
        setStatus((s) => ({ ...s, [key]: d.ok ? 'done' : 'error' }));
        return;
      }
      if (!ktpJobs.current.has(d.job_id)) return;
      ktpJobs.current.delete(d.job_id);
      setStatus((s) => ({ ...s, ktp: d.ok ? 'done' : 'error' }));
    };
    window.addEventListener('ktp-remote-print-done', onDone);
    return () => window.removeEventListener('ktp-remote-print-done', onDone);
  }, []);

  const printKtp = async () => {
    if (!others.length) return;
    set('ktp', 'sending');
    const res = await Promise.allSettled(others.map(async (p) => {
      const { data } = await api.post(`/kiosk/${kind}/${entryId}/remote-print`, { printer_id: p.id });
      ktpJobs.current.add(data.job_id);
      trackKtpJob(data.job_id, p.name);
    }));
    if (!res.some((r) => r.status === 'fulfilled')) set('ktp', 'error');
    else setTimeout(() => setStatus((st) => (st.ktp === 'sending' ? { ...st, ktp: 'error' } : st)), 20000);
  };
  const printBt = async () => {
    if (!bt) return;
    set('bt', 'sending');
    try {
      const { data } = await api.get(`/kiosk/${kind}/${entryId}/print-data`);
      await printLinesBluetooth(data.lines || []);
      set('bt', 'done');
    } catch { set('bt', 'error'); }
  };
  const printWifi = async () => {
    if (!wifi) return;
    set('wifi', 'sending');
    try {
      const { data } = await api.get(`/kiosk/${kind}/${entryId}/print-data`);
      if (!Array.isArray(data?.lines) || !data.lines.length) throw new Error('Bongegevens zijn niet beschikbaar.');
      await printWifiLines(data.lines, paperWidth());
      set('wifi', 'done');
    } catch (error) {
      console.warn('[kiosk-print] Wifi-bon niet bevestigd:', error);
      set('wifi', 'error');
    }
  };
  const printRemoteWifi = async (printer) => {
    const key = `remote-${printer.id}`;
    set(key, 'sending');
    try {
      const { data } = await api.post(`/kiosk/${kind}/${entryId}/remote-print`, { printer_id: printer.id });
      remoteJobs.current.set(data.job_id, key);
      trackKtpJob(data.job_id, printer.name);
      setTimeout(() => setStatus((state) => (state[key] === 'sending' ? { ...state, [key]: 'error' } : state)), 20000);
    } catch (error) {
      console.warn('[kiosk-print] Wifi-opdracht niet bevestigd:', error);
      set(key, 'error');
    }
  };
  const printBuiltIn = async () => {
    const bridge = apkBridge();
    if (!builtIn || !bridge) return;
    set('builtin', 'sending');
    try {
      const { data } = await api.get(`/kiosk/${kind}/${entryId}/print-data`);
      bridge(JSON.stringify(apkPrintMessage(`${base()}/api/kiosk/${kind}/${entryId}/receipt.png`, { ...data, printer: 'kt-v520' })));
      set('builtin', 'done');
    } catch { set('builtin', 'error'); }
  };
  return { builtIn, others, bt, wifi, remoteWifi, status, printKtp, printBt, printWifi, printRemoteWifi, printBuiltIn };
}

function PrintBtn({ testId, icon: Icon, label, state, onClick, className }) {
  return (
    <button type="button" onClick={onClick} disabled={state === 'sending'} data-testid={testId}
      className={`flex-1 min-w-0 h-11 px-3 rounded-xl font-bold text-sm text-white flex items-center justify-center gap-1.5 whitespace-nowrap active:scale-95 transition-transform disabled:opacity-60 ${className}`}>
      {state === 'sending' ? <Loader2 className="w-4 h-4 animate-spin" /> : state === 'done' ? <CheckCircle2 className="w-4 h-4" /> : <Icon className="w-4 h-4" />}
      {label}
    </button>
  );
}

export function KasgeldReceiptScreen({ entry, onDone }) {
  const p = useKasgeldPrint(entry.id);
  const [img, setImg] = useState(null);
  const auto = useRef({});

  useEffect(() => {
    let url;
    api.get(`/kiosk/kasgeld/${entry.id}/receipt.png`, { responseType: 'blob' })
      .then((r) => { url = URL.createObjectURL(r.data); setImg(url); }).catch(() => {});
    return () => url && URL.revokeObjectURL(url);
  }, [entry.id]);

  // Automatisch printen zodra een printer bekend is — per printersoort één keer.
  useEffect(() => {
    if (!p.wifi && p.builtIn && !auto.current.builtin) { auto.current.builtin = true; p.printBuiltIn(); }
    if (!p.wifi && p.others.length && !auto.current.ktp) { auto.current.ktp = true; p.printKtp(); }
    if (!p.wifi && p.bt && !auto.current.bt) { auto.current.bt = true; p.printBt(); }
    if (p.wifi && !auto.current.wifi) { auto.current.wifi = true; p.printWifi(); }
  }, [p.builtIn, p.others.length, p.bt, p.wifi]);

  const isIn = entry.type === 'in';
  return (
    <div className="flex flex-col items-center text-center gap-2.5" data-testid="kasgeld-receipt-screen">
      <CheckCircle2 className="w-10 h-10 text-emerald-500" />
      <div>
        <p className="text-lg font-black text-slate-900">Mutatie opgeslagen</p>
        <p className={`text-2xl font-black ${isIn ? 'text-emerald-600' : 'text-red-600'}`} data-testid="kasgeld-receipt-amount">
          {isIn ? '+' : '−'} {fmtMoney(entry.amount, entry.currency)}
        </p>
        <p className="text-xs text-slate-500">{isIn ? 'Inleg' : 'Opname'}{entry.description ? ` · ${entry.description}` : ''}</p>
      </div>
      <div className="w-full h-[40vh] min-h-[200px] flex items-center justify-center overflow-hidden rounded-xl border border-slate-200 bg-slate-50 p-1.5" data-testid="kasgeld-receipt-preview">
        {img ? <img src={img} alt="Kasgeld bon" className="h-full w-auto max-w-full object-contain" /> : <Loader2 className="w-5 h-5 animate-spin mx-auto my-6 text-slate-400" />}
      </div>
      <div className="w-full flex gap-2">
        {p.builtIn && <PrintBtn testId="kasgeld-print-builtin" icon={Printer} label="Ingebouwd" state={p.status.builtin}
          onClick={p.printBuiltIn} className="bg-[#FF5C00] hover:bg-[#E05200]" />}
        {p.others.length > 0 && <PrintBtn testId="kasgeld-print-ktp" icon={Wifi} label="KT-V520" state={p.status.ktp}
          onClick={p.printKtp} className="bg-slate-800 hover:bg-slate-900" />}
        {p.bt && <PrintBtn testId="kasgeld-print-bt" icon={Bluetooth} label="Bluetooth" state={p.status.bt}
          onClick={p.printBt} className="bg-blue-600 hover:bg-blue-700" />}
        {p.wifi && <PrintBtn testId="kasgeld-print-wifi" icon={Printer} label="Wifi-printer" state={p.status.wifi}
          onClick={p.printWifi} className="bg-blue-600 hover:bg-blue-700" />}
        {p.remoteWifi.map((printer) => <PrintBtn key={printer.id} testId={`kasgeld-print-remote-wifi-${printer.id}`} icon={Printer}
          label={printer.name} state={p.status[`remote-${printer.id}`]} onClick={() => p.printRemoteWifi(printer)} className="bg-blue-600 hover:bg-blue-700" />)}
      </div>
      {(p.status.wifi === 'error' || p.remoteWifi.some((printer) => p.status[`remote-${printer.id}`] === 'error')) &&
        <p role="alert" className="text-xs text-red-600">Afdruk niet bevestigd. Controleer of de bon al is afgedrukt voordat je opnieuw probeert.</p>}
      {!p.builtIn && !p.others.length && !p.bt && !p.wifi && !p.remoteWifi.length && (
        <p className="text-xs text-slate-500" data-testid="kasgeld-print-none">Geen printer actief</p>
      )}
      <button type="button" onClick={onDone} data-testid="kasgeld-receipt-done"
        className="w-full h-11 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold active:scale-95 transition-transform">
        Klaar
      </button>
    </div>
  );
}

// Borgbon na de verplichte borgbetaling van een nieuwe huurder.
export function DepositReceiptScreen({ deposit, invoicesCreated = 0, onDone, autoPrint = true }) {
  const p = useKasgeldPrint(deposit.id, 'deposits');
  const [img, setImg] = useState(null);
  const auto = useRef({});
  useEffect(() => {
    let url;
    api.get(`/kiosk/deposits/${deposit.id}/receipt.png`, { responseType: 'blob' })
      .then((r) => { url = URL.createObjectURL(r.data); setImg(url); }).catch(() => {});
    return () => url && URL.revokeObjectURL(url);
  }, [deposit.id]);
  useEffect(() => {
    if (!autoPrint) return;
    if (!p.wifi && p.builtIn && !auto.current.builtin) { auto.current.builtin = true; p.printBuiltIn(); }
    if (!p.wifi && p.others.length && !auto.current.ktp) { auto.current.ktp = true; p.printKtp(); }
    if (!p.wifi && p.bt && !auto.current.bt) { auto.current.bt = true; p.printBt(); }
    if (p.wifi && !auto.current.wifi) { auto.current.wifi = true; p.printWifi(); }
  }, [autoPrint, p.builtIn, p.others.length, p.bt, p.wifi]);
  return (
    <div className="flex flex-col items-center text-center gap-2.5" data-testid="deposit-receipt-screen">
      <CheckCircle2 className={`w-10 h-10 ${deposit.amount_due > 0 ? 'text-red-500' : 'text-emerald-500'}`} />
      {deposit.status && deposit.status !== 'held' ? (
        <div>
          <p className="text-lg font-black text-slate-900">Borgafrekening</p>
          {deposit.amount_due > 0 ? (
            <p className="text-2xl font-black text-red-600" data-testid="deposit-receipt-amount">Te betalen {fmtMoney(deposit.amount_due, deposit.currency)}</p>
          ) : (
            <p className="text-2xl font-black text-emerald-600" data-testid="deposit-receipt-amount">Terug {fmtMoney(deposit.refund_amount, deposit.currency)}</p>
          )}
        </div>
      ) : (
        <div>
          <p className="text-lg font-black text-slate-900">Borg ontvangen</p>
          <p className="text-2xl font-black text-emerald-600" data-testid="deposit-receipt-amount">{fmtMoney(deposit.amount, deposit.currency)}</p>
          <p className="text-xs text-slate-500">Contract is actief{invoicesCreated ? ` · ${invoicesCreated} factuur aangemaakt` : ' · facturen starten nu'}</p>
        </div>
      )}
      <div className="w-full h-[40vh] min-h-[200px] flex items-center justify-center overflow-hidden rounded-xl border border-slate-200 bg-slate-50 p-1.5">
        {img ? <img src={img} alt="Borgbon" className="h-full w-auto max-w-full object-contain" /> : <Loader2 className="w-5 h-5 animate-spin mx-auto my-6 text-slate-400" />}
      </div>
      <div className="w-full flex gap-2">
        {p.builtIn && <PrintBtn testId="deposit-print-builtin" icon={Printer} label="Ingebouwd" state={p.status.builtin} onClick={p.printBuiltIn} className="bg-[#FF5C00] hover:bg-[#E05200]" />}
        {p.others.length > 0 && <PrintBtn testId="deposit-print-ktp" icon={Wifi} label="KT-V520" state={p.status.ktp} onClick={p.printKtp} className="bg-slate-800 hover:bg-slate-900" />}
        {p.bt && <PrintBtn testId="deposit-print-bt" icon={Bluetooth} label="Bluetooth" state={p.status.bt} onClick={p.printBt} className="bg-blue-600 hover:bg-blue-700" />}
        {p.wifi && <PrintBtn testId="deposit-print-wifi" icon={Printer} label="Wifi-printer" state={p.status.wifi} onClick={p.printWifi} className="bg-blue-600 hover:bg-blue-700" />}
        {p.remoteWifi.map((printer) => <PrintBtn key={printer.id} testId={`deposit-print-remote-wifi-${printer.id}`} icon={Printer}
          label={printer.name} state={p.status[`remote-${printer.id}`]} onClick={() => p.printRemoteWifi(printer)} className="bg-blue-600 hover:bg-blue-700" />)}
      </div>
      {(p.status.wifi === 'error' || p.remoteWifi.some((printer) => p.status[`remote-${printer.id}`] === 'error')) &&
        <p role="alert" className="text-xs text-red-600">Afdruk niet bevestigd. Controleer of de bon al is afgedrukt voordat je opnieuw probeert.</p>}
      <button type="button" onClick={onDone} data-testid="deposit-receipt-done"
        className="w-full h-11 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold active:scale-95 transition-transform">Klaar</button>
    </div>
  );
}
