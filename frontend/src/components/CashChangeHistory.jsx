import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { api, fmtMoney, formatError } from '../lib/api';

function summary(value) {
  if (!value) return 'Onbekend';
  return `${value.type === 'in' ? 'Inkomst' : 'Uitgave'} · ${fmtMoney(value.amount, value.currency || 'SRD')} · ${value.description || 'Geen omschrijving'} · ${String(value.entry_date || '').slice(0, 10)}`;
}

const titles = {
  create: 'Kasmutatie geboekt', delete: 'Verwijderd', update: 'Aangepast', salary_payout: 'Salaris uitbetaald',
  salary_reversal: 'Salarisuitbetaling teruggedraaid', deposit_excluded: 'Borg uitgesloten van kasgeld',
  deposit_included: 'Borg opgenomen in kasgeld', deposit_status_unknown: 'Borgstatus gewijzigd (status onbekend)',
  deposit_created: 'Borg ontvangen', deposit_settled: 'Borg afgerekend',
  deposit_deleted: 'Borg verwijderd', deposit_deletion_review: 'Borg verwijderen gestart — controle nodig',
  payment_deleted: 'Betaling verwijderd', payment_deletion_review: 'Betaling verwijderen gestart — controle nodig',
  payment_reassigned: 'Betaling aan andere factuur gekoppeld', payment_reassignment_review: 'Betaling verplaatsen gestart — controle nodig',
  payment_created: 'Betaling geregistreerd', payment_approved: 'Betaling goedgekeurd',
  payment_rejected: 'Betaling afgewezen', payment_approval_review: 'Goedkeuring vereist controle',
  payment_allocation_review: 'Factuurtoewijzing vereist controle',
  payment_allocated: 'Betaling aan factuur toegewezen',
  payment_credit_application_started: 'Tegoedverrekening gestart',
  payment_credit_applied: 'Betalingstegoed verrekend',
  payment_credit_adjusted: 'Betalingstegoed aangepast',
  payment_credit_application_review: 'Tegoedverrekening vereist controle',
  cash_count_recorded: 'Kluis geteld',
  cash_difference_approved: 'Kasverschil goedgekeurd',
  cash_count_staled: 'Telling verouderd — nieuwe telling nodig',
};

const creditAdjustmentReasons = {
  overpayment_rebalance: 'Herbalancering van een overbetaling',
  overpayment_repair: 'Herstel van een overbetaling',
  unallocated_overflow: 'Niet-toegewezen betaaloverschot',
};

export function CashHistoryToggle({ label, open, onClick, testId }) {
  return <button type="button" data-testid={testId} aria-label={label} aria-expanded={open} onClick={onClick}
    className="inline-flex min-h-8 items-center gap-1 rounded-lg px-2 text-xs font-bold text-slate-600 hover:bg-slate-100 hover:text-[#FF5C00]">
    <span>{open ? 'Sluiten' : label}</span>
    <ChevronDown className={`h-4 w-4 shrink-0 text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`} />
  </button>;
}

export default function CashChangeHistory({
  revision = 0, sourceItems, sourceBalances, compact = false, label = 'Geschiedenis',
  open: controlledOpen, onOpenChange, hideTrigger = false,
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const open = controlledOpen === undefined ? localOpen : controlledOpen;
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const request = useRef(0);
  const load = useCallback(async () => {
    const id = ++request.current;
    setData(null); setLoading(true); setError('');
    try {
      const response = await api.get('/kasgeld/audit');
      if (request.current === id) setData(response.data);
    } catch (e) {
      if (request.current === id) setError(formatError(e));
    } finally {
      if (request.current === id) setLoading(false);
    }
  }, []);
  useEffect(() => {
    if (!open) return undefined;
    load();
    window.addEventListener('surirent:live-change', load);
    return () => {
      request.current += 1;
      window.removeEventListener('surirent:live-change', load);
    };
  }, [open, revision, sourceItems, sourceBalances, load]);
  const toggleOpen = () => {
    const nextOpen = !open;
    if (controlledOpen === undefined) setLocalOpen(nextOpen);
    onOpenChange?.(nextOpen);
  };
  return <section className={compact ? 'w-full' : 'rounded-2xl border border-slate-200 bg-white p-4'} data-testid="cash-change-history">
    {!hideTrigger && <div className={compact ? 'flex justify-end' : ''}>
      <button type="button" className={compact
        ? 'inline-flex min-h-9 items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 text-xs font-bold text-slate-700 hover:border-slate-300 hover:bg-slate-50'
        : 'font-black text-slate-900'} aria-label={compact ? 'Kasgeschiedenis en wijzigingen' : undefined} aria-expanded={open} onClick={() => {
        toggleOpen();
      }}>
        <span>{compact ? label : 'Kasgeschiedenis en wijzigingen'}</span>
        {compact && <ChevronDown className={`h-4 w-4 shrink-0 text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`} />}
      </button>
    </div>}
    {open && <div className={compact
      ? 'mt-2 max-h-[65vh] overflow-y-auto rounded-xl border border-slate-200 bg-white p-4 shadow-sm space-y-3'
      : 'mt-3 space-y-3'}>
      <p className="text-sm text-slate-600">Handmatige wijzigingen, betaalregistraties en correcties, beschikbare salarisuitbetalingen en terugdraaiingen, en borgontvangsten, afrekeningen en kasstatuswijzigingen vanaf invoering van deze functies. Eerdere gegevens en andere financiële wijzigingen kunnen ontbreken; dit is geen volledig auditspoor.</p>
      {loading && <p>Laden…</p>}
      {error && <p role="alert" className="text-red-700">{error}</p>}
      {data && !data.items.length && <p className="text-sm">Geen vastgelegde wijzigingen.</p>}
      {data?.items.map((item, index) => <div key={`${item.entry_id}-${item.at}-${index}`} className="rounded-xl bg-slate-50 p-3 text-sm">
        <p className="font-bold">{titles[item.action] || 'Onbekende wijziging'} · {item.by_name || 'Onbekend'} · {item.at || 'Tijdstip onbekend'}</p>
        {item.source === 'cash_reconciliation' ? <>
          {['SRD', 'USD', 'EUR'].map((currency) => <p key={currency}>
            {currency}: verwacht {fmtMoney(item.expected_balances?.[currency] || 0, currency)} ·
            geteld {fmtMoney(item.counted_balances?.[currency] || 0, currency)} ·
            verschil {fmtMoney(item.differences?.[currency] || 0, currency)}
          </p>)}
          {item.note && <p>Toelichting: {item.note}</p>}
          {item.status && <p>Status: {item.status}</p>}
        </> : item.source === 'payment' ? <>
          <p>Betaling: {(item.after || item.before)?.amount == null ? 'Bedrag niet vastgelegd' : fmtMoney((item.after || item.before).amount, (item.after || item.before).currency || 'SRD')} · {(item.after || item.before)?.method || 'Betaalmethode onbekend'} · {(item.after || item.before)?.receipt_number || 'Geen bonnummer'}</p>
          {(item.before || item.after) && <p>Status: {item.before?.status || 'Nieuw'} → {item.after?.status || 'Verwijderd'}</p>}
          {item.action === 'payment_rejected' && item.details?.reason && <p>Reden: {item.details.reason}</p>}
          {(item.action === 'payment_reassigned' || item.action === 'payment_reassignment_review') && <p>Factuur: {item.before?.invoice_number || item.before?.invoice_id || 'Onbekend'} → {item.after?.invoice_number || item.after?.invoice_id || item.details?.invoice_id || 'Onbekend'}</p>}
          {item.action === 'payment_allocated' && <p>Factuur: {item.details?.invoice_number || item.details?.invoice_id || 'Onbekend'} · Toegewezen: {fmtMoney(item.details?.applied, (item.after || item.before)?.currency || 'SRD')}</p>}
          {(item.action === 'payment_credit_application_started' || item.action === 'payment_credit_application_review') && item.details?.invoice_id && <p>Factuur: {item.details.invoice_id} · Bedrag: {fmtMoney(item.details.amount, (item.after || item.before)?.currency || 'SRD')}</p>}
          {item.action === 'payment_credit_applied' && <p>Verrekend: {fmtMoney(item.details?.applied, (item.after || item.before)?.currency || 'SRD')} · Tegoed: {fmtMoney(item.details?.remaining_before, (item.after || item.before)?.currency || 'SRD')} → {fmtMoney(item.details?.remaining_after, (item.after || item.before)?.currency || 'SRD')}</p>}
          {item.action === 'payment_credit_adjusted' && <p>Tegoed aangepast met {fmtMoney(item.details?.adjustment, (item.after || item.before)?.currency || 'SRD')} · Aanleiding: {creditAdjustmentReasons[item.details?.reason] || item.details?.reason || 'Onbekend'}</p>}
          {(item.action === 'payment_deletion_review' || item.action === 'payment_reassignment_review' || item.action === 'payment_approval_review' || item.action === 'payment_allocation_review' || item.action === 'payment_credit_application_review' || item.after?.status === 'allocation_review') && <p className="font-bold text-amber-800">De verwerking is mogelijk niet afgerond. Controleer de betaling en gekoppelde facturen voordat u opnieuw probeert.</p>}
        </> : item.source === 'manual' || !item.source ? <>
          {item.before && <p>Vóór: {summary(item.before)}</p>}
          {item.after && <p>{item.action === 'create' ? 'Boeking:' : 'Na:'} {summary(item.after)}</p>}
        </> : <>
          <p>{item.amount == null ? 'Bedrag bij wijziging niet vastgelegd' : fmtMoney(item.amount, item.currency || 'SRD')}</p>
          {item.employee_name && <p>{item.employee_name} · {item.period_month}/{item.period_year}</p>}
          {item.reference && <p>Bon: {item.reference}</p>}
          {item.source === 'deposit' && (item.before || item.after) && <p>Status: {item.before?.status || 'Nieuw'} → {item.after?.status || (item.action === 'deposit_deleted' ? 'Verwijderd' : 'Onbekend')}</p>}
          {item.details?.refund_amount != null && <p>Terugbetaald: {fmtMoney(item.details.refund_amount, item.currency || 'SRD')} · Verrekend: {fmtMoney(item.details.deduction || 0, item.currency || 'SRD')}</p>}
          {item.action === 'deposit_deletion_review' && <p className="font-bold text-amber-800">De borg is mogelijk verwijderd zonder dat de auditregistratie is afgerond. Controleer de borg en het kassaldo voordat u opnieuw probeert.</p>}
        </>}
      </div>)}
      {data?.has_more && <p className="text-sm font-bold text-amber-800">Alleen de 200 recentste gebeurtenissen worden getoond.</p>}
    </div>}
  </section>;
}
