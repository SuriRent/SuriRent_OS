export default function SaasPageHeader({ title, description, icon: Icon, badge, action }) {
  return (
    <header className="saas-page-header">
      <div className="min-w-0">
        <h1 className="break-words text-xl font-black tracking-tight text-slate-900 sm:text-3xl">{title}</h1>
        {description && <p className="mt-1 text-sm text-slate-500">{description}</p>}
      </div>
      {(badge != null || action) && (
        <div className="saas-page-header-actions">
          {badge != null && <span className="saas-page-header-badge">{Icon && <Icon size={15} aria-hidden="true" />}{badge}</span>}
          {action}
        </div>
      )}
    </header>
  );
}
