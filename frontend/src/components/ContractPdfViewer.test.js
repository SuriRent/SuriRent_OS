import { act } from 'react';
import { createRoot } from 'react-dom/client';
import ContractPdfViewer from './ContractPdfViewer';
import { loadContractPdf } from '../lib/contract-pdf';

jest.mock('../lib/contract-pdf', () => ({ loadContractPdf: jest.fn() }));

test('shows every PDF page in a closeable viewer and restores the underlying page', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousOverflow = document.body.style.overflow;
  const previousFetch = global.fetch;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const trigger = document.createElement('button');
  document.body.appendChild(trigger);
  trigger.focus();
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const onClose = jest.fn();
  const getPage = jest.fn(async () => ({
    getViewport: () => ({ width: 900, height: 1200 }),
    render: () => ({ promise: Promise.resolve(), cancel: jest.fn() }),
  }));
  const destroy = jest.fn();
  loadContractPdf.mockResolvedValue({ promise: Promise.resolve({ numPages: 2, getPage }), destroy });
  global.fetch = jest.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });
  const canvas = jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({});
  try {
    await act(async () => root.render(<ContractPdfViewer url="/api/contracts/sign/test/pdf" onClose={onClose} />));
    expect(global.fetch).toHaveBeenCalledWith('/api/contracts/sign/test/pdf', expect.objectContaining({ cache: 'no-store' }));
    expect(host.querySelector('[role="dialog"]').getAttribute('aria-modal')).toBe('true');
    expect(document.body.style.overflow).toBe('hidden');
    expect(document.activeElement.getAttribute('aria-label')).toBe('Contract sluiten');
    expect(host.textContent).toContain('Pagina 1 van 2');
    expect(getPage).toHaveBeenCalledWith(1);
    const next = [...host.querySelectorAll('button')].find((button) => button.textContent.includes('Volgende'));
    await act(async () => next.click());
    expect(host.textContent).toContain('Pagina 2 van 2');
    expect(getPage).toHaveBeenCalledWith(2);
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    expect(document.body.style.overflow).toBe(previousOverflow);
    expect(document.activeElement).toBe(trigger);
    expect(destroy).toHaveBeenCalled();
  } finally {
    canvas.mockRestore();
    global.fetch = previousFetch;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    trigger.remove();
    host.remove();
    jest.clearAllMocks();
  }
});

test('shows an explicit fallback when the PDF cannot be loaded', async () => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousFetch = global.fetch;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  global.fetch = jest.fn().mockResolvedValue({ ok: false });
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ContractPdfViewer url="/contract.pdf" onClose={() => {}} />));
    expect(host.querySelector('[role="alert"]').textContent).toContain('Het contract kon niet worden geladen');
    expect(host.querySelector('[role="alert"] a').getAttribute('href')).toBe('/contract.pdf');
    await act(async () => root.unmount());
  } finally {
    global.fetch = previousFetch;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    jest.clearAllMocks();
  }
});
