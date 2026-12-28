module.exports = {
  appId: 'sr.surirent.launcher',
  productName: 'SuriRent Launcher',
  executableName: 'SuriRentLauncher',
  directories: { output: 'dist-launcher' },
  extraMetadata: { name: 'surirent-launcher', main: 'launcher-main.js', version: '1.0.0' },
  files: [
    'launcher-main.js', 'launcher-core.js', 'launcher-preload.js', 'launcher.html', 'launcher.js',
    'auto-update.js', 'package.json',
    'assets/surirent.ico', 'assets/tenant.ico', 'assets/customer-display.ico', 'assets/pos-bridge.ico',
  ],
  extraResources: [{ from: 'assets/surirent.ico', to: 'surirent.ico' }],
  publish: { provider: 'generic', url: 'https://github.com/SuriRent/App/releases/download/live', channel: 'launcher' },
  win: { icon: 'assets/surirent.ico', target: 'nsis' },
  nsis: {
    oneClick: true, runAfterFinish: false, perMachine: false,
    createDesktopShortcut: true, createStartMenuShortcut: true,
    artifactName: 'SuriRent-Launcher-Setup-${version}-${arch}.${ext}',
  },
};
