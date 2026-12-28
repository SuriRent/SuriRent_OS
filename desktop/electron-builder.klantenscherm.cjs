module.exports = {
  appId: 'sr.surirent.customerdisplay',
  productName: 'SuriRent Klantenscherm',
  executableName: 'SuriRentKlantenscherm',
  directories: { output: 'dist-klantenscherm' },
  extraMetadata: { name: 'surirent-customer-display-desktop', main: 'customer-display-main.js', version: '1.0.0' },
  files: [
    'customer-display-main.js', 'kiosk-main.js', 'tenant-lock.js', 'tenant-navigation.js',
    'navigation.js', 'auto-update.js', 'navigation-recovery.js', 'package.json',
  ],
  extraResources: [{ from: 'assets/customer-display.ico', to: 'customer-display.ico' }],
  publish: { provider: 'generic', url: 'https://github.com/SuriRent/App/releases/download/live', channel: 'klantenscherm' },
  win: { icon: 'assets/customer-display.ico', target: 'nsis' },
  nsis: {
    oneClick: false, runAfterFinish: false, perMachine: false, allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true, createStartMenuShortcut: true, installerLanguages: ['nl_NL'],
    installerSidebar: 'assets/customer-display-installer-sidebar.bmp',
    installerHeader: 'assets/customer-display-installer-header.bmp',
    include: 'customer-display-installer.nsh',
    artifactName: 'SuriRent-Klantenscherm-Setup-${version}-${arch}.${ext}',
  },
};
