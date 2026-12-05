import { openKioskPaymentPage } from './kiosk-payment-window';

let open;
const popup = () => ({
  opener: window,
  closed: false,
  close: jest.fn(),
});

beforeEach(() => { open = jest.spyOn(window, 'open'); });
afterEach(() => jest.restoreAllMocks());

test('opens the actual provider URL without a placeholder or kiosk opener', () => {
  const tab = popup();
  open.mockReturnValue(tab);
  expect(openKioskPaymentPage('https://payments.example.test/pay/123')).toBe(true);
  expect(open).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledWith('https://payments.example.test/pay/123', '_blank');
  expect(tab.opener).toBeNull();
  expect(tab.close).not.toHaveBeenCalled();
});

test.each(['blocked', 'closed'])('a %s tab reports failure instead of navigating the kiosk', (state) => {
  const tab = popup();
  open.mockReturnValue(state === 'blocked' ? null : tab);
  tab.closed = true;
  expect(openKioskPaymentPage('https://payments.example.test/pay/123')).toBe(false);
});

test('reports browser errors so the caller can show the manual fallback', () => {
  const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});
  open.mockImplementation(() => { throw new Error('Opening blocked'); });
  expect(openKioskPaymentPage('https://payments.example.test/pay/123')).toBe(false);
  expect(warning).toHaveBeenCalledWith(expect.stringContaining('Betaalvenster openen mislukt'), expect.any(Error));
});

test('rejects a provider URL that could execute code without opening a tab', () => {
  expect(() => openKioskPaymentPage('javascript:alert(1)')).toThrow('geen geldige betaalpagina');
  expect(open).not.toHaveBeenCalled();
});
