'use strict';

function createLiveSetupController({ registration, credentialExists, recoveryInspector, recoveryReporter,
                                     followUpReporter, pendingStatusChecker, confirmRecoveryReport,
                                     confirmFollowUpReport, confirmPendingStatus, presence, paymentProcessor,
                                     confirmPaymentProcessing, pairTerminal }) {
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
      if (paymentProcessor) await paymentProcessor.stop();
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
      if (paymentProcessor) await paymentProcessor.stop();
      await presence.stop();
    }
    return { registered, registrationState, busy: Boolean(operation), error: lastError, connectionChecked,
      presencePhase: presence?.status().phase || 'stopped', presenceFresh: presence?.isFresh?.() === true,
      paymentPhase: paymentProcessor?.status().phase || 'stopped' };
  }

  function exclusive(action, failure, allowProcessing = false) {
    if (closing || operation || (!allowProcessing && paymentProcessingActive())) {
      throw new Error('De productieconnector is bezig of wordt afgesloten.');
    }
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
    return exclusive(async () => {
      if (!presence) throw new Error('De connectorverbinding is niet beschikbaar.');
      if (paymentProcessor) await paymentProcessor.stop();
      return presence.stop();
    }, 'Cloudverbinding niet gestopt. Controleer de connector.', true);
  }

  function startPaymentProcessing() {
    return exclusive(async () => {
      if (!paymentProcessor || typeof confirmPaymentProcessing !== 'function') {
        throw new Error('De verwerking van betaalopdrachten is niet beschikbaar.');
      }
      if (!await confirmPaymentProcessing()) return { phase: 'cancelled' };
      return paymentProcessor.start();
    }, 'Betaalopdrachten niet gestart. Controleer de connector en de eerdere betaalstatus.');
  }

  function stopPaymentProcessing() {
    return exclusive(async () => {
      if (!paymentProcessor) throw new Error('De verwerking van betaalopdrachten is niet beschikbaar.');
      await paymentProcessor.stop();
      return paymentProcessor.status();
    }, 'Betaalopdrachten niet gestopt. Controleer de bestaande betaling.', true);
  }

  function paymentProcessingActive() {
    return paymentProcessor && ['starting', 'waiting', 'processing', 'stopping'].includes(paymentProcessor.status().phase);
  }

  function terminalPair(pairingCode, replaceExisting = false) {
    return exclusive(() => {
      if (typeof pairTerminal !== 'function') throw new Error('Terminalkoppeling niet beschikbaar.');
      if (typeof replaceExisting !== 'boolean') throw new Error('Ongeldige herstelactie.');
      return pairTerminal(pairingCode, replaceExisting);
    }, 'Terminalkoppeling niet bevestigd. Controleer handmatig en koppel niet opnieuw.');
  }

  function terminalAction(action) {
    return exclusive(action, 'De terminalactie is niet bevestigd. Controleer de instellingen.');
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

  function preparedInvoices(after) {
    return exclusive(
      () => registration.listPreparedInvoices(after),
      'POS-voorbereidingen niet beschikbaar. Start geen betaling.',
    );
  }

  function inspectLocalRecovery(identity) {
    return exclusive(
      () => recoveryInspector.inspect(identity),
      'Lokale vergelijking niet bevestigd. Controleer handmatig en start geen nieuwe betaling.',
    );
  }

  function inspectPreparedInvoice(identity) {
    return exclusive(
      () => recoveryInspector.inspectPreparedInvoice(identity),
      'Lokale blokkade niet gecontroleerd. Controleer handmatig en start geen betaling.',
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
      if (paymentProcessor) await paymentProcessor.stop();
      if (presence) await presence.stop();
      connectionChecked = false;
      checkedId = undefined;
      return registration.releaseLocal(id, token);
    }, 'Ontkoppeling niet bevestigd. Controleer de intrekking en vraag zo nodig een nieuwe code aan.', true);
  }

  async function close() {
    closing = true;
    if (operation) {
      try { await operation; }
      catch (error) { console.error('De lopende connectoractie is niet bevestigd:', error.message); }
    }
    if (paymentProcessor) await paymentProcessor.stop();
    if (presence) await presence.stop();
  }

  return { status, enroll, checkConnection, startPresence, stopPresence, identity, recoveryCandidates,
    startPaymentProcessing, stopPaymentProcessing, paymentProcessingActive, terminalPair, terminalAction,
    preparedInvoices, inspectPreparedInvoice, inspectLocalRecovery, reportLocalRecovery, reportLocalFollowUp, checkPendingStatus, release, close };
}

module.exports = { createLiveSetupController };
