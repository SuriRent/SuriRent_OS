'use strict';

function createBackgroundTray({ app, window, Tray, Menu, nativeImage, iconPath, isQuitting }) {
  const icon = nativeImage.createFromPath(iconPath);
  if (icon.isEmpty()) throw new Error('Het systeemvakpictogram kon niet worden geladen.');

  const show = () => {
    if (window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  };
  const tray = new Tray(icon);
  tray.setToolTip('SuriRent POS Connector');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'SuriRent POS Connector openen', click: show },
    { type: 'separator' },
    { label: 'SuriRent POS Connector volledig afsluiten', click: () => app.quit() },
  ]));
  tray.on('click', show);
  window.on('close', event => {
    if (!isQuitting()) {
      event.preventDefault();
      window.hide();
    }
  });
  return { tray, show };
}

function installSafeQuit({ app, shouldWait, close, onQuitting, onFailure }) {
  let closing = false;
  let ready = false;
  app.on('before-quit', event => {
    if (ready || !shouldWait()) return;
    event.preventDefault();
    if (closing) return;
    closing = true;
    onQuitting(true);
    Promise.resolve().then(close).then(() => {
      ready = true;
      app.quit();
    }, error => {
      closing = false;
      onQuitting(false);
      onFailure(error);
    });
  });
}

module.exports = { createBackgroundTray, installSafeQuit };
