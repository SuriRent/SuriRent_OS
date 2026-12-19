'use strict';

const $ = id => document.getElementById(id);
let busy = false;
let statusRequest = 0;
let recoveryVersion = 0;
let terminalBusy = true;
let terminalConfigured = false;
let terminalDirty = false;
let pairingStatusVersion = 0;

function updateTerminalCheck() {
  $('terminal-check').disabled = terminalBusy || terminalDirty || !terminalConfigured;
}

function clearPairingStatus() {
  pairingStatusVersion++;
  $('pairing-local-status').textContent = 'Er is nog geen lokale controle uitgevoerd.';
}

for (const id of ['terminal-address', 'terminal-port', 'terminal-name']) {
  $(id).addEventListener('input', () => {
    terminalDirty = true;
    updateTerminalCheck();
    $('terminal-check-status').textContent = 'Instellingen gewijzigd; sla ze op voordat u de verbinding test.';
    clearRecovery();
    clearPairingStatus();
    $('terminal-summary').textContent = 'Wijzigingen niet opgeslagen';
    $('terminal-message').textContent = 'Wijzigingen zijn nog niet opgeslagen. Controles gebruiken de laatst opgeslagen instellingen.';
  });
}

$('pairing-local-check').addEventListener('click', async () => {
  const version = ++pairingStatusVersion;
  $('pairing-local-check').disabled = true;
  $('pairing-local-status').textContent = 'Lokale registratie controleren…';
  try {
    const result = await window.posLiveSetup.terminalPairingStatus();
    if (version !== pairingStatusVersion) return;
    if (!result.ok) throw new Error(result.error);
    const messages = {
      absent: 'Geen lokale terminalregistratie gevonden. Er is geen terminal verbonden.',
      incomplete: 'Terminalkoppeling niet afgerond. Controleer handmatig; koppel niet opnieuw.',
      settings_missing: 'Terminalinstellingen ontbreken. Controleer de lokale registratie handmatig.',
      endpoint_mismatch: 'Het ingestelde terminaladres wijkt af. Controleer de registratie handmatig.',
      unverified: 'Lokale registratie aanwezig, maar de terminal en de verbinding zijn niet geverifieerd.',
    };
    if (!Object.hasOwn(messages, result.value?.state)) throw new Error('Ongeldige registratiestatus.');
    $('pairing-local-status').textContent = `${messages[result.value.state]} Deze controle gebruikt de opgeslagen terminalinstellingen.`;
  } catch (error) {
    if (version === pairingStatusVersion) {
      $('pairing-local-status').textContent = error.message || 'Lokale terminalregistratie niet beschikbaar.';
    }
  } finally {
    $('pairing-local-check').disabled = false;
  }
});

async function loadTerminalSettings() {
  try {
    const result = await window.posLiveSetup.terminalLoad();
    if (!result.ok) throw new Error(result.error);
    if (result.value) {
      $('terminal-address').value = result.value.address;
      $('terminal-port').value = result.value.port;
      $('terminal-name').value = result.value.name || '';
    }
    $('terminal-summary').textContent = result.value ? 'Opgeslagen' : 'Niet ingesteld';
    $('ip-preview').textContent = result.value ? result.value.address : 'Niet ingevuld';
    $('name-preview').textContent = result.value?.name || 'Niet ingevuld';
    $('terminal-message').textContent = result.value ? 'Lokaal opgeslagen instellingen geladen.' : 'Nog geen instellingen opgeslagen.';
    terminalConfigured = Boolean(result.value);
    terminalDirty = false;
    terminalBusy = false;
    updateTerminalCheck();
    $('terminal-address').disabled = false;
    $('terminal-port').disabled = false;
    $('terminal-name').disabled = false;
    $('terminal-save').disabled = false;
  } catch (error) {
    $('terminal-summary').textContent = 'Onbekend';
    $('ip-preview').textContent = 'Niet beschikbaar';
    $('name-preview').textContent = 'Niet beschikbaar';
    $('terminal-message').textContent = error.message || 'Pinautomaatinstellingen konden niet worden gelezen.';
  }
}

$('terminal-save').addEventListener('click', async () => {
  if (terminalBusy) return;
  clearRecovery();
  clearPairingStatus();
  terminalBusy = true;
  updateTerminalCheck();
  $('terminal-check-status').textContent = 'Nog geen verbindingstest uitgevoerd.';
  $('terminal-save').disabled = true;
  $('terminal-address').disabled = true;
  $('terminal-port').disabled = true;
  $('terminal-name').disabled = true;
  $('terminal-message').textContent = 'Instellingen opslaan…';
  try {
    const result = await window.posLiveSetup.terminalSave(
      $('terminal-address').value.trim(), $('terminal-port').value.trim(), $('terminal-name').value.trim(),
    );
    if (!result.ok) throw new Error(result.error);
    $('terminal-address').value = result.value.address;
    $('terminal-port').value = result.value.port;
    $('terminal-name').value = result.value.name;
    $('terminal-summary').textContent = 'Opgeslagen';
    $('ip-preview').textContent = result.value.address;
    $('name-preview').textContent = result.value.name || 'Niet ingevuld';
    $('terminal-message').textContent = 'Lokaal opgeslagen. De pinautomaat is niet gecontroleerd of verbonden.';
    terminalConfigured = true;
    terminalDirty = false;
  } catch (error) {
    $('terminal-message').textContent = error.message || 'Pinautomaatinstellingen konden niet worden opgeslagen.';
  } finally {
    terminalBusy = false;
    updateTerminalCheck();
    $('terminal-address').disabled = false;
    $('terminal-port').disabled = false;
    $('terminal-name').disabled = false;
    $('terminal-save').disabled = false;
  }
});

$('terminal-check').addEventListener('click', async () => {
  if (terminalBusy || terminalDirty || !terminalConfigured) return;
  terminalBusy = true;
  updateTerminalCheck();
  for (const id of ['terminal-address', 'terminal-port', 'terminal-name', 'terminal-save']) $(id).disabled = true;
  $('terminal-check-status').textContent = 'Bevestiging vragen…';
  try {
    const result = await window.posLiveSetup.terminalCheck();
    if (!result.ok) throw new Error(result.error);
    const messages = {
      cancelled: 'Verbindingstest geannuleerd; er is geen verzoek verstuurd.',
      reachable: 'Lokaal antwoord ontvangen; de identiteit van de pinautomaat is niet geverifieerd.',
      busy: 'Lokaal antwoord ontvangen: apparaat meldt bezet. De identiteit is niet geverifieerd.',
    };
    if (!Object.hasOwn(messages, result.value?.state)) throw new Error('Ongeldig antwoord op de verbindingstest.');
    $('terminal-check-status').textContent = messages[result.value.state];
  } catch (error) {
    $('terminal-check-status').textContent = error.message || 'De lokale verbinding is niet bevestigd.';
  } finally {
    terminalBusy = false;
    updateTerminalCheck();
    for (const id of ['terminal-address', 'terminal-port', 'terminal-name', 'terminal-save']) $(id).disabled = false;
  }
});

function clearRecovery() {
  recoveryVersion++;
  $('recovery-results').hidden = true;
  $('recovery-summary').textContent = '';
  $('recovery-list').replaceChildren();
}

function showCloudStatus(label, indicator) {
  for (const id of ['cloud-summary', 'cloud-info', 'side-status']) {
    $(id).textContent = label;
    $(id).dataset.state = indicator;
  }
}

async function refresh() {
  const request = ++statusRequest;
  try {
    const result = await window.posLiveSetup.status();
    if (request !== statusRequest) return false;
    if (!result.ok) throw new Error(result.error);
    const state = result.value;
    if (!state || typeof state.registered !== 'boolean'
        || !['absent', 'ready', 'incomplete', 'unreadable'].includes(state.registrationState)
        || (state.registered !== (state.registrationState !== 'absent'))) {
      throw new Error('Ongeldige registratiestatus.');
    }
    const ready = state.registrationState === 'ready';
    const canRelease = ready || state.registrationState === 'incomplete';
    const presence = state.presencePhase;
    const presenceKnown = ['stopped', 'starting', 'connected', 'error'].includes(presence);
    $('presence-status').textContent = presence === 'connected'
      ? state.presenceFresh === true ? 'Cloudverbinding actief; geen betaalopdrachten beschikbaar.' : 'Cloudverbinding niet recent bevestigd; wacht op de controle.'
      : presence === 'starting' ? 'Cloudverbinding starten…'
        : presence === 'stopped' ? 'Cloudverbinding gestopt.'
          : presence === 'error' ? 'Cloudverbinding gestopt na een fout. Controleer de registratie en start zo nodig opnieuw.'
            : 'Cloudstatus onbekend.';
    $('presence-start').disabled = busy || state.busy || !ready || !presenceKnown
      || presence === 'starting' || presence === 'connected';
    $('presence-stop').disabled = busy || state.busy || !presenceKnown || presence !== 'connected';
    $('status').textContent = state.busy ? 'Bezig…'
      : state.registrationState === 'absent' ? 'Nog niet gekoppeld'
        : state.registrationState === 'incomplete' ? 'Koppeling niet afgerond. Trek de connector eerst in via SuriRent voordat je opnieuw koppelt.'
          : state.registrationState === 'unreadable' ? 'Lokale registratie niet leesbaar. Controleer deze en koppel niet opnieuw zonder intrekking.'
            : state.connectionChecked ? 'Laatste controle bevestigd; huidige verbinding kan gewijzigd zijn'
              : 'Lokale registratie aanwezig; cloudverbinding niet gecontroleerd';
    if (ready && presence === 'connected' && state.presenceFresh === true) showCloudStatus('Verbonden', 'connected');
    else if (ready && presence === 'connected') showCloudStatus('Storing', 'warning');
    else if (presence === 'starting' && ready) showCloudStatus('Verbinden…', 'warning');
    else if (state.registrationState === 'absent' || (ready && presence === 'stopped')) {
      showCloudStatus('Niet verbonden', 'disconnected');
    } else if (presence === 'error' || ['incomplete', 'unreadable'].includes(state.registrationState)) {
      showCloudStatus('Storing', 'warning');
    } else showCloudStatus('Status onbekend', 'warning');
    $('enroll').disabled = busy || state.busy || state.registered;
    for (const id of ['check', 'recovery-candidates']) $(id).disabled = busy || state.busy || !ready;
    for (const id of ['release', 'show-identity']) $(id).disabled = busy || state.busy || !canRelease;
    if (!ready) clearRecovery();
    if (state.error) $('error').textContent = state.error;
    return true;
  } catch {
    if (request !== statusRequest) return false;
    $('status').textContent = 'Status niet beschikbaar';
    showCloudStatus('Status onbekend', 'warning');
    $('error').textContent = 'Controleer de lokale connector.';
    for (const id of ['enroll', 'check', 'release', 'show-identity', 'recovery-candidates',
      'presence-start', 'presence-stop']) $(id).disabled = true;
    $('presence-status').textContent = 'Cloudstatus onbekend.';
    clearRecovery();
    return false;
  }
}

async function run(action) {
  if (busy) return;
  busy = true;
  $('error').textContent = '';
  if (!await refresh()) {
    busy = false;
    return;
  }
  let result;
  try {
    result = await action();
    if (!result.ok) throw new Error(result.error);
  } catch (error) {
    $('error').textContent = error.message || 'Actie niet bevestigd.';
  } finally {
    busy = false;
    if (!await refresh()) result = undefined;
  }
  return result?.ok ? result : undefined;
}

$('enroll').addEventListener('click', () => {
  clearRecovery();
  const id = $('id').value.trim();
  const token = $('token').value.trim();
  $('token').value = '';
  run(() => window.posLiveSetup.enroll(id, token));
});
$('check').addEventListener('click', () => run(() => window.posLiveSetup.checkConnection()));
$('presence-start').addEventListener('click', () => run(() => window.posLiveSetup.startPresence()));
$('presence-stop').addEventListener('click', () => run(() => window.posLiveSetup.stopPresence()));
$('recovery-candidates').addEventListener('click', () => {
  clearRecovery();
  const version = recoveryVersion;
  run(() => window.posLiveSetup.recoveryCandidates()).then(result => {
    if (result && version === recoveryVersion) {
      const { operations, truncated } = result.value;
      $('recovery-summary').textContent = truncated
        ? 'Maximaal 50 opdrachten getoond; de lijst is onvolledig.'
        : operations.length ? `${operations.length} opdracht(en) gevonden in deze momentopname.`
          : 'Geen opdrachten gevonden in deze momentopname; dit bewijst niet dat betalen veilig is.';
      $('recovery-list').replaceChildren(...operations.map(operation => {
        const item = document.createElement('li');
        const label = document.createElement('span');
        const button = document.createElement('button');
        const comparison = document.createElement('p');
        const reportButton = document.createElement('button');
        const reportStatus = document.createElement('p');
        const followUpButton = document.createElement('button');
        const followUpStatus = document.createElement('p');
        const pendingButton = document.createElement('button');
        const pendingStatus = document.createElement('p');
        let reportAttempted = false;
        let followUpAttempted = false;
        let pendingFailed = false;
        let selectedOutcome;
        let selectedFollowUp;
        const identity = {
          company_id: operation.company_id, connector_id: operation.connector_id,
          obligation_kind: operation.obligation_kind, obligation_id: operation.obligation_id,
          transaction_id: operation.transaction_id,
        };
        const state = operation.state === 'review' ? 'Vereist controle' : 'Uitgegeven; uitkomst onbekend';
        label.textContent = `${operation.obligation_kind}: ${operation.obligation_id} · Transactie: ${operation.transaction_id} · ${state}`;
        button.type = 'button';
        button.className = 'btn recovery-check';
        button.textContent = 'Vergelijk lokale registratie';
        comparison.className = 'hint';
        comparison.setAttribute('role', 'status');
        reportButton.type = 'button';
        reportButton.className = 'btn';
        reportButton.textContent = 'Geef ongeverifieerde melding door';
        reportButton.hidden = true;
        reportButton.disabled = true;
        selectedOutcome = undefined;
        reportStatus.className = 'hint';
        reportStatus.setAttribute('role', 'status');
        followUpButton.type = 'button';
        followUpButton.className = 'btn';
        followUpButton.textContent = 'Geef opgeslagen vervolgmelding door';
        followUpButton.hidden = true;
        followUpButton.disabled = true;
        followUpStatus.className = 'hint';
        followUpStatus.setAttribute('role', 'status');
        pendingButton.type = 'button';
        pendingButton.className = 'btn';
        pendingButton.textContent = 'Controleer lopende transactie op pinautomaat';
        pendingButton.hidden = true;
        pendingButton.disabled = true;
        pendingStatus.className = 'hint';
        pendingStatus.setAttribute('role', 'status');
        button.addEventListener('click', () => {
          if (busy || version !== recoveryVersion) return;
          button.disabled = true;
          reportButton.hidden = true;
          reportButton.disabled = true;
          followUpButton.hidden = true;
          followUpButton.disabled = true;
          pendingButton.hidden = true;
          pendingButton.disabled = true;
          if (!reportAttempted) reportStatus.textContent = '';
          comparison.textContent = 'Lokale registratie vergelijken…';
          run(() => window.posLiveSetup.inspectLocalRecovery(identity)).then(checked => {
            if (version !== recoveryVersion) return;
            button.disabled = false;
            const outcomeMessages = {
              not_recorded: 'Er is geen terminalmelding lokaal vastgelegd; dit zegt niet of er is betaald.',
              unverified_terminal_success: 'Het eerste terminalantwoord meldde succes, maar dit is niet geverifieerd.',
              unverified_terminal_pending: 'Het eerste terminalantwoord meldde een lopende transactie; de huidige uitkomst is onbekend.',
              review: 'Het eerste terminalantwoord vereist controle.',
            };
            const value = checked?.value;
            if (value?.localRegistration === 'matches' && value.transactionId === operation.transaction_id
                && Number.isSafeInteger(value.amountCents) && value.amountCents > 0
                && ['SRD', 'EUR', 'USD'].includes(value.currency)
                && (value.localOutcome === undefined || Object.hasOwn(outcomeMessages, value.localOutcome))
                && (value.localReportConfirmation === undefined
                  || ['confirmed', 'unconfirmed'].includes(value.localReportConfirmation))
                && (value.localReportConfirmation !== 'confirmed' || value.localReportAttempt === 'attempted')
                && (value.localFollowUp === undefined
                  || (value.localOutcome === 'unverified_terminal_pending' && value.localReportConfirmation === 'confirmed'
                    && ['unverified_terminal_success', 'review'].includes(value.localFollowUp?.outcome)
                    && ['attempted', 'not_attempted'].includes(value.localFollowUp?.attempt)
                    && ['confirmed', 'unconfirmed'].includes(value.localFollowUp?.confirmation)
                    && (value.localFollowUp.confirmation !== 'confirmed' || value.localFollowUp.attempt === 'attempted')))) {
              const whole = Math.floor(value.amountCents / 100).toLocaleString('nl-NL');
              const fraction = String(value.amountCents % 100).padStart(2, '0');
              comparison.textContent = `Lokale registratie komt overeen. Opdrachtbedrag: ${value.currency} ${whole},${fraction}. `
                + (value.localOutcome === undefined
                  ? 'Dit is geen betaalbewijs en bevestigt geen terminalresultaat.'
                  : `${outcomeMessages[value.localOutcome]} Dit is geen betaalbewijs.`);
              if (value.localReportAttempt === 'attempted' && value.localReportConfirmation === 'confirmed') {
                reportStatus.textContent = 'SuriRent bevestigde eerder de ontvangst van deze melding. Dit is geen actuele betaalstatus of betaalbewijs; controleer handmatig.';
              } else if (value.localReportAttempt === 'attempted') {
                reportStatus.textContent = 'Deze melding is al geprobeerd. Controleer de bestaande betaalstatus handmatig; probeer niet opnieuw.';
              } else if (value.localReportAttempt !== 'not_attempted') {
                reportStatus.textContent = 'De lokale verzendstatus is onbekend. Controleer handmatig; probeer niet opnieuw.';
              }
              if (value.localFollowUp) {
                comparison.textContent += value.localFollowUp.outcome === 'unverified_terminal_success'
                  ? ' Een latere terminalstatus meldde succes; ook dit is niet geverifieerd.'
                  : ' Een latere terminalstatus vereist controle.';
                reportStatus.textContent = value.localFollowUp.confirmation === 'confirmed'
                  ? 'SuriRent bevestigde de ontvangst van de latere melding. Dit is geen betaalbewijs; controleer de betaling handmatig.'
                  : 'De latere melding is niet bevestigd. Controleer de betaling handmatig; start geen nieuwe betaling.';
                if (!followUpAttempted && operation.state === 'dispatched'
                    && value.localFollowUp.attempt === 'not_attempted'
                    && value.localFollowUp.confirmation === 'unconfirmed') {
                  selectedFollowUp = value.localFollowUp.outcome;
                  followUpButton.hidden = false;
                  followUpButton.disabled = false;
                }
              }
              if (!pendingFailed && operation.state === 'dispatched'
                  && value.localOutcome === 'unverified_terminal_pending'
                  && value.localReportAttempt === 'attempted' && value.localReportConfirmation === 'confirmed'
                  && value.localFollowUp === undefined) {
                pendingButton.hidden = false;
                pendingButton.disabled = false;
              }
              if (!reportAttempted && value.localReportAttempt === 'not_attempted'
                  && value.localOutcome !== undefined && value.localOutcome !== 'not_recorded') {
                selectedOutcome = value.localOutcome;
                reportButton.hidden = false;
                reportButton.disabled = false;
              }
            } else {
              comparison.textContent = 'Vergelijking niet bevestigd. Controleer handmatig; start geen nieuwe betaling.';
            }
          });
        });
        reportButton.addEventListener('click', () => {
          if (busy || version !== recoveryVersion || reportButton.disabled) return;
          reportButton.disabled = true;
          reportStatus.textContent = 'Bevestiging vragen…';
          run(() => window.posLiveSetup.reportLocalRecovery(identity, selectedOutcome)).then(result => {
            if (version !== recoveryVersion) return;
            if (result?.value?.status === 'cancelled') {
              reportButton.disabled = false;
              reportStatus.textContent = 'Doorgifte geannuleerd.';
            } else if (result?.value?.transactionId === operation.transaction_id
                && result.value.report === selectedOutcome) {
              reportAttempted = true;
              reportStatus.textContent = 'Ongeverifieerde melding doorgegeven. Dit is geen betaalbewijs; controleer de betaling handmatig.';
            } else {
              reportAttempted = true;
              reportStatus.textContent = 'Doorgifte niet bevestigd. Controleer handmatig; probeer niet opnieuw en start geen nieuwe betaling.';
            }
          });
        });
        followUpButton.addEventListener('click', () => {
          if (busy || version !== recoveryVersion || followUpButton.disabled) return;
          followUpButton.disabled = true;
          followUpStatus.textContent = 'Bevestiging vragen…';
          run(() => window.posLiveSetup.reportLocalFollowUp(identity, selectedFollowUp)).then(result => {
            if (version !== recoveryVersion) return;
            if (result?.value?.status === 'cancelled') {
              followUpButton.disabled = false;
              followUpStatus.textContent = 'Doorgifte geannuleerd.';
            } else if (result?.value?.transactionId === operation.transaction_id
                && result.value.report === selectedFollowUp) {
              followUpAttempted = true;
              reportStatus.textContent = '';
              followUpStatus.textContent = 'Ongeverifieerde vervolgmelding doorgegeven. Dit is geen betaalbewijs; controleer de betaling handmatig.';
            } else {
              followUpAttempted = true;
              followUpStatus.textContent = 'Doorgifte niet bevestigd. Controleer handmatig; probeer niet opnieuw en start geen nieuwe betaling.';
            }
          });
        });
        pendingButton.addEventListener('click', () => {
          if (busy || version !== recoveryVersion || pendingButton.disabled) return;
          pendingButton.disabled = true;
          pendingStatus.textContent = 'Bevestiging vragen…';
          run(() => window.posLiveSetup.checkPendingStatus(identity)).then(result => {
            if (version !== recoveryVersion) return;
            if (result?.value?.status === 'cancelled') {
              pendingButton.disabled = false;
              pendingStatus.textContent = 'Controle geannuleerd; geen verzoek aan de pinautomaat verstuurd.';
            } else if (result?.value?.transactionId === operation.transaction_id
                && result.value.report === 'unverified_terminal_pending') {
              pendingButton.disabled = false;
              pendingStatus.textContent = 'De pinautomaat meldt nog een lopende transactie. Dit antwoord is niet geverifieerd en geen betaalbewijs.';
            } else if (result?.value?.transactionId === operation.transaction_id
                && ['unverified_terminal_success', 'review'].includes(result.value.report)) {
              pendingButton.hidden = true;
              pendingStatus.textContent = 'Vervolgstatus lokaal opgeslagen, maar niet geverifieerd en geen betaalbewijs. Vergelijk de lokale registratie opnieuw om deze melding te bekijken.';
            } else {
              pendingFailed = true;
              pendingStatus.textContent = 'Status niet bevestigd. Controleer handmatig en start geen nieuwe betaling.';
            }
          });
        });
        item.append(label, button, comparison, reportButton, reportStatus, followUpButton, followUpStatus,
          pendingButton, pendingStatus);
        return item;
      }));
      $('recovery-results').hidden = false;
    }
  });
});
$('show-identity').addEventListener('click', () => run(async () => {
  $('local-identity').textContent = '';
  const result = await window.posLiveSetup.identity();
  if (result.ok) {
    $('local-identity').textContent = `Lokale connector-ID: ${result.value.id}${result.value.incomplete ? ' (koppeling niet afgerond)' : ''}`;
    $('release-id').value = result.value.id;
  }
  return result;
}));
$('release').addEventListener('click', () => {
  clearRecovery();
  const id = $('release-id').value.trim();
  const token = $('release-code').value.trim();
  $('release-code').value = '';
  run(async () => {
    const result = await window.posLiveSetup.release(id, token);
    if (result.ok) $('local-identity').textContent = '';
    return result;
  });
});
loadTerminalSettings();
refresh();
setInterval(() => { if (!busy) return refresh(); }, 2000);
