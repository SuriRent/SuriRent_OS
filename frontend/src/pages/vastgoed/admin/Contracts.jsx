import { useState, useEffect, useCallback, useRef } from 'react';
import { FxRow, FxEmpty, FxIconBtn } from '../../../components/KioskFx';
import { useEmbedConfirm } from '../../../components/EmbedConfirm';
import { Plus, Pencil, Trash2, X, Check, Loader2, FileText, ExternalLink, Copy,  Mail, ArrowLeft, UserRound, Home, BadgeCheck, Search } from 'lucide-react';
import { api, formatError, fmtMoney, openAuthedPdf } from '../../../lib/api';
import { EmailDialog, SendDialog } from '../../../components/EmailDialog';
import { ListSkeleton } from '../../../components/ListSkeleton';
import KeyboardSafeModal from '../../../components/KeyboardSafeModal';
import { useAutoRefresh } from '../../../lib/auto-refresh';
import { useApiSWR } from '../../../lib/swr';
import KioskTablePagination, { KIOSK_TABLE_PAGE_SIZE } from '../../../components/KioskTablePagination';
import { readContractPdf } from '../../../lib/read-contract-pdf';
import ContractWifiPrintButton from '../../../components/ContractWifiPrintButton';

function deliveryLabel(delivery) {
  if (!delivery) return '';
  if (delivery.status === 'accepted') return `${delivery.channel === 'email' ? 'E-mail' : 'Sms'} geaccepteerd`;
  if (delivery.status === 'pending' || delivery.status === 'sending') return 'Verzending in behandeling';
  if (delivery.status === 'unconfirmed') return 'Verzending onbevestigd';
  if (delivery.status === 'unavailable') return 'Geen contactgegevens';
  if (delivery.status === 'failed') return 'Verzending mislukt';
  return '';
}

function openContractPdf(contract, apiBase) {
  if (!contract.imported_document) {
    window.open(`${apiBase}/contracts/${contract.id}/pdf`, '_blank', 'noopener,noreferrer');
    return;
  }
  openAuthedPdf(`/contracts/${encodeURIComponent(contract.id)}/imported-pdf`)
    .catch((error) => alert(formatError(error, 'Het contract kon niet worden geopend.')));
}

function contractStatus(contract) {
  if (contract.status === 'ended') return 'Beëindigd';
  if (contract.document_missing) return 'Contract ontbreekt';
  if (contract.imported_document) return 'Bestaand contract';
  return contract.signed_at ? 'Ondertekend' : 'Concept';
}

function MissingContractUpload({ contract, onUploaded, compact = false }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const upload = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setBusy(true); setError('');
    try {
      const contract_pdf_base64 = await readContractPdf(file);
      await api.post(`/contracts/${encodeURIComponent(contract.id)}/imported-pdf`, { contract_pdf_base64 });
      await onUploaded();
    } catch (e) { setError(formatError(e, 'Het contract kon niet worden opgeslagen.')); }
    finally { setBusy(false); }
  };
  return <div className="flex flex-col items-start gap-1" onClick={(event) => event.stopPropagation()}>
    <label className="inline-flex min-h-10 cursor-pointer items-center justify-center rounded-lg bg-amber-100 px-3 text-xs font-bold text-amber-900">
      {busy ? 'Uploaden…' : compact ? 'Upload PDF' : 'Ontbrekend contract uploaden'}
      <input type="file" accept=".pdf,application/pdf" disabled={busy} onChange={upload}
        data-testid={`contract-upload-${contract.id}`} className="sr-only" />
    </label>
    {error && <span role="alert" className="text-xs text-red-700">{error}</span>}
  </div>;
}

function ContractForm({ tenants, apartments, onCancel, onSaved, popup = false }) {
  const [data, setData] = useState({
    tenant_id: '', apartment_id: '', start_date: new Date().toISOString().split('T')[0],
    end_date: '', payment_day: null, deposit_amount: 0, terms: '',
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [paymentDayLoading, setPaymentDayLoading] = useState(true);
  const paymentDayEdited = useRef(false);

  // When tenant changes, auto-suggest apartment if tenant has one
  useEffect(() => {
    if (data.tenant_id && !data.apartment_id) {
      const t = tenants.find((x) => x.id === data.tenant_id);
      if (t?.apartment_id) setData((d) => ({ ...d, apartment_id: t.apartment_id }));
    }
  }, [data.tenant_id, data.apartment_id, tenants]);

  useEffect(() => {
    let alive = true;
    api.get('/settings')
      .then(({ data: settings }) => {
        const configuredDay = Number(settings?.invoicing?.contract_payment_day);
        if (alive && !paymentDayEdited.current) {
          setData((current) => ({ ...current, payment_day: Number.isInteger(configuredDay) && configuredDay >= 1 && configuredDay <= 31 ? configuredDay : null }));
        }
      })
      .catch((e) => {
        if (alive) {
          setData((current) => ({ ...current, payment_day: null }));
          setError(formatError(e));
        }
      })
      .finally(() => { if (alive) setPaymentDayLoading(false); });
    return () => { alive = false; };
  }, []);

  const save = async () => {
    if (!Number.isInteger(Number(data.payment_day)) || Number(data.payment_day) < 1 || Number(data.payment_day) > 31) {
      setError('Kies een betaaldag van 1 tot en met 31.'); return;
    }
    setLoading(true); setError('');
    try {
      const { data: r } = await api.post('/contracts', {
        ...data,
        deposit_amount: parseFloat(data.deposit_amount) || 0,
        payment_day: data.payment_day ? parseInt(data.payment_day) : undefined,
      });
      onSaved(r);
    } catch (e) { setError(formatError(e)); }
    finally { setLoading(false); }
  };

  // Live PDF-preview — POST naar preview endpoint (geen DB write), converteer
  // response naar blob URL en open in nieuw tabblad. Werkt met de axios
  // instance die de auth-token al meestuurt.
  const [previewing, setPreviewing] = useState(false);
  const openPreview = async () => {
    if (!data.tenant_id || !data.apartment_id) return;
    setPreviewing(true); setError('');
    try {
      const res = await api.post('/contracts/preview.pdf', {
        tenant_id: data.tenant_id,
        apartment_id: data.apartment_id,
        start_date: data.start_date,
        end_date: data.end_date,
        payment_day: data.payment_day ? parseInt(data.payment_day) : undefined,
        deposit_amount: parseFloat(data.deposit_amount) || 0,
        terms: data.terms || '',
      }, { responseType: 'blob' });
      const url = URL.createObjectURL(res.data);
      const w = window.open(url, '_blank');
      // Fallback voor popup-blockers: gebruik een tijdelijke anchor
      if (!w) {
        const a = document.createElement('a');
        a.href = url; a.target = '_blank'; a.rel = 'noreferrer';
        document.body.appendChild(a); a.click(); a.remove();
      }
      // Cleanup blob url na 60s
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (e) { setError(formatError(e)); }
    finally { setPreviewing(false); }
  };

  return (
    <KeyboardSafeModal onClose={onCancel} testId="contract-modal" maxWidthClass="sm:max-w-xl" portalToBody={popup}>
      <KeyboardSafeModal.Header>
        <div className="flex items-center justify-between">
          <h3 className="text-xl font-black text-slate-900">Nieuw contract</h3>
          <button onClick={onCancel} className="w-9 h-9 rounded-full bg-slate-100 flex items-center justify-center"><X className="w-4 h-4" /></button>
        </div>
      </KeyboardSafeModal.Header>
      <KeyboardSafeModal.Body>
        {error && <div className="mb-4 p-2.5 bg-red-50 border border-red-200 text-red-600 rounded-xl text-sm">{error}</div>}
        <div className="space-y-3">
          <div>
            <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Huurder *</label>
            <select value={data.tenant_id} onChange={(e) => setData({ ...data, tenant_id: e.target.value })} data-testid="contract-tenant" required
              className="w-full mt-1 h-12 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none bg-white">
              <option value="">— Kies huurder —</option>
              {[...tenants]
                .sort((a, b) => {
                  const aptA = (a.apartment_number || '').toString();
                  const aptB = (b.apartment_number || '').toString();
                  if (!aptA && !aptB) return (a.name || '').localeCompare(b.name || '', 'nl', { sensitivity: 'base' });
                  if (!aptA) return 1;
                  if (!aptB) return -1;
                  return aptA.localeCompare(aptB, 'nl', { numeric: true, sensitivity: 'base' });
                })
                .map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.apartment_number ? `${t.apartment_number} — ${t.name}` : t.name}
                  </option>
                ))}
            </select>
          </div>
          <div>
            <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Appartement *</label>
            <select value={data.apartment_id} onChange={(e) => setData({ ...data, apartment_id: e.target.value })} data-testid="contract-apt" required
              className="w-full mt-1 h-12 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none bg-white">
              <option value="">— Kies appartement —</option>
              {apartments.map((a) => <option key={a.id} value={a.id}>{a.number} ({fmtMoney(a.rent_amount, a.currency)})</option>)}
            </select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Startdatum *</label>
              <input type="date" value={data.start_date} onChange={(e) => setData({ ...data, start_date: e.target.value })}
                data-testid="contract-start" required
                className="w-full mt-1 h-12 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none" />
            </div>
            <div>
              <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Einddatum</label>
              <input type="date" value={data.end_date} onChange={(e) => setData({ ...data, end_date: e.target.value })}
                data-testid="contract-end"
                className="w-full mt-1 h-12 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none" />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Betaaldag</label>
              <input type="number" min={1} max={31} value={data.payment_day ?? ''} disabled={paymentDayLoading}
                onChange={(e) => { paymentDayEdited.current = true; setData({ ...data, payment_day: e.target.value }); }}
                data-testid="contract-payday"
                className="w-full mt-1 h-12 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none" />
              <p className="mt-1 text-[11px] text-slate-500">
                {paymentDayLoading ? 'Standaard betaaldag laden…' : 'Controleer de betaaldag; kies deze zelf als geen vaste vervaldag is ingesteld.'}
              </p>
            </div>
            <div>
              <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Borg</label>
              <input type="number" step="0.01" value={data.deposit_amount} onChange={(e) => setData({ ...data, deposit_amount: e.target.value })}
                data-testid="contract-deposit"
                className="w-full mt-1 h-12 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none" />
            </div>
          </div>
          <div>
            <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Eigen voorwaarden (optioneel)</label>
            <textarea value={data.terms} onChange={(e) => setData({ ...data, terms: e.target.value })} rows={3}
              data-testid="contract-terms" placeholder="Laat leeg voor standaard voorwaarden"
              className="w-full mt-1 px-3 py-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none resize-none" />
          </div>
        </div>
      </KeyboardSafeModal.Body>
      <KeyboardSafeModal.Footer className="flex gap-3">
        <button onClick={onCancel} className="flex-1 h-12 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold">Annuleren</button>
        <button onClick={openPreview}
          disabled={previewing || !data.tenant_id || !data.apartment_id}
          data-testid="contract-preview"
          className="flex-1 h-12 rounded-xl bg-slate-900 hover:bg-black text-white font-bold flex items-center justify-center gap-2 disabled:opacity-50">
          {previewing ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileText className="w-4 h-4" />}
          Preview PDF
        </button>
        <button onClick={save} disabled={loading || !data.tenant_id || !data.apartment_id} data-testid="contract-save"
          className="flex-1 h-12 rounded-xl bg-[#FF5C00] hover:bg-[#E05200] text-white font-bold flex items-center justify-center gap-2 disabled:opacity-50">
          {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
          Aanmaken
        </button>
      </KeyboardSafeModal.Footer>
    </KeyboardSafeModal>
  );
}

function ContractTemplateEditor({ onClose }) {
  const [template, setTemplate] = useState(null);
  const [content, setContent] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    api.get('/contracts/template')
      .then(({ data }) => {
        if (!active) return;
        const oldDepositText = 'Na beëindiging van de huurovereenkomst wordt de waarborgsom, na verrekening van eventuele openstaande huur, schade of andere verschuldigde bedragen, binnen dertig (30) dagen terugbetaald.';
        setContent(data.content ?? data.articles.map((article) => {
          const paragraphs = article.title === 'Artikel 6 – Waarborgsom'
            && article.paragraphs.length === 1 && article.paragraphs[0] === oldDepositText
            ? ['De overeengekomen waarborgsom bedraagt {{waarborgsom}}.', ...article.paragraphs]
            : article.paragraphs;
          return [article.title, ...paragraphs].join('\n\n');
        }).join('\n\n'));
        setTemplate(data);
      })
      .catch((e) => { if (active) setError(formatError(e, 'Sjabloon laden mislukt.')); });
    return () => { active = false; };
  }, []);

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      await api.put('/contracts/template', { version: template.version, content });
      onClose();
    } catch (e) {
      setError(formatError(e, 'Sjabloon opslaan mislukt.'));
    } finally {
      setSaving(false);
    }
  };
  return (
    <KeyboardSafeModal onClose={onClose} testId="contract-template-modal" maxWidthClass="sm:max-w-3xl">
      <KeyboardSafeModal.Header>
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-xl font-black text-slate-900">Huurovereenkomst bewerken</h3>
          <button type="button" onClick={onClose} aria-label="Sluiten" className="flex h-9 w-9 items-center justify-center rounded-full bg-slate-100"><X className="h-4 w-4" /></button>
        </div>
      </KeyboardSafeModal.Header>
      <KeyboardSafeModal.Body>
        <p className="mb-3 text-sm text-slate-600">Bewerk alle artikelen in één tekstvak. Persoonsgegevens en handtekeningen worden automatisch toegevoegd. De tekst geldt voor nieuwe contracten; bestaande contracten worden niet gewijzigd.</p>
        <p className="mb-4 text-xs text-slate-500">Invulvelden: {'{{adres}}'}, {'{{appartement}}'}, {'{{huurprijs}}'}, {'{{huurprijs_woorden}}'}, {'{{ingangsdatum}}'}, {'{{betaaldag}}'} en {'{{waarborgsom}}'} worden automatisch ingevuld.</p>
        {error && <p role="alert" className="mb-3 rounded-xl bg-red-50 p-3 text-sm text-red-700">{error}</p>}
        {!template && !error && <ListSkeleton rows={3} testid="contract-template-loading" />}
        {template && <textarea aria-label="Volledige contracttekst" data-testid="contract-template-content" rows={24}
          value={content} onChange={(event) => setContent(event.target.value)}
          className="w-full rounded-xl border border-slate-200 px-3 py-3 text-sm leading-6" />}
      </KeyboardSafeModal.Body>
      <KeyboardSafeModal.Footer className="flex gap-3">
        <button type="button" onClick={onClose} disabled={saving} className="flex-1 rounded-xl bg-slate-100 px-4 py-3 font-bold">Annuleren</button>
        <button type="button" onClick={save} disabled={!template || saving} data-testid="contract-template-save"
          className="flex-1 rounded-xl bg-[#FF5C00] px-4 py-3 font-black text-white disabled:opacity-50">{saving ? 'Opslaan…' : 'Sjabloon opslaan'}</button>
      </KeyboardSafeModal.Footer>
    </KeyboardSafeModal>
  );
}

function ContractPaymentDayEditor({ contract, onClose, onSaved, onCopyLink, popup }) {
  const [day, setDay] = useState(contract.payment_day ?? '');
  const [deposit, setDeposit] = useState(contract.deposit_amount ?? 0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [updated, setUpdated] = useState(null);
  const value = Number(day);
  const depositValue = Number(deposit);
  const depositChanged = depositValue !== (contract.deposit_amount ?? 0);
  const valid = day !== '' && Number.isInteger(value) && value >= 1 && value <= 31
    && deposit !== '' && Number.isFinite(depositValue) && depositValue >= 0;
  const changed = value !== contract.payment_day || depositChanged;
  const save = async () => {
    if (!valid || !changed) return;
    setSaving(true); setError('');
    try {
      const { data } = depositChanged
        ? await api.put(`/contracts/${contract.id}/draft-terms`, {
          payment_day: value, deposit_amount: depositValue, expected_sign_token: contract.sign_token ?? null,
        })
        : await api.put(`/contracts/${contract.id}/payment-day`, {
          payment_day: value, expected_payment_day: contract.payment_day ?? null,
        });
      setUpdated(data);
      onSaved(data);
    } catch (e) { setError(formatError(e)); }
    finally { setSaving(false); }
  };
  return (
    <KeyboardSafeModal onClose={onClose} testId="contract-payment-day-modal" maxWidthClass="sm:max-w-xl" portalToBody={popup}>
      <KeyboardSafeModal.Header><h3 className="text-xl font-black">Betaaldag en borg concept aanpassen</h3></KeyboardSafeModal.Header>
      <KeyboardSafeModal.Body>
        {updated ? (
          <p>Het concept is aangepast. De oude ondertekenlink werkt niet meer. Kopieer en deel de nieuwe link met de huurder.</p>
        ) : (
          <>
            <p className="mb-3 text-sm text-amber-800">Na opslaan vervalt de oude ondertekenlink. Deel daarna de nieuwe link met de huurder. Controleer ook de contract-pdf: aangepaste voorwaarden worden niet automatisch gewijzigd.</p>
            <label htmlFor="edit-contract-payment-day" className="text-sm font-bold">Betaaldag van de maand</label>
            <input id="edit-contract-payment-day" data-testid="edit-contract-payment-day" type="number" min="1" max="31" value={day}
              onChange={(event) => setDay(event.target.value)} className="mt-1 h-12 w-full rounded-xl border-2 border-slate-200 px-3" />
            <label htmlFor="edit-contract-deposit" className="mt-3 block text-sm font-bold">Borgbedrag in contract</label>
            <input id="edit-contract-deposit" data-testid="edit-contract-deposit" type="number" min="0" step="0.01" value={deposit}
              onChange={(event) => setDeposit(event.target.value)} className="mt-1 h-12 w-full rounded-xl border-2 border-slate-200 px-3" />
            <p className="mt-1 text-xs text-slate-500">Dit wijzigt alleen het contract, niet de geregistreerde borgbetaling.</p>
            {error && <p role="alert" className="mt-2 text-sm text-red-700">{error}</p>}
          </>
        )}
      </KeyboardSafeModal.Body>
      <KeyboardSafeModal.Footer className="flex gap-3">
        <button type="button" onClick={onClose} disabled={saving} className="flex-1 rounded-xl bg-slate-100 px-4 py-3 font-bold">{updated ? 'Sluiten' : 'Annuleren'}</button>
        {updated
          ? <button type="button" onClick={() => onCopyLink(updated.sign_token)} className="flex-1 rounded-xl bg-[#FF5C00] px-4 py-3 font-bold text-white">Nieuwe link kopiëren</button>
          : <button type="button" data-testid="save-contract-payment-day" onClick={save} disabled={saving || !valid || !changed}
              className="flex-1 rounded-xl bg-[#FF5C00] px-4 py-3 font-bold text-white disabled:opacity-50">{saving ? 'Opslaan…' : 'Opslaan'}</button>}
      </KeyboardSafeModal.Footer>
    </KeyboardSafeModal>
  );
}

export default function Contracts({ embedded = false, kioskLayout = false, onBack, desktopPopup = false }) {
  const [askConfirm, confirmNode] = useEmbedConfirm(embedded || kioskLayout);
  const { data: itemsRaw, error: errorC, mutate: refetchC, isLoading: loadingC } = useApiSWR('/contracts');
  const { data: tenantsRaw, error: errorT, mutate: refetchT, isLoading: loadingT } = useApiSWR('/tenants');
  const { data: apartmentsRaw, error: errorA, mutate: refetchA, isLoading: loadingA } = useApiSWR('/apartments');
  const items = itemsRaw || [];
  const tenants = tenantsRaw || [];
  const apartments = apartmentsRaw || [];
  const settled = [
    [itemsRaw, errorC],
    [tenantsRaw, errorT],
    [apartmentsRaw, errorA],
  ].every(([data, error]) => data !== undefined || !!error);
  const loadErrors = [
    errorC && itemsRaw === undefined ? errorC : null,
    errorT && tenantsRaw === undefined ? errorT : null,
    errorA && apartmentsRaw === undefined ? errorA : null,
  ].filter(Boolean);
  const [creating, setCreating] = useState(false);
  const [editingTemplate, setEditingTemplate] = useState(false);
  const [editingPaymentDay, setEditingPaymentDay] = useState(null);
  const [emailing, setEmailing] = useState(null);
  const [detailId, setDetailId] = useState(null);
  const [filter, setFilter] = useState('all'); // all | signed | draft | ended
  const [fxQ, setFxQ] = useState('');
  const [tablePage, setTablePage] = useState(1);
  const [desktopViewport, setDesktopViewport] = useState(() => typeof window !== 'undefined' && window.innerWidth >= 768);
  const desktopKiosk = embedded && desktopPopup && desktopViewport && !kioskLayout;

  useEffect(() => {
    const update = () => setDesktopViewport(window.innerWidth >= 768);
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  const load = useCallback(async () => {
    await Promise.all([refetchC(), refetchT(), refetchA()]);
  }, [refetchC, refetchT, refetchA]);
  // POLLING VERWIJDERD (2026-02-28): SWR + SSE dekken alle updates.
  // useAutoRefresh(load, { interval: 45000, ... }) uitgeschakeld.

  const del = async (id) => {
    if (!(await askConfirm('Contract verwijderen?'))) return;
    await api.delete(`/contracts/${id}`);
    setDetailId(null);
    load();
  };

  useEffect(() => {
    const onNew = () => setCreating(true);
    window.addEventListener('kiosk-contract-new', onNew);
    return () => window.removeEventListener('kiosk-contract-new', onNew);
  }, []);

  const apiBase = `${process.env.REACT_APP_BACKEND_URL}/api`;
  const signLink = (token) => `${window.location.origin}/onderteken/${token}`;
  const copyLink = async (token) => {
    try {
      await navigator.clipboard.writeText(signLink(token));
      alert('Link gekopieerd');
    } catch (err) {
      console.error('Clipboard copy failed:', err);
      alert('Kopieren mislukt — kopieer de link handmatig');
    }
  };
  const paymentDayEditor = editingPaymentDay && <ContractPaymentDayEditor contract={editingPaymentDay}
    popup={desktopKiosk} onClose={() => setEditingPaymentDay(null)} onCopyLink={copyLink}
    onSaved={(updated) => refetchC((current = []) => current.map((item) => item.id === updated.id ? { ...item, ...updated } : item), { revalidate: false })} />;

  const filtered = items.filter((c) => {
    if (filter === 'ended') return c.status === 'ended';
    if (c.status === 'ended') return false;
    if (filter === 'signed') return !!c.signed_at;
    if (filter === 'existing') return !!c.imported_document && !c.document_missing;
    if (filter === 'missing') return !!c.document_missing;
    if (filter === 'draft') return !c.signed_at && !c.imported_document;
    return true;
  });
  const current = items.filter((c) => c.status !== 'ended');
  const counts = {
    all: current.length,
    signed: current.filter((c) => !!c.signed_at).length,
    existing: current.filter((c) => c.imported_document && !c.document_missing).length,
    missing: current.filter((c) => c.document_missing).length,
    draft: current.filter((c) => !c.signed_at && !c.imported_document).length,
    ended: items.length - current.length,
  };
  const renderContract = (c) => {
    const signed = !!c.signed_at || c.imported_document;
    return <FxRow key={c.id} testId={`contract-row-${c.id}`} tenantId={c.tenant_id} tenantName={c.tenant_name}
      tenantPhotoUrl={tenants.find((tenant) => tenant.id === c.tenant_id)?.avatar_url || ''}
      title={c.apartment_number || 'Geen appartement'}
      sub={[c.tenant_name || 'Onbekende huurder', c.contract_number].filter(Boolean).join(' · ')}
      meta={<span title={c.deposit_warning || c.delivery?.reason || undefined}>{[c.start_date ? `${c.start_date}${c.end_date ? ` → ${c.end_date}` : ''}` : '', deliveryLabel(c.delivery), c.deposit_warning].filter(Boolean).join(' · ')}</span>}
      status={contractStatus(c)} tone={c.status === 'ended' ? 'slate' : signed && !c.document_missing ? 'green' : 'amber'}
      actions={<>
        {c.document_missing ? <MissingContractUpload contract={c} onUploaded={load} compact /> : c.imported_document
          ? <FxIconBtn onClick={() => openContractPdf(c, apiBase)} title="PDF openen" testId={`contract-pdf-${c.id}`}><FileText className="w-4 h-4" /></FxIconBtn>
          : <FxIconBtn href={`${apiBase}/contracts/${c.id}/pdf`} title="PDF openen" testId={`contract-pdf-${c.id}`}><FileText className="w-4 h-4" /></FxIconBtn>}
        {!c.document_missing && <ContractWifiPrintButton contract={c} />}
        {!c.document_missing && <FxIconBtn onClick={() => setEmailing(c)} title="Verstuur via e-mail" testId={`contract-email-${c.id}`}><Mail className="w-4 h-4" /></FxIconBtn>}
        {c.status === 'draft' && !signed && <FxIconBtn onClick={() => setEditingPaymentDay(c)} title="Betaaldag en borg aanpassen" testId={`contract-edit-day-${c.id}`}><Pencil className="w-4 h-4" /></FxIconBtn>}
        {!signed && c.status !== 'ended' && <FxIconBtn onClick={() => copyLink(c.sign_token)} title="Ondertekenlink kopiëren" testId={`contract-link-${c.id}`}><Copy className="w-4 h-4" /></FxIconBtn>}
        <FxIconBtn onClick={() => del(c.id)} danger title="Verwijderen" testId={`contract-delete-${c.id}`}><Trash2 className="w-4 h-4" /></FxIconBtn>
      </>} />;
  };

  if (kioskLayout) {
    const query = fxQ.trim().toLowerCase();
    const rows = filtered.filter((contract) => !query
      || `${contract.tenant_name || ''} ${contract.contract_number || ''} ${contract.apartment_number || ''}`.toLowerCase().includes(query));
    const selected = items.find((contract) => contract.id === detailId);
    if (selected) {
      const tenant = tenants.find((item) => item.id === selected.tenant_id);
      const apartment = apartments.find((item) => item.id === selected.apartment_id);
      return (
        <div className="h-full w-full bg-[#FF5C00] flex flex-col pt-[max(var(--kiosk-sat),12px)] md:pt-0"
          style={{ paddingLeft: '1.5vw', paddingRight: '1.5vw' }} data-testid="kiosk-contract-detail">
          <div className="flex-1 min-h-0 overflow-y-auto py-3">
            <div className="mx-auto flex min-h-full max-w-7xl flex-col gap-3">
              <ContractDetail contract={selected} tenant={tenant} apartment={apartment}
                apiBase={apiBase} signed={!!selected.signed_at || selected.imported_document}
                onUploaded={load}
                onBack={() => setDetailId(null)}
                onEmail={() => setEmailing(selected)}
                onEditDay={() => setEditingPaymentDay(selected)}
                onCopyLink={() => copyLink(selected.sign_token)}
                onDelete={() => del(selected.id)} />
            </div>
          </div>
          {confirmNode}
          {paymentDayEditor}
          {creating && <ContractForm tenants={tenants} apartments={apartments}
            onCancel={() => setCreating(false)} onSaved={() => { setCreating(false); load(); }} />}
          {emailing && <ContractSendDialog contract={emailing} tenants={tenants}
            onClose={() => setEmailing(null)} />}
        </div>
      );
    }

    return (
      <div className="h-full w-full bg-[#FF5C00] flex flex-col pt-[max(var(--kiosk-sat),12px)] md:pt-0"
        style={{ paddingLeft: '1.5vw', paddingRight: '1.5vw' }} data-testid="kiosk-contracts-panel">
        <div className="kiosk-chrome md:hidden flex items-center justify-between gap-2 px-1 sm:px-2 py-2 shrink-0">
          <button type="button" onClick={onBack} data-testid="contracts-panel-back"
            className="inline-flex items-center gap-1.5 rounded-lg bg-white/20 px-3 py-1.5 font-bold text-white active:scale-95">
            <ArrowLeft className="h-4 w-4" /> Terug
          </button>
          <p className="text-right text-xs font-semibold text-white">Contractbeheer</p>
        </div>
        <div className="flex-1 min-h-0 flex flex-col gap-2 overflow-hidden pb-3 md:flex-row md:gap-3 md:pt-3">
          <section className="kiosk-admin-list order-2 flex min-h-0 min-w-0 flex-[3] flex-col overflow-hidden rounded-2xl bg-white p-2.5 sm:p-5 md:order-1"
            data-testid="kiosk-contracts-list">
            <div className="mb-2 flex items-center justify-between gap-2 sm:mb-3 sm:gap-3">
              <div className="min-w-0">
                <h1 className="truncate text-lg font-black tracking-tight text-slate-900 sm:text-xl">Alle contracten</h1>
                <p className="text-xs font-semibold text-slate-500">{counts.all} geregistreerd</p>
              </div>
              <span className="shrink-0 rounded-xl bg-slate-100 px-2.5 py-1 text-xs font-bold text-slate-500"
                data-testid="kiosk-contracts-count">{counts.all} contracten</span>
            </div>
            <button type="button" onClick={() => setCreating(true)} data-testid="contract-new-btn-mobile"
              className="kiosk-admin-mobile-action mb-2 w-full items-center justify-center gap-2 rounded-xl bg-[#FF5C00] px-3 py-2.5 font-black text-white">
              <Plus className="h-4 w-4" /> Nieuw contract
            </button>
            <button type="button" onClick={() => setEditingTemplate(true)} data-testid="contract-template-edit"
              className="mb-2 inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-slate-100 px-3 text-sm font-bold text-slate-700">
              <Pencil className="h-4 w-4" /> Huurovereenkomst bewerken
            </button>
            {loadErrors.length > 0 && (
              <div role="alert" className="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
                <span>Contractgegevens konden niet volledig worden geladen: {formatError(loadErrors[0])}</span>
                <button type="button" onClick={load} className="rounded-lg bg-white px-3 py-2 font-bold text-red-700 ring-1 ring-red-200 hover:bg-red-100">
                  Opnieuw proberen
                </button>
              </div>
            )}
            <div className="mb-2 flex gap-1.5 overflow-x-auto pb-0.5 sm:mb-3 sm:gap-2 sm:pb-1" data-testid="contract-filter-bar">
              {[
                { value: 'all', label: 'Alle contracten', count: counts.all },
                { value: 'signed', label: 'Ondertekend', count: counts.signed },
                { value: 'existing', label: 'Bestaand', count: counts.existing },
                { value: 'missing', label: 'Ontbreekt', count: counts.missing },
                { value: 'draft', label: 'Concept', count: counts.draft },
                { value: 'ended', label: 'Archief', count: counts.ended },
              ].map((item) => (
                <button key={item.value} type="button" onClick={() => setFilter(item.value)}
                  data-testid={`contract-filter-${item.value}`}
                  className={`shrink-0 rounded-xl px-2.5 py-1.5 text-[11px] font-bold transition sm:px-3 sm:py-2 sm:text-xs ${
                    filter === item.value ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                  }`}>
                  {item.label} ({item.count})
                </button>
              ))}
            </div>
            <div className="relative mb-2 shrink-0 sm:mb-3">
              <FileText className="absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input value={fxQ} onChange={(event) => setFxQ(event.target.value)}
                placeholder="Zoek huurder, contract of appartement…" data-testid="contract-search"
                className="h-9 w-full rounded-xl border border-slate-200 bg-white pl-10 pr-3 text-xs font-medium outline-none focus:border-[#FF5C00] sm:h-11 sm:text-sm" />
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto space-y-1.5 pb-14 pr-1 sm:space-y-2 md:pb-0">
              {!settled ? (
                <ListSkeleton rows={5} testid="contracts-skeleton" />
              ) : rows.length === 0 ? (
                <div className="py-10 text-center" data-testid="contracts-empty">
                  <FileText className="mx-auto mb-2 h-10 w-10 text-slate-300" />
                  <p className="text-sm font-semibold text-slate-500">Geen contracten gevonden.</p>
                </div>
              ) : rows.map((contract) => (
                <KioskContractRow key={contract.id} contract={contract}
                  onOpen={() => setDetailId(contract.id)}
                  onUploaded={load}
                  onPdf={() => openContractPdf(contract, apiBase)}
                  onEmail={() => setEmailing(contract)}
                  onCopyLink={() => copyLink(contract.sign_token)}
                  onDelete={() => del(contract.id)} />
              ))}
            </div>
          </section>
          <aside className="kiosk-admin-summary order-1 flex shrink-0 flex-col rounded-2xl bg-white p-2.5 sm:p-6 md:order-2 md:flex-[2] md:overflow-y-auto"
            data-testid="kiosk-contracts-summary">
            <div className="kiosk-admin-summary-heading mb-2 flex items-center justify-between gap-3 sm:mb-4">
              <h2 className="text-base font-black tracking-tight text-slate-900 sm:text-2xl">Contracten</h2>
              <FileText className="h-4 w-4 text-[#FF5C00] sm:h-5 sm:w-5" />
            </div>
            <div className="kiosk-admin-summary-stats mb-2 grid grid-cols-2 gap-1.5 sm:mb-3 sm:gap-2">
              <div className="rounded-2xl bg-orange-50 p-2 sm:p-3">
                <p className="text-[10px] font-bold text-slate-500 sm:text-xs">Totaal</p>
                <p className="mt-0.5 text-lg font-black text-slate-900 sm:mt-1 sm:text-2xl">{counts.all}</p>
              </div>
              <div className="rounded-2xl bg-emerald-50 p-2 sm:p-3">
                <p className="text-[10px] font-bold text-slate-500 sm:text-xs">Ondertekend</p>
                <p className="mt-0.5 text-lg font-black text-emerald-800 sm:mt-1 sm:text-2xl">{counts.signed}</p>
              </div>
              <div className="rounded-2xl bg-amber-50 p-2 sm:p-3">
                <p className="text-[10px] font-bold text-slate-500 sm:text-xs">Concept</p>
                <p className="mt-0.5 text-base font-black text-amber-800 sm:mt-1 sm:text-xl">{counts.draft}</p>
              </div>
            </div>
            <button type="button" onClick={() => setCreating(true)} data-testid="contract-new-btn"
              className="kiosk-admin-summary-action mb-2 inline-flex h-10 w-full items-center justify-center gap-1.5 rounded-xl bg-[#FF5C00] text-xs font-black text-white shadow-[0_10px_25px_-5px_rgba(255,92,0,0.5)] hover:bg-[#E05200] sm:mb-3 sm:h-12 sm:gap-2 sm:rounded-2xl sm:text-sm">
              <Plus className="h-4 w-4 sm:h-5 sm:w-5" /> Nieuw contract
            </button>
            <button type="button" onClick={onBack} data-testid="contracts-exit"
              className="mt-auto hidden h-11 w-full items-center justify-center gap-2 rounded-xl bg-slate-100 text-sm font-bold text-slate-700 hover:bg-slate-200 md:inline-flex">
              <ArrowLeft className="h-4 w-4" /> Terug naar kiosk
            </button>
          </aside>
        </div>
        {confirmNode}
        {paymentDayEditor}
        {creating && <ContractForm tenants={tenants} apartments={apartments}
          onCancel={() => setCreating(false)} onSaved={() => { setCreating(false); load(); }} />}
        {editingTemplate && <ContractTemplateEditor onClose={() => setEditingTemplate(false)} />}
        {emailing && <ContractSendDialog contract={emailing} tenants={tenants}
          onClose={() => setEmailing(null)} />}
      </div>
    );
  }

  if (desktopKiosk) {
    const query = fxQ.trim().toLowerCase();
    const rows = filtered.filter((c) => !query || `${c.tenant_name || ''} ${c.contract_number || ''} ${c.apartment_number || ''}`.toLowerCase().includes(query));
    const currentPage = Math.min(tablePage, Math.max(1, Math.ceil(rows.length / KIOSK_TABLE_PAGE_SIZE)));
    const pageRows = rows.slice((currentPage - 1) * KIOSK_TABLE_PAGE_SIZE, currentPage * KIOSK_TABLE_PAGE_SIZE);
    return (
      <section className="space-y-4" data-testid="contracts-page">
        {confirmNode}
        {paymentDayEditor}
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex min-h-14 min-w-0 basis-full flex-1 items-center rounded-xl border border-slate-200 bg-slate-50 px-3 focus-within:border-[#FF5C00] md:min-w-[220px] md:basis-auto">
            <Search aria-hidden="true" className="h-5 w-5 shrink-0 text-slate-400" />
            <input value={fxQ} onChange={(event) => { setFxQ(event.target.value); setTablePage(1); }}
              aria-label="Zoek huurder, contract of appartement" placeholder="Zoek huurder, contract of appartement…" data-testid="contract-search"
              className="min-w-0 flex-1 !border-0 !bg-transparent !px-3 text-sm outline-none !shadow-none" />
            {fxQ && <button type="button" onClick={() => { setFxQ(''); setTablePage(1); }} aria-label="Zoekopdracht wissen"
              className="flex h-11 w-11 shrink-0 items-center justify-center"><X className="h-4 w-4 text-slate-400" /></button>}
          </label>
          <button type="button" onClick={() => setCreating(true)} data-testid="contract-new-btn"
            className="inline-flex min-h-12 items-center justify-center gap-2 rounded-2xl bg-[#FF5C00] px-4 text-sm font-black text-white hover:bg-[#E05200]">
            <Plus className="h-4 w-4" /> Nieuw contract
          </button>
          <button type="button" onClick={() => setEditingTemplate(true)} data-testid="contract-template-edit"
            className="inline-flex min-h-12 items-center justify-center gap-2 rounded-2xl bg-slate-100 px-4 text-sm font-bold text-slate-700 hover:bg-slate-200">
            <Pencil className="h-4 w-4" /> Huurovereenkomst bewerken
          </button>
        </div>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Filter contracten" data-testid="contract-filter-bar">
          {[['all', 'Alles', counts.all], ['signed', 'Ondertekend', counts.signed], ['existing', 'Bestaand', counts.existing], ['missing', 'Ontbreekt', counts.missing], ['draft', 'Concept', counts.draft], ['ended', 'Archief', counts.ended]].map(([value, label, count]) => (
            <button key={value} type="button" onClick={() => { setFilter(value); setTablePage(1); }}
              data-testid={`contract-filter-${value}`} aria-pressed={filter === value}
              className={`min-h-12 rounded-xl px-4 text-sm font-bold transition ${filter === value ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>
              {label} ({count})
            </button>
          ))}
        </div>
        {loadErrors.length > 0 && (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            <span>Contractgegevens konden niet volledig worden geladen: {formatError(loadErrors[0])}</span>
            <button type="button" onClick={load} className="rounded-lg bg-white px-3 py-2 font-bold text-red-700 ring-1 ring-red-200 hover:bg-red-100">Opnieuw proberen</button>
          </div>
        )}
        {!settled ? <ListSkeleton rows={5} testid="contracts-skeleton" /> : errorC && itemsRaw === undefined ? null : (
          <>
            <div className="space-y-2" data-testid="kiosk-contracts-table">{pageRows.map(renderContract)}</div>
            {!rows.length && <p className="rounded-2xl bg-slate-50 py-12 text-center text-sm font-semibold text-slate-500" data-testid="contracts-empty">Geen contracten gevonden.</p>}
            <KioskTablePagination count={rows.length} page={currentPage} setPage={setTablePage} unit="contracten" label="Pagina's contracten" />
          </>
        )}
        {creating && <ContractForm tenants={tenants} apartments={apartments} popup onCancel={() => setCreating(false)} onSaved={() => { setCreating(false); load(); }} />}
        {editingTemplate && <ContractTemplateEditor onClose={() => setEditingTemplate(false)} />}
        {emailing && <ContractSendDialog contract={emailing} tenants={tenants} onClose={() => setEmailing(null)} />}
      </section>
    );
  }

  if (embedded) {
    const n = fxQ.trim().toLowerCase();
    const rows = filtered.filter((c) => !n || `${c.tenant_name || ''} ${c.contract_number || ''} ${c.apartment_number || ''}`.toLowerCase().includes(n));
    return (
      <div className="space-y-4" data-testid="contracts-page">
        {confirmNode}
        {paymentDayEditor}
        <section className="space-y-3 rounded-3xl border border-slate-100 bg-white p-3 shadow-[0_8px_22px_-14px_rgba(15,23,42,0.28)]"
          data-testid="contract-list-panel">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <h2 className="font-black tracking-tight text-slate-900">Contracten</h2>
              <p className="text-sm text-slate-500">Zoek en filter contracten</p>
            </div>
            <button type="button" onClick={() => setEditingTemplate(true)} data-testid="contract-template-edit"
              className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-slate-100 px-3 text-sm font-bold text-slate-700">
              <Pencil className="h-4 w-4" /> Huurovereenkomst bewerken
            </button>
            <span className="shrink-0 rounded-full bg-orange-50 px-3 py-1.5 text-xs font-bold text-[#FF5C00]"
              data-testid="contract-list-count">{rows.length} {rows.length === 1 ? 'contract' : 'contracten'}</span>
          </div>
          {loadErrors.length > 0 && (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
              <span>Contractgegevens konden niet volledig worden geladen: {formatError(loadErrors[0])}</span>
              <button type="button" onClick={load} className="rounded-lg bg-white px-3 py-2 font-bold text-red-700 ring-1 ring-red-200 hover:bg-red-100">
                Opnieuw proberen
              </button>
            </div>
          )}
          <div className="apt-search-field flex h-12 min-w-0 items-center rounded-2xl border bg-slate-50 px-3 transition focus-within:border-orange-300 focus-within:bg-white focus-within:ring-2 focus-within:ring-orange-100">
            <Search aria-hidden="true" className="h-5 w-5 shrink-0 text-slate-400" />
            <input value={fxQ} onChange={(e) => setFxQ(e.target.value)} placeholder="Zoek huurder, contract of appartement…"
              data-testid="contract-search"
              aria-label="Zoek huurder, contract of appartement"
              className="apt-search-input h-full min-w-0 flex-1 px-3 text-sm text-slate-800 outline-none placeholder:text-slate-400" />
            {fxQ && <button type="button" onClick={() => setFxQ('')} aria-label="Zoekopdracht wissen"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-400 hover:bg-slate-100 hover:text-slate-700">
              <X className="h-4 w-4" />
            </button>}
          </div>
          <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-0.5" role="group" aria-label="Filter contracten"
            data-testid="contract-filter-bar">
            {[
              ['all', 'Alles', counts.all],
              ['signed', 'Ondertekend', counts.signed],
              ['existing', 'Bestaand', counts.existing],
              ['missing', 'Ontbreekt', counts.missing],
              ['draft', 'Concept', counts.draft],
              ['ended', 'Archief', counts.ended],
            ].map(([value, label, count]) => (
              <button key={value} type="button" onClick={() => setFilter(value)}
                data-testid={`contract-filter-${value}`} aria-pressed={filter === value}
                className={`inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-xs font-bold transition active:scale-[0.98] ${
                  filter === value
                    ? 'bg-gradient-to-r from-[#FF8A2B] to-[#FF5C00] text-white shadow-[0_6px_14px_-8px_rgba(255,92,0,0.8)]'
                    : 'border border-slate-100 bg-white text-slate-600 shadow-[0_4px_12px_-9px_rgba(15,23,42,0.35)] hover:bg-slate-50'
                }`}>
                {label}
                <span className={`rounded-full px-1.5 py-0.5 text-[10px] leading-none ${filter === value ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-500'}`}>
                  {count}
                </span>
              </button>
            ))}
          </div>
          {!settled ? (
            <ListSkeleton rows={5} testid="contracts-skeleton" />
          ) : rows.length === 0 ? (
            <FxEmpty text="Geen contracten gevonden." testId="contracts-empty" />
          ) : (
            <div className="space-y-2">
              {rows.map(renderContract)}
            </div>
          )}
        </section>
        {creating && <ContractForm tenants={tenants} apartments={apartments}
          onCancel={() => setCreating(false)} onSaved={() => { setCreating(false); load(); }} />}
        {editingTemplate && <ContractTemplateEditor onClose={() => setEditingTemplate(false)} />}
        {emailing && (
          <SendDialog documentType="contract" documentId={emailing.id} documentLabel="contract"
            title={`Contract ${emailing.contract_number} verzenden`}
            tenantEmail={tenants.find((t) => t.id === emailing.tenant_id)?.email || ''}
            tenantPhone={tenants.find((t) => t.id === emailing.tenant_id)?.phone || ''}
            tenantName={emailing.tenant_name} onClose={() => setEmailing(null)} />
        )}
      </div>
    );
  }

  return (
    <div className={`space-y-4 ${embedded ? '' : 'pb-24 sm:pb-6'}`} data-testid="contracts-page">
      {confirmNode}
      {paymentDayEditor}
      {loadErrors.length > 0 && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          <span>Contractgegevens konden niet volledig worden geladen: {formatError(loadErrors[0])}</span>
          <button type="button" onClick={load} className="rounded-lg bg-white px-3 py-2 font-bold text-red-700 ring-1 ring-red-200 hover:bg-red-100">
            Opnieuw proberen
          </button>
        </div>
      )}
      {/* Header — inline titel + subtitel + oranje "Nieuw contract" knop.
          Zelfde patroon als Betalingsregelingen zodat de app consistent voelt. */}
      <div className={`${embedded ? 'hidden' : 'flex'} items-center justify-between gap-3 flex-nowrap`}>
        <div className="min-w-0 flex-1">
          <h1 className="text-2xl sm:text-3xl font-black text-slate-900 truncate">Contracten</h1>
          <p className="text-sm text-slate-500 mt-0.5 truncate">{counts.all} contracten · {counts.signed} ondertekend.</p>
        </div>
        <button type="button" onClick={() => setEditingTemplate(true)} data-testid="contract-template-edit"
          className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-slate-100 px-3 text-sm font-bold text-slate-700">
          <Pencil className="h-4 w-4" /> Huurovereenkomst bewerken
        </button>
        <button onClick={() => setCreating(true)} data-testid="contract-new-btn"
          className="shrink-0 inline-flex items-center justify-center gap-2 px-3 sm:px-5 py-2.5 sm:py-3 bg-[#FF5C00] hover:bg-[#E05200] text-white font-bold rounded-2xl text-sm shadow-[0_10px_25px_-5px_rgba(255,92,0,0.5)]">
          <Plus className="w-4 h-4" />
          <span className="hidden sm:inline">Nieuw contract</span>
          <span className="sm:hidden">Nieuw</span>
        </button>
      </div>

      {/* Filter pillen */}
      <div className="flex items-center gap-2 flex-wrap" data-testid="contract-filter-bar">
        {[
          { v: 'all', l: 'Alles', c: counts.all },
          { v: 'signed', l: 'Ondertekend', c: counts.signed },
          { v: 'existing', l: 'Bestaand', c: counts.existing },
          { v: 'missing', l: 'Ontbreekt', c: counts.missing },
          { v: 'draft', l: 'Concept', c: counts.draft },
          { v: 'ended', l: 'Archief', c: counts.ended },
        ].map((f) => (
          <button key={f.v} onClick={() => setFilter(f.v)}
            data-testid={`contract-filter-${f.v}`}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition ${
              filter === f.v
                ? 'bg-[#FF5C00] text-white'
                : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
            }`}>
            {f.l}
            <span className={`text-[10px] font-black px-1.5 py-0.5 rounded-full ${
              filter === f.v ? 'bg-white/20 text-white' : 'bg-white text-slate-500'
            }`}>{f.c}</span>
          </button>
        ))}
      </div>

      {!settled ? (
        <ListSkeleton rows={5} testid="contracts-skeleton" />
      ) : filtered.length === 0 ? (
        <div className="bg-white rounded-2xl p-10 text-center shadow-sm" data-testid="contracts-empty">
          <FileText className="w-12 h-12 mx-auto text-slate-300 mb-2" />
          <p className="text-slate-500 font-semibold">Geen contracten gevonden.</p>
        </div>
      ) : (
        <div className="space-y-2">
          {filtered.map((c) => (
            <ContractRow key={c.id} c={c} apiBase={apiBase}
              onUploaded={load}
              onEmail={() => setEmailing(c)}
              onEditDay={() => setEditingPaymentDay(c)}
              onCopyLink={() => copyLink(c.sign_token)}
              onDelete={() => del(c.id)} />
          ))}
        </div>
      )}

      {creating && <ContractForm tenants={tenants} apartments={apartments}
        onCancel={() => setCreating(false)} onSaved={() => { setCreating(false); load(); }} />}
      {editingTemplate && <ContractTemplateEditor onClose={() => setEditingTemplate(false)} />}
      {emailing && (
        <SendDialog
          documentType="contract"
          documentId={emailing.id}
          documentLabel="contract"
          title={`Contract ${emailing.contract_number} verzenden`}
          tenantEmail={tenants.find((t) => t.id === emailing.tenant_id)?.email || ''}
          tenantPhone={tenants.find((t) => t.id === emailing.tenant_id)?.phone || ''}
          tenantName={emailing.tenant_name}
          onClose={() => setEmailing(null)} />
      )}
    </div>
  );
}

// =====================================================================
// ContractRow — klikbare card in de stijl van PlanRow (Betalingsregelingen).
// Icoon-avatar links, contract-nummer + huurder + status, actie-iconen rechts.
// =====================================================================
function ContractRow({ c, apiBase, onEmail, onEditDay, onCopyLink, onDelete, onUploaded }) {
  const stop = (fn) => (e) => { e.stopPropagation(); fn(); };
  const isSigned = !!c.signed_at || c.imported_document;
  const ended = c.status === 'ended';
  return (
    <div data-testid={`contract-row-${c.id}`}
      className="w-full bg-white hover:bg-slate-50 rounded-2xl shadow-sm p-4 flex items-center gap-3 border border-slate-100 transition">
      <div className={`w-11 h-11 rounded-xl flex items-center justify-center shrink-0 ${
        isSigned ? 'bg-emerald-50 text-emerald-600' : 'bg-orange-50 text-[#FF5C00]'
      }`}>
        <FileText className="w-5 h-5" />
      </div>
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 flex-wrap">
          <p className="font-black text-slate-900 truncate">{c.apartment_number || 'Geen appartement'}</p>
          <span className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded ${
            ended ? 'bg-slate-100 text-slate-700' : isSigned && !c.document_missing ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-700'
          }`}>
            {contractStatus(c)}
          </span>
        </div>
        <p className="text-xs text-slate-500 mt-0.5 font-mono truncate">
          {c.tenant_name || 'Onbekende huurder'} · {c.contract_number}
          {c.start_date ? ` · ${c.start_date}` : ''}{c.end_date ? ` → ${c.end_date}` : ''}
        </p>
        {deliveryLabel(c.delivery) && <p className="mt-0.5 text-xs text-slate-600" title={c.delivery.reason || ''}>{deliveryLabel(c.delivery)}</p>}
        {c.deposit_warning && <p role="alert" className="mt-1 text-xs font-bold text-amber-800">{c.deposit_warning}</p>}
      </div>
      <div className="shrink-0 flex items-center gap-1">
        {c.document_missing ? <MissingContractUpload contract={c} onUploaded={onUploaded} compact /> : <>
        <button type="button" onClick={stop(() => openContractPdf(c, apiBase))}
          data-testid={`contract-pdf-${c.id}`}
          className="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600" title="PDF openen">
          <FileText className="w-3.5 h-3.5" />
        </button>
        <ContractWifiPrintButton contract={c} />
        <button onClick={stop(onEmail)} data-testid={`contract-email-${c.id}`}
          className="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-blue-50 hover:bg-blue-100 text-blue-700" title="Verstuur via e-mail">
          <Mail className="w-3.5 h-3.5" />
        </button>
        </>}
        {c.status === 'draft' && !isSigned && <button onClick={stop(onEditDay)} data-testid={`contract-edit-day-${c.id}`}
          className="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-slate-100 text-slate-700" title="Betaaldag aanpassen">
          <Pencil className="w-3.5 h-3.5" />
        </button>}
        {!isSigned && !ended && (
          <button onClick={stop(onCopyLink)} data-testid={`contract-link-${c.id}`}
            className="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-orange-50 hover:bg-orange-100 text-[#FF5C00]" title="Ondertekenlink kopiëren">
            <Copy className="w-3.5 h-3.5" />
          </button>
        )}
        <button onClick={stop(onDelete)} data-testid={`contract-delete-${c.id}`}
          className="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-red-50 hover:bg-red-100 text-red-500" title="Verwijderen">
          <Trash2 className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
}

function ContractSendDialog({ contract, tenants, onClose }) {
  const tenant = tenants.find((item) => item.id === contract.tenant_id);
  return (
    <SendDialog documentType="contract" documentId={contract.id} documentLabel="contract"
      title={`Contract ${contract.contract_number} verzenden`}
      tenantEmail={tenant?.email || ''}
      tenantPhone={tenant?.phone || ''}
      tenantName={contract.tenant_name}
      onClose={onClose} />
  );
}

function KioskContractRow({ contract, onOpen, onPdf, onEmail, onCopyLink, onDelete, onUploaded }) {
  const signed = !!contract.signed_at || contract.imported_document;
  const ended = contract.status === 'ended';
  const stop = (handler) => (event) => {
    event.stopPropagation();
    handler();
  };
  return (
    <article className="kiosk-contract-row flex w-full items-center gap-2 rounded-2xl border border-slate-200 bg-slate-50/50 p-2.5 text-left transition hover:bg-slate-50 sm:gap-3 sm:p-4"
      data-testid={`contract-row-${contract.id}`}>
      <button type="button" onClick={onOpen}
        className="flex min-w-0 flex-1 items-center gap-2 text-left sm:gap-3">
        <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl sm:h-11 sm:w-11 ${
          signed ? 'bg-emerald-50 text-emerald-600' : 'bg-orange-50 text-[#FF5C00]'
        }`}>
          {signed ? <BadgeCheck className="h-4 w-4 sm:h-5 sm:w-5" /> : <FileText className="h-4 w-4 sm:h-5 sm:w-5" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="truncate font-black text-slate-900">{contract.contract_number || 'Contract'}</span>
            <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider ${
              ended ? 'bg-slate-100 text-slate-700' : signed && !contract.document_missing ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-700'
            }`}>{contractStatus(contract)}</span>
          </span>
          <span className="mt-0.5 block truncate text-xs font-semibold text-slate-600">
            {contract.tenant_name || 'Onbekende huurder'} · {contract.apartment_number || 'Geen appartement'}
          </span>
          <span className="mt-0.5 block truncate text-xs text-slate-500">
            {contract.start_date || 'Geen startdatum'}{contract.end_date ? ` → ${contract.end_date}` : ''}
          </span>
          {deliveryLabel(contract.delivery) && <span className="mt-0.5 block text-xs text-slate-600" title={contract.delivery.reason || ''}>{deliveryLabel(contract.delivery)}</span>}
        </span>
      </button>
      <div className="flex shrink-0 items-center gap-1">
        {contract.document_missing ? <MissingContractUpload contract={contract} onUploaded={onUploaded} compact /> : <>
        <button type="button" onClick={stop(onPdf)} data-testid={`contract-pdf-${contract.id}`}
          aria-label="PDF openen" title="PDF openen"
          className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-white text-slate-600 ring-1 ring-slate-200 hover:bg-slate-100 sm:h-10 sm:w-10 sm:rounded-xl">
          <FileText className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
        </button>
        <ContractWifiPrintButton contract={contract} />
        <button type="button" onClick={stop(onEmail)} data-testid={`contract-email-${contract.id}`}
          aria-label="Verstuur via e-mail" title="Verstuur via e-mail"
          className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-blue-50 text-blue-700 hover:bg-blue-100 sm:h-10 sm:w-10 sm:rounded-xl">
          <Mail className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
        </button>
        </>}
        {!signed && !ended && (
          <button type="button" onClick={stop(onCopyLink)} data-testid={`contract-link-${contract.id}`}
            aria-label="Ondertekenlink kopiëren" title="Ondertekenlink kopiëren"
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-orange-50 text-[#FF5C00] hover:bg-orange-100 sm:h-10 sm:w-10 sm:rounded-xl">
            <Copy className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
          </button>
        )}
        <button type="button" onClick={stop(onDelete)} data-testid={`contract-delete-${contract.id}`}
          aria-label="Contract verwijderen" title="Verwijderen"
          className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-red-50 text-red-600 hover:bg-red-100 sm:h-10 sm:w-10 sm:rounded-xl">
          <Trash2 className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
        </button>
      </div>
    </article>
  );
}

function ContractDetail({ contract, tenant, apartment, apiBase, signed, onBack, onEmail, onEditDay, onCopyLink, onDelete, onUploaded }) {
  const [detailTab, setDetailTab] = useState('overzicht');
  const photoUrl = tenant?.avatar_url || apartment?.photo_url || '';
  const ended = contract.status === 'ended';
  return (
    <div className="flex min-h-full flex-col gap-3 pb-3" data-testid="contract-detail-page">
      <section className="flex flex-col gap-3 rounded-2xl border border-slate-100 bg-white p-3 shadow-sm lg:flex-row lg:items-center lg:p-4">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          {photoUrl ? (
            <img src={photoUrl} alt={tenant?.name || apartment?.number || 'Contract'}
              className="h-14 w-14 shrink-0 rounded-2xl border border-slate-200 bg-slate-100 object-cover"
              onError={(event) => { event.currentTarget.style.display = 'none'; }} />
          ) : (
            <div className={`flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl ${
              signed ? 'bg-emerald-50 text-emerald-700' : 'bg-orange-50 text-[#FF5C00]'
            }`}>
              {signed ? <BadgeCheck className="h-6 w-6" /> : <FileText className="h-6 w-6" />}
            </div>
          )}
          <div className="min-w-0 flex-1">
            <p className="text-xs font-black uppercase tracking-widest text-[#FF5C00]">Huurcontract</p>
            <h1 className="mt-0.5 truncate text-xl font-black tracking-tight text-slate-900 sm:text-2xl">
              {contract.contract_number || 'Contract'}
            </h1>
            <p className="truncate text-sm font-semibold text-slate-500">
              {contract.tenant_name || 'Onbekende huurder'} · {contract.apartment_number || 'Geen appartement'}
            </p>
          </div>
          <span className={`hidden shrink-0 rounded-full px-3 py-1 text-xs font-black sm:inline-flex ${
            ended ? 'bg-slate-100 text-slate-700' : signed && !contract.document_missing ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-700'
          }`}>{contractStatus(contract)}</span>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <button type="button" onClick={onBack} data-testid="contract-detail-back"
            className="inline-flex h-11 items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 text-sm font-bold text-slate-700 hover:bg-slate-50">
            <ArrowLeft className="h-4 w-4" /> Terug
          </button>
          {contract.document_missing ? <MissingContractUpload contract={contract} onUploaded={onUploaded} /> : <>
          <button type="button" onClick={() => openContractPdf(contract, apiBase)}
            data-testid={`contract-pdf-${contract.id}`}
            className="inline-flex h-11 items-center justify-center gap-1.5 rounded-xl bg-slate-100 px-3 text-sm font-bold text-slate-700 hover:bg-slate-200">
            <FileText className="h-4 w-4" /> PDF
          </button>
          <ContractWifiPrintButton contract={contract} />
          <button type="button" onClick={onEmail} data-testid={`contract-email-${contract.id}`}
            className="inline-flex h-11 items-center justify-center gap-1.5 rounded-xl bg-blue-50 px-3 text-sm font-bold text-blue-700 hover:bg-blue-100">
            <Mail className="h-4 w-4" /> E-mail
          </button>
          </>}
          {contract.status === 'draft' && !signed && <button type="button" onClick={onEditDay} data-testid={`contract-edit-day-${contract.id}`}
            className="inline-flex h-11 items-center justify-center gap-1.5 rounded-xl bg-slate-100 px-3 text-sm font-bold text-slate-700">
            <Pencil className="h-4 w-4" /> Betaaldag en borg aanpassen
          </button>}
          {!signed && !ended && (
            <button type="button" onClick={onCopyLink} data-testid={`contract-link-${contract.id}`}
              className="inline-flex h-11 items-center justify-center gap-1.5 rounded-xl bg-orange-50 px-3 text-sm font-bold text-[#FF5C00] hover:bg-orange-100">
              <Copy className="h-4 w-4" /> Kopieer link
            </button>
          )}
          <button type="button" onClick={onDelete} data-testid={`contract-delete-${contract.id}`}
            className="inline-flex h-11 items-center justify-center gap-1.5 rounded-xl bg-red-50 px-3 text-sm font-bold text-red-600 hover:bg-red-100">
            <Trash2 className="h-4 w-4" /> Verwijder
          </button>
        </div>
      </section>

      <div className="flex shrink-0 gap-2 overflow-x-auto rounded-2xl border border-slate-100 bg-white p-2 shadow-sm"
        role="tablist" aria-label="Contractdetails">
        {[
          ['overzicht', 'Overzicht'],
          ['document', 'Contract & voorwaarden'],
        ].map(([tab, label]) => (
          <button key={tab} type="button" role="tab" aria-selected={detailTab === tab}
            onClick={() => setDetailTab(tab)} data-testid={`contract-detail-tab-${tab}`}
            className={`min-h-11 shrink-0 rounded-xl px-4 text-sm font-bold transition ${
              detailTab === tab ? 'bg-[#FF5C00] text-white shadow-sm' : 'text-slate-600 hover:bg-slate-100'
            }`}>
            {label}
          </button>
        ))}
      </div>

      {detailTab === 'overzicht' && (
        <div className="grid min-w-0 gap-3 xl:grid-cols-[1.4fr_1fr]" data-testid="contract-detail-overview">
          <section className="rounded-2xl border border-slate-100 bg-white p-4 shadow-sm">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-base font-black text-slate-900">Contractgegevens</h2>
              <FileText className="h-5 w-5 text-[#FF5C00]" />
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              <ContractInfo label="Contractnummer" value={contract.contract_number || '—'} />
              <ContractInfo label="Status" value={contractStatus(contract)} />
              {deliveryLabel(contract.delivery) && <ContractInfo label="Bezorging" value={`${deliveryLabel(contract.delivery)}${contract.delivery.reason ? ` — ${contract.delivery.reason}` : ''}`} />}
              <ContractInfo label="Startdatum" value={contract.start_date || '—'} />
              <ContractInfo label="Einddatum" value={contract.end_date || 'Onbepaalde tijd'} />
              <ContractInfo label="Betaaldag" value={contract.payment_day ? `Dag ${contract.payment_day} van de maand` : '—'} />
              <ContractInfo label="Borg" value={fmtMoney(contract.deposit_amount || 0, apartment?.currency || 'SRD')} />
            </div>
            {contract.deposit_warning && <p role="alert" data-testid="contract-deposit-warning"
              className="mt-3 rounded-xl bg-amber-50 p-3 text-sm font-bold text-amber-800">{contract.deposit_warning}</p>}
            {contract.document_missing && <p className="mt-3 rounded-xl bg-amber-50 p-3 text-sm font-bold text-amber-800">
              Het bestaande contract ontbreekt. Upload het later of maak samen met de huurder een nieuw contract.
            </p>}
            {contract.signed_at && (
              <div className="mt-2 rounded-xl bg-emerald-50 p-3">
                <p className="text-xs font-bold uppercase tracking-widest text-emerald-700">Ondertekening</p>
                <p className="mt-1 font-bold text-emerald-900">{contract.signed_by || contract.tenant_name || 'Ondertekend'}</p>
                {contract.signed_at && <p className="mt-0.5 text-sm text-emerald-800">{contract.signed_at}</p>}
              </div>
            )}
          </section>
          <section className="rounded-2xl border border-slate-100 bg-white p-4 shadow-sm">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-base font-black text-slate-900">Huurder & appartement</h2>
              <Home className="h-5 w-5 text-[#FF5C00]" />
            </div>
            <div className="space-y-2">
              <div className="flex items-center gap-3 rounded-xl bg-slate-50 p-3">
                <UserRound className="h-5 w-5 shrink-0 text-[#FF5C00]" />
                <div className="min-w-0">
                  <p className="text-xs font-bold uppercase tracking-widest text-slate-400">Huurder</p>
                  <p className="truncate font-black text-slate-900">{contract.tenant_name || 'Onbekende huurder'}</p>
                  <p className="truncate text-sm text-slate-500">{tenant?.phone || tenant?.email || 'Geen contactgegevens'}</p>
                </div>
              </div>
              <div className="flex items-center gap-3 rounded-xl bg-slate-50 p-3">
                <Home className="h-5 w-5 shrink-0 text-[#FF5C00]" />
                <div className="min-w-0">
                  <p className="text-xs font-bold uppercase tracking-widest text-slate-400">Appartement</p>
                  <p className="truncate font-black text-slate-900">{contract.apartment_number || 'Geen appartement'}</p>
                  <p className="truncate text-sm text-slate-500">{fmtMoney(apartment?.rent_amount || 0, apartment?.currency || 'SRD')} / maand</p>
                </div>
              </div>
              {photoUrl && <img src={photoUrl} alt={contract.tenant_name || contract.apartment_number || 'Foto'}
                className="h-36 w-full rounded-xl bg-slate-100 object-cover" />}
            </div>
          </section>
        </div>
      )}

      {detailTab === 'document' && (
        <section className="rounded-2xl border border-slate-100 bg-white p-4 shadow-sm" data-testid="contract-detail-document">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-black text-slate-900">Contractdocument</h2>
              <p className="text-sm text-slate-500">{contract.contract_number} · {contractStatus(contract)}</p>
            </div>
            {contract.document_missing ? <MissingContractUpload contract={contract} onUploaded={onUploaded} /> : <button type="button" onClick={() => openContractPdf(contract, apiBase)}
              className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-[#FF5C00] px-4 text-sm font-bold text-white hover:bg-[#E05200]">
              <ExternalLink className="h-4 w-4" /> Contract PDF openen
            </button>}
          </div>
          {contract.terms ? (
            <div className="rounded-xl bg-slate-50 p-4" data-testid="contract-detail-terms">
              <p className="mb-2 text-xs font-bold uppercase tracking-widest text-slate-400">Voorwaarden</p>
              <p className="whitespace-pre-wrap text-sm leading-relaxed text-slate-700">{contract.terms}</p>
            </div>
          ) : contract.document_missing ? (
            <div className="rounded-xl bg-amber-50 p-4 text-sm text-amber-900" data-testid="contract-detail-terms">
              Er is nog geen contractdocument beschikbaar.
            </div>
          ) : (
            <div className="rounded-xl bg-slate-50 p-4 text-sm text-slate-600" data-testid="contract-detail-terms">
              Er zijn geen eigen voorwaarden toegevoegd. De standaardvoorwaarden staan in het contract-PDF.
            </div>
          )}
          {photoUrl && <img src={photoUrl} alt={tenant?.name || apartment?.number || 'Foto'}
            className="mt-3 max-h-[35vh] w-full rounded-xl bg-slate-100 object-contain" />}
        </section>
      )}
    </div>
  );
}

function ContractInfo({ label, value }) {
  return (
    <div className="rounded-xl bg-slate-50 p-3">
      <p className="text-xs font-bold uppercase tracking-widest text-slate-400">{label}</p>
      <p className="mt-1 truncate font-bold text-slate-900">{value}</p>
    </div>
  );
}
