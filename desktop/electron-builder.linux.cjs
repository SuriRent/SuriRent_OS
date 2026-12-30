// Linux-build van de Launcher voor de SuriRent OS-ISO (map met uitgepakte app).
const base = require('./electron-builder.launcher.cjs');

module.exports = {
  appId: base.appId,
  productName: base.productName,
  executableName: 'surirent-launcher',
  directories: { output: 'dist-linux' },
  extraMetadata: base.extraMetadata,
  files: [...base.files, 'assets/surirent-logo.png', 'assets/os-*.png'],
  extraResources: base.extraResources,
  linux: { target: 'dir', icon: 'assets/surirent-logo.png', category: 'Office' },
};
