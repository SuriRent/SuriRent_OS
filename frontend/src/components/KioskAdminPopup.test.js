import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { KioskAdminPopup } from './KioskAdminPopup';

jest.mock('./KioskAdminInvoices', () => ({
  KIOSK_ADMIN_PAGES: {
    instellingen: { Page: ({ kioskContext }) => <div data-testid="settings-context">{String(kioskContext)}</div> },
    portfolio: { label: 'Huurders & appartementen', Icon: () => null, Page: () => <div data-testid="property-management-hub">Financiële dossiers</div> },
    huurders: { label: 'Huurders', Icon: () => null, Page: ({ editOnly, focusEntity, onFocusEntityConsumed, onEditOnlyClose }) => (
      editOnly ? <button type="button" onClick={onEditOnlyClose}
        data-testid="focused-tenant-edit">{focusEntity?.id || ''}</button>
        : <button type="button" onClick={onFocusEntityConsumed} data-testid="focused-tenant">{focusEntity?.id || ''}</button>
    ) },
    appartementen: { label: 'Appartementen', Icon: () => null, Page: ({ editOnly, focusEntity, onFocusEntityConsumed, onEditOnlyClose }) => (
      editOnly ? <button type="button" onClick={() => { onFocusEntityConsumed(); onEditOnlyClose(); }}
        data-testid="focused-apartment-edit">{focusEntity?.id || ''}</button>
        : <div data-testid="apartment-management-page">Appartementen beheer</div>
    ) },
  },
}));
jest.mock('../pages/vastgoed/admin/instellingenSections', () => ({
  INSTELLINGEN_SECTIONS: [{ id: 'betaalmethoden', label: 'Betaalmethoden', icon: () => null }],
}));

test('passes the kiosk context to settings opened in a popup', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    const Shell = ({ children }) => <div>{children}</div>;
    await act(async () => root.render(<KioskAdminPopup id="inst-betaalmethoden" Shell={Shell} onClose={() => {}} />));
    expect(host.querySelector('[data-testid="settings-context"]').textContent).toBe('true');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('opens the central tenant and apartment hub in the kiosk popup', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    const Shell = ({ children, surfaceClassName }) => <div data-testid="popup-shell" data-surface={surfaceClassName}>{children}</div>;
    await act(async () => root.render(<KioskAdminPopup id="portfolio" Shell={Shell} onClose={() => {}} />));
    expect(host.querySelector('[data-testid="property-management-hub"]').textContent).toBe('Financiële dossiers');
    expect(host.querySelector('[data-testid="popup-shell"]').getAttribute('data-surface')).toContain('kiosk-management-popup');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('passes a focused tenant to the embedded beheerpagina', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const consumed = jest.fn();
  try {
    const Shell = ({ children }) => <div>{children}</div>;
    await act(async () => root.render(<KioskAdminPopup id="huurders" Shell={Shell} onClose={() => {}}
      focusEntity={{ type: 'tenant', id: 'tenant-1' }} onFocusEntityConsumed={consumed} />));
    const button = host.querySelector('[data-testid="focused-tenant"]');
    expect(button.textContent).toBe('tenant-1');
    await act(async () => button.click());
    expect(consumed).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('opens tenant editing without the tenants management popup', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const close = jest.fn();
  const consumed = jest.fn();
  try {
    const Shell = ({ children }) => <div data-testid="popup-shell">{children}</div>;
    await act(async () => root.render(<KioskAdminPopup id="huurders" Shell={Shell} onClose={close}
      focusEntity={{ type: 'tenant-edit', id: 'tenant-1' }} onFocusEntityConsumed={consumed} />));
    const edit = host.querySelector('[data-testid="focused-tenant-edit"]');
    expect(edit.textContent).toBe('tenant-1');
    expect(host.querySelector('[data-testid="popup-shell"]')).toBeNull();
    await act(async () => edit.click());
    expect(consumed).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('opens apartment edit without the apartment management popup', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const close = jest.fn();
  const consumed = jest.fn();
  try {
    const Shell = ({ children }) => <div data-testid="popup-shell">{children}</div>;
    await act(async () => root.render(<KioskAdminPopup id="appartementen" Shell={Shell} onClose={close}
      focusEntity={{ type: 'apartment-edit', id: 'apt-1' }} onFocusEntityConsumed={consumed} />));
    const edit = host.querySelector('[data-testid="focused-apartment-edit"]');
    expect(edit.textContent).toBe('apt-1');
    expect(host.querySelector('[data-testid="popup-shell"]')).toBeNull();
    expect(host.querySelector('[data-testid="apartment-management-page"]')).toBeNull();
    await act(async () => edit.click());
    expect(consumed).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
