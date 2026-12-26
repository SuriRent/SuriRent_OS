import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, CreditCard, Loader2, RefreshCw, Trash2, Wifi, WifiOff } from 'lucide-react';
import { api, formatError } from '../../../lib/api';
import { useAuth } from '../../../lib/auth';

const OPEN = ['PENDING', 'TIMEOUT'];
const STATUS_STYLE = {
  SUCCESS: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  FAILED: 'bg-red-50 text-red-700 border-red-200',
  PENDING: 'bg-amber-50 text-amber-700 border-amber-200',
  TIMEOUT: 'bg-orange-50 text-orange-700 border-orange-200',
};
const STATUS_LABEL = { SUCCESS: 'Geslaagd', FAILED: 'Mislukt', PENDING: 'Wacht op pinpas…', TIMEOUT: 'Onzeker (timeout)' };
const OWNER_ROLES = ['owner', 'superadmin'];
const ADMIN_ROLES = ['admin', 'owner', 'superadmin'];
const money = (minor, currency) => `${currency || 'SRD'} ${(Number(minor || 0) / 100).toFixed(2)}`;
const field = 'h-10 px-3 rounded-xl border border-gray-300 text-sm w-full';
const btn = 'h-10 px-4 rounded-xl text-sm font-bold disabled:opacity-50';
const primary = `${btn} bg-[#FF5C00] hover:bg-[#e65300] text-white`;
const ghost = `${btn} border border-gray-300 text-gray-700 hover:bg-gray-50`;

function Card({ title, children, testid }) {
  return (
    <section className="bg-white border border-gray-200 rounded-2xl p-5 space-y-3" data-testid={testid}>
      <h3 className="font-bold text-gray-900">{title}</h3>
      {children}
    </section>
  );
}

function StatusBadge({ status }) {
  return (
    <span className={`inline-block px-2 py-0.5 rounded-full border text-xs font-bold ${STATUS_STYLE[status] || 'bg-gray-50 text-gray-600 border-gray-200'}`}>
      {STATUS_LABEL[status] || status}
    </span>
  );
}

const unreported = (value) => (value === undefined || value === null || value === '' ? 'Niet gerapporteerd' : String(value));

export default function PosConnector() {
  const { user } = useAuth();
  const isAdmin = ADMIN_ROLES.includes(user?.role);
  const isOwner = OWNER_ROLES.includes(user?.role);
  const [terminals, setTerminals] = useState([]);
  const [terminalId, setTerminalId] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ name: '', base_url: '', via_bridge: true });
  const [bridge, setBridge] = useState(null);
  const [bridgeKey, setBridgeKey] = useState('');
  const [pair, setPair] = useState({ code: '', replace: false });
  const [invoices, setInvoices] = useState([]);
  const [tenantId, setTenantId] = useState('');
  const [selected, setSelected] = useState([]);
  const [partial, setPartial] = useState('');
  const [tx, setTx] = useState(null);
  const [history, setHistory] = useState([]);
  const [admin, setAdmin] = useState({ category: 'refund', amount: '', ref: '', voucher: '', reason: '', confirm: false });
  const [qr, setQr] = useState({ amount: '', content: '', id: '', status: '' });
  const [audit, setAudit] = useState([]);
  const timer = useRef(null);

  const terminal = terminals.find((t) => t.id === terminalId) || null;
  const call = useCallback(async (fn) => {
    setError('');
    setNotice('');
    setBusy(true);
    try {
      return await fn();
    } catch (e) {
      setError(formatError(e, 'Actie mislukt.'));
      return null;
    } finally {
      setBusy(false);
    }
  }, []);

  const loadTerminals = useCallback(async () => {
    const { data } = await api.get('/pos/terminals');
    setTerminals(data);
    setTerminalId((cur) => (data.some((t) => t.id === cur) ? cur : data[0]?.id || ''));
  }, []);
  const loadBridge = useCallback(async () => {
    const { data } = await api.get('/pos/bridge');
    setBridge(data);
  }, []);
  const loadHistory = useCallback(async () => {
    const { data } = await api.get('/pos/transactions', { params: { limit: 25 } });
    setHistory(data);
  }, []);
  const loadInvoices = useCallback(async () => {
    const { data } = await api.get('/invoices');
    setInvoices(data.filter((i) => !['paid', 'cancelled', 'archived', 'void'].includes((i.status || '').toLowerCase())
      && Number(i.amount || 0) - Number(i.paid_amount || 0) > 0));
  }, []);

  useEffect(() => {
    call(async () => { await Promise.all([loadTerminals(), loadHistory(), loadInvoices(), loadBridge()]); });
    return () => clearTimeout(timer.current);
  }, [call, loadTerminals, loadHistory, loadInvoices, loadBridge]);

  const poll = useCallback((id) => {
    clearTimeout(timer.current);
    const step = async () => {
      try {
        const { data } = await api.get(`/pos/transactions/${id}`);
        setTx(data);
        if (OPEN.includes(data.status) && data.status !== 'TIMEOUT') {
          timer.current = setTimeout(step, 2500);
        } else {
          loadHistory();
          if (data.status === 'SUCCESS') loadInvoices();
        }
      } catch (e) {
        setError(formatError(e, 'Status ophalen mislukt.'));
      }
    };
    step();
  }, [loadHistory, loadInvoices]);

  const tenants = [...new Map(invoices.map((i) => [i.tenant_id, i.tenant_name || 'Onbekend'])).entries()];
  const tenantInvoices = invoices.filter((i) => i.tenant_id === tenantId);
  const remaining = (i) => Math.round((Number(i.amount || 0) - Number(i.paid_amount || 0)) * 100);
  const total = tenantInvoices.filter((i) => selected.includes(i.id)).reduce((sum, i) => sum + remaining(i), 0);
  const currency = tenantInvoices[0]?.currency;

  const addTerminal = () => call(async () => {
    const { data } = await api.post('/pos/terminals', form);
    setForm({ name: '', base_url: '', via_bridge: true });
    await loadTerminals();
    setTerminalId(data.id);
  });
  const makeBridgeKey = () => call(async () => {
    const { data } = await api.post('/pos/bridge/token');
    setBridgeKey(data.token);
    await loadBridge();
  });
  const checkHealth = () => call(async () => { await api.get(`/pos/terminals/${terminalId}/health`); await loadTerminals(); });
  const doPair = () => call(async () => {
    await api.post(`/pos/terminals/${terminalId}/pair`, { pairing_code: pair.code, replace_existing: pair.replace });
    setPair({ code: '', replace: false });
    setNotice('Terminal gekoppeld.');
    await loadTerminals();
  });
  const unpair = () => window.confirm('Koppeling verwijderen? Pinnen is dan niet meer mogelijk.')
    && call(async () => { await api.post(`/pos/terminals/${terminalId}/unpair`); await loadTerminals(); });
  const removeTerminal = () => window.confirm('Terminal verwijderen?')
    && call(async () => { await api.delete(`/pos/terminals/${terminalId}`); await loadTerminals(); });

  const startSale = () => call(async () => {
    const { data } = await api.post('/pos/sales', {
      terminal_id: terminalId, tenant_id: tenantId, invoice_ids: selected,
      ...(selected.length === 1 && Number(partial) > 0 ? { amount: Number(partial) } : {}),
    });
    setTx(data);
    setSelected([]);
    setPartial('');
    poll(data.id);
  });
  const sendAdmin = () => call(async () => {
    const payload = {
      terminal_id: terminalId, category: admin.category, reason: admin.reason, confirm: admin.confirm,
      ...(admin.amount ? { amount: Number(admin.amount) } : {}),
      ...(admin.ref ? { original_ref_no: admin.ref } : {}),
      ...(admin.voucher ? { original_voucher_no: Number(admin.voucher) } : {}),
    };
    const { data } = await api.post('/pos/admin-transactions', payload);
    setTx(data);
    poll(data.id);
  });
  const showQr = () => call(async () => {
    const { data } = await api.post(`/pos/terminals/${terminalId}/qr`, { qr_content: qr.content, amount: qr.amount, currency: 'SRD', title: 'SuriRent' });
    setQr((q) => ({ ...q, id: data.qr_id || '', status: data.status || '' }));
  });
  const loadAudit = () => call(async () => { const { data } = await api.get('/pos/audit'); setAudit(data); });

  const health = terminal?.last_health;
  const reachable = terminal && !terminal.last_health_error && health;

  return (
    <div className="space-y-4" data-testid="pos-connector">
      {error && <div className="flex gap-2 p-3 rounded-xl bg-red-50 text-red-700 text-sm" role="alert"><AlertCircle size={16} className="mt-0.5" />{error}</div>}
      {notice && <div className="p-3 rounded-xl bg-emerald-50 text-emerald-700 text-sm">{notice}</div>}

      <Card title="Lokale bridge (Windows-app)" testid="pos-bridge-card">
        <p className="text-sm text-gray-600">
          De terminal is alleen bereikbaar binnen het lokale netwerk. Installeer de app <b>SuriRent POS Bridge</b> (Setup-exe) op een PC in hetzelfde netwerk als de terminal.
          De bridge verbindt uitgaand met deze webapp en stuurt de opdrachten naar de terminal. Er zijn geen open poorten of VPN nodig.
        </p>
        <div className="flex flex-wrap gap-3 items-center text-sm" data-testid="pos-bridge-status">
          <span className="flex items-center gap-1 font-semibold">
            {bridge?.online ? <Wifi size={14} className="text-emerald-600" /> : <WifiOff size={14} className="text-red-500" />}
            {bridge?.online ? 'Bridge online' : (bridge?.configured ? 'Bridge offline' : 'Nog geen bridge')}
          </span>
          {bridge?.last_seen_at && <span className="text-gray-500">Laatst gezien: {new Date(bridge.last_seen_at).toLocaleString()}</span>}
          {bridge?.version && <span className="text-gray-500">v{bridge.version}{bridge.name ? ` (${bridge.name})` : ''}</span>}
          <button type="button" className={ghost} onClick={() => call(loadBridge)} disabled={busy}><RefreshCw size={14} className="inline mr-1" />Vernieuwen</button>
          {isAdmin && <button type="button" className={primary} disabled={busy} onClick={makeBridgeKey}>{bridge?.configured ? 'Nieuwe sleutel maken' : 'Sleutel maken'}</button>}
        </div>
        {bridgeKey && (
          <div className="p-3 rounded-xl bg-amber-50 text-sm space-y-1" data-testid="pos-bridge-key">
            <div>Bridge-sleutel (wordt maar één keer getoond):</div>
            <code className="block break-all font-mono bg-white p-2 rounded">{bridgeKey}</code>
            <div className="text-gray-600">Open de app, vul het adres van deze webapp ({window.location.origin}) en deze sleutel in. Een nieuwe sleutel maakt de oude ongeldig.</div>
          </div>
        )}
      </Card>

      <Card title="PIN-terminal" testid="pos-terminal-card">
        <div className="flex flex-wrap gap-2 items-center">
          <select className={`${field} max-w-xs`} value={terminalId} onChange={(e) => setTerminalId(e.target.value)} data-testid="pos-terminal-select">
            {terminals.length === 0 && <option value="">Nog geen terminal</option>}
            {terminals.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
          {terminal && <button type="button" className={ghost} onClick={checkHealth} disabled={busy}><RefreshCw size={14} className="inline mr-1" />Verbinding testen</button>}
        </div>
        {terminal && (
          <div className="text-sm grid grid-cols-2 md:grid-cols-4 gap-2" data-testid="pos-health">
            <div className="flex items-center gap-1 font-semibold">{reachable ? <Wifi size={14} className="text-emerald-600" /> : <WifiOff size={14} className="text-red-500" />}{reachable ? 'Bereikbaar' : (terminal.last_health_error || 'Nog niet getest')}</div>
            <div>Agent: {unreported(health?.agent_version)}</div>
            <div>Bezet: {health ? (health.busy ? 'Ja' : 'Nee') : 'Niet gerapporteerd'}</div>
            <div>Gekoppeld: {terminal.paired ? 'Ja' : 'Nee'}</div>
            <div>QR-scherm: {unreported(health?.qr_display === undefined ? undefined : (health.qr_display ? 'Beschikbaar' : 'Uit'))}</div>
            <div>Winkelmand: {unreported(health?.basket_display === undefined ? undefined : (health.basket_display ? 'Beschikbaar' : 'Uit'))}</div>
            <div>SDK: {unreported(health?.sdk_version)}</div>
            <div className="text-gray-500 truncate">{terminal.base_url}</div>
          </div>
        )}
        {isAdmin && (
          <div className="grid md:grid-cols-3 gap-2 pt-2 border-t border-gray-100">
            <input className={field} placeholder="Naam (bv. Balie)" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            <input className={field} placeholder="http://192.168.1.50:8080 (adres gezien vanaf de bridge-PC)" value={form.base_url} onChange={(e) => setForm({ ...form, base_url: e.target.value })} />
            <button type="button" className={primary} disabled={busy || !form.name || !form.base_url} onClick={addTerminal}>Terminal toevoegen</button>
            <label className="text-sm flex items-center gap-2 md:col-span-3">
              <input type="checkbox" checked={form.via_bridge} onChange={(e) => setForm({ ...form, via_bridge: e.target.checked })} />
              Via lokale bridge (aanbevolen als de webapp in de cloud draait)
            </label>
          </div>
        )}
        {isAdmin && terminal && (
          <div className="flex flex-wrap gap-2 items-center pt-2 border-t border-gray-100">
            <input className={`${field} max-w-[11rem]`} inputMode="numeric" maxLength={6} placeholder="6-cijferige code" value={pair.code}
              onChange={(e) => setPair({ ...pair, code: e.target.value.replace(/\D/g, '') })} data-testid="pos-pair-code" />
            {terminal.paired && (
              <label className="text-sm flex items-center gap-1"><input type="checkbox" checked={pair.replace} onChange={(e) => setPair({ ...pair, replace: e.target.checked })} />Bestaande koppeling vervangen</label>
            )}
            <button type="button" className={primary} disabled={busy || pair.code.length !== 6} onClick={doPair}>{terminal.paired ? 'Opnieuw koppelen' : 'Koppelen'}</button>
            <span className="text-xs text-gray-500 w-full">Open op de terminal het koppelvenster; de code is 5 minuten geldig.</span>
            {isOwner && terminal.paired && <button type="button" className={ghost} onClick={unpair}>Koppeling verwijderen</button>}
            <button type="button" className={`${ghost} text-red-600`} onClick={removeTerminal}><Trash2 size={14} className="inline mr-1" />Verwijderen</button>
          </div>
        )}
      </Card>

      <Card title="Pinbetaling starten" testid="pos-sale-card">
        <div className="grid md:grid-cols-2 gap-2">
          <select className={field} value={tenantId} onChange={(e) => { setTenantId(e.target.value); setSelected([]); }} data-testid="pos-tenant-select">
            <option value="">Kies huurder</option>
            {tenants.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
        </div>
        {tenantInvoices.length > 0 && (
          <ul className="divide-y divide-gray-100 border border-gray-200 rounded-xl">
            {tenantInvoices.map((i) => (
              <li key={i.id} className="flex items-center gap-3 px-3 py-2 text-sm">
                <input type="checkbox" checked={selected.includes(i.id)} onChange={(e) => setSelected(e.target.checked ? [...selected, i.id] : selected.filter((x) => x !== i.id))} />
                <span className="flex-1">{i.invoice_number || i.id}</span>
                <span className="font-semibold">{money(remaining(i), i.currency)}</span>
              </li>
            ))}
          </ul>
        )}
        <div className="flex flex-wrap items-center gap-3">
          {selected.length === 1 && (
            <input type="number" min="0" step="0.01" className={field} style={{ maxWidth: 200 }} placeholder={`Deelbetaling (max ${(total / 100).toFixed(2)})`}
              value={partial} onChange={(e) => setPartial(e.target.value)} data-testid="pos-partial-amount" />
          )}
          <button type="button" className={primary} disabled={busy || !terminal?.paired || !selected.length || (tx && OPEN.includes(tx.status))} onClick={startSale} data-testid="pos-start-sale">
            <CreditCard size={14} className="inline mr-1" />Betaal {selected.length ? money(selected.length === 1 && Number(partial) > 0 ? Math.round(Number(partial) * 100) : total, currency) : ''} met pinpas
          </button>
          {!terminal?.paired && <span className="text-xs text-gray-500">Koppel eerst een terminal.</span>}
        </div>
        {tx && (
          <div className="p-3 rounded-xl border border-gray-200 space-y-2" data-testid="pos-tx-status">
            <div className="flex items-center gap-2 font-semibold">
              {tx.status === 'PENDING' && <Loader2 size={16} className="animate-spin" />}
              {tx.status === 'SUCCESS' && <CheckCircle2 size={16} className="text-emerald-600" />}
              <StatusBadge status={tx.status} /> <span>{money(tx.amount_minor, tx.currency)}</span>
            </div>
            {tx.message && <p className="text-sm text-gray-600">{tx.message}</p>}
            {tx.needs_review && <p className="text-sm text-red-600 font-semibold">Bedrag of boeking wijkt af. Controleer handmatig voordat er opnieuw wordt gepind.</p>}
            {tx.status === 'SUCCESS' && !tx.booked && <p className="text-sm text-amber-700">Betaling geslaagd, boeking nog niet afgerond. Betaal niet opnieuw.</p>}
            {tx.status === 'TIMEOUT' && (
              <div className="space-y-1">
                <p className="text-sm text-orange-700">Uitkomst onzeker. Laat de klant <b>niet</b> opnieuw betalen voordat de status is gecontroleerd.</p>
                <button type="button" className={ghost} onClick={() => poll(tx.id)}>Status controleren</button>
              </div>
            )}
          </div>
        )}
      </Card>

      <Card title="Recente PIN-transacties" testid="pos-history">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead><tr className="text-left text-gray-500"><th className="py-1">Datum</th><th>Soort</th><th>Bedrag</th><th>Status</th><th>Geboekt</th><th /></tr></thead>
            <tbody>
              {history.map((h) => (
                <tr key={h.id} className="border-t border-gray-100">
                  <td className="py-1">{(h.created_at || '').slice(0, 16).replace('T', ' ')}</td>
                  <td>{h.category}</td>
                  <td>{money(h.amount_minor, h.currency)}</td>
                  <td><StatusBadge status={h.status} /></td>
                  <td>{h.category === 'sale' ? (h.booked ? 'Ja' : 'Nee') : '—'}</td>
                  <td>{OPEN.includes(h.status) && <button type="button" className="text-[#FF5C00] font-semibold" onClick={() => { setTx(h); poll(h.id); }}>Controleer</button>}</td>
                </tr>
              ))}
              {history.length === 0 && <tr><td colSpan={6} className="py-3 text-gray-500">Nog geen transacties.</td></tr>}
            </tbody>
          </table>
        </div>
      </Card>

      {isAdmin && terminal?.paired && (
        <Card title="Terugboeking, annulering en dagafsluiting" testid="pos-admin-card">
          <div className="grid md:grid-cols-3 gap-2">
            <select className={field} value={admin.category} onChange={(e) => setAdmin({ ...admin, category: e.target.value })}>
              <option value="refund">Terugbetaling</option>
              <option value="void">Annulering</option>
              {isOwner && <option value="settle">Dagafsluiting</option>}
            </select>
            {admin.category === 'refund' && <>
              <input className={field} placeholder="Bedrag" inputMode="decimal" value={admin.amount} onChange={(e) => setAdmin({ ...admin, amount: e.target.value })} />
              <input className={field} placeholder="Originele referentie" value={admin.ref} onChange={(e) => setAdmin({ ...admin, ref: e.target.value })} />
            </>}
            {admin.category === 'void' && <input className={field} placeholder="Origineel bonnummer" inputMode="numeric" value={admin.voucher} onChange={(e) => setAdmin({ ...admin, voucher: e.target.value })} />}
            <input className={`${field} md:col-span-3`} placeholder="Reden (verplicht)" value={admin.reason} onChange={(e) => setAdmin({ ...admin, reason: e.target.value })} />
          </div>
          <label className="text-sm flex items-center gap-2"><input type="checkbox" checked={admin.confirm} onChange={(e) => setAdmin({ ...admin, confirm: e.target.checked })} />Ik bevestig deze actie</label>
          <button type="button" className={primary} disabled={busy || !admin.confirm || admin.reason.trim().length < 3} onClick={sendAdmin}>Uitvoeren</button>
        </Card>
      )}

      {isAdmin && terminal?.paired && (
        <Card title="QR-scherm testen" testid="pos-qr-card">
          <div className="flex flex-wrap gap-2">
            <input className={`${field} max-w-[10rem]`} placeholder="Bedrag" inputMode="decimal" value={qr.amount} onChange={(e) => setQr({ ...qr, amount: e.target.value })} />
            <input className={`${field} max-w-xs`} placeholder="QR-inhoud (tekst/URL)" value={qr.content} onChange={(e) => setQr({ ...qr, content: e.target.value })} />
            <button type="button" className={ghost} disabled={busy || !qr.amount || !qr.content} onClick={showQr}>Toon QR</button>
            {qr.id && <button type="button" className={ghost} onClick={() => call(async () => { await api.post(`/pos/terminals/${terminalId}/qr/${qr.id}/dismiss`, { outcome: 'CANCELLED' }); setQr({ amount: '', content: '', id: '', status: 'CANCELLED' }); })}>Sluit QR</button>}
            {qr.status && <span className="text-sm self-center">Status: {qr.status}</span>}
          </div>
          <p className="text-xs text-gray-500">Een gesloten of verdwenen QR is geen bewijs van betaling.</p>
        </Card>
      )}

      {isOwner && (
        <Card title="Auditlog" testid="pos-audit-card">
          <button type="button" className={ghost} onClick={loadAudit}>Laden</button>
          <ul className="text-xs text-gray-600 space-y-0.5 max-h-60 overflow-auto">
            {audit.map((a, idx) => <li key={a.id || idx}>{(a.created_at || '').slice(0, 19).replace('T', ' ')} · {a.action} · {a.result}</li>)}
          </ul>
        </Card>
      )}
    </div>
  );
}
