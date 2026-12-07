import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { useClearBeheerBadgeOnOpen } from './pwa';

jest.mock('react-router-dom', () => ({ useLocation: () => ({ pathname: '/' }) }));

function Harness() {
  useClearBeheerBadgeOnOpen();
  return null;
}

let host, root, previous, serviceWorker, standalone, hidden;
beforeEach(() => {
  previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  serviceWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
  standalone = window.matchMedia;
  hidden = Object.getOwnPropertyDescriptor(document, 'hidden');
  window.matchMedia = () => ({ matches: true });
  localStorage.setItem('pwa_preferred_role', 'admin');
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  if (serviceWorker) Object.defineProperty(navigator, 'serviceWorker', serviceWorker);
  else delete navigator.serviceWorker;
  if (hidden) Object.defineProperty(document, 'hidden', hidden);
  else delete document.hidden;
  window.matchMedia = standalone;
  localStorage.removeItem('pwa_preferred_role');
  globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
});

test('clears on opening and returning from background', async () => {
  const postMessage = jest.fn();
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { controller: { postMessage } } });
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  await act(async () => root.render(<Harness />));
  expect(postMessage).toHaveBeenCalledTimes(1);
  Object.defineProperty(document, 'hidden', { configurable: true, value: true });
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  expect(postMessage).toHaveBeenCalledTimes(2);
});

test('clears when the worker becomes ready without a controller', async () => {
  const postMessage = jest.fn();
  let resolve;
  const ready = new Promise((r) => { resolve = r; });
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { controller: null, ready } });
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  await act(async () => root.render(<Harness />));
  await act(async () => resolve({ active: { postMessage } }));
  expect(postMessage).toHaveBeenCalledWith({ type: 'CLEAR_BADGE' });
});
