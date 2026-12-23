const production = require('./electron-builder.pos-live.cjs');

module.exports = {
  ...production,
  productName: 'SuriRent POS proef',
  directories: { output: 'dist-pos-trial' },
  extraMetadata: {
    ...production.extraMetadata,
    version: '1.0.7-trial.1',
    posSingleTrial: true,
  },
  nsis: {
    ...production.nsis,
    artifactName: 'SuriRent-POS-Proef-Setup-${version}-${arch}.exe',
  },
};
