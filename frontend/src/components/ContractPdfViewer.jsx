import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { loadContractPdf } from '../lib/contract-pdf';

export default function ContractPdfViewer({ url, onClose }) {
  const dialogRef = useRef(null);
  const closeRef = useRef(null);
  const canvasRef = useRef(null);
  const [pdf, setPdf] = useState(null);
  const [pageNumber, setPageNumber] = useState(1);
  const [error, setError] = useState('');
  const [rendering, setRendering] = useState(false);

  useEffect(() => {
    const previousFocus = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeRef.current?.focus();
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      } else if (event.key === 'Tab') {
        const elements = dialogRef.current?.querySelectorAll('button:not(:disabled), a[href]');
        if (!elements?.length) return;
        const first = elements[0];
        const last = elements[elements.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previousOverflow;
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [onClose]);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    let task;
    const load = async () => {
      try {
        const response = await fetch(url, { signal: controller.signal, cache: 'no-store' });
        if (!response.ok) throw new Error('PDF ophalen mislukt');
        const data = await response.arrayBuffer();
        if (!active) return;
        task = await loadContractPdf(data);
        if (!active) {
          task.destroy();
          return;
        }
        const document = await task.promise;
        if (active) setPdf(document);
      } catch (err) {
        if (active) setError('Het contract kon niet worden geladen. Probeer het opnieuw of open de PDF apart.');
      }
    };
    load();
    return () => {
      active = false;
      controller.abort();
      if (task) task.destroy();
    };
  }, [url]);

  useEffect(() => {
    if (!pdf) return undefined;
    let active = true;
    let renderTask;
    setRendering(true);
    const renderPage = async () => {
      try {
        const page = await pdf.getPage(pageNumber);
        if (!active) return;
        const viewport = page.getViewport({ scale: 1.5 });
        const canvas = canvasRef.current;
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        const context = canvas.getContext('2d');
        if (!context) throw new Error('PDF-weergave niet beschikbaar');
        renderTask = page.render({ canvasContext: context, viewport });
        await renderTask.promise;
      } catch (err) {
        if (active) setError('De contractpagina kon niet worden weergegeven. Open de PDF apart.');
      } finally {
        if (active) setRendering(false);
      }
    };
    renderPage();
    return () => {
      active = false;
      renderTask?.cancel();
    };
  }, [pdf, pageNumber]);

  return (
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="contract-pdf-title"
      data-testid="contract-pdf-dialog"
      className="fixed inset-0 z-[9999] flex flex-col bg-[#FFF7F0]">
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-orange-100 bg-white px-4 pb-3"
        style={{ paddingTop: 'max(0.75rem, env(safe-area-inset-top))' }}>
        <h2 id="contract-pdf-title" className="font-bold text-slate-900">Volledige huurovereenkomst</h2>
        <button ref={closeRef} type="button" onClick={onClose} aria-label="Contract sluiten"
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-slate-900">
          <X className="h-5 w-5" />
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-auto p-3" data-testid="contract-pdf-content">
        {error ? (
          <p role="alert" className="mx-auto max-w-xl rounded-xl bg-white p-4 text-slate-700">
            {error}{' '}
            <a href={url} target="_blank" rel="noreferrer" className="font-bold text-orange-700 underline">Open PDF</a>
          </p>
        ) : (
          <>
            {(!pdf || rendering) && <p role="status" className="p-3 text-center text-slate-600">Contract laden...</p>}
            {pdf && <canvas ref={canvasRef} aria-label={`Contractpagina ${pageNumber} van ${pdf.numPages}`}
              className="mx-auto block h-auto w-full max-w-[900px] bg-white shadow" />}
          </>
        )}
      </div>
      {pdf && !error && (
        <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-orange-100 bg-white px-4 pt-3"
          style={{ paddingBottom: 'max(0.75rem, env(safe-area-inset-bottom))' }}>
          <button type="button" disabled={pageNumber <= 1 || rendering} onClick={() => setPageNumber((n) => n - 1)}
            className="flex items-center rounded-lg px-3 py-2 font-bold text-slate-800 disabled:opacity-40">
            <ChevronLeft className="h-5 w-5" /> Vorige
          </button>
          <span aria-live="polite" className="text-sm font-bold text-slate-700">Pagina {pageNumber} van {pdf.numPages}</span>
          <button type="button" disabled={pageNumber >= pdf.numPages || rendering} onClick={() => setPageNumber((n) => n + 1)}
            className="flex items-center rounded-lg px-3 py-2 font-bold text-slate-800 disabled:opacity-40">
            Volgende <ChevronRight className="h-5 w-5" />
          </button>
        </footer>
      )}
    </div>
  );
}
