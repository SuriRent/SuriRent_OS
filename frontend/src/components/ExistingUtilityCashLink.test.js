import { act } from 'react';
import { createRoot } from 'react-dom/client';
import ExistingUtilityCashLink from './ExistingUtilityCashLink';
import { api } from '../lib/api';

test('requires confirmation of a difference and does not create a cash expense', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const get = jest.spyOn(api, 'get').mockResolvedValue({ data: [
    { id: 'cash', amount: 24105, description: 'EBS en SWM', created_at: '2026-12-08' },
  ] });
  const post = jest.spyOn(api, 'post').mockResolvedValue({ data: { ok: true } });
  const refresh = jest.fn().mockResolvedValue(undefined);
  const openBills = [{ id: 'bill', amount_cents: 2410164, period: '2026-11',
    account: { provider: 'ebs', customer_number: '123' } }];
  try {
    await act(async () => root.render(<ExistingUtilityCashLink openBills={openBills} onRefresh={refresh} makeRequestId={() => 'request'} />));
    await act(async () => host.querySelector('button').click());
    const select = host.querySelector('select');
    await act(async () => {
      select.value = 'cash';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => host.querySelector('fieldset input').click());
    expect(host.textContent).toContain('3,36');
    const submit = [...host.querySelectorAll('button')].find((item) => item.textContent === 'Koppelen');
    expect(submit.disabled).toBe(true);
    await act(async () => host.querySelector('div.bg-amber-50 input').click());
    expect(submit.disabled).toBe(false);
    await act(async () => submit.click());
    expect(post).toHaveBeenCalledWith('/utility-orders/link-existing-cash', {
      request_id: 'request', entry_id: 'cash', bill_ids: ['bill'],
      expected_expense_cents: 2410500, expected_total_cents: 2410164, confirm_difference: true,
      expected_bill_cents: { bill: 2410164 }, expected_cash_revision: null,
    });
    expect(host.textContent).toContain('kassaldo zijn niet gewijzigd');
    expect(refresh).toHaveBeenCalled();
  } finally {
    get.mockRestore(); post.mockRestore();
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
