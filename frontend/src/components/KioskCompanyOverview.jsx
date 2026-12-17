import { useEffect, useState } from 'react';
import { BarChart3, CircleAlert, Loader2, Wallet, CircleCheck } from 'lucide-react';
import { api, fmtMoney, formatError } from '../lib/api';

const STATS = [
  ['paid', 'Ontvangen bedrag', 'In de gekozen maand, exclusief borgverrekening', CircleCheck, 'bg-emerald-100 text-emerald-700'],
  ['outstanding', 'Openstaand bedrag', 'Huidig saldo, inclusief achterstand', Wallet, 'bg-orange-100 text-orange-700'],
  ['overdue', 'Achterstandsbedrag', 'Huidige vervallen facturen', CircleAlert, 'bg-red-100 text-red-700'],
];

const TABS = [
  ['summary', 'Samenvatting'], ['payments', 'Betalingen'], ['months', 'Per maand'],
  ['locations', 'Locaties'], ['invoices', 'Facturen'], ['cash', 'Kasgeld'],
];
const METHOD_NAMES = {
  contant: 'Contant', bank: 'Bankoverschrijving', creditcard: 'Creditcard', ideal: 'iDEAL',
  pin: 'Pin', mope: 'Mopé', uni5pay_qr: 'Uni5Pay+ QR', uni5pay_link: 'Uni5Pay+',
  borgverrekening: 'Borgverrekening', onbekend: 'Onbekend',
};

function Amounts({ amounts }) {
  const entries = Object.entries(amounts).sort(([a], [b]) => a.localeCompare(b));
  return entries.length
    ? entries.map(([currency, amount]) => <span key={currency} className="block">{fmtMoney(amount, currency)}</span>)
    : <span className="text-slate-400">Geen betalingen</span>;
}

function dateLabel(value) {
  if (!value) return 'Geen datum';
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T12:00:00Z` : value);
  return Number.isNaN(date.getTime()) ? 'Onbekende datum' : date.toLocaleDateString('nl-NL', { timeZone: 'America/Paramaribo' });
}

function monthLabel(value) {
  const [year, month] = value.split('-').map(Number);
  return new Intl.DateTimeFormat('nl-NL', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(year, month - 1, 1)));
}

const panelClass = 'rounded-2xl border border-slate-200 bg-white p-4 shadow-sm';
const rowClass = 'flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 py-3 text-sm';

export function KioskCompanyOverview({ Shell, onClose }) {
  const [summary, setSummary] = useState(null);
  const [details, setDetails] = useState(null);
  const [period, setPeriod] = useState('');
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [tab, setTab] = useState('summary');
  const [invoicePage, setInvoicePage] = useState(0);
  const [cashBalance, setCashBalance] = useState(null);
  const [cashBalanceError, setCashBalanceError] = useState('');
  const [cashBalanceAttempt, setCashBalanceAttempt] = useState(0);
  const [cashEntries, setCashEntries] = useState(null);
  const [cashEntriesError, setCashEntriesError] = useState('');
  const [cashEntriesAttempt, setCashEntriesAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setError('');
    api.get('/kiosk/company-overview', {
      signal: controller.signal, params: period ? { period } : {},
    }).then(async (overview) => {
      const detail = await api.get('/kiosk/company-overview-details', {
        signal: controller.signal, params: { period: overview.data.period },
      });
      if (!controller.signal.aborted) {
        setSummary(overview.data);
        setDetails(detail.data);
      }
    }).catch((err) => {
      if (!controller.signal.aborted) setError(`Overzicht laden is niet gelukt. ${formatError(err)}`);
    });
    return () => controller.abort();
  }, [period, attempt]);

  useEffect(() => {
    const controller = new AbortController();
    setCashBalance(null);
    setCashBalanceError('');
    api.get('/kiosk/kasgeld/method-summary', { signal: controller.signal }).then(({ data }) => {
      if (!data?.cash || typeof data.cash !== 'object' || Array.isArray(data.cash)) {
        throw new Error(data?.cash_error || 'Het contante kassaldo is niet beschikbaar.');
      }
      if (!controller.signal.aborted) setCashBalance(data.cash);
    }).catch((err) => {
      if (!controller.signal.aborted) setCashBalanceError(`Kasgeldsaldo laden is niet gelukt. ${formatError(err)}`);
    });
    return () => controller.abort();
  }, [cashBalanceAttempt]);

  useEffect(() => {
    if (tab !== 'cash') return undefined;
    const controller = new AbortController();
    setCashEntries(null);
    setCashEntriesError('');
    api.get('/kiosk/kasgeld', { signal: controller.signal }).then(({ data }) => {
      if (!controller.signal.aborted) setCashEntries(data);
    }).catch((err) => {
      if (!controller.signal.aborted) setCashEntriesError(`Kasmutaties laden is niet gelukt. ${formatError(err)}`);
    });
    return () => controller.abort();
  }, [tab, cashEntriesAttempt]);

  const monthLoading = Boolean(period && (summary?.period !== period || details?.period !== period));
  const invoicePages = Math.max(1, Math.ceil((details?.invoices.items.length || 0) / 6));
  const currentInvoicePage = Math.min(invoicePage, invoicePages - 1);
  const cashBalancePanel = <section className={panelClass} data-testid="kiosk-overview-cash-balance">
    <h4 className="font-bold text-slate-900">Contant kassaldo <span className="text-xs font-normal text-slate-500">· huidige stand</span></h4>
    <p className="mt-1 text-xs text-slate-500">Inclusief goedgekeurde kluistellingen, ongeacht de gekozen maand.</p>
    {cashBalanceError ? <div role="alert" className="mt-2 text-sm text-red-700">{cashBalanceError}
      <button type="button" onClick={() => setCashBalanceAttempt((value) => value + 1)}
        className="ml-3 min-h-11 rounded-xl bg-slate-100 px-3 font-bold">Saldo opnieuw ophalen</button>
    </div> : cashBalance
      ? <div className="mt-2 flex flex-wrap gap-x-6 gap-y-1 text-sm font-black text-slate-900">
        {Object.keys(cashBalance).length ? Object.entries(cashBalance).sort(([a], [b]) => a.localeCompare(b))
          .map(([currency, amount]) => <span key={currency}>{fmtMoney(amount, currency)}</span>)
          : <span className="font-normal text-slate-500">Geen saldo beschikbaar.</span>}
      </div>
      : <Loader2 className="mt-2 h-5 w-5 animate-spin text-orange-600" aria-label="Kasgeldsaldo laden" />}
  </section>;

  return (
    <Shell title="Overzicht" subtitle="Financieel overzicht van het bedrijf" Icon={BarChart3}
      testId="kiosk-company-overview" xwide tall onClose={onClose} surfaceClassName="kiosk-management-popup">
      {summary && (
        <label className="flex items-center gap-3 text-sm font-bold text-slate-700">
          Maand
          <input type="month" value={period || summary.period} max={summary.current_period}
            className="rounded-lg border border-slate-200 px-3 py-2"
            onChange={(event) => {
              if (!event.target.value || event.target.value > summary.current_period) return;
              setError('');
              setPeriod(event.target.value);
            }} />
        </label>
      )}
      {(!summary || !details || monthLoading) && !error && <Loader2 className="mx-auto my-8 h-7 w-7 animate-spin text-orange-600" aria-label="Overzicht laden" />}
      {summary && details && !monthLoading && !error && <>
        <nav aria-label="Onderdelen financieel overzicht" className="flex flex-wrap gap-2">
          {TABS.map(([id, label]) => <button type="button" key={id} onClick={() => setTab(id)}
            aria-pressed={tab === id}
            className={`min-h-11 rounded-xl px-4 text-sm font-bold ${tab === id ? 'bg-orange-600 text-white' : 'bg-white text-slate-700 hover:bg-orange-50'}`}>
            {label}
          </button>)}
        </nav>
        {tab === 'summary' && <>
        <div className="grid grid-cols-3 gap-3">
          {STATS.map(([key, title, caption, Icon, color]) => (
            <section key={key} className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm" data-testid={`kiosk-overview-${key}`}>
              <Icon className={`mb-3 h-8 w-8 rounded-lg p-1.5 ${color}`} />
              <h4 className="text-sm font-bold text-slate-700">{title}</h4>
              {(Object.keys(summary[key]).length ? Object.entries(summary[key]).sort() : [['SRD', 0]]).map(([currency, amount]) => (
                <p key={currency} className="mt-1 break-words text-xl font-black text-slate-900">{fmtMoney(amount, currency)}</p>
              ))}
              <p className="mt-1 text-xs text-slate-500">{caption}</p>
            </section>
          ))}
        </div>
        <section className={panelClass} data-testid="kiosk-overview-occupancy">
          <h4 className="font-bold text-slate-900">Appartementen <span className="text-xs font-normal text-slate-500">· huidige stand</span></h4>
          <p className="mt-2 text-sm text-slate-700">
            <strong>{details.occupancy.occupied}</strong> verhuurd · <strong>{details.occupancy.vacant}</strong> vrij
            {details.occupancy.other > 0 && <> · <strong>{details.occupancy.other}</strong> overige status</>}
          </p>
        </section>
        <section className={panelClass}>
          <h4 className="font-bold text-slate-900">Facturen <span className="text-xs font-normal text-slate-500">· huidige stand</span></h4>
          <p className="mt-2 text-sm text-slate-700"><strong>{details.invoices.open_count}</strong> openstaand, waarvan <strong>{details.invoices.overdue_count}</strong> achterstallig.</p>
        </section>
        {cashBalancePanel}
        </>}
        {tab === 'payments' && <>
          <section className={panelClass} data-testid="kiosk-overview-methods">
            <h4 className="font-bold text-slate-900">Betaalmethoden · {monthLabel(summary.period)}</h4>
            <p className="mb-2 text-xs text-slate-500">Borgverrekeningen zijn geen nieuwe ontvangsten en tellen niet mee.</p>
            {!details.methods.length && <p className="mt-3 text-sm text-slate-500">Geen betalingen in deze maand.</p>}
            {details.methods.map((method) => <div className={rowClass} key={method.method}>
              <span>{METHOD_NAMES[method.method] || method.method} <span className="text-slate-500">· {method.count} betaling(en)</span></span>
              <strong className="text-right"><Amounts amounts={method.amounts} /></strong>
            </div>)}
          </section>
          <section className={panelClass} data-testid="kiosk-overview-recent">
            <h4 className="font-bold text-slate-900">Recente betalingen</h4>
            <p className="mb-2 text-xs text-slate-500">Maximaal 10 goedgekeurde betalingen in de gekozen maand, exclusief borgverrekeningen.</p>
            {!details.recent_payments.length && <p className="text-sm text-slate-500">Geen betalingen in deze maand.</p>}
            {details.recent_payments.map((payment) => <div className={rowClass} key={payment.id}>
              <span><strong>{payment.tenant_name || 'Onbekende huurder'}</strong>
                <span className="block text-slate-500">{dateLabel(payment.paid_at)} · {METHOD_NAMES[payment.method] || payment.method || 'Onbekend'}
                  {payment.apartment_number && ` · ${payment.apartment_number}`}</span>
              </span>
              <strong>{fmtMoney(payment.amount, payment.currency || 'SRD')}</strong>
            </div>)}
          </section>
        </>}
        {tab === 'months' && <section className={panelClass} data-testid="kiosk-overview-months">
          <h4 className="font-bold text-slate-900">Ontvangen betalingen per maand</h4>
          <p className="mb-2 text-xs text-slate-500">De gekozen maand en de vijf maanden ervoor. Valuta worden niet opgeteld.</p>
          {details.months.map((month) => <div className={rowClass} key={month.period}>
            <span className="capitalize">{monthLabel(month.period)}</span><strong className="text-right"><Amounts amounts={month.paid} /></strong>
          </div>)}
        </section>}
        {tab === 'locations' && <section className={panelClass} data-testid="kiosk-overview-locations">
          <h4 className="font-bold text-slate-900">Overzicht per locatie</h4>
          <p className="mb-2 text-xs text-slate-500">Betalingen in de gekozen maand op basis van de huidige indeling; bezetting is de huidige stand.</p>
          {!details.locations.length && <p className="text-sm text-slate-500">Nog geen locaties of appartementen.</p>}
          {details.locations.map((location) => <div className={rowClass} key={location.id || 'other'}>
            <span><strong>{location.name}</strong><span className="block text-slate-500">
              {location.occupied} verhuurd · {location.vacant} vrij{location.other > 0 && ` · ${location.other} overige status`}
            </span></span>
            <strong className="text-right"><Amounts amounts={location.paid} /></strong>
          </div>)}
        </section>}
        {tab === 'invoices' && <section className={panelClass} data-testid="kiosk-overview-invoices">
          <h4 className="font-bold text-slate-900">Openstaande facturen</h4>
          <p className="mb-2 text-xs text-slate-500">Huidige stand: {details.invoices.open_count} openstaand, waarvan {details.invoices.overdue_count} achterstallig.</p>
          {!details.invoices.items.length && <p className="text-sm text-slate-500">Geen openstaande facturen.</p>}
          {details.invoices.items.slice(currentInvoicePage * 6, (currentInvoicePage + 1) * 6).map((invoice) => <div className={rowClass} key={invoice.id}>
            <span><strong>{invoice.invoice_number || 'Factuur'} · {invoice.tenant_name || 'Onbekende huurder'}</strong>
              <span className="block text-slate-500">{invoice.bucket === 'overdue' ? 'Achterstallig' : 'Openstaand'}
                {invoice.due_date && ` · Vervaldatum ${dateLabel(invoice.due_date)}`}
                {invoice.apartment_number && ` · ${invoice.apartment_number}`}</span>
            </span>
            <strong>{fmtMoney(invoice.balance, invoice.currency || 'SRD')}</strong>
          </div>)}
          {invoicePages > 1 && <div className="flex items-center justify-between gap-3 border-t border-slate-100 pt-3">
            <button type="button" disabled={currentInvoicePage === 0} onClick={() => setInvoicePage(currentInvoicePage - 1)}
              className="min-h-11 rounded-xl bg-slate-100 px-4 text-sm font-bold disabled:opacity-40">Vorige</button>
            <span className="text-sm text-slate-600">Pagina {currentInvoicePage + 1} van {invoicePages}</span>
            <button type="button" disabled={currentInvoicePage === invoicePages - 1} onClick={() => setInvoicePage(currentInvoicePage + 1)}
              className="min-h-11 rounded-xl bg-slate-100 px-4 text-sm font-bold disabled:opacity-40">Volgende</button>
          </div>}
        </section>}
        {tab === 'cash' && <>
          {cashBalancePanel}
          <section className={panelClass} data-testid="kiosk-overview-cash-entries">
            <h4 className="font-bold text-slate-900">Recente kasmutaties</h4>
            <p className="mb-2 text-xs text-slate-500">De zes meest recente regels uit Kasgeld, ongeacht de gekozen maand.</p>
            {cashEntriesError ? <div role="alert" className="text-sm text-red-700">{cashEntriesError}
              <button type="button" onClick={() => setCashEntriesAttempt((value) => value + 1)}
                className="ml-3 min-h-11 rounded-xl bg-slate-100 px-3 font-bold">Mutaties opnieuw ophalen</button>
            </div> : !cashEntries ? <Loader2 className="mx-auto my-6 h-6 w-6 animate-spin text-orange-600" aria-label="Kasmutaties laden" />
              : !cashEntries.length ? <p className="text-sm text-slate-500">Geen kasmutaties gevonden.</p>
                : cashEntries.slice(0, 6).map((entry) => <div className={rowClass} key={entry.id}>
                  <span><strong>{entry.description || entry.category || 'Kasmutatie'}</strong>
                    <span className="block text-slate-500">{dateLabel(entry.entry_date || entry.created_at)}
                      {entry.excluded_from_balance && ' · Niet in saldo'}</span>
                  </span>
                  <strong className={entry.excluded_from_balance ? 'text-slate-500' : entry.type === 'in' ? 'text-emerald-700' : 'text-red-700'}>
                    {entry.type === 'in' ? '+' : '−'}{fmtMoney(entry.amount, entry.currency || 'SRD')}
                  </strong>
                </div>)}
          </section>
        </>}
      </>}
      {error && <div role="alert" className="rounded-xl bg-red-50 p-4 text-sm text-red-700">
        <p className="font-semibold">{error}</p>
        <button type="button" onClick={() => setAttempt((value) => value + 1)}
          className="mt-3 min-h-11 rounded-xl bg-white px-4 font-bold text-red-700">
          Overzicht opnieuw ophalen
        </button>
      </div>}
    </Shell>
  );
}
