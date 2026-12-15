import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2, ClipboardCheck, Loader2, Wallet, X } from 'lucide-react';
import { api, formatError, fmtMoney } from '../../../lib/api';
import { useApiSWR } from '../../../lib/swr';

const CURRENCIES = ['SRD', 'USD', 'EUR'];
const EMPTY_BALANCES = { SRD: '', USD: '', EUR: '' };
const STATUS_LABELS = {
  balanced: 'In balans',
  pending_approval: 'Wacht op goedkeuring',
  approved: 'Verschil goedgekeurd',
  stale: 'Verouderd — nieuwe telling nodig',
};

function makeRequestId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  if (!globalThis.crypto?.getRandomValues) {
    throw new Error('Deze browser kan geen veilige kas-tellingcode maken. Vernieuw de pagina en probeer het opnieuw.');
  }
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function signedMoney(value, currency) {
  const amount = Number(value) || 0;
  return `${amount > 0 ? '+' : amount < 0 ? '−' : ''}${fmtMoney(Math.abs(amount), currency)}`;
}

function formatCountDate(value) {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime())
    ? date.toLocaleString('nl-NL', { dateStyle: 'short', timeStyle: 'short' })
    : 'tijdstip onbekend';
}

export default function CashReconciliation({ onChanged, triggerTarget, canManage = true }) {
  const { data, error: loadError, isLoading, mutate } = useApiSWR('/kasgeld/reconciliation');
  const [editing, setEditing] = useState(false);
  const [counted, setCounted] = useState(EMPTY_BALANCES);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const requestId = useRef(null);
  const requestPayload = useRef(null);
  const counts = data?.counts || [];
  const latestCount = counts[0];
  const status = loadError || data?.cash_error
    ? 'Tijdelijk niet beschikbaar'
    : isLoading
      ? 'Status laden…'
      : latestCount
        ? `${STATUS_LABELS[latestCount.status] || 'Telling vastgelegd'} · ${formatCountDate(latestCount.recorded_at)}`
        : data?.expected_balances
          ? 'Nog niet geteld'
          : 'Verwacht kassaldo niet beschikbaar';
  const needsAttention = Boolean(loadError || data?.cash_error || (!isLoading && (
    !data?.expected_balances || !latestCount || ['pending_approval', 'stale'].includes(latestCount.status)
  )));
  const closeDialog = () => {
    setEditing(false);
    setError('');
  };

  const submitCount = async (event) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    const payload = {
      counted_balances: Object.fromEntries(CURRENCIES.map((currency) => [
        currency, Number(counted[currency]),
      ])),
      note,
    };
    const fingerprint = JSON.stringify(payload);
    try {
      if (!requestId.current || requestPayload.current !== fingerprint) {
        requestId.current = makeRequestId();
        requestPayload.current = fingerprint;
      }
      await api.post('/kasgeld/reconciliation', { ...payload, request_id: requestId.current });
      setEditing(false);
      setCounted(EMPTY_BALANCES);
      setNote('');
      requestId.current = null;
      requestPayload.current = null;
      await mutate();
    } catch (requestError) {
      setError(formatError(requestError));
    } finally {
      setBusy(false);
    }
  };

  const approve = async (count) => {
    const difference = CURRENCIES
      .filter((currency) => Number(count.differences?.[currency]) !== 0)
      .map((currency) => `${currency}: ${signedMoney(count.differences[currency], currency)}`)
      .join(', ');
    if (!window.confirm(`Keur dit kasverschil apart goed? ${difference}`)) return;
    setBusy(true);
    setError('');
    try {
      await api.post(`/kasgeld/reconciliation/${encodeURIComponent(count.id)}/approve`);
      await mutate();
      if (onChanged) await onChanged();
    } catch (requestError) {
      setError(formatError(requestError));
      try {
        await mutate();
      } catch (refreshError) {
        setError(`${formatError(requestError)} · Vernieuwen mislukt: ${formatError(refreshError)}`);
      }
    } finally {
      setBusy(false);
    }
  };

  const removeCount = async (count) => {
    if (!window.confirm('Deze telling verwijderen? Het kassaldo verandert niet.')) return;
    setBusy(true);
    setError('');
    try {
      await api.delete(`/kasgeld/reconciliation/${encodeURIComponent(count.id)}`);
      await mutate();
    } catch (requestError) {
      setError(formatError(requestError));
      try {
        await mutate();
      } catch (refreshError) {
        setError(`${formatError(requestError)} · Vernieuwen mislukt: ${formatError(refreshError)}`);
      }
    } finally {
      setBusy(false);
    }
  };

  const triggerLabel = triggerTarget ? 'Kascontrole' : data?.cash_error ? 'Tellingen bekijken' : 'Kas tellen';
  const trigger = <button type="button" onClick={() => { setEditing(true); setError(''); }}
    disabled={(!data?.expected_balances && !data?.cash_error) || loadError || isLoading}
    aria-label={triggerTarget ? `${triggerLabel} — ${status}` : undefined}
    title={triggerTarget ? `Kluiscontrole: ${status}` : undefined}
    data-testid="cash-reconciliation-start"
    className={`min-h-9 shrink-0 bg-slate-900 text-xs font-bold text-white hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50 ${triggerTarget ? 'relative inline-flex h-10 w-10 items-center justify-center rounded-xl' : 'rounded-lg px-3'}`}>
    {triggerTarget ? <ClipboardCheck aria-hidden="true" className="h-5 w-5" /> : triggerLabel}
    {triggerTarget && needsAttention && <span aria-hidden="true" data-testid="cash-reconciliation-indicator"
      className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full bg-orange-400 ring-2 ring-white motion-safe:animate-pulse" />}
  </button>;

  return (
    <section className={triggerTarget ? 'contents' : 'rounded-xl border border-amber-200 bg-amber-50/60 px-3 py-2.5'}
      data-testid="cash-reconciliation">
      {!triggerTarget && <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <Wallet className="h-4 w-4 shrink-0 text-amber-700" />
          <h2 className="shrink-0 text-xs font-black text-slate-900">Kluiscontrole</h2>
          <span className={`truncate text-xs font-semibold ${loadError ? 'text-red-700' : 'text-slate-600'}`}
            aria-live="polite" data-testid="cash-reconciliation-status">
            {status}
          </span>
        </div>
        {trigger}
      </div>}
      {triggerTarget && createPortal(trigger, triggerTarget)}

      {loadError && <p role="alert" className="mt-2 text-xs font-semibold text-red-700">
        Kluiscontrole tijdelijk niet beschikbaar: {formatError(loadError)}
      </p>}
      {data?.cash_error && <p role="alert" className="mt-2 text-xs font-semibold text-red-700">{data.cash_error}</p>}
      {error && !editing && <p role="alert" className="mt-2 text-xs font-semibold text-red-700">{error}</p>}

      {editing && <div className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-950/50 p-0 sm:p-5"
        data-testid="cash-reconciliation-backdrop"
        onClick={(event) => { if (event.target === event.currentTarget) closeDialog(); }}
        onKeyDown={(event) => { if (event.key === 'Escape') closeDialog(); }}>
        <section role="dialog" aria-modal="true" aria-labelledby="cash-reconciliation-title"
          data-testid="cash-reconciliation-dialog"
          className="h-[100dvh] w-full max-w-2xl overflow-y-auto overscroll-contain bg-white p-4 pb-[max(1rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] pt-[max(1rem,env(safe-area-inset-top))] shadow-2xl sm:h-auto sm:max-h-[92dvh] sm:rounded-2xl sm:p-6">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 id="cash-reconciliation-title" className="text-lg font-black text-slate-900">Kluis tellen</h2>
              <p className="mt-1 text-xs leading-relaxed text-slate-600">
                Tel al het contante geld, ook buiten de kluis. Een verschil wordt pas na goedkeuring meegenomen.
              </p>
            </div>
            <button type="button" onClick={closeDialog} autoFocus aria-label="Kluiscontrole sluiten"
              data-testid="cash-reconciliation-close"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-slate-500 hover:bg-slate-100 hover:text-slate-800">
              <X className="h-5 w-5" />
            </button>
          </div>

          {triggerTarget && <p className="mt-4 rounded-xl bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-700"
            aria-live="polite" data-testid="cash-reconciliation-status">
            Kluiscontrole: {status}
          </p>}
          {!canManage && <p className="mt-3 text-xs text-slate-600">
            Alleen een beheerder kan verschillen goedkeuren en tellingen verwijderen.
          </p>}
          {data?.cash_error && <p className="mt-4 text-sm text-red-700">{data.cash_error}</p>}
          {data?.expected_balances && <div className="mt-4 grid grid-cols-3 gap-2" data-testid="cash-vault-expected">
            {CURRENCIES.map((currency) => (
              <div key={currency} className="rounded-xl border border-amber-100 bg-amber-50/60 px-3 py-2">
                <p className="text-[10px] font-black uppercase tracking-wider text-slate-500">{currency} verwacht</p>
                <p className="mt-1 text-sm font-black text-slate-900">
                  {fmtMoney(data?.expected_balances?.[currency] || 0, currency)}
                </p>
              </div>
            ))}
          </div>}

          {data?.expected_balances && <form onSubmit={submitCount} className="mt-4 rounded-xl border border-slate-200 bg-white p-3 sm:p-4"
            data-testid="cash-reconciliation-form">
            <h3 className="text-sm font-black text-slate-900">Tel al het contante geld</h3>
            <div className="mt-3 grid grid-cols-3 gap-2 sm:gap-3">
              {CURRENCIES.map((currency) => (
                <label key={currency} className="min-w-0 text-xs font-bold text-slate-700">
                  Geteld {currency}
                  <input required type="number" min="0" step="0.01" inputMode="decimal"
                    value={counted[currency]}
                    onChange={(event) => setCounted((values) => ({ ...values, [currency]: event.target.value }))}
                    data-testid={`cash-reconciliation-count-${currency}`}
                    className="mt-1 h-12 w-full min-w-0 rounded-lg border border-slate-300 px-2 text-base font-bold outline-none focus:border-orange-500 sm:h-10 sm:px-3 sm:text-sm [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none" />
                </label>
              ))}
            </div>
            <label className="mt-3 block text-xs font-bold text-slate-700">
              Toelichting
              <input required minLength="3" maxLength="500" value={note} onChange={(event) => setNote(event.target.value)}
                data-testid="cash-reconciliation-note"
                placeholder="Bijvoorbeeld: kluis geteld door twee medewerkers"
                className="mt-1 h-10 w-full rounded-lg border border-slate-300 px-3 text-sm font-normal outline-none focus:border-orange-500" />
            </label>
            {error && <p role="alert" className="mt-2 text-sm font-semibold text-red-700">{error}</p>}
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="submit" disabled={busy}
                className="inline-flex min-h-10 items-center gap-2 rounded-xl bg-orange-600 px-4 text-sm font-black text-white disabled:opacity-50">
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                Telling opslaan
              </button>
              <button type="button" onClick={closeDialog} disabled={busy}
                className="min-h-10 rounded-xl border border-slate-200 px-4 text-sm font-bold text-slate-700 disabled:opacity-50">
                Sluiten
              </button>
            </div>
          </form>}

          <section className="mt-5 space-y-2" data-testid="cash-reconciliation-history">
            <h3 className="text-sm font-black text-slate-900">Tellinggeschiedenis</h3>
            {counts.length === 0 && <p className="rounded-xl bg-slate-50 p-3 text-xs text-slate-500">Nog geen tellingen.</p>}
            {counts.slice(0, 5).map((count) => (
              <article key={count.id} className="rounded-xl border border-amber-100 bg-white p-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-bold text-slate-800">
                    {count.recorded_by_name || 'Beheerder'} · {formatCountDate(count.recorded_at)}
                  </p>
                  <span className={`rounded-full px-2 py-1 font-bold ${
                    count.status === 'pending_approval' ? 'bg-orange-100 text-orange-800'
                      : count.status === 'stale' ? 'bg-amber-100 text-amber-800'
                        : 'bg-emerald-100 text-emerald-800'
                  }`}>
                    {STATUS_LABELS[count.status] || count.status}
                  </span>
                </div>
                <div className="mt-2 grid grid-cols-3 gap-2">
                  {CURRENCIES.map((currency) => (
                    <p key={currency} className="text-slate-600">
                      {currency}: {fmtMoney(count.counted_balances?.[currency] || 0, currency)}
                      <span className={`block font-bold ${
                        Number(count.differences?.[currency]) === 0 ? 'text-emerald-700' : 'text-red-700'
                      }`}>
                        Verschil {signedMoney(count.differences?.[currency], currency)}
                      </span>
                    </p>
                  ))}
                </div>
                <p className="mt-2 text-slate-500">{count.note}</p>
                {canManage && count.status === 'pending_approval' && <button type="button" disabled={busy || Boolean(data?.cash_error)}
                  onClick={() => approve(count)} data-testid={`cash-reconciliation-approve-${count.id}`}
                  className="mt-3 min-h-9 rounded-lg bg-emerald-700 px-3 font-bold text-white disabled:opacity-50">
                  Verschil goedkeuren
                </button>}
                {canManage && ['pending_approval', 'stale'].includes(count.status) && <button type="button" disabled={busy}
                  onClick={() => removeCount(count)} data-testid={`cash-reconciliation-delete-${count.id}`}
                  className="ml-2 mt-3 min-h-9 rounded-lg border border-red-200 px-3 font-bold text-red-700 disabled:opacity-50">
                  Telling verwijderen
                </button>}
              </article>
            ))}
          </section>
        </section>
      </div>}
    </section>
  );
}
