'use strict';

const { APP_ORIGIN } = require('./navigation');

function liveEnvironment(metadata) {
  const environment = metadata.posEnvironment;
  if (environment === undefined) {
    return {
      name: 'SuriRent POS instellen',
      title: 'SuriRent POS Connector',
      appId: 'sr.surirent.poslive',
      dataDirectory: 'SuriRent-POS-productie',
      origin: APP_ORIGIN,
      preview: false,
    };
  }
  if (environment !== 'preview') throw new Error('Onbekende POS-omgeving.');
  return {
    name: 'SuriRent POS Preview',
    title: 'SuriRent POS Connector - Preview',
    appId: 'sr.surirent.pospreview',
    dataDirectory: 'SuriRent-POS-preview',
    origin: 'https://preview.surirent.sr',
    preview: true,
  };
}

module.exports = { liveEnvironment };
