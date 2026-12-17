import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Loader2, MessageSquare, X } from 'lucide-react';
import { api, fmtMoney, formatError } from '../lib/api';

export default function RentCheckoutSmsDialog({ invoices, phone, onClose }) {
  const [currency, setCurrency] = useState(invoices[0]?.currency || 'SRD');
  const currencyOptions = [...new Set(invoices.map((invoice) => invoice.currency || 'SRD'))];
  const currencyInvoices = invoices.filter((invoice) => (invoice.currency || 'SRD') === currency);
  const [selected, setSelected] = useState(currencyInvoices.slice(0, 48).map((invoice) => invoice.id));
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');
  const dialog = useRef(null);
  const close = useRef(onClose);
  close.current = onClose;
  const sending = useRef(busy);
  sending.current = busy;
  useEffect(() => {
    const previous = document.activeElement;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    dialog.current?.querySelector('button')?.focus();
    const keydown = (event) => {
      if (event.key === 'Escape' && !sending.current) close.current();
      if (event.key !== 'Tab') return;
      const elements = [...dialog.current.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled)')];
      const first = elements[0], last = elements[elements.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener('keydown', keydown);
    return () => {
      document.removeEventListener('keydown', keydown);
      document.body.style.overflow = overflow;
      previous?.focus();
    };
  }, []);
  const amount = currencyInvoices.filter((invoice) => selected.includes(invoice.id))
    .reduce((sum, invoice) => sum + Number(invoice.remaining_amount ?? Math.max(0, invoice.amount - (invoice.paid_amount || 0))), 0);

  const send = async () => {
    if (busy || !selected.length) return;
    setBusy(true);
    setError('');
    try {
      await api.post('/rent-checkouts', { invoice_ids: selected });
      setSent(true);
    } catch (err) { setError(formatError(err, 'De SMS-betaallink kon niet worden verstuurd.')); }
    finally { setBusy(false); }
  };

  return createPortal(
    <div className="fixed inset-0 z-[1200] flex items-center justify-center overflow-y-auto bg-slate-950/50 p-4">
      <section ref={dialog} role="dialog" aria-modal="true" aria-labelledby="rent-sms-title"
        className="my-auto max-h-[90dvh] w-full max-w-lg overflow-y-auto rounded-3xl bg-white p-6 shadow-2xl">
        <div className="flex items-center justify-between gap-3">
          <h2 id="rent-sms-title" className="text-xl font-black text-slate-900">SMS-betaallink versturen</h2>
          <button type="button" onClick={onClose} disabled={busy} aria-label="Sluiten" className="rounded-xl p-2"><X className="h-5 w-5" /></button>
        </div>
        {sent ? <div role="status" className="mt-5 rounded-2xl bg-emerald-50 p-5 text-emerald-900">
          <p className="font-bold">De SMS is aangeboden voor verzending.</p>
          <p className="mt-2 text-sm">De huurder kan de huur online betalen. De persoonlijke link blijft geldig totdat deze wordt ingetrokken. De afleverstatus staat in de SMS-geschiedenis.</p>
          <button type="button" onClick={onClose} className="mt-4 font-bold underline">Sluiten</button>
        </div> : <>
          <p className="my-4 text-sm text-slate-600">Verstuur een persoonlijke betaallink naar <strong>{phone || 'het telefoonnummer van de huurder'}</strong>.</p>
          {currencyOptions.length > 1 && <label className="mb-3 block text-sm font-bold text-slate-700">
            Valuta van het bedrag in de SMS
            <select aria-label="Valuta van het bedrag in de SMS" value={currency} disabled={busy}
              onChange={(event) => {
                const next = event.target.value;
                setCurrency(next);
                setSelected(invoices.filter((invoice) => (invoice.currency || 'SRD') === next)
                  .slice(0, 48).map((invoice) => invoice.id));
              }} className="mt-1 block w-full rounded-xl border border-slate-200 p-3">
              {currencyOptions.map((option) => <option key={option} value={option}>{option}</option>)}
            </select>
          </label>}
          <div className="space-y-2">
            {currencyInvoices.map((invoice) => <label key={invoice.id} className="flex cursor-pointer items-center gap-3 rounded-xl border border-slate-200 p-3 text-sm">
              <input type="checkbox" checked={selected.includes(invoice.id)} disabled={busy || (selected.length >= 48 && !selected.includes(invoice.id))}
                onChange={(event) => setSelected((current) => event.target.checked
                  ? [...current, invoice.id] : current.filter((id) => id !== invoice.id))} />
              <span className="flex-1 font-bold">{invoice.invoice_number}</span>
              <span>{fmtMoney(invoice.remaining_amount ?? Math.max(0, invoice.amount - (invoice.paid_amount || 0)), currency)}</span>
            </label>)}
          </div>
          {currencyInvoices.length > 48 && <p className="mt-3 text-xs text-slate-500">Selecteer maximaal 48 facturen per betaallink.</p>}
          <p className="mt-4 text-right text-lg font-black">{fmtMoney(amount, currency)}</p>
          {error && <p role="alert" className="mt-4 rounded-xl bg-red-50 p-3 text-sm text-red-800">{error}</p>}
          <button type="button" onClick={send} disabled={busy || !selected.length || !phone}
            className="mt-5 inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-[#FF5C00] px-4 py-3 font-bold text-white disabled:opacity-50">
            {busy ? <Loader2 className="h-5 w-5 animate-spin" /> : <MessageSquare className="h-5 w-5" />}
            Verstuur SMS-betaallink
          </button>
        </>}
      </section>
    </div>, document.body
  );
}
