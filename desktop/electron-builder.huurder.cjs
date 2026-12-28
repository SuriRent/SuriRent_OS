module.exports = {
  appId: 'sr.surirent.tenant',
  productName: 'SuriRent Huurder',
  executableName: 'SuriRentHuurder',
  directories: { output: 'dist-huurder' },
  extraMetadata: { name: 'surirent-tenant-desktop', main: 'tenant-main.js', version: '1.0.0' },
  files: [
    'tenant-main.js', 'kiosk-main.js', 'tenant-lock.js', 'tenant-navigation.js',
    'navigation.js', 'auto-update.js', 'navigation-recovery.js', 'package.json',
  ],
  extraResources: [{ from: 'assets/tenant.ico', to: 'tenant.ico' }],
  publish: { provider: 'generic', url: 'https://github.com/SuriRent/App/releases/download/live', channel: 'huurder' },
  win: { icon: 'assets/tenant.ico', target: 'nsis' },
  nsis: {
    oneClick: false, runAfterFinish: false, perMachine: false, allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true, createStartMenuShortcut: true, installerLanguages: ['nl_NL'],
    installerSidebar: 'assets/tenant-installer-sidebar.bmp',
    installerHeader: 'assets/tenant-installer-header.bmp',
    include: 'tenant-installer.nsh',
    artifactName: 'SuriRent-Huurder-Setup-${version}-${arch}.${ext}',
  },
};
