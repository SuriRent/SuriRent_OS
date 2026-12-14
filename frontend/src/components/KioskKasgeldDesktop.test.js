import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import KioskKasgeldDesktop from './KioskKasgeldDesktop';
import KioskKasgeldPaymentDelete from './KioskKasgeldPaymentDelete';
import { api } from '../lib/api';

jest.mock('./PrintChoiceMenu', () => ({
  PrintChoiceMenu: ({ paymentId, onLocal }) => <button data-testid={`print-${paymentId}`} onClick={onLocal}>Print</button>,
}));
jest.mock('./KioskReceiptImageButton', () => ({
  KioskReceiptImageButton: ({ testId }) => <button data-testid={testId}>Bon</button>,
}));

const entries = [
  ...Array.from({ length: 9 }, (_, index) => ({
    id: `m${index}`, type: 'out', source: 'kasgeld', description: `Uitgave ${index}`,
    currency: 'SRD', amount: 25, entry_date: '2026-12-01', created_by_name: 'Kim',
  })),
  { id: 'pay-1', payment_id: 'payment-1', type: 'out', source: 'payment', description: 'Borgverrekening', payment_ref: 'KW-42',
    currency: 'EUR', amount: 10, excluded_from_balance: true, method: 'borgverrekening', entry_date: '2026-12-01' },
];

test('desktop cash lists individual mutations with filters, pagination and authorized actions', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const onEdit = jest.fn();
  const onDelete = jest.fn();
  const onPrint = jest.fn();
  const onPrintPayment = jest.fn();
  const onDeletePayment = jest.fn();
  const onNew = jest.fn();
  function Page() {
    const [sourceFilter, setSourceFilter] = useState('all');
    return <KioskKasgeldDesktop items={entries} balances={{ SRD: 125, USD: 10, EUR: 5 }} loading={false} error=""
      sourceFilter={sourceFilter} setSourceFilter={setSourceFilter} canManage onNew={onNew}
      onEdit={onEdit} onDelete={onDelete} onPrint={onPrint} onPrintPayment={onPrintPayment}
      onDeletePayment={onDeletePayment} onPrintStatus={() => {}} printStatuses={{}} />;
  }
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const click = async (id) => act(async () => host.querySelector(`[data-testid="${id}"]`).click());
  try {
    await act(async () => root.render(<Page />));
    expect(host.querySelectorAll('[data-cash-row]')).toHaveLength(8);
    expect(host.querySelector('[data-testid="kasgeld-bal-SRD"]').textContent).toContain('125,00');
    await click('print-kasgeld-m0');
    expect(host.querySelector('[data-testid="kasgeld-row-edit-m0"]')).toBeNull();
    await click('kasgeld-row-actions-m0');
    expect(host.querySelector('[data-testid="kasgeld-row-actions-m0"]').getAttribute('aria-expanded')).toBe('true');
    await click('kasgeld-row-edit-m0');
    await click('kasgeld-row-delete-m0');
    expect(onPrint).toHaveBeenCalledWith('m0');
    expect(onEdit).toHaveBeenCalledWith(entries[0]);
    expect(onDelete).toHaveBeenCalledWith(entries[0]);
    await click('kasgeld-new-btn');
    expect(onNew).toHaveBeenCalledTimes(1);
    await act(async () => host.querySelector('[aria-label="Pagina 2"]').click());
    expect(host.querySelector('[data-testid="kasgeld-row-pay-1"]').textContent).toContain('Niet in saldo');
    expect(host.querySelector('[data-testid="kasgeld-payment-image-pay-1"]')).toBeNull();
    await click('kasgeld-row-actions-pay-1');
    expect(host.querySelector('[data-testid="kasgeld-payment-image-pay-1"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kasgeld-row-edit-pay-1"]')).toBeNull();
    await click('print-payment-1');
    await click('kasgeld-row-delete-pay-1');
    expect(onPrintPayment).toHaveBeenCalledWith(entries[9]);
    expect(onDeletePayment).toHaveBeenCalledWith(entries[9]);
    await click('kasgeld-filter-payment');
    expect(host.querySelectorAll('[data-cash-row]')).toHaveLength(1);
    const search = host.querySelector('[data-testid="kasgeld-search"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'KW-42');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });

    expect(host.querySelector('[data-testid="kasgeld-row-pay-1"]')).not.toBeNull();
    await click('kasgeld-filter-kasgeld');
    expect(host.querySelector('[data-testid="kasgeld-empty"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('desktop groups months, finds older entries and retains entries without a valid date', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const items = [
    { ...entries[0], id: 'recent', entry_date: '2026-11-05', description: 'Recent' },
    { ...entries[0], id: 'older', entry_date: '2026-10-05', description: 'Oudere betaling' },
    { ...entries[0], id: 'unknown', entry_date: 'invalid', description: 'Zonder datum' },
  ];
  try {
    await act(async () => root.render(<KioskKasgeldDesktop items={items} balances={{}} loading={false} error=""
      sourceFilter="all" setSourceFilter={() => {}} canManage={false} onNew={() => {}}
      printStatuses={{}} />));
    const november = host.querySelector('[data-testid="kasgeld-month-toggle-2026-11"]');
    const october = host.querySelector('[data-testid="kasgeld-month-toggle-2026-10"]');
    expect(november.getAttribute('aria-pressed')).toBe('true');
    expect(october.getAttribute('aria-pressed')).toBe('false');
    await act(async () => october.click());
    expect(host.querySelector('[data-testid="kasgeld-row-older"]')).not.toBeNull();
    expect(november.getAttribute('aria-pressed')).toBe('false');
    expect(host.querySelector('[data-testid="kasgeld-row-recent"]')).toBeNull();
    await act(async () => host.querySelector('[data-testid="kasgeld-month-toggle-unknown"]').click());
    expect(host.querySelector('[data-testid="kasgeld-row-unknown"]').textContent).toContain('Datum onbekend');
    const search = host.querySelector('[data-testid="kasgeld-search"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'Oudere');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelector('[data-testid="kasgeld-row-older"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kasgeld-month-toggle-2026-11"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('online payment methods are readable and searchable by their displayed name', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const item = { ...entries[9], method: 'uni5pay_link', description: 'Huurbetaling' };
  try {
    await act(async () => root.render(<KioskKasgeldDesktop items={[item]} balances={{}} loading={false} error=""
      sourceFilter="all" setSourceFilter={() => {}} canManage={false} onNew={() => {}} printStatuses={{}} />));
    expect(host.querySelector('[data-cash-row]').textContent).toContain('Online betaling · Uni5Pay+');
    expect(host.querySelector('[data-cash-row]').textContent).not.toContain('uni5pay_link');
    const search = host.querySelector('[data-testid="kasgeld-search"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'online betaling');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelector('[data-cash-row]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('payment deletion requires confirmation, reports errors and uses the original payment ID', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const remove = jest.spyOn(api, 'delete').mockRejectedValueOnce(new Error('Verwijderen mislukt')).mockResolvedValueOnce({});
  const onClose = jest.fn();
  const onDeleted = jest.fn();
  const Shell = ({ children, footer }) => <div>{children}{footer}</div>;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<KioskKasgeldPaymentDelete item={entries[9]} Shell={Shell} onClose={onClose} onDeleted={onDeleted} />));
    expect(host.textContent).toContain('Gekoppelde facturen kunnen ook worden verwijderd');
    expect(remove).not.toHaveBeenCalled();
    await act(async () => host.querySelector('[data-testid="kasgeld-payment-delete-cancel"]').click());
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => host.querySelector('[data-testid="kasgeld-payment-delete-confirm"]').click());
    expect(remove).toHaveBeenCalledWith('/payments/payment-1');
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(onDeleted).not.toHaveBeenCalled();
    await act(async () => host.querySelector('[data-testid="kasgeld-payment-delete-confirm"]').click());
    expect(onDeleted).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    remove.mockRestore();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('desktop cash does not show management actions to other roles', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<KioskKasgeldDesktop items={[entries[0]]} balances={{}} loading={false} error=""
      sourceFilter="all" setSourceFilter={() => {}} canManage={false} onNew={() => {}} onEdit={() => {}}
      onDelete={() => {}} onPrint={() => {}} onPrintStatus={() => {}} printStatuses={{}} />));
    expect(host.querySelector('[data-testid="kasgeld-row-m0"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kasgeld-row-m0"] button')).toBeNull();
    expect(host.querySelector('[data-testid="kasgeld-row-edit-m0"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('salarisregels zijn zichtbaar maar niet als handmatige kasmutatie te beheren', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  const item = { id: 'salary-1', source: 'salary', type: 'out', description: 'Salaris', currency: 'SRD', amount: 50 };
  try {
    await act(async () => root.render(<KioskKasgeldDesktop items={[item]} balances={{}} loading={false} error=""
      sourceFilter="salary" setSourceFilter={() => {}} canManage onNew={() => {}} onEdit={() => {}}
      onDelete={() => {}} onPrint={() => {}} onPrintStatus={() => {}} printStatuses={{}} />));
    const row = host.querySelector('[data-testid="kasgeld-row-salary-1"]');
    expect(row.textContent).toContain('Beheer via Werknemers');
    expect(row.querySelector('button')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test('borgontvangsten zijn filterbaar en niet als handmatige mutatie te wijzigen', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  const item = { id: 'deposit-1', source: 'deposit', type: 'in', description: 'Borg ontvangen · Huurder',
    currency: 'SRD', amount: 100, method: 'Contant', payment_ref: 'BB2026-0001' };
  function Page() {
    const [sourceFilter, setSourceFilter] = useState('all');
    return <KioskKasgeldDesktop items={[item, entries[0]]} balances={{ SRD: 100 }} loading={false} error=""
      sourceFilter={sourceFilter} setSourceFilter={setSourceFilter} canManage onNew={() => {}} onEdit={() => {}}
      onDelete={() => {}} onPrint={() => {}} onPrintStatus={() => {}} printStatuses={{}} />;
  }
  try {
    await act(async () => root.render(<Page />));
    await act(async () => host.querySelector('[data-testid="kasgeld-filter-deposit"]').click());
    expect(host.querySelectorAll('[data-cash-row]')).toHaveLength(1);
    const row = host.querySelector('[data-testid="kasgeld-row-deposit-1"]');
    expect(row.textContent).toContain('BB2026-0001');
    expect(row.textContent).toContain('Contant');
    expect(row.textContent).toContain('Beheer via Borg');
    expect(row.querySelector('button')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
