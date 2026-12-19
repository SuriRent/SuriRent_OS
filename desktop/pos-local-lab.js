'use strict';

const $ = id => document.getElementById(id);
const token = document.querySelector('meta[name="pos-lab-token"]').content;
const base = '/api/settings/pos-connectors';
const jobLabels = {
  queued: 'Proefopdracht wacht op de connector.',
  dispatched: 'Proefopdracht opgehaald; resultaat nog niet bevestigd.',
  simulated_success: 'Proefopdracht geslaagd. Er is niets afgeschreven.',
  review: 'Uitkomst onzeker: controle vereist.',
  review_resolved: 'Proef afgesloten na controle; geen betaling geboekt.',
};
let connector;
let allConnectors = [];
let revokedConnectors = [];
let currentJob;
let busy = false;
let revision = 0;
let polling = false;

async function api(url, method = 'GET', body) {
  const response = await fetch(url, {
    method, headers: { 'X-Pos-Lab-Token': token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}), cache: 'no-store', signal: AbortSignal.timeout(10000),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.detail || 'Actie niet bevestigd.');
  return data;
}

async function refresh() {
  const request = ++revision;
  try {
    const connectors = await api(base);
    if (!Array.isArray(connectors)) throw new Error('Ongeldige connectorlijst.');
    if (request !== revision) return;
    allConnectors = connectors;
    connector = connectors.find(item => item.status !== 'revoked');
    revokedConnectors = connectors.filter(item => item.status === 'revoked');
    if (connector?.status === 'active' && (!Object.prototype.hasOwnProperty.call(connector, 'simulation_job')
        || (connector.simulation_job !== null && (connector.simulation_job?.mode !== 'simulation'
          || typeof connector.simulation_job?.id !== 'string' || typeof connector.simulation_job?.state !== 'string')))) {
      throw new Error('Proefstatus niet bevestigd.');
    }
    currentJob = connector?.simulation_job || null;
    const simulationJob = !currentJob || currentJob.mode === 'simulation';
    $('connection-warning').textContent = '';
    $('create').disabled = busy || Boolean(connector);
    $('revoke').hidden = !['pending', 'active'].includes(connector?.status);
    $('revoke').disabled = busy;
    const previousSelection = $('revoked-connector').value;
    const options = revokedConnectors.map(item => {
      const option = document.createElement('option');
      option.value = item.id;
      option.textContent = `${item.name} · ${item.id}`;
      return option;
    });
    $('revoked-connector').replaceChildren(...options);
    if (revokedConnectors.some(item => item.id === previousSelection)) $('revoked-connector').value = previousSelection;
    $('release-choice').hidden = revokedConnectors.length === 0;
    $('revoked-connector').disabled = busy;
    $('release').disabled = busy;
    const previousHistorySelection = $('history-connector').value;
    const historyOptions = connectors.map(item => {
      const option = document.createElement('option');
      option.value = item.id;
      option.textContent = `${item.name} · ${item.id}`;
      return option;
    });
    $('history-connector').replaceChildren(...historyOptions);
    if (connectors.some(item => item.id === previousHistorySelection)) {
      $('history-connector').value = previousHistorySelection;
    } else {
      $('history').hidden = true;
    }
    $('history-connector').disabled = busy || !connectors.length;
    $('show-history').disabled = busy || !connectors.length;
    $('send').disabled = busy || connector?.status !== 'active' || !simulationJob
      || Boolean(currentJob && !['simulated_success', 'review_resolved'].includes(currentJob.state));
    $('resolve').hidden = !simulationJob || currentJob?.state !== 'review';
    $('resolve').disabled = busy;
    $('connector-status').textContent = !connector ? 'Nog geen proefconnector'
      : connector.status === 'pending' ? 'Wacht op koppeling in het proefvenster'
        : connector.status === 'active'
          ? connector.online === true ? 'Connector: recent contact (laatste 30 seconden)' : 'Connector: geen recent contact'
          : 'Status vereist controle';
    $('job-status').textContent = connector?.status === 'active'
      ? currentJob && simulationJob ? jobLabels[currentJob.state] || 'Proefstatus vereist controle.'
        : currentJob ? 'Proefstatus vereist controle.' : 'Nog geen proefopdracht.'
      : '';
  } catch (error) {
    if (request === revision) {
      $('connection-warning').textContent = 'Status niet actueel: proeftuin niet bereikbaar.';
      $('connector-status').textContent = 'Contactstatus onbekend';
      for (const id of ['create', 'send', 'revoke', 'resolve', 'release', 'revoked-connector',
        'history-connector', 'show-history']) $(id).disabled = true;
    }
    throw error;
  }
}

async function run(action) {
  if (busy) return;
  busy = true;
  revision++;
  $('create').disabled = true;
  $('send').disabled = true;
  $('resolve').disabled = true;
  $('revoke').disabled = true;
  $('release').disabled = true;
  $('revoked-connector').disabled = true;
  $('history-connector').disabled = true;
  $('show-history').disabled = true;
  $('error').textContent = '';
  try { await action(); }
  catch (error) { $('error').textContent = `${error.message} Controleer de status voordat u opnieuw probeert.`; }
  finally { busy = false; try { await refresh(); } catch { /* refresh toont de verbindingsfout */ } }
}

$('create').addEventListener('click', () => run(async () => {
  $('release-token').value = '';
  $('release-credentials').hidden = true;
  const data = await api(base, 'POST', { name: 'Fictieve bedrijfskassa' });
  $('connector-id').value = data.id;
  $('connector-code').value = data.enrollment_token;
  $('credentials').hidden = false;
}));
$('hide').addEventListener('click', () => { $('connector-code').value = ''; $('credentials').hidden = true; });
$('revoke').addEventListener('click', () => {
  if (!connector || !window.confirm('De proefconnector intrekken? Stop de proefconnector eerst op de computer.')) return;
  run(async () => {
    await api(`${base}/${connector.id}/revoke`, 'POST');
    $('connector-code').value = '';
    $('credentials').hidden = true;
  });
});
$('release').addEventListener('click', () => {
  const selected = revokedConnectors.find(item => item.id === $('revoked-connector').value);
  if (!selected) return;
  run(async () => {
    $('release-token').value = '';
    $('release-credentials').hidden = true;
    const data = await api(`${base}/${selected.id}/local-release-code`, 'POST');
    if (data.id !== selected.id || !data.release_token) throw new Error('Ontkoppelcode niet bevestigd.');
    $('release-connector-id').value = data.id;
    $('release-token').value = data.release_token;
    $('release-credentials').hidden = false;
  });
});
$('revoked-connector').addEventListener('change', () => {
  $('release-token').value = '';
  $('release-credentials').hidden = true;
});
$('hide-release').addEventListener('click', () => { $('release-token').value = ''; $('release-credentials').hidden = true; });
$('history-connector').addEventListener('change', () => { $('history').hidden = true; });
$('show-history').addEventListener('click', () => {
  const selected = allConnectors.find(item => item.id === $('history-connector').value);
  if (!selected) return;
  run(async () => {
    $('history').hidden = true;
    const data = await api(`${base}/${selected.id}/simulation-review-history`);
    if (data.connector_id !== selected.id || !Array.isArray(data.entries) || data.entries.length > 100
        || data.entries.some(entry => typeof entry.job_id !== 'string'
          || typeof entry.resolved_at !== 'string' || Number.isNaN(Date.parse(entry.resolved_at))
          || (entry.resolved_by !== null && typeof entry.resolved_by !== 'string')
          || entry.outcome !== 'closed_without_payment')) {
      throw new Error('Proefhistorie niet bevestigd.');
    }
    const entries = data.entries.map(entry => {
      const item = document.createElement('li');
      item.textContent = `${new Date(entry.resolved_at).toLocaleString('nl-NL')} · ${entry.resolved_by || 'Onbekend'} · proef ${entry.job_id}`;
      return item;
    });
    $('history-list').replaceChildren(...entries);
    $('history-empty').hidden = entries.length !== 0;
    $('history').hidden = false;
  });
});
$('send').addEventListener('click', () => run(() => api(`${base}/${connector.id}/simulation-jobs`, 'POST')));
$('resolve').addEventListener('click', () => {
  if (!connector || currentJob?.state !== 'review'
      || !window.confirm('Alleen deze fictieve proef afsluiten na controle? Dit bevestigt geen echte betaling.')) return;
  run(() => api(`${base}/${connector.id}/simulation-jobs/${currentJob.id}/resolve-review`, 'POST',
    { confirmation: 'simulation_only' }));
});
$('refresh').addEventListener('click', () => run(async () => {}));
async function poll() {
  if (busy || polling || document.hidden) return;
  polling = true;
  try { await refresh(); } catch { /* refresh toont de verbindingsfout */ }
  finally { polling = false; }
}

poll();
setInterval(poll, 5000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
