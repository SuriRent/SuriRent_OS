import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { useWhitePageBehindModal } from './ios-status-bar';

function ModalBackground({ active }) {
  useWhitePageBehindModal(767, active);
  return null;
}

test('applies and restores the white backdrop when the active mode changes', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = {
    act: globalThis.IS_REACT_ACT_ENVIRONMENT,
    matchMedia: window.matchMedia,
    html: document.documentElement.style.backgroundColor,
    body: document.body.style.backgroundColor,
  };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia = jest.fn(() => ({ matches: true }));
  document.documentElement.style.backgroundColor = '#FF5C00';
  document.body.style.backgroundColor = '#FF5C00';
  try {
    await act(async () => root.render(<ModalBackground active={false} />));
    expect(document.body.style.backgroundColor).toBe('rgb(255, 92, 0)');

    await act(async () => root.render(<ModalBackground active />));
    expect(document.documentElement.style.backgroundColor).toBe('rgb(255, 255, 255)');
    expect(document.body.style.backgroundColor).toBe('rgb(255, 255, 255)');

    await act(async () => root.render(<ModalBackground active={false} />));
    expect(document.documentElement.style.backgroundColor).toBe('rgb(255, 92, 0)');
    expect(document.body.style.backgroundColor).toBe('rgb(255, 92, 0)');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    window.matchMedia = previous.matchMedia;
    document.documentElement.style.backgroundColor = previous.html;
    document.body.style.backgroundColor = previous.body;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous.act;
  }
});
