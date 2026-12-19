'use strict';

const crypto = require('node:crypto');
const { createSimulatorClient } = require('./pos-middleware');
const { createSimulator } = require('./pos-middleware-simulator');

function createDemo() {
  const simulatorOptions = { clientId: 'demo-client', secret: 'demo-secret' };
  let state;
  let terminal;
  let connector;

  function reset() {
    state = {
      company: 'Voorbeeld Vastgoed', tenant: 'Voorbeeldhuurder', amountCents: 125000,
      currency: 'SRD', invoice: 'PROEF-001', invoiceStatus: 'open',
      transactionId: null, status: 'ready', events: [],
    };
    terminal = null;
    connector = null;
    return snapshot();
  }

  function snapshot() {
    return structuredClone(state);
  }

  async function start({ timeout = false } = {}) {
    if (state.status !== 'ready') throw new Error('Er bestaat al een proefbetaling. Controleer eerst de status.');
    const transactionId = crypto.randomUUID();
    state.transactionId = transactionId;
    state.status = 'starting';
    state.events.push('SuriRent maakt een uniek betaalverzoek voor dit voorbeeldbedrijf.');
    terminal = createSimulator({ ...simulatorOptions, timeout });
    connector = createSimulatorClient({ ...simulatorOptions, transport: terminal });
    const payment = { transactionId, amountCents: state.amountCents, currency: state.currency };
    state.events.push('De connector ondertekent het verzoek voor de nagebootste automaat.');
    try {
      const result = await connector.startSale(payment);
      state.status = result.state;
      state.events.push(result.state === 'reported_success'
        ? 'De automaatsimulator meldt een geslaagde betaling.'
        : 'De uitkomst is onzeker; controleer hetzelfde transactienummer en betaal niet opnieuw.');
    } catch (error) {
      state.status = 'review';
      state.events.push('Verbinding onderbroken. Controleer dezelfde transactie en betaal niet opnieuw.');
      throw error;
    }
    return snapshot();
  }

  function finish() {
    if (state.status !== 'pending' && state.status !== 'review') {
      throw new Error('Er is geen wachtende proefbetaling.');
    }
    terminal.finish(state.transactionId);
    state.events.push('De proefautomaat meldt de transactie nu als geslaagd.');
    return snapshot();
  }

  async function check() {
    if (!connector || !['review', 'pending', 'reported_success'].includes(state.status)) {
      throw new Error('Er is geen proefbetaling om te controleren.');
    }
    const result = await connector.status({
      transactionId: state.transactionId, amountCents: state.amountCents, currency: state.currency,
    });
    state.status = result.state;
    state.events.push(result.state === 'reported_success'
      ? 'De connector controleert het bestaande transactienummer en bedrag.'
      : 'De uitkomst blijft open of onzeker. Start geen nieuwe betaling.');
    return snapshot();
  }

  function book() {
    if (state.status === 'booked') return snapshot();
    if (state.status !== 'reported_success') throw new Error('De proefbetaling is nog niet bevestigd.');
    state.status = 'booked';
    state.invoiceStatus = 'paid';
    state.events.push('Alleen de fictieve proeffactuur is als betaald gemarkeerd.');
    return snapshot();
  }

  reset();
  return { snapshot, reset, start, finish, check, book };
}

module.exports = { createDemo };
