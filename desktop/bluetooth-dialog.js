const devices = document.getElementById('devices');
const pairing = document.getElementById('pairing');
const pin = document.getElementById('pin');
const confirmButton = document.getElementById('confirm');

window.bluetoothDialog.onUpdate((data) => {
  if (data.kind === 'select') {
    devices.replaceChildren();
    for (const device of data.devices) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = device.name;
      button.addEventListener('click', () => window.bluetoothDialog.respond({ deviceId: device.id }));
      devices.appendChild(button);
    }
    return;
  }
  document.getElementById('title').textContent = 'Bluetooth koppelen';
  document.getElementById('description').textContent = data.kind === 'confirmPin'
    ? `Controleer of deze code ook op de printer staat: ${data.pin}`
    : data.kind === 'providePin' ? 'Voer de pincode van de printer in.' : 'Wilt u deze Bluetooth-printer koppelen?';
  pairing.hidden = data.kind !== 'providePin';
  confirmButton.hidden = data.kind === 'providePin';
  if (!pairing.hidden) pin.focus();
});

pairing.addEventListener('submit', (event) => {
  event.preventDefault();
  if (pin.value.trim()) window.bluetoothDialog.respond({ confirmed: true, pin: pin.value.trim() });
});
confirmButton.addEventListener('click', () => window.bluetoothDialog.respond({ confirmed: true }));
document.getElementById('cancel').addEventListener('click', () => window.bluetoothDialog.respond({ confirmed: false }));
