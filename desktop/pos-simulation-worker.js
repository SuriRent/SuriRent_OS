'use strict';

const { createSimulator } = require('./pos-middleware-simulator');
const { createSimulatorClient } = require('./pos-middleware');

async function runOneSimulation(registration, { simulateTimeout = false } = {}) {
  const job = await registration.claimSimulationJob();
  if (!job) return null;
  const options = { clientId: 'simulation-client', secret: 'simulation-secret' };
  const client = createSimulatorClient({
    ...options, transport: createSimulator({ ...options, timeout: simulateTimeout }),
  });
  let outcome;
  try {
    outcome = await client.startSale({
      transactionId: job.id, amountCents: job.amount_cents, currency: job.currency,
    });
  } catch (error) {
    try {
      await registration.reportSimulationJob(job.id, 'review');
    } catch (reportError) {
      throw new AggregateError([error, reportError], 'Proefopdracht en statusmelding vereisen controle.');
    }
    throw new Error('De proefopdracht vereist controle en wordt niet opnieuw gestart.', { cause: error });
  }
  const status = outcome.state === 'reported_success' ? 'simulated_success' : 'review';
  await registration.reportSimulationJob(job.id, status);
  return { id: job.id, status };
}

module.exports = { runOneSimulation };
