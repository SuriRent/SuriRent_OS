import { useState } from 'react';
import { api, formatError } from '../lib/api';

const money = (cents) => `SRD ${(cents / 100).toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export default function ExistingUtilityCashLink({ openBills, onRefresh, makeRequestId }) {
  const [open, setOpen] = useState(false);
  const [expenses, setExpenses] = useState([]);
  const [entryId, setEntryId] = useState('');
  const [selected, setSelected] = useState([]);
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [loaded, setLoaded] = useState(false);

  const load = async () => {
    setBusy(true); setError(''); setLoaded(false);
    try {
      const { data } = await api.get('/utility-orders/cash-candidates');
      setExpenses(data);
      setLoaded(true);
    } catch (e) { setError(formatError(e)); }
    finally { setBusy(false); }
  };
  const expense = expenses.find((item) => item.id === entryId);
  const bills = openBills.filter((item) => selected.includes(item.id));
  const total = bills.reduce((sum, item) => sum + item.amount_cents, 0);
  const expenseCents = expense ? Math.round(Number(expense.amount) * 100) : 0;
  const difference = expenseCents - total;
  const submit = async () => {
    if (busy || (!pending && (!expense || !bills.length || bills.length !== selected.length || !confirmed))) return;
    setBusy(true); setError(''); setMessage('');
    let payload = pending;
    let posted = false;
    try {
      if (!payload) {
        payload = {
          request_id: makeRequestId(), entry_id: expense.id, bill_ids: selected,
          expected_expense_cents: expenseCents, expected_total_cents: total,
          expected_bill_cents: Object.fromEntries(bills.map((bill) => [bill.id, bill.amount_cents])),
          expected_cash_revision: expense.cash_revision ?? null,
          confirm_difference: difference !== 0,
        };
        setPending(payload);
      }
      await api.post('/utility-orders/link-existing-cash', payload);
      posted = true;
      setMessage('Gekoppeld. De bestaande kasuitgave en het kassaldo zijn niet gewijzigd.');
      setPending(null); setEntryId(''); setSelected([]); setConfirmed(false);
      await onRefresh();
      const { data } = await api.get('/utility-orders/cash-candidates');
      setExpenses(data);
    } catch (e) {
      setError(posted
        ? 'De koppeling is opgeslagen, maar het overzicht kon niet worden vernieuwd. Open het overzicht opnieuw.'
        : `${formatError(e)} Controleer de status of probeer dezelfde aanvraag opnieuw.`);
    } finally { setBusy(false); }
  };

  return <section className="rounded-2xl border border-slate-200 bg-white p-4" data-testid="existing-utility-cash-link">
    <button type="button" className="font-black text-slate-900" aria-expanded={open} onClick={() => {
      setOpen(!open);
      if (!open && !loaded) load();
    }}>Eerder betaalde rekeningen koppelen</button>
    {open && <div className="mt-3 space-y-3">
      <p className="text-sm text-slate-600">Koppel rekeningen aan een bestaande kasuitgave. Er wordt geen nieuwe uitgave geboekt.</p>
      {error && <p role="alert" className="text-sm font-bold text-red-700">{error}</p>}
      {message && <p role="status" className="text-sm font-bold text-emerald-700">{message}</p>}
      {!loaded && !busy && <button type="button" onClick={load} className="font-bold underline">Opnieuw laden</button>}
      {loaded && <>
        <label className="block text-sm font-bold">Bestaande kasuitgave
          <select aria-label="Bestaande kasuitgave" value={entryId} disabled={busy || !!pending} onChange={(event) => {
            setEntryId(event.target.value); setConfirmed(false);
          }} className="mt-1 block w-full rounded-xl border border-slate-300 p-3">
            <option value="">Kies een kasuitgave</option>
            {expenses.map((item) => <option value={item.id} key={item.id}>
              {(item.entry_date || item.created_at || '').slice(0, 10)} · {item.description} · {money(Math.round(Number(item.amount) * 100))}
            </option>)}
          </select>
        </label>
        <fieldset disabled={busy || !!pending} className="space-y-2">
          <legend className="text-sm font-bold">Al betaalde rekeningen</legend>
          {openBills.map((bill) => <label key={bill.id} className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={selected.includes(bill.id)} onChange={() => {
              setSelected((items) => items.includes(bill.id) ? items.filter((id) => id !== bill.id) : [...items, bill.id]);
              setConfirmed(false);
            }} />
            {(bill.account?.provider || '').toUpperCase()} · {bill.period} · {bill.account?.customer_number} · {money(bill.amount_cents)}
          </label>)}
          {!openBills.length && <p className="text-sm">Geen openstaande rekeningen beschikbaar.</p>}
        </fieldset>
        {expense && bills.length > 0 && <div className="rounded-xl bg-amber-50 p-3 text-sm">
          <p>Kasuitgave: {money(expenseCents)} · Rekeningen: {money(total)}</p>
          {difference !== 0 && <p className="font-bold">Verschil: {difference > 0 ? '+' : '−'}{money(Math.abs(difference))}. Het verschil wordt niet aangepast.</p>}
          <label className="mt-2 flex items-start gap-2 font-bold">
            <input type="checkbox" checked={confirmed} disabled={busy || !!pending} onChange={(event) => setConfirmed(event.target.checked)} />
            Ik bevestig dat deze rekeningen met deze kasuitgave zijn betaald{difference !== 0 ? ' en dat ik het verschil heb gecontroleerd' : ''}.
          </label>
        </div>}
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={busy || (!pending && (!expense || !bills.length || bills.length !== selected.length || !confirmed || selected.length > 100))}
            onClick={submit} className="rounded-xl bg-orange-500 px-4 py-2 font-bold text-white disabled:opacity-50">
            {pending ? 'Dezelfde aanvraag opnieuw proberen' : 'Koppelen'}
          </button>
          {pending && <button type="button" disabled={busy} className="font-bold underline" onClick={async () => {
            setBusy(true); setError('');
            try {
              await onRefresh();
              const { data } = await api.get('/utility-orders/cash-candidates');
              setExpenses(data); setEntryId(''); setSelected([]); setConfirmed(false); setPending(null);
            } catch (e) { setError(formatError(e)); }
            finally { setBusy(false); }
          }}>Status opnieuw controleren</button>}
        </div>
      </>}
    </div>}
  </section>;
}
