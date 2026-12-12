import { AlertCircle, ArrowRight, Building2, CheckCircle2, Crown, Receipt, TrendingUp } from 'lucide-react';
import { fmtMoney } from '../../../lib/api';

const colors = ['#ff8616', '#252b33', '#ffdbb6', '#9299a5', '#d2a179', '#6b7280'];
const navigate = (id) => window.dispatchEvent(new CustomEvent('saas-nav', { detail: id }));
const money = (values, currency) => fmtMoney(values?.[currency] || 0, currency);
const monthLabel = (month) => {
  const [year, value] = month.split('-').map(Number);
  return new Intl.DateTimeFormat('nl-NL', { month: 'short' }).format(new Date(year, value - 1, 1));
};

function RevenueChart({ months, currency }) {
  if (!months.length) return <p className="saas-dashboard-empty">Omzetgegevens zijn niet beschikbaar.</p>;
  const values = months.map((month) => Number(month.by_currency?.[currency] || 0));
  const min = Math.min(0, ...values);
  const max = Math.max(0, ...values);
  const range = max - min || 1;
  const y = (value) => 172 - ((value - min) / range) * 142;
  const x = (index) => 30 + index * (540 / Math.max(months.length - 1, 1));
  const points = values.map((value, index) => `${x(index)},${y(value)}`).join(' ');
  const area = `${x(0)},${y(0)} ${points} ${x(values.length - 1)},${y(0)}`;
  return (
    <div>
      <svg viewBox="0 0 600 205" className="saas-dashboard-chart" role="img"
        aria-label={`Ontvangen betalingen in ${currency} over de afgelopen zes maanden`}>
        <defs>
          <linearGradient id="saas-revenue-fill" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor="#ff8616" stopOpacity=".25" />
            <stop offset="100%" stopColor="#ff8616" stopOpacity=".02" />
          </linearGradient>
        </defs>
        {[30, 65, 101, 136, 172].map((line) => <line key={line} x1="30" x2="570" y1={line} y2={line} stroke="#eceef0" />)}
        <polygon points={area} fill="url(#saas-revenue-fill)" />
        <polyline points={points} fill="none" stroke="#ff8616" strokeWidth="3" strokeLinejoin="round" />
        {months.map((month, index) => (
          <g key={month.month}>
            <circle cx={x(index)} cy={y(values[index])} r="5" fill="#ff8616">
              <title>{month.month}: {money(month.by_currency, currency)}</title>
            </circle>
            <text x={x(index)} y={y(values[index]) - 10} textAnchor="middle" fontSize="10" fontWeight="700" fill="#334155">
              {values[index].toLocaleString('nl-NL', { maximumFractionDigits: 2 })}
            </text>
            <text x={x(index)} y="197" textAnchor="middle" fontSize="12" fill="#475569">{monthLabel(month.month)}</text>
          </g>
        ))}
      </svg>
      <ul className="sr-only">
        {months.map((month) => <li key={month.month}>{month.month}: {money(month.by_currency, currency)}</li>)}
      </ul>
    </div>
  );
}

function PlanBreakdown({ plans, active, available }) {
  const entries = Object.entries(plans || {}).filter(([, count]) => count > 0).sort((a, b) => b[1] - a[1]);
  let position = 0;
  const segments = entries.map(([, count], index) => {
    const start = position;
    position += (count / active) * 100;
    return `${colors[index % colors.length]} ${start}% ${position}%`;
  });
  return (
    <div className="saas-dashboard-plans">
      <div className="saas-dashboard-donut" style={{ background: segments.length ? `conic-gradient(${segments.join(',')})` : '#e9ecef' }}>
        <div><strong>{available ? active : '—'}</strong><span>Actief</span></div>
      </div>
      <div className="saas-dashboard-legend">
        {entries.map(([plan, count], index) => (
          <div key={plan}><span className="saas-dashboard-dot" style={{ background: colors[index % colors.length] }} />
            <span className="saas-dashboard-plan-name">{plan}</span><strong>{count} ({Math.round(count / active * 100)}%)</strong>
          </div>
        ))}
        {!entries.length && <p className="saas-dashboard-empty">{available ? 'Geen actieve abonnementen.' : 'Niet beschikbaar.'}</p>}
      </div>
    </div>
  );
}

const statusNames = {
  active: 'Actief', trial: 'Proefperiode', expired: 'Verlopen', cancelled: 'Opgezegd',
  pending_payment: 'Betaling open', past_due: 'Betaling open',
};

export default function SaasDashboardPanels({ overview, overviewReachable, currency, uni5payHealth }) {
  const available = overview !== null;
  const data = overview || {};
  const months = data.monthly_payments || [];
  const currentMonth = months[months.length - 1];
  const count = (value) => available ? (value || 0) : '—';
  const cards = [
    { title: 'Totaal bedrijven', value: count(data.companies_total), id: 'companies', icon: Building2, target: 'companies' },
    { title: 'Actieve abonnementen', value: count(data.active), id: 'active', icon: Crown, target: 'plans' },
    { title: 'Ontvangen deze maand', value: available && currentMonth ? money(currentMonth.by_currency, currency) : '—', id: 'revenue', icon: TrendingUp, target: 'saas_payments' },
    { title: 'Openstaande facturen', value: available && data.outstanding_by_currency ? money(data.outstanding_by_currency, currency) : '—', id: 'outstanding', icon: Receipt, target: 'saas_invoices' },
  ];
  return (
    <div className="saas-dashboard-panels">
      <section className="saas-dashboard-kpis" aria-label="Platformcijfers">
        {cards.map(({ title, value, id, icon: Icon, target }, index) => (
          <button type="button" className="saas-dashboard-card saas-dashboard-kpi" key={id} onClick={() => navigate(target)}
            data-testid={id === 'outstanding' ? 'saas-quick-saas_invoices' : undefined}>
            <span className={`saas-dashboard-icon ${index % 2 ? 'dark' : ''}`}><Icon size={22} /></span>
            <span><span className="saas-dashboard-kpi-title">{title}</span>
              <strong data-testid={`saas-platform-${id}`}>{value}</strong>
              {id === 'outstanding' && data.outstanding_invoice_count != null && <small>{data.outstanding_invoice_count} facturen</small>}
              {id === 'revenue' && <small>Ontvangen betalingen, netto</small>}
            </span>
          </button>
        ))}
      </section>
      <div className="saas-dashboard-layout">
        <section className="saas-dashboard-card saas-dashboard-revenue">
          <div className="saas-dashboard-heading"><h2><TrendingUp /> Omzetontwikkeling</h2><span>Ontvangen · {currency}</span></div>
          <RevenueChart months={months} currency={currency} />
          <p className="saas-dashboard-caption">Ontvangen betalingen per maand, inclusief eventuele terugbetalingen.</p>
        </section>
        <section className="saas-dashboard-card">
          <div className="saas-dashboard-heading"><h2><Crown /> Abonnementen</h2></div>
          <PlanBreakdown plans={data.active_plans} active={data.active || 0} available={available && !!data.active_plans} />
        </section>
        <section className="saas-dashboard-card saas-dashboard-recent">
          <div className="saas-dashboard-heading"><h2><Building2 /> Recent aangemelde bedrijven</h2>
            <button type="button" onClick={() => navigate('companies')}>Bekijk alle <ArrowRight size={16} /></button>
          </div>
          {!available || !data.recent_companies ? <p className="saas-dashboard-empty">Bedrijfsgegevens zijn niet beschikbaar.</p>
            : !data.recent_companies.length ? <p className="saas-dashboard-empty">Nog geen bedrijven.</p>
              : <div className="saas-dashboard-table-wrap"><table className="saas-dashboard-table">
                <thead><tr><th>Bedrijf</th><th>Beheerder</th><th>Abonnement</th><th>Status</th><th>Aangemeld</th></tr></thead>
                <tbody>{data.recent_companies.map((company) => (
                  <tr key={company.id}><td>{company.name}</td><td>{company.admin_name || '—'}</td><td>{company.plan || '—'}</td>
                    <td><span className={`saas-dashboard-status ${company.billing_status === 'active' && !company.access_restricted ? 'active' : 'attention'}`}>
                      {company.access_restricted ? 'Beperkte toegang' : statusNames[company.billing_status] || company.billing_status || 'Onbekend'}
                    </span></td>
                    <td>{company.created_at && !Number.isNaN(Date.parse(company.created_at)) ? new Date(company.created_at).toLocaleString('nl-NL', { dateStyle: 'short', timeStyle: 'short' }) : '—'}</td></tr>
                ))}</tbody>
              </table></div>}
        </section>
        <div className="saas-dashboard-side">
          <section className="saas-dashboard-card">
            <div className="saas-dashboard-heading"><h2><CheckCircle2 /> Systeemstatus</h2></div>
            <div className="saas-dashboard-system-row"><span>API</span><strong className={overviewReachable ? 'ok' : ''}>{overviewReachable === null ? 'Niet gecontroleerd' : overviewReachable ? 'Bereikbaar' : 'Niet beschikbaar'}</strong></div>
            <div className="saas-dashboard-system-row"><span>Database</span><strong className={overviewReachable ? 'ok' : ''}>{overviewReachable ? 'Bereikbaar' : 'Niet vastgesteld'}</strong></div>
            <div className="saas-dashboard-system-row"><span>Uni5Pay+ (platform)</span>
              <strong className={uni5payHealth?.status === 'reachable' ? 'ok' : ''}>
                {{ reachable: 'Website bereikbaar', unavailable: 'Websitecontrole mislukt',
                  disabled: 'Uitgeschakeld', not_configured: 'Niet ingesteld' }[uni5payHealth?.status] || 'Niet gecontroleerd'}
              </strong>
            </div>
            <p className="saas-dashboard-caption">Alleen de website wordt gecontroleerd, niet de API-sleutel of betalingen.</p>
          </section>
          <section className="saas-dashboard-card">
            <div className="saas-dashboard-heading"><h2><AlertCircle /> Te ondernemen acties</h2></div>
            <button className="saas-dashboard-action" type="button" onClick={() => navigate('saas_invoices')} data-testid="saas-kpi-overdue">
              <span className="saas-dashboard-badge">{count(data.overdue_invoices)}</span><span>Facturen te laat betaald</span><ArrowRight size={15} />
            </button>
            <button className="saas-dashboard-action" type="button" onClick={() => navigate('saas_pending')}>
              <span className="saas-dashboard-badge amber">{count(data.pending_ocr)}</span><span>OCR-goedkeuringen</span><ArrowRight size={15} />
            </button>
          </section>
        </div>
      </div>
      <section className="saas-dashboard-card saas-dashboard-extra">
        <div className="saas-dashboard-heading"><h2>Platformactiviteit</h2></div>
        <p className="saas-dashboard-activity"><span>Bedrijven online</span><strong data-testid="saas-platform-online">{available ? data.online_now || 0 : '—'}</strong></p>
        <p className="saas-dashboard-activity"><span>Totaal ontvangen ({currency})</span><strong>{available && data.total_received_by_currency ? money(data.total_received_by_currency, currency) : '—'}</strong></p>
        <p className="saas-dashboard-activity"><span>Open facturen deze maand</span><strong>{count(data.current_month_open_count)}</strong></p>
      </section>
    </div>
  );
}
