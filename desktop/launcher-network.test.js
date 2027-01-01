const test = require('node:test');
const assert = require('node:assert/strict');
const { buildWindowsWifiProfile, parseWindowsNetworkStatus, parseWindowsWifiInterfaces, parseWindowsWifiNetworks } = require('./launcher-network');

test('parseWindowsWifiNetworks reads Dutch and English SSID, security, and signal labels', () => {
  const output = [
    'SSID 1 : SuriRent Guest',
    '    Network type            : Infrastructure',
    '    Authentication          : WPA2-Personal',
    '    Signal                  : 67%',
    'SSID 2 : Open Network',
    '    Verificatie             : Openbaar',
    '    Signaal                 : 92%',
  ].join('\r\n');

  assert.deepEqual(parseWindowsWifiNetworks(output, 'SuriRent Guest'), [
    { ssid: 'SuriRent Guest', signal: 67, auth: 'WPA2-Personal', secure: true, connected: true },
    { ssid: 'Open Network', signal: 92, auth: 'Openbaar', secure: false, connected: false },
  ]);
});

test('parseWindowsWifiNetworks keeps the strongest entry for duplicate SSIDs', () => {
  const output = [
    'SSID 1 : Office',
    '    Authentication : WPA2-Personal',
    '    Signal : 42%',
    'SSID 2 : Office',
    '    Authentication : WPA2-Personal',
    '    Signal : 81%',
  ].join('\n');

  assert.equal(parseWindowsWifiNetworks(output)[0].signal, 81);
});

test('parseWindowsWifiInterfaces reads the active SSID without relying on the Windows profile name', () => {
  const output = [
    'There is 1 interface on the system:',
    '    Name                   : Wi-Fi',
    '    State                  : connected',
    '    SSID                   : Guest Network',
    '    BSSID                  : 11:22:33:44:55:66',
  ].join('\r\n');

  assert.deepEqual(parseWindowsWifiInterfaces(output), [
    { name: 'Wi-Fi', ssid: 'Guest Network', connected: true },
  ]);
});

test('parseWindowsWifiInterfaces treats a disconnected adapter as offline', () => {
  const output = [
    '    Name                   : Wi-Fi',
    '    Status                 : disconnected',
    '    SSID                   :',
  ].join('\n');

  assert.deepEqual(parseWindowsWifiInterfaces(output), [
    { name: 'Wi-Fi', ssid: '', connected: false },
  ]);
});

test('parseWindowsNetworkStatus reports an active Ethernet cable and Wi-Fi network', () => {
  const status = parseWindowsNetworkStatus({
    adapters: [
      { name: 'Ethernet', kind: 'ethernet', status: 'Up', linkSpeed: '1 Gbps' },
      { name: 'Wi-Fi', kind: 'wifi', status: 'Up', linkSpeed: '866 Mbps' },
    ],
    wifiInterfaces: [{ name: 'Wi-Fi', ssid: 'Office WiFi', connected: true }],
    profiles: [{ Name: 'Network 3', InterfaceAlias: 'Wi-Fi' }],
  });

  assert.equal(status.summary, 'Kabel · Ethernet');
  assert.deepEqual(status.ethernet, { connected: true, name: 'Ethernet', speed: '1 Gbps' });
  assert.deepEqual(status.wifi, { available: true, connected: true, name: 'Wi-Fi', ssid: 'Office WiFi' });
});

test('parseWindowsNetworkStatus falls back to the connected Wi-Fi SSID', () => {
  const status = parseWindowsNetworkStatus({
    adapters: [{ name: 'Wi-Fi', kind: 'wifi', status: 'Up' }],
    wifiInterfaces: [{ name: 'Wi-Fi', ssid: 'Office WiFi', connected: true }],
  });

  assert.equal(status.summary, 'Wi-Fi · Office WiFi');
});

test('buildWindowsWifiProfile escapes XML and uses WPA3 when reported', () => {
  const profile = buildWindowsWifiProfile('A&B WiFi', 'correct&safe123', 'WPA3-Personal');

  assert.match(profile, /<name>A&amp;B WiFi<\/name>/);
  assert.match(profile, /<authentication>WPA3SAE<\/authentication>/);
  assert.match(profile, /<keyMaterial>correct&amp;safe123<\/keyMaterial>/);
});

test('buildWindowsWifiProfile rejects unsupported authentication and invalid passwords', () => {
  assert.throws(() => buildWindowsWifiProfile('Office', 'password123', 'WPA2-Enterprise'), /niet ondersteund/);
  assert.throws(() => buildWindowsWifiProfile('Office', 'short', 'WPA2-Personal'), /8 tot 63/);
  assert.match(buildWindowsWifiProfile('Open', '', 'Open'), /<authentication>open<\/authentication>/);
});
