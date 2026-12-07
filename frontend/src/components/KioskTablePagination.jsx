import { ChevronLeft, ChevronRight } from 'lucide-react';

export const KIOSK_TABLE_PAGE_SIZE = 8;

export default function KioskTablePagination({ count, page, setPage, unit, label }) {
  const pageCount = Math.max(1, Math.ceil(count / KIOSK_TABLE_PAGE_SIZE));
  const currentPage = Math.min(page, pageCount);
  const start = (currentPage - 1) * KIOSK_TABLE_PAGE_SIZE;
  const firstPage = Math.max(1, Math.min(currentPage - 2, pageCount - 4));
  const pageNumbers = Array.from({ length: Math.min(5, pageCount) }, (_, index) => firstPage + index);
  if (!count) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p className="text-sm font-semibold text-slate-500">Toont {start + 1} tot {Math.min(start + KIOSK_TABLE_PAGE_SIZE, count)} van {count} {unit}</p>
      <nav className="flex flex-wrap items-center gap-2" aria-label={label}>
        <button type="button" onClick={() => setPage(currentPage - 1)} disabled={currentPage === 1} aria-label="Vorige pagina"
          className="flex h-11 w-11 items-center justify-center rounded-xl border border-slate-200 text-slate-700 disabled:opacity-40"><ChevronLeft className="h-5 w-5" /></button>
        {pageNumbers.map((number) => <button key={number} type="button" onClick={() => setPage(number)}
          aria-label={`Pagina ${number}`} aria-current={number === currentPage ? 'page' : undefined}
          className={`h-11 min-w-11 rounded-xl border px-3 font-bold ${number === currentPage ? 'border-[#FF5C00] bg-[#FF5C00] text-white' : 'border-slate-200 text-slate-700'}`}>{number}</button>)}
        <button type="button" onClick={() => setPage(currentPage + 1)} disabled={currentPage === pageCount} aria-label="Volgende pagina"
          className="flex h-11 w-11 items-center justify-center rounded-xl border border-slate-200 text-slate-700 disabled:opacity-40"><ChevronRight className="h-5 w-5" /></button>
      </nav>
    </div>
  );
}
