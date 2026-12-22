'use strict';

function createLivePaymentProcessor({ registration, presence, executePayment, intervalMs = 5000,
                                      setTimer = setTimeout, clearTimer = clearTimeout }) {
  if (!registration || typeof registration.localIdentity !== 'function'
      || typeof registration.nextAuthorization !== 'function'
      || !presence || typeof presence.status !== 'function' || typeof presence.matchesIdentity !== 'function'
      || typeof executePayment !== 'function' || !Number.isInteger(intervalMs)
      || intervalMs < 1000 || intervalMs > 20000
      || typeof setTimer !== 'function' || typeof clearTimer !== 'function') {
    throw new Error('De verwerking van betaalopdrachten is niet beschikbaar.');
  }
  let phase = 'stopped';
  let generation = 0;
  let timer;
  let inFlight;
  let connectorId;

  function schedule(current) {
    if (current !== generation || phase !== 'waiting') return;
    timer = setTimer(() => {
      timer = undefined;
      const task = poll(current);
      inFlight = task;
      task.catch(error => {
        console.error('De POS-opdrachtverwerking is gestopt:', error.message);
      }).finally(() => { if (inFlight === task) inFlight = undefined; });
    }, intervalMs);
  }

  async function poll(current) {
    try {
      const identity = await registration.localIdentity();
      if (!identity || identity.incomplete !== false || identity.id !== connectorId
          || presence.status().phase !== 'connected' || !presence.matchesIdentity(connectorId)) {
        throw new Error('De connectorverbinding is gewijzigd.');
      }
      if (current !== generation) return;
      const result = await registration.nextAuthorization();
      if (current !== generation) return;
      if (!result || typeof result.blocked !== 'boolean'
          || !Object.hasOwn(result, 'operation') || (result.blocked && result.operation !== null)) {
        throw new Error('De betaalwachtrij is niet bevestigd.');
      }
      if (result.blocked) {
        phase = 'review';
        return;
      }
      if (result.operation === null) {
        phase = 'waiting';
        schedule(current);
        return;
      }
      const expiry = Date.parse(result.operation.authorization_expires_at);
      if (presence.status().phase !== 'connected' || !presence.matchesIdentity(connectorId)
          || result.operation.connector_id !== connectorId
          || !Number.isFinite(expiry) || expiry <= Date.now()) {
        throw new Error('De connectorverbinding of betaalautorisatie vereist controle.');
      }
      phase = 'processing';
      await executePayment(result.operation);
      if (current === generation) phase = 'review';
    } catch (error) {
      if (current === generation) phase = 'error';
      throw error;
    }
  }

  async function start() {
    if (phase !== 'stopped' || inFlight) throw new Error('De opdrachtverwerking is al actief of vereist controle.');
    phase = 'starting';
    const current = ++generation;
    const task = (async () => {
      const identity = await registration.localIdentity();
      if (!identity || identity.incomplete !== false || typeof identity.id !== 'string'
          || presence.status().phase !== 'connected' || !presence.matchesIdentity(identity.id)) {
        throw new Error('Start eerst de cloudverbinding van deze connector.');
      }
      if (current !== generation) return;
      connectorId = identity.id;
      phase = 'waiting';
      schedule(current);
    })();
    inFlight = task;
    try { await task; }
    catch (error) {
      if (current === generation) phase = 'error';
      throw error;
    } finally { if (inFlight === task) inFlight = undefined; }
    return { phase };
  }

  async function stop() {
    generation++;
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
    phase = inFlight ? 'stopping' : 'stopped';
    if (inFlight) {
      try { await inFlight; }
      catch (error) { console.error('De lopende POS-opdracht vereist controle:', error.message); }
    }
    connectorId = undefined;
    phase = 'stopped';
  }

  return Object.freeze({ start, stop, status: () => ({ phase }) });
}

module.exports = { createLivePaymentProcessor };
