import { useContext, useRef, useState } from 'react';
import { Banknote, ChevronLeft, ChevronRight, Coins, Loader2, RotateCcw, X } from 'lucide-react';
import { api, fmtMoney, formatError, MONTHS_NL } from '../lib/api';
import KeyboardSafeModal, { ModalHostContext } from './KeyboardSafeModal';
import NumPad from './NumPad';

export function SalaryPeriodControls({ month, year, onStep, cashEnabled, settingsLoading, onCashChange }) {
  const isStaff = localStorage.getItem('kiosk_staff') === '1';
  return <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-3">
    <div className="flex w-full min-w-0 items-center gap-2" data-testid="salary-period-controls">
      <button type="button" onClick={() => onStep(-1)} aria-label="Vorige salarismaand" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-slate-200"><ChevronLeft className="h-4 w-4" /></button>
      <span className="min-w-0 flex-1 text-center text-sm font-bold capitalize" data-testid="salary-period">{MONTHS_NL[month - 1]} {year}</span>
      <button type="button" onClick={() => onStep(1)} aria-label="Volgende salarismaand" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-slate-200"><ChevronRight className="h-4 w-4" /></button>
    </div>
    <label className="flex items-center gap-2 text-sm font-semibold text-slate-700">
      <input type="checkbox" checked={cashEnabled} disabled={settingsLoading || isStaff} onChange={(e) => onCashChange(e.target.checked)} data-testid="salary-cash-setting" />
      Uitbetalingen opnemen in kasgeld
    </label>
    <p className="w-full text-xs text-slate-500">Deze bedrijfsinstelling geldt alleen voor nieuwe uitbetalingen.</p>
  </div>;
}

export function PayoutHistory({ period, onReverse }) {
  if (!period?.payouts?.length) return <p className="text-sm text-slate-500">Nog geen uitbetalingen voor deze maand.</p>;
  return <div className="overflow-x-auto rounded-xl border border-slate-200">
    <table className="w-full min-w-[600px] text-left text-sm">
      <thead className="bg-slate-100"><tr>{['Datum', 'Bedrag', 'Kasgeld', 'Status', 'Actie'].map((label) => <th key={label} className="px-3 py-3">{label}</th>)}</tr></thead>
      <tbody>{period.payouts.map((payout) => <tr key={payout.id} data-testid={`salary-payout-${payout.id}`} className="border-t border-slate-100">
        <td className="px-3 py-2">{new Date(payout.created_at).toLocaleString('nl-NL')}</td>
        <td className="px-3 py-2">{fmtMoney(payout.amount, period.currency)}</td>
        <td className="px-3 py-2">{payout.cash_enabled ? 'Ja' : 'Nee'}</td>
        <td className="px-3 py-2">{payout.reversed ? 'Teruggedraaid' : 'Uitbetaald'}
          {payout.delivery && <div className="mt-1 text-xs text-slate-500">
            Bericht: {payout.delivery.sms?.status === 'whatsapp_accepted' ? 'WhatsApp aangeboden na mislukte SMS' : payout.delivery.sms?.status === 'accepted' ? 'SMS aangeboden' : payout.delivery.sms?.status === 'unavailable' ? 'niet beschikbaar' : payout.delivery.sms?.status === 'cancelled' ? 'geannuleerd' : 'controle nodig'}
            {' · '}Printer: {payout.delivery.print?.status === 'queued' ? 'opdracht aangeboden' : payout.delivery.print?.status === 'unavailable' ? 'niet beschikbaar' : payout.delivery.print?.status === 'cancelled' ? 'geannuleerd' : 'controle nodig'}
          </div>}
        </td>
        <td className="px-3 py-2">{!payout.reversed && <button type="button" onClick={() => onReverse(period, payout)}
          data-testid={`salary-reverse-${payout.id}`} className="inline-flex min-h-11 items-center gap-1 rounded-xl bg-slate-100 px-3 font-bold text-red-600"><RotateCcw className="h-4 w-4" /> Terugdraaien</button>}</td>
      </tr>)}</tbody>
    </table>
  </div>;
}

function requestId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export default function EmployeePayout({ employee, period, month, year, cashEnabled, onCancel, onSaved, onReverse, kiosk = false }) {
  const host = useContext(ModalHostContext);
  const storageKey = `salary-payout-pending:${employee.id}:${year}:${month}`;
  const [stored] = useState(() => {
    try {
      const value = localStorage.getItem(storageKey);
      if (!value) return { pending: null };
      const pending = JSON.parse(value);
      if (pending.employee_id !== employee.id || pending.period_month !== month || pending.period_year !== year ||
          typeof pending.request_id !== 'string' || typeof pending.amount !== 'string' || typeof pending.cash_enabled !== 'boolean') throw new Error('Ongeldige opgeslagen uitbetaling');
      return { pending };
    } catch {
      return { error: 'De uitbetaling kan niet veilig worden geregistreerd: lokale opslag is niet beschikbaar of bevat ongeldige gegevens.' };
    }
  });
  const [pending, setPending] = useState(stored.pending || null);
  const [amount, setAmount] = useState(stored.pending?.amount || '');
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const [error, setError] = useState(stored.error || '');
  const [reverseFor, setReverseFor] = useState(null);
  const [showHistory, setShowHistory] = useState(false);
  const [success, setSuccess] = useState(null);
  const salary = period?.salary ?? employee.monthly_salary;
  const remaining = period?.remaining ?? salary;
  const currency = period?.currency || employee.currency;
  const save = async () => {
    if (saving.current) return;
    setError('');
    if (!pending && (!/^\d+(?:[.,]\d{1,2})?$/.test(amount) || Number(amount.replace(',', '.')) <= 0 || Number(amount.replace(',', '.')) > Number(remaining))) {
      setError('Vul een bedrag groter dan nul en niet hoger dan het openstaande salaris in.');
      return;
    }
    saving.current = true;
    setBusy(true);
    const firstAttempt = !pending;
    let payload = pending;
    let posted = false;
    try {
      if (!payload) {
        payload = { employee_id: employee.id, period_month: month, period_year: year, amount: amount.replace(',', '.'), request_id: requestId(), cash_enabled: cashEnabled };
        localStorage.setItem(storageKey, JSON.stringify(payload));
        setPending(payload);
      }
      const { data } = await api.post('/salary-payouts', payload);
      posted = true;
      await onSaved();
      localStorage.removeItem(storageKey);
      setPending(null);
      setSuccess(data?.payouts?.find((p) => p.id === payload.request_id)?.delivery || {});
    } catch (e) {
      const status = e?.response?.status;
      if (firstAttempt && !posted && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        try { localStorage.removeItem(storageKey); setPending(null); }
        catch { setError('Lokale opslag is niet beschikbaar. Controleer de uitbetaling voordat u verdergaat.'); return; }
      }
      const message = formatError(e, 'Uitbetaling registreren mislukt.');
      setError(!firstAttempt && !posted && status >= 400 && status < 500
        ? `${message} De eerdere poging blijft onbevestigd; controleer de registratie voordat u verdergaat.`
        : message);
    }
    finally { saving.current = false; setBusy(false); }
  };
  return <ModalHostContext.Provider value={kiosk ? null : host}>
    <KeyboardSafeModal onClose={busy ? undefined : onCancel} testId="salary-payout-modal" bottomSheet={kiosk} maxWidthClass={kiosk ? 'sm:max-w-md' : 'sm:max-w-lg'}>
    <KeyboardSafeModal.Header>
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-orange-100">
            <Banknote className="h-7 w-7 text-orange-600" strokeWidth={2.5} />
          </div>
          <div className="min-w-0">
            <h3 className="text-xl font-black leading-tight text-slate-900">{success ? 'Uitbetaling geregistreerd' : showHistory ? 'Uitbetalingen' : 'Salaris uitbetalen'}</h3>
            <p className="mt-1 text-sm leading-tight text-slate-500">{success ? 'Salarisbon' : showHistory ? 'Uitbetalingsgeschiedenis' : 'Voer het uitbetalingsbedrag in'}</p>
          </div>
        </div>
        <button type="button" disabled={busy} onClick={onCancel} aria-label="Sluiten" className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-slate-100"><X className="h-7 w-7" /></button>
      </div>
    </KeyboardSafeModal.Header>
    <KeyboardSafeModal.Body>
      <div className="space-y-3">
        <p className="font-bold">{employee.name} · <span className="capitalize">{MONTHS_NL[month - 1]} {year}</span></p>
        <p className="text-sm">Salaris {fmtMoney(salary, currency)} · Uitbetaald {fmtMoney(period?.paid ?? 0, currency)} · Open {fmtMoney(remaining, currency)}</p>
        {success ? <div className="space-y-3" data-testid="salary-payout-delivery">
          <p className="rounded-xl bg-slate-100 p-3 text-sm" role="status">
            {success.sms?.status === 'whatsapp_accepted' ? 'SMS mislukt; WhatsApp met bon aangeboden aan Messente. Aflevering is nog niet bevestigd.'
              : success.sms?.status === 'accepted' ? 'SMS met bon aangeboden aan de SMS-dienst; aflevering is nog niet bevestigd.'
              : success.sms?.status === 'unavailable' ? 'SMS niet verzonden: controleer het telefoonnummer en de SMS-instellingen.'
              : success.sms?.status === 'failed' ? 'SMS niet verzonden: controleer het telefoonnummer, de SMS-instellingen en de publieke link.'
              : 'SMS niet bevestigd of niet verzonden. Controleer de SMS-status voordat u opnieuw verstuurt.'}
          </p>
          <p className="rounded-xl bg-slate-100 p-3 text-sm" role="status">
            {success.print?.status === 'queued' ? 'Printopdracht voor de kioskprinter aangeboden; afdrukken is nog niet bevestigd.'
              : success.print?.status === 'unavailable' ? 'Geen actieve kioskprinter gevonden; de bon is niet afgedrukt.'
              : success.print?.status === 'partial' ? 'De printopdracht kon niet naar alle actieve kioskprinters worden verstuurd.'
              : 'Printopdracht niet bevestigd of niet verstuurd. Controleer de printer.'}
          </p>
        </div> : kiosk && !showHistory ? <>
          <div className="inline-flex h-11 items-center rounded-2xl border border-orange-500 bg-orange-500 px-5 text-sm font-black text-white">{currency}</div>
          <div data-testid="salary-payout-amount-display" aria-live="polite"
            className="flex min-h-[64px] w-full items-center justify-between gap-3 rounded-2xl border-2 border-red-200 bg-red-50 px-3 text-red-700 sm:min-h-[76px] sm:px-4">
            <div className="flex items-center gap-2 sm:gap-3"><Coins className="h-6 w-6 shrink-0 sm:h-8 sm:w-8" />
              <span className="text-[10px] font-black uppercase tracking-wider sm:text-xs">Bedrag</span></div>
            <span className="min-w-0 truncate text-right text-xl font-black tabular-nums sm:text-2xl">{currency} {amount || '0'}</span>
          </div>
          <NumPad value={amount} onChange={setAmount} disabled={busy || !!pending || !!stored.error}
            testIdPrefix="salary-payout-npad" buttonClassName="!h-12 sm:!h-14 !rounded-xl sm:!rounded-2xl !text-xl sm:!text-2xl" />
          <p className="text-sm text-slate-500">Geen bankoverschrijving. {(pending?.cash_enabled ?? cashEnabled) ? 'De uitbetaling wordt als uitgave in kasgeld opgenomen.' : 'Kasgeld wordt niet aangepast.'}</p>
          <button type="button" disabled={busy} onClick={() => setShowHistory(true)} data-testid="salary-payout-history"
            className="w-full rounded-xl bg-slate-100 px-4 py-2 text-sm font-bold text-slate-700">Uitbetalingsgeschiedenis</button>
        </> : !kiosk && <>
          <label className="block text-sm font-bold">Bedrag ({currency})
          <input value={amount} disabled={!!pending} onChange={(event) => setAmount(event.target.value)} inputMode="decimal" data-testid="salary-payout-amount"
            className="mt-1 h-12 w-full rounded-xl border-2 border-slate-200 px-4" /></label>
          <p className="text-sm text-slate-500">Dit registreert de uitbetaling; er wordt geen bankoverschrijving uitgevoerd. {(pending?.cash_enabled ?? cashEnabled) ? 'De uitbetaling wordt als uitgave in kasgeld opgenomen.' : 'Kasgeld wordt niet aangepast.'}</p>
        </>}
        {pending && <p className="text-sm font-bold text-amber-700">Een eerdere poging is nog niet bevestigd. Probeer dezelfde uitbetaling opnieuw om dubbele registratie te voorkomen.</p>}
        {error && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{error}</p>}
        {!success && (!kiosk || showHistory) && <>
        <h4 className="font-bold">Uitbetalingen</h4>
        <PayoutHistory period={period} onReverse={(_, payout) => setReverseFor(payout)} />
        {reverseFor && <div className="space-y-2 rounded-xl bg-red-50 p-3" role="alert">
          <p>Deze uitbetaling van {fmtMoney(reverseFor.amount, currency)} terugdraaien? Een gekoppelde kasuitgave wordt ook teruggedraaid.</p>
          <div className="flex gap-2"><button type="button" disabled={busy} onClick={() => setReverseFor(null)} className="rounded-lg bg-white px-3 py-2 font-bold">Annuleren</button>
            <button type="button" disabled={busy} onClick={async () => {
              setBusy(true); setError('');
              const failure = await onReverse(period, reverseFor, true);
              if (failure) setError(failure);
              else setReverseFor(null);
              setBusy(false);
            }} data-testid="salary-reverse-confirm" className="rounded-lg bg-red-600 px-3 py-2 font-bold text-white">Terugdraaien</button></div>
        </div>}
        </>}
      </div>
    </KeyboardSafeModal.Body>
    <KeyboardSafeModal.Footer className="flex gap-3">
      {success ? <button type="button" onClick={onCancel} className="h-14 w-full rounded-2xl bg-[#FF5C00] font-black text-white">Klaar</button>
      : kiosk && showHistory ? <button type="button" disabled={busy} onClick={() => { setReverseFor(null); setShowHistory(false); }}
        className="h-14 w-full rounded-2xl bg-slate-100 font-bold">Terug</button> : <>
        {!kiosk && <button type="button" disabled={busy} onClick={onCancel} className="h-12 flex-1 rounded-xl bg-slate-100 font-bold">Annuleren</button>}
        <button type="button" disabled={busy || !!stored.error || !amount || (!pending && (!employee.active || remaining <= 0))} onClick={save} data-testid="salary-payout-save"
          className={`flex flex-1 items-center justify-center gap-2 bg-[#FF5C00] text-white disabled:opacity-50 ${kiosk ? 'h-14 rounded-2xl font-black' : 'h-12 rounded-xl font-bold'}`}>{busy && <Loader2 className="h-4 w-4 animate-spin" />} Uitbetaling registreren</button>
      </>}
    </KeyboardSafeModal.Footer>
    </KeyboardSafeModal>
  </ModalHostContext.Provider>;
}
