import { useEffect, useState } from 'react';
import { Bell, ChevronDown, ChevronRight, Crown, Home, Menu, Search, Settings } from 'lucide-react';

const primary = [
  'saas_overview', 'companies', 'saas_employees', 'plans', 'saas_invoices',
  'saas_payments', 'saas_pending', 'saas_kiosk', 'saas_settings',
];
const labels = {
  saas_overview: 'Overzicht', plans: 'Abonnementen',
  saas_settings: 'Systeeminstellingen',
};

export function SaasDesktopSidebar({ tab, tabs, onChange, collapsed, onToggle }) {
  const [moreOpen, setMoreOpen] = useState(false);
  const byId = Object.fromEntries(tabs.map((item) => [item.id, item]));
  const extra = tabs.filter((item) => !primary.includes(item.id));
  useEffect(() => {
    if (!primary.includes(tab)) setMoreOpen(true);
  }, [tab]);
  const showMore = moreOpen;
  const renderItem = (item) => {
    const Icon = item.icon;
    return (
      <button key={item.id} type="button" onClick={() => onChange(item.id)}
        data-testid={`desktop-tab-${item.id}`} aria-current={tab === item.id ? 'page' : undefined}
        className={`saas-desktop-nav-item${tab === item.id ? ' is-active' : ''}`} title={labels[item.id] || item.label}>
        <Icon size={20} /><span>{labels[item.id] || item.label}</span>
      </button>
    );
  };
  return (
    <aside className={`saas-desktop-sidebar${collapsed ? ' is-collapsed' : ''}`} aria-label="Superadmin hoofdnavigatie">
      <div className="saas-desktop-brand">
        <strong>Suri<span>Rent</span></strong><small>Boekhouding Software</small>
        <button type="button" onClick={onToggle} aria-label={collapsed ? 'Zijbalk uitklappen' : 'Zijbalk inklappen'}><Menu size={18} /></button>
      </div>
      <nav className="saas-desktop-nav" data-testid="saas-console-desktop-dock">
        {primary.filter((id) => byId[id]).map((id) => renderItem(byId[id]))}
        {extra.length > 0 && <>
          <button type="button" className="saas-desktop-nav-item" onClick={() => setMoreOpen(!showMore)}
            aria-expanded={showMore} aria-controls="saas-desktop-more">
            {showMore ? <ChevronDown size={20} /> : <ChevronRight size={20} />}<span>Meer beheer</span>
          </button>
          {showMore && <div id="saas-desktop-more" className="saas-desktop-more">{extra.map(renderItem)}</div>}
        </>}
      </nav>
      <div className="saas-desktop-sidebar-footer"><div><Crown size={24} /><strong>SuriRent N.V.</strong><span>Superadmin omgeving</span></div></div>
    </aside>
  );
}

export function SaasDashboardTopbar({ user, onChange, onMenu, onSearch }) {
  const [query, setQuery] = useState('');
  const name = user?.name || user?.email || 'Superadmin';
  const initials = name.trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase();
  return (
    <header className="saas-dashboard-topbar" data-testid="saas-console-header">
      <button className="saas-kiosk-brand" type="button" onClick={() => onChange('saas_overview')}><Home size={34} /><strong>SuriRent N.V.</strong></button>
      <button className="saas-kiosk-scope" type="button" onClick={onMenu} aria-label="Navigatiemenu openen">Superadmin <ChevronDown size={16} /></button>
      <div className="saas-dashboard-top-spacer" />
      <form className="saas-dashboard-search" onSubmit={(event) => {
        event.preventDefault();
        onSearch(query.trim());
      }}>
        <Search size={20} />
        <input aria-label="Zoek bedrijven" placeholder="Zoek bedrijven..." value={query} onChange={(event) => { setQuery(event.target.value); onSearch(event.target.value); }} />
      </form>
      <button type="button" className="saas-dashboard-top-icon" onClick={() => onChange('saas_notifications')} aria-label="Notificaties"><Bell size={23} /></button>
      <button type="button" className="saas-dashboard-profile" onClick={() => onChange('saas_settings')} data-testid="saas-desktop-settings" aria-label="Superadmin instellingen">
        <span className="saas-dashboard-avatar">{initials}</span>
        <span><strong>{name}</strong><small>Superadmin</small></span><Settings size={17} />
      </button>
    </header>
  );
}
