const { startKiosk } = require('./kiosk-main');
const { TENANT_URL } = require('./tenant-navigation');

startKiosk({
  name: 'SuriRent Huurder',
  appId: 'sr.surirent.tenant',
  startUrl: TENANT_URL,
  iconName: 'tenant.ico',
});
