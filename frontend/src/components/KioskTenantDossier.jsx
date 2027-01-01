import { useEffect, useState } from 'react';
import { FileText, Loader2 } from 'lucide-react';
import { api, fmtMoney, formatError, MONTHS_NL, openAuthedPdf } from '../lib/api';

const TABS = [
  { id: 'invoices', label: 'Facturen' },
  { id: 'contracts', label: 'Contracten' },
  { id: 'deposits', label: 'Borg' },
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
  if (tab === 'deposits') return item.receipt_no ? `Borg · ${item.receipt_no}` : 'Borg';
  if (tab === 'maintenance') return item.title || 'Onderhoudsmelding';
  return item.invoice_number || item.description || 'Factuur';
}

export default function KioskTenantDossier({
  Shell, tenant, apartmentId, canViewContracts, canManageRecords = false, onManageTenant, onManageApartment,
  onNewContract, onNewMaintenance, onClose,
}) {
  const [tab, setTab] = useState('invoices');
  const [state, setState] = useState({ loading: true, items: [], error: '', truncated: false });
  const [pdfError, setPdfError] = useState('');
  const [maintenanceError, setMaintenanceError] = useState('');
  const [updatingMaintenance, setUpdatingMaintenance] = useState(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    setState({ loading: true, items: [], error: '', truncated: false });
    setPdfError('');
    const url = tab === 'invoices' ? '/invoices/grouped'
      : tab === 'contracts' ? '/contracts'
        : tab === 'deposits' ? '/deposits' : '/maintenance';
    const params = tab === 'invoices' ? { tenant_id: tenant.id, tab: 'all', limit: 1 }
      : tab === 'maintenance' ? undefined : { tenant_id: tenant.id };
    api.get(url, params ? { params } : undefined).then(({ data }) => {
      if (!active) return;
      const items = tab === 'invoices' ? data?.invoices : data;
      if (!Array.isArray(items)) throw new Error('Ongeldig antwoord van de server.');
      setState({
        loading: false,
        items: tab === 'maintenance'
          ? items.filter((item) => String(item.apartment_id) === String(apartmentId))
          : items.filter((item) => item.tenant_id === tenant.id),
        error: '',
        truncated: ['contracts', 'deposits'].includes(tab) && items.length >= 500,
      });
    }).catch((error) => {
      if (active) setState({ loading: false, items: [], error: formatError(error, 'Gegevens laden mislukt.'), truncated: false });
    });
    return () => { active = false; };
  }, [tab, tenant.id, apartmentId, attempt]);

  const openPdf = async (item) => {
    setPdfError('');
    try {
      const suffix = tab === 'contracts' && item.imported_document ? 'imported-pdf' : 'pdf';
      await openAuthedPdf(`/${tab === 'contracts' ? 'contracts' : 'invoices'}/${encodeURIComponent(item.id)}/${suffix}`);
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
        <p role="status" className="flex items-center justify-center gap-2 py-8 text-slate-500">
          <Loader2 className="h-5 w-5 animate-spin" /> Gegevens laden…
        </p>
      ) : state.error ? (
        <div role="alert" className="rounded-xl bg-red-50 p-4 text-sm text-red-700">
          <p>Gegevens laden mislukt. {state.error}</p>
          <button type="button" onClick={() => setAttempt((value) => value + 1)}
            className="mt-2 min-h-11 font-bold">Opnieuw proberen</button>
        </div>
      ) : (
        <>
          {state.truncated && <p role="status" className="rounded-xl bg-amber-50 p-3 text-sm text-amber-800">
            Mogelijk ontbreken oudere gegevens. Controleer het volledige beheer overzicht.
          </p>}
          {pdfError && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{pdfError}</p>}
          {tab === 'maintenance' && maintenanceError && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{maintenanceError}</p>}
          {state.items.length === 0 ? <p className="py-8 text-center text-sm text-slate-500">Geen gegevens gevonden voor deze huurder.</p> : (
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
                        {tab === 'invoices' && item.period_month >= 1 && item.period_month <= 12
                          ? ` · ${MONTHS_NL[item.period_month - 1]} ${item.period_year || ''}` : ''}
                      </p>
                      {tab === 'deposits' && item.created_at && <p className="text-sm text-slate-500">Ontvangen: {item.created_at.slice(0, 10)}</p>}
                    </div>
                    {['invoices', 'deposits'].includes(tab) && <span className="shrink-0 text-sm font-black text-slate-900">{fmtMoney(item.amount, item.currency)}</span>}
                  </div>
                  {tab === 'invoices' && <p className="mt-1 text-sm text-slate-600">
                    Openstaand: {fmtMoney(item.remaining_amount ?? Math.max(0, Number(item.amount || 0) - Number(item.paid_amount || 0)), item.currency)}
                  </p>}
                  {tab === 'deposits' && item.status !== 'held' && <p className="mt-1 text-sm text-slate-600">
                    Terugbetaald: {fmtMoney(item.refund_amount, item.currency)}
                  </p>}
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
                  {['invoices', 'contracts'].includes(tab) && !item.document_missing && <button type="button" onClick={() => openPdf(item)}
                    className="mt-2 min-h-11 rounded-lg bg-white px-3 text-sm font-bold text-[#FF5C00]">
                    Bekijk PDF
                  </button>}
                </article>
              ))}
            </div>
          )}
        </>
      )}
    </Shell>
  );
}
