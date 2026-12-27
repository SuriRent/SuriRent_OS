const { app } = require('electron');

const CHECK_EVERY_MS = 60 * 60 * 1000;
const NIGHT_START = 3;
const NIGHT_END = 5;

// Zoekt elk uur naar een nieuwe versie (feed staat in app-update.yml, gemaakt door electron-builder).
// De update wordt op de achtergrond gedownload en bij afsluiten geinstalleerd; tussen 03:00 en 05:00
// herstart de app zelf als de update klaar staat.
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
  autoUpdater.on('update-downloaded', () => { downloaded = true; });
  autoUpdater.on('error', (error) => console.error('Update mislukt:', error.message));
  const check = () => autoUpdater.checkForUpdates().catch((error) => console.error('Updatecontrole mislukt:', error.message));
  const tick = () => {
    const hour = new Date().getHours();
    if (downloaded && hour >= NIGHT_START && hour < NIGHT_END) {
      autoUpdater.quitAndInstall(true, true);
      return;
    }
    if (!downloaded) check();
  };
  setTimeout(check, 30 * 1000);
  setInterval(tick, CHECK_EVERY_MS).unref();
}

module.exports = { startAutoUpdate };
