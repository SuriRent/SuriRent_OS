import { useState } from 'react';
import { FileText, Loader2, Plus, Trash2 } from 'lucide-react';
import { api, formatError } from '../lib/api';
import { newCashRequestId } from '../lib/cash-payment';
import { readContractPdf } from '../lib/read-contract-pdf';

const fieldClass = 'w-full min-h-12 rounded-xl border-2 border-slate-200 bg-white px-3 text-base';

export default function TenantTransferModal({ Shell, apartment, apartments = [], tenant, onClose, onSaved }) {
  const [name, setName] = useState(tenant?.name || '');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [apartmentId, setApartmentId] = useState(apartment?.id || '');
  const [contractStart, setContractStart] = useState('');
  const [contractEnd, setContractEnd] = useState('');
  const [billingStart, setBillingStart] = useState('');
  const [depositStatus, setDepositStatus] = useState('');
  const [depositAmount, setDepositAmount] = useState('');
  const [arrears, setArrears] = useState([]);
  const [file, setFile] = useState(null);
  const [contractMissing, setContractMissing] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const selected = apartment || apartments.find((item) => item.id === apartmentId);
  const updateArrear = (index, key, value) => setArrears((rows) =>
    rows.map((row, i) => i === index ? { ...row, [key]: value } : row));

  const save = async () => {
    setError('');
    if (!pending && (!name.trim() || !apartmentId || !contractStart || !billingStart || !depositStatus || (!contractMissing && !file) || !confirmed)) {
      setError('Vul de verplichte gegevens in, kies de contractsituatie en bevestig de controle.');
      return;
    }
    if (!pending && !contractMissing && file.size > 5_000_000) {
      setError('Het PDF-contract mag maximaal 5 MB zijn.');
      return;
    }
    setBusy(true);
    let requestStarted = false;
    try {
      const payload = pending || {
        request_id: newCashRequestId(), tenant_id: tenant?.id || null, name: name.trim(), phone, email,
        apartment_id: apartmentId, contract_start: contractStart, contract_end: contractEnd,
        billing_start: billingStart, deposit_status: depositStatus,
        deposit_amount: depositStatus === 'none' ? '0' : depositAmount || '0',
        arrears, contract_missing: contractMissing, contract_pdf_base64: contractMissing ? null : await readContractPdf(file),
      };
      setPending(payload);
      requestStarted = true;
      const { data } = await api.post('/tenants/transfer-existing', payload);
      onSaved(data, { name, depositStatus, apartment: selected });
    } catch (e) {
      const status = e?.response?.status;
      if (status >= 400 && status < 500 && status !== 408 && status !== 429) setPending(null);
      setError(!requestStarted || (status >= 400 && status < 500 && status !== 408 && status !== 429)
        ? formatError(e) : 'De uitkomst is niet bevestigd. Probeer dezelfde overzetting opnieuw. Controleer het dossier voordat u dit scherm sluit.');
    } finally { setBusy(false); }
  };

  const footer = <div className="grid grid-cols-2 gap-2">
    <button type="button" onClick={onClose} disabled={busy} className="min-h-12 rounded-xl bg-slate-100 font-bold">Sluiten</button>
    <button type="button" onClick={save} disabled={busy} data-testid="transfer-tenant-save"
      className="min-h-12 rounded-xl bg-[#FF5C00] px-3 font-bold text-white disabled:opacity-50">
      {busy ? <Loader2 className="mx-auto h-5 w-5 animate-spin" /> : pending ? 'Dezelfde aanvraag opnieuw proberen' : 'Huurder overzetten'}
    </button>
  </div>;
  return <Shell title="Bestaande huurder overzetten" Icon={FileText} testId="transfer-tenant" onClose={onClose} footer={footer} wide>
    <fieldset disabled={busy || !!pending} className="space-y-3">
      <p className="rounded-xl bg-blue-50 p-3 text-sm text-blue-900">Oude borg wordt niet als nieuwe ontvangst geboekt. Er wordt geen bericht naar de huurder gestuurd.</p>
      <label className="block text-sm font-bold">Naam *
        <input className={fieldClass} value={name} onChange={(e) => setName(e.target.value)} disabled={!!tenant} data-testid="transfer-name" />
      </label>
      {!tenant && <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <label className="block text-sm font-bold">Telefoon<input className={fieldClass} value={phone} onChange={(e) => setPhone(e.target.value)} /></label>
        <label className="block text-sm font-bold">E-mail<input className={fieldClass} type="email" value={email} onChange={(e) => setEmail(e.target.value)} /></label>
      </div>}
      <label className="block text-sm font-bold">Appartement *
        <select className={fieldClass} value={apartmentId} disabled={!!apartment} onChange={(e) => setApartmentId(e.target.value)} data-testid="transfer-apartment">
          <option value="">Kies een appartement</option>
          {(apartment ? [apartment] : apartments).map((a) => <option key={a.id} value={a.id}>{a.number}</option>)}
        </select>
      </label>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <label className="block text-sm font-bold">Contractstart *
          <input className={fieldClass} type="date" value={contractStart} onChange={(e) => setContractStart(e.target.value)} data-testid="transfer-contract-start" />
        </label>
        <label className="block text-sm font-bold">Contracteinde (optioneel)
          <input className={fieldClass} type="date" value={contractEnd} onChange={(e) => setContractEnd(e.target.value)} />
        </label>
      </div>
      <label className="block text-sm font-bold">Eerste nieuwe factuurmaand *
        <input className={fieldClass} type="month" value={billingStart} onChange={(e) => setBillingStart(e.target.value)} data-testid="transfer-billing-start" />
        <span className="block text-xs font-normal text-slate-600">Kies de huidige maand of later. Eerdere openstaande maanden vult u hieronder in.</span>
      </label>
      <label className="block text-sm font-bold">Borg *
        <select className={fieldClass} value={depositStatus} onChange={(e) => setDepositStatus(e.target.value)} data-testid="transfer-deposit-status">
          <option value="">Kies de borgsituatie</option>
          <option value="paid">Borg eerder ontvangen</option>
          <option value="none">Geen borg afgesproken</option>
          <option value="pending">Borg nog te ontvangen</option>
        </select>
      </label>
      {depositStatus && depositStatus !== 'none' && <label className="block text-sm font-bold">Borgbedrag ({selected?.currency || 'SRD'}) {depositStatus === 'paid' ? '*' : ''}
        <input className={fieldClass} type="number" min="0" step="0.01" value={depositAmount} onChange={(e) => setDepositAmount(e.target.value)} data-testid="transfer-deposit-amount" />
      </label>}
      <div className="space-y-2">
        <p className="text-sm font-bold">Oude openstaande huur per maand</p>
        <p className="text-xs text-slate-600">Vul alleen het bedrag in dat nog openstaat. Laat leeg als er geen achterstand is.</p>
        {arrears.map((row, index) => <div key={index} className="flex items-center gap-2">
          <input className={`${fieldClass} min-w-0 flex-1`} aria-label={`Maand ${index + 1}`} type="month" value={row.period} onChange={(e) => updateArrear(index, 'period', e.target.value)} />
          <input className={`${fieldClass} min-w-0 flex-1`} aria-label={`Openstaand bedrag ${index + 1}`} type="number" min="0.01" step="0.01" value={row.amount} onChange={(e) => updateArrear(index, 'amount', e.target.value)} />
          <button type="button" aria-label={`Maand ${index + 1} verwijderen`} onClick={() => setArrears((rows) => rows.filter((_, i) => i !== index))}><Trash2 className="h-5 w-5" /></button>
        </div>)}
        <button type="button" onClick={() => setArrears((rows) => [...rows, { period: '', amount: '' }])}
          className="inline-flex min-h-11 items-center gap-1 rounded-xl bg-slate-100 px-3 text-sm font-bold"><Plus className="h-4 w-4" /> Maand toevoegen</button>
      </div>
      <label className="flex items-start gap-2 text-sm font-semibold">
        <input type="checkbox" checked={contractMissing} onChange={(e) => setContractMissing(e.target.checked)}
          data-testid="transfer-contract-missing" />
        Het bestaande contract is niet beschikbaar
      </label>
      {contractMissing ? <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-900">
        Het contract wordt als ontbrekend gemarkeerd. Upload het later of maak samen met de huurder een nieuw contract.
      </p> : <label className="block text-sm font-bold">Bestaand contract als PDF * (maximaal 5 MB)
        <input className={fieldClass} type="file" accept=".pdf,application/pdf" onChange={(e) => setFile(e.target.files?.[0] || null)} data-testid="transfer-contract-file" />
      </label>}
      <label className="flex items-start gap-2 text-sm font-semibold">
        <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} data-testid="transfer-confirmed" />
        Ik heb de borg, openstaande maanden en eerste factuurmaand gecontroleerd.
      </label>
    </fieldset>
    {error && <p role="alert" className="mt-3 rounded-xl bg-red-50 p-3 text-sm text-red-700">{error}</p>}
  </Shell>;
}
