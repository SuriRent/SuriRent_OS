import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../../lib/api';
import { PaymentHistoryModal } from './KioskLayout';
import { TenantHistoryView } from './TenantKioskLayout';

jest.mock('react-router-dom', () => ({
  useNavigate: () => jest.fn(), useLocation: () => ({ pathname: '/kiosk' }),
  useSearchParams: () => [new URLSearchParams()], useParams: () => ({}), Link: ({ children }) => children,
}));
jest.mock('../../lib/api', () => ({
  ...jest.requireActual('../../lib/api'),
  api: { get: jest.fn(), post: jest.fn() },
}));
jest.mock('../../components/PrintChoiceMenu', () => ({
  PrintChoiceMenu: ({ paymentId }) => <button data-testid={`print-${paymentId}`}>Print</button>,
}));
jest.mock('../../components/KioskReceiptImageButton', () => ({
  KioskReceiptImageButton: ({ testId }) => <button data-testid={testId}>Bon</button>,
}));
jest.mock('../../lib/ios-status-bar', () => ({
  setIosStatusBar: jest.fn(), useWhitePageBehindModal: jest.fn(),
}));
jest.mock('../../lib/use-visual-viewport-position', () => jest.fn());

const row = (id, status, method = 'pin') => ({
  id, status, method, amount: 100, currency: 'SRD', category: 'huur',
  receipt_number: `BON-${id}`, paid_at: '2026-12-01T10:00:00Z',
  received_by: 'Huurder', approved_by: 'Beheerder',
});

test.each(['tenant', 'operator'])('%s history distinguishes unconfirmed PIN from payments', async (view) => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const missing = row('missing');
  delete missing.status;
  const records = [
    row('pending', 'pending_approval'), row('review', 'allocation_review'),
    row('rejected', 'rejected'), row('unknown', null), row('approved', 'approved'),
    missing, row('cash', 'approved', 'contant'),
  ];
  api.get.mockImplementation((url) => Promise.resolve({ data: url.endsWith('/payments') ? records : new Blob(['image']) }));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(view === 'tenant'
      ? <TenantHistoryView overview={{ apartment: { number: '1' } }} onBack={() => {}} />
      : <PaymentHistoryModal tenant={{ id: 'tenant', name: 'Huurder' }} apartment={{ number: '1' }} onClose={() => {}} />));
    const prefix = view === 'tenant' ? 'tk-history-row-' : 'history-row-';
    const getRow = (id) => document.querySelector(`[data-testid="${prefix}${id}"]`);
    for (const [id, label] of [['pending', 'Wacht op controle'], ['review', 'Controle nodig'],
      ['rejected', 'Afgewezen'], ['unknown', 'Controle nodig'], ['missing', 'Controle nodig']]) {
      const item = getRow(id);
      expect(item.textContent).toContain(label);
      expect(item.textContent).toContain('Geen betaalbevestiging');
      expect(item.textContent).not.toContain('Ontvangen door');
      expect(item.textContent).not.toContain('Goedgekeurd door');
      expect(item.textContent).not.toContain(`BON-${id}`);
      expect(item.querySelector('button')).toBeNull();
      expect(item.querySelector('.text-emerald-500')).toBeNull();
    }
    expect(getRow('approved').textContent).toContain('BON-approved');
    expect(getRow('approved').querySelector('button')).not.toBeNull();
    expect(getRow('cash').querySelector('button')).not.toBeNull();
    for (const id of ['pending', 'review', 'rejected', 'unknown', 'missing']) {
      expect(api.get).not.toHaveBeenCalledWith(`/payments/${id}/image`, expect.anything());
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
    api.get.mockReset();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
