import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../../../lib/api';
import { KioskAdminPopup } from '../../../components/KioskAdminPopup';
import SmsHistory from './SmsHistory';

jest.mock('../../../lib/api', () => ({
  api: { get: jest.fn(), post: jest.fn(), delete: jest.fn() },
  formatError: () => 'Ophalen mislukt',
}));
jest.mock('./SmsCredit', () => () => <div data-testid="budget-balance-placeholder" />);
jest.mock('../../../components/EmbedConfirm', () => ({ hostConfirm: jest.fn() }));

test('toont bericht en appartement en verwijdert alleen geselecteerde records na bevestiging', async () => {
  const { hostConfirm } = require('../../../components/EmbedConfirm');
  hostConfirm.mockResolvedValue(true);
  api.get.mockResolvedValue({ data: [
    { id: 'one', purpose: 'Factuur', to: '+5971111111', apartment_number: 'A1', message: 'Uw factuur is klaar.', status: 'DELIVRD' },
    { id: 'two', purpose: 'Ander', to: '+5972222222', status: 'DELIVRD' },
  ] });
  api.delete.mockResolvedValue({ data: { ok: true } });
  const host = document.createElement('div');
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SmsHistory embedded />));
    expect(host.textContent).toContain('Appartement A1 · Factuur');
    expect(host.textContent).toContain('Uw factuur is klaar.');
    expect(host.textContent).toContain('Bij oudere berichten zijn tekst of appartement soms niet opgeslagen.');
    expect(host.textContent).not.toContain('SMS-tekst niet beschikbaar');
    await act(async () => host.querySelector('input[type="checkbox"]').click());
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent.includes('geselecteerd verwijderen')).click());
    expect(hostConfirm).toHaveBeenCalled();
    expect(hostConfirm.mock.calls[0][0]).toContain('kan alsnog worden afgeleverd');
    expect(api.delete).toHaveBeenCalledWith('/sms/history/one');
    expect(api.delete).not.toHaveBeenCalledWith('/sms/history/two');
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each([
  [false, 1280], [true, 400], [true, 1280],
])('toont het appartement voor het berichttype in weergave %s op %ipx', async (embedded, width) => {
  const originalWidth = window.innerWidth;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  api.get.mockResolvedValue({ data: [
    { id: 'one', apartment_number: 'B2', purpose: 'Betaalbewijs', message: 'Uw code: 1234\nhttps://example.test/geheim', status: 'DELIVRD' },
    { id: 'two', purpose: 'Oud bericht', status: 'DELIVRD' },
  ] });
  const host = document.createElement('div');
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SmsHistory embedded={embedded} />));
    expect(host.textContent).toContain('Appartement B2 · Betaalbewijs');
    expect(host.textContent).toContain('Uw code: 1234\nhttps://example.test/geheim');
    expect(host.textContent).toContain('Bij oudere berichten zijn tekst of appartement soms niet opgeslagen.');
    expect(host.textContent).not.toContain('SMS-tekst niet beschikbaar');
  } finally {
    await act(async () => root.unmount());
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('selecteert en verwijdert alle geladen berichten alleen na bevestiging', async () => {
  api.get.mockResolvedValue({ data: [
    { id: 'one', purpose: 'Eerste', status: 'DELIVRD' },
    { id: 'two', purpose: 'Tweede', status: 'sending' },
  ] });
  api.delete.mockClear().mockResolvedValue({ data: { ok: true } });
  const { hostConfirm } = require('../../../components/EmbedConfirm');
  hostConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SmsHistory />));
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Alle 2 geladen SMS selecteren').click());
    expect([...host.querySelectorAll('input[type="checkbox"]')].every((input) => input.checked)).toBe(true);
    const remove = () => [...host.querySelectorAll('button')].find((button) => button.textContent.includes('geselecteerd verwijderen')).click();
    await act(async () => remove());
    expect(api.delete).not.toHaveBeenCalled();
    await act(async () => remove());
    expect(api.delete).toHaveBeenCalledWith('/sms/history/one');
    expect(api.delete).toHaveBeenCalledWith('/sms/history/two');
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('laadt oudere records met een stabiele cursor en kan ze verwijderen', async () => {
  const firstPage = Array.from({ length: 100 }, (_, index) => ({
    id: `record-${index}`, created_at: '2026-01-01T10:00:00Z', purpose: 'Nieuw', status: 'DELIVRD',
  }));
  api.get.mockImplementation((url, options) => Promise.resolve({ data: options
    ? [{ id: 'old', created_at: '2025-01-01T10:00:00Z', purpose: 'Oud', status: 'DELIVRD', fallback_status: 'pending' }]
    : firstPage }));
  api.delete.mockResolvedValue({ data: { ok: true } });
  const { hostConfirm } = require('../../../components/EmbedConfirm');
  hostConfirm.mockResolvedValue(true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SmsHistory />));
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Oudere SMS laden').click());
    expect(api.get).toHaveBeenCalledWith('/sms/history', { params: {
      before: '2026-01-01T10:00:00Z', before_id: 'record-99',
    } });
    expect(host.textContent).toContain('Oud');
    expect(host.textContent).not.toContain('Oudere SMS laden');
    await act(async () => host.querySelector('[aria-label="Selecteer SMS Oud "]').click());
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent.includes('geselecteerd verwijderen')).click());
    expect(api.delete).toHaveBeenCalledWith('/sms/history/old');
  } finally {
    await act(async () => root.unmount());
    api.get.mockReset();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('gaat door met verwijderen als één geselecteerd record niet kan worden verwijderd', async () => {
  api.get.mockResolvedValue({ data: [
    { id: 'one', purpose: 'Eerste', status: 'DELIVRD' },
    { id: 'two', purpose: 'Tweede', status: 'DELIVRD' },
  ] });
  api.delete.mockRejectedValueOnce(new Error('Niet gevonden')).mockResolvedValueOnce({ data: { ok: true } });
  const { hostConfirm } = require('../../../components/EmbedConfirm');
  hostConfirm.mockResolvedValue(true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SmsHistory />));
    await act(async () => host.querySelectorAll('input[type="checkbox"]').forEach((input) => input.click()));
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent.includes('geselecteerd verwijderen')).click());
    expect(api.delete).toHaveBeenCalledWith('/sms/history/one');
    expect(api.delete).toHaveBeenCalledWith('/sms/history/two');
    expect(host.querySelector('[role="alert"]').textContent).toContain('Ophalen mislukt');
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('vernieuwt automatisch de opgeslagen afleverstatus', async () => {
  jest.useFakeTimers();
  api.get.mockResolvedValueOnce({ data: [{ purpose: 'Test', status: 'ACK' }] })
    .mockResolvedValueOnce({ data: [{ purpose: 'Test', status: 'DELIVRD' }] });
  const host = document.createElement('div');
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SmsHistory />));
    expect(host.textContent).toContain('Onderweg');
    await act(async () => { jest.advanceTimersByTime(15000); });
    expect(host.textContent).toContain('Afgeleverd');
  } finally {
    await act(async () => root.unmount());
    jest.useRealTimers();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('haalt de status van een BudgetSMS-bericht op en toont de kosten', async () => {
  api.get.mockResolvedValue({ data: [{
    status_id: 'record', purpose: 'Test', to: '+5971234567', status: 'DELIVRD',
    cost_eur: '0.055', segments: 1, created_at: '2026-01-01T10:00:00Z',
  }] });
  api.post.mockResolvedValue({ data: { ok: true } });
  const host = document.createElement('div');
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SmsHistory />));
    expect(host.querySelector('[data-testid="budget-balance-placeholder"]')).not.toBeNull();
    expect(host.textContent).toContain('Kosten: € 0.055');
    const button = [...host.querySelectorAll('button')].find((item) => item.textContent === 'Status ophalen');
    await act(async () => button.click());
    expect(api.post).toHaveBeenLastCalledWith('/sms/history/record/status');
    expect(api.get).toHaveBeenLastCalledWith('/sms/history');
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each([400, 1280])('toont afzonderlijke WhatsApp-status bij mislukte SMS op %ipx', async (width) => {
  const originalWidth = window.innerWidth;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  api.get.mockResolvedValue({ data: [
    { purpose: 'Herinnering', to: '+5971111111', status: 'UNDELIV', fallback_status: 'accepted' },
    { purpose: 'Herstelcode', to: '+5972222222', status: 'rejected', fallback_status: 'expired' },
    { purpose: 'Factuur', to: '+5973333333', status: 'DELIVRD', fallback_status: 'pending' },
    { purpose: 'Oud bericht', to: '+5974444444', status: 'FAILED', fallback_status: 'pending' },
  ] });
  const host = document.createElement('div');
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SmsHistory embedded />));
    expect(host.textContent).toContain('Niet afgeleverd');
    expect(host.textContent).toContain('WhatsApp aangenomen door Messente');
    expect(host.textContent).toContain('WhatsApp-terugval verlopen');
    expect(host.textContent).toContain('WhatsApp-terugval niet meer actief');
    expect(host.textContent).not.toContain('WhatsApp na mislukte SMS');
  } finally {
    await act(async () => root.unmount());
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('toont afleverstatus en ververst het SMS-overzicht', async () => {
  api.get.mockResolvedValueOnce({ data: [{
    purpose: 'Betaalbewijs', to: '+5971234567', status: 'accepted', created_at: '2026-01-01T10:00:00Z',
  }] }).mockResolvedValueOnce({ data: [{
    purpose: 'Betaalbewijs', to: '+5971234567', status: 'DELIVRD', created_at: '2026-01-01T10:00:00Z',
  }] });
  const host = document.createElement('div');
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SmsHistory />));
    expect(host.textContent).toContain('Aangenomen door aanbieder');
    expect(host.textContent).toContain('+5971234567');
    await act(async () => host.querySelector('button').click());
    expect(host.textContent).toContain('Afgeleverd');
    expect(api.get).toHaveBeenLastCalledWith('/sms/history');
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('kiosk toont geen statistiekkaarten en behoudt statusfilters', async () => {
  const width = window.innerWidth;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 400 });
  api.get.mockResolvedValue({ data: [
    { id: 'delivered', purpose: 'Factuur', to: '+5971111111', status: 'DELIVRD' },
    { id: 'failed', purpose: 'Herinnering', to: '+5972222222', status: 'UNDELIV' },
  ] });
  const host = document.createElement('div');
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SmsHistory embedded />));
    expect(host.querySelector('[data-testid="sms-fx-stats"]')).toBeNull();
    expect(host.querySelector('[data-testid="sms-list-panel"]')).not.toBeNull();
    expect(host.textContent).toContain('+5971111111');
    expect(host.textContent).toContain('+5972222222');
    await act(async () => host.querySelector('[data-testid="sms-filter-issues"]').click());
    expect(host.textContent).not.toContain('+5971111111');
    expect(host.textContent).toContain('+5972222222');
    expect(host.querySelector('[data-testid="sms-refresh"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('desktop toont afzonderlijke berichten met zoeken, filters en paginering', async () => {
  const width = window.innerWidth;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  api.get.mockResolvedValue({ data: [
    ...Array.from({ length: 10 }, (_, index) => ({
      purpose: `Bericht ${index}`, to: '+5971111111', status: index === 9 ? 'FAILED' : 'DELIVRD',
    })),
    ...Array.from({ length: 8 }, (_, index) => ({ purpose: 'Factuur', to: `+597222222${index}`, status: 'accepted' })),
  ] });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const onClose = jest.fn();
  const Shell = ({ children, headerAction }) => <div><header>{headerAction || <button onClick={onClose}>Sluiten</button>}</header>{children}</div>;
  try {
    await act(async () => root.render(<KioskAdminPopup id="sms" Shell={Shell} onClose={onClose} />));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(host.querySelectorAll('[data-testid^="sms-row-"]')).toHaveLength(8);
    await act(async () => host.querySelector('[aria-label="Pagina 2"]').click());
    expect(host.querySelectorAll('[data-testid^="sms-row-"]')).toHaveLength(8);
    await act(async () => host.querySelector('[data-testid="sms-filter-issues"]').click());
    expect(host.querySelectorAll('[data-testid^="sms-row-"]')).toHaveLength(1);
    expect(host.querySelector('[data-testid^="sms-row-"]').textContent).toContain('Bericht 9');
    expect(host.querySelector('[data-testid="kiosk-sms-table"]')).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    const search = host.querySelector('[data-testid="sms-search"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'niet aanwezig');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelector('[data-testid="sms-empty"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('desktop houdt onbekende ontvangers apart en toont laadfouten', async () => {
  const width = window.innerWidth;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  api.get.mockResolvedValueOnce({ data: [
    { purpose: 'Eerste', status: 'UNKNOWN' }, { purpose: 'Tweede', status: 'UNKNOWN' },
  ] }).mockRejectedValueOnce(new Error('Netwerkfout'));
  const host = document.createElement('div');
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<SmsHistory embedded />));
    expect(host.querySelectorAll('[data-testid^="sms-row-"]')).toHaveLength(2);
    await act(async () => host.querySelector('[data-testid="sms-refresh"]').click());
    expect(host.querySelector('[role="alert"]').textContent).toContain('Ophalen mislukt');
  } finally {
    await act(async () => root.unmount());
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
