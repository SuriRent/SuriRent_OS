import { Landmark } from 'lucide-react';

export default function BankBrand({ compact = false }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-1.5 py-1 text-slate-800" aria-label="Bank">
      <Landmark className={`h-4 w-4 ${compact ? '' : 'sm:h-5 sm:w-5'}`} aria-hidden="true" />
      <span className={`text-[9px] font-black ${compact ? '' : 'sm:text-xs'}`}>BANK</span>
    </span>
  );
}
