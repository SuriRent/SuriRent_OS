import { useState } from 'react';
import { api, formatError, fmtMoney } from '../../../lib/api';
import { hostConfirm } from '../../../components/EmbedConfirm';

const methods = { creditcard: 'Stripe creditcard', ideal: 'Stripe iDEAL', mope: 'Mopé', uni5pay_link: 'Uni5Pay+' };
const statuses = { pending: 'Wacht op provider', creating: 'Betaalverzoek wordt aangemaakt',
  processing: 'Betaling wordt verwerkt', cash_processing: 'Contante betaling wordt verwerkt', review: 'Controle nodig' };

export default function OnlineRentPayments() {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const load = async (offset = 0) => {
    const response = await api.get('/rent-checkouts/active', { params: { offset } });
    if (!Array.isArray(response.data?.items)) throw new Error('Ongeldig antwoord van de betalingsdienst.');
    setData((current) => ({ ...response.data, items: offset ? [...current.items, ...response.data.items] : response.data.items }));
  };
  const show = async () => {
    if (open) { setOpen(false); return; }
    setOpen(true); setBusy(true); setError(''); setMessage('');
    try { await load(); } catch (e) { setData(null); setError(formatError(e)); }
    finally { setBusy(false); }
  };
  const action = async (item, kind) => {
    if (kind === 'cancel' && !await hostConfirm(
      `Online betaling van ${item.tenant_name} bij Stripe annuleren? Neem pas contant geld aan nadat annulering is bevestigd.`,
    )) return;
    setBusy(true); setError(''); setMessage('');
    try {
      const { data: result } = await api.post(`/rent-checkouts/${encodeURIComponent(item.id)}/${kind}`);
      if (result.status === 'failed') {
        setMessage('De provider bevestigt dat de betaling is geannuleerd of mislukt. De reservering is vrijgegeven.');
      } else if (result.status === 'paid') {
        setMessage('De online betaling is al ontvangen. Neem niet opnieuw contant geld aan.');
      } else {
        setMessage('De betaling is nog niet definitief beëindigd. Neem nog geen contant geld aan.');
      }
      await load();
    } catch (e) {
      setError(`${formatError(e)} Controleer de provider en betaal niet opnieuw zolang de status onzeker is.`);
    } finally { setBusy(false); }
  };
  return (
    <section className="mb-3 rounded-2xl border border-slate-200 bg-white p-3" data-testid="online-rent-payments">
      <button type="button" onClick={show} className="font-black text-slate-900">
        Online huurbetalingen {open ? 'verbergen' : 'bekijken'}
      </button>
      {open && <div className="mt-3 space-y-3 text-sm">
        <p>Annuleer alleen bij de provider. Een geopende betaalpagina kan anders nog worden betaald.</p>
        {error && <p role="alert" className="text-red-700">{error}</p>}
        {message && <p role="status" className="font-bold text-slate-800">{message}</p>}
        {busy && <p>Bezig met controleren…</p>}
        {!busy && data && !data.items.length && <p>Geen lopende online betalingen gevonden.</p>}
        {data?.items.map((item) => <div key={item.id} className="rounded-xl border border-slate-200 p-3" data-testid={`online-payment-${item.id}`}>
          <p className="font-black">{item.tenant_name} · {Number.isFinite(item.amount_cents) && item.currency ? fmtMoney(item.amount_cents / 100, item.currency) : 'Bedrag onbekend'}</p>
          <p>{methods[item.method] || item.method || 'Provider onbekend'} · {statuses[item.status] || item.status}</p>
          <p>{item.kind === 'termijnen' ? 'Betalingsregeling' : item.kind === 'restschuld' ? 'Restschuld' : 'Huurfactuur'}
            {item.attempted_at && ` · Gestart ${new Date(item.attempted_at).toLocaleString('nl-NL')}`}</p>
          {item.provider_reference && <p className="break-all">{item.method === 'uni5pay_link' ? 'SuriRent-referentie' : 'Providerreferentie'}: {item.provider_reference}</p>}
          {item.method === 'uni5pay_link' && <p className="break-all">
            {item.uni5pay_order_no
              ? `Uni5Pay-ordernummer bij aanmaken (extOrderNo): ${item.uni5pay_order_no}`
              : 'Uni5Pay-ordernummer (extOrderNo) niet ontvangen. Vraag Uni5Pay om het juiste nummer.'}
          </p>}
          {item.method === 'uni5pay_link' && item.uni5pay_order_no && <p>Controleer het nummer bij Uni5Pay: een betaallink kan meerdere ordernummers hebben.</p>}
          {item.invoices?.length > 0 && <p>Facturen: {item.invoices.map((row) => row.invoice_number).filter(Boolean).join(', ') || 'onbekend'}</p>}
          {item.status === 'review' && <p className="text-amber-800">Controleer de betaling en neem contact op met ondersteuning. Geef de reservering niet zelf vrij.</p>}
          {item.status === 'pending' && !item.can_cancel && <p className="text-amber-800">Annuleren is hier niet beschikbaar. Controleer bij de provider; de reservering blijft staan tot een definitieve status is bevestigd.</p>}
          <div className="mt-2 flex flex-wrap gap-2">
            {item.status === 'pending' && <button type="button" disabled={busy} onClick={() => action(item, 'refresh')}
              className="rounded-lg bg-slate-100 px-3 py-2 font-bold disabled:opacity-50">Status controleren</button>}
            {item.can_cancel && <button type="button" disabled={busy} onClick={() => action(item, 'cancel')}
              className="rounded-lg bg-orange-100 px-3 py-2 font-bold text-orange-800 disabled:opacity-50">Bij Stripe annuleren</button>}
          </div>
        </div>)}
        {data?.has_more && <button type="button" disabled={busy} onClick={async () => {
          setBusy(true); setError('');
          try { await load(data.items.length); } catch (e) { setError(formatError(e)); }
          finally { setBusy(false); }
        }} className="rounded-lg bg-slate-100 px-3 py-2 font-bold disabled:opacity-50">Meer laden</button>}
      </div>}
    </section>
  );
}
