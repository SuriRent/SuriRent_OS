import { Suspense, lazy, useEffect, useState } from 'react';
import { FileText, Loader2 } from 'lucide-react';
import { api, fmtMoney, formatError, MONTHS_NL, openAuthedPdf } from '../lib/api';

const TenantInvoiceForm = lazy(() => import('../pages/vastgoed/admin/invoices/InvoiceForm'));
const TenantPaymentForm = lazy(() => import('../pages/vastgoed/admin/Payments')
  .then((module) => ({ default: module.PaymentForm })));
const TenantPaymentPlanForm = lazy(() => import('../pages/vastgoed/admin/PaymentPlans')
  .then((module) => ({ default: module.CreatePlanSheet })));
const TenantDepositForm = lazy(() => import('../pages/vastgoed/admin/Deposits')
  .then((module) => ({ default: module.DepositForm })));

const TABS = [
  { id: 'finance', label: 'Financiën' },
  { id: 'contracts', label: 'Contracten' },
  { id: 'maintenance', label: 'Onderhoud' },
];

const STATUS = {
  open: 'Openstaand', overdue: 'Achterstallig', paid: 'Betaald', partial: 'Gedeeltelijk',
  draft: 'Concept', active: 'Actief', signed: 'Ondertekend', ended: 'Beëindigd',
  held: 'Ontvangen', refunded: 'Terugbetaald', archived: 'Gearchiveerd',
  in_progress: 'In behandeling', done: 'Afgerond',
};

function itemTitle(item, tab) {
  if (tab === 'contracts') return item.contract_number || 'Contract';
  if (tab === 'maintenance') return item.title || 'Onderhoudsmelding';
  return item.invoice_number || item.description || 'Factuur';
}

export default function KioskTenantDossier({
  Shell, tenant, apartmentId, canViewContracts, canManageRecords = false, onManageTenant, onManageApartment,
  onNewContract, onNewMaintenance, onClose,
}) {
  const [tab, setTab] = useState('finance');
  const [state, setState] = useState({ loading: true, items: [], error: '', truncated: false });
  const [financeState, setFinanceState] = useState({
    loading: true, invoices: [], payments: [], plans: [], deposits: [], error: '',
  });
  const [pdfError, setPdfError] = useState('');
  const [maintenanceError, setMaintenanceError] = useState('');
  const [updatingMaintenance, setUpdatingMaintenance] = useState(null);
  const [form, setForm] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    if (tab === 'finance') {
      setState({ loading: false, items: [], error: '', truncated: false });
      return () => { active = false; };
    }
    setState({ loading: true, items: [], error: '', truncated: false });
    setPdfError('');
    const url = tab === 'contracts' ? '/contracts' : '/maintenance';
    const params = tab === 'maintenance' ? undefined : { tenant_id: tenant.id };
    api.get(url, params ? { params } : undefined).then(({ data }) => {
      if (!active) return;
      const items = data;
      if (!Array.isArray(items)) throw new Error('Ongeldig antwoord van de server.');
      setState({
        loading: false,
        items: tab === 'maintenance'
          ? items.filter((item) => String(item.apartment_id) === String(apartmentId))
          : items.filter((item) => String(item.tenant_id) === String(tenant.id)),
        error: '',
        truncated: tab === 'contracts' && items.length >= 500,
      });
    }).catch((error) => {
      if (active) setState({ loading: false, items: [], error: formatError(error, 'Gegevens laden mislukt.'), truncated: false });
    });
    return () => { active = false; };
  }, [tab, tenant.id, apartmentId, attempt]);

  useEffect(() => {
    if (tab !== 'finance') return undefined;
    let active = true;
    setFinanceState({ loading: true, invoices: [], payments: [], plans: [], deposits: [], error: '' });
    Promise.all([
      api.get('/invoices/grouped', { params: { tenant_id: tenant.id, tab: 'all', limit: 1 } }),
      api.get('/payments', { params: { tenant_id: tenant.id, status: 'all', limit: 100 } }),
      api.get('/payment-plans', { params: { tenant_id: tenant.id, status: 'all' } }),
      api.get('/deposits', { params: { tenant_id: tenant.id } }),
    ]).then(([invoiceResult, paymentResult, planResult, depositResult]) => {
      const invoices = invoiceResult.data?.invoices;
      if (!Array.isArray(invoices) || !Array.isArray(paymentResult.data)
        || !Array.isArray(planResult.data) || !Array.isArray(depositResult.data)) {
        throw new Error('Ongeldig antwoord van de server.');
      }
      if (!active) return;
      const belongsToTenant = (item) => String(item.tenant_id) === String(tenant.id);
      setFinanceState({
        loading: false,
        invoices: invoices.filter(belongsToTenant),
        payments: paymentResult.data.filter(belongsToTenant),
        plans: planResult.data.filter(belongsToTenant),
        deposits: depositResult.data.filter(belongsToTenant),
        error: '',
      });
    }).catch((error) => {
      if (active) setFinanceState({
        loading: false, invoices: [], payments: [], plans: [], deposits: [],
        error: formatError(error, 'Financiële gegevens laden mislukt.'),
      });
    });
    return () => { active = false; };
  }, [tab, tenant.id, attempt]);

  const openPdf = async (item, itemTab) => {
    setPdfError('');
    try {
      const suffix = itemTab === 'contracts' && item.imported_document ? 'imported-pdf' : 'pdf';
      await openAuthedPdf(`/${itemTab === 'contracts' ? 'contracts' : 'invoices'}/${encodeURIComponent(item.id)}/${suffix}`);
    } catch (error) {
      setPdfError(formatError(error, 'PDF openen mislukt.'));
    }
  };

  const updateMaintenanceStatus = async (item) => {
    const nextStatus = item.status === 'open' ? 'in_progress' : item.status === 'in_progress' ? 'done' : 'open';
    setUpdatingMaintenance(item.id);
    setMaintenanceError('');
    try {
      await api.post(`/maintenance/${encodeURIComponent(item.id)}/status`, { status: nextStatus });
      setAttempt((value) => value + 1);
    } catch (error) {
      setMaintenanceError(formatError(error, 'Onderhoudsstatus bijwerken mislukt.'));
    } finally {
      setUpdatingMaintenance(null);
    }
  };

  return (
    <Shell title="Huurderdossier" subtitle={tenant.name} Icon={FileText} testId="tenant-dossier"
      onClose={onClose} wide tall fullscreenMobile>
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2" role="tablist" aria-label="Huurderdossier">
        {TABS.filter((item) => (item.id !== 'contracts' || canViewContracts)
          && (item.id !== 'maintenance' || apartmentId)).map((item) => (
          <button key={item.id} type="button" role="tab" aria-selected={tab === item.id}
            data-testid={`tenant-dossier-tab-${item.id}`} onClick={() => setTab(item.id)}
            className={`min-h-11 rounded-xl px-3 text-sm font-bold ${tab === item.id ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-700'}`}>
            {item.label}
          </button>
        ))}
      </div>
      {canManageRecords && (
        <section className="grid grid-cols-2 gap-2" aria-label="Beheer huurder en appartement">
          {onManageTenant && <button type="button" onClick={() => onManageTenant(tenant.id)}
            data-testid="tenant-dossier-manage-tenant"
            className="min-h-11 rounded-xl border border-slate-200 bg-white px-3 text-sm font-bold text-slate-700">
            Huurder bewerken
          </button>}
          {onManageApartment && apartmentId && <button type="button" onClick={() => onManageApartment(apartmentId)}
            data-testid="tenant-dossier-manage-apartment"
            className="min-h-11 rounded-xl border border-slate-200 bg-white px-3 text-sm font-bold text-slate-700">
            Appartement beheren
          </button>}
          {onNewContract && <button type="button" onClick={onNewContract}
            data-testid="tenant-dossier-new-contract"
            className="min-h-11 rounded-xl bg-orange-50 px-3 text-sm font-bold text-[#FF5C00]">
            Nieuw contract
          </button>}
          {onNewMaintenance && apartmentId && <button type="button" onClick={onNewMaintenance}
            data-testid="tenant-dossier-new-maintenance"
            className="min-h-11 rounded-xl bg-orange-50 px-3 text-sm font-bold text-[#FF5C00]">
            Onderhoud melden
          </button>}
        </section>
      )}
      {state.loading ? (
        tab === 'finance' ? null : (
        <p role="status" className="flex items-center justify-center gap-2 py-8 text-slate-500">
          <Loader2 className="h-5 w-5 animate-spin" /> Gegevens laden…
        </p>)
      ) : tab !== 'finance' && state.error ? (
        <div role="alert" className="rounded-xl bg-red-50 p-4 text-sm text-red-700">
          <p>Gegevens laden mislukt. {state.error}</p>
          <button type="button" onClick={() => setAttempt((value) => value + 1)}
            className="mt-2 min-h-11 font-bold">Opnieuw proberen</button>
        </div>
      ) : (
        <>
          {tab === 'finance' && financeState.loading && (
            <p role="status" className="flex items-center justify-center gap-2 py-8 text-slate-500">
              <Loader2 className="h-5 w-5 animate-spin" /> Financiële gegevens laden…
            </p>
          )}
          {tab === 'finance' && financeState.error && <div role="alert" className="rounded-xl bg-red-50 p-4 text-sm text-red-700">
            <p>Financiële gegevens laden mislukt. {financeState.error}</p>
            <button type="button" onClick={() => setAttempt((value) => value + 1)}
              className="mt-2 min-h-11 font-bold">Opnieuw proberen</button>
          </div>}
          {tab !== 'finance' && state.truncated && <p role="status" className="rounded-xl bg-amber-50 p-3 text-sm text-amber-800">
            Mogelijk ontbreken oudere gegevens. Controleer het volledige beheer overzicht.
          </p>}
          {pdfError && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{pdfError}</p>}
          {tab === 'maintenance' && maintenanceError && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{maintenanceError}</p>}
          {tab === 'finance' && !financeState.loading && !financeState.error && (
            <>
              {canManageRecords && <div className="flex flex-wrap gap-2" aria-label="Financiële acties">
                <button type="button" onClick={() => setForm('invoice')} data-testid="tenant-dossier-new-invoice"
                  className="min-h-11 rounded-xl bg-[#FF5C00] px-4 text-sm font-bold text-white">Factuur maken</button>
                <button type="button" onClick={() => setForm('payment')} data-testid="tenant-dossier-new-payment"
                  className="min-h-11 rounded-xl bg-emerald-600 px-4 text-sm font-bold text-white">Betaling registreren</button>
                {(apartmentId || tenant.apartment_id || tenant.apartment_number) && (
                  <button type="button" onClick={() => setForm('plan')} data-testid="tenant-dossier-new-plan"
                    className="min-h-11 rounded-xl bg-orange-50 px-4 text-sm font-bold text-[#FF5C00]">Regeling maken</button>
                )}
                <button type="button" onClick={() => setForm('deposit')} data-testid="tenant-dossier-new-deposit"
                  className="min-h-11 rounded-xl bg-slate-100 px-4 text-sm font-bold text-slate-700">Borg registreren</button>
              </div>}
              <div className="grid gap-3 sm:grid-cols-2">
                {[
                  { id: 'invoices', title: 'Facturen', items: financeState.invoices },
                  { id: 'payments', title: 'Betalingen', items: financeState.payments },
                  { id: 'plans', title: 'Regelingen', items: financeState.plans },
                  { id: 'deposits', title: 'Borg', items: financeState.deposits },
                ].map((section) => (
                  <section key={section.id} className="rounded-xl border border-slate-200 bg-white p-3"
                    data-testid={`tenant-dossier-finance-${section.id}`}>
                    <div className="mb-2 flex items-center justify-between">
                      <h3 className="font-black text-slate-900">{section.title}</h3>
                      <span className="text-xs font-bold text-slate-500">{section.items.length}</span>
                    </div>
                    {section.items.length === 0 ? <p className="py-3 text-sm text-slate-500">Geen gegevens gevonden.</p> : (
                      <div className="divide-y divide-slate-100">
                        {section.items.slice(0, 8).map((item) => {
                          const amount = section.id === 'invoices'
                            ? item.remaining_amount ?? Math.max(0, Number(item.amount || 0) - Number(item.paid_amount || 0))
                            : section.id === 'plans' ? item.remaining_amount ?? item.amount : item.amount;
                          const title = section.id === 'invoices' ? itemTitle(item, 'invoices')
                            : section.id === 'deposits' ? (item.receipt_no ? `Borg · ${item.receipt_no}` : 'Borg')
                              : section.id === 'plans' ? `${item.installments?.length || 0} termijnen`
                                : `${item.category || 'Betaling'}${item.paid_at ? ` · ${item.paid_at.slice(0, 10)}` : ''}`;
                          return (
                            <article key={item.id} className="flex items-start justify-between gap-3 py-2"
                              data-testid={`tenant-dossier-finance-item-${section.id}-${item.id}`}>
                              <div className="min-w-0">
                                <h4 className="truncate text-sm font-bold text-slate-900">{title}</h4>
                                <p className="mt-1 text-xs text-slate-600">{STATUS[item.status] || item.status || 'Status onbekend'}</p>
                                {section.id === 'invoices' && item.period_month >= 1 && item.period_month <= 12 && (
                                  <p className="text-xs text-slate-500">{MONTHS_NL[item.period_month - 1]} {item.period_year || ''}</p>
                                )}
                                {section.id === 'invoices' && !item.document_missing && (
                                  <button type="button" onClick={() => openPdf(item, 'invoices')}
                                    className="mt-1 min-h-9 rounded-lg bg-slate-50 px-2 text-xs font-bold text-[#FF5C00]">
                                    Bekijk PDF
                                  </button>
                                )}
                              </div>
                              <span className="shrink-0 text-sm font-black text-slate-900">
                                {fmtMoney(amount, item.currency || tenant.currency || 'SRD')}
                              </span>
                            </article>
                          );
                        })}
                      </div>
                    )}
                    {section.items.length > 8 && <p className="pt-2 text-xs text-slate-500">
                      Toont 8 van {section.items.length} records.
                    </p>}
                  </section>
                ))}
              </div>
              {form && <Suspense fallback={<p role="status" className="py-4 text-sm text-slate-500">Formulier openen…</p>}>
                {form === 'invoice' && <TenantInvoiceForm tenants={[tenant]} initialTenantId={tenant.id} portalToBody
                  onCancel={() => setForm('')} onSaved={() => { setForm(''); setAttempt((value) => value + 1); }} />}
                {form === 'payment' && <TenantPaymentForm tenants={[tenant]} initialTenantId={tenant.id} popup
                  onCancel={() => setForm('')} onSaved={() => { setForm(''); setAttempt((value) => value + 1); }} />}
                {form === 'plan' && <TenantPaymentPlanForm initialTenantId={tenant.id} popup
                  onClose={() => setForm('')} onCreated={() => { setForm(''); setAttempt((value) => value + 1); }} />}
                {form === 'deposit' && <TenantDepositForm tenants={[tenant]} initialTenantId={tenant.id} portalToBody
                  onCancel={() => setForm('')} onSaved={() => { setForm(''); setAttempt((value) => value + 1); }} />}
              </Suspense>}
            </>
          )}
          {tab !== 'finance' && (state.items.length === 0 ? <p className="py-8 text-center text-sm text-slate-500">Geen gegevens gevonden voor deze huurder.</p> : (
            <div className="space-y-2">
              {state.items.map((item) => (
                <article key={item.id} className="rounded-xl border border-slate-200 bg-slate-50 p-3"
                  data-testid={`tenant-dossier-item-${item.id}`}>
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h4 className="font-bold text-slate-900">{itemTitle(item, tab)}</h4>
                      <p className="mt-1 text-sm text-slate-600">
                        {tab === 'contracts' && item.document_missing ? 'Contract ontbreekt' : STATUS[item.status] || item.status || 'Status onbekend'}
                        {tab === 'contracts' && item.start_date ? ` · Vanaf ${item.start_date}` : ''}
                      </p>
                    </div>
                    {tab === 'contracts' && item.amount != null && <span className="shrink-0 text-sm font-black text-slate-900">{fmtMoney(item.amount, item.currency)}</span>}
                  </div>
                  {tab === 'maintenance' && item.description && <p className="mt-1 text-sm text-slate-600">{item.description}</p>}
                  {tab === 'contracts' && item.document_missing && <p className="mt-2 text-sm text-amber-800">
                    Upload het document later via Contracten of maak samen met de huurder een nieuw contract.
                  </p>}
                  {tab === 'maintenance' && canManageRecords && <button type="button"
                    onClick={() => updateMaintenanceStatus(item)} disabled={updatingMaintenance === item.id}
                    data-testid={`tenant-dossier-maintenance-status-${item.id}`}
                    className="mt-2 min-h-11 rounded-lg bg-white px-3 text-sm font-bold text-[#FF5C00] disabled:opacity-50">
                    {updatingMaintenance === item.id ? 'Bijwerken…'
                      : item.status === 'open' ? 'In behandeling zetten'
                        : item.status === 'in_progress' ? 'Afronden' : 'Heropenen'}
                  </button>}
                  {tab === 'contracts' && !item.document_missing && <button type="button" onClick={() => openPdf(item, 'contracts')}
                    className="mt-2 min-h-11 rounded-lg bg-white px-3 text-sm font-bold text-[#FF5C00]">
                    Bekijk PDF
                  </button>}
                </article>
              ))}
            </div>
          ))}
        </>
      )}
    </Shell>
  );
}
