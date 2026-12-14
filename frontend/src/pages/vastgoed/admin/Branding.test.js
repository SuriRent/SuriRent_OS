import { act } from 'react';
import { createRoot } from 'react-dom/client';
import Branding from './Branding';
import BusinessInfo from './BusinessInfo';
import { api } from '../../../lib/api';
import { useAutoRefresh } from '../../../lib/auto-refresh';

jest.mock('../../../lib/api', () => ({
  api: { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn() },
  formatError: (error) => error.message,
}));
jest.mock('../../../lib/swr', () => ({ readSeed: () => null, writeSeed: (_key, value) => value }));
jest.mock('../../../lib/branding', () => ({ resolveLogoUrl: (url) => url, applyBranding: jest.fn() }));
jest.mock('../../../lib/auto-refresh', () => ({ useAutoRefresh: jest.fn() }));

const initial = {
  name: 'Voorbeeld', app_name: 'Oud', primary_color: '#FF5C00',
  logo_url: '', tagline: '', pdf_template: 'midnight_gold', landlord_signature_url: '',
};

let host;
let root;
let previousAct;
let canvas;

beforeEach(() => {
  jest.clearAllMocks();
  previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  canvas = jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    fillRect: jest.fn(), beginPath: jest.fn(), moveTo: jest.fn(), lineTo: jest.fn(), stroke: jest.fn(),
  });
  api.get.mockResolvedValue({ data: initial });
  api.post.mockResolvedValue({ data: { landlord_signature_url: '/signature.png', landlord_signature_signed_at: '2026-01-01' } });
  api.put.mockResolvedValue({ data: { ...initial, app_name: 'Nieuw', landlord_signature_url: '/signature.png' } });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  canvas.mockRestore();
  globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
});

async function prepareKioskSignature() {
  await act(async () => root.render(<BusinessInfo kiosk />));
  const name = host.querySelector('[data-testid="bi-name"]');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(name, 'Nieuw');
    name.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const file = host.querySelector('[data-testid="landlord-signature-file"]');
  Object.defineProperty(file, 'files', { configurable: true, value: [new File(['test'], 'handtekening.png', { type: 'image/png' })] });
  await act(async () => file.dispatchEvent(new Event('change', { bubbles: true })));
}

test('kioskbranding toont geen handtekening en bewaart de verborgen PDF-instellingen', async () => {
  api.get.mockResolvedValue({ data: { ...initial, pdf_template: 'forest_gold', pdf_custom_dark: '#123456' } });
  await act(async () => root.render(<Branding kiosk />));
  expect(host.querySelector('[data-testid="branding-preview"]')).toBeNull();
  expect(host.querySelector('[data-testid="branding-email-preview"]')).toBeNull();
  expect(host.querySelector('[data-testid="landlord-signature-section"]')).toBeNull();
  expect(host.textContent).not.toContain('Kwitantie & Factuur sjabloon');
  expect(host.querySelector('[data-testid="pdf-custom-dark-picker"]')).toBeNull();
  await act(async () => host.querySelector('[data-testid="branding-save"]').click());
  expect(api.put).toHaveBeenCalledWith('/companies/me/branding', expect.objectContaining({
    pdf_template: 'forest_gold', pdf_custom_dark: '#123456',
  }));
});

test('kiosk slaat handtekening en bedrijfsgegevens samen op', async () => {
  await prepareKioskSignature();
  expect(host.querySelector('[data-testid="landlord-signature-save"]')).toBeNull();
  expect(api.post).not.toHaveBeenCalled();
  await act(async () => host.querySelector('[data-testid="business-info-save"]').click());
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(api.post.mock.calls[0][0]).toBe('/companies/me/landlord-signature');
  expect(api.post.mock.calls[0][1].get('file').name).toBe('handtekening.png');
  expect(api.put).toHaveBeenCalledWith('/companies/me/profile', expect.objectContaining({ name: 'Nieuw' }));
  expect(host.textContent).toContain('Bedrijfsgegevens zijn direct actief.');
});

test('meldt gedeeltelijk opgeslagen wijzigingen en uploadt handtekening niet opnieuw bij herproberen', async () => {
  await prepareKioskSignature();
  api.put.mockRejectedValueOnce(new Error('Opslaan mislukt'));
  await act(async () => host.querySelector('[data-testid="business-info-save"]').click());
  expect(host.querySelector('[role="alert"]').textContent).toContain('De handtekening is opgeslagen, maar de bedrijfsgegevens niet.');
  expect(host.querySelector('[data-testid="bi-name"]').value).toBe('Nieuw');

  await act(async () => host.querySelector('[data-testid="business-info-save"]').click());
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(api.put).toHaveBeenCalledTimes(2);
});

test('bewaart de handtekening als concept wanneer uploaden mislukt', async () => {
  await prepareKioskSignature();
  api.post.mockRejectedValueOnce(new Error('Upload mislukt'));
  await act(async () => host.querySelector('[data-testid="business-info-save"]').click());
  expect(host.querySelector('[role="alert"]').textContent).toContain('Upload mislukt');
  expect(host.textContent).toContain('Nieuwe afbeelding: handtekening.png');
  expect(api.put).not.toHaveBeenCalled();
});

test('een automatische verversing overschrijft geen onopgeslagen kioskgegevens', async () => {
  await prepareKioskSignature();
  const refresh = useAutoRefresh.mock.calls[useAutoRefresh.mock.calls.length - 1][0];
  await act(async () => refresh());
  expect(host.querySelector('[data-testid="bi-name"]').value).toBe('Nieuw');
  expect(host.textContent).toContain('Nieuwe afbeelding: handtekening.png');
});

test('wacht met opslaan tot de logo-upload klaar is', async () => {
  let finish;
  api.post.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  api.put.mockResolvedValue({ data: { ...initial, logo_url: '/logo.png' } });
  await act(async () => root.render(<Branding kiosk />));
  const file = host.querySelector('[data-testid="branding-logo-file"]');
  Object.defineProperty(file, 'files', { configurable: true, value: [new File(['test'], 'logo.png', { type: 'image/png' })] });
  await act(async () => file.dispatchEvent(new Event('change', { bubbles: true })));
  expect(host.querySelector('[data-testid="branding-save"]').disabled).toBe(true);
  await act(async () => finish({ data: { url: '/logo.png' } }));
  await act(async () => host.querySelector('[data-testid="branding-save"]').click());
  expect(api.put).toHaveBeenCalledWith('/companies/me/branding', expect.objectContaining({ logo_url: '/logo.png' }));
});

test('verwijdert een bestaande handtekening pas met de knop voor bedrijfsgegevens', async () => {
  api.get.mockResolvedValue({ data: { ...initial, landlord_signature_url: '/oude-handtekening.png' } });
  api.delete.mockResolvedValue({ data: { ok: true } });
  api.put.mockResolvedValue({ data: initial });
  const confirm = jest.spyOn(window, 'confirm').mockReturnValue(true);
  try {
    await act(async () => root.render(<BusinessInfo kiosk />));
    await act(async () => host.querySelector('[data-testid="landlord-signature-remove"]').click());
    expect(api.delete).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Handtekening wordt verwijderd bij opslaan.');
    await act(async () => host.querySelector('[data-testid="business-info-save"]').click());
    expect(api.delete).toHaveBeenCalledWith('/companies/me/landlord-signature');
    expect(api.put).toHaveBeenCalledTimes(1);
  } finally {
    confirm.mockRestore();
  }
});

test('meldt gedeeltelijk verwijderen en verwijdert niet opnieuw bij herproberen', async () => {
  api.get.mockResolvedValue({ data: { ...initial, landlord_signature_url: '/oude-handtekening.png' } });
  api.delete.mockResolvedValue({ data: { ok: true } });
  api.put.mockRejectedValueOnce(new Error('Opslaan mislukt'));
  const confirm = jest.spyOn(window, 'confirm').mockReturnValue(true);
  try {
    await act(async () => root.render(<BusinessInfo kiosk />));
    await act(async () => host.querySelector('[data-testid="landlord-signature-remove"]').click());
    await act(async () => host.querySelector('[data-testid="business-info-save"]').click());
    expect(host.querySelector('[role="alert"]').textContent).toContain('De handtekening is verwijderd, maar de bedrijfsgegevens niet.');
    await act(async () => host.querySelector('[data-testid="business-info-save"]').click());
    expect(api.delete).toHaveBeenCalledTimes(1);
  } finally {
    confirm.mockRestore();
  }
});

test('slaat een getekende handtekening pas samen met bedrijfsgegevens op', async () => {
  await act(async () => root.render(<BusinessInfo kiosk />));
  const drawing = host.querySelector('[data-testid="landlord-signature-canvas"]');
  drawing.toBlob = (callback) => callback(new Blob(['signature'], { type: 'image/png' }));
  await act(async () => drawing.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 1, clientY: 1 })));
  await act(async () => drawing.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 2, clientY: 2 })));
  expect(api.post).not.toHaveBeenCalled();
  expect(host.textContent).toContain('Nieuwe handtekening klaar om op te slaan.');
  await act(async () => host.querySelector('[data-testid="business-info-save"]').click());
  expect(api.post.mock.calls[0][1].get('file').name).toBe('landlord-signature.png');
  expect(api.put).toHaveBeenCalledTimes(1);
});

test('maakt een ongedaan gemaakte tekening ook van het tekenvlak leeg', async () => {
  await act(async () => root.render(<BusinessInfo kiosk />));
  const drawing = host.querySelector('[data-testid="landlord-signature-canvas"]');
  await act(async () => drawing.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 1, clientY: 1 })));
  await act(async () => drawing.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 2, clientY: 2 })));
  const context = drawing.getContext('2d');
  context.fillRect.mockClear();
  const undo = [...host.querySelectorAll('button')].find((button) => button.textContent === 'Ongedaan maken');
  await act(async () => undo.click());
  expect(context.fillRect).toHaveBeenCalled();
  expect(host.textContent).not.toContain('Nieuwe handtekening klaar om op te slaan.');
});

test('administratie behoudt de bestaande livevoorbeelden en aparte handtekeningknop', async () => {
  await act(async () => root.render(<Branding />));
  expect(host.textContent).toContain('Kwitantie & Factuur sjabloon');
  expect(host.querySelector('[data-testid="branding-preview"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="branding-email-preview"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="landlord-signature-save"]')).not.toBeNull();
});
