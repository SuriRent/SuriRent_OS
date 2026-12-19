import { act } from 'react';
import { createRoot } from 'react-dom/client';
import Contracts from './Contracts';
import { api } from '../../../lib/api';
import { useApiSWR } from '../../../lib/swr';
import { ModalHostContext } from '../../../components/KeyboardSafeModal';

jest.mock('../../../lib/swr', () => ({ useApiSWR: jest.fn() }));
jest.mock('../../../components/EmailDialog', () => ({
  EmailDialog: () => null,
  SendDialog: ({ documentId, onClose }) => <div data-testid="send-dialog">{documentId}<button onClick={onClose}>Sluiten</button></div>,
}));

const contracts = Array.from({ length: 17 }, (_, index) => ({
  id: `contract-${index + 1}`,
  tenant_id: `tenant-${index + 1}`,
  tenant_name: `Huurder ${index + 1}`,
  apartment_number: `Huis ${index + 1}`,
  contract_number: `C-${index + 1}`,
  start_date: '2026-01-01',
  signed_at: index % 2 ? '2026-01-02' : null,
  status: index % 2 ? 'active' : 'draft',
  payment_day: 1,
  sign_token: 'token',
}));
const refresh = jest.fn().mockResolvedValue(undefined);

function setValue(input, value) {
  const prototype = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, 'value').set.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('contracts in the desktop kiosk popup', () => {
  let host;
  let root;
  let previousAct;
  let previousWidth;
  let previousMatchMedia;

  beforeEach(() => {
    previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
    previousWidth = window.innerWidth;
    previousMatchMedia = window.matchMedia;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    window.innerWidth = 1280;
    window.matchMedia = () => ({ matches: window.innerWidth >= 640 });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    jest.spyOn(api, 'get').mockImplementation((url) => Promise.resolve({ data: url === '/contracts/template'
      ? { version: 'standaard', articles: [{ title: 'Artikel 1', paragraphs: ['Oude regel voor {{adres}}'] }] }
      : [] }));
    jest.spyOn(api, 'put').mockResolvedValue({});
    jest.spyOn(api, 'delete').mockResolvedValue({});
    useApiSWR.mockImplementation((key) => ({
      data: key === '/contracts' ? contracts : key === '/tenants' ? [
        { id: 'tenant-1', avatar_url: '/api/landing/asset/portrait-1' },
        { id: 'tenant-2', id_photo_url: '/api/landing/asset/id-card-2' },
      ] : [],
      mutate: refresh, isLoading: false,
    }));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    window.innerWidth = previousWidth;
    window.matchMedia = previousMatchMedia;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  const renderPage = () => root.render(<Contracts embedded desktopPopup />);

  test.each([
    ['desktop popup', { embedded: true, desktopPopup: true }, 1280],
    ['mobiel', { embedded: true, desktopPopup: true }, 375],
    ['kioskbeheer', { kioskLayout: true }, 1280],
    ['beheer', {}, 1280],
  ])('toont een ontbrekend contract en biedt later uploaden aan: %s', async (_label, props, width) => {
    window.innerWidth = width;
    const missing = { ...contracts[0], id: 'missing', status: 'active', sign_token: null,
      imported_document: true, document_missing: true };
    useApiSWR.mockImplementation((key) => ({ data: key === '/contracts' ? [missing] : [], mutate: refresh, isLoading: false }));
    const post = jest.spyOn(api, 'post').mockResolvedValue({ data: { ok: true } });
    await act(async () => root.render(<Contracts {...props} />));
    const row = host.querySelector('[data-testid="contract-row-missing"]');
    expect(row.textContent).toContain('Contract ontbreekt');
    expect(host.querySelector('[data-testid="contract-pdf-missing"]')).toBeNull();
    expect(host.querySelector('[data-testid="contract-email-missing"]')).toBeNull();
    expect(host.querySelector('[data-testid="contract-link-missing"]')).toBeNull();
    expect(host.querySelector('[data-testid="contract-filter-signed"]').textContent).toMatch(/Ondertekend\s*\(?0/);
    await act(async () => host.querySelector('[data-testid="contract-filter-signed"]').click());
    expect(host.querySelector('[data-testid="contract-row-missing"]')).toBeNull();
    await act(async () => host.querySelector('[data-testid="contract-filter-missing"]').click());
    expect(host.querySelector('[data-testid="contract-row-missing"]')).not.toBeNull();
    const input = host.querySelector('[data-testid="contract-upload-missing"]');
    Object.defineProperty(input, 'files', { value: [new File(['%PDF-1.4'], 'contract.pdf', { type: 'application/pdf' })] });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(post).toHaveBeenCalledWith('/contracts/missing/imported-pdf', {
      contract_pdf_base64: expect.any(String),
    });
    expect(refresh).toHaveBeenCalled();
  });

  test.each([
    ['desktop popup', { embedded: true, desktopPopup: true }, 1280],
    ['mobiel', { embedded: true, desktopPopup: true }, 375],
    ['kioskbeheer', { kioskLayout: true }, 1280],
    ['beheer', {}, 1280],
  ])('plaatst beëindigde contracten in het archief: %s', async (_label, props, width) => {
    window.innerWidth = width;
    const records = [
      { ...contracts[0], id: 'new', apartment_number: 'Huis 7E', status: 'active', signed_at: '2026-12-13' },
      { ...contracts[0], id: 'old', apartment_number: 'Huis 7E', status: 'ended', signed_at: null },
      { ...contracts[1], id: 'old-signed', status: 'ended' },
      { ...contracts[0], id: 'draft', status: 'draft', end_date: '2020-01-01' },
    ];
    useApiSWR.mockImplementation((key) => ({ data: key === '/contracts' ? records : [], mutate: refresh, isLoading: false }));
    await act(async () => root.render(<Contracts {...props} />));
    const row = (id) => host.querySelector(`[data-testid="contract-row-${id}"]`);
    const click = async (id) => act(async () => host.querySelector(`[data-testid="contract-filter-${id}"]`).click());
    expect(row('new')).not.toBeNull();
    expect(row('draft')).not.toBeNull();
    expect(row('old')).toBeNull();
    expect(row('old-signed')).toBeNull();
    expect(host.querySelector('[data-testid="contract-filter-ended"]').textContent).toMatch(/Archief\s*\(?2/);
    await click('signed');
    expect(row('new')).not.toBeNull();
    expect(row('old-signed')).toBeNull();
    await click('draft');
    expect(row('draft')).not.toBeNull();
    expect(row('old')).toBeNull();
    await click('ended');
    expect(row('new')).toBeNull();
    expect(row('old').textContent).toContain('Beëindigd');
    expect(row('old-signed').textContent).toContain('Beëindigd');
    expect(host.querySelector('[data-testid="contract-pdf-old"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="contract-link-old"]')).toBeNull();
    expect(host.querySelector('[data-testid="contract-email-old"]')).not.toBeNull();
    if (props.kioskLayout) {
      await act(async () => row('old').querySelector('button').click());
      expect(host.querySelector('[data-testid="contract-detail-page"]').textContent).toContain('Beëindigd');
      expect(host.querySelector('[data-testid="contract-link-old"]')).toBeNull();
    }
    expect(api.delete).not.toHaveBeenCalled();
  });

  test('shows the tenant portrait, or initials when no portrait exists', async () => {
    await act(async () => renderPage());
    const first = host.querySelector('[data-testid="contract-row-contract-1"]');
    const second = host.querySelector('[data-testid="contract-row-contract-2"]');
    expect(first.querySelector('img').getAttribute('src')).toBe('/api/landing/asset/portrait-1');
    expect(second.querySelector('img')).toBeNull();
    expect(second.textContent).toContain('H2');
  });

  test('shows an unconfirmed delivery without claiming it was delivered', async () => {
    useApiSWR.mockImplementation((key) => ({
      data: key === '/contracts' ? [{ ...contracts[1], delivery: { status: 'unconfirmed', reason: 'Controleer verzending' } }] : [],
      mutate: refresh, isLoading: false,
    }));
    await act(async () => renderPage());
    const row = host.querySelector('[data-testid="contract-row-contract-2"]');
    expect(row.textContent).toContain('Verzending onbevestigd');
    expect(row.querySelector('[title="Controleer verzending"]')).not.toBeNull();
  });

  test('shows a deposit mismatch in the contract overview', async () => {
    useApiSWR.mockImplementation((key) => ({
      data: key === '/contracts' ? [{ ...contracts[0], deposit_warning: 'Controleer de geregistreerde borg.' }] : [],
      mutate: refresh, isLoading: false,
    }));
    await act(async () => renderPage());
    expect(host.querySelector('[data-testid="contract-row-contract-1"]').textContent).toContain('Controleer de geregistreerde borg.');
  });

  test('edits and saves the company contract template', async () => {
    await act(async () => renderPage());
    await act(async () => host.querySelector('[data-testid="contract-template-edit"]').click());
    const text = document.querySelector('[aria-label="Volledige contracttekst"]');
    expect(document.querySelector('[data-testid="contract-template-modal"]').querySelectorAll('textarea')).toHaveLength(1);
    expect(text.value).toBe('Artikel 1\n\nOude regel voor {{adres}}');
    await act(async () => setValue(text, 'Artikel 1\n\nNieuwe regel voor {{adres}}\n\nNog een bepaling.'));
    await act(async () => document.querySelector('[data-testid="contract-template-save"]').click());
    expect(api.put).toHaveBeenCalledWith('/contracts/template', {
      version: 'standaard', content: 'Artikel 1\n\nNieuwe regel voor {{adres}}\n\nNog een bepaling.',
    });
    expect(document.querySelector('[data-testid="contract-template-modal"]')).toBeNull();
  });

  test('shows and saves a previously edited single-text template without changing its text', async () => {
    const content = 'Eigen titel\n\nEerste regel.\nTweede regel.\n\nArtikel 6 – Waarborgsom\n\n{{waarborgsom}}';
    api.get.mockResolvedValueOnce({ data: { version: 'v1', content } });
    await act(async () => renderPage());
    await act(async () => host.querySelector('[data-testid="contract-template-edit"]').click());
    expect(document.querySelector('[data-testid="contract-template-content"]').value).toBe(content);
    await act(async () => document.querySelector('[data-testid="contract-template-save"]').click());
    expect(api.put).toHaveBeenCalledWith('/contracts/template', { version: 'v1', content });
  });

  test('preserves the amount when editing a legacy standard article six', async () => {
    api.get.mockResolvedValueOnce({ data: { version: 'v1', articles: [{
      title: 'Artikel 6 – Waarborgsom',
      paragraphs: ['Na beëindiging van de huurovereenkomst wordt de waarborgsom, na verrekening van eventuele openstaande huur, schade of andere verschuldigde bedragen, binnen dertig (30) dagen terugbetaald.'],
    }] } });
    await act(async () => renderPage());
    await act(async () => host.querySelector('[data-testid="contract-template-edit"]').click());
    const text = document.querySelector('[data-testid="contract-template-content"]').value;
    expect(text).toContain('De overeengekomen waarborgsom bedraagt {{waarborgsom}}.');
    expect(text).toContain('binnen dertig (30) dagen terugbetaald.');
  });

  test('paginates and resets the page when searching or filtering', async () => {
    await act(async () => renderPage());
    const table = () => host.querySelector('[data-testid="kiosk-contracts-table"]');
    expect(table().querySelectorAll('[data-testid^="contract-row-"]')).toHaveLength(8);
    await act(async () => host.querySelector('[aria-label="Pagina 3"]').click());
    expect(table().textContent).toContain('Huurder 17');
    await act(async () => host.querySelector('[data-testid="contract-filter-signed"]').click());
    expect(table().querySelectorAll('[data-testid^="contract-row-"]')).toHaveLength(8);
    expect(table().textContent).toContain('Huurder 2');
    await act(async () => setValue(host.querySelector('[data-testid="contract-search"]'), 'C-10'));
    expect(table().querySelectorAll('[data-testid^="contract-row-"]')).toHaveLength(1);
    expect(table().textContent).toContain('Huurder 10');
    await act(async () => setValue(host.querySelector('[data-testid="contract-search"]'), 'onbekend'));
    expect(host.querySelector('[data-testid="contracts-empty"]')).not.toBeNull();
  });

  test('keeps PDF, sending, signature link, deletion and creation actions', async () => {
    await act(async () => renderPage());
    expect(host.querySelector('[data-testid="contract-pdf-contract-1"]').getAttribute('href')).toContain('/api/contracts/contract-1/pdf');
    expect(host.querySelector('[data-testid="contract-link-contract-1"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="contract-link-contract-2"]')).toBeNull();
    await act(async () => host.querySelector('[data-testid="contract-email-contract-1"]').click());
    expect(document.querySelector('[data-testid="send-dialog"]').textContent).toContain('contract-1');
    await act(async () => document.querySelector('[data-testid="send-dialog"] button').click());
    await act(async () => host.querySelector('[data-testid="contract-delete-contract-1"]').click());
    expect(host.querySelector('[data-testid="embed-confirm"]')).not.toBeNull();
    await act(async () => host.querySelector('[data-testid="embed-confirm-ok"]').click());
    expect(api.delete).toHaveBeenCalledWith('/contracts/contract-1');
    await act(async () => host.querySelector('[data-testid="contract-new-btn"]').click());
    expect(document.querySelector('[data-testid="contract-tenant"]')).not.toBeNull();
  });

  test('corrects only draft payment day and warns that a new link is required', async () => {
    api.put.mockResolvedValueOnce({ data: { ...contracts[0], payment_day: 10, sign_token: 'new-token' } });
    await act(async () => renderPage());
    expect(host.querySelector('[data-testid="contract-edit-day-contract-2"]')).toBeNull();
    await act(async () => host.querySelector('[data-testid="contract-edit-day-contract-1"]').click());
    expect(document.querySelector('[data-testid="contract-payment-day-modal"]').textContent).toContain('oude ondertekenlink');
    await act(async () => setValue(document.querySelector('[data-testid="edit-contract-payment-day"]'), '10'));
    await act(async () => document.querySelector('[data-testid="save-contract-payment-day"]').click());
    expect(api.put).toHaveBeenCalledWith('/contracts/contract-1/payment-day', { payment_day: 10, expected_payment_day: 1 });
    expect(document.querySelector('[data-testid="contract-payment-day-modal"]').textContent).toContain('Kopieer en deel de nieuwe link');
    expect(refresh).toHaveBeenCalledWith(expect.any(Function), { revalidate: false });
  });

  test('corrects the draft deposit together with its payment day', async () => {
    api.put.mockResolvedValueOnce({ data: { ...contracts[0], payment_day: 10, deposit_amount: 5000, sign_token: 'new-token' } });
    await act(async () => renderPage());
    await act(async () => host.querySelector('[data-testid="contract-edit-day-contract-1"]').click());
    await act(async () => setValue(document.querySelector('[data-testid="edit-contract-payment-day"]'), '10'));
    await act(async () => setValue(document.querySelector('[data-testid="edit-contract-deposit"]'), '5000'));
    await act(async () => document.querySelector('[data-testid="save-contract-payment-day"]').click());
    expect(api.put).toHaveBeenCalledWith('/contracts/contract-1/draft-terms', {
      payment_day: 10, deposit_amount: 5000, expected_sign_token: 'token',
    });
  });

  test('shows conflicts without claiming the contract was saved', async () => {
    api.put.mockRejectedValueOnce(new Error('Contract gewijzigd'));
    await act(async () => renderPage());
    await act(async () => host.querySelector('[data-testid="contract-edit-day-contract-1"]').click());
    await act(async () => setValue(document.querySelector('[data-testid="edit-contract-payment-day"]'), '10'));
    await act(async () => document.querySelector('[data-testid="save-contract-payment-day"]').click());
    expect(document.querySelector('[data-testid="contract-payment-day-modal"] [role="alert"]').textContent).toContain('Contract gewijzigd');
  });

  test('opens the new contract form above the desktop overview', async () => {
    const modalHost = document.createElement('div');
    document.body.appendChild(modalHost);
    await act(async () => root.render(
      <ModalHostContext.Provider value={modalHost}><Contracts embedded desktopPopup /></ModalHostContext.Provider>
    ));
    await act(async () => host.querySelector('[data-testid="contract-new-btn"]').click());
    const modal = document.querySelector('[data-testid="contract-modal"]');
    expect(modal.parentElement).toBe(document.body);
    expect(modal.querySelector('[data-testid="contract-tenant"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kiosk-contracts-table"]')).not.toBeNull();
    await act(async () => modal.querySelector('.ksm-header button').click());
    expect(document.querySelector('[data-testid="contract-modal"]')).toBeNull();
    modalHost.remove();
  });

  test('keeps the hosted new contract form on mobile', async () => {
    window.innerWidth = 375;
    const modalHost = document.createElement('div');
    document.body.appendChild(modalHost);
    await act(async () => root.render(
      <ModalHostContext.Provider value={modalHost}><Contracts embedded desktopPopup /></ModalHostContext.Provider>
    ));
    await act(async () => window.dispatchEvent(new CustomEvent('kiosk-contract-new')));
    expect(modalHost.querySelector('[data-testid="contract-modal"]')).not.toBeNull();
    await act(async () => modalHost.querySelector('.ksm-header button').click());
    modalHost.remove();
  });

  test('keeps the existing mobile list when the viewport changes', async () => {
    await act(async () => renderPage());
    await act(async () => {
      window.innerWidth = 375;
      window.dispatchEvent(new Event('resize'));
    });
    expect(host.querySelector('[data-testid="kiosk-contracts-table"]')).toBeNull();
    expect(host.querySelector('[data-testid="contract-list-panel"]')).not.toBeNull();
  });

  test('reports contract loading errors without claiming there are no contracts', async () => {
    useApiSWR.mockImplementation((key) => key === '/contracts'
      ? { error: new Error('Contracten niet bereikbaar'), mutate: refresh }
      : { data: [], mutate: refresh });
    await act(async () => renderPage());
    expect(host.querySelector('[role="alert"]').textContent).toContain('Contracten niet bereikbaar');
    expect(host.querySelector('[data-testid="contracts-empty"]')).toBeNull();
  });
});
