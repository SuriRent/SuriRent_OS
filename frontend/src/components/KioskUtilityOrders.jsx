import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, ClipboardList, FilePlus2, Loader2, Pencil, RotateCcw, Search, X } from 'lucide-react';
import { api, formatError } from '../lib/api';
import KioskTablePagination, { KIOSK_TABLE_PAGE_SIZE } from './KioskTablePagination';
import { DesktopAccounts, DesktopHistory, DesktopOrder, UtilityCell, UtilityTable, utilityRowClass } from './KioskUtilityDesktop';
import { hostConfirm } from './EmbedConfirm';
import ExistingUtilityCashLink from './ExistingUtilityCashLink';

const input = 'mt-1 h-12 w-full min-w-0 max-w-full rounded-xl border-2 border-slate-200 px-3 text-base text-slate-900 focus:border-orange-500 outline-none';
const button = 'min-h-11 rounded-xl bg-[#FF5C00] px-4 py-2 font-bold text-white disabled:opacity-50';
const secondary = 'min-h-11 rounded-xl bg-slate-100 px-4 py-2 font-bold text-slate-700 disabled:opacity-50';
const emptyAccount = { provider: 'ebs', customer_number: '', connection_number: '', address: '', name: '' };
const labels = { ebs: 'EBS', swm: 'SWM', telesur: 'Telesur' };
const statusText = {
  pending: 'Wacht op verwerking', sending: 'Bezig of onbevestigd na onderbreking',
  accepted: 'Aangeboden aan sms-provider', unavailable: 'Niet beschikbaar: controleer telefoonnummer, sms-instellingen of printer',
  whatsapp_accepted: 'SMS mislukt; WhatsApp aangeboden aan Messente, aflevering niet bevestigd',
  failed: 'Mislukt; controleer de instellingen', unconfirmed: 'Onbevestigd; controleer voordat u opnieuw verzendt',
  queued: 'Aangeboden aan printer, afdruk niet bevestigd', partial: 'Deels aangeboden; controleer de printers',
};
const money = (cents) => `SRD ${(cents / 100).toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const accountLabel = (account) => `${labels[account.provider]} · ${account.customer_number}${account.connection_number ? ` · ${account.connection_number}` : ''}${account.name ? ` · ${account.name}` : ''}${account.address ? ` · ${account.address}` : ''}`;
const currentMonth = () => {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
};

const scrollForm = (form) => {
  const body = form?.closest('[data-testid="kiosk-utility-orders-body"]');
  if (!body) return;
  const top = body.scrollTop + form.getBoundingClientRect().top - body.getBoundingClientRect().top;
  if (typeof body.scrollTo === 'function') body.scrollTo({ top, behavior: 'smooth' });
  else body.scrollTop = top;
};

export function requestId() {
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
  const [showBillForm, setShowBillForm] = useState(false);
  const [showAccountForm, setShowAccountForm] = useState(false);
  const [billSearch, setBillSearch] = useState('');
  const [billStatus, setBillStatus] = useState('all');
  const [billPage, setBillPage] = useState(1);
  const [selectedBills, setSelectedBills] = useState([]);
  const [selectedEmployees, setSelectedEmployees] = useState([]);
  const [pending, setPending] = useState(null);
  const [storageError, setStorageError] = useState('');
  const [busy, setBusy] = useState(false);
  const working = useRef(false);
  const billFormRef = useRef(null);
  const billAmountRef = useRef(null);
  const accountFormRef = useRef(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [receipt, setReceipt] = useState(null);
  const storageKey = data ? `utility-order-pending:${data.company_id}` : null;

  useEffect(() => {
    if (showBillForm) scrollForm(billFormRef.current);
  }, [showBillForm, editingBill]);
  useEffect(() => {
    if (showAccountForm) scrollForm(accountFormRef.current);
  }, [showAccountForm, editId]);

  useEffect(() => {
    const field = billAmountRef.current;
    if (!field || tab !== 'bills') return undefined;
    const body = field.closest('[data-testid="kiosk-utility-orders-body"]');
    if (!body) return undefined;
    const viewport = window.visualViewport;
    let frame = 0;
    const ensureVisible = () => {
      frame = 0;
      if (window.innerWidth >= 768 || document.activeElement !== field) return;
      const bounds = body.getBoundingClientRect();
      const fieldBounds = field.getBoundingClientRect();
      const top = Math.max(bounds.top, viewport?.offsetTop || 0) + 12;
      const bottom = Math.min(bounds.bottom, viewport ? viewport.offsetTop + viewport.height : window.innerHeight) - 12;
      if (fieldBounds.bottom > bottom) body.scrollTop += fieldBounds.bottom - bottom;
      else if (fieldBounds.top < top) body.scrollTop -= top - fieldBounds.top;
    };
    const schedule = () => {
      if (window.innerWidth >= 768 || document.activeElement !== field) return;
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        frame = window.requestAnimationFrame(ensureVisible);
      });
    };
    field.addEventListener('focus', schedule);
    viewport?.addEventListener('resize', schedule);
    viewport?.addEventListener('scroll', schedule);
    window.addEventListener('resize', schedule);
    return () => {
      field.removeEventListener('focus', schedule);
      viewport?.removeEventListener('resize', schedule);
      viewport?.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      window.cancelAnimationFrame(frame);
    };
  }, [showBillForm, tab]);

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
      setAccount(emptyAccount); setEditId(null); setShowAccountForm(false);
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
      setBill((previous) => ({ ...previous, amount: '' })); setEditingBill(null); setRefreshAccount(false); setShowBillForm(false);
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
  const removeOrder = async (order) => {
    if (working.current) return;
    const confirmed = await hostConfirm(
      `Betaalopdracht van ${order.created_at.slice(0, 10)} uit de geschiedenis verwijderen?\n\nDe rekeningen en de eerder verstuurde bonlinks blijven bestaan. Verzonden sms-berichten en printopdrachten worden niet teruggedraaid.`
    );
    if (!confirmed) return;
    await perform(async () => {
      await api.delete(`/utility-orders/${encodeURIComponent(order.id)}`);
      setReceipt((current) => current?.id === order.id ? null : current);
    }, 'Betaalopdracht verwijderd uit de geschiedenis. De rekeningen zijn niet gewijzigd.');
  };
  const openBills = (data?.bills || []).filter((item) => item.status === 'open' && !item.utility_cash_processing);
  const bills = data?.bills || [];
  const filteredBills = bills.filter((item) => {
    if (billStatus !== 'all' && item.status !== billStatus) return false;
    const search = billSearch.trim().toLocaleLowerCase('nl');
    return !search || [accountLabel(item.account), item.period, money(item.amount_cents), item.status === 'paid' ? 'Betaald' : 'Openstaand']
      .some((value) => value.toLocaleLowerCase('nl').includes(search));
  });
  const currentBillPage = Math.min(billPage, Math.max(1, Math.ceil(filteredBills.length / KIOSK_TABLE_PAGE_SIZE)));
  const shownBills = filteredBills.slice((currentBillPage - 1) * KIOSK_TABLE_PAGE_SIZE, currentBillPage * KIOSK_TABLE_PAGE_SIZE);
  const editBill = (item) => {
    setEditingBill(item.id); setRefreshAccount(false);
    setBill({ account_id: item.account_id, period: item.period, amount: (item.amount_cents / 100).toFixed(2) });
    setShowBillForm(true);
  };
  const cancelBill = () => {
    setEditingBill(null); setRefreshAccount(false);
    setBill({ account_id: '', period: currentMonth(), amount: '' });
    setShowBillForm(false);
  };
  const newBill = () => { cancelBill(); setShowBillForm(true); };
  const cancelAccount = () => { setEditId(null); setAccount(emptyAccount); setShowAccountForm(false); };
  const editAccount = (item) => {
    setAccount({ provider: item.provider, customer_number: item.customer_number, connection_number: item.connection_number, address: item.address, name: item.name });
    setEditId(item.id); setShowAccountForm(true);
  };
  const accountForm = <>
    <h4 className="text-lg font-black">Aansluiting {editId ? 'bewerken' : 'toevoegen'}</h4>
    <form ref={accountFormRef} onSubmit={saveAccount} className="grid gap-3 md:grid-cols-2">
      <label>Leverancier<select className={input} value={account.provider} onChange={(e) => setAccount({ ...emptyAccount, provider: e.target.value })}><option value="ebs">EBS</option><option value="swm">SWM</option><option value="telesur">Telesur</option></select></label>
      <label>Klantnummer<input className={input} required maxLength={80} value={account.customer_number} onChange={(e) => setAccount({ ...account, customer_number: e.target.value })} /></label>
      {account.provider !== 'telesur' && <label>Aansluitnummer<input className={input} required maxLength={80} value={account.connection_number} onChange={(e) => setAccount({ ...account, connection_number: e.target.value })} /></label>}
      {account.provider === 'ebs' && <label>Adres<input className={input} required maxLength={200} value={account.address} onChange={(e) => setAccount({ ...account, address: e.target.value })} /></label>}
      {account.provider !== 'ebs' && <label>Naam<input className={input} required maxLength={120} value={account.name} onChange={(e) => setAccount({ ...account, name: e.target.value })} /></label>}
      <div className="flex gap-2"><button className={button} disabled={busy}>Opslaan</button><button type="button" className={secondary} onClick={cancelAccount}>Annuleren</button></div>
    </form>
  </>;

  return <Shell title="Nutsrekeningen" subtitle="EBS, SWM en Telesur" Icon={ClipboardList}
    testId="kiosk-utility-orders" onClose={onClose} wide xwide tall fullscreenMobile clipMobileOverflow
    surfaceClassName="kiosk-management-popup"
    footerClassName="md:hidden"
    footer={data && tab === 'bills' ? <button type="button" onClick={() => {
      if (showBillForm) scrollForm(billFormRef.current);
      else newBill();
    }} data-testid="kiosk-utility-new-bill-mobile"
      className="inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-2xl bg-[#FF5C00] px-4 text-sm font-black text-white hover:bg-[#E05200]">
      <FilePlus2 className="h-4 w-4" /> Nieuwe rekening
    </button> : null}>
    <div className="flex flex-nowrap gap-1 md:flex-wrap md:gap-2">
      {[['bills', 'Rekeningen'], ['accounts', 'Aansluitingen'], ['order', 'Betaalopdracht'], ['history', 'Geschiedenis']].map(([key, title]) =>
        <button key={key} type="button"
          className={`min-h-11 min-w-0 flex-auto whitespace-nowrap rounded-xl px-1 py-2 font-bold md:flex-none md:px-4 md:text-base ${tab === key ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-700'}`}
          onClick={() => { setTab(key); setReceipt(null); }}><span className="text-[clamp(0.5rem,2.8vw,0.875rem)] md:text-inherit">{title}</span></button>)}
    </div>
    {error && <div role="alert" className="rounded-xl bg-red-50 p-3 font-semibold text-red-700">{error}</div>}
    {storageError && <div role="alert" className="rounded-xl bg-red-50 p-3 font-semibold text-red-700">{storageError}</div>}
    {message && <div role="status" className="rounded-xl bg-green-50 p-3 font-semibold text-green-700">{message}</div>}
    {!data ? <div className="py-8 text-center"><Loader2 className="mx-auto animate-spin" /><button className={secondary} onClick={() => perform(load, '')}>Opnieuw laden</button></div> : <>
      {tab === 'accounts' && <DesktopAccounts accounts={data.accounts} labels={labels} form={showAccountForm && accountForm}
        onNew={() => { cancelAccount(); setShowAccountForm(true); }} onEdit={editAccount} />}
      {tab === 'bills' && <section className="space-y-4">
        <ExistingUtilityCashLink openBills={openBills} onRefresh={load} makeRequestId={requestId} />
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex min-h-14 min-w-0 basis-full flex-1 items-center rounded-xl border border-slate-200 bg-slate-50 px-3 focus-within:border-[#FF5C00] md:min-w-[220px] md:basis-auto">
            <Search className="h-5 w-5 shrink-0 text-slate-400" />
            <input value={billSearch} onChange={(event) => { setBillSearch(event.target.value); setBillPage(1); }}
              aria-label="Zoek nutsrekening" placeholder="Zoek leverancier, klantnummer, aansluiting of maand…"
              className="min-w-0 flex-1 !border-0 !bg-transparent !px-3 text-sm outline-none !shadow-none" />
            {billSearch && <button type="button" onClick={() => { setBillSearch(''); setBillPage(1); }} aria-label="Zoekopdracht wissen" className="flex h-11 w-11 shrink-0 items-center justify-center"><X className="h-4 w-4 text-slate-400" /></button>}
          </label>
          <button type="button" onClick={newBill} className="hidden min-h-12 items-center justify-center gap-2 rounded-2xl bg-[#FF5C00] px-4 text-sm font-black text-white hover:bg-[#E05200] md:inline-flex">
            <FilePlus2 className="h-4 w-4" /> Nieuwe rekening
          </button>
        </div>
        <div className="flex flex-wrap gap-2" role="tablist" aria-label="Rekeningstatus">
          {[['all', 'Alle', bills.length], ['open', 'Openstaand', openBills.length], ['paid', 'Betaald', bills.filter((item) => item.status === 'paid').length]].map(([key, title, count]) =>
            <button key={key} type="button" role="tab" aria-selected={billStatus === key} onClick={() => { setBillStatus(key); setBillPage(1); }}
              className={`min-h-12 rounded-xl px-4 text-sm font-bold transition ${billStatus === key ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>{title} ({count})</button>)}
        </div>
        {showBillForm && <>
        <h4 className="text-lg font-black">{editingBill ? 'Rekening aanpassen' : 'Maandrekening boeken'}</h4>
        <form ref={billFormRef} onSubmit={saveBill} className="grid min-w-0 grid-cols-1 gap-3 md:grid-cols-3">
          <label className="min-w-0">Aansluiting<select className={input} required disabled={!!editingBill} value={bill.account_id} onChange={(e) => setBill({ ...bill, account_id: e.target.value })}><option value="">Kies aansluiting</option>{data.accounts.map((item) => <option value={item.id} key={item.id}>{accountLabel(item)}</option>)}</select></label>
          <label className="min-w-0">Maand
            <span className="mt-1 flex h-11 w-full min-w-0 max-w-full items-center overflow-hidden rounded-xl border-2 border-slate-200 bg-white px-3 focus-within:border-orange-500 md:h-14">
              <input className="block !h-full w-full min-w-0 max-w-full appearance-none !min-h-0 !rounded-none !border-0 !bg-transparent !p-0 text-base text-slate-900 outline-none"
                required type="month" value={bill.period} onChange={(e) => setBill({ ...bill, period: e.target.value })} />
            </span>
          </label>
          <label className="min-w-0">Openstaand bedrag (SRD)<input ref={billAmountRef} className={input} required inputMode="decimal" value={bill.amount} onChange={(e) => setBill({ ...bill, amount: e.target.value })} placeholder="0,00" /></label>
          {editingBill && <label className="flex items-center gap-2 md:col-span-3"><input type="checkbox" className="h-5 w-5" checked={refreshAccount} onChange={(e) => setRefreshAccount(e.target.checked)} />Bijgewerkte aansluitgegevens overnemen</label>}
          <div className="flex gap-2"><button className={button} disabled={busy || !data.accounts.length}>Opslaan</button><button type="button" className={secondary} onClick={cancelBill}>Annuleren</button></div>
        </form>
        </>}
        <p className="text-sm text-slate-500">Betaald markeren verandert het kasgeld niet.</p>
          <UtilityTable testId="kiosk-utility-bills-table" minWidth="md:min-w-[950px]">
              <thead className="hidden bg-slate-100 text-sm font-bold text-slate-700 md:table-header-group"><tr>
                <th scope="col" className="w-[12%] border-r border-slate-200 px-3 py-4">Leverancier</th>
                <th scope="col" className="w-[13%] border-r border-slate-200 px-3 py-4">Klantnummer</th>
                <th scope="col" className="w-[12%] border-r border-slate-200 px-3 py-4">Aansluitnummer</th>
                <th scope="col" className="w-[15%] border-r border-slate-200 px-3 py-4">Naam / adres</th>
                <th scope="col" className="w-[10%] border-r border-slate-200 px-3 py-4">Maand</th>
                <th scope="col" className="w-[11%] border-r border-slate-200 px-3 py-4">Status</th>
                <th scope="col" className="w-[13%] border-r border-slate-200 px-3 py-4">Bedrag</th>
                <th scope="col" className="w-[14%] px-3 py-4">Acties</th>
              </tr></thead>
              <tbody className="block md:table-row-group">{shownBills.map((item) => <tr key={item.id} className={utilityRowClass}>
                <UtilityCell label="Leverancier" className="font-bold">{labels[item.account.provider]}</UtilityCell>
                <UtilityCell label="Klantnummer">{item.account.customer_number}</UtilityCell>
                <UtilityCell label="Aansluitnummer">{item.account.connection_number || '—'}</UtilityCell>
                <UtilityCell label="Naam / adres">{[item.account.name, item.account.address].filter(Boolean).join(' · ') || '—'}</UtilityCell>
                <UtilityCell label="Maand">{item.period}</UtilityCell>
                <UtilityCell label="Status"><span className={`inline-flex rounded-full px-2 py-1 text-xs font-bold ${item.status === 'paid' ? 'bg-emerald-50 text-emerald-700' : 'bg-orange-50 text-orange-700'}`}>{item.utility_cash_processing ? 'Wordt verwerkt' : item.status === 'paid' ? 'Betaald' : 'Openstaand'}</span>{item.utility_cash_id && item.status === 'paid' && <span className="block text-xs text-slate-500">Via kasmutatie</span>}</UtilityCell>
                <UtilityCell label="Bedrag">{money(item.amount_cents)}</UtilityCell>
                <UtilityCell label="Acties" className="md:border-r-0"><div className="flex gap-1">
                  {item.status === 'open' && <button type="button" aria-label="Aanpassen" title="Aanpassen" className="inline-flex h-11 w-11 items-center justify-center rounded-lg border border-orange-200 bg-white text-[#FF5C00] hover:bg-orange-50 disabled:opacity-50" disabled={busy || !!item.utility_cash_id} onClick={() => editBill(item)}><Pencil className="h-4 w-4" /><span className="sr-only">Aanpassen</span></button>}
                  <button type="button" aria-label={item.status === 'paid' ? 'Weer openzetten' : 'Markeer als betaald'} title={item.utility_cash_id ? 'Verwijder eerst de gekoppelde kasmutatie' : item.status === 'paid' ? 'Weer openzetten' : 'Markeer als betaald'} className="inline-flex h-11 w-11 items-center justify-center rounded-lg bg-slate-100 text-slate-700 hover:bg-slate-200 disabled:opacity-50" disabled={busy || !!item.utility_cash_id} onClick={() => perform(() => api.put(`/utility-orders/bills/${encodeURIComponent(item.id)}/paid`, { paid: item.status !== 'paid' }), 'Status bijgewerkt. Het kasgeld is niet gewijzigd.')}>{item.status === 'paid' ? <RotateCcw className="h-4 w-4" /> : <CheckCircle2 className="h-4 w-4" />}<span className="sr-only">{item.status === 'paid' ? 'Weer openzetten' : 'Markeer als betaald'}</span></button>
                </div></UtilityCell>
              </tr>)}</tbody>
          </UtilityTable>
          {!filteredBills.length && <p className="rounded-2xl bg-slate-50 py-12 text-center text-sm font-semibold text-slate-500">Geen rekeningen gevonden.</p>}
          <KioskTablePagination count={filteredBills.length} page={currentBillPage} setPage={setBillPage} unit="rekeningen" label="Pagina's nutsrekeningen" />
      </section>}
      {tab === 'order' && <DesktopOrder openBills={openBills} employees={data.employees}
        selectedBills={selectedBills} selectedEmployees={selectedEmployees} pending={pending} busy={busy} storageError={storageError}
        toggle={toggle} setSelectedBills={setSelectedBills} setSelectedEmployees={setSelectedEmployees}
        accountLabel={accountLabel} labels={labels} money={money} onSubmit={submitOrder} />}
      {tab === 'history' && <DesktopHistory orders={data.orders} receipt={receipt} busy={busy}
        onRefresh={() => perform(async () => {}, 'Status vernieuwd.')} onShowReceipt={showReceipt} onRemove={removeOrder} statusText={statusText} money={money} />}
    </>}
  </Shell>;
}
