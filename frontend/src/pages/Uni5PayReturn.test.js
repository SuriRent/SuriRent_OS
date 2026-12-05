import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { useLocation, useNavigate } from 'react-router-dom';
import Uni5PayReturn from './Uni5PayReturn';

jest.mock('react-router-dom', () => ({
  useLocation: jest.fn(),
  useNavigate: jest.fn(),
}));

let host, root, previousAct, close, navigate;

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  close = jest.spyOn(window, 'close').mockImplementation(() => {});
  navigate = jest.fn();
  useNavigate.mockReturnValue(navigate);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  close.mockRestore();
  globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
  jest.useRealTimers();
});

test.each(['/kiosk', '/kiosk/huurder'])('returns to %s if closing the payment tab is blocked', async (pathname) => {
  useLocation.mockReturnValue({ pathname });
  await act(async () => root.render(<StrictMode><Uni5PayReturn /></StrictMode>));
  expect(close).toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
  expect(host.querySelector('a').getAttribute('href')).toBe(pathname);
  expect(host.textContent).not.toContain('Betaling gelukt');
  await act(async () => jest.advanceTimersByTime(1000));
  expect(navigate).toHaveBeenCalledTimes(1);
  expect(navigate).toHaveBeenCalledWith(pathname, { replace: true });
});

test('closing the return page cancels the fallback navigation', async () => {
  useLocation.mockReturnValue({ pathname: '/kiosk' });
  await act(async () => root.render(<Uni5PayReturn />));
  expect(close).toHaveBeenCalledTimes(1);
  await act(async () => root.render(null));
  await act(async () => jest.advanceTimersByTime(1000));
  expect(navigate).not.toHaveBeenCalled();
});
