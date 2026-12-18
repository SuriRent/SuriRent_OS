export async function loadContractPdf(data) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = new URL(
    'pdfjs-dist/legacy/build/pdf.worker.min.mjs', import.meta.url,
  ).toString();
  return pdfjs.getDocument({ data: new Uint8Array(data), isEvalSupported: false });
}
