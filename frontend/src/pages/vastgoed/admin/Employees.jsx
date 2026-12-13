import { useState, useEffect, useCallback } from 'react';
import { FxRow, FxEmpty, FxIconBtn, useKioskFx } from '../../../components/KioskFx';
import { useEmbedConfirm } from '../../../components/EmbedConfirm';
import { Banknote, Plus, X, Check, Loader2, Users as UsersIcon, Trash2, Pencil, KeyRound, ShieldCheck, Search } from 'lucide-react';
import { api, formatError, fmtMoney } from '../../../lib/api';
import { useApiSWR } from '../../../lib/swr';
import KeyboardSafeModal from '../../../components/KeyboardSafeModal';
import KioskTablePagination, { KIOSK_TABLE_PAGE_SIZE } from '../../../components/KioskTablePagination';
import EmployeePayout, { SalaryPeriodControls } from '../../../components/EmployeePayout';

function EmpActions({ e, onPin, onEdit, onDelete }) {
  const fx = useKioskFx();
  const protectedAdmin = localStorage.getItem('kiosk_staff') === '1' && (e.app_role || 'admin') === 'admin';
  const btn = 'inline-flex items-center justify-center w-10 h-10 md:w-8 md:h-8 rounded-lg';
  if (fx) {
    return (
      <>
        {!protectedAdmin && <FxIconBtn onClick={() => onPin(e)} title={e.has_kiosk_pin ? 'PIN wijzigen' : 'PIN instellen'} testId={`emp-pin-${e.id}`}>
          <KeyRound className={`w-4 h-4 ${e.has_kiosk_pin ? 'text-emerald-600' : 'text-amber-600'}`} /></FxIconBtn>}
        <FxIconBtn onClick={() => onEdit(e)} title="Bewerken" testId={`emp-edit-${e.id}`}><Pencil className="w-4 h-4" /></FxIconBtn>
        {!protectedAdmin && <FxIconBtn onClick={() => onDelete(e.id)} danger title="Verwijderen" testId={`emp-delete-${e.id}`}><Trash2 className="w-4 h-4" /></FxIconBtn>}
      </>
    );
  }
  return (
    <div className="inline-flex items-center gap-1">
      {!protectedAdmin && <button onClick={() => onPin(e)} data-testid={`emp-pin-${e.id}`} title={e.has_kiosk_pin ? 'PIN wijzigen' : 'PIN instellen'}
        className={`${btn} ${e.has_kiosk_pin ? 'bg-emerald-50 hover:bg-emerald-100 text-emerald-700' : 'bg-amber-50 hover:bg-amber-100 text-amber-700'}`}>
        <KeyRound className="w-3.5 h-3.5" />
      </button>}
      <button onClick={() => onEdit(e)} data-testid={`emp-edit-${e.id}`} className={`${btn} bg-slate-100 hover:bg-slate-200 text-slate-600`}>
        <Pencil className="w-3.5 h-3.5" />
      </button>
      {!protectedAdmin && <button onClick={() => onDelete(e.id)} data-testid={`emp-delete-${e.id}`} className={`${btn} bg-red-50 hover:bg-red-100 text-red-500`}>
        <Trash2 className="w-3.5 h-3.5" />
      </button>}
    </div>
  );
}

function PageHeader({ title, subtitle, action, hideTitle = false }) {
  return (
    <div className={`flex flex-col sm:flex-row sm:items-end justify-between gap-3 ${hideTitle ? 'mb-4' : 'mb-6'}`}>
      <div className={hideTitle ? 'hidden' : ''}>
        <h1 className="text-2xl md:text-3xl font-black text-slate-900 tracking-tight">{title}</h1>
        {subtitle && <p className="text-sm text-slate-500 mt-1">{subtitle}</p>}
      </div>
      {action}
    </div>
  );
}

function EmployeeForm({ initial, onCancel, onSaved, portalToBody = false }) {
  const isStaff = localStorage.getItem('kiosk_staff') === '1';
  const protectedAdmin = isStaff && initial && (initial.app_role || 'admin') === 'admin';
  const [data, setData] = useState(() => ({
    name: '', role: '', app_role: isStaff ? 'kiosk' : 'admin', phone: '', email: '', monthly_salary: 0, currency: 'SRD', active: true,
    ...(initial || {}), password: '', pin: '',
  }));
  const isNew = !initial?.id;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const save = async () => {
    setError('');
    if (isNew && !/^\d{4}$/.test(data.pin)) { setError('PIN is verplicht (precies 4 cijfers).'); return; }
    if (data.pin && !/^\d{4}$/.test(data.pin)) { setError('PIN moet uit precies 4 cijfers bestaan.'); return; }
    if (data.password && data.password.length < 6) { setError('Wachtwoord moet minimaal 6 tekens zijn.'); return; }
    if (data.password && !data.email.trim()) { setError('Vul een e-mailadres in om een login aan te maken.'); return; }
    setLoading(true);
    try {
      const { id, created_at, has_kiosk_pin, has_login, ...rest } = data;
      const payload = { ...rest, monthly_salary: parseFloat(data.monthly_salary) || 0,
        password: data.password || null, pin: data.pin || null };
      if (initial?.id) {
        const { data: r } = await api.put(`/employees/${initial.id}`, payload);
        onSaved(r);
      } else {
        const { data: r } = await api.post('/employees', payload);
        onSaved(r);
      }
    } catch (e) { setError(formatError(e)); }
    finally { setLoading(false); }
  };
  const APP_ROLES = [
    { value: 'admin', label: 'Beheerder', desc: 'Volledige toegang, betalingen direct geboekt' },
    { value: 'boekhouder', label: 'Boekhouder', desc: 'Betalingen direct geboekt, financiën' },
    { value: 'kiosk', label: 'Kiosk medewerker', desc: 'Toegang tot de kiosk behalve instellingen; betalingen direct geboekt' },
  ];
  return (
    <KeyboardSafeModal onClose={onCancel} testId="employee-modal" maxWidthClass="sm:max-w-lg" portalToBody={portalToBody}>
      <KeyboardSafeModal.Header>
        <div className="flex items-center justify-between">
          <h3 className="text-xl font-black text-slate-900">{initial ? 'Werknemer bewerken' : 'Nieuwe werknemer'}</h3>
          <button type="button" onClick={onCancel} aria-label="Sluiten" className="w-9 h-9 rounded-full bg-slate-100 flex items-center justify-center"><X className="w-4 h-4" /></button>
        </div>
      </KeyboardSafeModal.Header>
      <KeyboardSafeModal.Body>
        {error && <div className="mb-4 p-2.5 bg-red-50 border border-red-200 text-red-600 rounded-xl text-sm">{error}</div>}
        <div className="space-y-3">
          <div>
            <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Naam *</label>
            <input value={data.name} onChange={(e) => setData({ ...data, name: e.target.value })} data-testid="emp-name" required
              className="w-full mt-1 h-12 px-4 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none" />
          </div>
          <div>
            <label className="text-xs font-bold uppercase tracking-widest text-slate-500 mb-1.5 block">Systeemrol *</label>
            <div className="grid grid-cols-1 gap-2">
              {APP_ROLES.filter((r) => !isStaff || protectedAdmin || r.value !== 'admin').map((r) => (
                <button key={r.value} type="button" onClick={() => setData({ ...data, app_role: r.value })}
                  disabled={protectedAdmin}
                  data-testid={`emp-approle-${r.value}`}
                  className={`text-left p-3 rounded-xl border-2 transition ${data.app_role === r.value ? 'border-[#FF5C00] bg-orange-50' : 'border-slate-200 hover:border-slate-300'}`}>
                  <div className="flex items-center justify-between">
                    <p className="font-bold text-sm text-slate-900">{r.label}</p>
                    {data.app_role === r.value && <Check className="w-4 h-4 text-[#FF5C00]" />}
                  </div>
                  <p className="text-xs text-slate-500 mt-0.5">{r.desc}</p>
                </button>
              ))}
            </div>
          </div>
          <div>
            <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Functie / titel (optioneel)</label>
            <input value={data.role} onChange={(e) => setData({ ...data, role: e.target.value })} data-testid="emp-role"
              placeholder="Bv. Receptionist, Kassier…"
              className="w-full mt-1 h-12 px-4 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none" />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Telefoon</label>
              <input value={data.phone} onChange={(e) => setData({ ...data, phone: e.target.value })} data-testid="emp-phone"
                className="w-full mt-1 h-12 px-4 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none" />
            </div>
            <div>
              <label className="text-xs font-bold uppercase tracking-widest text-slate-500">E-mail</label>
              <input type="email" disabled={protectedAdmin} value={data.email} onChange={(e) => setData({ ...data, email: e.target.value })} data-testid="emp-email"
                className="w-full mt-1 h-12 px-4 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none" />
            </div>
          </div>
          {!protectedAdmin && <LoginFields data={data} setData={setData} isNew={isNew} hasLogin={initial?.has_login} />}
          <div className="grid grid-cols-2 gap-3">
            <div className="col-span-2">
              <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Maandsalaris</label>
              <input type="number" step="0.01" value={data.monthly_salary} onChange={(e) => setData({ ...data, monthly_salary: e.target.value })}
                data-testid="emp-salary"
                className="w-full mt-1 h-12 px-4 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none" />
            </div>
            <div>
              <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Valuta</label>
              <select value={data.currency} onChange={(e) => setData({ ...data, currency: e.target.value })} data-testid="emp-currency"
                className="w-full mt-1 h-12 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none bg-white">
                <option value="SRD">SRD</option><option value="USD">USD</option><option value="EUR">EUR</option>
              </select>
            </div>
          </div>
          <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
            <input type="checkbox" disabled={protectedAdmin} checked={data.active} onChange={(e) => setData({ ...data, active: e.target.checked })} className="w-4 h-4 accent-[#FF5C00]" />
            Actief in dienst
          </label>
        </div>
      </KeyboardSafeModal.Body>
      <KeyboardSafeModal.Footer className="flex gap-3">
        <button onClick={onCancel} className="flex-1 h-12 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold">Annuleren</button>
        <button onClick={save} disabled={loading || !data.name} data-testid="emp-save"
          className="flex-1 h-12 rounded-xl bg-[#FF5C00] hover:bg-[#E05200] text-white font-bold flex items-center justify-center gap-2 disabled:opacity-50">
          {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
          Opslaan
        </button>
      </KeyboardSafeModal.Footer>
    </KeyboardSafeModal>
  );
}

// Inloggegevens: e-mail (hierboven) + wachtwoord + verplichte 4-cijferige PIN.
function LoginFields({ data, setData, isNew, hasLogin }) {
  const inputCls = 'w-full mt-1 h-12 px-4 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none';
  return (
    <div className="rounded-2xl border-2 border-orange-100 bg-orange-50/40 p-3 sm:p-4 space-y-3" data-testid="emp-login-fields">
      <div className="flex items-center gap-2">
        <KeyRound className="w-4 h-4 text-[#FF5C00]" />
        <p className="text-sm font-black text-slate-900">Inloggen</p>
        {hasLogin && <span className="ml-auto text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700">Login actief</span>}
      </div>
      <p className="text-xs text-slate-500 leading-relaxed">
        De werknemer logt één keer in met e-mail + wachtwoord. Daarna is op dat apparaat alleen de PIN nodig.
      </p>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Wachtwoord</label>
          <input type="password" autoComplete="new-password" value={data.password}
            onChange={(e) => setData({ ...data, password: e.target.value })} data-testid="emp-password"
            placeholder={isNew || !hasLogin ? 'Min. 6 tekens' : 'Leeg = ongewijzigd'} className={inputCls} />
        </div>
        <div>
          <label className="text-xs font-bold uppercase tracking-widest text-slate-500">PIN (4 cijfers){isNew && ' *'}</label>
          <input type="password" inputMode="numeric" autoComplete="off" maxLength={4} value={data.pin}
            onChange={(e) => setData({ ...data, pin: e.target.value.replace(/\D/g, '').slice(0, 4) })} data-testid="emp-pin"
            placeholder={isNew ? '• • • •' : 'Leeg = ongewijzigd'}
            className={`${inputCls} font-mono tracking-[0.4em] text-center`} />
        </div>
      </div>
    </div>
  );
}

function EmployeesDesktop({ employees, loading, error, query, setQuery, page, setPage, onNewEmployee,
  onPin, onEdit, onDelete, payroll, payrollControls, onPayout }) {
  const term = query.trim().toLowerCase();
  const filteredEmployees = employees.filter((e) => !term || [e.name, e.role, e.phone, e.email, e.app_role]
    .filter(Boolean).join(' ').toLowerCase().includes(term));
  const rows = filteredEmployees;
  const start = (Math.min(page, Math.max(1, Math.ceil(rows.length / KIOSK_TABLE_PAGE_SIZE))) - 1) * KIOSK_TABLE_PAGE_SIZE;
  const periodFor = (id) => payroll?.periods?.find((period) => period.employee_id === id);
  const th = 'border-r border-slate-200 px-3 py-4 last:border-r-0';
  const td = 'break-words border-r border-slate-100 px-3 py-3 last:border-r-0';
  return <section className="space-y-4 pb-2" data-testid="kiosk-emp-list">
    {payrollControls}
      <div className="flex flex-wrap gap-3">
        <label className="flex min-h-14 min-w-[220px] flex-1 items-center rounded-xl border border-slate-200 bg-slate-50 px-3">
          <Search className="h-5 w-5 shrink-0 text-slate-400" />
          <input value={query} onChange={(e) => { setQuery(e.target.value); setPage(1); }} data-testid="employee-search"
            aria-label="Zoek werknemers" placeholder="Zoek werknemer, rol of contact…"
            className="min-w-0 flex-1 !border-0 !bg-transparent !px-3 text-sm outline-none !shadow-none" />
          {query && <button type="button" onClick={() => { setQuery(''); setPage(1); }} aria-label="Zoekopdracht wissen" className="flex h-11 w-11 items-center justify-center"><X className="h-4 w-4" /></button>}
        </label>
        <button type="button" onClick={onNewEmployee} data-testid="emp-new-btn"
          className="inline-flex min-h-12 items-center gap-2 rounded-2xl bg-[#FF5C00] px-4 text-sm font-black text-white"><Plus className="h-4 w-4" /> Nieuwe werknemer</button>
      </div>
      <div data-testid="emp-filter-bar"><span className="inline-flex min-h-11 items-center rounded-xl bg-[#FF5C00] px-4 text-sm font-bold text-white">Personeel {employees.length}</span></div>
    {error && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm font-semibold text-red-700">{error}</p>}
    {loading && <Loader2 className="mx-auto my-8 h-7 w-7 animate-spin text-[#FF5C00]" />}
    {!loading && !error && <>
      <div className="overflow-x-auto rounded-xl border border-slate-200" data-testid="kiosk-emp-table">
        <table className="w-full min-w-[1000px] table-fixed text-left">
          <thead className="bg-slate-100 text-sm font-bold text-slate-700"><tr>
            {['Naam', 'Functie', 'Rol', 'Contact', 'Salaris', 'Uitbetaald', 'Open', 'Status', 'Acties']
              .map((label) => <th key={label} scope="col" className={`${th} ${label === 'Acties' ? 'w-[300px]' : ''}`}>{label}</th>)}
          </tr></thead>
          <tbody>{rows.slice(start, start + KIOSK_TABLE_PAGE_SIZE).map((row) =>
            <tr key={row.id} data-testid={`emp-row-${row.id}`} className="border-t border-slate-100 bg-white text-sm text-slate-900">
              <td className={td}>{row.name}</td><td className={td}>{row.role || '—'}</td>
              <td className={td}><RoleBadge appRole={row.app_role} hasKioskPin={row.has_kiosk_pin} /></td>
              <td className={td}>{[row.phone, row.email].filter(Boolean).join(' · ') || '—'}</td>
              <td className={td}>{fmtMoney(periodFor(row.id)?.salary ?? row.monthly_salary, periodFor(row.id)?.currency || row.currency)}</td>
              <td className={td}>{payroll ? fmtMoney(periodFor(row.id)?.paid ?? 0, periodFor(row.id)?.currency || row.currency) : '—'}</td>
              <td className={td}>{payroll ? fmtMoney(periodFor(row.id)?.remaining ?? row.monthly_salary, periodFor(row.id)?.currency || row.currency) : '—'}</td>
              <td className={td}><span className={`rounded-full px-3 py-1 text-xs font-bold ${row.active ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-700'}`}>{row.active ? 'Actief' : 'Inactief'}</span></td>
              <td className={td}><div className="flex flex-nowrap gap-2 whitespace-nowrap">
                <button type="button" onClick={() => onPayout(row)} disabled={!payroll}
                  data-testid={`salary-payout-open-${row.id}`} className="inline-flex min-h-11 items-center gap-1 rounded-lg bg-[#FF5C00] px-3 text-sm font-bold text-white disabled:opacity-50"><Banknote className="h-4 w-4" /> Uitbetaling</button>
                <EmpActions e={row} onPin={onPin} onEdit={onEdit} onDelete={onDelete} />
              </div></td>
            </tr>)}</tbody>
        </table>
      </div>
      {!rows.length && <p className="rounded-2xl bg-slate-50 py-12 text-center text-sm font-semibold text-slate-500">Geen werknemers gevonden.</p>}
      <KioskTablePagination count={rows.length} page={page} setPage={setPage} unit="werknemers" label="Pagina's werknemers" />
    </>}
  </section>;
}

export default function Employees({ embedded = false }) {
  const [askConfirm, confirmNode] = useEmbedConfirm(embedded);
  // SWR + SSE live-sync — geen useEffect fetch, geen polling.
  const { data: empRaw, error: empError, mutate: refetchEmp } = useApiSWR('/employees');
  const employees = Array.isArray(empRaw) ? empRaw : [];
  const [editing, setEditing] = useState(null);
  const [creatingEmp, setCreatingEmp] = useState(false);
  const [pinFor, setPinFor] = useState(null);
  const [fxQ, setFxQ] = useState('');
  const [desktopViewport, setDesktopViewport] = useState(() => typeof window !== 'undefined' && window.innerWidth >= 768);
  const [page, setPage] = useState(1);
  const [actionError, setActionError] = useState('');
  const [salaryPeriod, setSalaryPeriod] = useState(() => {
    const now = new Date();
    return { month: now.getMonth() + 1, year: now.getFullYear() };
  });
  const [payoutFor, setPayoutFor] = useState(null);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [reverseBusy, setReverseBusy] = useState(false);
  const { data: payrollRaw, error: payrollError, mutate: refetchPayroll } = useApiSWR(
    `/salary-payouts?period_month=${salaryPeriod.month}&period_year=${salaryPeriod.year}`, { keepPreviousData: false },
  );
  const payroll = payrollRaw && Array.isArray(payrollRaw.periods) && typeof payrollRaw.cash_enabled === 'boolean' ? payrollRaw : null;
  const desktopKiosk = embedded && desktopViewport;
  useEffect(() => {
    const update = () => setDesktopViewport(window.innerWidth >= 768);
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  useEffect(() => {
    const onNew = () => setCreatingEmp(true);
    window.addEventListener('kiosk-emp-new', onNew);
    return () => window.removeEventListener('kiosk-emp-new', onNew);
  }, []);

  const load = useCallback(async () => {
    await refetchEmp();
  }, [refetchEmp]);

  const delEmp = async (id) => {
    if (!(await askConfirm('Werknemer verwijderen?'))) return;
    setActionError('');
    try { await api.delete(`/employees/${id}`); await load(); }
    catch (e) { setActionError(formatError(e, 'Werknemer verwijderen mislukt.')); }
  };
  const setCashEnabled = async (enabled) => {
    setSettingsBusy(true); setActionError('');
    try { await api.put('/salary-payouts/settings', { cash_enabled: enabled }); await refetchPayroll(); }
    catch (e) { setActionError(formatError(e, 'Instelling opslaan mislukt.')); }
    finally { setSettingsBusy(false); }
  };
  const reversePayout = async (period, payout, confirmed = false) => {
    if (reverseBusy || (!confirmed && !(await askConfirm('Uitbetaling terugdraaien? Een gekoppelde kasuitgave wordt ook teruggedraaid.')))) return null;
    setReverseBusy(true); setActionError('');
    try {
      await api.post(`/salary-payouts/${period.id}/${payout.id}/reverse`);
      await refetchPayroll();
      return null;
    } catch (e) {
      const message = formatError(e, 'Uitbetaling terugdraaien mislukt.');
      setActionError(message);
      return message;
    } finally { setReverseBusy(false); }
  };
  const stepSalaryMonth = (step) => setSalaryPeriod(({ month, year }) => {
    const date = new Date(year, month - 1 + step, 1);
    return { month: date.getMonth() + 1, year: date.getFullYear() };
  });
  const payrollControls = <SalaryPeriodControls month={salaryPeriod.month} year={salaryPeriod.year} onStep={stepSalaryMonth}
    cashEnabled={payroll?.cash_enabled ?? false} settingsLoading={settingsBusy || !payroll} onCashChange={setCashEnabled} />;
  const payrollMessage = payrollError ? formatError(payrollError, 'Salarisuitbetalingen konden niet worden geladen.')
    : payrollRaw !== undefined && !payroll ? 'De salarisdienst gaf een ongeldig antwoord.' : '';
  const payrollLoading = !payroll && !payrollMessage && <p className="text-sm text-slate-500">Salarisgegevens laden...</p>;
  const payoutModal = payoutFor && payroll && <EmployeePayout employee={payoutFor} kiosk={embedded}
    period={payroll.periods.find((p) => p.employee_id === payoutFor.id)} month={salaryPeriod.month} year={salaryPeriod.year}
    cashEnabled={payroll.cash_enabled} onCancel={() => setPayoutFor(null)} onReverse={reversePayout}
    onSaved={refetchPayroll} />;
  if (desktopKiosk) {
    const dataError = empError;
    const invalidData = empRaw !== undefined && !Array.isArray(empRaw);
    return <div className="space-y-4" data-testid="employees-page">
      {confirmNode}
      {actionError && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{actionError}</p>}
      {payrollMessage && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{payrollMessage}</p>}
      {payrollLoading}
      <EmployeesDesktop employees={employees} loading={!dataError && empRaw === undefined}
        error={dataError ? formatError(dataError, 'Werknemers konden niet worden geladen.') : invalidData ? 'De personeelsdienst gaf een ongeldig antwoord.' : ''}
        query={fxQ} setQuery={setFxQ} page={page} setPage={setPage}
        onNewEmployee={() => setCreatingEmp(true)}
        onPin={setPinFor} onEdit={setEditing} onDelete={delEmp}
        payroll={payroll} payrollControls={payrollControls} onPayout={setPayoutFor} />
      {payoutModal}
      {(editing || creatingEmp) && <EmployeeForm initial={editing} portalToBody={!editing}
        onCancel={() => { setEditing(null); setCreatingEmp(false); }}
        onSaved={() => { setEditing(null); setCreatingEmp(false); load(); }} />}
      {pinFor && <KioskPinModal employee={pinFor} onCancel={() => setPinFor(null)} onSaved={() => { setPinFor(null); load(); }} />}
    </div>;
  }

  if (embedded) {
    const n = fxQ.trim().toLowerCase();
    const filteredEmployees = employees.filter((e) => !n || [e.name, e.role, e.phone, e.email, e.app_role]
      .filter(Boolean).join(' ').toLowerCase().includes(n));
    const listCount = filteredEmployees.length;
    return (
      <div className="space-y-4" data-testid="employees-page">
        {confirmNode}
        {actionError && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{actionError}</p>}
        {payrollMessage && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{payrollMessage}</p>}
        {payrollLoading}
        {payrollControls}
        {payoutModal}
        <section className="space-y-3 rounded-3xl border border-slate-100 bg-white p-3 shadow-[0_8px_22px_-14px_rgba(15,23,42,0.28)]"
          data-testid="employee-list-panel">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <h2 className="font-black tracking-tight text-slate-900">Werknemers</h2>
              <p className="text-sm text-slate-500">Beheer personeel en salaris</p>
            </div>
            <span className="shrink-0 rounded-full bg-orange-50 px-3 py-1.5 text-xs font-bold text-[#FF5C00]"
              data-testid="employee-list-count">{listCount} {listCount === 1 ? 'werknemer' : 'werknemers'}</span>
          </div>
          <div data-testid="emp-filter-bar"><span className="inline-flex rounded-full bg-[#FF5C00] px-3 py-2 text-xs font-bold text-white">Personeel <span className="ml-1.5 opacity-80">{employees.length}</span></span></div>
          <div className="apt-search-field flex h-12 min-w-0 items-center rounded-2xl border bg-slate-50 px-3 transition focus-within:border-orange-300 focus-within:bg-white focus-within:ring-2 focus-within:ring-orange-100">
            <Search aria-hidden="true" className="h-5 w-5 shrink-0 text-slate-400" />
            <input value={fxQ} onChange={(e) => setFxQ(e.target.value)}
              placeholder="Zoek werknemer, rol of contact…"
              data-testid="employee-search" aria-label="Zoek werknemers"
              className="apt-search-input h-full min-w-0 flex-1 px-3 text-sm text-slate-800 outline-none placeholder:text-slate-400" />
            {fxQ && <button type="button" onClick={() => setFxQ('')} aria-label="Zoekopdracht wissen"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-400 hover:bg-slate-100 hover:text-slate-700">
              <X className="h-4 w-4" />
            </button>}
          </div>
          {filteredEmployees.length === 0 ? <FxEmpty text={employees.length ? 'Geen werknemers gevonden.' : 'Geen werknemers.'} testId="emp-empty" />
              : (
                <div className="space-y-2">
                  {filteredEmployees.map((e) => (
                    <FxRow key={e.id} testId={`emp-card-${e.id}`} title={e.name}
                      sub={[e.role, ({ kiosk: 'Kiosk', admin: 'Beheerder', boekhouder: 'Boekhouder' })[e.app_role] || e.app_role].filter(Boolean).join(' · ') || '—'}
                      meta={<>{[e.phone, e.email].filter(Boolean).join(' · ')}{payroll && (() => {
                        const period = payroll.periods.find((p) => p.employee_id === e.id);
                        return <span className="block">Uitbetaald {fmtMoney(period?.paid ?? 0, period?.currency || e.currency)} · Open {fmtMoney(period?.remaining ?? e.monthly_salary, period?.currency || e.currency)}</span>;
                      })()}</>}
                      amount={fmtMoney(payroll?.periods.find((p) => p.employee_id === e.id)?.salary ?? e.monthly_salary, payroll?.periods.find((p) => p.employee_id === e.id)?.currency || e.currency)} status={e.active ? 'Actief' : 'Inactief'} tone={e.active ? 'green' : 'slate'}
                      actions={<><button type="button" disabled={!payroll} onClick={() => setPayoutFor(e)} data-testid={`salary-payout-open-${e.id}`}
                        className="inline-flex min-h-11 items-center gap-1 rounded-xl bg-[#FF5C00] px-3 text-sm font-bold text-white disabled:opacity-50"><Banknote className="h-4 w-4" /> Uitbetaling</button>
                        <EmpActions e={e} onPin={setPinFor} onEdit={setEditing} onDelete={delEmp} /></>} />
                  ))}
                </div>
              )}
        </section>
        {(editing || creatingEmp) && <EmployeeForm initial={editing}
          onCancel={() => { setEditing(null); setCreatingEmp(false); }}
          onSaved={() => { setEditing(null); setCreatingEmp(false); load(); }} />}
        {pinFor && <KioskPinModal employee={pinFor}
          onCancel={() => setPinFor(null)}
          onSaved={() => { setPinFor(null); load(); }} />}
      </div>
    );
  }

  return (
    <div>
      {confirmNode}
      {actionError && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{actionError}</p>}
      {payrollMessage && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{payrollMessage}</p>}
      {payrollLoading}
      {payrollControls}
      {payoutModal}
      <PageHeader hideTitle={embedded} title="Werknemers" subtitle={`${employees.filter((e) => e.active).length} actief`}
        action={embedded ? null : (
          <button onClick={() => setCreatingEmp(true)} data-testid="emp-new-btn"
              className="w-full sm:w-auto justify-center inline-flex items-center gap-2 px-5 py-3 bg-[#FF5C00] hover:bg-[#E05200] text-white font-bold rounded-xl shadow-[0_10px_25px_-5px_rgba(255,92,0,0.5)]">
              <Plus className="w-4 h-4" /> Nieuwe werknemer
          </button>
        )}
      />
      <div className="mb-4" data-testid="emp-filter-bar"><span className="inline-flex rounded-xl bg-[#FF5C00] px-4 py-2 text-sm font-bold text-white"><UsersIcon className="mr-1.5 h-4 w-4" /> Personeel</span></div>
        <div className="bg-white rounded-2xl border border-slate-100 shadow-[0_1px_4px_-2px_rgba(15,23,42,0.06)] overflow-hidden">
          {employees.length === 0 ? (
            <div className="p-10 text-center"><UsersIcon className="w-10 h-10 text-slate-300 mx-auto mb-3" />
              <p className="text-slate-500 font-semibold">Geen werknemers.</p></div>
          ) : (
            <>
            <div className={`${embedded ? '' : 'md:hidden'} divide-y divide-slate-100`} data-testid="emp-cards">
              {employees.map((e) => (
                <div key={e.id} data-testid={`emp-card-${e.id}`} className="p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-bold text-slate-900 truncate">{e.name}</p>
                      {e.role && <p className="text-[11px] text-slate-400 truncate">{e.role}</p>}
                    </div>
                    <span className={`shrink-0 text-xs px-2 py-0.5 rounded-full font-bold ${e.active ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>
                      {e.active ? 'Actief' : 'Inactief'}
                    </span>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <RoleBadge appRole={e.app_role} hasKioskPin={e.has_kiosk_pin} />
                    {e.has_login && <span className="text-[10px] uppercase tracking-wider font-black px-2 py-0.5 rounded-full bg-slate-100 text-slate-600">Login</span>}
                  </div>
                  {(e.email || e.phone) && <p className="mt-2 text-xs text-slate-500 break-all">{[e.phone, e.email].filter(Boolean).join(' · ')}</p>}
                  <div className="mt-3 flex items-center justify-between gap-2">
                    <p className="font-black text-slate-900">{fmtMoney(payroll?.periods.find((p) => p.employee_id === e.id)?.salary ?? e.monthly_salary, payroll?.periods.find((p) => p.employee_id === e.id)?.currency || e.currency)}</p>
                    {payroll && <p className="text-xs text-slate-500">Uitbetaald {fmtMoney(payroll.periods.find((p) => p.employee_id === e.id)?.paid ?? 0, payroll.periods.find((p) => p.employee_id === e.id)?.currency || e.currency)} · Open {fmtMoney(payroll.periods.find((p) => p.employee_id === e.id)?.remaining ?? e.monthly_salary, payroll.periods.find((p) => p.employee_id === e.id)?.currency || e.currency)}</p>}
                    <button type="button" disabled={!payroll} onClick={() => setPayoutFor(e)} data-testid={`salary-payout-open-${e.id}`}
                      className="rounded-xl bg-[#FF5C00] px-3 py-2 text-sm font-bold text-white disabled:opacity-50">Uitbetaling</button>
                    <EmpActions e={e} onPin={setPinFor} onEdit={setEditing} onDelete={delEmp} />
                  </div>
                </div>
              ))}
            </div>
            <table className={`${embedded ? 'hidden' : 'hidden md:table'} w-full text-sm`}>
              <thead className="bg-slate-50/70 text-left">
                <tr className="text-[10px] font-black uppercase tracking-widest text-slate-400">
                  <th className="px-5 py-3">Naam</th>
                  <th className="px-5 py-3">Rol</th>
                  <th className="px-5 py-3 hidden md:table-cell">Contact</th>
                  <th className="px-5 py-3 text-right">Salaris</th>
                  <th className="px-5 py-3">Status</th>
                  <th className="px-5 py-3 text-right">Acties</th>
                </tr>
              </thead>
              <tbody>
                {employees.map((e) => (
                  <tr key={e.id} data-testid={`emp-row-${e.id}`} className="border-t border-slate-100 hover:bg-slate-50/60">
                    <td className="px-5 py-3 font-bold text-slate-900">
                      {e.name}
                      {e.role && <span className="block text-[11px] font-normal text-slate-400 mt-0.5">{e.role}</span>}
                    </td>
                    <td className="px-5 py-3">
                      <RoleBadge appRole={e.app_role} hasKioskPin={e.has_kiosk_pin} />
                      {e.has_login && <span className="mt-1 inline-block text-[10px] uppercase tracking-wider font-black px-2 py-0.5 rounded-full bg-slate-100 text-slate-600">Login</span>}
                    </td>
                    <td className="px-5 py-3 hidden md:table-cell text-slate-500 text-xs">
                      <p>{e.phone || '—'}</p><p>{e.email}</p>
                    </td>
                    <td className="px-5 py-3 text-right font-bold text-slate-900">{fmtMoney(payroll?.periods.find((p) => p.employee_id === e.id)?.salary ?? e.monthly_salary, payroll?.periods.find((p) => p.employee_id === e.id)?.currency || e.currency)}
                      {payroll && <span className="block text-xs font-normal text-slate-500">Uitbetaald {fmtMoney(payroll.periods.find((p) => p.employee_id === e.id)?.paid ?? 0, payroll.periods.find((p) => p.employee_id === e.id)?.currency || e.currency)} · Open {fmtMoney(payroll.periods.find((p) => p.employee_id === e.id)?.remaining ?? e.monthly_salary, payroll.periods.find((p) => p.employee_id === e.id)?.currency || e.currency)}</span>}</td>
                    <td className="px-5 py-3">
                      <span className={`text-xs px-2 py-0.5 rounded-full font-bold ${e.active ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>
                        {e.active ? 'Actief' : 'Inactief'}
                      </span>
                    </td>
                    <td className="px-5 py-3 text-right">
                      <button type="button" disabled={!payroll} onClick={() => setPayoutFor(e)} data-testid={`salary-payout-open-${e.id}`}
                        className="rounded-xl bg-[#FF5C00] px-3 py-2 text-sm font-bold text-white disabled:opacity-50">Uitbetaling</button>
                      <EmpActions e={e} onPin={setPinFor} onEdit={setEditing} onDelete={delEmp} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </>
          )}
        </div>

      {(editing || creatingEmp) && <EmployeeForm initial={editing}
        onCancel={() => { setEditing(null); setCreatingEmp(false); }}
        onSaved={() => { setEditing(null); setCreatingEmp(false); load(); }} />}
      {pinFor && <KioskPinModal employee={pinFor}
        onCancel={() => setPinFor(null)}
        onSaved={() => { setPinFor(null); load(); }} />}
    </div>
  );
}

// =====================================================================
// RoleBadge — visuele indicator van de systeemrol
// =====================================================================
function RoleBadge({ appRole, hasKioskPin }) {
  if (!appRole) {
    return <span className="text-xs text-slate-400 italic">Niet ingesteld</span>;
  }
  const variants = {
    admin:      { label: 'Beheerder',   cls: 'bg-orange-50 text-[#C74600] border-orange-200' },
    boekhouder: { label: 'Boekhouder',  cls: 'bg-blue-50 text-blue-700 border-blue-200' },
    kiosk:      { label: 'Kiosk',       cls: 'bg-amber-50 text-amber-700 border-amber-200' },
  };
  const v = variants[appRole] || variants.admin;
  return (
    <div className="flex items-center gap-1.5">
      <span className={`inline-block text-[10px] uppercase tracking-wider font-black px-2 py-0.5 rounded-full border ${v.cls}`}>
        {v.label}
      </span>
      {!hasKioskPin && (
        <span className="text-[10px] text-amber-600 font-bold" title="Stel een PIN in zodat deze werknemer kan inloggen">
          ⚠ PIN
        </span>
      )}
    </div>
  );
}

// =====================================================================
// KioskPinModal — stel/wijzig PIN voor kiosk-medewerker
// =====================================================================
function KioskPinModal({ employee, onCancel, onSaved }) {
  const [pin, setPin] = useState('');
  const [pin2, setPin2] = useState('');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const submit = async () => {
    setErr('');
    if (!/^\d{4}$/.test(pin)) { setErr('PIN moet uit precies 4 cijfers bestaan'); return; }
    if (pin !== pin2) { setErr('PIN herhalen klopt niet'); return; }
    setSaving(true);
    try {
      await api.post(`/employees/${employee.id}/kiosk-pin`, { pin });
      onSaved();
    } catch (e) { setErr(formatError(e)); }
    finally { setSaving(false); }
  };
  return (
    <KeyboardSafeModal onClose={onCancel} testId="kiosk-pin-modal" maxWidthClass="sm:max-w-sm">
      <KeyboardSafeModal.Header>
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-10 h-10 rounded-2xl bg-amber-100 flex items-center justify-center">
              <KeyRound className="w-5 h-5 text-amber-700" />
            </div>
            <h3 className="text-lg font-black text-slate-900">PIN instellen</h3>
          </div>
          <button onClick={onCancel} className="w-9 h-9 rounded-full bg-slate-100 flex items-center justify-center"><X className="w-4 h-4" /></button>
        </div>
        <p className="text-sm text-slate-500 mt-2">
          PIN voor <span className="font-bold text-slate-900">{employee.name}</span> om snel in te loggen op een vertrouwd apparaat{employee.app_role === 'kiosk' ? ' en betalingen op de kiosk te registreren' : ''}.
        </p>
      </KeyboardSafeModal.Header>
      <KeyboardSafeModal.Body>
        <div className="space-y-3">
          <div>
            <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Nieuwe PIN (4 cijfers)</label>
            <input value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
              data-testid="kiosk-pin-input" type="password" inputMode="numeric" maxLength={4}
              className="w-full mt-1 h-12 px-4 rounded-xl border-2 border-slate-200 focus:border-amber-500 outline-none font-mono text-lg tracking-widest text-center" />
          </div>
          <div>
            <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Herhaal PIN</label>
            <input value={pin2} onChange={(e) => setPin2(e.target.value.replace(/\D/g, '').slice(0, 4))}
              data-testid="kiosk-pin-input-2" type="password" inputMode="numeric" maxLength={4}
              className="w-full mt-1 h-12 px-4 rounded-xl border-2 border-slate-200 focus:border-amber-500 outline-none font-mono text-lg tracking-widest text-center" />
          </div>
        </div>
        {err && <div className="mt-3 p-2.5 bg-red-50 border border-red-200 text-red-600 rounded-xl text-sm">{err}</div>}
      </KeyboardSafeModal.Body>
      <KeyboardSafeModal.Footer className="flex gap-2">
        <button onClick={onCancel} className="px-4 h-11 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-sm">Annuleer</button>
        <button onClick={submit} disabled={saving} data-testid="kiosk-pin-save"
          className="flex-1 h-11 rounded-xl bg-gradient-to-br from-amber-500 to-amber-600 text-white font-bold text-sm flex items-center justify-center gap-2 disabled:opacity-50 active:scale-95">
          {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <><ShieldCheck className="w-4 h-4" /> PIN opslaan</>}
        </button>
      </KeyboardSafeModal.Footer>
    </KeyboardSafeModal>
  );
}
