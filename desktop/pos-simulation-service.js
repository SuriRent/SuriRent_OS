'use strict';

const { runOneSimulation } = require('./pos-simulation-worker');

function createSimulationService(registration, { intervalMs = 5000, simulateTimeout = false } = {}) {
  if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 60000 || typeof simulateTimeout !== 'boolean') {
    throw new Error('Het proefinterval is ongeldig.');
  }
  let state = { phase: 'idle' };
  let started = false;
  let stopping = false;
  let wake;

  function stop() {
    stopping = true;
    if (wake) wake();
  }

  function wait() {
    return new Promise(resolve => {
      const timer = setTimeout(() => { wake = undefined; resolve(); }, intervalMs);
      wake = () => { clearTimeout(timer); wake = undefined; resolve(); };
    });
  }

  async function start() {
    if (started || stopping) throw new Error('De proefconnector kan niet opnieuw worden gestart.');
    started = true;
    try {
      while (!stopping) {
        state = { phase: 'connecting' };
        await registration.heartbeat();
        if (stopping) break;
        state = { phase: 'checking' };
        const result = await runOneSimulation(registration, { simulateTimeout });
        if (result?.status === 'review') {
          state = { phase: 'review', jobId: result.id };
          return;
        }
        state = { phase: 'waiting', lastResult: result };
        if (!stopping) await wait();
      }
      state = { phase: 'stopped' };
    } catch (error) {
      state = { phase: 'error', message: 'De proefconnector is gestopt. Controleer de opdracht en verbinding.' };
      throw new Error('De proefconnector is gestopt. Controleer de opdracht en verbinding.', { cause: error });
    }
  }

  return { start, stop, status: () => structuredClone(state) };
}

module.exports = { createSimulationService };
