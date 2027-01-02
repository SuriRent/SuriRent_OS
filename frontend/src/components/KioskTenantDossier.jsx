import { Suspense, lazy, useEffect, useState } from 'react';
import {
  Building2, CalendarClock, FilePlus2, FileText, Loader2, Receipt, ShieldCheck, UserRound, Wrench,
} from 'lucide-react';
import { api, fmtMoney, formatError, MONTHS_NL, openAuthedPdf } from '../lib/api';
import { groupByTenant } from '../pages/vastgoed/admin/invoices/helpers';
import { SendDialog } from './EmailDialog';
import KioskTablePagination, { KIOSK_TABLE_PAGE_SIZE } from './KioskTablePagination';

const TenantInvoiceForm = lazy(() => import('../pages/vastgoed/admin/invoices/InvoiceForm'));
const TenantPaymentPlanForm = lazy(() => import('../pages/vastgoed/admin/PaymentPlans')
  .then((module) => ({ default: module.CreatePlanSheet })));
const TenantDepositForm = lazy(() => import('../pages/vastgoed/admin/Deposits')
  .then((module) => ({ default: module.DepositForm })));
const InvoiceDetail = lazy(() => import('../pages/vastgoed/admin/invoices/InvoiceDetailPage'));
const ReminderModal = lazy(() => import('../pages/vastgoed/admin/invoices/ReminderModal'));
const PaymentDetail = lazy(() => import('../pages/vastgoed/admin/Payments')
  .then((module) => ({ default: module.PaymentDetail })));
const PlanDetail = lazy(() => import('../pages/vastgoed/admin/PaymentPlans')
  .then((module) => ({ default: module.PlanDetail })));
const DepositDetail = lazy(() => import('../pages/vastgoed/admin/Deposits'));

async function loadTenantPayments(tenantId) {
  const payments = [];
  const limit = 100;
  for (let offset = 0; ; offset += limit) {
    const { data } = await api.get('/payments', { params: { tenant_id: tenantId, status: 'all', limit, offset } });
    if (!Array.isArray(data)) throw new Error('Ongeldig antwoord van de betaaldienst.');
    if (offset && data.length && data.some((item) => payments.some((previous) => previous.id === item.id))) {
      throw new Error('De betaaldienst ondersteunt deze paginering niet. Werk de server bij en probeer opnieuw.');
    }
    payments.push(...data);
    if (data.length < limit) return payments;
  }
}

const TABS = [
  { id: 'finance', label: 'Financiën', hint: 'Huur en betalingen', Icon: Receipt },
  { id: 'contracts', label: 'Contracten', hint: 'Afspraken en documenten', Icon: FileText },
  { id: 'maintenance', label: 'Onderhoud', hint: 'Meldingen per woning', Icon: Wrench },
];

const STATUS = {
  open: 'Openstaand', overdue: 'Achterstallig', paid: 'Betaald', partial: 'Gedeeltelijk',
  draft: 'Concept', active: 'Actief', signed: 'Ondertekend', ended: 'Beëindigd',
  held: 'Ontvangen', refunded: 'Terugbetaald', archived: 'Gearchiveerd',
  in_progress: 'In behandeling', done: 'Afgerond', pending_approval: 'Ter controle',
  approved: 'Goedgekeurd', completed: 'Voltooid', cancelled: 'Geannuleerd',
};

function statusClass(status) {
  if (['paid', 'held', 'approved', 'completed', 'done', 'signed'].includes(status)) {
    return 'bg-emerald-50 text-emerald-700';
  }
  if (['overdue', 'open', 'partial', 'pending_approval', 'in_progress'].includes(status)) {
    return 'bg-amber-50 text-amber-800';
  }
  return 'bg-slate-100 text-slate-600';
}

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
  const [financeTab, setFinanceTab] = useState('invoices');
  const [financePage, setFinancePage] = useState(1);
  const [detail, setDetail] = useState(null);
  const [reminder, setReminder] = useState(null);
  const [emailing, setEmailing] = useState(null);
  const [actionError, setActionError] = useState('');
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
      loadTenantPayments(tenant.id),
      api.get('/payment-plans', { params: { tenant_id: tenant.id } }),
      api.get('/deposits', { params: { tenant_id: tenant.id } }),
    ]).then(([invoiceResult, paymentResult, planResult, depositResult]) => {
      const invoices = invoiceResult.data?.invoices;
      if (!Array.isArray(invoices) || !Array.isArray(paymentResult)
        || !Array.isArray(planResult.data) || !Array.isArray(depositResult.data)) {
        throw new Error('Ongeldig antwoord van de server.');
      }
      if (!active) return;
      const belongsToTenant = (item) => String(item.tenant_id) === String(tenant.id);
      setFinanceState({
        loading: false,
        invoices: invoices.filter(belongsToTenant),
        payments: paymentResult.filter(belongsToTenant),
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

  const outstandingByCurrency = financeState.invoices.reduce((totals, invoice) => {
    const currency = invoice.currency || tenant.currency || 'SRD';
    const amount = Math.max(0, Number(invoice.remaining_amount
      ?? (Number(invoice.amount || 0) - Number(invoice.paid_amount || 0))));
    totals[currency] = (totals[currency] || 0) + amount;
    return totals;
  }, {});
  const outstandingText = Object.entries(outstandingByCurrency)
    .map(([currency, amount]) => fmtMoney(amount, currency))
    .join(' · ') || fmtMoney(0, tenant.currency || 'SRD');
  const activePlanCount = financeState.plans.filter((plan) => plan.status === 'active').length;
  const heldDeposits = financeState.deposits.filter((deposit) => deposit.status === 'held');
  const depositsByCurrency = heldDeposits.reduce((totals, deposit) => {
    const currency = deposit.currency || tenant.currency || 'SRD';
    totals[currency] = (totals[currency] || 0) + Number(deposit.amount || 0);
    return totals;
  }, {});
  const depositsText = Object.entries(depositsByCurrency)
    .map(([currency, amount]) => fmtMoney(amount, currency))
    .join(' · ') || fmtMoney(0, tenant.currency || 'SRD');
  const visibleTabs = TABS.filter((item) => (item.id !== 'contracts' || canViewContracts)
    && (item.id !== 'maintenance' || apartmentId));
  const dossierTenant = { ...tenant, apartment_id: tenant.apartment_id || apartmentId };
  const invoiceGroup = groupByTenant(financeState.invoices, MONTHS_NL)[0];
  const closeDetail = () => { setDetail(null); setAttempt((value) => value + 1); };
  const removeInvoice = async (invoice) => {
    if (!canManageRecords || !financeState.invoices.some((item) => item.id === invoice.id)) return;
    setActionError('');
    try {
      await api.delete(`/invoices/${encodeURIComponent(invoice.id)}`);
      closeDetail();
    } catch (error) {
      setActionError(formatError(error, 'Factuur verwijderen mislukt.'));
    }
  };

  return (
    <Shell title="Huurderdossier"
      subtitle={tenant.apartment_number ? `${tenant.name} · ${tenant.apartment_number}` : tenant.name}
      Icon={FileText} testId="tenant-dossier"
      onClose={onClose} xwide tall fullscreenMobile>
      <div className={`sticky top-0 z-10 -mx-1 grid gap-2 bg-white/95 px-1 pb-3 pt-1 backdrop-blur-sm ${
        visibleTabs.length === 1 ? 'grid-cols-1' : visibleTabs.length === 2 ? 'grid-cols-2' : 'grid-cols-3'
      }`}
        role="tablist" aria-label="Huurderdossier">
        {visibleTabs.map((item) => (
          <button key={item.id} type="button" role="tab" aria-selected={tab === item.id}
            id={`tenant-dossier-tab-${item.id}`} aria-controls={`tenant-dossier-panel-${item.id}`}
            data-testid={`tenant-dossier-tab-${item.id}`} onClick={() => { setTab(item.id); setDetail(null); }}
            className={`flex min-h-[5rem] min-w-0 flex-col items-center justify-center gap-1 rounded-2xl border px-1.5 py-2 text-center transition-colors focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-orange-200 sm:flex-row sm:gap-2 sm:px-3 sm:text-left ${
              tab === item.id
                ? 'border-orange-300 bg-orange-50 text-[#C74700] shadow-sm'
                : 'border-slate-200 bg-white text-slate-700 hover:border-orange-200 hover:bg-orange-50/50'
            }`}>
            <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
              tab === item.id ? 'bg-orange-100' : 'bg-slate-100'
            }`}>
              <item.Icon className="h-5 w-5" aria-hidden="true" />
            </span>
            <span className="min-w-0">
              <span className="block truncate text-xs font-black sm:text-sm">{item.label}</span>
              <span className="hidden text-[11px] font-medium leading-tight text-slate-500 sm:block">{item.hint}</span>
            </span>
          </button>
        ))}
      </div>
      {canManageRecords && !detail && (
        <details className="rounded-xl border border-slate-200 bg-slate-50 p-3" aria-label="Beheer huurder en appartement">
          <summary className="cursor-pointer text-sm font-black text-slate-700">Huurder en woning beheren</summary>
          <div className="mt-3 grid grid-cols-2 gap-2 lg:grid-cols-4">
            {onManageTenant && <button type="button" onClick={() => onManageTenant(tenant.id)}
            data-testid="tenant-dossier-manage-tenant"
            className="flex min-h-14 items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white px-3 text-xs font-bold text-slate-700 transition hover:border-orange-200 hover:bg-orange-50 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-orange-200 sm:text-sm">
            <UserRound className="h-5 w-5 shrink-0 text-[#C74700]" aria-hidden="true" />
            Huurder bewerken
          </button>}
          {onManageApartment && apartmentId && <button type="button" onClick={() => onManageApartment(apartmentId)}
            data-testid="tenant-dossier-manage-apartment"
            className="flex min-h-14 items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white px-3 text-xs font-bold text-slate-700 transition hover:border-orange-200 hover:bg-orange-50 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-orange-200 sm:text-sm">
            <Building2 className="h-5 w-5 shrink-0 text-[#C74700]" aria-hidden="true" />
            Appartement beheren
          </button>}
          {onNewContract && <button type="button" onClick={onNewContract}
            data-testid="tenant-dossier-new-contract"
            className="flex min-h-14 items-center justify-center gap-2 rounded-xl bg-orange-100 px-3 text-xs font-bold text-[#C74700] transition hover:bg-orange-200 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-orange-200 sm:text-sm">
            <FilePlus2 className="h-5 w-5 shrink-0" aria-hidden="true" />
            Nieuw contract
          </button>}
          {onNewMaintenance && apartmentId && <button type="button" onClick={onNewMaintenance}
            data-testid="tenant-dossier-new-maintenance"
            className="flex min-h-14 items-center justify-center gap-2 rounded-xl bg-orange-100 px-3 text-xs font-bold text-[#C74700] transition hover:bg-orange-200 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-orange-200 sm:text-sm">
            <Wrench className="h-5 w-5 shrink-0" aria-hidden="true" />
            Onderhoud melden
          </button>}
          </div>
        </details>
      )}
      <div className="space-y-5 rounded-2xl border border-slate-100 bg-slate-50/70 p-3 sm:p-4"
        role="tabpanel" id={`tenant-dossier-panel-${tab}`} aria-labelledby={`tenant-dossier-tab-${tab}`}
        data-testid={`tenant-dossier-panel-${tab}`}>
        {tab !== 'finance' && state.loading ? (
        <p role="status" className="flex items-center justify-center gap-2 py-8 text-slate-500">
          <Loader2 className="h-5 w-5 animate-spin" /> Gegevens laden…
        </p>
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
          {actionError && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{actionError}</p>}
          {tab === 'maintenance' && maintenanceError && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{maintenanceError}</p>}
          {tab !== 'finance' && !state.loading && !state.error && (
            <div>
              <h2 className="text-lg font-black text-slate-900">
                {tab === 'contracts' ? 'Contracten' : 'Onderhoud'}
              </h2>
              <p className="mt-1 text-sm text-slate-600">
                {tab === 'contracts' ? `Contracten van ${tenant.name}.` : 'Meldingen voor dit appartement.'}
              </p>
            </div>
          )}
          {tab === 'finance' && !financeState.loading && !financeState.error && detail && (
            <Suspense fallback={<p role="status">Details openen…</p>}>
              {detail.type === 'invoices' && invoiceGroup && <InvoiceDetail group={invoiceGroup} tenants={[dossierTenant]}
                canManage={canManageRecords} allowPayment={false} onBack={closeDetail} onDeleteInvoice={removeInvoice}
                onReminder={(group, channel) => setReminder({ group, channel })} />}
              {detail.type === 'payments' && <PaymentDetail payment={detail.item} kioskMode
                invoices={financeState.invoices}
                canManage={false} onBack={closeDetail}
                onEmail={canManageRecords ? setEmailing : undefined} />}
              {detail.type === 'plans' && <PlanDetail planId={detail.item.id} initial={detail.item}
                kioskLayout embedded desktopPopup tenantInvoices={financeState.invoices}
                canManage={canManageRecords} allowPayment={false} onBack={closeDetail} />}
              {detail.type === 'deposits' && <DepositDetail embedded initialDetail={detail.item}
                canManage={canManageRecords} allowPayment={false} onDetailBack={closeDetail} />}
              {reminder && <ReminderModal group={reminder.group} initialChannel={reminder.channel} allowPaymentLink={false}
                onClose={() => setReminder(null)} onSent={() => setReminder(null)} />}
              {emailing && <SendDialog documentType="payment" documentId={emailing.id} documentLabel="kwitantie"
                title={`Kwitantie ${emailing.receipt_number || ''} verzenden`} tenantName={tenant.name}
                tenantEmail={tenant.email || ''} tenantPhone={tenant.phone || ''} onClose={() => setEmailing(null)} />}
            </Suspense>
          )}
          {tab === 'finance' && !financeState.loading && !financeState.error && !detail && (
            <>
              <div>
                <h2 className="text-lg font-black text-slate-900">Financieel overzicht</h2>
                <p className="mt-1 text-sm text-slate-600">Alle gegevens hieronder horen bij {tenant.name}.</p>
              </div>
              <div className="grid grid-cols-2 gap-2.5 sm:gap-3 lg:grid-cols-4" data-testid="tenant-dossier-finance-summary">
                {[
                  { id: 'outstanding', label: 'Openstaand', value: outstandingText, tone: 'border-orange-200 bg-orange-50 text-[#C74700]' },
                  { id: 'payments', label: 'Betalingen', value: `${financeState.payments.length} geregistreerd`, tone: 'border-emerald-100 bg-emerald-50 text-emerald-800' },
                  { id: 'plans', label: 'Actieve regelingen', value: String(activePlanCount), tone: 'border-sky-100 bg-sky-50 text-sky-800' },
                  { id: 'deposits', label: 'Ontvangen borg', value: depositsText, tone: 'border-violet-100 bg-violet-50 text-violet-800' },
                ].map((summary) => (
                  <div key={summary.id} className={`min-h-20 min-w-0 rounded-2xl border p-3.5 ${summary.tone}`}
                    data-testid={`tenant-dossier-finance-summary-${summary.id}`}>
                    <p className="text-xs font-bold uppercase tracking-wide opacity-75">{summary.label}</p>
                    <p className="mt-1 break-words text-base font-black leading-tight sm:text-lg">{summary.value}</p>
                  </div>
                ))}
              </div>
              <div className="flex gap-2 overflow-x-auto" role="tablist" aria-label="Financiële onderdelen">
                {[
                  { id: 'invoices', title: 'Facturen', items: financeState.invoices },
                  { id: 'payments', title: 'Betalingen', items: financeState.payments },
                  { id: 'plans', title: 'Regelingen', items: financeState.plans },
                  { id: 'deposits', title: 'Borg', items: financeState.deposits },
                ].map((section) => <button key={section.id} type="button" role="tab"
                  aria-selected={financeTab === section.id} data-testid={`tenant-dossier-finance-tab-${section.id}`}
                  onClick={() => { setFinanceTab(section.id); setFinancePage(1); }}
                  className={`min-h-11 shrink-0 rounded-xl px-4 text-sm font-bold ${financeTab === section.id ? 'bg-[#FF5C00] text-white' : 'bg-white text-slate-700'}`}>
                  {section.title} ({section.items.length})
                </button>)}
              </div>
              {[
                { id: 'invoices', title: 'Facturen', items: financeState.invoices, form: 'invoice', action: 'Factuur maken', Icon: Receipt },
                { id: 'payments', title: 'Betalingen', items: financeState.payments },
                { id: 'plans', title: 'Regelingen', items: financeState.plans, form: 'plan', action: 'Regeling aanmaken', Icon: CalendarClock },
                { id: 'deposits', title: 'Borg', items: financeState.deposits, form: 'deposit', action: 'Borg registreren', Icon: ShieldCheck },
              ].filter((section) => section.id === financeTab).map((section) => {
                const page = Math.min(financePage, Math.max(1, Math.ceil(section.items.length / KIOSK_TABLE_PAGE_SIZE)));
                return (
                  <section key={section.id} className="min-w-0 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm"
                    data-testid={`tenant-dossier-finance-${section.id}`}>
                    <div className="mb-3 flex items-center justify-between gap-2">
                      <h3 className="text-base font-black text-slate-900">{section.title}</h3>
                      {canManageRecords && section.form && (section.id !== 'plans' || dossierTenant.apartment_id || tenant.apartment_number) && (
                        <button type="button" onClick={() => setForm(section.form)} data-testid={`tenant-dossier-new-${section.form}`}
                          className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-[#FF5C00] px-3 text-sm font-bold text-white">
                          <section.Icon className="h-4 w-4" /> {section.action}
                        </button>
                      )}
                    </div>
                    {section.items.length === 0 ? <p className="rounded-xl bg-slate-50 px-3 py-5 text-center text-sm text-slate-500">
                      Geen {section.title.toLowerCase()} voor deze huurder.
                    </p> : (
                      <div className="divide-y divide-slate-100">
                        {section.items.slice((page - 1) * KIOSK_TABLE_PAGE_SIZE, page * KIOSK_TABLE_PAGE_SIZE).map((item) => {
                          const amount = section.id === 'invoices'
                            ? item.remaining_amount ?? Math.max(0, Number(item.amount || 0) - Number(item.paid_amount || 0))
                            : section.id === 'plans' ? item.remaining_amount ?? item.total_amount ?? item.amount : item.amount;
                          const title = section.id === 'invoices' ? itemTitle(item, 'invoices')
                            : section.id === 'deposits' ? (item.receipt_no ? `Borg · ${item.receipt_no}` : 'Borg')
                              : section.id === 'plans' ? `${item.installments?.length || 0} termijnen`
                                : `${item.category || 'Betaling'}${item.paid_at ? ` · ${item.paid_at.slice(0, 10)}` : ''}`;
                          return (
                            <article key={item.id} className="flex items-start justify-between gap-3 py-4 first:pt-0 last:pb-0"
                              data-testid={`tenant-dossier-finance-item-${section.id}-${item.id}`}>
                              <div className="min-w-0 flex-1">
                                <h4 className="truncate text-base font-bold text-slate-900">{title}</h4>
                                <span className={`mt-1 inline-flex min-h-6 items-center rounded-full px-2.5 py-1 text-xs font-bold ${statusClass(item.status)}`}>
                                  {STATUS[item.status] || item.status || 'Status onbekend'}
                                </span>
                                {section.id === 'invoices' && item.period_month >= 1 && item.period_month <= 12 && (
                                  <p className="mt-1 text-xs text-slate-500">{MONTHS_NL[item.period_month - 1]} {item.period_year || ''}</p>
                                )}
                                {section.id === 'plans' && item.next_due_date && (
                                  <p className="mt-1 text-xs text-slate-500">Volgende termijn: {item.next_due_date}</p>
                                )}
                                {section.id === 'deposits' && item.created_at && (
                                  <p className="mt-1 text-xs text-slate-500">Ontvangen: {item.created_at.slice(0, 10)}</p>
                                )}
                                {section.id === 'invoices' && !item.document_missing && (
                                  <button type="button" onClick={() => openPdf(item, 'invoices')}
                                    className="mt-2 min-h-9 rounded-lg bg-orange-50 px-2.5 text-xs font-bold text-[#C74700] hover:bg-orange-100">
                                    Bekijk PDF
                                  </button>
                                )}
                                <button type="button" onClick={() => setDetail({ type: section.id, item })}
                                  data-testid={`tenant-dossier-detail-${section.id}-${item.id}`}
                                  className="ml-2 mt-2 min-h-9 rounded-lg bg-slate-100 px-3 text-xs font-bold text-slate-700">
                                  Bekijk details
                                </button>
                              </div>
                              <span className="shrink-0 text-right text-base font-black text-slate-900">
                                {fmtMoney(amount, item.currency || tenant.currency || 'SRD')}
                              </span>
                            </article>
                          );
                        })}
                      </div>
                    )}
                    <KioskTablePagination count={section.items.length} page={page} setPage={setFinancePage}
                      unit={section.title.toLowerCase()} label={`Pagina's ${section.title.toLowerCase()}`} />
                  </section>
                );
              })}
              {form && <Suspense fallback={<p role="status" className="py-4 text-sm text-slate-500">Formulier openen…</p>}>
                {form === 'invoice' && <TenantInvoiceForm tenants={[dossierTenant]} initialTenantId={tenant.id} portalToBody
                  onCancel={() => setForm('')} onSaved={() => { setForm(''); setAttempt((value) => value + 1); }} />}
                {form === 'plan' && <TenantPaymentPlanForm initialTenantId={tenant.id} popup
                  onClose={() => setForm('')} onCreated={() => { setForm(''); setAttempt((value) => value + 1); }} />}
                {form === 'deposit' && <TenantDepositForm tenants={[tenant]} initialTenantId={tenant.id} portalToBody
                  onCancel={() => setForm('')} onSaved={() => { setForm(''); setAttempt((value) => value + 1); }} />}
              </Suspense>}
            </>
          )}
          {tab !== 'finance' && (state.items.length === 0 ? (
            <p role="status" className="rounded-xl border border-dashed border-slate-300 bg-white px-4 py-8 text-center text-sm text-slate-500">
              {tab === 'contracts' ? 'Er zijn nog geen contracten voor deze huurder.' : 'Er zijn nog geen onderhoudsmeldingen voor deze woning.'}
            </p>
          ) : (
            <div className="space-y-2">
              {state.items.map((item) => (
                <article key={item.id} className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm"
                  data-testid={`tenant-dossier-item-${item.id}`}>
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h4 className="font-bold text-slate-900">{itemTitle(item, tab)}</h4>
                      <span className={`mt-2 inline-flex rounded-full px-2 py-0.5 text-xs font-bold ${statusClass(item.status)}`}>
                        {tab === 'contracts' && item.document_missing ? 'Contract ontbreekt' : STATUS[item.status] || item.status || 'Status onbekend'}
                      </span>
                      {tab === 'contracts' && item.start_date && (
                        <p className="mt-2 text-xs text-slate-500">Startdatum: {item.start_date}</p>
                      )}
                    </div>
                    {tab === 'contracts' && item.amount != null && <span className="shrink-0 text-sm font-black text-slate-900">{fmtMoney(item.amount, item.currency)}</span>}
                  </div>
                  {tab === 'maintenance' && item.description && <p className="mt-3 rounded-lg bg-slate-50 p-3 text-sm text-slate-600">{item.description}</p>}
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
      </div>
    </Shell>
  );
}
