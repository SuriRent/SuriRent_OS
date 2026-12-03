import { act, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import KioskUiAdminPage, { UI_NEW } from './KioskUiAdminPage';

test('keeps the fixed create action after the scroll area while its content loads', async () => {
  let resolveContent;
  const Content = lazy(() => new Promise((resolve) => { resolveContent = resolve; }));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const onNew = jest.fn();
  window.addEventListener('kiosk-loc-new', onNew);
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(
      <KioskUiAdminPage title="Locaties" newItem={UI_NEW.locaties} newItemFixed
        onClose={jest.fn()} testId="locations">
        <Content />
      </KioskUiAdminPage>,
    ));
    const body = host.querySelector('[data-testid="locations-body"]');
    const footer = host.querySelector('[data-testid="locations-footer"]');
    const button = host.querySelector('[data-testid="locations-new"]');
    expect(body.nextElementSibling).toBe(footer);
    expect(body.contains(button)).toBe(false);
    expect(body.querySelector('.animate-spin')).not.toBeNull();

    await act(async () => resolveContent({
      default: () => <div style={{ height: 2000 }}>Geladen locaties</div>,
    }));
    expect(body.textContent).toBe('Geladen locaties');
    expect(body.nextElementSibling).toBe(footer);
    expect(host.querySelector('[data-testid="locations-new"]')).toBe(button);
    await act(async () => button.click());
    expect(onNew).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    window.removeEventListener('kiosk-loc-new', onNew);
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  }
});
