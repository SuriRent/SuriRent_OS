'use strict';

const { createSimulationService } = require('./pos-simulation-service');

function createSimulationController({ registration, credentialExists, serviceFactory = createSimulationService }) {
  let service;
  let running;
  let operation;
  let closing = false;
  let lastError = '';

  async function status() {
    const registered = await credentialExists();
    return {
      registered,
      phase: operation ? 'busy' : service?.status().phase || (registered ? 'registered' : 'unregistered'),
      error: lastError,
    };
  }

  function exclusive(action) {
    if (closing || operation) throw new Error('De proefconnector is bezig of wordt afgesloten.');
    const task = Promise.resolve().then(action);
    operation = task;
    return task.finally(() => { if (operation === task) operation = null; });
  }

  function enroll(id, token) {
    return exclusive(async () => {
      lastError = '';
      try {
        await registration.enroll(id, token);
      } catch (error) {
        lastError = 'Koppeling niet bevestigd. Trek deze in SuriRent in voordat u opnieuw koppelt.';
        throw error;
      }
    });
  }

  function start(simulateTimeout = false) {
    if (typeof simulateTimeout !== 'boolean') throw new Error('Ongeldige proefstand.');
    return exclusive(async () => {
      if (running) throw new Error('De proefconnector draait al.');
      if (!await credentialExists()) throw new Error('Koppel eerst de proefconnector.');
      if (closing) throw new Error('De proefconnector wordt afgesloten.');
      lastError = '';
      service = serviceFactory(registration, { simulateTimeout });
      const task = service.start().catch(() => {
        lastError = 'Proefconnector gestopt. Controleer de opdracht en verbinding voordat u opnieuw start.';
      }).finally(() => { if (running === task) running = null; });
      running = task;
    });
  }

  function stop() {
    return exclusive(async () => {
      if (service && running) {
        service.stop();
        await running;
      }
    });
  }

  function release(id, token) {
    return exclusive(async () => {
      if (running) throw new Error('Stop eerst de proefconnector.');
      lastError = '';
      try {
        await registration.releaseLocal(id, token);
        service = undefined;
      } catch (error) {
        lastError = 'Lokale ontkoppeling niet bevestigd. Controleer de intrekking en vraag zo nodig een nieuwe code aan.';
        throw error;
      }
    });
  }

  function identity() {
    return exclusive(() => registration.localIdentity());
  }

  async function close() {
    closing = true;
    if (operation) await operation.catch(() => {});
    if (service && running) {
      service.stop();
      await running;
    }
  }

  return { status, enroll, start, stop, identity, release, close };
}

module.exports = { createSimulationController };
