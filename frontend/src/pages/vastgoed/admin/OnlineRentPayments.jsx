import { useCallback, useEffect, useState } from 'react';
import { api, formatError, fmtMoney } from '../../../lib/api';
import { hostConfirm } from '../../../components/EmbedConfirm';

const methods = { creditcard: 'Stripe creditcard', ideal: 'Stripe iDEAL', mope: 'Mopé', uni5pay_link: 'Uni5Pay+' };
const statuses = { pending: 'Wacht op provider', creating: 'Betaalverzoek wordt aangemaakt',
  processing: 'Betaling wordt verwerkt', cash_processing: 'Contante betaling wordt verwerkt', review: 'Controle nodig',
  retiring: 'Betaalverzoek wordt binnen SuriRent afgesloten', previous_processing: 'Eerdere betaling wordt verwerkt',
  releasing_expired: 'Verlopen checkout wordt bijgewerkt', transferring: 'Eerder betaalverzoek wordt overgedragen',
  transferred: 'Eerder betaalverzoek overgedragen', legacy_processing: 'Oude betaallink wordt verwerkt',
  open: 'Betaalverzoek open; facturen kunnen elders gereserveerd zijn', paid: 'Nieuwste betaling verwerkt', failed: 'Nieuwste betaling mislukt' };

function CheckoutLink({ item }) {
  const [url, setUrl] = useState('');
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState(false);
  const [stored, setStored] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [revoked, setRevoked] = useState(item.checkout_link_revoked);

  const show = async (originalUrl) => {
    setBusy(true); setError('');
    try {
      const { data } = await api.post(`/rent-checkouts/${encodeURIComponent(item.id)}/link`,
        originalUrl ? { url: originalUrl } : {});
      setUrl(data.url);
      setStored(true);
      setDraft('');
      setEditing(false);
    } catch (e) { setError(formatError(e)); }
    finally { setBusy(false); }
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      setError('Kopiëren is niet beschikbaar. Selecteer en kopieer de link handmatig.');
    }
  };
  const revoke = async () => {
    if (!await hostConfirm('SuriRent-betaallink intrekken? De huurder kan deze link niet meer gebruiken. Eerder geopende providerpagina’s kunnen nog betaalbaar zijn en blijven gecontroleerd.')) return;
    setBusy(true); setError('');
    try {
      await api.post(`/rent-checkouts/${encodeURIComponent(item.id)}/revoke-link`);
      setUrl('');
      setDraft('');
      setRevoked(true);
    } catch (e) { setError(formatError(e)); }
    finally { setBusy(false); }
  };
  if (revoked) return <p>SuriRent-betaallink ingetrokken. Eerdere betalingen blijven gecontroleerd.</p>;
  if (item.checkout_link_expired) return <p>SuriRent-betaallink verlopen.</p>;
  return <div className="mt-2 space-y-2" data-testid={`checkout-link-${item.id}`}>
    {url ? <>
      <label className="block font-bold" htmlFor={`checkout-link-value-${item.id}`}>Persoonlijke SuriRent-betaallink</label>
      <input id={`checkout-link-value-${item.id}`} readOnly value={url}
        className="w-full rounded-lg border border-slate-300 px-2 py-2" />
      <p className="text-xs text-slate-600">Deze link geeft toegang tot de betaalpagina. Deel hem alleen met de huurder.</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={copy} className="rounded-lg bg-slate-100 px-3 py-2 font-bold">{copied ? 'Gekopieerd' : 'Link kopiëren'}</button>
        <a href={url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer"
          className="rounded-lg bg-slate-100 px-3 py-2 font-bold">Betaalpagina openen</a>
        <button type="button" onClick={() => { setUrl(''); setCopied(false); }} className="rounded-lg bg-slate-100 px-3 py-2 font-bold">Link verbergen</button>
      </div>
    </> : (stored || item.checkout_link_available) ? <button type="button" disabled={busy} onClick={() => show()}
      className="rounded-lg bg-slate-100 px-3 py-2 font-bold disabled:opacity-50">SuriRent-link tonen</button>
      : editing ? <>
        <label className="block font-bold" htmlFor={`checkout-link-draft-${item.id}`}>Oorspronkelijke SuriRent-link uit de sms</label>
        <input id={`checkout-link-draft-${item.id}`} type="url" value={draft} onChange={(event) => setDraft(event.target.value)}
          placeholder="https://.../huur/..." className="w-full rounded-lg border border-slate-300 px-2 py-2" />
        <button type="button" disabled={busy || !draft.trim()} onClick={() => show(draft.trim())}
          className="rounded-lg bg-slate-100 px-3 py-2 font-bold disabled:opacity-50">Link koppelen en tonen</button>
      </> : <button type="button" onClick={() => setEditing(true)}
        className="rounded-lg bg-slate-100 px-3 py-2 font-bold">Bestaande SuriRent-link koppelen</button>}
    {!['restschuld', 'termijnen'].includes(item.kind) && <button type="button" disabled={busy} onClick={revoke}
      className="ml-2 rounded-lg bg-red-50 px-3 py-2 font-bold text-red-800 disabled:opacity-50">SuriRent-link intrekken</button>}
    {error && <p role="alert" className="text-red-700">{error}</p>}
  </div>;
}

export default function OnlineRentPayments() {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const load = useCallback(async (offset = 0) => {
    const response = await api.get('/rent-checkouts/active', { params: { offset } });
    if (!Array.isArray(response.data?.items)) throw new Error('Ongeldig antwoord van de betalingsdienst.');
    setData((current) => ({ ...response.data, items: offset ? [...current.items, ...response.data.items] : response.data.items }));
  }, []);

  useEffect(() => {
    let active = true;
    setBusy(true);
    load().catch((e) => {
      if (active) { setData(null); setError(formatError(e)); }
    }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [load]);
  const action = async (item, kind) => {
    if (kind === 'cancel' && !await hostConfirm(
      `Online betaling van ${item.tenant_name} bij Stripe annuleren? Neem pas contant geld aan nadat annulering is bevestigd.`,
    )) return;
    setBusy(true); setError(''); setMessage('');
    try {
      const { data: result } = await api.post(`/rent-checkouts/${encodeURIComponent(item.id)}/${kind}`);
      if (result.status === 'review') {
        setMessage('De controle is uitgevoerd; de betaling vereist nog handmatige controle. Registreer niet opnieuw.');
      } else if (item.previous_attempts?.some((previous) => previous.status === 'pending')) {
        setMessage('De controle is uitgevoerd. Bekijk de bijgewerkte status van ieder betaalverzoek.');
      } else if (result.status === 'failed') {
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
      <details>
      <summary className="cursor-pointer font-black text-slate-900">Online huurbetalingen</summary>
      <div className="mt-3 space-y-3 text-sm">
        <p>Afsluiten binnen SuriRent annuleert de oude Uni5Pay-pagina niet. Een oude betaling kan nog binnenkomen en blijft op de achtergrond gecontroleerd.</p>
        {error && <p role="alert" className="text-red-700">{error}</p>}
        {message && <p role="status" className="font-bold text-slate-800">{message}</p>}
        {busy && <p>Bezig met controleren…</p>}
        {!busy && data && !data.items.length && <p>Geen lopende online betalingen gevonden.</p>}
        {data?.items.map((item) => <div key={item.id} className="rounded-xl border border-slate-200 p-3" data-testid={`online-payment-${item.id}`}>
          <p className="font-black">{item.tenant_name} · {item.status === 'open' ? 'Openstaand: ' : ''}{Number.isFinite(item.amount_cents) && item.currency ? fmtMoney(item.amount_cents / 100, item.currency) : 'Bedrag onbekend'}</p>
          {item.balance_unavailable && <p className="text-amber-800">Het actuele saldo kon niet worden opgehaald. Controleer de facturen.</p>}
          <p>{methods[item.method] || item.method || (item.status === 'open' ? 'Betaalmethode nog niet gekozen' : 'Provider onbekend')} · {item.status === 'open' && item.amount_cents === 0 ? 'Geen openstaande facturen' : statuses[item.status] || item.status}</p>
          <p>{item.kind === 'termijnen' ? 'Betalingsregeling' : item.kind === 'restschuld' ? 'Restschuld' : 'Huurfactuur'}
            {item.attempted_at && ` · Gestart ${new Date(item.attempted_at).toLocaleString('nl-NL')}`}</p>
          {item.provider_reference && <p className="break-all">{item.method === 'uni5pay_link' ? 'SuriRent-referentie' : 'Providerreferentie'}: {item.provider_reference}</p>}
          {item.method === 'uni5pay_link' && item.provider_reference && <p className="break-all">
            {item.uni5pay_order_no
              ? `Uni5Pay-ordernummer bij aanmaken (extOrderNo): ${item.uni5pay_order_no}`
              : 'Uni5Pay-ordernummer (extOrderNo) niet ontvangen. Vraag Uni5Pay om het juiste nummer.'}
          </p>}
          {item.method === 'uni5pay_link' && item.uni5pay_order_no && <p>Controleer het nummer bij Uni5Pay: een betaallink kan meerdere ordernummers hebben.</p>}
          {item.invoices?.length > 0 && <p>Facturen: {item.invoices.map((row) => row.invoice_number).filter(Boolean).join(', ') || 'onbekend'}</p>}
          <CheckoutLink key={`${item.id}-${item.checkout_link_expired}`} item={item} />
          {item.previous_attempts?.filter((previous) => previous.provider_paid_unbooked).map((previous) => <div key={previous.provider_reference} className="mt-2 rounded-lg bg-amber-50 p-2">
            <p className="font-bold">Eerdere Uni5Pay-betaling ontvangen · controle nodig</p>
            <p>{Number.isFinite(previous.amount_cents) && previous.currency ? fmtMoney(previous.amount_cents / 100, previous.currency) : 'Bedrag onbekend'}</p>
            <p className="break-all">SuriRent-referentie: {previous.provider_reference}</p>
            {previous.uni5pay_order_no && <p className="break-all">Uni5Pay-ordernummer (extOrderNo): {previous.uni5pay_order_no}</p>}
            {previous.status !== 'paid' && <p>De oorspronkelijke Uni5Pay-pagina kan nog worden betaald.</p>}
          </div>)}
          {item.status === 'review' && <p className="text-amber-800">Controleer de betaling en neem contact op met ondersteuning. Geef de reservering niet zelf vrij.</p>}
          {item.provider_paid_unbooked && <p className="text-amber-800">Uni5Pay meldt een ontvangst. Controleer de boeking; registreer niet opnieuw.</p>}
          {item.status === 'pending' && !item.can_cancel && <p className="text-amber-800">Annuleren is hier niet beschikbaar. Controleer bij de provider; de reservering blijft staan tot een definitieve status is bevestigd.</p>}
          <div className="mt-2 flex flex-wrap gap-2">
            {(item.status === 'pending' || (item.status === 'review' && item.method === 'uni5pay_link' && item.provider_reference)) && <button type="button" disabled={busy} onClick={() => action(item, 'refresh')}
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
      </div>
      </details>
    </section>
  );
}
