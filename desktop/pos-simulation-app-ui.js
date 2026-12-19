'use strict';

const $ = id => document.getElementById(id);
let busy = false;
let current;
const labels = {
  unregistered: 'Nog niet gekoppeld', registered: 'Gekoppeld; nog niet gestart',
  busy: 'Bezig…', idle: 'Klaar', connecting: 'Verbinding controleren…',
  checking: 'Proefopdracht controleren…', waiting: 'Actief: wacht op proefopdracht',
  stopped: 'Gestopt', review: 'Uitkomst onzeker: controle vereist', error: 'Gestopt: controle vereist',
};

async function refresh() {
  try {
    const result = await window.posSimulation.status();
    if (!result.ok) throw new Error(result.error);
    current = result.value;
    $('status').textContent = labels[current.phase] || 'Status vereist controle';
    $('enroll').disabled = busy || current.registered || current.phase === 'busy';
    $('start').disabled = busy || !current.registered || !['registered', 'stopped', 'review', 'error'].includes(current.phase);
    $('stop').disabled = busy || !['connecting', 'checking', 'waiting'].includes(current.phase);
    $('release').disabled = busy || !current.registered
      || ['busy', 'connecting', 'checking', 'waiting'].includes(current.phase);
    $('show-identity').disabled = busy || !current.registered || current.phase === 'busy';
    $('simulate-timeout').disabled = busy || ['busy', 'connecting', 'checking', 'waiting'].includes(current.phase);
    if (current.error) $('error').textContent = current.error;
  } catch {
    $('status').textContent = 'Status niet beschikbaar';
    $('error').textContent = 'Controleer de lokale proefconnector.';
    for (const id of ['enroll', 'start', 'stop', 'release', 'show-identity']) $(id).disabled = true;
  }
}

async function run(action) {
  if (busy) return;
  busy = true;
  $('error').textContent = '';
  await refresh();
  try {
    const result = await action();
    if (!result.ok) throw new Error(result.error);
  } catch (error) {
    $('error').textContent = error.message || 'Actie niet bevestigd.';
  } finally {
    busy = false;
    await refresh();
  }
}

$('enroll').addEventListener('click', () => {
  const id = $('id').value.trim();
  const token = $('token').value.trim();
  $('token').value = '';
  run(() => window.posSimulation.enroll(id, token));
});
$('start').addEventListener('click', () => run(() => window.posSimulation.start($('simulate-timeout').checked)));
$('stop').addEventListener('click', () => run(() => window.posSimulation.stop()));
$('show-identity').addEventListener('click', () => run(async () => {
  $('local-identity').textContent = '';
  const result = await window.posSimulation.identity();
  if (result.ok) {
    $('local-identity').textContent = `Lokale connector-ID: ${result.value.id}${result.value.incomplete ? ' (koppeling niet afgerond)' : ''}`;
    $('release-id').value = result.value.id;
  }
  return result;
}));
$('release').addEventListener('click', () => {
  const id = $('release-id').value.trim();
  const token = $('release-code').value.trim();
  $('release-code').value = '';
  run(async () => {
    const result = await window.posSimulation.release(id, token);
    if (result.ok) $('local-identity').textContent = '';
    return result;
  });
});
refresh();
setInterval(refresh, 2000);
