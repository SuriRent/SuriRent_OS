import { useEffect, useRef, useState } from 'react';
import { FilePlus2, Pencil, RefreshCw, Search, Trash2, X } from 'lucide-react';
import KioskTablePagination, { KIOSK_TABLE_PAGE_SIZE } from './KioskTablePagination';

const head = 'border-r border-slate-200 px-3 py-4';
const row = 'block border-t border-slate-100 bg-white text-sm text-slate-900 hover:bg-orange-50/50 md:table-row md:h-14';
const action = 'inline-flex min-h-11 items-center justify-center gap-1 rounded-lg border border-orange-200 bg-white px-3 text-sm font-bold text-[#FF5C00] hover:bg-orange-50 disabled:opacity-50';
const primary = 'inline-flex min-h-12 items-center justify-center gap-2 rounded-2xl bg-[#FF5C00] px-4 text-sm font-black text-white hover:bg-[#E05200]';
const searchMatches = (query, values) => !query.trim() || values.some((value) => String(value || '').toLocaleLowerCase('nl').includes(query.trim().toLocaleLowerCase('nl')));
const pageItems = (items, page) => {
  const current = Math.min(page, Math.max(1, Math.ceil(items.length / KIOSK_TABLE_PAGE_SIZE)));
  return items.slice((current - 1) * KIOSK_TABLE_PAGE_SIZE, current * KIOSK_TABLE_PAGE_SIZE);
};

function SearchBox({ value, onChange, label, placeholder }) {
  return <label className="flex min-h-14 min-w-0 basis-full flex-1 items-center rounded-xl border border-slate-200 bg-slate-50 px-3 focus-within:border-[#FF5C00] md:min-w-[220px] md:basis-auto">
    <Search className="h-5 w-5 shrink-0 text-slate-400" />
    <input value={value} onChange={(event) => onChange(event.target.value)} aria-label={label} placeholder={placeholder}
      className="min-w-0 flex-1 !border-0 !bg-transparent !px-3 text-sm outline-none !shadow-none" />
    {value && <button type="button" onClick={() => onChange('')} aria-label={`${label} wissen`} className="flex h-11 w-11 shrink-0 items-center justify-center"><X className="h-4 w-4 text-slate-400" /></button>}
  </label>;
}

export function UtilityTable({ children, testId, minWidth = 'md:min-w-[750px]', layout = 'table-fixed' }) {
  return <div className="overflow-x-auto rounded-xl border border-slate-200" data-testid={testId}>
    <table className={`block w-full ${layout} text-left md:table ${minWidth}`}>{children}</table>
  </div>;
}

export function UtilityCell({ label, children, className = '' }) {
  return <td className={`flex min-w-0 items-start gap-2 break-words border-b border-slate-100 px-3 py-2 last:border-b-0 md:table-cell md:border-b-0 md:border-r ${className}`}>
    <span className="w-28 shrink-0 text-xs font-bold text-slate-500 md:hidden">{label}</span>
    <div className="min-w-0 flex-1 md:contents">{children}</div>
  </td>;
}

export const utilityRowClass = row;

function Empty({ children }) {
  return <p className="rounded-2xl bg-slate-50 py-8 text-center text-sm font-semibold text-slate-500">{children}</p>;
}

export function ReceiptPreview({ receipt }) {
  return <div className="mt-3">
    <img src={receipt.imageUrl} alt="Betaalopdracht met openstaande rekeningen en totaal" className="mx-auto h-auto w-full max-w-2xl bg-white" />
    <details className="mt-2"><summary className="cursor-pointer font-bold text-slate-700">Bon als tekst</summary>
      <pre className="mt-2 overflow-x-auto rounded-xl bg-white p-3 text-sm leading-5">{receipt.lines.map((line, index) => <span key={index} className={`block ${line.bold ? 'font-bold' : ''} ${line.align === 'center' ? 'text-center' : ''}`}>{line.text || '\u00a0'}</span>)}</pre>
    </details>
  </div>;
}

export function DesktopAccounts({ accounts, labels, onNew, onEdit, form }) {
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const filtered = accounts.filter((item) => searchMatches(query, [labels[item.provider], item.customer_number, item.connection_number, item.name, item.address]));
  return <section className="space-y-4">
    <div className="flex flex-wrap items-center gap-3">
      <SearchBox value={query} onChange={(value) => { setQuery(value); setPage(1); }} label="Zoek aansluiting" placeholder="Zoek leverancier, klantnummer, aansluiting, naam of adres…" />
      <button type="button" className={primary} onClick={onNew}><FilePlus2 className="h-4 w-4" /> Nieuwe aansluiting</button>
    </div>
    {form}
    <div className="text-sm font-bold text-slate-600">Opgeslagen aansluitingen ({accounts.length})</div>
    <UtilityTable testId="kiosk-utility-accounts-table">
      <thead className="hidden bg-slate-100 text-sm font-bold text-slate-700 md:table-header-group"><tr>
        <th scope="col" className={`${head} w-[15%]`}>Leverancier</th>
        <th scope="col" className={`${head} w-[18%]`}>Klantnummer</th>
        <th scope="col" className={`${head} w-[20%]`}>Aansluitnummer</th>
        <th scope="col" className={`${head} w-[32%]`}>Naam / adres</th>
        <th scope="col" className="w-[15%] px-3 py-4">Acties</th>
      </tr></thead>
      <tbody className="block md:table-row-group">{pageItems(filtered, page).map((item) => <tr key={item.id} className={row}>
        <UtilityCell label="Leverancier" className="font-bold">{labels[item.provider]}</UtilityCell>
        <UtilityCell label="Klantnummer">{item.customer_number}</UtilityCell>
        <UtilityCell label="Aansluitnummer">{item.connection_number || '—'}</UtilityCell>
        <UtilityCell label="Naam / adres">{[item.name, item.address].filter(Boolean).join(' · ') || '—'}</UtilityCell>
        <UtilityCell label="Acties" className="md:border-r-0"><button type="button" className={action} onClick={() => onEdit(item)}><Pencil className="h-4 w-4" /> Bewerken</button></UtilityCell>
      </tr>)}</tbody>
    </UtilityTable>
    {!filtered.length && <Empty>{accounts.length ? 'Geen aansluitingen gevonden.' : 'Nog geen aansluitingen. Voeg eerst een aansluiting toe.'}</Empty>}
    <KioskTablePagination count={filtered.length} page={page} setPage={setPage} unit="aansluitingen" label="Pagina's aansluitingen" />
  </section>;
}

export function DesktopOrder({ openBills, employees, selectedBills, selectedEmployees, pending, busy, storageError, toggle, setSelectedBills, setSelectedEmployees, accountLabel, labels, money, onSubmit }) {
  const [billQuery, setBillQuery] = useState('');
  const [employeeQuery, setEmployeeQuery] = useState('');
  const [billPage, setBillPage] = useState(1);
  const [employeePage, setEmployeePage] = useState(1);
  const filteredBills = openBills.filter((item) => searchMatches(billQuery, [accountLabel(item.account), item.period, money(item.amount_cents)]));
  const filteredEmployees = employees.filter((item) => searchMatches(employeeQuery, [item.name, item.phone]));
  return <section className="space-y-4">
    <div className="flex flex-wrap items-center gap-3">
      <h4 className="text-lg font-black">Kies openstaande rekeningen</h4>
      <SearchBox value={billQuery} onChange={(value) => { setBillQuery(value); setBillPage(1); }} label="Zoek openstaande rekening" placeholder="Zoek leverancier, aansluiting of maand…" />
    </div>
    <UtilityTable testId="kiosk-utility-order-bills-table">
      <thead className="hidden bg-slate-100 text-sm font-bold text-slate-700 md:table-header-group"><tr>
        <th scope="col" className={`${head} w-[10%]`}>Kies</th>
        <th scope="col" className={`${head} w-[18%]`}>Leverancier</th>
        <th scope="col" className={`${head} w-[34%]`}>Aansluiting</th>
        <th scope="col" className={`${head} w-[18%]`}>Maand</th>
        <th scope="col" className="w-[20%] px-3 py-4">Bedrag</th>
      </tr></thead>
      <tbody className="block md:table-row-group">{pageItems(filteredBills, billPage).map((item) => <tr key={item.id} className={row}>
        <UtilityCell label="Kies"><label className="inline-flex h-11 w-11 items-center justify-center"><input type="checkbox" className="h-5 w-5" aria-label={`Selecteer ${accountLabel(item.account)} ${item.period}`} disabled={!!pending} checked={selectedBills.includes(item.id)} onChange={() => toggle(setSelectedBills, item.id)} /></label></UtilityCell>
        <UtilityCell label="Leverancier" className="font-bold">{labels[item.account.provider]}</UtilityCell>
        <UtilityCell label="Aansluiting">{[item.account.customer_number, item.account.connection_number, item.account.name, item.account.address].filter(Boolean).join(' · ')}</UtilityCell>
        <UtilityCell label="Maand">{item.period}</UtilityCell>
        <UtilityCell label="Bedrag" className="md:border-r-0">{money(item.amount_cents)}</UtilityCell>
      </tr>)}</tbody>
    </UtilityTable>
    {!filteredBills.length && <Empty>{openBills.length ? 'Geen rekeningen gevonden.' : 'Er zijn geen openstaande rekeningen.'}</Empty>}
    <KioskTablePagination count={filteredBills.length} page={billPage} setPage={setBillPage} unit="rekeningen" label="Pagina's openstaande rekeningen" />
    <p className="font-black">Totaal: {money(openBills.filter((item) => selectedBills.includes(item.id)).reduce((sum, item) => sum + item.amount_cents, 0))} <span className="text-sm font-semibold text-slate-500">({selectedBills.length} geselecteerd)</span></p>
    <div className="flex flex-wrap items-center gap-3">
      <h4 className="text-lg font-black">Kies medewerkers voor sms</h4>
      <SearchBox value={employeeQuery} onChange={(value) => { setEmployeeQuery(value); setEmployeePage(1); }} label="Zoek medewerker" placeholder="Zoek naam of telefoonnummer…" />
    </div>
    <UtilityTable testId="kiosk-utility-order-employees-table">
      <thead className="hidden bg-slate-100 text-sm font-bold text-slate-700 md:table-header-group"><tr>
        <th scope="col" className={`${head} w-[10%]`}>Kies</th>
        <th scope="col" className={`${head} w-[45%]`}>Medewerker</th>
        <th scope="col" className="w-[45%] px-3 py-4">Telefoonnummer</th>
      </tr></thead>
      <tbody className="block md:table-row-group">{pageItems(filteredEmployees, employeePage).map((item) => <tr key={item.id} className={row}>
        <UtilityCell label="Kies"><label className="inline-flex h-11 w-11 items-center justify-center"><input type="checkbox" className="h-5 w-5" aria-label={`Selecteer medewerker ${item.name}`} disabled={!!pending} checked={selectedEmployees.includes(item.id)} onChange={() => toggle(setSelectedEmployees, item.id)} /></label></UtilityCell>
        <UtilityCell label="Medewerker">{item.name}</UtilityCell>
        <UtilityCell label="Telefoonnummer" className="md:border-r-0">{item.phone || 'Geen telefoonnummer'}</UtilityCell>
      </tr>)}</tbody>
    </UtilityTable>
    {!filteredEmployees.length && <Empty>{employees.length ? 'Geen medewerkers gevonden.' : 'Geen actieve medewerkers gevonden.'}</Empty>}
    <KioskTablePagination count={filteredEmployees.length} page={employeePage} setPage={setEmployeePage} unit="medewerkers" label="Pagina's medewerkers" />
    <p className="text-sm font-semibold text-slate-500">{selectedEmployees.length} medewerker(s) geselecteerd</p>
    <p className="text-sm text-slate-500">De bon wordt aan actieve kioskprinters aangeboden. Dit is geen bevestiging van een afdruk of betaling. Controleer eerdere opdrachten voordat u dezelfde rekening opnieuw verstuurt.</p>
    {pending && <p role="status" className="font-bold text-orange-700">Een eerdere opdracht is onbevestigd. Probeer dezelfde opdracht opnieuw.</p>}
    <button className={`${primary} disabled:opacity-50`} disabled={busy || !!storageError} onClick={onSubmit}>{busy ? 'Bezig…' : pending ? 'Opdracht opnieuw controleren' : 'Betaalopdracht maken en versturen'}</button>
  </section>;
}

export function DesktopHistory({ orders, receipt, busy, onRefresh, onShowReceipt, onRemove, statusText, money }) {
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const receiptRef = useRef(null);
  useEffect(() => {
    if (receipt) receiptRef.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  }, [receipt]);
  const receiptOrder = orders.find((order) => order.id === receipt?.id);
  const filtered = orders.filter((order) => searchMatches(query, [
    order.created_at.slice(0, 10), money(order.bills.reduce((sum, item) => sum + item.amount_cents, 0)),
    ...order.recipients.flatMap((recipient) => [recipient.name, statusText[recipient.sms.status] || recipient.sms.status]),
    statusText[order.printing.status] || order.printing.status,
  ]));
  return <section className="space-y-4">
    <div className="flex flex-wrap items-center gap-3">
      <SearchBox value={query} onChange={(value) => { setQuery(value); setPage(1); }} label="Zoek betaalopdracht" placeholder="Zoek datum, medewerker, bedrag of status…" />
      <button type="button" className="inline-flex min-h-14 items-center justify-center gap-2 rounded-2xl bg-slate-100 px-4 text-sm font-bold text-slate-700 hover:bg-slate-200 disabled:opacity-50" disabled={busy} onClick={onRefresh}><RefreshCw className="h-4 w-4" /> Status vernieuwen</button>
    </div>
    <p className="text-sm text-slate-500">Laatste 100 betaalopdrachten</p>
    <UtilityTable testId="kiosk-utility-history-table">
      <thead className="hidden bg-slate-100 text-sm font-bold text-slate-700 md:table-header-group"><tr>
        <th scope="col" className={`${head} w-[13%]`}>Datum</th>
        <th scope="col" className={`${head} w-[14%]`}>Bedrag</th>
        <th scope="col" className={`${head} w-[28%]`}>Medewerkers / sms</th>
        <th scope="col" className={`${head} w-[23%]`}>Printer</th>
        <th scope="col" className="w-[22%] px-3 py-4">Acties</th>
      </tr></thead>
      <tbody className="block md:table-row-group">{pageItems(filtered, page).map((order) => <tr key={order.id} className={row}>
        <UtilityCell label="Datum">{order.created_at.slice(0, 10)}</UtilityCell>
        <UtilityCell label="Bedrag">{money(order.bills.reduce((sum, item) => sum + item.amount_cents, 0))}</UtilityCell>
        <UtilityCell label="Medewerkers / sms">{order.recipients.map((recipient) => <div key={recipient.employee_id}>{recipient.name}: {statusText[recipient.sms.status] || recipient.sms.status}</div>)}</UtilityCell>
        <UtilityCell label="Printer">{statusText[order.printing.status] || order.printing.status}{order.printing.total ? ` (${order.printing.queued}/${order.printing.total})` : ''}</UtilityCell>
        <UtilityCell label="Acties" className="md:border-r-0"><div className="flex flex-wrap gap-1">
          <button type="button" className={action} disabled={busy} onClick={() => onShowReceipt(order)}>Bon bekijken</button>
          <button type="button" aria-label="Verwijder betaalopdracht uit geschiedenis" title="Verwijderen" className="inline-flex h-11 w-11 items-center justify-center rounded-lg bg-red-50 text-red-700 hover:bg-red-100 disabled:opacity-50" disabled={busy} onClick={() => onRemove(order)}><Trash2 className="h-4 w-4" /></button>
        </div></UtilityCell>
      </tr>)}</tbody>
    </UtilityTable>
    {!filtered.length && <Empty>{orders.length ? 'Geen betaalopdrachten gevonden.' : 'Nog geen betaalopdrachten.'}</Empty>}
    <KioskTablePagination count={filtered.length} page={page} setPage={setPage} unit="betaalopdrachten" label="Pagina's betaalopdrachten" />
    {receipt && <div ref={receiptRef}>
      <h4 className="text-lg font-black">Bon betaalopdracht{receiptOrder ? ` · ${receiptOrder.created_at.slice(0, 10)} · ${money(receiptOrder.bills.reduce((sum, item) => sum + item.amount_cents, 0))}` : ''}</h4>
      <ReceiptPreview receipt={receipt} />
    </div>}
  </section>;
}
