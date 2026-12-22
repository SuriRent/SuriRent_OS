const production = require('./electron-builder.pos-live.cjs');

module.exports = {
  ...production,
  appId: 'sr.surirent.pospreview',
  productName: 'SuriRent POS Preview',
  executableName: 'SuriRentPOSPreview',
  directories: { output: 'dist-pos-preview' },
  extraMetadata: {
    ...production.extraMetadata,
    name: 'surirent-pos-preview-desktop',
    posEnvironment: 'preview',
  },
  nsis: {
    ...production.nsis,
    artifactName: 'SuriRent-POS-Preview-Setup-${version}-${arch}.exe',
  },
};
