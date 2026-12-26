import { useEffect, useRef, useState } from 'react';
import { Banknote, CreditCard, Landmark, Loader2, ShieldCheck } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { api, formatError, fmtMoney } from '../lib/api';
import { newCashRequestId } from '../lib/cash-payment';
import { useKioskPaymentMethods } from '../lib/kiosk-payment-methods';
import { DepositReceiptScreen } from './KasgeldReceipt';
import { StripePayElements } from './StripePayElements';
import Uni5PayQrCard from './Uni5PayQrCard';

const METHODS = [
  { id: 'cash', label: 'Contant', Icon: Banknote },
  { id: 'pin', label: 'Pinpas', Icon: CreditCard },
  { id: 'bank', label: 'Bankoverschrijving', Icon: Landmark },
];
const ONLINE_METHODS = ['creditcard', 'ideal', 'mope', 'uni5pay_qr', 'uni5pay_link'];

function validOnlineDepositReceipt(data, checkout, tenantId) {
  const deposit = data?.deposit;
  const paid = data?.checkout;
  return checkout && Number.isSafeInteger(checkout.amount_cents) && checkout.amount_cents > 0
    && paid?.id === checkout.id && paid.status === 'paid' && paid.deposit_id === checkout.id
    && paid.method === checkout.method && paid.currency === checkout.currency
    && paid.amount_cents === checkout.amount_cents && paid.invoice_followup === 'complete'
    && ['accepted', 'not_needed'].includes(paid.invoice_notification_followup)
    && deposit?.id === checkout.id && deposit.deposit_checkout_id === checkout.id
    && deposit.tenant_id === tenantId && deposit.status === 'held'
    && deposit.method === checkout.method && deposit.currency === checkout.currency
    && typeof deposit.amount === 'number' && deposit.amount === checkout.amount_cents / 100
    && (data.invoices_created === 0 || data.invoices_created === 1);
}

// Verplichte eerste stap voor een nieuwe huurder: borg ontvangen → contract actief → facturen starten.
export function KioskDepositModal({ Shell, PosPanel, tenant, onClose, onPaid }) {
  const [posTerminal, setPosTerminal] = useState(null);
  const [posOpen, setPosOpen] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [amount, setAmount] = useState(String(tenant.rent_amount || ''));
  const [rentMultiplier, setRentMultiplier] = useState(1);
  const [method, setMethod] = useState('cash');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [done, setDone] = useState(null);
  const [settingsLoading, setSettingsLoading] = useState(true);
  const [settingsError, setSettingsError] = useState('');
  const [onlineEnabled, setOnlineEnabled] = useState(false);
  const [onlineConfigError, setOnlineConfigError] = useState('');
  const [checkout, setCheckout] = useState(null);
  const [checkoutLoading, setCheckoutLoading] = useState(true);
  const [checkoutError, setCheckoutError] = useState('');
  const [storageError, setStorageError] = useState('');
  const [receiptWarning, setReceiptWarning] = useState('');
  const [attempt, setAttempt] = useState(null);
  const amountEdited = useRef(false);
  const mounted = useRef(false);
  const checkoutRequest = useRef(0);
  const paymentInFlight = useRef(false);
  const cur = tenant.currency || 'SRD';
  const storageKey = `kiosk-online-deposit:${tenant.id}`;
  const { methods: configuredMethods, loading: methodsLoading, error: methodsError, retry: retryMethods } = useKioskPaymentMethods(cur);
  const onlineMethods = configuredMethods.filter((item) => ONLINE_METHODS.includes(item.v));
  const resumeAttempt = attempt || (checkout?.can_start && checkout?.id ? {
    checkout_id: checkout.id, method: checkout.method, currency: checkout.currency,
    amount: (checkout.amount_cents / 100).toFixed(2),
  } : null);

  const refreshCheckout = async () => {
    const requestId = ++checkoutRequest.current;
    setCheckoutLoading(true);
    setCheckoutError('');
    try {
      const { data } = await api.post(`/kiosk/tenants/${tenant.id}/online-deposit/resume`);
      if (mounted.current && requestId === checkoutRequest.current) setCheckout(data);
    } catch (e) {
      if (mounted.current && requestId === checkoutRequest.current) setCheckoutError(formatError(e, 'De borgstatus kon niet worden gecontroleerd. Betaal niet opnieuw.'));
    } finally {
      if (mounted.current && requestId === checkoutRequest.current) setCheckoutLoading(false);
    }
  };

  useEffect(() => {
    mounted.current = true;
    try {
      const stored = localStorage.getItem(storageKey);
      if (stored) {
        const parsed = JSON.parse(stored);
        if (!parsed || typeof parsed.checkout_id !== 'string' || typeof parsed.method !== 'string'
            || typeof parsed.amount !== 'string' || typeof parsed.currency !== 'string') {
          throw new Error('Ongeldige lokale betaalgegevens');
        }
        setAttempt(parsed);
      }
    } catch {
      setStorageError('De lokale betaalstatus kon niet worden gelezen. Controleer het dossier voordat u betaalt.');
      setCheckoutLoading(false);
      return () => { mounted.current = false; checkoutRequest.current += 1; };
    }
    refreshCheckout();
    api.get('/pos/kiosk/terminal').then((r) => { if (mounted.current && r?.data?.available) setPosTerminal(r.data); }).catch(() => {});
    api.get('/kiosk/online-deposit/config')
      .then(({ data }) => { if (mounted.current) setOnlineEnabled(data?.enabled === true); })
      .catch(() => { if (mounted.current) setOnlineConfigError('Online betaalmethoden konden niet worden geladen.'); });
    return () => { mounted.current = false; checkoutRequest.current += 1; };
  }, [storageKey, tenant.id]);

  useEffect(() => {
    let alive = true;
    api.get('/settings')
      .then(({ data }) => {
        const multiplier = Number(data?.deposit?.rent_multiplier ?? 1);
        if (!alive || !Number.isFinite(multiplier) || multiplier <= 0) return;
        setRentMultiplier(multiplier);
        if (amountEdited.current) return;
        setAmount(String((Number(tenant.rent_amount) || 0) * multiplier));
      })
      .catch(() => {
        if (alive) setSettingsError('De borginstelling kon niet worden geladen. Het standaardbedrag is één maand huur; controleer dit bedrag voor registratie.');
      })
      .finally(() => {
        if (alive) setSettingsLoading(false);
      });
    return () => { alive = false; };
  }, [tenant.rent_amount]);

  const startOnline = async (existingAttempt) => {
    if (paymentInFlight.current) return;
    paymentInFlight.current = true;
    try {
      let request = existingAttempt;
      if (!request) {
        const value = String(amount).trim().replace(',', '.');
        if (!/^\d+(?:\.\d{1,2})?$/.test(value) || Number(value) <= 0) {
          setErr('Vul een geldig borgbedrag met maximaal twee decimalen in.');
          return;
        }
        try {
          request = { checkout_id: newCashRequestId(), method, currency: cur, amount: value };
          localStorage.setItem(storageKey, JSON.stringify(request));
        } catch {
          setErr('Het betaalverzoek kan niet veilig op dit apparaat worden aangemaakt of bewaard. Start geen betaling.');
          return;
        }
        setAttempt(request);
      }
      setBusy(true); setErr('');
      try {
        const { data } = await api.post(`/kiosk/tenants/${tenant.id}/online-deposit/start`, request);
        if (mounted.current) {
          checkoutRequest.current += 1;
          setCheckout(data);
          setCheckoutLoading(false);
        }
      } catch (e) {
        if (mounted.current) {
          setErr(`${formatError(e)} Controleer eerst de status. Start geen nieuwe betaling.`);
          await refreshCheckout();
        }
      } finally {
        if (mounted.current) setBusy(false);
      }
    } finally {
      paymentInFlight.current = false;
    }
  };

  const bookOnline = async () => {
    if (!checkout?.id || paymentInFlight.current) return;
    paymentInFlight.current = true;
    setBusy(true); setErr('');
    try {
      const { data } = await api.post(`/kiosk/tenants/${tenant.id}/online-deposit/book`, { checkout_id: checkout.id });
      if (!validOnlineDepositReceipt(data, checkout, tenant.id)) {
        throw new Error('De borgregistratie is niet bevestigd. Controleer het dossier en betaal niet opnieuw.');
      }
      try { localStorage.removeItem(storageKey); } catch {
        setReceiptWarning('De lokale betaalstatus kon niet worden opgeruimd. Controleer het dossier voordat u opnieuw betaalt.');
      }
      if (mounted.current) {
        setAttempt(null);
        setDone(data);
        onPaid?.(data);
      }
    } catch (e) {
      if (mounted.current) {
        setErr(formatError(e, 'De borgstatus kon niet worden bevestigd. Betaal niet opnieuw.'));
        await refreshCheckout();
      }
    } finally {
      paymentInFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const cancelCheckout = async () => {
    if (!checkout?.id || cancelling) return;
    setCancelling(true); setErr('');
    try {
      await api.post(`/kiosk/tenants/${tenant.id}/online-deposit/cancel`, { checkout_id: checkout.id });
      try { localStorage.removeItem(storageKey); } catch { /* geen lokale opslag */ }
      setAttempt(null);
      setCheckout({ status: 'none' });
      setMethod('cash');
    } catch (e) { setErr(formatError(e)); } finally { setCancelling(false); }
  };

  const submit = async () => {
    if (paymentInFlight.current) return;
    if (ONLINE_METHODS.includes(method)) {
      if (!onlineEnabled || !onlineMethods.some((item) => item.v === method)) {
        setErr('Deze betaalmethode is niet meer beschikbaar. Kies een andere methode.');
        return;
      }
      await startOnline();
      return;
    }
    const v = parseFloat(String(amount).replace(',', '.'));
    if (!v || v <= 0) { setErr('Vul een geldig bedrag in'); return; }
    if (method === 'pos') { setErr(''); setPosOpen(true); return; }
    paymentInFlight.current = true;
    setBusy(true); setErr('');
    try {
      const { data } = await api.post(`/kiosk/tenants/${tenant.id}/deposit-payment`, { amount: v, currency: cur, method });
      setDone(data);
      onPaid?.(data);
    } catch (e) { setErr(formatError(e)); } finally { paymentInFlight.current = false; setBusy(false); }
  };

  return (
    <Shell title="Borg betalen" Icon={ShieldCheck} testId="kiosk-deposit" onClose={onClose}>
      {done ? (
        <>
          {receiptWarning && <p role="status" className="text-sm text-amber-700">{receiptWarning}</p>}
          <DepositReceiptScreen deposit={done.deposit} invoicesCreated={done.invoices_created} onDone={onClose} />
        </>
      ) : checkoutLoading ? (
        <p role="status" className="p-4 text-sm text-slate-600">Borgstatus controleren…</p>
      ) : storageError ? (
        <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{storageError}</p>
      ) : checkoutError ? (
        <div className="space-y-3">
          <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{checkoutError}</p>
          <button type="button" onClick={refreshCheckout} className="w-full h-12 rounded-xl bg-slate-100 font-bold">Status opnieuw controleren</button>
        </div>
      ) : checkout?.status !== 'none' || attempt ? (
        <div className="space-y-4" data-testid="kiosk-online-deposit">
          <p className="rounded-xl bg-orange-50 p-4 text-sm font-bold text-slate-800">
            {checkout?.status === 'paid' ? 'De borg is betaald. Rond de verwerking af.'
              : checkout?.status === 'pending' ? 'Rond deze bestaande borgbetaling af.'
                : 'Het betaalverzoek is nog niet bevestigd. Start geen nieuwe betaling.'}
          </p>
          {checkout?.amount_cents != null && <p className="text-xl font-black">{fmtMoney(checkout.amount_cents / 100, checkout.currency)}</p>}
          {checkout?.status === 'pending' && checkout.payment?.url && (
            <div className="space-y-3 text-center">
              {checkout.method === 'uni5pay_qr' && checkout.payment.qr_image
                ? <Uni5PayQrCard qrImage={checkout.payment.qr_image} mode={checkout.payment.mode} compact />
                : <div className="inline-block rounded-xl border p-3"><QRCodeSVG value={checkout.payment.url} size={200} /></div>}
              <a href={checkout.payment.url} target="_blank" rel="noopener noreferrer" className="block font-bold text-[#FF5C00] underline">Open dezelfde betaalpagina</a>
              <p className="text-xs font-bold text-amber-700">Al betaald? Betaal niet opnieuw; controleer eerst de betaling hieronder.</p>
              {checkout.payment.qr_error && <p role="status" className="text-sm text-amber-700">QR-code niet beschikbaar. Gebruik de bestaande betaalpagina.</p>}
            </div>
          )}
          {checkout?.status === 'pending' && ['creditcard', 'ideal'].includes(checkout.method) && checkout.payment?.client_secret && (
            <StripePayElements publishableKey={checkout.payment.publishable_key} clientSecret={checkout.payment.client_secret}
              amountLabel={`€${(checkout.payment.amount_eur_cents / 100).toFixed(2)}`}
              returnUrl={`${window.location.origin}/betalen/${encodeURIComponent(checkout.payment.token)}`}
              onPaid={() => setErr('Controleer de betaling om de borg af te ronden.')} />
          )}
          {checkout?.payment?.mode === 'test' && <p className="text-xs font-bold uppercase text-amber-700">Testmodus</p>}
          {err && <p role="alert" className="text-sm font-bold text-red-600">{err}</p>}
          {(checkout?.status === 'pending' || checkout?.status === 'paid') && (
            <button type="button" disabled={busy} onClick={bookOnline} data-testid="kiosk-online-deposit-book"
              className="w-full h-14 rounded-xl bg-[#FF5C00] text-white font-black disabled:opacity-60">
              {busy ? 'Controleren…' : checkout.status === 'paid' ? 'Borgverwerking afronden' : 'Betaling controleren'}
            </button>
          )}
          {(checkout?.status === 'none' || checkout?.can_start) && resumeAttempt && onlineEnabled && (
            <button type="button" disabled={busy} onClick={() => startOnline(resumeAttempt)}
              className="w-full h-12 rounded-xl bg-[#FF5C00] text-white font-bold disabled:opacity-60">Hetzelfde betaalverzoek hervatten</button>
          )}
          <button type="button" disabled={busy} onClick={refreshCheckout} className="w-full h-11 rounded-xl bg-slate-100 font-bold">Status opnieuw controleren</button>
          {checkout?.status === 'pending' && checkout?.id && (
            <button type="button" disabled={busy || cancelling} onClick={cancelCheckout} data-testid="kiosk-online-deposit-cancel"
              className="w-full h-12 rounded-xl border-2 border-[#FF5C00] text-[#FF5C00] font-bold disabled:opacity-60">
              {cancelling ? 'Bezig…' : 'Andere betaalmethode kiezen'}
            </button>
          )}
          <p className="text-xs text-slate-600">Sluiten annuleert het betaalverzoek niet. Betaal niet opnieuw zonder de status te controleren.</p>
          <button type="button" onClick={onClose} className="w-full h-11 rounded-xl bg-slate-100 font-bold">Sluiten</button>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="rounded-2xl bg-orange-50 border border-orange-200 p-4" data-testid="kiosk-deposit-info">
            <p className="text-xs font-bold uppercase tracking-widest text-[#FF5C00]">Verplichte eerste stap</p>
            <p className="text-lg font-black text-slate-900">{tenant.apartment_number || 'Geen appartement'}</p>
            <p className="text-sm text-slate-600">{tenant.name}</p>
            <p className="text-xs text-slate-600 mt-1">Het contract wordt actief en de maandfacturen starten pas na het registreren van de borg.</p>
          </div>
          <label className="block">
            <span className="text-xs font-bold uppercase tracking-widest text-slate-500">Borgbedrag ({cur})</span>
            <input value={amount} onChange={(e) => { amountEdited.current = true; setAmount(e.target.value); }} inputMode="decimal" data-testid="kiosk-deposit-amount"
              className="w-full mt-1 h-14 px-4 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none text-2xl font-black" />
            {tenant.rent_amount ? <span className="text-xs text-slate-500">
              Standaard: {rentMultiplier} × maandhuur = {fmtMoney((Number(tenant.rent_amount) || 0) * rentMultiplier, cur)}. Huur: {fmtMoney(tenant.rent_amount, cur)}
            </span> : null}
          </label>
          {settingsError && <p className="text-xs font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-xl p-3" role="status">{settingsError}</p>}
          {onlineConfigError && <p role="status" className="text-xs text-amber-700">{onlineConfigError}</p>}
          <div>
            <span className="text-xs font-bold uppercase tracking-widest text-slate-500">Betaalmethode</span>
            <div className="grid grid-cols-3 gap-2 mt-1">
              {METHODS.map(({ id, label, Icon }) => (
                <button key={id} type="button" onClick={() => setMethod(id)} data-testid={`kiosk-deposit-method-${id}`}
                  className={`h-20 rounded-xl border-2 flex flex-col items-center justify-center gap-1 text-xs font-bold transition-colors ${method === id ? 'border-[#FF5C00] bg-orange-50 text-[#FF5C00]' : 'border-slate-200 text-slate-700 hover:border-orange-200'}`}>
                  <Icon className="w-6 h-6" /> {label}
                </button>
              ))}
              {posTerminal && PosPanel && (
                <button type="button" onClick={() => setMethod('pos')} data-testid="kiosk-deposit-method-pos"
                  className={`h-20 rounded-xl border-2 flex flex-col items-center justify-center gap-1 text-xs font-bold transition-colors ${method === 'pos' ? 'border-[#FF5C00] bg-orange-50 text-[#FF5C00]' : 'border-slate-200 text-slate-700 hover:border-orange-200'}`}>
                  <CreditCard className="w-6 h-6" /> Pinautomaat
                </button>
              )}
              {onlineEnabled && onlineMethods.map(({ v, l }) => (
                <button key={v} type="button" onClick={() => setMethod(v)} data-testid={`kiosk-deposit-method-${v}`}
                  className={`h-20 rounded-xl border-2 flex flex-col items-center justify-center gap-1 text-xs font-bold ${method === v ? 'border-[#FF5C00] bg-orange-50 text-[#FF5C00]' : 'border-slate-200 text-slate-700'}`}>
                  <CreditCard className="w-6 h-6" /> {l}
                </button>
              ))}
            </div>
            {onlineEnabled && methodsLoading && <p role="status" className="mt-2 text-xs text-slate-500">Online betaalmethoden laden…</p>}
            {onlineEnabled && methodsError && <div role="alert" className="mt-2 text-xs text-red-700">
              Niet alle online betaalmethoden konden worden geladen. <button type="button" className="font-bold underline" onClick={retryMethods}>Opnieuw proberen</button>
            </div>}
          </div>
          {err && <p className="text-sm font-bold text-red-600" data-testid="kiosk-deposit-error">{err}</p>}
          <button type="button" onClick={submit} disabled={busy || settingsLoading} data-testid="kiosk-deposit-submit"
            className="w-full h-14 rounded-xl bg-[#FF5C00] hover:bg-[#E05200] text-white font-black text-base inline-flex items-center justify-center gap-2 disabled:opacity-60">
            {busy || settingsLoading ? <Loader2 className="w-5 h-5 animate-spin" /> : <ShieldCheck className="w-5 h-5" />}
            {settingsLoading ? 'Borginstelling laden…' : busy ? 'Opslaan…' : 'Borg registreren'}
          </button>
          <button type="button" onClick={onClose} data-testid="kiosk-deposit-later"
            className="w-full h-11 rounded-xl bg-slate-100 text-slate-700 font-bold text-sm">Later — huurder wacht op borg</button>
        </div>
      )}
      {posOpen && PosPanel && (
        <PosPanel payload={{ deposit: true, tenant_id: tenant.id, amount: parseFloat(String(amount).replace(',', '.')), currency: cur }}
          terminalName={posTerminal?.name} onClose={() => setPosOpen(false)} onManual={() => { setPosOpen(false); setMethod('pin'); }}
          onPaid={(data) => { setPosOpen(false); setDone(data); onPaid?.(data); }} />
      )}
    </Shell>
  );
}
