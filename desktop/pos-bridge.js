const $ = (id) => document.getElementById(id);

function render(state) {
  $('status').textContent = state.text;
  $('status').className = state.status;
  $('log').textContent = state.logs.join('\n');
  $('log').scrollTop = $('log').scrollHeight;
}

window.bridgeApi.getConfig().then((config) => {
  $('server').value = config.server;
  if (config.hasKey) $('key').placeholder = 'Sleutel is opgeslagen (leeg laten om te behouden)';
  render(config);
});
window.bridgeApi.onState(render);

$('save').addEventListener('click', async () => {
  $('err').textContent = '';
  const result = await window.bridgeApi.saveAndStart({ server: $('server').value, key: $('key').value });
  if (!result.ok) $('err').textContent = result.error;
  else $('key').value = '';
});
$('pair').addEventListener('click', async () => {
  $('pairMsg').textContent = 'Koppelen...';
  $('pairMsg').style.color = '#4b5563';
  const result = await window.bridgeApi.pairTerminal({ name: $('tname').value, address: $('taddr').value, code: $('tcode').value });
  $('pairMsg').textContent = result.ok ? 'Terminal gekoppeld. Je kunt nu pinbetalingen starten in SuriRent.' : result.error;
  $('pairMsg').style.color = result.ok ? '#065f46' : '#b91c1c';
  if (result.ok) $('tcode').value = '';
});
$('stop').addEventListener('click', () => window.bridgeApi.stop());
