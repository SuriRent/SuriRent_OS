import { useState } from 'react';
import { ChevronDown } from 'lucide-react';

const METHODS = [
  ['cash', 'Contant'],
  ['bank', 'Bank'],
  ['pin', 'Pin'],
  ['creditcard', 'Creditcard'],
  ['ideal', 'iDEAL'],
  ['mope', 'Mopé'],
  ['uni5pay', 'Uni5Pay+'],
  ['stripe', 'Stripe overig'],
  ['unknown', 'Onbekend'],
];

const CURRENCIES = [
  ['SRD', 'border-orange-100 bg-gradient-to-br from-orange-50 to-white', 'bg-orange-200/35', 'text-orange-700'],
  ['USD', 'border-emerald-100 bg-gradient-to-br from-emerald-50 to-white', 'bg-emerald-200/35', 'text-emerald-700'],
  ['EUR', 'border-sky-100 bg-gradient-to-br from-sky-50 to-white', 'bg-sky-200/35', 'text-sky-700'],
];

export default function CashMethodSummary({ summary, loading, error, desktop, CurrencyFlag }) {
  const [expanded, setExpanded] = useState(false);
  const methodValue = (method, currency) => (summary?.online_details?.[method] ?? summary?.[method])?.[currency];
  const amount = (method, currency) => {
    const value = methodValue(method, currency);
    return Number.isFinite(value)
      ? value.toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      : 'Niet beschikbaar';
  };

  return <section className="space-y-2" data-testid="cash-method-summary">
    <div className="flex items-center justify-between gap-2 px-1">
      <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500">Kasgeld per valuta</h3>
      {!error && !loading && summary && <button type="button" onClick={() => setExpanded((value) => !value)}
        aria-expanded={expanded} aria-label={expanded ? 'Betaalmethoden verbergen' : 'Betaalmethoden tonen'}
        className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-bold text-slate-600 hover:bg-slate-100 hover:text-[#FF5C00]"
        data-testid="cash-methods-toggle">
        <span>{expanded ? 'Details verbergen' : 'Details tonen'}</span>
        <ChevronDown className={`h-4 w-4 shrink-0 text-slate-400 transition-transform ${expanded ? 'rotate-180' : ''}`} />
      </button>}
    </div>
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    {!error && loading && <p className="text-sm text-slate-500">Overzicht laden…</p>}
    {!error && !loading && summary && <>
      <div className="grid grid-cols-3 gap-1.5 px-0.5">
        {CURRENCIES.map(([currency, cardTone, glowTone, codeTone]) => (
          <div key={currency} className={`kiosk-ui-stat relative min-w-0 overflow-hidden rounded-2xl border shadow-[0_10px_22px_-16px_rgba(15,23,42,0.5)] ${desktop ? 'px-5 py-4' : 'px-2.5 py-3'} ${cardTone}`}
            data-testid={`kasgeld-bal-${currency}`}>
            <span aria-hidden="true" className={`absolute -right-5 -top-6 h-16 w-16 rounded-full ${glowTone}`} />
            <div className="relative flex items-center justify-between gap-1.5">
              <span className={`flex shrink-0 items-center justify-center overflow-hidden rounded-md border border-white/80 bg-white shadow-sm ${desktop ? 'h-10 w-14' : 'h-7 w-9'}`}><CurrencyFlag currency={currency} /></span>
              <span className={`rounded-full bg-white/75 px-2 py-1 font-extrabold tracking-wider ${desktop ? 'text-sm' : 'text-[9px]'} ${codeTone}`}>{currency}</span>
            </div>
            <div className="relative mt-3" data-testid={`cash-registered-total-${currency}`}>
              <p className={`font-semibold text-slate-500 ${desktop ? 'text-sm' : 'text-[10px]'}`}>Geregistreerd totaal</p>
              <p className={`break-words font-black leading-tight tabular-nums text-[#1B2A5C] ${desktop ? 'text-2xl' : 'text-sm'}`}>
                {amount('registered_total', currency)}
              </p>
            </div>
            {expanded && <div className="relative mt-3 space-y-2 border-t border-slate-200 pt-3">
              <p className="text-[10px] font-semibold text-slate-500">Betaalmethoden</p>
              {METHODS.filter(([key]) => {
                const value = methodValue(key, currency);
                return !Number.isFinite(value) || value !== 0;
              }).map(([key, label]) => (
                <div key={key} data-testid={`cash-method-${currency}-${key}`}>
                  <p className={`font-semibold ${key === 'unknown' ? 'text-amber-800' : 'text-slate-500'} ${desktop ? 'text-xs' : 'text-[10px]'}`}>{label}</p>
                  <p className={`break-words font-black leading-tight tabular-nums text-[#1B2A5C] ${desktop ? 'text-base' : 'text-xs'}`}>
                    {amount(key, currency)}
                  </p>
                </div>
              ))}
              {METHODS.every(([key]) => methodValue(key, currency) === 0) &&
                <p className="text-xs text-slate-500">Geen bedragen</p>}
            </div>}
          </div>
        ))}
      </div>
      {summary.cash_error && <p role="alert" className="text-sm text-red-700">{summary.cash_error}</p>}
    </>}
  </section>;
}
