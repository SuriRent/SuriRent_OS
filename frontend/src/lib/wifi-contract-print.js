import { loadContractPdf } from './contract-pdf';
import { printWifiDocument } from './wifi-printer';

export async function printWifiContract(data, expectedPrinter) {
  const task = await loadContractPdf(data);
  try {
    const pdf = await task.promise;
    if (!pdf.numPages || pdf.numPages > 30) throw new Error('Het contract moet 1 tot 30 pagina’s bevatten.');
    const pages = [];
    let size = 0;
    for (let number = 1; number <= pdf.numPages; number += 1) {
      const page = await pdf.getPage(number);
      const viewport = page.getViewport({ scale: 1.5 });
      if (viewport.width > 5000 || viewport.height > 5000) throw new Error('Een contractpagina is te groot.');
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Contractweergave is niet beschikbaar.');
      await page.render({ canvasContext: context, viewport, background: '#ffffff' }).promise;
      const image = canvas.toDataURL('image/png');
      size += image.length;
      if (size > 30 * 1024 * 1024) throw new Error('Het contract is te groot om af te drukken.');
      pages.push(image);
      canvas.width = 0;
      canvas.height = 0;
    }
    await printWifiDocument(pages, expectedPrinter);
  } finally {
    await task.destroy();
  }
}
