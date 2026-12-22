import { useEffect, useRef, useState } from 'react';
import { api, formatError } from '../../../lib/api';
import { useAutoRefresh } from '../../../lib/auto-refresh';
import { posConnectorIdPattern as uuid, posConnectorPreferenceChanged, posConnectorPreferenceKey } from '../../../lib/pos-connector-preference';

const base = '/settings/pos-live-connectors';
const buttonClass = 'rounded-xl border border-slate-300 px-3 py-2 text-sm font-bold disabled:opacity-50';
const token = /^[A-Za-z0-9_-]{43}$/;
const operationStates = {
  queued: 'Voorbereid',
  coordinated_not_dispatchable: 'Gereserveerd · niet uit te geven',
  cancelled_not_dispatchable: 'Reservering geannuleerd · niet uitgegeven',
  dispatched: 'Uitgegeven · uitkomst onbekend',
  review: 'Handmatige controle nodig',
};

function useClearExpiredCode(code, clear) {
  useEffect(() => {
    if (!code) return undefined;
    let timer;
    const check = () => {
      const remaining = Date.parse(code.expires_at) - Date.now();
      if (remaining <= 0) clear(current => current === code ? null : current);
      else timer = setTimeout(check, Math.min(remaining, 2147483647));
    };
    check();
    return () => clearTimeout(timer);
  }, [code, clear]);
}

function ConnectionProbe({ connectorId, disabled, kiosk = false }) {
  const [probe, setProbe] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const mounted = useRef(false);
  const probeBase = kiosk ? '/kiosk/pos-live-connectors' : base;
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  function validate(data, creating = false) {
    if (!data || !['none', 'pending', 'received', 'expired'].includes(data.state)
        || (creating && data.state !== 'pending')
        || (data.state !== 'none' && (!uuid.test(data.id || '')
          || typeof data.expires_at !== 'string' || Number.isNaN(Date.parse(data.expires_at))))) {
      throw new Error('Verbindingstest niet bevestigd.');
    }
    return data;
  }

  async function check() {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      const { data } = await api.get(`${probeBase}/${connectorId}/connection-probe`, { timeout: 10000 });
      const current = validate(data);
      if (probe?.id && current.id !== probe.id) throw new Error('Een andere test heeft deze vervangen.');
      if (mounted.current) {
        setProbe({ ...current, unattributed: (!probe?.id || probe?.unattributed) && current.state !== 'none' });
        setError('');
      }
    } catch (e) {
      if (mounted.current) { setProbe({ state: 'unknown' }); setError(`Teststatus onbekend: ${formatError(e)}`); }
    } finally {
      lock.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  async function start() {
    if (lock.current || disabled || probe?.state === 'pending' || probe?.state === 'unknown') return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      const { data } = await api.post(`${probeBase}/${connectorId}/connection-probe`);
      if (mounted.current) setProbe(validate(data, true));
    } catch (e) {
      if (mounted.current) {
        setProbe({ state: 'unknown' });
        setError(`Test niet bevestigd: ${formatError(e)} Controleer eerst de teststatus.`);
      }
    } finally {
      lock.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  useAutoRefresh(check, { interval: 5000, enabled: probe?.state === 'pending' });
  const messages = {
    none: 'Er staat geen verbindingstest klaar.',
    pending: 'Wacht op de Windows-connector. Start daar de cloudverbinding.',
    received: 'De Windows-connector heeft de testopdracht ontvangen en bevestigd.',
    expired: 'De test is verlopen zonder bevestigde ontvangst.',
    unknown: 'De teststatus is onbekend.',
  };
  return <div className="space-y-2 border-t border-slate-100 pt-2">
    <button type="button" className={buttonClass} disabled={disabled || busy
      || probe?.state === 'pending' || probe?.state === 'unknown'} onClick={start}>
      {kiosk ? 'Test vanaf deze kiosk' : 'Test verbinding met Windows'}
    </button>{' '}
    <button type="button" className={buttonClass} disabled={busy} onClick={check}>
      {kiosk ? 'Controleer kiosktest' : 'Controleer teststatus'}
    </button>
    {probe && <p role="status">{probe.unattributed
      ? 'Er is een test gevonden, maar niet vast te stellen of dit de eerder gestarte test is.'
      : messages[probe.state]}</p>}
    {error && <p role="alert" className="text-red-700">{error}</p>}
    <p>Alleen een testopdracht: geen betaalgegevens of betaling. Dit controleert de pinautomaat niet.</p>
    {kiosk && <p>Deze test koppelt de kiosk nog niet aan de connector voor betalingen.</p>}
  </div>;
}

function KioskConnectorPreference({ companyId, connectors, available, disabled }) {
  const [saved, setSaved] = useState(null);
  const [selected, setSelected] = useState('');
  const [error, setError] = useState('');
  const key = posConnectorPreferenceKey(companyId);

  useEffect(() => {
    if (!key) {
      setSaved(null);
      setSelected('');
      setError('Het actieve bedrijf is niet bevestigd. De voorkeur kan niet worden opgeslagen.');
      return undefined;
    }
    const read = () => {
      try {
        const value = window.localStorage.getItem(key);
        setSaved(value);
        setSelected(value && uuid.test(value) ? value : '');
        setError(value && !uuid.test(value) ? 'De opgeslagen connectorvoorkeur is ongeldig. Kies opnieuw of verwijder deze.' : '');
      } catch {
        setSaved(null);
        setSelected('');
        setError('De connectorvoorkeur op deze browser kan niet worden gelezen.');
      }
    };
    read();
    const onStorage = event => {
      if (event.key === key || event.key === null) read();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [key]);

  function save() {
    if (!key || disabled || !available || !connectors.some(item => item.id === selected && item.status === 'active')) return;
    try {
      window.localStorage.setItem(key, selected);
      window.dispatchEvent(new CustomEvent(posConnectorPreferenceChanged, { detail: { key } }));
      setSaved(selected);
      setError('');
    } catch {
      setError('De connectorvoorkeur kon niet worden opgeslagen op deze browser.');
    }
  }

  function clear() {
    if (!key) return;
    try {
      window.localStorage.removeItem(key);
      window.dispatchEvent(new CustomEvent(posConnectorPreferenceChanged, { detail: { key } }));
      setSaved(null);
      setSelected('');
      setError('');
    } catch {
      setError('De connectorvoorkeur kon niet worden verwijderd van deze browser.');
    }
  }

  const active = connectors.filter(item => item.status === 'active');
  const current = active.find(item => item.id === saved);
  return <div className="space-y-2 rounded-xl bg-white p-3 text-sm" data-testid="kiosk-connector-preference">
    <p className="font-bold">Connectorvoorkeur voor deze browser</p>
    <p>Deze keuze is lokaal op deze browser, niet op een vast kiosktoestel. Ze start geen betaling en maakt nog geen betaalkoppeling.</p>
    {saved && <p role="status">{disabled || !available ? 'Opgeslagen voorkeur: status niet beschikbaar.'
      : current ? `Opgeslagen voorkeur: ${current.name}.`
        : 'De opgeslagen connector is niet actief of niet meer beschikbaar.'}</p>}
    {error && <p role="alert" className="text-red-700">{error}</p>}
    <label htmlFor="kiosk-connector-preference">Actieve Windows-connector</label>{' '}
    <select id="kiosk-connector-preference" value={selected} onChange={event => setSelected(event.target.value)}
      disabled={!key || disabled || !available || active.length === 0} className="rounded-lg border border-slate-300 p-2">
      <option value="">Kies een connector</option>
      {active.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
    </select>{' '}
    <button type="button" className={buttonClass} onClick={save}
      disabled={!key || disabled || !available || !active.some(item => item.id === selected) || selected === saved}>
      Voorkeur opslaan
    </button>{' '}
    {saved && <button type="button" className={buttonClass} onClick={clear}>Voorkeur verwijderen</button>}
    {current && <ConnectionProbe key={current.id} connectorId={current.id} kiosk disabled={disabled || !available} />}
  </div>;
}

function OperationSnapshot({ connectorId, disabled }) {
  const [snapshot, setSnapshot] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const lock = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function load(after = null) {
    if (lock.current) return;
    lock.current = true;
    setLoading(true);
    setSnapshot(null);
    setError('');
    try {
      const { data } = await api.get(`${base}/${connectorId}/operations`, {
        timeout: 10000, ...(after ? { params: { after } } : {}),
      });
      if (!data || !Array.isArray(data.operations) || data.operations.length > 50
          || typeof data.truncated !== 'boolean'
          || (data.truncated
            ? data.operations.length !== 50 || !/^[0-9a-f]{64}$/.test(data.next_cursor || '')
            : data.next_cursor !== null)
          || new Set(data.operations.map(item => item?.transaction_id)).size !== data.operations.length
          || data.operations.some(item => !item || typeof item.obligation_kind !== 'string'
            || !item.obligation_kind || typeof item.obligation_id !== 'string' || !item.obligation_id
            || typeof item.transaction_id !== 'string' || !item.transaction_id
            || !Number.isSafeInteger(item.amount_cents) || item.amount_cents <= 0
            || !['SRD', 'EUR', 'USD'].includes(item.currency)
            || !Object.prototype.hasOwnProperty.call(operationStates, item.state)
            || (Object.prototype.hasOwnProperty.call(item, 'terminal_report')
              && !['unverified_terminal_pending', 'unverified_terminal_success', 'review'].includes(item.terminal_report))
            || (Object.prototype.hasOwnProperty.call(item, 'manual_review_payment_id')
              && (item.state !== 'review' || item.terminal_report !== 'unverified_terminal_success'
                || typeof item.manual_review_payment_id !== 'string'
                || !/^[A-Za-z0-9_-]{1,128}$/.test(item.manual_review_payment_id))))) {
        throw new Error('De opdrachten konden niet worden bevestigd.');
      }
      if (mounted.current) setSnapshot(data);
    } catch (e) {
      if (mounted.current) setError(`Overzicht niet beschikbaar: ${formatError(e)} Controleer handmatig.`);
    } finally {
      lock.current = false;
      if (mounted.current) setLoading(false);
    }
  }

  return <div className="space-y-2 border-t border-slate-100 pt-2">
    <button type="button" className={buttonClass} disabled={disabled || loading} onClick={() => load()}>
      {loading ? 'Opdrachten ophalen…' : 'Bekijk POS-opdrachten'}
    </button>
    {error && <p role="alert" className="text-red-700">{error}</p>}
    {snapshot && <div data-testid={`pos-live-operations-${connectorId}`} className="space-y-2">
      <p className="font-bold">Momentopname · geen betaalbewijs</p>
      <p>Pagina's kunnen veranderen tijdens het bekijken. Controleer handmatig; start geen nieuwe betaling op basis van dit overzicht.</p>
      {snapshot.truncated && <p>Maximaal 50 opdrachten per pagina; er zijn meer opdrachten.</p>}
      {!snapshot.operations.length && <p>Geen opdrachten op deze pagina. Dit bevestigt niet dat een betaling veilig is.</p>}
      <ul className="space-y-2">
        {snapshot.operations.map(item => <li key={item.transaction_id} className="rounded-lg bg-slate-50 p-2 break-all">
          <p className="font-bold">{operationStates[item.state]}</p>
          <p>{item.obligation_kind}: {item.obligation_id} · Transactie: {item.transaction_id}</p>
          <p>{item.currency} {(item.amount_cents / 100).toFixed(2)}</p>
          {item.manual_review_payment_id && <p>
            Wachtende PIN-betaling voor handmatige controle: {item.manual_review_payment_id}.
          </p>}
        </li>)}
      </ul>
      {snapshot.next_cursor && <button type="button" className={buttonClass} disabled={disabled || loading}
        onClick={() => load(snapshot.next_cursor)}>Volgende opdrachten</button>}
    </div>}
  </div>;
}

export default function PosLiveConnectorSettings({ showWhenUnavailable = false, kiosk = false, companyId = null }) {
  const [availability, setAvailability] = useState(null);
  const [connectors, setConnectors] = useState([]);
  const [name, setName] = useState('');
  const [enrollment, setEnrollment] = useState(null);
  const [release, setRelease] = useState(null);
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const mounted = useRef(false);
  const revision = useRef(0);
  const reviewRequired = useRef(false);

  useClearExpiredCode(enrollment, setEnrollment);
  useClearExpiredCode(release, setRelease);

  async function refresh(acknowledge = false) {
    const current = ++revision.current;
    try {
      const { data: status } = await api.get(`${base}/availability`, { timeout: 10000 });
      if (typeof status?.enabled !== 'boolean' || typeof status?.has_connectors !== 'boolean') {
        throw new Error('Beschikbaarheid niet bevestigd.');
      }
      let list = [];
      if (status.enabled || status.has_connectors) {
        const response = await api.get(base, { timeout: 10000 });
        list = response.data;
        if (!Array.isArray(list) || list.some(item => !uuid.test(item?.id || '')
          || typeof item.name !== 'string' || !['pending', 'active', 'revoked'].includes(item.status)
          || typeof item.online !== 'boolean')) {
          throw new Error('Connectorstatus niet bevestigd.');
        }
      }
      if (mounted.current && current === revision.current) {
        setAvailability(status);
        setConnectors(list);
        setEnrollment(value => value && list.some(item => item.id === value.id && item.status === 'pending') ? value : null);
        setRelease(value => value && list.some(item => item.id === value.id && item.status === 'revoked') ? value : null);
        if (acknowledge || !reviewRequired.current) {
          reviewRequired.current = false;
          setStale(false);
          setError('');
        }
      }
    } catch (e) {
      if (mounted.current && current === revision.current) {
        setStale(true);
        setError(`Status niet actueel: ${formatError(e)}`);
      }
      throw e;
    }
  }

  useEffect(() => {
    mounted.current = true;
    refresh().catch(() => {});
    return () => { mounted.current = false; revision.current++; };
  }, []);

  useAutoRefresh(async () => {
    if (!lock.current) await refresh();
  }, { interval: 5000, enabled: !!availability && (availability.enabled || availability.has_connectors) });

  async function run(action) {
    if (lock.current) return;
    lock.current = true;
    revision.current++;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (e) {
      if (mounted.current) {
        reviewRequired.current = true;
        setStale(true);
        setError(`${formatError(e)} Controleer de status voordat u een actie herhaalt.`);
      }
    } finally {
      lock.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  async function create() {
    const { data } = await api.post(base, { name: name.trim() });
    if (data?.mode !== 'live' || !uuid.test(data?.id || '') || !token.test(data?.enrollment_token || '')
      || typeof data?.expires_at !== 'string' || Number.isNaN(Date.parse(data.expires_at))) {
      throw new Error('Koppelgegevens niet bevestigd. Controleer en trek de registratie zo nodig in.');
    }
    if (!mounted.current) return;
    setEnrollment(data);
    setName('');
    await refresh();
  }

  async function revoke(id) {
    const { data } = await api.post(`${base}/${id}/revoke`, { confirmation: 'revoke_live_connector' });
    if (data?.status !== 'revoked') throw new Error('Intrekking niet bevestigd.');
    if (!mounted.current) return;
    setEnrollment(current => current?.id === id ? null : current);
    setRelease(current => current?.id === id ? null : current);
    await refresh();
  }

  async function issueRelease(id) {
    setRelease(null);
    const { data } = await api.post(`${base}/${id}/local-release-code`, { confirmation: 'release_live_connector' });
    if (data?.mode !== 'live' || data?.id !== id || !token.test(data?.release_token || '')
      || typeof data?.expires_at !== 'string' || Number.isNaN(Date.parse(data.expires_at))) {
      throw new Error('Ontkoppelcode niet bevestigd.');
    }
    if (mounted.current) setRelease(data);
  }

  if (!availability && !error) return null;
  if (availability && !availability.enabled && !availability.has_connectors && !error && !showWhenUnavailable) return null;
  return (
    <section className="space-y-3 rounded-xl border border-orange-200 bg-orange-50 p-4" data-testid="pos-live-settings">
      <h2 className="text-lg font-black text-slate-900">Pinautomaat · productieconnector</h2>
      <p className="text-sm text-slate-700">De Windows-app kan na activering met SuriRent worden gekoppeld. PIN-betalingen zijn niet beschikbaar.</p>
      {error && <p role="alert" className="text-sm font-bold text-red-700">{error}</p>}
      {availability && !availability.enabled && <p className="text-sm">
        {availability.has_connectors
          ? 'Nieuwe koppelingen zijn uitgeschakeld. Bestaande koppelingen kunnen worden ingetrokken.'
          : 'De productieconnector is voor dit bedrijf niet ingeschakeld. Daarom is er nog geen connector-ID; na activering kunt u hier een connector voorbereiden.'}
      </p>}
      {availability?.enabled && <p className="text-sm text-slate-700">
        Maak een connector aan en vul de eenmalige connector-ID en koppelcode in de Windows-app in.
        Is een ongebruikte koppelcode verlopen? Trek de wachtende connector in en bereid een nieuwe connector voor.
      </p>}
      {kiosk && <KioskConnectorPreference key={companyId || 'unconfirmed'} companyId={companyId} connectors={connectors}
        available={!!availability?.enabled} disabled={busy || stale} />}
      <div className="flex flex-wrap gap-2">
        {availability?.enabled && <>
          <label htmlFor="pos-live-name" className="sr-only">Naam van de productieconnector</label>
          <input id="pos-live-name" value={name} onChange={event => setName(event.target.value)} maxLength={64}
            placeholder="Naam van de computer" className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm" />
          <button type="button" className={buttonClass} disabled={busy || stale || !name.trim()
            || connectors.some(item => item.status === 'pending')} onClick={() => run(create)}>Connector voorbereiden</button>
        </>}
        <button type="button" className={buttonClass} disabled={busy} onClick={() => run(() => refresh(true))}>Status vernieuwen</button>
      </div>
      {enrollment && <div className="space-y-1 rounded-xl bg-white p-3 text-sm" data-testid="pos-live-enrollment">
        <p className="font-bold">Eenmalige productiekoppelcode</p>
        <p>Vul deze gegevens in op de bedoelde bedrijfscomputer. De code verloopt na 10 minuten, verdwijnt na koppeling, intrekking of verloop en wordt niet opnieuw getoond.</p>
        <p className="break-all">Connector-ID: <code>{enrollment.id}</code></p>
        <p className="break-all">Koppelcode: <code>{enrollment.enrollment_token}</code></p>
        <button type="button" className={buttonClass} onClick={() => setEnrollment(null)}>Code verbergen</button>
      </div>}
      {release && <div className="space-y-1 rounded-xl bg-white p-3 text-sm" data-testid="pos-live-release">
        <p className="font-bold">Eenmalige ontkoppelcode</p>
        <p>Stop de connector en gebruik deze code alleen op de bijbehorende computer. De code verloopt na 10 minuten, verdwijnt na verloop en wordt niet opnieuw getoond.</p>
        <p className="break-all">Connector-ID: <code>{release.id}</code></p>
        <p className="break-all">Ontkoppelcode: <code>{release.release_token}</code></p>
        <button type="button" className={buttonClass} onClick={() => setRelease(null)}>Code verbergen</button>
      </div>}
      {connectors.map(item => <div key={item.id} className="space-y-2 rounded-xl bg-white p-3 text-sm">
        <p className="font-bold">{item.name} · {({ pending: 'Wacht op koppeling', active: 'Gekoppeld', revoked: 'Ingetrokken' })[item.status]}</p>
        <p className="break-all">Connector-ID: <code>{item.id}</code></p>
        {item.status === 'active' && <p>{stale ? 'Contactstatus onbekend'
          : item.online ? 'Connector: recent contact (laatste 30 seconden)' : 'Connector: geen recent contact'}.
          Dit zegt niets over de bereikbaarheid van de pinautomaat.</p>}
        {item.status !== 'revoked' && <button type="button" className={buttonClass} disabled={busy || stale}
          onClick={() => {
            if (window.confirm(`Productieconnector ${item.name} intrekken? Stop de connector eerst op de computer.`)) run(() => revoke(item.id));
          }}>Intrekken</button>}
        {item.status === 'revoked' && <button type="button" className={buttonClass} disabled={busy || stale}
          onClick={() => run(() => issueRelease(item.id))}>Code voor lokale ontkoppeling</button>}
        {item.status === 'active' && <ConnectionProbe connectorId={item.id} disabled={busy || stale || !availability?.enabled} />}
        <OperationSnapshot connectorId={item.id} disabled={busy || stale} />
      </div>)}
    </section>
  );
}
