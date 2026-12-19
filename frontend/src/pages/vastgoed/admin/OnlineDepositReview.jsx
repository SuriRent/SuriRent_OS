import { useEffect, useRef, useState } from 'react';
import { api, formatError, fmtMoney } from '../../../lib/api';

const invoiceStates = {
  pending: 'Wacht op verwerking',
  credit_pending: 'Wacht op tegoedverrekening',
  credit_processing: 'Tegoedverrekening bezig of onderbroken',
  complete: 'Verwerkt',
  review: 'Handmatige controle nodig',
};
const invoiceReasons = {
  linked_plan_before_credit: 'Gekoppelde betalingsregeling: in deze poging is geen tegoed geboekt. Controleer ook eerdere pogingen.',
  credit_unconfirmed: 'De uitkomst van de tegoedverrekening is niet bevestigd.',
};
const planStates = {
  active: 'Actief',
  completed: 'Afgerond',
  cancelled: 'Geannuleerd',
};
const installmentStates = {
  pending: 'Openstaand',
  pending_payment: 'Betaling in behandeling',
  paid: 'Betaald',
  cancelled: 'Geannuleerd',
};
const smsStates = {
  pending: 'Wacht op verwerking',
  sending: 'Verzending bezig of uitkomst onbekend',
  accepted: 'Aangeboden aan verzenddienst',
  not_needed: 'Niet nodig',
  review: 'Uitkomst vereist controle',
};
const notificationStates = {
  pending: 'Wacht op verwerking',
  processing: 'Verwerking bezig of onderbroken',
  complete: 'Vastgelegd',
  not_needed: 'Niet nodig',
  review: 'Handmatige controle nodig',
};

function stateLabel(states, value) {
  return states[value] || (value ? `Onbekend (${value})` : 'Onbekend');
}

function moneyOrUnknown(amount, currency) {
  return typeof amount === 'number' && Number.isFinite(amount) && currency
    ? fmtMoney(amount, currency) : 'Onbekend';
}

export default function OnlineDepositReview({ deposit }) {
  const [report, setReport] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState('');
  const active = useRef(true);
  const preparing = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  const load = async () => {
    setLoading(true);
    setError('');
    setConfirming(false);
    setReport(null);
    try {
      const { data } = await api.get(`/tenants/${encodeURIComponent(deposit.tenant_id)}/online-deposit/review`);
      if (!data?.checkout || data.checkout.id !== deposit.id) {
        throw new Error('De online betaalpoging hoort niet bij deze borg. Controleer het huurderdossier.');
      }
      if (active.current) setReport(data);
    } catch (e) {
      if (active.current) setError(formatError(e, 'De online borgstatus kon niet worden geladen.'));
    } finally {
      if (active.current) setLoading(false);
    }
  };

  const prepareInvoice = async () => {
    if (preparing.current) return;
    preparing.current = true;
    setLoading(true);
    setConfirming(false);
    setError('');
    setNotice('');
    setReport(null);
    try {
      const { data } = await api.post(
        `/tenants/${encodeURIComponent(deposit.tenant_id)}/online-deposit/prepare-invoice`,
        { checkout_id: deposit.id },
      );
      if (!['credit_pending', 'complete'].includes(data?.state)) {
        throw new Error('De uitkomst is niet bevestigd.');
      }
      if (active.current) {
        setNotice('De factuurvoorbereiding is afgerond. Deze actie verrekent geen tegoed en verzendt geen bericht.');
        await load();
      }
    } catch (e) {
      if (active.current) {
        setError(`${formatError(e, 'De uitkomst is niet bevestigd.')} Controleer de actuele status voordat u verdergaat.`);
      }
    } finally {
      preparing.current = false;
      if (active.current) setLoading(false);
    }
  };

  return (
    <section className="bg-white rounded-2xl shadow-sm border border-slate-100 p-4 space-y-3"
      data-testid="online-deposit-review">
      <h2 className="text-sm font-black text-slate-900 uppercase tracking-widest">Online borg controleren</h2>
      <p className="text-sm text-slate-600">Dit overzicht is alleen ter inzage. Factuurvoorbereiding is een afzonderlijke actie.</p>
      <button type="button" onClick={load} disabled={loading} data-testid="online-deposit-review-load"
        className="min-h-11 rounded-xl border border-slate-300 px-3 text-sm font-bold text-slate-700 disabled:opacity-50">
        {loading ? 'Laden…' : report ? 'Status opnieuw laden' : 'Toon controleoverzicht'}
      </button>
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      {notice && <p role="status" className="text-sm text-emerald-700">{notice}</p>}
      {report && (
        <div className="space-y-3 text-sm text-slate-700" data-testid="online-deposit-review-report">
          <p className="rounded-xl bg-amber-50 p-3 text-amber-900">
            {report.snapshot_warning} Betaal niet opnieuw en verstuur geen bericht opnieuw zolang de uitkomst onzeker is.
          </p>
          <dl className="space-y-1">
            <div className="row-label-value"><dt>Betaalreferentie</dt><dd className="break-all">{report.checkout.id}</dd></div>
            <div className="row-label-value"><dt>Status betaalpoging</dt><dd>{report.checkout.status || 'Onbekend'}</dd></div>
            <div className="row-label-value"><dt>Betaalmethode</dt><dd>{report.checkout.method || 'Onbekend'}</dd></div>
            <div className="row-label-value"><dt>Borgbedrag</dt><dd>{Number.isSafeInteger(report.checkout.amount_cents) && report.checkout.amount_cents > 0
              ? moneyOrUnknown(report.checkout.amount_cents / 100, report.checkout.currency) : 'Onbekend'}</dd></div>
            {report.checkout.created_at && <div className="row-label-value"><dt>Aangemaakt</dt><dd>{report.checkout.created_at}</dd></div>}
            <div className="row-label-value"><dt>Borgregistratie</dt><dd>{report.deposit_status || 'Onbekend'}</dd></div>
            <div className="row-label-value"><dt>Factuur en tegoed</dt><dd>{stateLabel(invoiceStates, report.invoice_followup?.state)}</dd></div>
            {report.invoice_followup?.reason && <div className="row-label-value"><dt>Reden factuurcontrole</dt><dd>{stateLabel(invoiceReasons, report.invoice_followup.reason)}</dd></div>}
            {report.invoice_admin_preparation && <div className="row-label-value"><dt>Voorbereid door</dt><dd>{report.invoice_admin_preparation.name || 'Onbekend'}{report.invoice_admin_preparation.at ? ` · ${report.invoice_admin_preparation.at}` : ''}</dd></div>}
            <div className="row-label-value"><dt>Factuurbericht</dt><dd>{stateLabel(smsStates, report.invoice_followup?.sms_state)}</dd></div>
            {report.invoice_followup?.sms_reason && <div className="row-label-value"><dt>Reden berichtcontrole</dt><dd>{report.invoice_followup.sms_reason}</dd></div>}
            <div className="row-label-value"><dt>Beheermelding</dt><dd>{stateLabel(notificationStates, report.notification_state)}</dd></div>
            <div className="row-label-value"><dt>Meldingsgeschiedenis</dt><dd>{stateLabel(notificationStates, report.notification_history_state)}</dd></div>
            {report.invoice_sms && <div className="row-label-value"><dt>Verzendgeschiedenis</dt><dd>{report.invoice_sms.status || 'Onbekend'}{report.invoice_sms.status_at ? ` · ${report.invoice_sms.status_at}` : ''}</dd></div>}
          </dl>
          {report.checkout.status === 'paid' && report.deposit_status === 'paid'
            && report.invoice_followup?.state === 'pending' && (
            <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 space-y-2" data-testid="online-deposit-prepare">
              <p>De factuurvoorbereiding kan worden hervat. Dit kan een factuur aanmaken; er wordt geen betaling gestart, tegoed verrekend of bericht verzonden.</p>
              {confirming ? (
                <div className="flex flex-wrap gap-2">
                  <button type="button" disabled={loading} onClick={prepareInvoice} data-testid="online-deposit-prepare-confirm"
                    className="min-h-11 rounded-xl bg-[#FF5C00] px-3 font-bold text-white disabled:opacity-50">Bevestig voorbereiding</button>
                  <button type="button" disabled={loading} onClick={() => setConfirming(false)}
                    className="min-h-11 rounded-xl bg-white px-3 font-bold text-slate-700">Annuleren</button>
                </div>
              ) : (
                <button type="button" disabled={loading} onClick={() => setConfirming(true)} data-testid="online-deposit-prepare-start"
                  className="min-h-11 rounded-xl border border-amber-300 bg-white px-3 font-bold text-slate-700">Factuurvoorbereiding hervatten</button>
              )}
            </div>
          )}
          {report.checkout.status !== 'paid' && <p className="font-bold text-amber-900">Deze status is geen betaalbevestiging. Betaal niet opnieuw en controleer de uitkomst bij de betaalprovider.</p>}
          {report.provider_evidence && (
            <div className="rounded-xl bg-slate-50 p-3 space-y-1" data-testid="online-deposit-provider-evidence">
              <p className="font-bold">Opgeslagen providergegevens: {report.provider_evidence.provider || 'Onbekend'}</p>
              <p>Dit zijn opgeslagen gegevens, geen actuele bevestiging van de provider.</p>
              <p className="break-all">Voorbereide orderreferentie: {report.provider_evidence.order_reference || 'Niet opgeslagen'}</p>
              {report.provider_evidence.order_reference && <p>Een voorbereide referentie bewijst niet dat het verzoek is verzonden of ontvangen.</p>}
              {!report.provider_evidence.lookup_supported ? (
                <p>De providergegevens kunnen niet automatisch worden opgezocht. Controleer het dossier.</p>
              ) : report.provider_evidence.records.length === 0 ? (
                <p>Geen providerreferentie opgeslagen. Een betaalverzoek kan desondanks bij de provider bestaan; start geen nieuwe betaling.</p>
              ) : report.provider_evidence.records.map((record, index) => (
                <div key={index} className="border-t border-slate-200 pt-2">
                  <p className="break-all">Providerreferentie: {record.reference || 'Ontbreekt'}</p>
                  <p>Opgeslagen status: {record.recorded_status || 'Onbekend'} · Omgeving: {record.mode || 'Niet opgeslagen'}</p>
                  {record.created_at && <p>Aangemaakt: {record.created_at}</p>}
                  {record.updated_at && <p>Bijgewerkt: {record.updated_at}</p>}
                </div>
              ))}
              {report.provider_evidence.records.length > 1 && <p className="font-bold text-amber-900">Meerdere betaalverzoeken gevonden. Controleer alle verzoeken voordat u ingrijpt.</p>}
              {report.provider_evidence.truncated && <p className="font-bold text-amber-900">Niet alle betaalverzoeken worden getoond.</p>}
            </div>
          )}
          {report.invoice && (
            <div className="rounded-xl bg-slate-50 p-3 space-y-1">
              <p className="font-bold">Factuur {report.invoice.invoice_number || report.invoice.id}</p>
              <p>Bedrag: {moneyOrUnknown(report.invoice.amount, report.invoice.currency)} · Betaald: {moneyOrUnknown(report.invoice.paid_amount, report.invoice.currency)}</p>
              <p>Status: {report.invoice.status || 'Onbekend'} · Wijziging: {report.invoice.rent_invoice_change_state || 'Geen status'} · Reserveringsveld aanwezig: {typeof report.invoice.reserved === 'boolean' ? (report.invoice.reserved ? 'Ja' : 'Nee') : 'Onbekend'}</p>
            </div>
          )}
          {report.invoice_followup?.invoice_id && (
            <div className="rounded-xl bg-amber-50 p-3 text-amber-900" data-testid="online-deposit-invoice-identity">
              {report.invoice_lookup === 'missing' && <p>Geen factuur met deze ID gevonden binnen dit huurderdossier.</p>}
              {report.invoice_lookup === 'ambiguous' && <p>Meerdere facturen met deze ID gevonden binnen dit huurderdossier. Factuurgegevens worden niet getoond; controleer het dossier.</p>}
              <p>De factuurzoekopdracht is beperkt tot deze huurder en dit bedrijf en bewijst niet dat de factuur-ID elders uniek is.</p>
            </div>
          )}
          {report.invoice_followup?.invoice_id && Array.isArray(report.linked_plans) && (
            <div className="rounded-xl bg-slate-50 p-3 space-y-1" data-testid="online-deposit-linked-plans">
              <p className="font-bold">Gekoppelde betalingsregelingen</p>
              <p>Alleen regelingen van deze huurder en dit bedrijf worden getoond. Ontbrekende gegevens sluiten een afwijkende koppeling niet uit.</p>
              <p>Termijnen zijn gezocht op regelingnummer en bedrijf. Deze momentopname bewijst niet dat alle koppelingen juist of volledig zijn; termijnen zonder bedrijfskenmerk ontbreken.</p>
              {report.linked_plans.length === 0 && <p>Geen gekoppelde regeling gevonden binnen dit dossier.</p>}
              {report.linked_plans.map((plan, index) => (
                <div key={index} className="border-t border-slate-200 pt-2">
                  <p className="break-all">
                    Regeling: {plan.id || 'Onbekend'} · Status: {stateLabel(planStates, plan.status)}
                    {plan.payment_claim_state ? ` · Verwerking: ${plan.payment_claim_state}` : ''}
                  </p>
                  {plan.installments_snapshot?.status === 'ambiguous' && (
                    <p className="font-bold text-amber-800">Termijnen niet getoond: regelingnummer ontbreekt of is niet uniek binnen dit bedrijf.</p>
                  )}
                  {plan.installments_snapshot?.status === 'snapshot' && (
                    <div>
                      {plan.installments_snapshot.records.length === 0 && <p>Geen termijnen met dit regelingnummer en bedrijf gevonden.</p>}
                      {plan.installments_snapshot.records.map((term, termIndex) => (
                        <p key={termIndex}>
                          Termijn {term.sequence ?? 'Onbekend'} · {term.due_date || 'Geen vervaldatum'} · {moneyOrUnknown(term.amount, plan.currency)} · {stateLabel(installmentStates, term.status)}
                        </p>
                      ))}
                      {plan.installments_snapshot.truncated && <p className="font-bold text-amber-800">Niet alle termijnen worden getoond.</p>}
                    </div>
                  )}
                </div>
              ))}
              {report.linked_plans_truncated && <p className="font-bold text-amber-800">Niet alle gekoppelde regelingen worden getoond.</p>}
            </div>
          )}
          {report.invoice_followup?.invoice_id && Array.isArray(report.positive_credit_records) && (
            <div className="rounded-xl bg-slate-50 p-3 space-y-1" data-testid="online-deposit-positive-credits">
              <p className="font-bold">Geregistreerd positief tegoed</p>
              <p>Dit zijn goedgekeurde tegoeden van deze huurder in alle valuta. Deze momentopname bevestigt niet dat ze beschikbaar zijn of met deze factuur zijn verrekend.</p>
              {report.positive_credit_records.length === 0 && <p>Geen positief goedgekeurd tegoed gevonden voor deze huurder.</p>}
              {report.positive_credit_records.map((credit, index) => (
                <div key={index} className="border-t border-slate-200 pt-2">
                  <p className="break-all">Betaling: {credit.id || 'Onbekend'}</p>
                  <p>Resterend tegoed: {moneyOrUnknown(credit.credit_remaining, credit.currency)}</p>
                  <p>Verwerkingsstatus: {credit.credit_application_state || 'Geen status'} · Reserveringsveld aanwezig: {credit.credit_claim_present ? 'Ja' : 'Nee'}</p>
                  {credit.paid_at && <p>Betaald op: {credit.paid_at}</p>}
                </div>
              ))}
              {report.positive_credit_records_truncated && <p className="font-bold text-amber-800">Niet alle positieve tegoeden worden getoond. Controleer het volledige dossier.</p>}
            </div>
          )}
          {Array.isArray(report.payments) && report.payments.map((payment) => (
            <div key={payment.id} className="rounded-xl bg-slate-50 p-3">
              <p className="font-bold break-all">Betaling {payment.id}</p>
              <p>Status: {payment.status || 'Onbekend'} · Tegoedverrekening: {payment.credit_application_state || 'Geen status'}</p>
              <p>Resterend tegoed: {moneyOrUnknown(payment.credit_remaining, payment.currency)}</p>
              {Array.isArray(payment.allocations) && payment.allocations.map((allocation, index) => (
                <p key={index}>Toegewezen: {moneyOrUnknown(allocation.amount, payment.currency)}{allocation.applied_at ? ` · ${allocation.applied_at}` : ''}</p>
              ))}
            </div>
          ))}
          {report.payments_truncated && <p className="font-bold text-amber-800">Niet alle betalingen worden getoond. Controleer het volledige dossier.</p>}
        </div>
      )}
    </section>
  );
}
