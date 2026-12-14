import { useEffect, useMemo, useState } from 'react';
import { Loader2, Printer } from 'lucide-react';
import { api, fmtMoney, formatError } from '../lib/api';
import { printTextLines } from '../lib/kiosk-print';
import { KtpPrintButton } from './KtpPrintButton';
import KioskTablePagination, { KIOSK_TABLE_PAGE_SIZE } from './KioskTablePagination';

function paths(item) {
  const id = encodeURIComponent(item.source_id);
  if (item.kind === 'payment') return {
    data: `/kiosk/payments/${id}/print-data`,
    remote: `/kiosk/print-log/by-payment/${id}/remote-print`,
  };
  if (item.kind === 'cash') return {
    data: `/kiosk/kasgeld/${id}/print-data`,
    remote: `/kiosk/kasgeld/${id}/remote-print`,
  };
  const kind = item.kind === 'deposit' ? 'received' : 'settlement';
  return {
    data: `/kiosk/deposits/${id}/print-data?kind=${kind}`,
    remote: `/kiosk/deposits/${id}/remote-print?kind=${kind}`,
  };
}

export default function KioskReceiptArchive({ employeeMode }) {
  const [items, setItems] = useState(null);
  const [error, setError] = useState('');
  const [kind, setKind] = useState('all');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [busy, setBusy] = useState(null);
  const [printError, setPrintError] = useState('');
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let active = true;
    setItems(null);
    setError('');
    api.get('/kiosk/receipt-archive').then(({ data }) => {
      if (!Array.isArray(data)) throw new Error('Ongeldige bongegevens ontvangen');
      if (active) setItems(data);
    }).catch((err) => {
      if (active) setError(formatError(err));
    });
    return () => { active = false; };
  }, [version]);

  const filtered = useMemo(() => (items || []).filter((item) => {
    const text = [item.description, item.receipt_number, item.tenant_name, item.apartment_number, item.employee_name]
      .filter(Boolean).join(' ').toLocaleLowerCase('nl-NL');
    return (kind === 'all' || item.kind === kind) && text.includes(search.trim().toLocaleLowerCase('nl-NL'));
  }), [items, kind, search]);

  const printLocal = async (item) => {
    setBusy(item.id);
    setPrintError('');
    try {
      const { data } = await api.get(paths(item).data);
      if (!Array.isArray(data.lines) || !data.lines.length) throw new Error('Bongegevens zijn niet beschikbaar');
      await printTextLines(data.lines, data);
    } catch (err) {
      setPrintError(formatError(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="mx-auto max-w-5xl rounded-2xl bg-white p-4 sm:p-5" data-testid="kiosk-receipt-archive">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xl font-black text-slate-900">Alle bonnen</h3>
        <button type="button" onClick={() => setVersion((v) => v + 1)}
          className="min-h-11 rounded-xl bg-slate-100 px-4 font-bold text-slate-700">Vernieuwen</button>
      </div>
      <p className="mt-1 text-sm text-slate-500">Ook eerdere huurperiodes. Bonnen worden opnieuw samengesteld uit de bewaarde gegevens.</p>
      <div className="mt-4 flex flex-wrap gap-2">
        {[['all', 'Alles'], ['payment', 'Betalingen'], ['deposit', 'Borg ontvangen'],
          ['settlement', 'Borgafrekening'], ['cash', 'Kasmutaties']].map(([value, label]) => (
          <button key={value} type="button" aria-pressed={kind === value} onClick={() => { setKind(value); setPage(1); }}
            className={`min-h-11 rounded-xl px-4 font-bold ${kind === value ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-700'}`}>
            {label}
          </button>
        ))}
      </div>
      <input value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} aria-label="Zoek bon"
        placeholder="Zoek op huurder, appartement of bonnummer" className="mt-3 min-h-11 w-full rounded-xl border border-slate-300 px-3 text-slate-900" />
      {error && <div role="alert" className="mt-4 text-red-700">{error} <button type="button" className="underline" onClick={() => setVersion((v) => v + 1)}>Opnieuw proberen</button></div>}
      {printError && <p role="alert" className="mt-4 text-red-700">{printError}</p>}
      {!error && items === null && <Loader2 className="mx-auto my-8 h-7 w-7 animate-spin text-[#FF5C00]" />}
      {items && filtered.length === 0 && <p className="my-8 text-center text-slate-500">Geen bonnen gevonden.</p>}
      <div className="mt-3 divide-y divide-slate-100">
        {filtered.slice((page - 1) * KIOSK_TABLE_PAGE_SIZE, page * KIOSK_TABLE_PAGE_SIZE).map((item) => {
          const printPaths = paths(item);
          const date = item.date ? new Date(item.date) : null;
          return (
            <div key={item.id} className="flex flex-wrap items-center gap-3 py-4" data-testid={`receipt-archive-${item.id}`}>
              <div className="min-w-0 flex-1">
                <p className="font-bold text-slate-900">{item.description}</p>
                <p className="text-sm text-slate-600">{[item.apartment_number && `${item.apartment_is_current ? 'Huidig: ' : ''}${item.apartment_number}`, item.tenant_name, item.receipt_number].filter(Boolean).join(' · ') || 'Geen huurder of bonnummer'}</p>
                <p className="text-xs text-slate-500">{[date && !Number.isNaN(date.getTime()) ? date.toLocaleDateString('nl-NL') : 'Datum onbekend', item.employee_name].filter(Boolean).join(' · ')}</p>
                {item.period_month && item.period_year && <p className="text-xs text-slate-500">Periode: {String(item.period_month).padStart(2, '0')}-{item.period_year}</p>}
              </div>
              <span className="font-black text-slate-900">{item.direction === 'out' ? '−' : ''}{fmtMoney(item.amount, item.currency)}</span>
              <KtpPrintButton log={{ id: item.id }} remotePath={printPaths.remote} onPrinted={() => {}} fetchPrinters={employeeMode} />
              <button type="button" disabled={busy === item.id} onClick={() => printLocal(item)}
                className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-[#FF5C00] px-4 font-bold text-white disabled:opacity-50">
                {busy === item.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Printer className="h-4 w-4" />} Afdrukken
              </button>
            </div>
          );
        })}
      </div>
      <KioskTablePagination count={filtered.length} page={page} setPage={setPage} unit="bonnen" label="Bonnenarchief pagina's" />
    </div>
  );
}
