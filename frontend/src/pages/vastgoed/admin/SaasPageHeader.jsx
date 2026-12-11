export default function SaasPageHeader({ title, description, icon: Icon, badge, action }) {
  return (
    <header className="flex flex-wrap items-center justify-between gap-4 rounded-3xl border border-[#E1EBE6] bg-white p-4 shadow-sm sm:p-5">
      <div className="flex min-w-0 items-center gap-3 sm:gap-4">
        {Icon && (
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-emerald-50 text-emerald-700 sm:h-12 sm:w-12">
            <Icon className="h-5 w-5" aria-hidden="true" />
          </span>
        )}
        <div className="min-w-0">
          <p className="text-[10px] font-black uppercase tracking-[0.18em] text-emerald-700">SuriRent · Platformbeheer</p>
          <h1 className="mt-1 break-words text-xl font-black tracking-tight text-slate-900 sm:text-2xl">{title}</h1>
          {description && <p className="mt-1 text-sm text-slate-500">{description}</p>}
        </div>
      </div>
      {(badge != null || action) && (
        <div className="flex flex-wrap items-center gap-2">
          {badge != null && <span className="rounded-full bg-emerald-50 px-3 py-1.5 text-xs font-bold text-emerald-800">{badge}</span>}
          {action}
        </div>
      )}
    </header>
  );
}
