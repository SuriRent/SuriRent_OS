module.exports = {
  appId: 'sr.surirent.posbridge',
  productName: 'SuriRent POS Bridge',
  executableName: 'SuriRentPosBridge',
  directories: { output: 'dist-posbridge' },
  extraMetadata: { name: 'surirent-pos-bridge', main: 'pos-bridge-main.js', version: '1.0.0' },
  files: ['pos-bridge-main.js', 'pos-bridge-core.js', 'pos-bridge-preload.js', 'pos-bridge.html', 'pos-bridge.js', 'qrcode-vendor.js', 'assets/surirent-logo.png', 'assets/pax-a920.svg', 'package.json'],
  extraResources: [{ from: 'assets/surirent.ico', to: 'surirent.ico' }],
  extraFiles: [],
  win: { icon: 'assets/surirent.ico', target: 'nsis' },
  nsis: {
    oneClick: false, perMachine: false, allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true, createStartMenuShortcut: true, installerLanguages: ['nl_NL'],
    installerSidebar: 'assets/installer-sidebar.bmp',
    installerHeader: 'assets/installer-header.bmp',
    runAfterFinish: true,
    artifactName: 'SuriRent-POS-Bridge-Setup-${version}-${arch}.${ext}',
  },
};
