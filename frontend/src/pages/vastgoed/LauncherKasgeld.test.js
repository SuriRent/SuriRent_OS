import { act } from 'react';
import { createRoot } from 'react-dom/client';
import LauncherKasgeld from './LauncherKasgeld';

jest.mock('./admin/Kasgeld', () => function KasgeldManagerMock() {
  return <div data-testid="bookkeeping-kasgeld-manager">Boekhouding Kasgeld</div>;
});

test('toont het volledige boekhoud-Kasgeld als zelfstandige Launcher-weergave', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<LauncherKasgeld />));
    expect(host.querySelector('main')).not.toBeNull();
    expect(host.querySelector('[data-testid="bookkeeping-kasgeld-manager"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
