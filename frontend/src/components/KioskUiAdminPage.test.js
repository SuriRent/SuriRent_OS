import { act, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import KioskUiAdminPage, { UI_NEW } from './KioskUiAdminPage';
import { UiInvoicesList } from './KioskInvoicesUi';

test('places an extra header action next to the close button', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const onClose = jest.fn();
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(
      <KioskUiAdminPage title="Kasgeld" onClose={onClose} testId="cash"
        headerExtra={<button type="button">Kas tellen</button>}>
        Inhoud
      </KioskUiAdminPage>,
    ));
    const close = host.querySelector('[data-testid="cash-close"]');
    expect(close.previousElementSibling.textContent).toBe('Kas tellen');
    await act(async () => close.click());
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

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

test('invoice management starts with its list instead of statistics and keeps its actions', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const generate = jest.fn();
  const setTab = jest.fn();
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(
      <KioskUiAdminPage title="Facturen" newItem={UI_NEW.facturen} newItemFixed onClose={jest.fn()} testId="invoices">
        <UiInvoicesList groups={[]} s={{ totalOpenAmount: 125, openCount: 2, allCount: 3 }} month="december"
          q="" setQ={jest.fn()} tab="all" setTab={setTab}
          tabs={[{ v: 'all', label: 'Alle', key: 'allCount' }, { v: 'open', label: 'Open', key: 'openCount' }]}
          severity="" setSeverity={jest.fn()} data={{}} credits={{}} creditOf={jest.fn()}
          onOpen={jest.fn()} onRemind={jest.fn()} generate={generate} busy={false} />
      </KioskUiAdminPage>,
    ));
    expect(host.querySelector('[data-testid="kiosk-inv-mobile-stats"]')).toBeNull();
    expect(host.querySelector('[data-testid="kiosk-ui-invoices"]').firstElementChild)
      .toBe(host.querySelector('[data-testid="kiosk-inv-recent"]'));
    expect(host.querySelector('[data-testid="kiosk-inv-search-mobile"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="invoices-new"]')).not.toBeNull();
    await act(async () => host.querySelector('[data-testid="kiosk-inv-mobile-filter-open"]').click());
    expect(setTab).toHaveBeenCalledWith('open');
    await act(async () => host.querySelector('[data-testid="kiosk-inv-generate-mobile"]').click());
    expect(generate).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
