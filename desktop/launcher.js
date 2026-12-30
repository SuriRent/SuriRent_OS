const api = window.launcherApi;
const $ = (id) => document.getElementById(id);
let state = null;
let busy = false;
if (/Linux/.test(navigator.userAgent)) $('brand').src = 'assets/os-surirent.png';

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
  for (const item of state.apps) {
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
  const secondOptions = ['<option value="">Niets</option>'].concat(state.apps.filter((a) => a.id !== 'posbridge').map((a) => `<option value="${a.id}">${a.name}</option>`)).join('');
  dialog(`<h2>Instellingen</h2><label>Automatisch starten met de Launcher<select id="auto">${options}</select></label><label>Tweede scherm toont${result.settings.hasSecondScreen ? '' : ' (geen tweede scherm gevonden)'}<select id="second">${secondOptions}</select></label><label><input type="checkbox" id="win"> Launcher starten met Windows</label><label>Nieuwe pincode (leeg laten = niet wijzigen)<input id="newpin" type="password" inputmode="numeric" maxlength="8"></label><div class="err" id="err"></div><div class="row"><button id="cancel">Annuleren</button><button class="primary" id="save">Opslaan</button></div>`);
  $('auto').value = result.settings.autoStart;
  $('second').value = result.settings.secondScreen;
  $('win').checked = result.settings.startWithWindows;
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
