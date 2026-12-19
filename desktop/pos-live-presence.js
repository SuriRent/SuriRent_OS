'use strict';

function createLivePresence({ registration, intervalMs = 20000, setTimer = setTimeout, clearTimer = clearTimeout,
                              now = Date.now }) {
  if (!registration || typeof registration.localIdentity !== 'function'
      || typeof registration.heartbeat !== 'function'
      || !Number.isInteger(intervalMs) || intervalMs < 1000 || intervalMs > 20000
      || typeof setTimer !== 'function' || typeof clearTimer !== 'function' || typeof now !== 'function') {
    throw new Error('De connectorverbinding is niet beschikbaar.');
  }
  let phase = 'stopped';
  let generation = 0;
  let timer;
  let inFlight;
  let connectorId;
  let lastConfirmed;

  function schedule(current) {
    if (generation !== current || phase !== 'connected') return;
    timer = setTimer(() => {
      timer = undefined;
      const task = heartbeat(current);
      inFlight = task;
      task.catch(error => {
        console.error('De connector-cloudverbinding is gestopt:', error.message);
      }).finally(() => { if (inFlight === task) inFlight = undefined; });
    }, intervalMs);
  }

  async function heartbeat(current) {
    try {
      const identity = await registration.localIdentity();
      if (!identity || identity.incomplete !== false || identity.id !== connectorId) {
        throw new Error('De lokale connectorregistratie is gewijzigd.');
      }
      if (current !== generation) return;
      const result = await registration.heartbeat(connectorId);
      if (current !== generation) return;
      if (!result || result.status !== 'connected' || result.id !== connectorId) {
        throw new Error('De cloudverbinding is niet bevestigd.');
      }
      lastConfirmed = now();
      phase = 'connected';
      schedule(current);
    } catch (error) {
      if (current === generation) {
        phase = 'error';
        connectorId = undefined;
        lastConfirmed = undefined;
      }
      throw error;
    }
  }

  async function start() {
    if (phase === 'starting' || phase === 'connected' || inFlight) {
      throw new Error('De connectorverbinding is al actief of wordt afgesloten.');
    }
    phase = 'starting';
    const current = ++generation;
    const task = (async () => {
      try {
        const identity = await registration.localIdentity();
        if (!identity || identity.incomplete !== false || typeof identity.id !== 'string' || !identity.id) {
          throw new Error('De lokale connectorregistratie is niet beschikbaar.');
        }
        if (current !== generation) return;
        connectorId = identity.id;
        await heartbeat(current);
      } catch (error) {
        if (current === generation) phase = 'error';
        throw error;
      }
    })();
    inFlight = task;
    try { await task; }
    finally { if (inFlight === task) inFlight = undefined; }
    return { phase };
  }

  async function stop() {
    generation++;
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
    phase = 'stopped';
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
