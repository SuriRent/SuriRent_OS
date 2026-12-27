const { app, dialog } = require('electron');

const CHECK_EVERY_MS = 60 * 60 * 1000;
const NIGHT_START = 3;
const NIGHT_END = 5;

// Zoekt elk uur naar een nieuwe versie (feed staat in app-update.yml, gemaakt door electron-builder).
// De update wordt op de achtergrond gedownload en bij afsluiten geinstalleerd; tussen 03:00 en 05:00
// herstart de app zelf als de update klaar staat. Zodra de update klaar is verschijnt ook een melding met\r\n// een knop om direct te herstarten (de apps draaien in het systeemvak en worden zelden echt afgesloten).
function startAutoUpdate() {
  if (!app.isPackaged) return;
  let autoUpdater;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch (error) {
    console.error('Updatefunctie niet beschikbaar:', error.message);
    return;
  }
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  let downloaded = false;
  let asking = false;
  const askRestart = () => {
    if (asking) return;
    asking = true;
    dialog.showMessageBox({
      type: 'info',
      title: 'Update beschikbaar',
      message: 'Er is een nieuwe versie van ' + app.getName() + ' klaar om te installeren.',
      detail: 'De app herstart even om de update te installeren.',
      buttons: ['Nu bijwerken', 'Later'],
      defaultId: 0,
      cancelId: 1,
    }).then(({ response }) => {
      asking = false;
      if (response === 0) autoUpdater.quitAndInstall(false, true);
    }).catch(() => { asking = false; });
  };
  autoUpdater.on('update-downloaded', () => { downloaded = true; askRestart(); });
  autoUpdater.on('error', (error) => console.error('Update mislukt:', error.message));
  const check = () => autoUpdater.checkForUpdates().catch((error) => console.error('Updatecontrole mislukt:', error.message));
  const tick = () => {
    const hour = new Date().getHours();
    if (downloaded && hour >= NIGHT_START && hour < NIGHT_END) {
      autoUpdater.quitAndInstall(true, true);
      return;
    }
    if (downloaded) askRestart();
    else check();
  };
  setTimeout(check, 30 * 1000);
  setInterval(tick, CHECK_EVERY_MS).unref();
}

module.exports = { startAutoUpdate };
