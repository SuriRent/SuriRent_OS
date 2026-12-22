'use strict';

function createLivePresence({ registration, intervalMs = 20000, setTimer = setTimeout, clearTimer = clearTimeout,
                              now = Date.now, onDisconnect = () => {}, onDiagnostic = () => {} }) {
  if (!registration || typeof registration.localIdentity !== 'function'
      || typeof registration.heartbeat !== 'function'
      || !Number.isInteger(intervalMs) || intervalMs < 1000 || intervalMs > 20000
      || typeof setTimer !== 'function' || typeof clearTimer !== 'function' || typeof now !== 'function'
      || typeof onDisconnect !== 'function' || typeof onDiagnostic !== 'function') {
    throw new Error('De connectorverbinding is niet beschikbaar.');
  }
  let phase = 'stopped';
  let generation = 0;
  let timer;
  let inFlight;
  let connectorId;
  let lastConfirmed;
  let failures = 0;

  function diagnose(entry) {
    try { onDiagnostic(entry); }
    catch { console.error('De lokale clouddiagnose kon niet worden opgeslagen.'); }
  }

  function schedule(current, delay = intervalMs) {
    if (generation !== current || !['connected', 'reconnecting'].includes(phase)) return;
    const scheduledAt = now();
    timer = setTimer(() => {
      timer = undefined;
      const delayMs = now() - scheduledAt - delay;
      if (delayMs > 5000) diagnose({ event: 'timer_delayed', delayMs });
      const task = heartbeat(current);
      inFlight = task;
      task.catch(error => {
        console.error('De connector-cloudcontrole is mislukt:', error.message);
      }).finally(() => { if (inFlight === task) inFlight = undefined; });
    }, delay);
  }

  async function heartbeat(current) {
    let stage = 'identity';
    try {
      const identity = await registration.localIdentity();
      if (!identity || identity.incomplete !== false || identity.id !== connectorId) {
        throw new Error('De lokale connectorregistratie is gewijzigd.');
      }
      if (current !== generation) return;
      stage = 'cloud';
      const result = await registration.heartbeat(connectorId);
      if (current !== generation) return;
      stage = 'response';
      if (!result || result.status !== 'connected' || result.id !== connectorId) {
        throw new Error('De cloudverbinding is niet bevestigd.');
      }
      if (phase === 'reconnecting') diagnose({ event: 'recovered' });
      lastConfirmed = now();
      failures = 0;
      phase = 'connected';
      schedule(current);
    } catch (error) {
      if (current === generation) {
        const wasConnected = phase === 'connected';
        const retryable = error?.code === 'POS_CLOUD_TEMPORARY';
        diagnose({ event: 'failed', stage, error });
        phase = retryable ? 'reconnecting' : 'error';
        lastConfirmed = undefined;
        if (wasConnected) {
          try { onDisconnect(); }
          catch (callbackError) { console.error('Stoppen van betaalverwerking mislukt:', callbackError.message); }
        }
        if (retryable) {
          failures++;
          schedule(current, Math.min(intervalMs * (2 ** Math.min(failures - 1, 2)), 60000));
        } else {
          connectorId = undefined;
        }
      }
      throw error;
    }
  }

  async function start() {
    if (phase === 'starting' || phase === 'connected' || phase === 'reconnecting' || inFlight) {
      throw new Error('De connectorverbinding is al actief of wordt afgesloten.');
    }
    phase = 'starting';
    diagnose({ event: 'started' });
    const current = ++generation;
    const task = (async () => {
      let heartbeatStarted = false;
      try {
        const identity = await registration.localIdentity();
        if (!identity || identity.incomplete !== false || typeof identity.id !== 'string' || !identity.id) {
          throw new Error('De lokale connectorregistratie is niet beschikbaar.');
        }
        if (current !== generation) return;
        connectorId = identity.id;
        heartbeatStarted = true;
        await heartbeat(current);
      } catch (error) {
        if (current === generation && !heartbeatStarted) diagnose({ event: 'failed', stage: 'identity', error });
        if (current === generation && phase !== 'reconnecting') phase = 'error';
        if (current === generation && phase === 'reconnecting') return;
        throw error;
      }
    })();
    inFlight = task;
    try { await task; }
    finally { if (inFlight === task) inFlight = undefined; }
    return { phase };
  }

  async function stop() {
    if (phase !== 'stopped') diagnose({ event: 'stopped' });
    generation++;
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
    phase = 'stopped';
    failures = 0;
    connectorId = undefined;
    lastConfirmed = undefined;
    if (inFlight) {
      try { await inFlight; }
      catch (error) { console.error('De lopende cloudcontrole is niet bevestigd:', error.message); }
    }
  }

  return {
    start, stop, status: () => ({ phase }),
    isFresh: () => {
      if (phase !== 'connected' || lastConfirmed === undefined) return false;
      const age = now() - lastConfirmed;
      return age >= 0 && age <= intervalMs + 10000;
    },
    matchesIdentity: id => connectorId === id,
  };
}

module.exports = { createLivePresence };
