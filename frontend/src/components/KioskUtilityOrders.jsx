import { useCallback, useEffect, useRef, useState } from 'react';
import { ClipboardList, Loader2 } from 'lucide-react';
import { api, formatError } from '../lib/api';

const input = 'mt-1 h-12 w-full rounded-xl border-2 border-slate-200 px-3 text-base text-slate-900 focus:border-orange-500 outline-none';
const button = 'min-h-11 rounded-xl bg-[#FF5C00] px-4 py-2 font-bold text-white disabled:opacity-50';
const secondary = 'min-h-11 rounded-xl bg-slate-100 px-4 py-2 font-bold text-slate-700 disabled:opacity-50';
const emptyAccount = { provider: 'ebs', customer_number: '', connection_number: '', address: '', name: '' };
const labels = { ebs: 'EBS', swm: 'SWM', telesur: 'Telesur' };
const statusText = {
  pending: 'Wacht op verwerking', sending: 'Bezig of onbevestigd na onderbreking',
  accepted: 'Aangeboden aan sms-provider', unavailable: 'Niet beschikbaar: controleer telefoonnummer, sms-instellingen of printer',
  failed: 'Mislukt; controleer de instellingen', unconfirmed: 'Onbevestigd; controleer voordat u opnieuw verzendt',
  queued: 'Aangeboden aan printer, afdruk niet bevestigd', partial: 'Deels aangeboden; controleer de printers',
};
const money = (cents) => `SRD ${(cents / 100).toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const accountLabel = (account) => `${labels[account.provider]} · ${account.customer_number}${account.connection_number ? ` · ${account.connection_number}` : ''}${account.name ? ` · ${account.name}` : ''}${account.address ? ` · ${account.address}` : ''}`;
const currentMonth = () => {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
};

function requestId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export default function KioskUtilityOrders({ Shell, onClose }) {
  const [data, setData] = useState(null);
  const [tab, setTab] = useState('bills');
  const [account, setAccount] = useState(emptyAccount);
  const [editId, setEditId] = useState(null);
  const [bill, setBill] = useState({ account_id: '', period: currentMonth(), amount: '' });
  const [editingBill, setEditingBill] = useState(null);
  const [refreshAccount, setRefreshAccount] = useState(false);
  const [selectedBills, setSelectedBills] = useState([]);
  const [selectedEmployees, setSelectedEmployees] = useState([]);
  const [pending, setPending] = useState(null);
  const [storageError, setStorageError] = useState('');
  const [busy, setBusy] = useState(false);
  const working = useRef(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [receipt, setReceipt] = useState(null);
  const storageKey = data ? `utility-order-pending:${data.company_id}` : null;

  useEffect(() => () => {
    if (receipt?.imageUrl) URL.revokeObjectURL(receipt.imageUrl);
  }, [receipt]);

  const load = useCallback(async () => {
    const { data: result } = await api.get('/utility-orders');
    setData(result);
    return result;
  }, []);
  useEffect(() => {
    load().catch((err) => setError(formatError(err, 'Rekeningen laden mislukt.')));
  }, [load]);
  useEffect(() => {
    if (!storageKey) return;
    try {
      const saved = localStorage.getItem(storageKey);
      if (!saved) { setPending(null); setStorageError(''); return; }
      const value = JSON.parse(saved);
      if (typeof value.request_id !== 'string' || !Array.isArray(value.bill_ids) || !value.bill_ids.length ||
          !Array.isArray(value.employee_ids) || !value.employee_ids.length) throw new Error('Ongeldige opgeslagen opdracht');
      setPending(value);
      setSelectedBills(value.bill_ids);
      setSelectedEmployees(value.employee_ids);
      setStorageError('');
    } catch {
      setStorageError('De opgeslagen opdracht kan niet veilig worden gelezen. Controleer de opdracht voordat u verdergaat.');
    }
  }, [storageKey]);

  const perform = async (action, success) => {
    if (working.current) return;
    working.current = true; setBusy(true); setError(''); setMessage('');
    let saved = false;
    try {
      await action();
      saved = true;
      await load();
      setMessage(success);
    } catch (err) {
      setError(saved ? 'Opgeslagen, maar het overzicht kon niet worden vernieuwd. Sluit en open het overzicht opnieuw.' : formatError(err, 'Opslaan mislukt.'));
    } finally { working.current = false; setBusy(false); }
  };
  const saveAccount = (event) => {
    event.preventDefault();
    perform(async () => {
      if (editId) await api.put(`/utility-orders/accounts/${encodeURIComponent(editId)}`, account);
      else await api.post('/utility-orders/accounts', account);
      setAccount(emptyAccount); setEditId(null);
    }, 'Aansluiting opgeslagen. Bestaande rekeningen behouden hun oorspronkelijke gegevens.');
  };
  const saveBill = (event) => {
    event.preventDefault();
    const amount = bill.amount.replace(',', '.');
    if (!/^\d+(?:\.\d{1,2})?$/.test(amount) || Number(amount) <= 0 || Number(amount) > 10000000000) {
      setError('Vul een bedrag tussen SRD 0,01 en 10.000.000.000,00 met maximaal twee decimalen in.');
      return;
    }
    perform(async () => {
      if (editingBill) await api.put(`/utility-orders/bills/${encodeURIComponent(editingBill)}`, { amount, period: bill.period, refresh_account: refreshAccount });
      else await api.post('/utility-orders/bills', { ...bill, amount });
      setBill((previous) => ({ ...previous, amount: '' })); setEditingBill(null); setRefreshAccount(false);
    }, 'Rekening opgeslagen. Eerdere betaalopdrachten blijven ongewijzigd. Er is geen kasmutatie gemaakt.');
  };
  const toggle = (setter, id) => setter((previous) => previous.includes(id) ? previous.filter((item) => item !== id) : [...previous, id]);
  const loadReceipt = async (id) => {
    const base = `/utility-orders/${encodeURIComponent(id)}`;
    const [details, image] = await Promise.all([
      api.get(`${base}/receipt`),
      api.get(`${base}/receipt-image`, { responseType: 'blob' }),
    ]);
    setReceipt({
      id, lines: details.data.lines,
      imageUrl: URL.createObjectURL(new Blob([image.data], { type: 'image/jpeg' })),
    });
  };
  const submitOrder = async () => {
    if (working.current || storageError) return;
    if (!pending && (!selectedBills.length || !selectedEmployees.length)) {
      setError('Selecteer minstens één openstaande rekening en één medewerker.');
      return;
    }
    if (!pending && (selectedBills.length > 100 || selectedEmployees.length > 30)) {
      setError('Kies maximaal 100 rekeningen en 30 medewerkers per opdracht.');
      return;
    }
    working.current = true; setBusy(true); setError(''); setMessage('');
    let payload = pending;
    const firstAttempt = !pending;
    let posted = false;
    try {
      if (!payload) {
        try {
          payload = { request_id: requestId(), bill_ids: selectedBills, employee_ids: selectedEmployees };
          localStorage.setItem(storageKey, JSON.stringify(payload));
        } catch {
          setStorageError('De opdracht kan niet veilig worden opgeslagen op dit apparaat. Er is niets verstuurd.');
          return;
        }
        setPending(payload);
      }
      const { data: order } = await api.post('/utility-orders', payload);
      posted = true;
      await load();
      localStorage.removeItem(storageKey);
      setPending(null); setSelectedBills([]); setSelectedEmployees([]);
      setTab('history');
      setMessage(`Betaalopdracht opgeslagen. Bekijk de sms- en printerstatus hieronder.`);
      await loadReceipt(order.id);
    } catch (err) {
      const status = err?.response?.status;
      if (firstAttempt && !posted && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        try { localStorage.removeItem(storageKey); setPending(null); }
        catch { setStorageError('Lokale opslag is niet beschikbaar. Controleer de opdracht voordat u verdergaat.'); }
      }
      setError(posted
        ? 'De opdracht is opgeslagen, maar het overzicht kon niet volledig worden vernieuwd. Controleer de geschiedenis.'
        : formatError(err, 'Opdracht onbevestigd. Probeer dezelfde opdracht opnieuw; maak geen nieuwe opdracht.'));
    } finally { working.current = false; setBusy(false); }
  };
  const showReceipt = (order) => perform(async () => {
    await loadReceipt(order.id);
  }, '');
  const openBills = (data?.bills || []).filter((item) => item.status === 'open');

  return <Shell title="Nutsrekeningen" subtitle="EBS, SWM en Telesur" Icon={ClipboardList}
    testId="kiosk-utility-orders" onClose={onClose} wide xwide tall fullscreenMobile>
    <div className="flex flex-wrap gap-2">
      {[['bills', 'Rekeningen'], ['accounts', 'Aansluitingen'], ['order', 'Betaalopdracht'], ['history', 'Geschiedenis']].map(([key, title]) =>
        <button key={key} type="button" className={tab === key ? button : secondary} onClick={() => { setTab(key); setReceipt(null); }}>{title}</button>)}
    </div>
    {error && <div role="alert" className="rounded-xl bg-red-50 p-3 font-semibold text-red-700">{error}</div>}
    {storageError && <div role="alert" className="rounded-xl bg-red-50 p-3 font-semibold text-red-700">{storageError}</div>}
    {message && <div role="status" className="rounded-xl bg-green-50 p-3 font-semibold text-green-700">{message}</div>}
    {!data ? <div className="py-8 text-center"><Loader2 className="mx-auto animate-spin" /><button className={secondary} onClick={() => perform(load, '')}>Opnieuw laden</button></div> : <>
      {tab === 'accounts' && <section className="space-y-4">
        <h4 className="text-lg font-black">Aansluiting {editId ? 'bewerken' : 'toevoegen'}</h4>
        <form onSubmit={saveAccount} className="grid gap-3 md:grid-cols-2">
          <label>Leverancier<select className={input} value={account.provider} onChange={(e) => setAccount({ ...emptyAccount, provider: e.target.value })}><option value="ebs">EBS</option><option value="swm">SWM</option><option value="telesur">Telesur</option></select></label>
          <label>Klantnummer<input className={input} required maxLength={80} value={account.customer_number} onChange={(e) => setAccount({ ...account, customer_number: e.target.value })} /></label>
          {account.provider !== 'telesur' && <label>Aansluitnummer<input className={input} required maxLength={80} value={account.connection_number} onChange={(e) => setAccount({ ...account, connection_number: e.target.value })} /></label>}
          {account.provider === 'ebs' && <label>Adres<input className={input} required maxLength={200} value={account.address} onChange={(e) => setAccount({ ...account, address: e.target.value })} /></label>}
          {account.provider !== 'ebs' && <label>Naam<input className={input} required maxLength={120} value={account.name} onChange={(e) => setAccount({ ...account, name: e.target.value })} /></label>}
          <div className="flex gap-2"><button className={button} disabled={busy}>Opslaan</button>{editId && <button type="button" className={secondary} onClick={() => { setEditId(null); setAccount(emptyAccount); }}>Annuleren</button>}</div>
        </form>
        <h4 className="font-black">Opgeslagen aansluitingen</h4>
        {!data.accounts.length && <p>Nog geen aansluitingen. Voeg eerst een aansluiting toe.</p>}
        {data.accounts.map((item) => <div key={item.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-slate-50 p-3"><span>{accountLabel(item)}</span><button type="button" className={secondary} onClick={() => { setAccount({ provider: item.provider, customer_number: item.customer_number, connection_number: item.connection_number, address: item.address, name: item.name }); setEditId(item.id); }}>Bewerken</button></div>)}
      </section>}
      {tab === 'bills' && <section className="space-y-4">
        <h4 className="text-lg font-black">{editingBill ? 'Rekening aanpassen' : 'Maandrekening boeken'}</h4>
        <form onSubmit={saveBill} className="grid gap-3 md:grid-cols-3">
          <label>Aansluiting<select className={input} required disabled={!!editingBill} value={bill.account_id} onChange={(e) => setBill({ ...bill, account_id: e.target.value })}><option value="">Kies aansluiting</option>{data.accounts.map((item) => <option value={item.id} key={item.id}>{accountLabel(item)}</option>)}</select></label>
          <label>Maand<input className={input} required type="month" value={bill.period} onChange={(e) => setBill({ ...bill, period: e.target.value })} /></label>
          <label>Openstaand bedrag (SRD)<input className={input} required inputMode="decimal" value={bill.amount} onChange={(e) => setBill({ ...bill, amount: e.target.value })} placeholder="0,00" /></label>
          {editingBill && <label className="flex items-center gap-2 md:col-span-3"><input type="checkbox" className="h-5 w-5" checked={refreshAccount} onChange={(e) => setRefreshAccount(e.target.checked)} />Bijgewerkte aansluitgegevens overnemen</label>}
          <div className="flex gap-2"><button className={button} disabled={busy || !data.accounts.length}>Opslaan</button>{editingBill && <button type="button" className={secondary} onClick={() => { setEditingBill(null); setBill({ ...bill, amount: '' }); }}>Annuleren</button>}</div>
        </form>
        <p className="text-sm text-slate-500">Betaald markeren verandert het kasgeld niet.</p>
        {data.bills.map((item) => <div key={item.id} className="rounded-xl bg-slate-50 p-3">
          <div className="font-bold">{accountLabel(item.account)}</div><div>{item.period} · {money(item.amount_cents)} · {item.status === 'paid' ? 'Betaald' : 'Openstaand'}</div>
          <div className="mt-2 flex flex-wrap gap-2">
            {item.status === 'open' && <button className={secondary} disabled={busy} onClick={() => { setEditingBill(item.id); setRefreshAccount(false); setBill({ account_id: item.account_id, period: item.period, amount: (item.amount_cents / 100).toFixed(2) }); }}>Aanpassen</button>}
            <button className={secondary} disabled={busy} onClick={() => perform(() => api.put(`/utility-orders/bills/${encodeURIComponent(item.id)}/paid`, { paid: item.status !== 'paid' }), 'Status bijgewerkt. Het kasgeld is niet gewijzigd.')}>{item.status === 'paid' ? 'Weer openzetten' : 'Markeer als betaald'}</button>
          </div>
        </div>)}
      </section>}
      {tab === 'order' && <section className="space-y-4">
        <h4 className="text-lg font-black">Kies openstaande rekeningen</h4>
        {!openBills.length && <p>Er zijn geen openstaande rekeningen.</p>}
        {openBills.map((item) => <label key={item.id} className="flex items-center gap-3 rounded-xl bg-slate-50 p-3"><input type="checkbox" className="h-5 w-5" disabled={!!pending} checked={selectedBills.includes(item.id)} onChange={() => toggle(setSelectedBills, item.id)} /><span>{accountLabel(item.account)} · {item.period} · {money(item.amount_cents)}</span></label>)}
        <p className="font-black">Totaal: {money(openBills.filter((item) => selectedBills.includes(item.id)).reduce((sum, item) => sum + item.amount_cents, 0))}</p>
        <h4 className="text-lg font-black">Kies medewerkers voor sms</h4>
        {!data.employees.length && <p>Geen actieve medewerkers gevonden.</p>}
        {data.employees.map((item) => <label key={item.id} className="flex items-center gap-3 rounded-xl bg-slate-50 p-3"><input type="checkbox" className="h-5 w-5" disabled={!!pending} checked={selectedEmployees.includes(item.id)} onChange={() => toggle(setSelectedEmployees, item.id)} /><span>{item.name} · {item.phone || 'Geen telefoonnummer'}</span></label>)}
        <p className="text-sm text-slate-500">De bon wordt aan actieve kioskprinters aangeboden. Dit is geen bevestiging van een afdruk of betaling. Controleer eerdere opdrachten voordat u dezelfde rekening opnieuw verstuurt.</p>
        {pending && <p role="status" className="font-bold text-orange-700">Een eerdere opdracht is onbevestigd. Probeer dezelfde opdracht opnieuw.</p>}
        <button className={button} disabled={busy || !!storageError} onClick={submitOrder}>{busy ? 'Bezig…' : pending ? 'Opdracht opnieuw controleren' : 'Betaalopdracht maken en versturen'}</button>
      </section>}
      {tab === 'history' && <section className="space-y-3">
        <h4 className="text-lg font-black">Laatste 100 betaalopdrachten</h4>
        <button type="button" className={secondary} disabled={busy} onClick={() => perform(async () => {}, 'Status vernieuwd.')}>Status vernieuwen</button>
        {!data.orders.length && <p>Nog geen betaalopdrachten.</p>}
        {data.orders.map((order) => <div key={order.id} className="rounded-xl bg-slate-50 p-3">
          <div className="font-bold">{order.created_at.slice(0, 10)} · {money(order.bills.reduce((sum, item) => sum + item.amount_cents, 0))}</div>
          {order.recipients.map((recipient) => <div key={recipient.employee_id} className="text-sm">SMS {recipient.name}: {statusText[recipient.sms.status] || recipient.sms.status}</div>)}
          <div className="text-sm">Printer: {statusText[order.printing.status] || order.printing.status}{order.printing.total ? ` (${order.printing.queued}/${order.printing.total})` : ''}</div>
          <button type="button" className={`${secondary} mt-2`} disabled={busy} onClick={() => showReceipt(order)}>Bon bekijken</button>
          {receipt?.id === order.id && <div className="mt-3">
            <img src={receipt.imageUrl} alt="Betaalopdracht met openstaande rekeningen en totaal" className="mx-auto h-auto w-full max-w-2xl bg-white" />
            <details className="mt-2"><summary className="cursor-pointer font-bold text-slate-700">Bon als tekst</summary>
              <pre className="mt-2 overflow-x-auto rounded-xl bg-white p-3 text-sm leading-5">{receipt.lines.map((line, index) => <span key={index} className={`block ${line.bold ? 'font-bold' : ''} ${line.align === 'center' ? 'text-center' : ''}`}>{line.text || '\u00a0'}</span>)}</pre>
            </details>
          </div>}
        </div>)}
      </section>}
    </>}
  </Shell>;
}
