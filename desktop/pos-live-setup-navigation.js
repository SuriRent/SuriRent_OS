'use strict';

const pages = {
  dashboard: ['Overzicht', 'Connector overzicht', 'Beheer je cloudkoppeling en lokale betaalterminal vanuit één plek.'],
  terminal: ['Betaalterminal', 'PAX-terminal instellen', 'Beheer de lokale terminalinstellingen.'],
  cloud: ['Cloudkoppeling', 'SuriRent Cloud koppelen', `Registreer deze computer bij jouw SuriRent-${window.posLiveSetup.preview ? 'preview' : 'productie'}omgeving.`],
  payments: ['Transacties', 'Transactieoverzicht', 'Bekijk de beschikbare informatie over opdrachten.'],
  settings: ['Instellingen', 'Connector instellingen', 'Beheer de lokale connectorregistratie.'],
};

if (window.posLiveSetup.preview) {
  document.title = 'SuriRent POS Connector - Preview';
  document.getElementById('environment-label').textContent = '● PREVIEW';
  document.getElementById('environment-cloud').textContent = 'Previewomgeving';
  document.getElementById('terminal-preview-note').hidden = false;
  document.getElementById('environment-notice').textContent =
    'Previewconnector in ontwikkeling. Deze gebruikt een aparte lokale registratie en de previewomgeving. Terminal koppelen en PIN-betalingen zijn nog geblokkeerd.';
}

function showPage(name) {
  if (!Object.hasOwn(pages, name)) return;
  document.querySelectorAll('[data-view]').forEach(view => { view.hidden = view.dataset.view !== name; });
  document.querySelectorAll('[data-page]').forEach(button => {
    const active = button.dataset.page === name;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  document.getElementById('breadcrumb').textContent = pages[name][0].toUpperCase();
  document.getElementById('page-title').textContent = pages[name][1];
  document.getElementById('page-description').textContent = pages[name][2];
  window.scrollTo(0, 0);
}

document.querySelectorAll('[data-page]').forEach(button => button.addEventListener('click', () => showPage(button.dataset.page)));
document.querySelectorAll('[data-go]').forEach(button => button.addEventListener('click', () => showPage(button.dataset.go)));
