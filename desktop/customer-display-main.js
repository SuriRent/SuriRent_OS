const { startKiosk } = require('./kiosk-main');
const { APP_ORIGIN } = require('./navigation');

startKiosk({
  name: 'SuriRent Klantenscherm',
  appId: 'sr.surirent.customerdisplay',
  startUrl: `${APP_ORIGIN}/klantenscherm`,
  iconName: 'customer-display.ico',
});
