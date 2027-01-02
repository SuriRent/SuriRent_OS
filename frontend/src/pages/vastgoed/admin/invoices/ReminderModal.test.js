import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../../../../lib/api';
import ReminderModal from './ReminderModal';

jest.mock('../../../../lib/api', () => ({
  api: { post: jest.fn() },
  fmtMoney: (amount, currency) => `${currency} ${amount}`,
  formatError: (error) => error.message,
}));
jest.mock('../../../../components/KeyboardSafeModal', () => {
  const Modal = ({ children }) => <div>{children}</div>;
  Modal.Header = Modal.Body = Modal.Footer = ({ children }) => <div>{children}</div>;
  return { __esModule: true, default: Modal };
});

const group = { tenant_id: 'tenant-a', tenant_name: 'Voorbeeld', openCount: 1, totalOpen: 100, currency: 'SRD' };
let host, root, previousAct;
beforeEach(() => {
  jest.clearAllMocks();
  api.post.mockResolvedValue({ data: { sent: true } });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
});
const click = async (testid) => act(async () => host.querySelector(`[data-testid="${testid}"]`).click());
const setup = async (initialChannel = 'sms') => {
  const onSent = jest.fn();
  await act(async () => root.render(<ReminderModal group={group} initialChannel={initialChannel} onSent={onSent} onClose={jest.fn()} />));
  return onSent;
};

test('SMS reminders request the personal payment link by default only after confirmation', async () => {
  const onSent = await setup();
  expect(host.querySelector('input').checked).toBe(true);
  expect(api.post).not.toHaveBeenCalled();
  await click('reminder-send');
  expect(api.post).toHaveBeenCalledWith('/tenants/tenant-a/reminder', {
    channel: 'sms', message: '', include_payment_link: true,
  });
  expect(onSent).toHaveBeenCalledWith('sms');
});

test('a mixed-currency reminder sends one selected SMS amount and separate totals', async () => {
  const mixed = { ...group, overdue: [
    { currency: 'SRD', amount: 100, paid_amount: 0 },
    { currency: 'USD', amount: 25, paid_amount: 0 },
  ] };
  await act(async () => root.render(<ReminderModal group={mixed} onSent={jest.fn()} onClose={jest.fn()} />));
  expect(host.textContent).toContain('SRD 100 · USD 25');
  const select = host.querySelector('select[aria-label="Valuta van het bedrag in de SMS"]');
  await act(async () => {
    select.value = 'USD';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await click('reminder-send');
  expect(api.post).toHaveBeenCalledWith('/tenants/tenant-a/reminder', {
    channel: 'sms', message: '', include_payment_link: true, payment_currency: 'USD',
  });
});

test('a plain SMS reminder can still be selected explicitly', async () => {
  await setup();
  await click('reminder-payment-link');
  await click('reminder-send');
  expect(api.post).toHaveBeenCalledWith('/tenants/tenant-a/reminder', {
    channel: 'sms', message: '', include_payment_link: false,
  });
});

test('a dossier reminder cannot include a payment link', async () => {
  await act(async () => root.render(<ReminderModal group={group} allowPaymentLink={false} onSent={jest.fn()} onClose={jest.fn()} />));
  expect(host.querySelector('[data-testid="reminder-payment-link"]')).toBeNull();
  await click('reminder-send');
  expect(api.post).toHaveBeenCalledWith('/tenants/tenant-a/reminder', {
    channel: 'sms', message: '', include_payment_link: false,
  });
});

test('email keeps its request without the SMS payment flag', async () => {
  await setup('email');
  expect(host.querySelector('input')).toBeNull();
  await click('reminder-send');
  expect(api.post).toHaveBeenCalledWith('/tenants/tenant-a/reminder', { channel: 'email', message: '' });
});

test('switching from email to SMS keeps the tone but uses the short SMS text', async () => {
  await setup('email');
  await click('reminder-tone-friendly');
  await click('reminder-channel-sms');
  await click('reminder-send');
  expect(api.post.mock.calls[0][1]).toEqual({
    channel: 'sms', include_payment_link: true,
    message: 'Vriendelijke herinnering: wilt u de openstaande huur betalen?',
  });
});

test('a legacy WhatsApp channel cannot submit an automatic WhatsApp reminder', async () => {
  await setup('whatsapp');
  expect(host.querySelector('[data-testid="reminder-channel-whatsapp"]')).toBeNull();
  await click('reminder-send');
  expect(api.post.mock.calls[0][1].channel).toBe('sms');
});

test('checkout or SMS failure is visible and never reported as sent', async () => {
  const onSent = await setup();
  api.post.mockRejectedValueOnce(new Error('Activeer eerst een online betaalmethode'));
  await click('reminder-send');
  expect(host.textContent).toContain('Activeer eerst een online betaalmethode');
  expect(onSent).not.toHaveBeenCalled();
});
