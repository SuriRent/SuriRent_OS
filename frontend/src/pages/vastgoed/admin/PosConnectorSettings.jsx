import { useEffect, useRef, useState } from 'react';
import { api, formatError } from '../../../lib/api';
import { useAutoRefresh } from '../../../lib/auto-refresh';

const base = '/settings/pos-connectors';
const jobLabels = {
  queued: 'Wacht op de proefconnector',
  dispatched: 'Proefopdracht opgehaald; resultaat nog niet bevestigd',
  simulated_success: 'Proefopdracht geslaagd; geen echte betaling',
  review: 'Uitkomst onzeker: controle vereist',
  review_resolved: 'Proef afgesloten na controle; geen betaling geboekt',
};
const buttonClass = 'rounded-xl border border-slate-300 px-3 py-2 text-sm font-bold disabled:opacity-50';

export default function PosConnectorSettings() {
  const [available, setAvailable] = useState(null);
  const [connectors, setConnectors] = useState([]);
  const [name, setName] = useState('');
  const [enrollment, setEnrollment] = useState(null);
  const [release, setRelease] = useState(null);
  const [history, setHistory] = useState(null);
  const [jobs, setJobs] = useState({});
  const [error, setError] = useState('');
  const [monitorError, setMonitorError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const lock = useRef(false);
  const mounted = useRef(false);
  const listRevision = useRef(0);

  function applyList(data) {
    if (!Array.isArray(data)) throw new Error('Ongeldige connectorlijst.');
    if (data.some(item => item.status === 'active' && (!Object.prototype.hasOwnProperty.call(item, 'simulation_job')
      || (item.simulation_job !== null && (item.simulation_job?.mode !== 'simulation'
        || typeof item.simulation_job?.id !== 'string' || typeof item.simulation_job?.state !== 'string'))))) {
      throw new Error('Proefstatus niet bevestigd.');
    }
    setConnectors(data);
    setJobs(Object.fromEntries(data.map(item => [item.id, item.simulation_job])));
    setMonitorError('');
  }

  useEffect(() => {
    mounted.current = true;
    let cancelled = false;
    async function load() {
      try {
        const { data } = await api.get(`${base}/availability`);
        if (typeof data?.enabled !== 'boolean') throw new Error('Ongeldige beschikbaarheidsstatus.');
        if (cancelled) return;
        if (data.enabled) {
          const response = await api.get(base);
          if (cancelled) return;
          applyList(response.data);
        }
        setAvailable(data.enabled);
      } catch (e) {
        if (!cancelled) { setAvailable(null); setError(formatError(e)); }
      }
    }
    load();
    return () => { cancelled = true; mounted.current = false; };
  }, [reload]);

  useAutoRefresh(async () => {
    if (lock.current) return;
    await refresh();
  }, { interval: 5000, enabled: available === true });

  async function run(action) {
    if (lock.current) return;
    lock.current = true;
    listRevision.current++;
    setBusy(true);
    setError('');
    try { await action(); }
    catch (e) {
      if (mounted.current) setError(`${formatError(e)} Controleer de status voordat u een actie herhaalt.`);
    } finally {
      lock.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  async function refresh() {
    const revision = ++listRevision.current;
    try {
      const { data } = await api.get(base, { timeout: 10000 });
      if (!Array.isArray(data)) throw new Error('Ongeldige connectorlijst.');
      if (mounted.current && revision === listRevision.current) applyList(data);
    } catch (e) {
      if (mounted.current && revision === listRevision.current) setMonitorError(`Status niet actueel: ${formatError(e)}`);
      throw e;
    }
  }

  async function create() {
    const { data } = await api.post(base, { name: name.trim() });
    if (!data?.id || !data?.enrollment_token || !data?.expires_at) {
      throw new Error('Koppelgegevens niet bevestigd. Controleer en trek de registratie zo nodig in.');
    }
    if (!mounted.current) return;
    setEnrollment(data);
    setName('');
    await refresh();
  }

  async function revoke(id) {
    await api.post(`${base}/${id}/revoke`);
    if (!mounted.current) return;
    if (enrollment?.id === id) setEnrollment(null);
    await refresh();
  }

  async function issueRelease(id) {
    setRelease(null);
    const { data } = await api.post(`${base}/${id}/local-release-code`);
    if (data?.id !== id || !data?.release_token || !data?.expires_at) {
      throw new Error('Ontkoppelcode niet bevestigd.');
    }
    if (mounted.current) setRelease(data);
  }

  async function checkJob(id) {
    const { data } = await api.get(`${base}/${id}/simulation-job`);
    if (!data || !('job' in data)) throw new Error('Proefstatus niet bevestigd.');
    if (mounted.current) setJobs(current => ({ ...current, [id]: data.job }));
  }

  async function checkHistory(id) {
    setHistory(null);
    const { data } = await api.get(`${base}/${id}/simulation-review-history`);
    if (data?.connector_id !== id || !Array.isArray(data.entries) || data.entries.length > 100
      || data.entries.some(entry => typeof entry.job_id !== 'string'
        || typeof entry.resolved_at !== 'string' || Number.isNaN(Date.parse(entry.resolved_at))
        || (entry.resolved_by !== null && typeof entry.resolved_by !== 'string')
        || entry.outcome !== 'closed_without_payment')) {
      throw new Error('Proefhistorie niet bevestigd.');
    }
    if (mounted.current) setHistory({ connectorId: id, entries: data.entries });
  }

  async function createJob(id) {
    const { data } = await api.post(`${base}/${id}/simulation-jobs`);
    if (!data?.id || data.mode !== 'simulation') throw new Error('Proefopdracht niet bevestigd.');
    if (mounted.current) setJobs(current => ({ ...current, [id]: data }));
  }

  async function resolveReview(connectorId, jobId) {
    const { data } = await api.post(`${base}/${connectorId}/simulation-jobs/${jobId}/resolve-review`,
      { confirmation: 'simulation_only' });
    if (data?.status !== 'review_resolved') throw new Error('Afsluiten van de proef niet bevestigd.');
    await checkJob(connectorId);
  }

  if (available === false) return null;
  if (available === null && !error) return null;
  return (
    <section className="space-y-3 rounded-xl border border-amber-200 bg-amber-50 p-4" data-testid="pos-connector-settings">
      <h2 className="text-lg font-black text-slate-900">Pinautomaat · proefconnector</h2>
      <p className="text-sm text-slate-700">Alleen een simulatie: geen verbinding met Uni5Pay of de echte automaat en geen betaling. De Windows-connector is nog niet beschikbaar.</p>
      {error && <p role="alert" className="text-sm font-bold text-red-700">{error}</p>}
      {monitorError && <p role="alert" className="text-sm font-bold text-red-700">{monitorError}</p>}
      {available === null && <button type="button" className={buttonClass}
        onClick={() => { setError(''); setReload(value => value + 1); }}>Beschikbaarheid opnieuw controleren</button>}
      {available && <>
        <div className="flex flex-wrap gap-2">
          <label htmlFor="pos-name" className="sr-only">Naam van de proefconnector</label>
          <input id="pos-name" value={name} onChange={event => setName(event.target.value)} maxLength={64}
            placeholder="Naam van de computer" className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm" />
          <button type="button" className={buttonClass} disabled={busy || !!monitorError || !name.trim() || connectors.some(item => item.status === 'pending')}
            onClick={() => run(create)}>Proefconnector voorbereiden</button>
          <button type="button" className={buttonClass} disabled={busy} onClick={() => run(refresh)}>Lijst vernieuwen</button>
        </div>
        {connectors.some(item => item.status === 'pending') && <p className="text-sm text-slate-700">
          Er wacht al een koppeling. Trek deze eerst in als de code niet meer beschikbaar is.
        </p>}
        {enrollment && <div className="space-y-1 rounded-xl bg-white p-3 text-sm" data-testid="pos-enrollment">
          <p className="font-bold">Eenmalige koppelgegevens</p>
          <p>Alleen voor de bedoelde bedrijfscomputer. Nog niet invoerbaar: de connector-app is in aanbouw. Deze code wordt niet opnieuw getoond en verloopt na 10 minuten.</p>
          <p className="break-all">Connector-ID: <code>{enrollment.id}</code></p>
          <p className="break-all">Koppelcode: <code>{enrollment.enrollment_token}</code></p>
          <button type="button" className={buttonClass} onClick={() => setEnrollment(null)}>Code verbergen</button>
        </div>}
        {release && <div className="space-y-1 rounded-xl bg-white p-3 text-sm" data-testid="pos-release">
          <p className="font-bold">Eenmalige ontkoppelgegevens</p>
          <p>Stop de proefconnector en gebruik deze code alleen op de bijbehorende computer. De code verloopt na 10 minuten.</p>
          <p className="break-all">Connector-ID: <code>{release.id}</code></p>
          <p className="break-all">Ontkoppelcode: <code>{release.release_token}</code></p>
          <button type="button" className={buttonClass} onClick={() => setRelease(null)}>Code verbergen</button>
        </div>}
        {!connectors.length && <p className="text-sm text-slate-600">Nog geen proefconnector voorbereid.</p>}
        {connectors.map(item => <div key={item.id} className="space-y-2 rounded-xl bg-white p-3 text-sm">
          <p className="font-bold">{item.name} · {({ pending: 'Wacht op koppeling', active: 'Gekoppeld', revoked: 'Ingetrokken' })[item.status] || 'Status onbekend'}</p>
          <p className="break-all">Connector-ID: <code>{item.id}</code></p>
          {item.status === 'active' && <p>{monitorError ? 'Contactstatus onbekend'
            : item.online === true ? 'Connector: recent contact (laatste 30 seconden)' : 'Connector: geen recent contact'}.
            Dit zegt niets over de echte pinautomaat.</p>}
          {item.last_seen && <p>Laatste contact: {new Date(item.last_seen).toLocaleString('nl-NL')}</p>}
          {jobs[item.id] && <p role="status">{jobLabels[jobs[item.id].state] || 'Proefstatus vereist controle'}</p>}
          {jobs[item.id] === null && <p role="status">Geen proefopdracht.</p>}
          <div className="flex flex-wrap gap-2">
            {item.status === 'active' && <>
              <button type="button" className={buttonClass} disabled={busy || !!monitorError
                || (jobs[item.id] !== null && !['simulated_success', 'review_resolved'].includes(jobs[item.id]?.state))}
                onClick={() => run(() => createJob(item.id))}>Proefopdracht klaarzetten</button>
              <button type="button" className={buttonClass} disabled={busy} onClick={() => run(() => checkJob(item.id))}>Proefstatus bekijken</button>
              {jobs[item.id]?.state === 'review' && <button type="button" className={buttonClass} disabled={busy || !!monitorError}
                onClick={() => {
                  if (window.confirm('Alleen deze fictieve proef afsluiten na controle? Dit bevestigt geen echte betaling.')) {
                    run(() => resolveReview(item.id, jobs[item.id].id));
                  }
                }}>Proef afsluiten na controle</button>}
            </>}
            {item.status !== 'revoked' && <button type="button" className={buttonClass} disabled={busy || !!monitorError}
              onClick={() => { if (window.confirm(`Proefconnector ${item.name} intrekken? Stop de proefconnector eerst op de computer.`)) run(() => revoke(item.id)); }}>Intrekken</button>}
            {item.status === 'revoked' && <button type="button" className={buttonClass} disabled={busy || !!monitorError}
              onClick={() => run(() => issueRelease(item.id))}>Code voor lokale ontkoppeling</button>}
            <button type="button" className={buttonClass} disabled={busy}
              onClick={() => run(() => checkHistory(item.id))}>Afgesloten proefcontroles bekijken</button>
          </div>
          {history?.connectorId === item.id && <div data-testid="pos-review-history">
            <p className="font-bold">Afgesloten proefcontroles · momentopname</p>
            <p>Alleen fictieve proeven; dit bevestigt geen echte betaling. Maximaal de laatste 100.</p>
            {history.entries.length === 0 ? <p>Nog geen afgesloten proefcontroles.</p>
              : <ul>{history.entries.map(entry => <li key={entry.job_id} className="break-all">
                {new Date(entry.resolved_at).toLocaleString('nl-NL')} · {entry.resolved_by || 'Onbekend'} ·
                proef {entry.job_id} · afgesloten zonder betaling
              </li>)}</ul>}
            <button type="button" className={buttonClass} onClick={() => setHistory(null)}>Historie verbergen</button>
          </div>}
        </div>)}
      </>}
    </section>
  );
}
