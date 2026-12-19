'use strict';

function createLiveSetupController({ registration, credentialExists, recoveryInspector, recoveryReporter,
                                     followUpReporter, pendingStatusChecker, confirmRecoveryReport,
                                     confirmFollowUpReport, confirmPendingStatus, presence }) {
  let operation;
  let closing = false;
  let lastError = '';
  let connectionChecked = false;
  let checkedId;

  async function status() {
    let registered;
    try {
      registered = await credentialExists();
    } catch (error) {
      if (presence && presence.status().phase === 'connected') await presence.stop();
      throw error;
    }
    let registrationState = 'absent';
    let identity;
    if (registered) {
      try {
        identity = await registration.localIdentity();
        if (!identity || typeof identity.id !== 'string' || !identity.id
            || typeof identity.incomplete !== 'boolean') throw new Error('Ongeldige registratiestatus.');
        registrationState = identity.incomplete ? 'incomplete' : 'ready';
        if (checkedId !== identity.id) connectionChecked = false;
      } catch {
        registrationState = 'unreadable';
      }
    }
    if (registrationState !== 'ready') connectionChecked = false;
    if (presence && presence.status().phase === 'connected'
        && (registrationState !== 'ready' || !presence.matchesIdentity(identity?.id))) {
      await presence.stop();
    }
    return { registered, registrationState, busy: Boolean(operation), error: lastError, connectionChecked,
      presencePhase: presence?.status().phase || 'stopped', presenceFresh: presence?.isFresh?.() === true };
  }

  function exclusive(action, failure) {
    if (closing || operation) throw new Error('De productieconnector is bezig of wordt afgesloten.');
    const task = Promise.resolve().then(async () => {
      lastError = '';
      try {
        return await action();
      } catch (error) {
        connectionChecked = false;
        checkedId = undefined;
        lastError = failure;
        throw error;
      }
    });
    operation = task;
    return task.finally(() => { if (operation === task) operation = null; });
  }

  function enroll(id, token) {
    return exclusive(async () => {
      connectionChecked = false;
      checkedId = undefined;
      return registration.enroll(id, token);
    }, 'Koppeling niet bevestigd. Trek deze in SuriRent in voordat u opnieuw koppelt.');
  }

  function checkConnection() {
    return exclusive(async () => {
      connectionChecked = false;
      checkedId = undefined;
      const result = await registration.heartbeat();
      connectionChecked = true;
      checkedId = result.id;
      return result;
    }, 'Verbinding niet bevestigd. Controleer de registratie en probeer zo nodig later opnieuw.');
  }

  function startPresence() {
    return exclusive(() => {
      if (!presence) throw new Error('De connectorverbinding is niet beschikbaar.');
      return presence.start();
    }, 'Cloudverbinding niet gestart. Controleer de registratie en verbinding.');
  }

  function stopPresence() {
    return exclusive(() => {
      if (!presence) throw new Error('De connectorverbinding is niet beschikbaar.');
      return presence.stop();
    }, 'Cloudverbinding niet gestopt. Controleer de connector.');
  }

  function identity() {
    return exclusive(() => registration.localIdentity(), 'De lokale connector-ID kon niet worden vastgesteld.');
  }

  function recoveryCandidates() {
    return exclusive(
      () => registration.listRecoveryCandidates(),
      'Herstelopdrachten niet beschikbaar. Controleer handmatig en start geen nieuwe betaling.',
    );
  }

  function inspectLocalRecovery(identity) {
    return exclusive(
      () => recoveryInspector.inspect(identity),
      'Lokale vergelijking niet bevestigd. Controleer handmatig en start geen nieuwe betaling.',
    );
  }

  function reportLocalRecovery(identity, expectedOutcome) {
    return exclusive(async () => {
      if (!await confirmRecoveryReport(identity, expectedOutcome)) return { status: 'cancelled' };
      return recoveryReporter.report(identity, expectedOutcome);
    }, 'Herstelmelding niet bevestigd. Controleer handmatig en start geen nieuwe betaling.');
  }

  function reportLocalFollowUp(identity, expectedOutcome) {
    return exclusive(async () => {
      if (!await confirmFollowUpReport(identity, expectedOutcome)) return { status: 'cancelled' };
      return followUpReporter.report(identity, expectedOutcome);
    }, 'Vervolgmelding niet bevestigd. Controleer handmatig en start geen nieuwe betaling.');
  }

  function checkPendingStatus(identity) {
    return exclusive(async () => {
      const settings = await confirmPendingStatus(identity);
      if (!settings) return { status: 'cancelled' };
      return pendingStatusChecker.check(identity, settings);
    }, 'Terminalstatus niet bevestigd. Controleer handmatig en start geen nieuwe betaling.');
  }

  function release(id, token) {
    return exclusive(async () => {
      if (presence) await presence.stop();
      connectionChecked = false;
      checkedId = undefined;
      return registration.releaseLocal(id, token);
    }, 'Ontkoppeling niet bevestigd. Controleer de intrekking en vraag zo nodig een nieuwe code aan.');
  }

  async function close() {
    closing = true;
    if (operation) {
      try { await operation; }
      catch (error) { console.error('De lopende connectoractie is niet bevestigd:', error.message); }
    }
    if (presence) await presence.stop();
  }

  return { status, enroll, checkConnection, startPresence, stopPresence, identity, recoveryCandidates,
    inspectLocalRecovery, reportLocalRecovery, reportLocalFollowUp, checkPendingStatus, release, close };
}

module.exports = { createLiveSetupController };
