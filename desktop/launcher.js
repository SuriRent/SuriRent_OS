const api = window.launcherApi;
const $ = (id) => document.getElementById(id);
let state = null;
let busy = false;
let initialLoadComplete = false;
const IS_OS = /Linux/.test(navigator.userAgent);
let bootImageReady = Promise.resolve();
if (IS_OS) {
  $('brand').src = 'assets/os-surirent.png';
  const bootImage = $('boot-image');
  bootImage.src = 'file:///usr/share/surirent/boot-end.png';
  bootImageReady = bootImage.decode().catch((error) => {
    console.error('Opstartafbeelding kon niet worden geladen:', error);
    throw error;
  });
  document.body.classList.add('booting');
  api.onVisible(() => {
    setTimeout(() => {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        document.body.classList.remove('booting');
        requestAnimationFrame(() => requestAnimationFrame(() => {
          setTimeout(() => api.painted(), 250);
        }));
      }));
    }, 3000);
  });
} else {
  document.body.classList.add('windows-launcher');
}

function toast(text) {
  const el = $('msg');
  el.textContent = text;
  el.style.display = 'block';
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { el.style.display = 'none'; }, 5000);
}

function tick() {
  const now = new Date();
  const p = (n) => String(n).padStart(2, '0');
  $('clock').textContent = `${p(now.getDate())}-${p(now.getMonth() + 1)}-${now.getFullYear()}  ${p(now.getHours())}:${p(now.getMinutes())}`;
}

function render() {
  if (!state) return;
  $('net').textContent = state.online ? 'Online' : 'Offline';
  $('net').className = state.online ? 'online' : 'offline';
  $('version').textContent = 'Versie: ' + state.version;
  $('tiles').innerHTML = '';
  const launcherApps = IS_OS
    ? state.apps
    : state.apps.filter((item) => ['desktop', 'posbridge', 'kasgeld'].includes(item.id));
  for (const item of launcherApps) {
    const tile = document.createElement('button');
    tile.className = 'tile';
    tile.dataset.id = item.id;
    const sub = item.embed ? 'Direct openen' : item.status === 'missing' ? 'Tik om te installeren' : item.status === 'update' ? `Update naar ${item.latestVersion}` : `Versie ${item.installedVersion}`;
    const badge = item.status === 'update' ? '<span class="badge update">Update</span>' : item.status === 'missing' ? '<span class="badge missing">Niet geïnstalleerd</span>' : '';
    tile.innerHTML = `${badge}<img alt=""><div class="name"></div><div class="sub"></div><div class="bar"><i></i></div>`;
    tile.querySelector('img').src = item.iconUrl;
    tile.querySelector('.name').textContent = item.name;
    tile.querySelector('.sub').textContent = sub;
    tile.addEventListener('click', () => openApp(item));
    $('tiles').appendChild(tile);
  }
}

async function load() {
  state = await api.getState();
  render();
  if (!initialLoadComplete) {
    initialLoadComplete = true;
    await bootImageReady;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    api.ready();
  }
}

async function run(task) {
  if (busy) return;
  busy = true;
  document.querySelectorAll('.btn').forEach((b) => { b.disabled = true; });
  try { await task(); } finally {
    busy = false;
    document.querySelectorAll('.btn').forEach((b) => { b.disabled = false; });
    await load();
  }
}

function openApp(item) {
  run(async () => {
    const result = await api.open(item.id);
    if (!result.ok) toast(result.error);
  });
}

function openSettingsApp(id) {
  const item = state && state.apps.find((app) => app.id === id);
  if (!item) return toast('Deze app is niet beschikbaar.');
  closeDialog();
  openApp(item);
}

api.onProgress(({ id, text, percent }) => {
  document.querySelectorAll('.tile').forEach((tile) => {
    const active = tile.dataset.id === id;
    tile.classList.toggle('busy', active);
    if (active) {
      tile.querySelector('.sub').textContent = text;
      tile.querySelector('.bar i').style.width = percent + '%';
    }
  });
});

function dialog(html) {
  $('dialog').innerHTML = html;
  $('overlay').classList.add('show');
}
const closeDialog = () => $('overlay').classList.remove('show');

function askPin(title) {
  return new Promise((resolve) => {
    dialog(`<h2></h2><input id="pin" type="password" inputmode="numeric" maxlength="8" autocomplete="off"><div class="err" id="err"></div><div class="row"><button id="cancel">Annuleren</button><button class="primary" id="ok">OK</button></div>`);
    $('dialog').querySelector('h2').textContent = title;
    $('pin').focus();
    const done = (value) => { closeDialog(); resolve(value); };
    $('cancel').onclick = () => done(null);
    $('ok').onclick = () => done($('pin').value);
    $('pin').onkeydown = (event) => { if (event.key === 'Enter') done($('pin').value); };
  });
}

async function wifiDialog() {
  dialog('<h2>Wifi</h2><div id="wlist" style="max-height:50vh;overflow:auto">Netwerken zoeken...</div><div class="row"><button id="wclose">Sluiten</button><button id="wrefresh">Vernieuwen</button></div>');
  $('wclose').onclick = closeDialog;
  $('wrefresh').onclick = wifiDialog;
  const result = await api.wifiList();
  const box = $('wlist');
  if (!box) return;
  if (!result.ok) { box.textContent = result.error; return; }
  if (!result.networks.length) { box.textContent = 'Geen netwerken gevonden.'; return; }
  box.innerHTML = '';
  for (const net of result.networks) {
    const b = document.createElement('button');
    b.className = 'btn';
    b.style.cssText = 'display:block;width:100%;margin:6px 0;text-align:left';
    b.textContent = `${net.connected ? '\u2713 ' : ''}${net.ssid}  (${net.signal}%)${net.secure ? '  \uD83D\uDD12' : ''}`;
    b.onclick = () => wifiConnect(net);
    box.appendChild(b);
  }
}

function wifiConnect(net) {
  dialog(`<h2></h2>${net.secure ? '<input id="wpw" type="password" placeholder="Wachtwoord" autocomplete="off">' : ''}<div class="err" id="err"></div><div class="row"><button id="wback">Terug</button><button class="primary" id="wgo">Verbinden</button></div>`);
  $('dialog').querySelector('h2').textContent = net.ssid;
  if ($('wpw')) $('wpw').focus();
  $('wback').onclick = wifiDialog;
  const go = async () => {
    $('err').textContent = 'Verbinden...';
    const result = await api.wifiConnect(net.ssid, $('wpw') ? $('wpw').value : '');
    if (!result.ok) { $('err').textContent = result.error; return; }
    closeDialog();
    toast('Verbonden met ' + net.ssid);
    await load();
  };
  $('wgo').onclick = go;
  if ($('wpw')) $('wpw').onkeydown = (event) => { if (event.key === 'Enter') go(); };
}

if (IS_OS) {
  setInterval(() => { if (!busy && !$('overlay').classList.contains('show')) load(); }, 10000);
  $('wifi').style.display = '';
  $('wifi').onclick = wifiDialog;
  $('net').style.cursor = 'pointer';
  $('net').onclick = wifiDialog;
}

$('update').onclick = () => run(async () => {
  toast('Zoeken naar updates...');
  const result = await api.updateAll();
  toast(result.ok ? 'Alles is bijgewerkt.' : result.error);
});

$('quit').onclick = async () => {
  const pin = await askPin('Pincode om af te sluiten');
  if (pin === null) return;
  const result = await api.quit(pin);
  if (!result.ok) toast(result.error);
};

$('settings').onclick = async () => {
  const pin = await askPin('Pincode voor instellingen');
  if (pin === null) return;
  const result = await api.getSettings(pin);
  if (!result.ok) return toast(result.error);
  const options = ['<option value="">Geen (alleen dit scherm)</option>'].concat(state.apps.map((a) => `<option value="${a.id}">${a.name}</option>`)).join('');
  const secondOptions = ['<option value="">Niets</option>'].concat(state.apps.filter((a) => a.id !== 'posbridge' && !a.launcherOnly).map((a) => `<option value="${a.id}">${a.name}</option>`)).join('');
  const extraApps = IS_OS ? '' : '<div class="settings-apps"><b>Extra apps</b><div class="row"><button type="button" id="launch-huurder">Huurder</button><button type="button" id="launch-klantenscherm">Klantenscherm</button></div></div>';
  dialog(`<h2>Instellingen</h2><label>Automatisch starten met de Launcher<select id="auto">${options}</select></label><label>Tweede scherm toont${result.settings.hasSecondScreen ? '' : ' (geen tweede scherm gevonden)'}<select id="second">${secondOptions}</select></label>${extraApps}<label><input type="checkbox" id="win"> Launcher starten met Windows</label><label>Nieuwe pincode (leeg laten = niet wijzigen)<input id="newpin" type="password" inputmode="numeric" maxlength="8"></label><div class="err" id="err"></div><div class="row"><button id="cancel">Annuleren</button><button class="primary" id="save">Opslaan</button></div>`);
  $('auto').value = result.settings.autoStart;
  $('second').value = result.settings.secondScreen;
  $('win').checked = result.settings.startWithWindows;
  if (!IS_OS) {
    $('launch-huurder').onclick = () => openSettingsApp('huurder');
    $('launch-klantenscherm').onclick = () => openSettingsApp('klantenscherm');
  }
  $('cancel').onclick = closeDialog;
  $('save').onclick = async () => {
    const saved = await api.saveSettings(pin, { autoStart: $('auto').value, secondScreen: $('second').value, startWithWindows: $('win').checked, newPin: $('newpin').value });
    if (!saved.ok) { $('err').textContent = saved.error; return; }
    closeDialog();
    toast('Opgeslagen.');
    load();
  };
};

tick();
api.onMode((mode) => {
  document.body.classList.toggle('app', Boolean(mode));
  $('appname').textContent = mode ? mode.name : '';
});
$('home').onclick = () => api.home();
$('reload').onclick = () => api.reload();
api.onChanged(load);
setInterval(tick, 15000);
setInterval(load, 60000);
load();
