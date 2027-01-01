function parseWindowsWifiNetworks(output, connectedSsid = '') {
  const headers = [...output.matchAll(/^\s*SSID\s+\d+\s*:\s*(.*?)\s*$/gim)];
  const networks = new Map();
  for (let index = 0; index < headers.length; index += 1) {
    const header = headers[index];
    const start = header.index + header[0].length;
    const end = index + 1 < headers.length ? headers[index + 1].index : output.length;
    const details = output.slice(start, end);
    const auth = details.match(/^\s*(?:Authentication|Verificatie|Authenticatie)\s*:\s*(.+?)\s*$/im)?.[1]?.trim() || '';
    const signal = Number(details.match(/^\s*(?:Signal|Signaal)\s*:\s*(\d+)\s*%/im)?.[1]) || 0;
    const ssid = header[1].trim();
    if (!ssid) continue;

    const network = {
      ssid,
      signal,
      auth,
      secure: !/^(?:open|openbaar|none|geen)\b/i.test(auth),
      connected: ssid === connectedSsid,
    };
    const existing = networks.get(ssid);
    if (!existing || network.signal > existing.signal || network.connected) networks.set(ssid, network);
  }
  return [...networks.values()].sort((a, b) => Number(b.connected) - Number(a.connected) || b.signal - a.signal);
}

function escapeXml(value) {
  return value.replace(/[<>&'"]/g, (character) => ({
    '<': '&lt;',
    '>': '&gt;',
    '&': '&amp;',
    "'": '&apos;',
    '"': '&quot;',
  })[character]);
}

function parseWindowsNetworkStatus(data) {
  const adapters = Array.isArray(data.adapters) ? data.adapters : data.adapters ? [data.adapters] : [];
  const profiles = Array.isArray(data.profiles) ? data.profiles : data.profiles ? [data.profiles] : [];
  const wifi = adapters.find((adapter) => adapter.kind === 'wifi');
  const ethernet = adapters.find((adapter) => adapter.kind === 'ethernet' && adapter.status === 'Up');
  const wifiProfile = wifi && profiles.find((profile) => profile.InterfaceAlias === wifi.name);
  const wifiConnected = Boolean(wifi && wifi.status === 'Up' && wifiProfile);
  const wifiName = wifiConnected ? (wifiProfile.Name || wifi.name) : '';
  const summary = ethernet
    ? `Kabel · ${ethernet.name}`
    : wifiConnected
      ? `Wi-Fi · ${wifiName}`
      : 'Geen verbinding';

  return {
    ok: true,
    canManageWifi: true,
    connected: Boolean(ethernet || wifiConnected),
    summary,
    wifi: { available: Boolean(wifi), connected: wifiConnected, ssid: wifiName },
    ethernet: { connected: Boolean(ethernet), name: ethernet ? ethernet.name : '', speed: ethernet ? ethernet.linkSpeed : '' },
  };
}

function buildWindowsWifiProfile(ssid, password, auth = '') {
  if (typeof ssid !== 'string' || !ssid || Buffer.byteLength(ssid, 'utf8') > 32 || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(ssid)) {
    throw new Error('Ongeldige netwerknaam.');
  }
  if (/enterprise|802\.1x|wep/i.test(auth)) {
    throw new Error('Dit type wifi-netwerk wordt niet ondersteund.');
  }

  const open = /^(?:open|openbaar|none|geen)\b/i.test(auth);
  if (!open && (typeof password !== 'string' || password.length < 8 || password.length > 63 || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(password))) {
    throw new Error('Voer een wifi-wachtwoord van 8 tot 63 tekens in.');
  }

  const authentication = open ? 'open' : /wpa3/i.test(auth) ? 'WPA3SAE' : /wpa(?!2)/i.test(auth) ? 'WPAPSK' : 'WPA2PSK';
  const encryption = open ? 'none' : 'AES';
  const key = open ? '' : `<sharedKey><keyType>passPhrase</keyType><protected>false</protected><keyMaterial>${escapeXml(password)}</keyMaterial></sharedKey>`;
  const escapedSsid = escapeXml(ssid);
  return `<WLANProfile xmlns="http://www.microsoft.com/networking/WLAN/profile/v1"><name>${escapedSsid}</name><SSIDConfig><SSID><name>${escapedSsid}</name></SSID></SSIDConfig><connectionType>ESS</connectionType><connectionMode>auto</connectionMode><MSM><security><authEncryption><authentication>${authentication}</authentication><encryption>${encryption}</encryption><useOneX>false</useOneX></authEncryption>${key}</security></MSM></WLANProfile>`;
}

module.exports = { buildWindowsWifiProfile, parseWindowsNetworkStatus, parseWindowsWifiNetworks };
