import { useCallback, useEffect, useRef, useState } from 'react';
import { api, formatError } from '../../lib/api';
import { posConnectorIdPattern, posConnectorPreferenceChanged, posConnectorPreferenceKey } from '../../lib/pos-connector-preference';

const warningLabels = {
  invoice_reservation: 'Een factuurblokkade is geregistreerd.',
  rent_claim: 'Een huurbetalingsreservering is geregistreerd.',
  online_checkout: 'Een online betaalpoging loopt of vereist controle.',
  unconfirmed_payment: 'Een betalingsregistratie vereist controle.',
  provider_history: 'Er is een eerdere providerregistratie. Die kan al zijn afgerond of nog controle vereisen.',
  pos_operation: 'Er is een eerdere POS-opdracht geregistreerd.',
  pos_preparation: 'Er is een eerdere POS-voorbereiding geregistreerd.',
};
const authorizationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const statusPollIntervalMs = 5000;
const statusPollLimitMs = 120000;

function onlineReviewRisk(snapshot) {
  return snapshot?.online_review_authorization_available === true
    && snapshot.online_review_claim_allowed === true
    && (snapshot.warnings.provider_history === true || snapshot.warnings.rent_claim === true);
}

function hasBlockingAuthorizationWarning(snapshot) {
  const allowOnlineReview = onlineReviewRisk(snapshot);
  return Object.keys(warningLabels).some(name =>
    snapshot.warnings[name] !== false
      && !(allowOnlineReview && ['rent_claim', 'provider_history'].includes(name)));
}

function validRecovery(value) {
  return value && value.version === 1 && posConnectorIdPattern.test(value.connector_id)
    && typeof value.authorization_id === 'string' && authorizationIdPattern.test(value.authorization_id)
    && Number.isSafeInteger(value.amount_cents) && value.amount_cents > 0
    && ['SRD', 'USD', 'EUR'].includes(value.currency);
}

export default function PosInvoiceSnapshot({
  companyId, tenantId, invoiceId, expectedAmountCents, expectedCurrency, onAuthorizationStarted,
}) {
  const [connectorId, setConnectorId] = useState(null);
  const [snapshot, setSnapshot] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reservation, setReservation] = useState(null);
  const [authorizationStatus, setAuthorizationStatus] = useState(null);
  const [statusBusy, setStatusBusy] = useState(false);
  const [statusError, setStatusError] = useState('');
  const [autoStatusChecking, setAutoStatusChecking] = useState(false);
  const revision = useRef(0);
  const inFlight = useRef(false);
  const statusInFlight = useRef(false);
  const autoStatusHalted = useRef(false);
  const reservationStarted = useRef(false);
  const authorizationStarted = useRef(false);
  const key = posConnectorPreferenceKey(companyId);
  const recoveryKey = `surirent.pos.authorization:${JSON.stringify([companyId, tenantId, invoiceId])}`;
  const onAuthorizationStartedRef = useRef(onAuthorizationStarted);
  onAuthorizationStartedRef.current = onAuthorizationStarted;

  useEffect(() => {
    const read = () => {
      revision.current += 1;
      inFlight.current = false;
      setSnapshot(null);
      setBusy(false);
      setAuthorizationStatus(null);
      setStatusError('');
      setStatusBusy(false);
      statusInFlight.current = false;
      if (reservationStarted.current) setReservation(current =>
        ['coordinated_not_dispatchable', 'authorized_queued', 'authorization_unknown'].includes(current?.state) ? current
          : { ...current, state: authorizationStarted.current ? 'authorization_unknown' : 'unknown' });
      try {
        const value = key && window.localStorage.getItem(key);
        setConnectorId(value && posConnectorIdPattern.test(value) ? value : null);
        setError(value && !posConnectorIdPattern.test(value) ? 'De connectorvoorkeur is ongeldig. Controleer Betaalmethoden.' : '');
      } catch {
        setConnectorId(null);
        setError('De connectorvoorkeur kan niet worden gelezen. Controleer Betaalmethoden.');
      }
    };
    read();
    try {
      const saved = window.sessionStorage.getItem(recoveryKey);
      if (saved !== null) {
        reservationStarted.current = true;
        authorizationStarted.current = true;
        onAuthorizationStartedRef.current?.();
        let recovery;
        try { recovery = JSON.parse(saved); } catch { recovery = null; }
        if (validRecovery(recovery)) setReservation({ ...recovery, state: 'authorization_unknown' });
        else {
          setReservation({ state: 'authorization_unknown' });
          setError('De lokale PIN-verwijzing is onleesbaar. Laat een beheerder de factuur controleren.');
        }
      }
    } catch {
      reservationStarted.current = true;
      authorizationStarted.current = true;
      onAuthorizationStartedRef.current?.();
      setReservation({ state: 'authorization_unknown' });
      setError('De lokale PIN-verwijzing is niet beschikbaar. Laat een beheerder de factuur controleren.');
    }
    const onStorage = event => {
      if (event.key === key || event.key === null) read();
    };
    window.addEventListener('storage', onStorage);
    const onPreferenceChanged = event => { if (event.detail?.key === key) read(); };
    window.addEventListener(posConnectorPreferenceChanged, onPreferenceChanged);
    return () => {
      revision.current += 1;
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(posConnectorPreferenceChanged, onPreferenceChanged);
    };
  }, [key, recoveryKey]);

  async function inspect() {
    if (!connectorId || inFlight.current) return;
    try {
      if (window.localStorage.getItem(key) !== connectorId) {
        setConnectorId(null);
        setSnapshot(null);
        setError('De connectorvoorkeur is gewijzigd. Open de betaalmethoden opnieuw.');
        return;
      }
    } catch {
      setError('De connectorvoorkeur kan niet worden gelezen. Controleer Betaalmethoden.');
      return;
    }
    const current = ++revision.current;
    inFlight.current = true;
    setSnapshot(null);
    setError('');
    setBusy(true);
    try {
      const { data } = await api.post(`/kiosk/pos-live-connectors/${connectorId}/invoice-snapshot`,
        { tenant_id: tenantId, invoice_id: invoiceId }, { timeout: 10000 });
      const warnings = data?.warnings;
      if (!data || data.state !== 'snapshot_only' || data.dispatch_allowed !== false
          || data.connector_id !== connectorId || data.invoice_id !== invoiceId
          || !Number.isSafeInteger(data.amount_cents) || data.amount_cents <= 0
          || !['SRD', 'USD', 'EUR'].includes(data.currency)
          || (data.reservation_available !== undefined && typeof data.reservation_available !== 'boolean')
          || (data.authorization_available !== undefined && typeof data.authorization_available !== 'boolean')
          || (data.partial_authorization_available !== undefined && typeof data.partial_authorization_available !== 'boolean')
          || (data.trial_only !== undefined && typeof data.trial_only !== 'boolean')
          || (data.online_review_authorization_available !== undefined
            && typeof data.online_review_authorization_available !== 'boolean')
          || (data.online_review_authorization_available === true
            && typeof data.online_review_claim_allowed !== 'boolean')
          || !warnings || typeof warnings !== 'object' || Array.isArray(warnings)
          || !['invoice_reservation', 'rent_claim', 'online_checkout', 'unconfirmed_payment', 'provider_history']
            .every(name => typeof warnings[name] === 'boolean')
          || !['pos_operation', 'pos_preparation']
            .every(name => warnings[name] === null || typeof warnings[name] === 'boolean')) {
        throw new Error('Factuursaldo niet bevestigd.');
      }
      if (window.localStorage.getItem(key) !== connectorId) {
        throw new Error('De connectorvoorkeur is gewijzigd.');
      }
      if (current === revision.current) setSnapshot(data);
    } catch (e) {
      if (current === revision.current) setError(`Factuurcontrole niet beschikbaar: ${formatError(e)}`);
    } finally {
      if (current === revision.current) {
        inFlight.current = false;
        setBusy(false);
      }
    }
  }

  async function prepare() {
    if (!connectorId || !snapshot || !snapshot.reservation_available || inFlight.current
        || reservationStarted.current || Object.keys(warningLabels).some(name => snapshot.warnings[name] !== false)) return;
    try {
      if (window.localStorage.getItem(key) !== connectorId) {
        setSnapshot(null);
        setConnectorId(null);
        setError('De connectorvoorkeur is gewijzigd. Open de betaalmethoden opnieuw.');
        return;
      }
    } catch {
      setError('De connectorvoorkeur kan niet worden gelezen. Controleer Betaalmethoden.');
      return;
    }
    const expectedAmount = snapshot.amount_cents;
    const expectedCurrency = snapshot.currency;
    const formattedAmount = `${expectedCurrency} ${Math.floor(expectedAmount / 100).toLocaleString('nl-NL')},${String(expectedAmount % 100).padStart(2, '0')}`;
    if (!window.confirm(
      `Bereid ${formattedAmount} voor. Deze voorbereiding registreert een factuurblokkade die een beheerder moet verwijderen. `
      + 'Niet alle andere betaalmethoden worden hiermee geblokkeerd. Start geen andere betaling. '
      + 'Er wordt geen betaling gestart of geboekt. Wilt u de voorbereiding aanmaken?',
    )) return;
    try {
      if (window.localStorage.getItem(key) !== connectorId) {
        setSnapshot(null);
        setConnectorId(null);
        setError('De connectorvoorkeur is gewijzigd. Open de betaalmethoden opnieuw.');
        return;
      }
    } catch {
      setError('De connectorvoorkeur kan niet worden gelezen. Controleer Betaalmethoden.');
      return;
    }
    const current = ++revision.current;
    reservationStarted.current = true;
    inFlight.current = true;
    setSnapshot(null);
    setReservation({ state: 'pending' });
    setBusy(true);
    setError('');
    try {
      const { data } = await api.post(`/kiosk/pos-live-connectors/${connectorId}/invoice-reservation`,
        { tenant_id: tenantId, invoice_id: invoiceId, confirmation: 'prepare_without_payment',
          expected_amount_cents: expectedAmount, expected_currency: expectedCurrency }, { timeout: 10000 });
      if (!data || data.state !== 'coordinated_not_dispatchable' || data.dispatch_allowed !== false
          || data.connector_id !== connectorId || data.invoice_id !== invoiceId
          || data.amount_cents !== expectedAmount || data.currency !== expectedCurrency
          || window.localStorage.getItem(key) !== connectorId) {
        throw new Error('De voorbereiding is niet bevestigd.');
      }
      if (current === revision.current) setReservation(data);
    } catch (e) {
      if (current === revision.current) {
        setReservation({ state: 'unknown' });
        setError(`Voorbereiding niet bevestigd: ${formatError(e)}. Laat een beheerder de factuur controleren; probeer niet opnieuw.`);
      }
    } finally {
      if (current === revision.current) {
        inFlight.current = false;
        setBusy(false);
      }
    }
  }

  async function authorize() {
    if (!connectorId || !snapshot?.authorization_available || inFlight.current || reservationStarted.current
        || !Number.isSafeInteger(expectedAmountCents) || expectedAmountCents <= 0
        || expectedAmountCents > snapshot.amount_cents || snapshot.currency !== expectedCurrency
        || (snapshot.trial_only === true && (expectedAmountCents !== 100 || expectedCurrency !== 'SRD'))
        || (expectedAmountCents < snapshot.amount_cents && (
          snapshot.partial_authorization_available !== true || expectedAmountCents !== 100 || expectedCurrency !== 'SRD'))
        || hasBlockingAuthorizationWarning(snapshot)) return;
    const expectedAmount = expectedAmountCents;
    const paymentCurrency = snapshot.currency;
    const formattedAmount = `${paymentCurrency} ${Math.floor(expectedAmount / 100).toLocaleString('nl-NL')},${String(expectedAmount % 100).padStart(2, '0')}`;
    if (!window.confirm(
      `Een PIN-opdracht voor ${formattedAmount} naar de gekoppelde pinautomaat toestaan? `
      + 'Dit kan een echte betaling starten. Een terminalmelding is geen betaalbewijs en wordt niet automatisch geboekt. '
      + (onlineReviewRisk(snapshot)
        ? 'Een bestaande online betaallink kan alsnog worden betaald. Een dubbele betaling is mogelijk; '
          + 'een beheerder moet dit handmatig controleren en zo nodig terugbetalen. '
        : 'Niet alle andere betaalmethoden zijn geblokkeerd. ')
      + 'Start geen andere betaling; vraag bij twijfel een beheerder om controle.',
    )) return;
    let authorizationId;
    try {
      if (window.localStorage.getItem(key) !== connectorId) {
        setSnapshot(null);
        setConnectorId(null);
        setError('De connectorvoorkeur is gewijzigd. Open de betaalmethoden opnieuw.');
        return;
      }
      authorizationId = window.crypto.randomUUID();
      if (!authorizationIdPattern.test(authorizationId)) {
        throw new Error('Een veilige autorisatie-ID kon niet worden gemaakt.');
      }
    } catch {
      setError('De autorisatie kan niet veilig worden voorbereid. Controleer de connector en browser.');
      return;
    }
    const recoveryDetails = { version: 1, connector_id: connectorId, authorization_id: authorizationId,
      amount_cents: expectedAmount, currency: paymentCurrency };
    try {
      const recovery = JSON.stringify(recoveryDetails);
      if (window.sessionStorage.getItem(recoveryKey) !== null) {
        throw new Error('Een eerdere PIN-verwijzing vereist controle.');
      }
      window.sessionStorage.setItem(recoveryKey, recovery);
      if (window.sessionStorage.getItem(recoveryKey) !== recovery) throw new Error('PIN-verwijzing niet opgeslagen.');
    } catch {
      setError('De autorisatie kan niet veilig worden voorbereid. Controleer de connector en browser.');
      reservationStarted.current = true;
      authorizationStarted.current = true;
      onAuthorizationStarted?.();
      setReservation({ state: 'authorization_unknown' });
      return;
    }
    const current = ++revision.current;
    authorizationStarted.current = true;
    reservationStarted.current = true;
    inFlight.current = true;
    onAuthorizationStarted?.();
    setSnapshot(null);
    setReservation({ ...recoveryDetails, state: 'pending_authorization' });
    setBusy(true);
    setError('');
    try {
      const { data } = await api.post(`/kiosk/pos-live-connectors/${connectorId}/invoice-authorization`, {
        tenant_id: tenantId, invoice_id: invoiceId, confirmation: 'authorize_terminal_payment',
        authorization_id: authorizationId, expected_amount_cents: expectedAmount,
        expected_balance_cents: snapshot.amount_cents, expected_currency: paymentCurrency,
        ...(onlineReviewRisk(snapshot) ? { acknowledge_online_review: true } : {}),
      }, { timeout: 10000 });
      if (!data || data.state !== 'authorized_queued' || data.connector_id !== connectorId
          || data.invoice_id !== invoiceId || data.amount_cents !== expectedAmount || data.currency !== paymentCurrency
          || typeof data.transaction_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(data.transaction_id)
          || typeof data.authorization_expires_at !== 'string' || !Number.isFinite(Date.parse(data.authorization_expires_at))
          || window.localStorage.getItem(key) !== connectorId) {
        throw new Error('De autorisatie is niet bevestigd.');
      }
      if (current === revision.current) setReservation({ ...data, authorization_id: authorizationId });
    } catch (e) {
      if (current === revision.current) {
        setReservation({ state: 'authorization_unknown', connector_id: connectorId, authorization_id: authorizationId,
          amount_cents: expectedAmount, currency: paymentCurrency });
        setError(`Autorisatie niet bevestigd: ${formatError(e)}. Laat een beheerder de factuur controleren; probeer niet opnieuw.`);
      }
    } finally {
      if (current === revision.current) {
        inFlight.current = false;
        setBusy(false);
      }
    }
  }

  const checkAuthorizationStatus = useCallback(async () => {
    if (!['authorized_queued', 'authorization_unknown'].includes(reservation?.state)
        || !validRecovery({ ...reservation, version: 1 })) return 'invalid';
    if (statusInFlight.current) return 'busy';
    const current = revision.current;
    statusInFlight.current = true;
    setStatusBusy(true);
    setStatusError('');
    try {
      const knownTransaction = typeof reservation.transaction_id === 'string';
      const { data } = await api.post(`/kiosk/pos-live-connectors/${reservation.connector_id}/`
        + (knownTransaction ? 'invoice-authorization-status' : 'invoice-authorization-recover'),
      { tenant_id: tenantId, invoice_id: invoiceId, ...(knownTransaction
        ? { transaction_id: reservation.transaction_id } : { authorization_id: reservation.authorization_id }) },
      { timeout: 10000 });
      if (!data || data.invoice_id !== invoiceId || data.connector_id !== reservation.connector_id
          || typeof data.transaction_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(data.transaction_id)
          || (knownTransaction && data.transaction_id !== reservation.transaction_id)
          || data.amount_cents !== reservation.amount_cents
          || data.currency !== reservation.currency
          || !['waiting', 'dispatched', 'review', 'cancelled'].includes(data.status)) {
        throw new Error('De status is niet bevestigd.');
      }
      if (current !== revision.current) return 'stale';
      setAuthorizationStatus(data.status);
      if (['review', 'cancelled'].includes(data.status)) {
        autoStatusHalted.current = true;
        setAutoStatusChecking(false);
      }
      return data.status;
    } catch (e) {
      if (current === revision.current) {
        autoStatusHalted.current = true;
        setAutoStatusChecking(false);
        setStatusError(`Status niet bevestigd: ${formatError(e)}. Start geen andere betaling en laat een beheerder controleren.`);
      }
      return current === revision.current ? 'error' : 'stale';
    } finally {
      if (current === revision.current) {
        statusInFlight.current = false;
        setStatusBusy(false);
      }
    }
  }, [reservation, tenantId, invoiceId]);

  useEffect(() => {
    if (!['authorized_queued', 'authorization_unknown'].includes(reservation?.state)
        || !validRecovery({ ...reservation, version: 1 })) {
      setAutoStatusChecking(false);
      return undefined;
    }
    let stopped = false;
    let timer;
    const deadline = Date.now() + statusPollLimitMs;
    autoStatusHalted.current = false;
    setAutoStatusChecking(true);
    const schedule = () => {
      if (stopped) return;
      if (Date.now() >= deadline || autoStatusHalted.current) {
        setAutoStatusChecking(false);
        return;
      }
      timer = window.setTimeout(async () => {
        if (stopped) return;
        if (Date.now() >= deadline || autoStatusHalted.current) {
          setAutoStatusChecking(false);
          return;
        }
        const result = await checkAuthorizationStatus();
        if (stopped) return;
        if (['waiting', 'dispatched', 'busy', 'stale'].includes(result)) schedule();
        else setAutoStatusChecking(false);
      }, Math.min(statusPollIntervalMs, deadline - Date.now()));
    };
    schedule();
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [checkAuthorizationStatus, reservation]);

  return <div className="rounded-xl bg-white p-3 text-sm text-slate-700" data-testid="pos-invoice-snapshot">
    {!connectorId && !error && !reservationStarted.current && <p>
      Kies eerst een POS-connector onder Instellingen → Betaalmethoden.
    </p>}
    {connectorId && <button type="button" onClick={inspect} disabled={busy || reservationStarted.current}
      className="min-h-11 rounded-lg border border-slate-300 px-3 font-bold disabled:opacity-50">
      {busy ? reservationStarted.current ? 'Verzoek verzenden…' : 'Factuursaldo controleren…' : 'Bekijk factuursaldo voor PIN'}
    </button>}
    {snapshot && <p role="status" className="mt-1">
      Openstaand factuursaldo: {snapshot.currency} {Math.floor(snapshot.amount_cents / 100).toLocaleString('nl-NL')},
      {String(snapshot.amount_cents % 100).padStart(2, '0')}. Momentopname; het saldo kan veranderen.
    </p>}
    {snapshot && <div className="mt-1 rounded-lg bg-amber-50 p-2 text-amber-900">
      {Object.entries(warningLabels).some(([name]) => snapshot.warnings[name] === true)
        ? <><p className="font-bold">Controleer vóór een eventuele andere betaling:</p>
          <ul className="list-inside list-disc">
            {Object.entries(warningLabels).filter(([name]) => snapshot.warnings[name] === true)
              .map(([name, label]) => <li key={name}>{label}</li>)}
          </ul></>
        : <p>Binnen deze beperkte controle zijn geen registraties aangetroffen.</p>}
      {['pos_operation', 'pos_preparation'].some(name => snapshot.warnings[name] === null)
        && <p>De controle van de POS-historie is onvolledig.</p>}
      <p>Deze beperkte controle bewijst niet dat betalen veilig is of dat er wel of niet is betaald.</p>
    </div>}
    {snapshot && !snapshot.authorization_available && <p className="mt-2">
      PIN-betalingen zijn voor deze omgeving nog niet beschikbaar. Er is geen betaalopdracht gestart.
    </p>}
    {snapshot?.reservation_available && !reservationStarted.current
      && Object.keys(warningLabels).every(name => snapshot.warnings[name] === false)
      && <div className="mt-2">
        <p>Experimentele voorbereiding: registreert een factuurblokkade, maar blokkeert niet alle betaalmethoden.
          Een beheerder moet de blokkade vrijgeven. Geen betaling.</p>
        <button type="button" onClick={prepare} disabled={busy} data-testid="pos-prepare-invoice"
          className="min-h-11 rounded-lg border border-slate-300 px-3 font-bold disabled:opacity-50">
          Factuur voorbereiden (geen betaling)
        </button>
      </div>}
    {snapshot?.authorization_available && !reservationStarted.current
      && (!Number.isSafeInteger(expectedAmountCents) || expectedAmountCents <= 0
        || expectedAmountCents > snapshot.amount_cents || snapshot.currency !== expectedCurrency)
      && <p className="mt-2">Kies een bedrag groter dan nul en niet hoger dan het openstaande factuursaldo, in dezelfde valuta.</p>}
    {snapshot?.authorization_available && !reservationStarted.current
      && Number.isSafeInteger(expectedAmountCents) && expectedAmountCents > 0
      && expectedAmountCents <= snapshot.amount_cents && snapshot.currency === expectedCurrency
      && ((snapshot.trial_only === true && (expectedAmountCents !== 100 || expectedCurrency !== 'SRD'))
        || (expectedAmountCents < snapshot.amount_cents
          && (snapshot.partial_authorization_available !== true || expectedAmountCents !== 100 || expectedCurrency !== 'SRD')))
      && <p className="mt-2">Deze PIN-deelbetaling is niet beschikbaar. Er is geen betaalopdracht gestart.</p>}
    {snapshot?.authorization_available && !reservationStarted.current
      && Number.isSafeInteger(expectedAmountCents) && expectedAmountCents > 0
      && expectedAmountCents <= snapshot.amount_cents && snapshot.currency === expectedCurrency
      && (snapshot.trial_only !== true || (expectedAmountCents === 100 && expectedCurrency === 'SRD'))
      && (expectedAmountCents === snapshot.amount_cents
        || (snapshot.partial_authorization_available === true && expectedAmountCents === 100 && expectedCurrency === 'SRD'))
      && !hasBlockingAuthorizationWarning(snapshot)
      && <div className="mt-2">
        <p>De opdracht kan een echte PIN-betaling starten. Een terminalmelding is geen betaalbewijs en wordt niet automatisch geboekt.</p>
        <button type="button" onClick={authorize} disabled={busy} data-testid="pos-authorize-invoice"
          className="min-h-11 rounded-lg border border-slate-300 px-3 font-bold disabled:opacity-50">
          PIN-opdracht toestaan
        </button>
      </div>}
    {reservation?.state === 'coordinated_not_dispatchable' && <p role="status" className="mt-1">
      Voorbereid: {reservation.currency} {Math.floor(reservation.amount_cents / 100).toLocaleString('nl-NL')},
      {String(reservation.amount_cents % 100).padStart(2, '0')}. De factuurblokkade is geregistreerd; hiermee is geen betaling gestart of geboekt.
      Start geen andere betaling. Een beheerder kan de niet-uitgegeven voorbereiding annuleren.
    </p>}
    {reservation?.state === 'pending' && <p role="status" className="mt-1">
      Voorbereiding wordt aangevraagd. Start geen andere betaling.
    </p>}
    {reservation?.state === 'unknown' && <p role="alert" className="mt-1 text-red-700">
      De voorbereiding kan zijn aangemaakt. Start geen andere betaling; laat een beheerder de factuur controleren en probeer niet opnieuw.
    </p>}
    {reservation?.state === 'pending_authorization' && <p role="status" className="mt-1">
      PIN-opdracht wordt aangevraagd. Start geen andere betaling.
    </p>}
    {reservation?.state === 'authorized_queued' && <div className="mt-1">
      <p role="status">
      PIN-opdracht toegestaan voor {reservation.currency} {Math.floor(reservation.amount_cents / 100).toLocaleString('nl-NL')},
      {String(reservation.amount_cents % 100).padStart(2, '0')}. Dit is geen bevestiging van betaling of boeking.
      Start geen andere betaling; laat de factuur bij twijfel door een beheerder controleren.
      </p>
    </div>}
    {reservation?.state === 'authorization_unknown' && <p role="alert" className="mt-1 text-red-700">
      De PIN-opdracht kan zijn aangemaakt of gestart. Start geen andere betaling; laat een beheerder de factuur controleren en probeer niet opnieuw.
    </p>}
    {['authorized_queued', 'authorization_unknown'].includes(reservation?.state)
      && validRecovery({ ...reservation, version: 1 }) && <div>
      <button type="button" onClick={checkAuthorizationStatus} disabled={statusBusy}
        data-testid="pos-authorization-status" className="min-h-11 rounded-lg border border-slate-300 px-3 font-bold disabled:opacity-50">
        {statusBusy ? 'Status ophalen…' : 'Controleer status PIN-opdracht'}
      </button>
      {autoStatusChecking && <p>De status wordt kort automatisch opgehaald; er wordt geen nieuwe betaalopdracht verstuurd.</p>}
      {authorizationStatus && <p role="status">
        Laatst bekende status: {' '}
        {authorizationStatus === 'waiting' && 'De opdracht wacht op de connector. Dit is een momentopname.'}
        {authorizationStatus === 'dispatched' && 'De opdracht is uitgegeven. De terminaluitkomst is onzeker.'}
        {authorizationStatus === 'review' && 'De opdracht vereist handmatige controle.'}
        {authorizationStatus === 'cancelled' && 'Volgens de registratie is de autorisatie geannuleerd. Laat een beheerder de factuur controleren.'}
        {' '}Dit is geen betaalbewijs. Start geen andere betaling.
      </p>}
      {!autoStatusChecking && !statusError && ['waiting', 'dispatched'].includes(authorizationStatus)
        && <p>Automatische controle gestopt. Controleer de status handmatig of vraag een beheerder om hulp.</p>}
      {statusError && <p role="alert" className="mt-1 text-red-700">{statusError}</p>}
    </div>}
    {error && <p role="alert" className="mt-1 text-red-700">{error}</p>}
    {!reservationStarted.current && <p>Alleen controle: geen reservering of betaling.</p>}
  </div>;
}
