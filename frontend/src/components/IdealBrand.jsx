export default function IdealBrand({ compact = false }) {
  return (
    <span aria-label="iDEAL" className={`flex h-6 items-center rounded border-2 border-slate-900 px-1 text-xs font-black text-slate-900 ${compact ? '' : 'sm:h-8 sm:text-sm'}`}>
      <span className="mr-0.5">i</span><span className="rounded-r bg-[#E6005C] px-1 text-white">DEAL</span>
    </span>
  );
}
