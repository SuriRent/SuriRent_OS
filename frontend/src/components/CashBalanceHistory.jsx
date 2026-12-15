import { useEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { api, fmtMoney, formatError } from '../lib/api';

export default function CashBalanceHistory({
  kiosk = false, revision = 0, sourceItems, sourceBalances, compact = false, label = 'Oud saldo',
  open: controlledOpen, onOpenChange, hideTrigger = false,
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const open = controlledOpen === undefined ? localOpen : controlledOpen;
  const [date, setDate] = useState('');
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [stale, setStale] = useState(false);
  const request = useRef(0);
  const attempted = useRef(false);
  const lastRevision = useRef(revision);
  const lastSources = useRef([sourceItems, sourceBalances]);

  useEffect(() => {
    const invalidate = () => {
      request.current += 1;
      setLoading(false);
      setResult(null);
      setError('');
      if (attempted.current) setStale(true);
    };
    if (lastRevision.current !== revision || lastSources.current[0] !== sourceItems || lastSources.current[1] !== sourceBalances) {
      lastRevision.current = revision;
      lastSources.current = [sourceItems, sourceBalances];
      invalidate();
    }
    window.addEventListener('surirent:live-change', invalidate);
    return () => window.removeEventListener('surirent:live-change', invalidate);
  }, [revision, sourceItems, sourceBalances]);

  const check = async () => {
    if (!date || loading) return;
    const id = ++request.current;
    attempted.current = true;
    setLoading(true);
    setStale(false);
    setError('');
    setResult(null);
    try {
      const { data } = await api.get(kiosk ? '/kiosk/kasgeld/history' : '/kasgeld/history', { params: { date } });
      if (id === request.current) setResult(data);
    } catch (e) {
      if (id === request.current) setError(formatError(e));
    } finally {
      if (id === request.current) setLoading(false);
    }
  };
  const toggleOpen = () => {
    const nextOpen = !open;
    if (controlledOpen === undefined) setLocalOpen(nextOpen);
    onOpenChange?.(nextOpen);
  };

  return (
    <section className={compact ? 'w-full' : 'rounded-2xl border border-slate-200 bg-white p-4'} data-testid="cash-balance-history">
      {!hideTrigger && <div className={compact ? 'flex justify-end' : ''}>
        <button type="button" onClick={toggleOpen} aria-expanded={open}
          aria-label={compact ? 'Oud kassaldo bekijken' : undefined}
          className={compact
            ? 'inline-flex min-h-9 items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 text-xs font-bold text-slate-700 hover:border-slate-300 hover:bg-slate-50'
            : 'font-black text-slate-900'}>
          <span>{compact ? (open ? 'Sluiten' : label) : (open ? 'Oud kassaldo sluiten' : 'Oud kassaldo bekijken')}</span>
          {compact && <ChevronDown className={`h-4 w-4 shrink-0 text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`} />}
        </button>
      </div>}
      {open && <div className={compact
        ? 'mt-2 rounded-xl border border-slate-200 bg-white p-4 shadow-sm'
        : 'mt-3'}>
      <p className="mt-1 text-xs text-slate-600">
        Beschikbare dagen gebruiken een transactioneel vastgelegde momentopname. Ontbreekt die, dan tonen we een reconstructie op basis van de huidige gegevens; gewijzigde of verwijderde boekingen kunnen die onbetrouwbaar maken.
      </p>
      <div className="mt-3 flex flex-wrap items-end gap-2">
        <label className="text-sm font-bold text-slate-700">Datum
          <input type="date" value={date} onChange={(event) => {
            request.current += 1;
            attempted.current = false;
            setDate(event.target.value);
            setResult(null);
            setError('');
            setLoading(false);
            setStale(false);
          }} className="ml-2 rounded-lg border border-slate-300 p-2" />
        </label>
        <button type="button" onClick={check} disabled={!date || loading}
          className="min-h-10 rounded-xl bg-orange-500 px-4 font-bold text-white disabled:opacity-50">
          {loading ? 'Berekenen…' : 'Bekijk saldo'}
        </button>
      </div>
      {error && <p role="alert" className="mt-2 text-sm text-red-700">{error}</p>}
      {stale && <p role="status" className="mt-2 text-sm text-amber-800">De gegevens zijn vernieuwd. Bekijk het saldo opnieuw.</p>}
      {result && <div role="status" className="mt-3 text-sm font-bold text-slate-800">
        {result.source === 'snapshot'
          ? <p>Vastgelegde momentopname op {result.date} om {new Date(result.captured_at).toLocaleString('nl-SR', { timeZone: 'America/Paramaribo' })} (Surinaamse tijd)</p>
          : <p>Gereconstrueerd saldo op {result.date} · geen vastgelegde historische stand</p>}
        <div className="mt-1 flex flex-wrap gap-3">
          {['SRD', 'USD', 'EUR'].map((currency) => <span key={currency}>{fmtMoney(result.balances[currency], currency)}</span>)}
        </div>
      </div>}
      </div>}
    </section>
  );
}
