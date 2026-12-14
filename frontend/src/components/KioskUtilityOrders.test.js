import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../lib/api';
import KioskUtilityOrders from './KioskUtilityOrders';
import { hostConfirm } from './EmbedConfirm';

jest.mock('./EmbedConfirm', () => ({ hostConfirm: jest.fn() }));

const account = { provider: 'ebs', customer_number: '001', connection_number: '002', address: 'Straat', name: '' };
const overview = {
  company_id: 'test-company', accounts: [{ ...account, id: 'a1' }],
  bills: [{ id: 'b1', account_id: 'a1', account, period: '2026-03', amount_cents: 1025, status: 'open' }],
  employees: [{ id: 'e1', name: 'Werknemer', phone: '+5971234567' },
    { id: 'e2', name: 'Collega', phone: '+5971234568' }], orders: [],
};
const shell = ({ children, footer, footerClassName, surfaceClassName }) => <div className={surfaceClassName}><div data-testid="kiosk-utility-orders-body">{children}</div>
  {footer && <div data-testid="shell-footer" className={footerClassName}>{footer}</div>}</div>;
const clickText = (host, text) => [...host.querySelectorAll('button')].find((item) => item.textContent.trim() === text).click();

test.each([
  ['accepted', 'Aangeboden aan sms-provider'],
  ['whatsapp_accepted', 'SMS mislukt; WhatsApp aangeboden aan Messente'],
])('retries an uncertain order and shows actual channel: %s', async (status, statusLabel) => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousCrypto = globalThis.crypto;
  const previousCreateObjectURL = URL.createObjectURL;
  const previousRevokeObjectURL = URL.revokeObjectURL;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.crypto = { randomUUID: () => '820cc141-4bd0-4c33-80b1-e77bb38747a9' };
  URL.createObjectURL = jest.fn(() => 'blob:receipt');
  URL.revokeObjectURL = jest.fn();
  const order = { id: 'order-1', created_at: '2026-03-01', bills: overview.bills,
    recipients: [{ employee_id: 'e1', name: 'Werknemer', sms: { status } }], printing: { status: 'unavailable' } };
  const get = jest.spyOn(api, 'get').mockImplementation((url) => Promise.resolve({
    data: url.endsWith('/receipt') ? { lines: [{ text: 'BETAALOPDRACHT', bold: true, align: 'center' }] }
      : url.endsWith('/receipt-image') ? new Blob(['image']) : overview,
  }));
  const post = jest.spyOn(api, 'post').mockRejectedValueOnce(new Error('Netwerkfout'))
    .mockImplementationOnce(() => { overview.orders = [order]; return Promise.resolve({ data: order }); });
  try {
    await act(async () => root.render(<KioskUtilityOrders Shell={shell} onClose={jest.fn()} />));
    expect(host.querySelector('.kiosk-management-popup')).not.toBeNull();
    await act(async () => clickText(host, 'Betaalopdracht'));
    const checks = host.querySelectorAll('input[type="checkbox"]');
    await act(async () => { checks[0].click(); checks[1].click(); checks[2].click(); });
    await act(async () => clickText(host, 'Betaalopdracht maken en versturen'));
    expect(host.querySelector('[role="alert"]')?.textContent || '').toBe('Netwerkfout');
    expect(post).toHaveBeenCalled();
    const first = post.mock.calls[0][1];
    expect(first.bill_ids).toEqual(['b1']);
    expect(first.employee_ids).toEqual(['e1', 'e2']);
    expect(JSON.parse(localStorage.getItem('utility-order-pending:test-company'))).toEqual(first);
    expect(host.textContent).toContain('eerdere opdracht is onbevestigd');
    await act(async () => clickText(host, 'Opdracht opnieuw controleren'));
    expect(post.mock.calls[1][1]).toEqual(first);
    expect(localStorage.getItem('utility-order-pending:test-company')).toBeNull();
    expect(host.textContent).toContain(statusLabel);
    expect(host.textContent).toContain('Niet beschikbaar');
    expect(host.textContent).toContain('BETAALOPDRACHT');
    expect(host.querySelector('img[alt^="Betaalopdracht"]').getAttribute('src')).toBe('blob:receipt');
    expect(get).toHaveBeenCalledWith('/utility-orders/order-1/receipt-image', { responseType: 'blob' });
  } finally {
    await act(async () => root.unmount());
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:receipt');
    host.remove(); get.mockRestore(); post.mockRestore(); localStorage.removeItem('utility-order-pending:test-company');
    overview.orders = [];
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    globalThis.crypto = previousCrypto;
    URL.createObjectURL = previousCreateObjectURL;
    URL.revokeObjectURL = previousRevokeObjectURL;
  }
});

test('paid status is changed without creating a cash transaction', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: overview });
  const put = jest.spyOn(api, 'put').mockResolvedValue({ data: {} });
  try {
    await act(async () => root.render(<KioskUtilityOrders Shell={shell} onClose={jest.fn()} />));
    await act(async () => clickText(host, 'Markeer als betaald'));
    expect(put).toHaveBeenCalledWith('/utility-orders/bills/b1/paid', { paid: true });
    expect(host.textContent).toContain('Het kasgeld is niet gewijzigd.');
  } finally {
    await act(async () => root.unmount());
    host.remove(); get.mockRestore(); put.mockRestore(); localStorage.removeItem('utility-order-pending:test-company');
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('mobile new bill action stays in the footer only on the bills tab', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const width = window.innerWidth;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.innerWidth = 375;
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: overview });
  try {
    await act(async () => root.render(<KioskUtilityOrders Shell={shell} onClose={jest.fn()} />));
    const footer = host.querySelector('[data-testid="shell-footer"]');
    const body = host.querySelector('[data-testid="kiosk-utility-orders-body"]');
    body.scrollTo = jest.fn();
    expect(footer.className).toContain('md:hidden');
    expect(footer.querySelector('[data-testid="kiosk-utility-new-bill-mobile"]')).not.toBeNull();
    await act(async () => footer.querySelector('button').click());
    expect(host.textContent).toContain('Maandrekening boeken');
    expect(body.scrollTo).toHaveBeenCalled();
    const form = host.querySelector('input[type="month"]').closest('form');
    form.scrollIntoView = jest.fn();
    form.getBoundingClientRect = () => ({ top: 300 });
    body.getBoundingClientRect = () => ({ top: 100 });
    body.scrollTop = 20;
    const amount = host.querySelector('input[inputmode="decimal"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(amount, '123');
      amount.dispatchEvent(new Event('input', { bubbles: true }));
      footer.querySelector('button').click();
    });
    expect(amount.value).toBe('123');
    expect(body.scrollTo).toHaveBeenLastCalledWith({ top: 220, behavior: 'smooth' });
    expect(form.scrollIntoView).not.toHaveBeenCalled();
    await act(async () => clickText(host, 'Annuleren'));
    expect(host.textContent).not.toContain('Maandrekening boeken');
    await act(async () => clickText(host, 'Aansluitingen'));
    expect(host.querySelector('[data-testid="shell-footer"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove(); get.mockRestore(); localStorage.removeItem('utility-order-pending:test-company');
    window.innerWidth = width; globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('mobile bill form submits the selected month', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: overview });
  const post = jest.spyOn(api, 'post').mockResolvedValue({ data: {} });
  try {
    await act(async () => root.render(<KioskUtilityOrders Shell={shell} onClose={jest.fn()} />));
    await act(async () => host.querySelector('[data-testid="kiosk-utility-new-bill-mobile"]').click());
    const form = host.querySelector('input[type="month"]').closest('form');
    await act(async () => {
      const select = form.querySelector('select');
      select.value = 'a1';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      const month = form.querySelector('input[type="month"]');
      setValue.call(month, '2026-02');
      month.dispatchEvent(new Event('input', { bubbles: true }));
      const amount = form.querySelector('input[inputmode="decimal"]');
      setValue.call(amount, '123');
      amount.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(post).toHaveBeenCalledWith('/utility-orders/bills', { account_id: 'a1', period: '2026-02', amount: '123' });
  } finally {
    await act(async () => root.unmount());
    host.remove(); get.mockRestore(); post.mockRestore(); localStorage.removeItem('utility-order-pending:test-company');
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('mobile amount field scrolls into view when the keyboard resizes the viewport', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const width = window.innerWidth;
  const viewportDescriptor = Object.getOwnPropertyDescriptor(window, 'visualViewport');
  const viewport = new EventTarget();
  viewport.height = 780;
  viewport.offsetTop = 0;
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
  let nextFrame = 0;
  const frames = new Map();
  const raf = jest.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    const id = ++nextFrame;
    frames.set(id, callback);
    return id;
  });
  const cancel = jest.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => frames.delete(id));
  const flushFrames = () => {
    for (let i = 0; i < 2; i += 1) {
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach((callback) => callback());
    }
  };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.innerWidth = 375;
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: overview });
  try {
    await act(async () => root.render(<KioskUtilityOrders Shell={shell} onClose={jest.fn()} />));
    await act(async () => host.querySelector('[data-testid="kiosk-utility-new-bill-mobile"]').click());
    const body = host.querySelector('[data-testid="kiosk-utility-orders-body"]');
    const amount = host.querySelector('input[inputmode="decimal"]');
    let bodyBottom = 500;
    body.getBoundingClientRect = () => ({ top: 100, bottom: bodyBottom });
    amount.getBoundingClientRect = () => ({ top: 420, bottom: 464 });
    body.scrollTop = 40;
    await act(async () => { amount.focus(); flushFrames(); });
    expect(body.scrollTop).toBe(40);
    bodyBottom = 300;
    viewport.height = 360;
    await act(async () => { viewport.dispatchEvent(new Event('resize')); flushFrames(); });
    expect(body.scrollTop).toBe(216);
    await act(async () => { amount.blur(); viewport.dispatchEvent(new Event('resize')); flushFrames(); });
    expect(body.scrollTop).toBe(216);
  } finally {
    await act(async () => root.unmount());
    host.remove(); get.mockRestore(); raf.mockRestore(); cancel.mockRestore();
    if (viewportDescriptor) Object.defineProperty(window, 'visualViewport', viewportDescriptor);
    else delete window.visualViewport;
    localStorage.removeItem('utility-order-pending:test-company');
    window.innerWidth = width; globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each([375, 1280])('bills use searchable, filterable pages and retain editing actions at width %s', async (screenWidth) => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const width = window.innerWidth;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.innerWidth = screenWidth;
  const bills = Array.from({ length: 10 }, (_, index) => ({
    ...overview.bills[0], id: `bill-${index}`, account: { ...account, customer_number: `klant-${index}` },
    status: index >= 8 ? 'paid' : 'open',
  }));
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { ...overview, bills } });
  const put = jest.spyOn(api, 'put').mockResolvedValue({ data: {} });
  try {
    await act(async () => root.render(<KioskUtilityOrders Shell={shell} onClose={jest.fn()} />));
    const table = () => host.querySelector('[data-testid="kiosk-utility-bills-table"]');
    expect(table().querySelectorAll('tbody tr')).toHaveLength(8);
    expect(host.textContent).toContain('Toont 1 tot 8 van 10 rekeningen');
    expect(host.textContent).not.toContain('Maandrekening boeken');
    await act(async () => host.querySelector('[aria-label="Pagina 2"]').click());
    expect(table().querySelectorAll('tbody tr')).toHaveLength(2);
    expect(table().textContent).toContain('klant-9');
    const search = host.querySelector('[aria-label="Zoek nutsrekening"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'klant-1');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(table().querySelectorAll('tbody tr')).toHaveLength(1);
    expect(table().textContent).toContain('klant-1');
    await act(async () => host.querySelector('[aria-label="Zoekopdracht wissen"]').click());
    await act(async () => clickText(host, 'Betaald (2)'));
    expect(table().querySelectorAll('tbody tr')).toHaveLength(2);
    await act(async () => clickText(host, 'Weer openzetten'));
    expect(put).toHaveBeenCalledWith('/utility-orders/bills/bill-8/paid', { paid: false });
    await act(async () => clickText(host, 'Openstaand (8)'));
    await act(async () => host.querySelector('[aria-label="Aanpassen"]').click());
    expect(host.textContent).toContain('Rekening aanpassen');
    expect(host.querySelector('input[inputmode="decimal"]').value).toBe('10.25');
    await act(async () => clickText(host, 'Annuleren'));
    expect(host.textContent).not.toContain('Rekening aanpassen');
    await act(async () => clickText(host, 'Nieuwe rekening'));
    expect(host.textContent).toContain('Maandrekening boeken');
  } finally {
    await act(async () => root.unmount());
    host.remove(); get.mockRestore(); put.mockRestore(); localStorage.removeItem('utility-order-pending:test-company');
    window.innerWidth = width;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('mobile protects bills linked to cash transactions', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const width = window.innerWidth;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.innerWidth = 375;
  const bills = [
    { ...overview.bills[0], id: 'processing', utility_cash_id: 'cash-1', utility_cash_processing: true },
    { ...overview.bills[0], id: 'paid', status: 'paid', utility_cash_id: 'cash-2' },
  ];
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { ...overview, bills } });
  const put = jest.spyOn(api, 'put');
  try {
    await act(async () => root.render(<KioskUtilityOrders Shell={shell} onClose={jest.fn()} />));
    expect(host.textContent).toContain('Wordt verwerkt');
    expect(host.textContent).toContain('Via kasmutatie');
    expect(host.querySelector('[aria-label="Aanpassen"]').disabled).toBe(true);
    expect(host.querySelector('[aria-label="Markeer als betaald"]').disabled).toBe(true);
    expect(host.querySelector('[aria-label="Weer openzetten"]').disabled).toBe(true);
    await act(async () => clickText(host, 'Betaalopdracht'));
    expect(host.querySelector('[data-testid="kiosk-utility-order-bills-table"] input')).toBeNull();
    expect(put).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove(); get.mockRestore(); put.mockRestore(); localStorage.removeItem('utility-order-pending:test-company');
    window.innerWidth = width;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each([375, 1280])('accounts support search, paging and editing at width %s', async (screenWidth) => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const width = window.innerWidth;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.innerWidth = screenWidth;
  const accounts = Array.from({ length: 10 }, (_, index) => ({ ...account, id: `a${index}`, customer_number: `klant-${index}` }));
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { ...overview, accounts } });
  const put = jest.spyOn(api, 'put').mockResolvedValue({ data: {} });
  try {
    await act(async () => root.render(<KioskUtilityOrders Shell={shell} onClose={jest.fn()} />));
    await act(async () => clickText(host, 'Aansluitingen'));
    const table = () => host.querySelector('[data-testid="kiosk-utility-accounts-table"]');
    expect(table().querySelectorAll('tbody tr')).toHaveLength(8);
    expect(host.textContent).not.toContain('Aansluiting toevoegen');
    await act(async () => host.querySelector('[aria-label="Pagina 2"]').click());
    expect(table().textContent).toContain('klant-9');
    const search = host.querySelector('[aria-label="Zoek aansluiting"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'klant-9');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(table().querySelectorAll('tbody tr')).toHaveLength(1);
    await act(async () => clickText(host, 'Bewerken'));
    expect(host.textContent).toContain('Aansluiting bewerken');
    expect(host.querySelector('input[maxlength="80"]').value).toBe('klant-9');
    await act(async () => host.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(put).toHaveBeenCalledWith('/utility-orders/accounts/a9', { ...account, customer_number: 'klant-9' });
    expect(host.textContent).not.toContain('Aansluiting bewerken');
    await act(async () => clickText(host, 'Nieuwe aansluiting'));
    expect(host.textContent).toContain('Aansluiting toevoegen');
    await act(async () => clickText(host, 'Annuleren'));
    expect(host.textContent).not.toContain('Aansluiting toevoegen');
  } finally {
    await act(async () => root.unmount());
    host.remove(); get.mockRestore(); put.mockRestore(); localStorage.removeItem('utility-order-pending:test-company');
    window.innerWidth = width; globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each([375, 1280])('order keeps selections across pages and searches at width %s', async (screenWidth) => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousCrypto = globalThis.crypto;
  const width = window.innerWidth;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.crypto = { randomUUID: () => '820cc141-4bd0-4c33-80b1-e77bb38747a9' };
  window.innerWidth = screenWidth;
  const bills = Array.from({ length: 10 }, (_, index) => ({
    ...overview.bills[0], id: `b${index}`, account: { ...account, customer_number: `klant-${index}` },
  }));
  const employees = Array.from({ length: 10 }, (_, index) => ({ id: `e${index}`, name: `Medewerker ${index}`, phone: '+5971234567' }));
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { ...overview, bills, employees } });
  const post = jest.spyOn(api, 'post').mockRejectedValue(new Error('Netwerkfout'));
  try {
    await act(async () => root.render(<KioskUtilityOrders Shell={shell} onClose={jest.fn()} />));
    await act(async () => clickText(host, 'Betaalopdracht'));
    await act(async () => {
      host.querySelector('[aria-label="Selecteer EBS · klant-0 · 002 · Straat 2026-03"]').click();
      host.querySelector('[aria-label="Selecteer medewerker Medewerker 0"]').click();
    });
    await act(async () => {
      host.querySelector('nav[aria-label="Pagina\'s openstaande rekeningen"] [aria-label="Pagina 2"]').click();
      host.querySelector('nav[aria-label="Pagina\'s medewerkers"] [aria-label="Pagina 2"]').click();
    });
    await act(async () => {
      host.querySelector('[aria-label="Selecteer EBS · klant-9 · 002 · Straat 2026-03"]').click();
      host.querySelector('[aria-label="Selecteer medewerker Medewerker 9"]').click();
    });
    const search = host.querySelector('[aria-label="Zoek openstaande rekening"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'klant-9');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.textContent).toContain('SRD 20,50');
    expect(host.querySelector('[aria-label="Selecteer EBS · klant-9 · 002 · Straat 2026-03"]').checked).toBe(true);
    await act(async () => clickText(host, 'Betaalopdracht maken en versturen'));
    expect(post.mock.calls[0][1].bill_ids).toEqual(['b0', 'b9']);
    expect(post.mock.calls[0][1].employee_ids).toEqual(['e0', 'e9']);
    expect(host.querySelector('[aria-label="Selecteer EBS · klant-9 · 002 · Straat 2026-03"]').disabled).toBe(true);
    expect(host.textContent).toContain('eerdere opdracht is onbevestigd');
  } finally {
    await act(async () => root.unmount());
    host.remove(); get.mockRestore(); post.mockRestore(); localStorage.removeItem('utility-order-pending:test-company');
    window.innerWidth = width; globalThis.crypto = previousCrypto; globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each([375, 1280])('history supports paging, searching and opening a receipt at width %s', async (screenWidth) => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousCreateObjectURL = URL.createObjectURL;
  const previousRevokeObjectURL = URL.revokeObjectURL;
  const width = window.innerWidth;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.innerWidth = screenWidth;
  URL.createObjectURL = jest.fn(() => 'blob:history');
  URL.revokeObjectURL = jest.fn();
  const orders = Array.from({ length: 10 }, (_, index) => ({
    id: `order-${index}`, created_at: '2026-03-01', bills: overview.bills,
    recipients: [{ employee_id: `e${index}`, name: `Persoon ${index}`, sms: { status: 'accepted' } }],
    printing: { status: 'unavailable' },
  }));
  const get = jest.spyOn(api, 'get').mockImplementation((url) => Promise.resolve({
    data: url.endsWith('/receipt') ? { lines: [{ text: 'BETAALOPDRACHT' }] }
      : url.endsWith('/receipt-image') ? new Blob(['image']) : { ...overview, orders },
  }));
  try {
    await act(async () => root.render(<KioskUtilityOrders Shell={shell} onClose={jest.fn()} />));
    await act(async () => clickText(host, 'Geschiedenis'));
    const table = () => host.querySelector('[data-testid="kiosk-utility-history-table"]');
    expect(table().querySelectorAll('tbody tr')).toHaveLength(8);
    await act(async () => host.querySelector('[aria-label="Pagina 2"]').click());
    expect(table().textContent).toContain('Persoon 9');
    const search = host.querySelector('[aria-label="Zoek betaalopdracht"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'Persoon 9');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(table().querySelectorAll('tbody tr')).toHaveLength(1);
    expect(table().textContent).toContain('Aangeboden aan sms-provider');
    expect(table().textContent).toContain('Niet beschikbaar');
    await act(async () => clickText(host, 'Bon bekijken'));
    expect(get).toHaveBeenCalledWith('/utility-orders/order-9/receipt-image', { responseType: 'blob' });
    expect(host.querySelector('img[alt^="Betaalopdracht"]').getAttribute('src')).toBe('blob:history');
    expect(host.textContent).toContain('BETAALOPDRACHT');
  } finally {
    await act(async () => root.unmount());
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:history');
    host.remove(); get.mockRestore(); localStorage.removeItem('utility-order-pending:test-company');
    URL.createObjectURL = previousCreateObjectURL; URL.revokeObjectURL = previousRevokeObjectURL;
    window.innerWidth = width; globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test.each([375, 1280])('history removal confirms and preserves the other data at width %s', async (width) => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousWidth = window.innerWidth;
  const previousCreateObjectURL = URL.createObjectURL;
  const previousRevokeObjectURL = URL.revokeObjectURL;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.innerWidth = width;
  URL.createObjectURL = jest.fn(() => 'blob:history-delete');
  URL.revokeObjectURL = jest.fn();
  const order = { id: 'order-1', created_at: '2026-03-01', bills: overview.bills,
    recipients: [{ employee_id: 'e1', name: 'Werknemer', sms: { status: 'accepted' } }], printing: { status: 'queued' } };
  let orders = [order];
  const get = jest.spyOn(api, 'get').mockImplementation((url) => Promise.resolve({
    data: url.endsWith('/receipt') ? { lines: [{ text: 'BETAALOPDRACHT' }] }
      : url.endsWith('/receipt-image') ? new Blob(['image']) : { ...overview, orders },
  }));
  const remove = jest.spyOn(api, 'delete').mockImplementation(async () => { orders = []; return { data: { ok: true } }; });
  hostConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  try {
    await act(async () => root.render(<KioskUtilityOrders Shell={shell} onClose={jest.fn()} />));
    await act(async () => clickText(host, 'Geschiedenis'));
    await act(async () => clickText(host, 'Bon bekijken'));
    const removeButton = () => host.querySelector('[aria-label="Verwijder betaalopdracht uit geschiedenis"]');
    await act(async () => removeButton().click());
    expect(remove).not.toHaveBeenCalled();
    expect(host.querySelector('img[alt^="Betaalopdracht"]')).not.toBeNull();
    await act(async () => removeButton().click());
    expect(hostConfirm.mock.calls[0][0]).toContain('De rekeningen en de eerder verstuurde bonlinks blijven bestaan');
    expect(remove).toHaveBeenCalledWith('/utility-orders/order-1');
    expect(host.querySelector('img[alt^="Betaalopdracht"]')).toBeNull();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:history-delete');
    expect(host.textContent).toContain('Nog geen betaalopdrachten.');
    expect(host.textContent).toContain('De rekeningen zijn niet gewijzigd.');
    await act(async () => clickText(host, 'Rekeningen'));
    expect(host.textContent).toContain('10,25');
  } finally {
    await act(async () => root.unmount());
    host.remove(); get.mockRestore(); remove.mockRestore(); hostConfirm.mockReset();
    localStorage.removeItem('utility-order-pending:test-company');
    URL.createObjectURL = previousCreateObjectURL; URL.revokeObjectURL = previousRevokeObjectURL;
    window.innerWidth = previousWidth; globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('history removal reports backend errors without hiding the order', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const width = window.innerWidth;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.innerWidth = 1280;
  const order = { id: 'order-1', created_at: '2026-03-01', bills: overview.bills,
    recipients: [{ employee_id: 'e1', name: 'Werknemer', sms: { status: 'sending' } }], printing: { status: 'queued' } };
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { ...overview, orders: [order] } });
  const remove = jest.spyOn(api, 'delete').mockRejectedValue(new Error('Deze betaalopdracht wordt nog verwerkt.'));
  hostConfirm.mockResolvedValue(true);
  try {
    await act(async () => root.render(<KioskUtilityOrders Shell={shell} onClose={jest.fn()} />));
    await act(async () => clickText(host, 'Geschiedenis'));
    await act(async () => host.querySelector('[aria-label="Verwijder betaalopdracht uit geschiedenis"]').click());
    expect(host.querySelector('[role="alert"]').textContent).toContain('Deze betaalopdracht wordt nog verwerkt.');
    expect(host.textContent).toContain('Werknemer');
  } finally {
    await act(async () => root.unmount());
    host.remove(); get.mockRestore(); remove.mockRestore(); hostConfirm.mockReset();
    localStorage.removeItem('utility-order-pending:test-company');
    window.innerWidth = width; globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
