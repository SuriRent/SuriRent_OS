import { useState, useEffect, useCallback, useRef } from 'react';
import { subscribeNfc } from '../../lib/nfc-bus';
import { useSearchParams } from 'react-router-dom';
import { AnimatePresence, motion } from 'framer-motion';
import { QRCodeSVG } from 'qrcode.react';
import {
  Lock, Loader2, LogOut, CreditCard, Wrench, User, Phone,
  CheckCircle2, ChevronRight, Calendar, ArrowLeft, Building2, Delete,
  Home as HomeIcon, Mail, Wallet, FileText,
  HelpCircle, Send, Check, ArrowRight, Banknote, Droplets, AlertCircle,
  QrCode, Smartphone, Clock as ClockIcon, Receipt, Hash, X, Printer,
  Landmark, FileUp, ChevronLeft, MapPin,
} from 'lucide-react';
import { api, formatError, fmtMoney, MONTHS_NL } from '../../lib/api';
import { isUnconfirmedPin, unconfirmedPinLabel } from '../../lib/pin-payment';
import { directRentIntent } from '../../lib/direct-rent-intent';
import KioskUni5PayPanel from '../../components/KioskUni5PayPanel';
import TenantPushToggle from '../../components/TenantPushToggle';
import { KioskReceiptImageButton } from '../../components/KioskReceiptImageButton';
import { playSuccessPing, playErrorBuzz, playSwoosh } from '../../lib/tap-sounds';
import {
  detectCompanySlug, fetchBranding, fetchBrandingByHost,
  readCachedBranding, applyBranding, resolveLogoUrl,
} from '../../lib/branding';
import { useHidePwaSplash } from '../../lib/use-hide-pwa-splash';
import useKeyboardOpen from '../../lib/use-keyboard-open';
import { startTenantLive, stopTenantLive } from '../../lib/tenant-live';

const TENANT_TOKEN_KEY = 'tenant_token';
const TENANT_KIOSK_COMPANY_KEY = 'tenant_kiosk_company_slug';
const PIN_LENGTH = 4;

const slideVariants = {
  enter: { opacity: 0, x: 60 },
  center: { opacity: 1, x: 0 },
  exit: { opacity: 0, x: -60 },
};

// =====================================================================
// PIN-pad — groot, branded, met haptische feedback
// =====================================================================
function PinPad({ value, onDigit, onBack, busy }) {
  const press = (d) => {
    if (busy || value.length >= PIN_LENGTH) return;
    try { if (navigator.vibrate) navigator.vibrate(10); } catch { /* ignore */ }
    onDigit(d);
  };
  const back = () => {
    if (busy) return;
    try { if (navigator.vibrate) navigator.vibrate(8); } catch { /* ignore */ }
    onBack();
  };
  // Layout afgestemd op de Kiosk-PIN look: 3-koloms grid, ruime gap,
  // visueel diepere knoppen door drop-shadow + active-translate. Werkt
  // van iPhone SE (320px) tot iPad Pro (1024px+) zonder horizontale scroll.
  return (
    <div className="grid grid-cols-3 gap-3 sm:gap-4 w-full max-w-[420px] mx-auto" data-testid="tk-pinpad">
      {[1, 2, 3, 4, 5, 6, 7, 8, 9].map((d) => (
        <button key={d} onClick={() => press(String(d))} disabled={busy}
          data-testid={`tk-key-${d}`}
          className="aspect-square rounded-3xl bg-white text-4xl sm:text-5xl font-black text-slate-900 shadow-[0_8px_0_rgba(0,0,0,0.08)] active:translate-y-[3px] active:shadow-[0_3px_0_rgba(0,0,0,0.08)] transition disabled:opacity-50">
          {d}
        </button>
      ))}
      <span />
      <button onClick={() => press('0')} disabled={busy} data-testid="tk-key-0"
        className="aspect-square rounded-3xl bg-white text-4xl sm:text-5xl font-black text-slate-900 shadow-[0_8px_0_rgba(0,0,0,0.08)] active:translate-y-[3px] active:shadow-[0_3px_0_rgba(0,0,0,0.08)] transition disabled:opacity-50">
        0
      </button>
      <button onClick={back} disabled={busy} data-testid="tk-key-back"
        className="aspect-square rounded-3xl bg-white/90 text-slate-600 shadow-[0_8px_0_rgba(0,0,0,0.08)] active:translate-y-[3px] active:shadow-[0_3px_0_rgba(0,0,0,0.08)] transition flex items-center justify-center disabled:opacity-50">
        <Delete className="w-8 h-8 sm:w-9 sm:h-9" />
      </button>
    </div>
  );
}

function PinDots({ value, error }) {
  return (
    <div className="flex items-center gap-3 sm:gap-4" data-testid="tk-pin-dots">
      {Array.from({ length: PIN_LENGTH }).map((_, i) => {
        const filled = i < value.length;
        return (
          <motion.span
            key={i}
            animate={{
              scale: filled ? 1.0 : 0.9,
              backgroundColor: error
                ? '#dc2626'
                : filled ? '#0f172a' : '#ffffff',
              borderColor: error ? '#fecaca' : '#ffffff',
            }}
            transition={{ duration: 0.15 }}
            className="w-5 h-5 sm:w-6 sm:h-6 rounded-full border-[3px] shadow-[0_4px_10px_rgba(0,0,0,0.18)]"
            style={{ borderColor: '#ffffff' }}
          />
        );
      })}
    </div>
  );
}

// =====================================================================
// SETUP-PIN view — eerste-keer flow via persoonlijke huurder-QR (?t=).
// Huurder kiest zelf een 4-cijferige PIN (2x bevestigen) en wordt direct
// ingelogd. Werkt alleen 1× per huurder (backend weigert bij bestaande PIN).
// =====================================================================
function SetupPinView({ branding, tenantSetup, onSetupComplete }) {
  const [step, setStep] = useState('choose');  // 'choose' | 'confirm'
  const [pin, setPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const currentValue = step === 'choose' ? pin : confirmPin;
  const setCurrentValue = step === 'choose' ? setPin : setConfirmPin;

  const onDigit = (d) => {
    setError('');
    setCurrentValue((p) => (p.length >= PIN_LENGTH ? p : p + d));
  };
  const onBack = () => setCurrentValue((p) => p.slice(0, -1));

  // Bij choose-step → na 4 cijfers automatisch naar confirm.
  useEffect(() => {
    if (step === 'choose' && pin.length === PIN_LENGTH) {
      setTimeout(() => setStep('confirm'), 200);
    }
  }, [pin, step]);

  // Bij confirm-step → na 4 cijfers verificatie.
  useEffect(() => {
    if (step !== 'confirm' || confirmPin.length !== PIN_LENGTH) return;
    if (confirmPin !== pin) {
      setError('PIN komt niet overeen. Probeer opnieuw.');
      setTimeout(() => { setPin(''); setConfirmPin(''); setStep('choose'); }, 700);
      return;
    }
    // Match — verstuur naar backend
    let cancelled = false;
    (async () => {
      setBusy(true); setError('');
      try {
        const { data } = await api.post('/tenant-portal/setup-pin', {
          tenant_id: tenantSetup.tenant_id, pin,
        });
        if (cancelled) return;
        localStorage.setItem(TENANT_TOKEN_KEY, data.token);
        onSetupComplete();
      } catch (e) {
        if (cancelled) return;
        setError(formatError(e) || 'Kon PIN niet instellen — probeer opnieuw');
        setTimeout(() => { setPin(''); setConfirmPin(''); setStep('choose'); }, 1200);
      } finally {
        if (!cancelled) setBusy(false);
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line
  }, [confirmPin, step]);

  const welcome = tenantSetup.firstName ? `Welkom, ${tenantSetup.firstName}!` : 'Welkom!';
  const title = step === 'choose'
    ? 'Kies uw 4-cijferige PIN'
    : 'Bevestig uw PIN';
  const subtitle = step === 'choose'
    ? 'Dit wordt uw persoonlijke toegangscode tot uw portaal.'
    : 'Voer dezelfde 4 cijfers nogmaals in.';

  return (
    <div className="min-h-full w-full flex flex-col items-center justify-center px-5 py-8" data-testid="tk-setup">
      <motion.div
        initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.35 }}
        className="w-full max-w-md flex flex-col items-center text-center">
        <div className="w-20 h-20 sm:w-24 sm:h-24 rounded-3xl bg-white/95 shadow-2xl flex items-center justify-center p-3 mb-5">
          {branding?.logo_url ? (
            <img loading="lazy" src={resolveLogoUrl(branding.logo_url)} alt="logo" className="w-full h-full object-contain" />
          ) : (
            <HomeIcon className="w-10 h-10 text-[color:var(--brand-primary,#FF5C00)]" strokeWidth={2.4} />
          )}
        </div>
        <p className="text-[11px] font-black uppercase tracking-[0.28em] text-white/80 mb-1">
          Eerste keer inloggen
        </p>
        <h1 className="text-3xl sm:text-4xl font-black text-white tracking-tight mb-1" data-testid="tk-setup-welcome">
          {welcome}
        </h1>
        <p className="text-base font-bold text-white mt-2">{title}</p>
        <p className="text-xs text-white/85 mt-1 max-w-xs">{subtitle}</p>
        <motion.div
          animate={error ? { x: [-8, 8, -6, 6, -3, 3, 0] } : { x: 0 }}
          transition={{ duration: 0.4 }}
          className="mt-7 mb-3">
          <PinDots value={currentValue} error={!!error} />
        </motion.div>
        {error && (
          <p className="text-xs font-bold text-white/95 bg-red-500/30 px-3 py-1 rounded-full mb-4"
            data-testid="tk-setup-error">{error}</p>
        )}
        <div className="mt-2">
          <PinPad value={currentValue} onDigit={onDigit} onBack={onBack} busy={busy} />
        </div>
        {busy && (
          <div className="mt-4 flex items-center gap-2 text-white/90 text-sm">
            <Loader2 className="w-4 h-4 animate-spin" /> PIN instellen…
          </div>
        )}
        {step === 'confirm' && !busy && (
          <button onClick={() => { setConfirmPin(''); setPin(''); setStep('choose'); setError(''); }}
            className="mt-5 text-sm font-bold text-white/80 hover:text-white underline"
            data-testid="tk-setup-restart">
            Andere PIN kiezen
          </button>
        )}
      </motion.div>
    </div>
  );
}


// =====================================================================
// LOGIN view — NFC of 4-cijferige PIN.
// Werkt via 3 input-bronnen:
//   1. Web NFC API (Android Chrome) — built-in NFC chip via NDEFReader
//   2. USB HID NFC-lezer (keyboard emulation) — rapid burst + Enter
//   3. URL-tag `?nfc=<UID>` (iOS Safari + universele fallback)
// Onbekende kaart → duidelijke melding "vraag de beheerder om te koppelen".
// =====================================================================
function LoginView({ branding, onLoggedIn, prefill, mode = 'pin' }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [hint, setHint] = useState('');
  const [lastUid, setLastUid] = useState('');
  const [pin, setPin] = useState('');
  const [tenants, setTenants] = useState(null);
  const [selected, setSelected] = useState(null);
  const [showForgot, setShowForgot] = useState(false);
  useEffect(() => { setPin(''); setSelected(null); setError(''); setHint(''); }, [mode]);
  // refs voor handleScan deps zonder rerender storm
  const busyRef = useRef(false);

  const handleScan = useCallback(async (rawUid) => {
    if (busyRef.current) return;
    const uid = String(rawUid || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (uid.length < 4) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    setHint('');
    setLastUid(uid);
    try {
      const payload = { card_id: uid };
      if (branding?.id) payload.company_id = branding.id;
      else if (branding?.slug) payload.company_slug = branding.slug;
      else throw new Error('Geen bedrijfscontext gevonden — open de Huurder Kiosk via de QR-code.');
      const { data } = await api.post('/tenant-portal/nfc-login', payload);
      localStorage.setItem(TENANT_TOKEN_KEY, data.token);
      try { playSuccessPing(); } catch { /* noop */ }
      onLoggedIn();
    } catch (e) {
      try { playErrorBuzz(); } catch { /* noop */ }
      if (e?.response?.status === 404) {
        setError('Deze NFC-tag is onbekend');
        setHint('De tag is niet aan een huurder gekoppeld. Vraag de beheerder of medewerker om hem te koppelen.');
      } else {
        setError(formatError(e) || 'Inloggen met NFC mislukt');
        setHint('Probeer het opnieuw.');
      }
      // Reset busy zodat de huurder direct opnieuw kan tikken
      setTimeout(() => { busyRef.current = false; }, 500);
    } finally {
      setBusy(false);
    }
  }, [branding?.id, branding?.slug, onLoggedIn]);

  const submitPin = useCallback(async (code) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    setHint('');
    try {
      const payload = { pin: code, tenant_id: selected?.id };
      if (branding?.id) payload.company_id = branding.id;
      else if (branding?.slug) payload.company_slug = branding.slug;
      else throw new Error('Geen bedrijfscontext gevonden — open de Huurder Kiosk via de QR-code.');
      const { data } = await api.post('/tenant-portal/pin-login', payload);
      localStorage.setItem(TENANT_TOKEN_KEY, data.token);
      try { playSuccessPing(); } catch { /* noop */ }
      onLoggedIn();
    } catch (e) {
      try { playErrorBuzz(); } catch { /* noop */ }
      setError(e?.response?.status === 401 ? 'Onjuiste PIN' : (formatError(e) || 'Inloggen met PIN mislukt'));
      setTimeout(() => setPin(''), 700);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [branding?.id, branding?.slug, onLoggedIn, selected?.id]);

  useEffect(() => {
    if (!branding?.id && !branding?.slug) return;
    let cancelled = false;
    const params = branding.id ? { company_id: branding.id } : { company_slug: branding.slug };
    api.get('/tenant-portal/directory', { params })
      .then(({ data }) => { if (!cancelled) setTenants(data?.tenants || []); })
      .catch(() => { if (!cancelled) setTenants([]); });
    return () => { cancelled = true; };
  }, [branding?.id, branding?.slug]);

  useEffect(() => {
    if (mode === 'pin' && selected && pin.length === PIN_LENGTH) submitPin(pin);
  }, [mode, selected, pin, submitPin]);

  // === URL-tag NFC (iOS Safari + universele fallback) ===
  // Een NFC-tag geprogrammeerd met `https://<host>/kiosk/huurder?nfc=<UID>`
  // opent automatisch in Safari/Chrome. Wij detecteren `?nfc=` en doen
  // direct een login-poging. URL wordt schoongemaakt na lezen.
  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const nfc = params.get('nfc');
      if (nfc && nfc.length >= 4) {
        handleScan(nfc);
        params.delete('nfc');
        const qs = params.toString();
        const clean = window.location.pathname + (qs ? `?${qs}` : '') + window.location.hash;
        window.history.replaceState(null, '', clean);
      }
    } catch { /* ignore */ }
  }, [handleScan]);

  // === Android-app (APK): bestaand NFC-systeem geeft de tag-ID door ===
  useEffect(() => subscribeNfc(handleScan), [handleScan]);

  // === Web NFC (Android Chrome) ===
  useEffect(() => {
    if (typeof window === 'undefined' || !('NDEFReader' in window)) return undefined;
    let reader = null;
    let abort = null;
    (async () => {
      try {
        reader = new window.NDEFReader();
        abort = new AbortController();
        await reader.scan({ signal: abort.signal });
        reader.addEventListener('reading', (ev) => {
          const raw = ev?.serialNumber || '';
          const uid = String(raw).toUpperCase().replace(/[^A-Z0-9]/g, '');
          if (uid.length >= 4) handleScan(uid);
        });
      } catch (err) {
        if (err?.name !== 'AbortError') {
          // Permission denied / niet gevraagd — niet kritiek, HID + URL werken nog.
          console.warn('Web NFC niet beschikbaar:', err?.message || err);
        }
      }
    })();
    return () => { try { abort?.abort(); } catch { /* noop */ } };
  }, [handleScan]);

  // === USB HID NFC-lezer (keyboard emulation) ===
  // Detecteert rapid burst (<120ms gap, ≥4 alfanumeriek chars) + Enter.
  useEffect(() => {
    let buffer = '';
    let lastTs = 0;
    let timer = null;
    const onKey = (e) => {
      const tag = (e.target?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || e.target?.isContentEditable) return;
      const now = Date.now();
      const gap = now - lastTs;
      lastTs = now;
      if (gap > 120 && buffer.length > 0) buffer = '';
      if (e.key === 'Enter') {
        const candidate = buffer.trim();
        buffer = '';
        if (candidate.length >= 4) handleScan(candidate);
        return;
      }
      if (e.key.length === 1 && /[A-Za-z0-9]/.test(e.key)) {
        buffer += e.key;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => { buffer = ''; }, 800);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      if (timer) clearTimeout(timer);
    };
  }, [handleScan]);

  const welcome = prefill?.firstName
    ? `Welkom ${prefill.firstName}`
    : (branding?.app_name || branding?.name || 'Huurder Kiosk');

  const hasWebNfc = typeof window !== 'undefined' && 'NDEFReader' in window;

  if (mode === 'pin') {
    const list = tenants || [];
    const closeModal = () => { setSelected(null); setPin(''); setError(''); };
    return (
      <div className="min-h-full w-full flex flex-col" data-testid="tk-login">
        <div className="flex-1 px-3 sm:px-5 pt-4 pb-6" data-testid="tk-tenant-list">
          {tenants === null ? (
            <Loader2 className="w-10 h-10 animate-spin text-white mx-auto mt-16" />
          ) : !list.length ? (
            <p className="text-center text-white/90 font-bold py-16" data-testid="tk-tenant-empty">
              {tenants.length ? 'Geen huurder gevonden' : 'Nog geen huurders met PIN. Vraag de beheerder om een PIN in te stellen.'}
            </p>
          ) : (
            <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3 sm:gap-5">
              {list.map((t) => (
                <button key={t.id} onClick={() => { setSelected(t); setPin(''); setError(''); }}
                  data-testid={`tk-tenant-${t.id}`}
                  className="flex flex-col items-center gap-1 px-3 py-6 rounded-3xl bg-white shadow-lg active:scale-[0.98] transition">
                  <span className="w-24 h-24 sm:w-28 sm:h-28 rounded-full bg-orange-50 border-4 border-white shadow flex items-center justify-center overflow-hidden mb-2">
                    <Building2 className="w-10 h-10 text-[#FF5C00]" />
                  </span>
                  <span className="font-black text-2xl sm:text-3xl text-slate-900 uppercase tracking-tight">{t.apartment || '—'}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        <AnimatePresence>
          {selected && (
            <motion.div key="pin-modal" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
              className="fixed inset-0 z-50 bg-black/40 backdrop-blur-md flex items-center justify-center p-4 overflow-y-auto"
              onClick={closeModal} data-testid="tk-pin-modal">
              <motion.div initial={{ scale: 0.94, y: 12 }} animate={{ scale: 1, y: 0 }} exit={{ scale: 0.94, opacity: 0 }}
                onClick={(e) => e.stopPropagation()}
                className="relative w-full max-w-sm my-auto rounded-3xl bg-[#FF5C00] p-5 shadow-2xl flex flex-col items-center gap-3">
                <button onClick={closeModal} aria-label="Sluiten" data-testid="tk-pin-close"
                  className="absolute top-3 right-3 w-9 h-9 rounded-full bg-white/20 hover:bg-white/30 text-white flex items-center justify-center">
                  <X className="w-5 h-5" />
                </button>
                <span className="w-20 h-20 rounded-full bg-white border-4 border-white shadow flex items-center justify-center overflow-hidden">
                  <Building2 className="w-9 h-9 text-[#FF5C00]" />
                </span>
                <div className="text-center text-white" data-testid="tk-selected-tenant">
                  <p className="font-black text-2xl uppercase leading-tight">{selected.apartment || '—'}</p>
                </div>
                <p className="text-sm font-bold text-white/90">Voer uw PIN in</p>
                <PinDots value={pin} error={!!error} />
                {error && <p className="text-sm font-bold text-white bg-red-600/60 px-4 py-1.5 rounded-full" data-testid="tk-pin-error">{error}</p>}
                <div className="w-full max-w-[260px]">
                  <PinPad value={pin} busy={busy}
                    onDigit={(d) => { setError(''); setPin((p) => (p.length >= PIN_LENGTH ? p : p + d)); }}
                    onBack={() => setPin((p) => p.slice(0, -1))} />
                </div>
                <button onClick={() => setShowForgot(true)} data-testid="tk-forgot-link"
                  className="text-xs font-bold text-white/85 hover:text-white underline underline-offset-4">
                  PIN vergeten?
                </button>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>
        {showForgot && <ForgotPinSheet branding={branding} onClose={() => setShowForgot(false)} />}
      </div>
    );
  }

  return (
    <div className="min-h-full w-full flex flex-col items-center justify-start sm:justify-center px-5 py-6 overflow-y-auto"
      data-testid="tk-login">
      <motion.div
        initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.35 }}
        className="w-full flex flex-col items-center text-center max-w-md">
        {/* Logo */}
        <div className="w-20 h-20 sm:w-24 sm:h-24 rounded-3xl bg-white/95 shadow-2xl flex items-center justify-center p-3 mb-5">
          {branding?.logo_url ? (
            <img loading="lazy" src={resolveLogoUrl(branding.logo_url)} alt="logo"
              className="w-full h-full object-contain" />
          ) : (
            <HomeIcon className="w-10 h-10 text-[color:var(--brand-primary,#FF5C00)]" strokeWidth={2.4} />
          )}
        </div>
        <p className="text-[11px] font-black uppercase tracking-[0.28em] text-white/80 mb-1">
          Huurder Kiosk
        </p>
        <h1 className="text-3xl sm:text-4xl font-black text-white tracking-tight" data-testid="tk-welcome">
          {welcome}
        </h1>
        <p className="text-sm text-white/85 mt-2 max-w-xs">
          {branding?.tagline || 'Tik uw NFC-kaart om in te loggen'}
        </p>

        <div className="relative mt-10 mb-4" data-testid="tk-nfc-tap-zone">
          {/* Pulserende ringen — visueel signaal dat de scanner ACTIEF luistert */}
          {!busy && !error && (
            <>
              <span aria-hidden className="absolute inset-0 rounded-full bg-white/20 animate-ping" style={{ animationDuration: '2.2s' }} />
              <span aria-hidden className="absolute inset-2 rounded-full bg-white/15 animate-ping" style={{ animationDuration: '2.6s', animationDelay: '0.4s' }} />
            </>
          )}
          <motion.div
            animate={error ? { x: [-8, 8, -6, 6, -3, 3, 0] } : busy ? { scale: [1, 1.05, 1] } : { scale: 1 }}
            transition={error ? { duration: 0.4 } : busy ? { duration: 1.0, repeat: Infinity } : { duration: 0.2 }}
            className={`relative w-44 h-44 sm:w-52 sm:h-52 rounded-full flex items-center justify-center shadow-[0_20px_50px_-10px_rgba(0,0,0,0.45)] ${
              error
                ? 'bg-gradient-to-br from-red-500 to-red-700'
                : busy
                ? 'bg-gradient-to-br from-emerald-400 to-emerald-600'
                : 'bg-white'
            }`}
          >
            {busy ? (
              <Loader2 className={`w-20 h-20 sm:w-24 sm:h-24 ${error ? 'text-white' : 'text-white'} animate-spin`} />
            ) : error ? (
              <AlertCircle className="w-20 h-20 sm:w-24 sm:h-24 text-white" strokeWidth={2.2} />
            ) : (
              <Smartphone className="w-20 h-20 sm:w-24 sm:h-24 text-[color:var(--brand-primary,#FF5C00)]" strokeWidth={2} />
            )}
          </motion.div>
        </div>

        {/* STATUS */}
        {busy && (
          <p className="text-sm font-bold text-white/95 mt-1" data-testid="tk-nfc-busy">
            Kaart gelezen — bezig met inloggen…
          </p>
        )}
        {!busy && error && (
          <div className="mt-1 max-w-xs" data-testid="tk-nfc-error">
            <p className="text-sm font-bold text-white bg-red-500/40 px-4 py-2 rounded-full inline-block">
              {error}
            </p>
            {hint && <p className="text-xs text-white/85 mt-2">{hint}</p>}
            {lastUid && <p className="text-[10px] font-mono text-white/60 mt-2">UID: {lastUid}</p>}
          </div>
        )}
        {!busy && !error && (
          <p className="text-sm font-bold text-white/90 mt-1" data-testid="tk-nfc-idle">
            Houd uw kaart of telefoon tegen de scanner
          </p>
        )}
      </motion.div>
    </div>
  );
}

// =====================================================================
// FORGOT PIN — bottom sheet om email/telefoonnr in te vullen.
// Backend stuurt PIN per Email + WhatsApp/SMS.
// =====================================================================
function ForgotPinSheet({ branding, onClose, onSent }) {
  const [identifier, setIdentifier] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState(null); // { via: ['email','whatsapp'] }

  // Subtle swoosh when sheet appears
  useEffect(() => { playSwoosh(); }, []);

  const submit = async (e) => {
    e?.preventDefault?.();
    const value = identifier.trim();
    if (!value) { setError('Vul uw email of telefoon in'); return; }
    setBusy(true); setError('');
    try {
      const payload = { identifier: value };
      if (branding?.id) payload.company_id = branding.id;
      else if (branding?.slug) payload.company_slug = branding.slug;
      const { data } = await api.post('/tenant-portal/forgot-pin', payload);
      setSent({ via: data?.via || [] });
      onSent?.();
    } catch (err) {
      setError(formatError(err, 'Verzenden mislukt. Probeer opnieuw of bel de receptie.'));
    } finally { setBusy(false); }
  };

  return (
    <div className="fixed inset-0 z-[120] bg-black/50 backdrop-blur-sm flex items-end sm:items-center justify-center"
      data-testid="tk-forgot-sheet" onClick={onClose}>
      <motion.div
        initial={{ y: 400, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: 400 }}
        transition={{ type: 'spring', damping: 28, stiffness: 280 }}
        onClick={(e) => e.stopPropagation()}
        className="w-full sm:max-w-md bg-white rounded-t-3xl sm:rounded-3xl p-6 shadow-2xl"
        style={{ paddingBottom: 'max(env(safe-area-inset-bottom, 24px), 24px)' }}>
        <div className="w-12 h-1.5 bg-slate-300 rounded-full mx-auto mb-4 sm:hidden" />
        {!sent ? (
          <>
            <div className="flex items-start gap-3 mb-4">
              <div className="w-10 h-10 rounded-xl bg-orange-100 text-[#FF5C00] flex items-center justify-center shrink-0">
                <HelpCircle className="w-5 h-5" />
              </div>
              <div className="flex-1">
                <h2 className="text-lg font-black text-slate-900">PIN vergeten?</h2>
                <p className="text-sm text-slate-500 mt-0.5">
                  Vul uw email of telefoonnummer in. We sturen u direct een nieuwe PIN.
                </p>
              </div>
            </div>
            <form onSubmit={submit} className="space-y-3">
              <input value={identifier} onChange={(e) => setIdentifier(e.target.value)}
                autoFocus inputMode="email"
                placeholder="email@voorbeeld.com of +597 8123456"
                data-testid="tk-forgot-identifier"
                className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl text-slate-900 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-[#FF5C00] text-sm" />
              {error && (
                <p className="text-xs text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2" data-testid="tk-forgot-error">{error}</p>
              )}
              <div className="flex gap-2 pt-1">
                <button type="button" onClick={onClose} disabled={busy}
                  className="flex-1 px-4 py-3 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded-xl text-sm">
                  Annuleren
                </button>
                <button type="submit" disabled={busy}
                  data-testid="tk-forgot-submit"
                  className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-3 bg-[#FF5C00] hover:bg-[#E05200] text-white font-bold rounded-xl text-sm disabled:opacity-50">
                  {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                  Verstuur PIN
                </button>
              </div>
            </form>
          </>
        ) : (
          <div className="text-center py-2" data-testid="tk-forgot-success">
            <div className="w-14 h-14 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center mx-auto mb-3">
              <Check className="w-7 h-7" strokeWidth={3} />
            </div>
            <h2 className="text-lg font-black text-slate-900 mb-1">Verstuurd!</h2>
            <p className="text-sm text-slate-500 mb-4">
              {sent.via.length === 0
                ? 'We controleren uw gegevens. Komt er geen bericht binnen 2 minuten? Neem contact op met de receptie.'
                : `Uw nieuwe PIN is verstuurd via ${sent.via.map((v) => v === 'email' ? 'Email' : v === 'whatsapp' ? 'WhatsApp' : 'SMS').join(' + ')}.`}
            </p>
            <button onClick={onClose} data-testid="tk-forgot-close"
              className="px-6 py-3 bg-[#FF5C00] hover:bg-[#E05200] text-white font-bold rounded-xl text-sm">
              Sluiten en PIN intikken
            </button>
          </div>
        )}
      </motion.div>
    </div>
  );
}

// =====================================================================
// DASHBOARD — kiosk-look: financieel overzicht links, grote actie rechts
// =====================================================================
function duePeriodsLabel(periods) {
  if (!periods?.length) return '';
  const lbl = (p) => `${MONTHS_NL[p.month - 1]} ${p.year}`;
  const a = periods[0]; const b = periods[periods.length - 1];
  return periods.length === 1 ? lbl(a) : `${lbl(a)} – ${lbl(b)}`;
}

function DashboardView({ overview, onAction, onHistory }) {
  const tenant = overview?.tenant;
  const apartment = overview?.apartment;
  const balance = overview?.balance || {};
  // Betaalstatus uitsluitend uit de facturen (total_due/is_paid), nooit uit balance.balance.
  const openRent = Math.max(0, Number(overview?.total_due || 0));
  const totalDue = openRent;
  const cur = (balance.currency || apartment?.currency || 'SRD').toUpperCase();
  const hasBalance = overview?.is_paid != null ? !overview.is_paid : totalDue > 0;
  // Boetes — alleen tonen wanneer backend `fines_total > 0` meegeeft (admin
  // heeft "Automatische boetes" aangezet). Anders verbergen.
  const finesTotal = Number(overview?.fines_total || 0);

  const items = [
    { key: 'rent', label: 'Maandhuur', value: apartment?.rent_amount || 0, icon: HomeIcon, muted: false },
    ...(openRent > 0 ? [{
      key: 'open', label: 'Openstaande huur', value: openRent, icon: Wallet, highlight: true,
      sub: duePeriodsLabel(overview?.due_periods)
        || (balance.next_period ? `${MONTHS_NL[balance.next_period.month - 1]} ${balance.next_period.year}` : ''),
    }] : []),
    { key: 'svc', label: 'Servicekosten', value: 0, icon: Droplets, muted: true },
    // Boetes — alleen zichtbaar wanneer admin "Automatische boetes" heeft
    // ingeschakeld in Facturen-automatisering én de huurder achterstallige
    // facturen heeft die een boete triggeren.
    ...(finesTotal > 0 ? [{
      key: 'fines', label: 'Boetes', value: finesTotal, icon: AlertCircle, muted: true,
    }] : []),
  ];

  return (
    <div className="w-full flex flex-col md:h-full" data-testid="tk-dashboard"
      style={{ padding: '1.5vh 1.5vw 0', minHeight: '100%' }}>
      <div className="flex items-center justify-between flex-wrap gap-2 px-1 sm:px-2 py-2">
        <div className="text-white">
          <p className="text-xs sm:text-sm font-bold">{tenant?.name}</p>
          {apartment && <p className="text-[10px] sm:text-xs opacity-75">Appt. {apartment.number}{apartment.address ? ' · ' + apartment.address : ''}</p>}
        </div>
        <p className="text-xs sm:text-sm font-semibold text-white/90 hidden sm:block">Welkom — kies een actie</p>
      </div>

      {/* Op desktop: flex-1 fill. Op mobile: natuurlijke hoogte zodat de
          twee panels achter elkaar stapelen zonder de secundaire tegels te
          overlappen. */}
      <div className="md:flex-1 md:min-h-0 flex flex-col md:flex-row gap-2 sm:gap-3 pb-3">
        {/* LEFT — Financieel overzicht (kiosk-style) */}
        <div className="bg-white rounded-3xl shadow-lg flex-none md:flex-[3] flex flex-col p-4 sm:p-6 min-w-0">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-lg sm:text-2xl font-black text-slate-900">Financieel overzicht</h3>
          </div>
          <div className="flex-1 divide-y divide-slate-100">
            {items.map((it) => {
              const Icon = it.icon;
              const klass = it.highlight ? 'text-orange-600' : it.muted ? 'text-slate-400' : 'text-slate-900';
              return (
                <div key={it.key} className={`flex items-center justify-between py-1.5 sm:py-2.5 px-1 ${klass}`}
                  data-testid={`tk-fin-${it.key}`}>
                  <div className="flex items-center gap-2 sm:gap-2.5 min-w-0">
                    <div className={`w-6 h-6 sm:w-7 sm:h-7 rounded-lg flex items-center justify-center ${
                      it.highlight ? 'bg-orange-100 text-orange-500'
                        : it.muted ? 'bg-slate-50 text-slate-300'
                        : 'bg-slate-100 text-slate-500'
                    }`}>
                      <Icon className="w-3.5 h-3.5" />
                    </div>
                    <div className="min-w-0">
                      <p className={`text-xs sm:text-sm ${it.highlight ? 'font-extrabold' : 'font-semibold'}`}>{it.label}</p>
                      {it.sub && <p className="text-[10px] mt-0.5">{it.sub}</p>}
                    </div>
                  </div>
                  <p className={`font-bold text-xs sm:text-base ${it.highlight ? 'font-extrabold' : ''}`}>
                    {fmtMoney(it.value, cur)}
                  </p>
                </div>
              );
            })}
          </div>
          <div className="border-t-2 border-slate-200 mt-2 pt-2 row-label-value">
            <p className="font-bold text-slate-900 text-sm sm:text-base">Totaal openstaand</p>
            <p className="text-lg sm:text-xl font-extrabold text-slate-900" data-testid="tk-total-due">
              {fmtMoney(totalDue, cur)}
            </p>
          </div>
        </div>

        {/* RIGHT — Te betalen + Volgende + Geschiedenis (kiosk-style) */}
        <div className="bg-white rounded-3xl shadow-lg flex-none md:flex-[2] flex flex-col items-center justify-center text-center p-4 sm:p-8 md:min-h-[260px]">
          <div className={`w-10 h-10 sm:w-16 sm:h-16 rounded-2xl flex items-center justify-center mb-1.5 sm:mb-3 ${
            hasBalance ? 'bg-orange-100' : 'bg-emerald-100'
          }`}>
            {hasBalance
              ? <Wallet className="w-5 h-5 sm:w-9 sm:h-9 text-orange-500" />
              : <CheckCircle2 className="w-5 h-5 sm:w-9 sm:h-9 text-emerald-500" />}
          </div>
          <p className="text-[10px] sm:text-sm font-bold uppercase tracking-widest text-slate-400">
            {hasBalance ? 'Te betalen' : 'Saldo'}
          </p>
          <p className={`text-2xl sm:text-5xl font-extrabold tracking-tight mt-0.5 sm:mt-1 mb-0.5 sm:mb-1 ${
            hasBalance ? 'text-slate-900' : 'text-emerald-600'
          }`} data-testid="tk-balance">{fmtMoney(totalDue, cur)}</p>
          <p className="text-[11px] sm:text-sm text-slate-500 mb-3 sm:mb-5">
            {hasBalance ? 'U heeft een openstaand bedrag.' : 'U bent volledig bij. Bedankt!'}
          </p>
          <button onClick={() => onAction('pay')} data-testid="tk-tile-pay"
            className="w-full max-w-xs bg-[#FF6B1A] hover:bg-[#F26A12] text-white text-base sm:text-xl font-black rounded-2xl flex items-center justify-center gap-2 transition py-3 sm:py-4 active:scale-[0.98] shadow-md">
            Volgende <ArrowRight className="w-4 h-4 sm:w-5 sm:h-5" />
          </button>
          <button onClick={onHistory} data-testid="tk-tile-history"
            className="mt-1.5 sm:mt-2 w-full max-w-xs bg-slate-50 hover:bg-slate-100 text-slate-700 font-bold rounded-xl flex items-center justify-center gap-2 py-2 sm:py-2.5 text-xs sm:text-sm">
            <ClockIcon className="w-3.5 h-3.5 sm:w-4 sm:h-4" /> Betalingsgeschiedenis
          </button>
          <TenantPushToggle />
        </div>
      </div>
    </div>
  );
}

function SecondaryTile({ icon: Icon, label, accent, onClick, testId }) {
  return (
    <motion.button
      whileTap={{ scale: 0.97 }}
      onClick={onClick} data-testid={testId}
      className="bg-white rounded-2xl py-1.5 sm:py-3 shadow-md flex flex-col items-center gap-1 sm:gap-1.5 active:shadow-sm transition">
      <div className={`w-7 h-7 sm:w-10 sm:h-10 rounded-xl ${accent} flex items-center justify-center`}>
        <Icon className="w-3.5 h-3.5 sm:w-5 sm:h-5" strokeWidth={2.4} />
      </div>
      <span className="text-[10px] sm:text-sm font-bold text-slate-900 text-center leading-tight">{label}</span>
    </motion.button>
  );
}

// =====================================================================
// PAY SELECT — checklist + custom keypad (kiosk-stijl)
// =====================================================================
export function TenantPaySelect({ overview, onBack, onConfirm }) {
  const { tenant, apartment: apt, balance } = overview;
  const defaultCurrency = (balance.currency || apt?.currency || 'SRD').toUpperCase();
  const openRent = Math.max(0, Number(overview?.total_due || 0));
  const totalDue = openRent;
  const [selected, setSelected] = useState(new Set());
  const [custom, setCustom] = useState('');
  const [showMobileKeypad, setShowMobileKeypad] = useState(false);
  const [invoices, setInvoices] = useState([]);
  const [planInstallments, setPlanInstallments] = useState([]);
  const [loadingItems, setLoadingItems] = useState(true);
  const [itemsError, setItemsError] = useState('');
  const loadVersion = useRef(0);
  const loadItems = useCallback(async () => {
      const version = ++loadVersion.current;
      setLoadingItems(true);
      setSelected(new Set());
      try {
        const [invoiceResult, planResult] = await Promise.all([
          api.get('/tenant-portal/invoices'), api.get('/tenant-portal/payment-plans'),
        ]);
        if (version !== loadVersion.current) return;
        const open = (invoiceResult.data || [])
          .filter((inv) => !inv.archived && !['paid', 'cancelled', 'archived', 'void'].includes((inv.status || '').toLowerCase())
            && Number(inv.remaining_amount ?? inv.amount) > 0)
          .sort((a, b) => (a.period_year - b.period_year) || (a.period_month - b.period_month));
        const out = [];
        for (const p of planResult.data || []) {
          for (const inst of p.installments || []) {
            if (inst.status !== 'pending') continue;
            out.push({
              planId: p.id,
              currency: (p.currency || defaultCurrency).toUpperCase(),
              invoiceIds: p.invoice_ids || [],
              seq: inst.sequence,
              due_date: inst.due_date,
              amount: Number(inst.amount || 0),
            });
          }
        }
        out.sort((a, b) => (a.due_date || '').localeCompare(b.due_date || ''));
        setInvoices(open);
        setPlanInstallments(out);
        setItemsError('');
      } catch (e) {
        if (version === loadVersion.current) setItemsError(formatError(e, 'Facturen konden niet worden geladen.'));
      } finally {
        if (version === loadVersion.current) setLoadingItems(false);
      }
  }, [defaultCurrency]);
  useEffect(() => { loadItems(); }, [loadItems]);
  useEffect(() => {
    window.addEventListener('surirent:tenant-live-change', loadItems);
    return () => window.removeEventListener('surirent:tenant-live-change', loadItems);
  }, [loadItems]);
  const invoiceKey = (inv) => `invoice:${inv.id}`;
  const planItemKey = (it) => `plan:${it.planId}:${it.seq}`;
  const invoiceItems = invoices.map((inv) => ({
    key: invoiceKey(inv), invoice: inv, amount: Number(inv.remaining_amount ?? inv.amount),
    currency: (inv.currency || defaultCurrency).toUpperCase(),
  }));
  const planItems = planInstallments.map((it) => ({ ...it, key: planItemKey(it) }));
  const availableItems = [...invoiceItems, ...planItems];
  const selectedItems = availableItems.filter((item) => selected.has(item.key));
  const cur = selectedItems[0]?.currency
    || (availableItems.some((item) => item.currency === defaultCurrency) ? defaultCurrency : availableItems[0]?.currency)
    || defaultCurrency;
  const fmt = (v) => fmtMoney(v, cur);
  const toggle = (item) => {
    setSelected((previous) => {
      let next = new Set(previous);
      if (next.has(item.key)) {
        next.delete(item.key);
        return next;
      }
      if (selectedItems.length && item.currency !== cur) next = new Set();
      if (item.invoice) {
        planItems.forEach((plan) => next.delete(plan.key));
      } else {
        next = new Set();
      }
      next.add(item.key);
      return next;
    });
    setCustom('');
  };
  const selectableAllItems = invoiceItems.filter((item) => item.currency === cur);
  const allSelected = selectableAllItems.length > 0
    && selectableAllItems.every((item) => selected.has(item.key))
    && selectedItems.length === selectableAllItems.length;
  const selectAll = () => {
    if (allSelected) setSelected(new Set());
    else setSelected(new Set(selectableAllItems.map((item) => item.key)));
    setCustom('');
  };
  const selectedPlanItems = selectedItems.filter((item) => !item.invoice);
  const selectedInvoices = selectedItems.filter((item) => item.invoice);
  const selectedTotal = Math.round(selectedItems.reduce((sum, item) => sum + item.amount, 0) * 100) / 100;
  const hasCustom = custom && parseFloat(custom) > 0;
  const activeAmount = hasCustom ? parseFloat(custom) : selectedTotal;
  const canProceed = activeAmount > 0 && !loadingItems && !itemsError;

  const buildDescription = () => {
    const labels = [];
    if (selectedInvoices.length) labels.push(`${selectedInvoices.length} factuur${selectedInvoices.length === 1 ? '' : 'en'}`);
    if (selectedPlanItems.length > 0) {
      labels.push(`Regeling (${selectedPlanItems.length}× termijn)`);
    }
    return labels.join(' + ');
  };

  const press = (k) => {
    if (k === 'DEL') setCustom((c) => c.slice(0, -1));
    else if (k === '.') setCustom((c) => c.includes('.') ? c : c + '.');
    else setCustom((c) => c + k);
    setSelected(new Set());
  };

  const handleNext = () => {
    if (!canProceed) return;
    if (hasCustom) {
      // Bij vrij bedrag — geen plan items mogelijk; route via normale flow.
      const customAmount = parseFloat(custom);
      const openInvoices = selectableAllItems.filter((item) => item.invoice)
        .sort((a, b) => String(a.invoice.due_date || '').localeCompare(String(b.invoice.due_date || '')));
      const posIds = openInvoices.map((item) => item.invoice.id);
      onConfirm({
        amount: customAmount, currency: cur, category: 'huur', method: 'contant',
        note: `Huurder Kiosk — gedeeltelijke betaling — ${fmt(customAmount)}`,
        plan_items: [],
        plain_items: [{ category: 'huur', amount: customAmount, ...(posIds.length ? { pos_invoice_ids: posIds } : {}) }],
      });
      return;
    }
    const plainItems = selectedInvoices.length ? [{
      category: 'huur', amount: Math.round(selectedInvoices.reduce((sum, item) => sum + item.amount, 0) * 100) / 100,
      invoice_ids: selectedInvoices.map((item) => item.invoice.id),
    }] : [];
    const chosenPlans = selectedPlanItems.map((x) => ({
      plan_id: x.planId, seq: x.seq, amount: x.amount, due_date: x.due_date,
    }));
    onConfirm({
      amount: selectedTotal, currency: cur,
      category: plainItems[0]?.category || 'betalingsregeling',
      method: 'contant',
      note: `Huurder Kiosk — ${buildDescription()}`,
      plain_items: plainItems,
      plan_items: chosenPlans,
    });
  };

  return (
    <div className="h-full flex flex-col px-3 sm:px-6 pt-2" data-testid="tk-pay-select">
      <div className="flex items-center justify-between flex-wrap gap-2 py-3">
        <h2 className="text-2xl sm:text-3xl font-black text-white tracking-tight">Wat wilt u betalen?</h2>
        <div className="text-right text-white hidden sm:block">
          <p className="text-sm font-bold">{tenant.name}</p>
          {apt && <p className="text-xs opacity-80">{apt.number}</p>}
        </div>
      </div>

      <div className="flex-1 flex flex-col md:flex-row gap-3 sm:gap-4 min-h-0 pb-2">
        {/* LEFT — items checklist */}
        <div className="bg-white rounded-3xl shadow-lg flex-1 md:flex-[3] flex flex-col min-w-0 p-3 sm:p-5">
          {loadingItems ? <p className="text-sm text-slate-500 p-3">Facturen laden…</p> : itemsError ? (
            <div role="alert" className="p-3 text-sm text-red-600">
              <p>{itemsError}</p>
              <button onClick={loadItems} className="mt-2 font-bold underline">Opnieuw proberen</button>
            </div>
          ) : selectableAllItems.length > 0 && (
            <button onClick={selectAll} data-testid="tk-pay-select-all"
              className={`w-full flex items-center justify-between rounded-lg border-2 transition px-2.5 py-2 sm:px-3 sm:py-2.5 mb-1.5 ${
                allSelected ? 'bg-orange-50 border-orange-400' : 'bg-white border-slate-200 hover:border-orange-300'
              }`}>
              <div className="flex items-center gap-2">
                <div className={`flex items-center justify-center rounded border-2 w-5 h-5 ${allSelected ? 'bg-orange-500 border-orange-500' : 'border-slate-300'}`}>
                  {allSelected && <Check className="text-white w-3.5 h-3.5" strokeWidth={3} />}
                </div>
                <span className="text-sm font-bold text-slate-900">Alles betalen</span>
              </div>
              <span className="text-sm sm:text-base font-semibold text-orange-600 whitespace-nowrap">
                {fmt(selectableAllItems.reduce((sum, item) => sum + item.amount, 0))}
              </span>
            </button>
          )}

          {new Set(availableItems.map((item) => item.currency)).size > 1 && (
            <p className="text-xs text-slate-500 px-1 py-1">Kies één valuta per betaling. Alles betalen geldt voor {cur}.</p>
          )}
          <div className="flex flex-col gap-1 sm:gap-1.5 flex-1 min-h-0 overflow-y-auto">
            {!loadingItems && !itemsError && invoiceItems.length === 0 && (
              <p className="text-sm text-slate-500 px-1 py-2">Geen openstaande facturen.</p>
            )}
            {invoiceItems.map((item) => {
              const inv = item.invoice;
              const sel = selected.has(item.key);
              return (
                <button key={item.key} onClick={() => toggle(item)} disabled={loadingItems || !!itemsError}
                  data-testid={`tk-pay-invoice-${inv.id}`}
                  aria-pressed={sel}
                  className={`flex items-center justify-between w-full rounded-lg border-2 transition px-2.5 py-2 sm:px-3 sm:py-2.5 ${
                    sel ? 'bg-orange-50 border-orange-400' : 'bg-white border-slate-200 hover:border-orange-300'
                  }`}>
                  <div className="flex items-center gap-2">
                    <div className={`flex items-center justify-center rounded border-2 flex-shrink-0 w-5 h-5 ${sel ? 'bg-orange-500 border-orange-500' : 'border-slate-300'}`}>
                      {sel && <Check className="text-white w-3.5 h-3.5" strokeWidth={3} />}
                    </div>
                    <div className={`rounded-lg flex items-center justify-center flex-shrink-0 w-8 h-8 sm:w-9 sm:h-9 ${sel ? 'bg-orange-100' : 'bg-slate-50'}`}>
                      <FileText className={`w-4 h-4 sm:w-5 sm:h-5 ${sel ? 'text-orange-500' : 'text-slate-400'}`} />
                    </div>
                    <div className="text-left min-w-0">
                      <p className="text-sm font-bold text-slate-900 capitalize">
                        {inv.period_month && inv.period_year
                          ? `${MONTHS_NL[inv.period_month - 1]} ${inv.period_year}`
                          : inv.invoice_number || 'Factuur'}
                      </p>
                      {inv.invoice_number && <p className="text-[10px] text-slate-500">{inv.invoice_number}</p>}
                    </div>
                  </div>
                  <p className={`text-sm sm:text-base flex-shrink-0 ml-2 whitespace-nowrap font-semibold ${sel ? 'text-orange-600' : 'text-slate-900'}`}>
                    {fmtMoney(item.amount, item.currency)}
                  </p>
                </button>
              );
            })}
            {planInstallments.length > 0 && (
              <div className="flex items-center gap-2 mt-1 mb-0.5 px-1">
                <div className="h-px flex-1 bg-slate-200" />
                <span className="text-[10px] font-black uppercase tracking-widest text-slate-400">
                  Betalingsregeling
                </span>
                <div className="h-px flex-1 bg-slate-200" />
              </div>
            )}
            {planInstallments.length > 0 && (
              <p className="text-xs text-slate-500 px-1">Betaal een regelingstermijn apart van facturen en andere termijnen.</p>
            )}
            {planItems.map((it) => {
              const today = new Date().toISOString().slice(0, 10);
              const isOverdue = (it.due_date || '') < today;
              const key = planItemKey(it);
              const sel = selected.has(key);
              return (
                <button key={key} onClick={() => toggle(it)} disabled={loadingItems || !!itemsError} aria-pressed={sel}
                  data-testid={`tk-pay-plan-${it.planId}-${it.seq}`}
                  className={`flex items-center justify-between w-full rounded-lg border-2 transition px-2.5 py-2 sm:px-3 sm:py-2.5 ${
                    sel ? 'bg-orange-50 border-orange-400' : 'bg-white border-slate-200 hover:border-orange-300'
                  }`}>
                  <div className="flex items-center gap-2">
                    <div className={`flex items-center justify-center rounded border-2 flex-shrink-0 w-5 h-5 ${sel ? 'bg-orange-500 border-orange-500' : 'border-slate-300'}`}>
                      {sel && <Check className="text-white w-3.5 h-3.5" strokeWidth={3} />}
                    </div>
                    <div className={`rounded-lg flex items-center justify-center flex-shrink-0 w-8 h-8 sm:w-9 sm:h-9 ${
                      isOverdue ? 'bg-red-100' : sel ? 'bg-orange-100' : 'bg-slate-50'
                    }`}>
                      <Calendar className={`w-4 h-4 ${
                        isOverdue ? 'text-red-500' : sel ? 'text-orange-500' : 'text-slate-400'
                      }`} />
                    </div>
                    <div className="text-left min-w-0">
                      <p className="text-sm font-bold text-slate-900">
                        Termijn {it.seq}
                        {isOverdue && <span className="ml-1 text-[10px] uppercase tracking-widest text-red-600">achterstallig</span>}
                      </p>
                      <p className="text-[10px] text-slate-500">Vervalt {it.due_date}</p>
                    </div>
                  </div>
                  <p className={`text-sm sm:text-base font-semibold whitespace-nowrap ml-2 ${
                    sel ? 'text-orange-600' : 'text-slate-900'
                  }`}>
                    {fmtMoney(it.amount, it.currency)}
                  </p>
                </button>
              );
            })}
          </div>

          {selectedItems.length > 0 && (
            <div className="bg-slate-900 rounded-lg flex items-center justify-between px-3 py-2 sm:py-2.5 mt-1.5">
              <div className="min-w-0">
                <p className="text-xs text-slate-400">{selectedItems.length} item{selectedItems.length > 1 ? 's' : ''}</p>
                <p className="text-xs text-white truncate">{buildDescription()}</p>
              </div>
              <p className="text-base sm:text-lg font-bold text-white whitespace-nowrap ml-2">{fmt(selectedTotal)}</p>
            </div>
          )}

          <button onClick={handleNext} disabled={!canProceed} data-testid="tk-payment-next-btn"
            className="w-full bg-[#FF6B1A] hover:bg-[#F26A12] disabled:bg-slate-200 disabled:text-slate-400 text-white rounded-2xl flex items-center justify-center gap-2 transition active:scale-[0.98] py-4 mt-2 text-base sm:text-xl font-black shadow-md">
            <span>Volgende — {fmt(activeAmount)}</span> <ArrowRight className="w-5 h-5" />
          </button>

          {/* Mobile keypad toggle */}
          <div className="md:hidden mt-1.5">
            {!showMobileKeypad ? (
              <button onClick={() => setShowMobileKeypad(true)} data-testid="tk-mobile-custom-toggle"
                className="w-full flex items-center justify-center gap-2 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm text-slate-500 hover:bg-slate-100 transition">
                <Hash className="w-4 h-4" /> Ander bedrag invoeren
              </button>
            ) : (
              <div className="bg-white border border-slate-200 rounded-xl p-2.5">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs text-slate-400 font-medium">Ander bedrag ({cur})</span>
                  <button onClick={() => { setShowMobileKeypad(false); setCustom(''); }} className="text-xs text-slate-400">Sluiten</button>
                </div>
                <div className={`border-2 rounded-lg text-center py-2 mb-2 ${hasCustom ? 'bg-orange-50 border-orange-300' : 'bg-slate-50 border-slate-200'}`}>
                  <span className={`font-mono font-extrabold text-xl ${hasCustom ? 'text-orange-600' : 'text-slate-300'}`}>{cur} {custom || '0.00'}</span>
                </div>
                <div className="grid grid-cols-4 gap-1">
                  {['1','2','3','DEL','4','5','6','.','7','8','9','0'].map((k) => (
                    <button key={k} onClick={() => press(k)} data-testid={`tk-mobile-key-${k}`}
                      className={`rounded-lg font-bold transition active:scale-95 h-10 text-base ${
                        k === 'DEL' ? 'bg-red-50 text-red-500 text-xs' : 'bg-slate-50 text-slate-900 hover:bg-orange-50 hover:text-orange-600 border border-slate-100'
                      }`}>{k}</button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* RIGHT — Desktop keypad */}
        <div className="bg-white rounded-3xl shadow-lg hidden md:flex flex-none md:flex-[2] flex-col min-w-0 p-4 sm:p-6">
          <h4 className="text-sm sm:text-base font-bold text-slate-900 mb-0.5">Bedrag invoeren</h4>
          <p className="text-xs text-slate-400 mb-3">Totaal openstaand: {fmtMoney(totalDue, defaultCurrency)}</p>
          <div className={`border-2 rounded-lg transition px-3 py-3 mb-3 ${hasCustom ? 'bg-orange-50 border-orange-300' : 'bg-slate-50 border-slate-200'}`}>
            <p className="text-xs text-slate-400 mb-0.5">{cur}</p>
            <p className={`font-extrabold font-mono text-2xl sm:text-3xl ${hasCustom ? 'text-orange-600' : 'text-slate-900'}`} data-testid="tk-pay-amount-display">
              {custom || '0.00'}
            </p>
          </div>
          <div className="grid grid-cols-3 flex-1 gap-1.5">
            {['1','2','3','4','5','6','7','8','9','.','0','DEL'].map((k) => (
              <button key={k} onClick={() => press(k)} data-testid={`tk-keypad-${k}`}
                className={`rounded-lg font-bold transition active:scale-95 flex items-center justify-center text-base sm:text-lg ${
                  k === 'DEL' ? 'bg-slate-100 text-red-500 hover:bg-red-50 border border-slate-100' :
                  'bg-slate-50 text-slate-900 hover:bg-orange-50 hover:text-orange-600 border border-slate-100'
                }`}>{k}</button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

// =====================================================================
// PAY METHOD — door de beheerder ingeschakelde methodes
// =====================================================================
const PIN_METHOD = { v: 'pin', l: 'PIN', sub: 'Melding ter controle; pinautomaat niet aangesloten', icon: CreditCard };

const CARD_METHOD = { v: 'creditcard', l: 'Creditcard', sub: 'Scan de QR-code met uw telefoon', icon: CreditCard };
const MOPE_METHOD = { v: 'mope', l: 'Mopé', sub: 'Scan de QR-code en betaal met Mopé', icon: Wallet };

// QR-popup: de huurder scant de code en betaalt op de telefoon; de kiosk pollt de status.
function TenantStripeQr({ payload, onPaid, onClose }) {
  const [state, setState] = useState({ phase: 'loading', token: '', pi: '', mode: '', err: '' });
  useEffect(() => {
    let stop = false;
    let timer = null;
    const poll = (pi) => {
      api.get(`/tenant-portal/stripe/status/${pi}`).then(({ data }) => {
        if (stop) return;
        if (data?.status === 'paid') { onPaid(pi); return; }
        if (data?.status === 'failed') {
          setState((s) => ({ ...s, phase: 'error', err: 'Betaling mislukt of geweigerd.' }));
          return;
        }
        timer = setTimeout(() => poll(pi), 2000);
      }).catch(() => { if (!stop) timer = setTimeout(() => poll(pi), 3000); });
    };
    api.post('/tenant-portal/stripe/intent', { amount: payload.amount, currency: payload.currency || 'SRD', booking_intent: directRentIntent(payload) })
      .then(({ data }) => {
        if (stop) return;
        setState({ phase: 'qr', token: data.token, pi: data.payment_intent_id, mode: data.mode, err: '' });
        poll(data.payment_intent_id);
      })
      .catch((e) => { if (!stop) setState({ phase: 'error', token: '', pi: '', mode: '', err: formatError(e, 'Kon de betaling niet starten') }); });
    return () => { stop = true; if (timer) clearTimeout(timer); };
  }, []);
  const cur = payload.currency || 'SRD';
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4" data-testid="tk-stripe-qr">
      <div className="bg-white rounded-3xl p-6 sm:p-8 max-w-md w-full text-center shadow-2xl">
        <h3 className="text-2xl font-black text-slate-900">Betaal met creditcard</h3>
        <p className="text-[#F26A12] font-black text-2xl mt-1">{fmtMoney(payload.amount, cur)}</p>
        {state.phase === 'loading' && <p className="mt-8 mb-8 text-slate-500">QR-code wordt gemaakt…</p>}
        {state.phase === 'qr' && (
          <>
            <div className="mt-5 inline-block p-4 bg-white rounded-2xl border-2 border-slate-200">
              <QRCodeSVG value={`${window.location.origin}/betalen/${state.token}`} size={220} />
            </div>
            <p className="mt-4 text-slate-600 text-sm">Scan de QR-code met de camera van uw telefoon en betaal veilig met uw creditcard. Dit scherm gaat vanzelf verder.</p>
            {state.mode === 'test' && <p className="mt-2 text-xs font-bold text-amber-600">Testmodus</p>}
          </>
        )}
        {state.phase === 'error' && <p className="mt-6 mb-4 text-red-600 font-semibold" data-testid="tk-stripe-error">{state.err}</p>}
        <button onClick={onClose} data-testid="tk-stripe-cancel"
          className="mt-6 w-full rounded-2xl bg-slate-100 text-slate-700 font-bold py-3">Annuleren</button>
      </div>
    </div>
  );
}

function TenantMopeQr({ payload, onPaid, onClose }) {
  const [state, setState] = useState({ phase: 'loading', paymentId: '', url: '', err: '' });
  useEffect(() => {
    let stop = false;
    let timer = null;
    const poll = (paymentId) => {
      api.get(`/tenant-portal/mope/status/${paymentId}`).then(({ data }) => {
        if (stop) return;
        if (data?.status === 'paid') {
          playSuccessPing();
          onPaid(paymentId);
          return;
        }
        if (data?.status === 'expired') {
          setState((s) => ({ ...s, phase: 'error', err: 'Dit Mopé-betaalverzoek is verlopen. Sluit dit venster en probeer opnieuw.' }));
          return;
        }
        timer = setTimeout(() => poll(paymentId), 2500);
      }).catch(() => {
        if (!stop) timer = setTimeout(() => poll(paymentId), 3500);
      });
    };
    api.post('/tenant-portal/mope/request', { amount: payload.amount, currency: payload.currency || 'SRD', booking_intent: directRentIntent(payload) })
      .then(({ data }) => {
        if (stop) return;
        setState({ phase: 'qr', paymentId: data.payment_id, url: data.url, err: '' });
        poll(data.payment_id);
      })
      .catch((error) => {
        if (!stop) setState({ phase: 'error', paymentId: '', url: '', err: formatError(error, 'Kon de Mopé-betaling niet starten') });
      });
    return () => { stop = true; if (timer) clearTimeout(timer); };
  }, []);
  const currency = payload.currency || 'SRD';
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4" data-testid="tk-mope-qr">
      <div className="bg-white rounded-3xl p-6 sm:p-8 max-w-md w-full text-center shadow-2xl">
        <h3 className="text-2xl font-black text-slate-900">Betaal met Mopé</h3>
        <p className="text-[#F26A12] font-black text-2xl mt-1">{fmtMoney(payload.amount, currency)}</p>
        {state.phase === 'loading' && <p className="mt-8 mb-8 text-slate-500">Mopé-betaalverzoek wordt gemaakt…</p>}
        {state.phase === 'qr' && (
          <>
            <div className="mt-5 inline-block p-4 bg-white rounded-2xl border-2 border-slate-200">
              <QRCodeSVG value={state.url} size={220} />
            </div>
            <p className="mt-4 text-slate-600 text-sm">Scan de QR-code met de Mopé-app. Deze kiosk gaat vanzelf verder zodra Mopé de betaling bevestigt.</p>
            <a href={state.url} target="_blank" rel="noreferrer" className="mt-3 inline-block text-sm font-bold text-[#FF5C00] underline">Open Mopé-betaallink</a>
            <p className="mt-2 text-xs text-slate-500 inline-flex items-center gap-1.5"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Wachten op betaling…</p>
            <p className="mt-2 text-[11px] text-slate-400">Het verzoek blijft maximaal 24 uur actief. Sluiten annuleert het niet; betaal niet nadat u dit venster hebt gesloten.</p>
          </>
        )}
        {state.phase === 'error' && <p className="mt-6 mb-4 text-red-600 font-semibold" data-testid="tk-mope-error">{state.err}</p>}
        <button onClick={onClose} data-testid="tk-mope-cancel"
          className="mt-6 w-full rounded-2xl bg-slate-100 text-slate-700 font-bold py-3">Sluiten</button>
      </div>
    </div>
  );
}

function TenantPosPanel({ payload, terminalName, onClose, onPaid }) {
  const [phase, setPhase] = useState('starting');
  const [message, setMessage] = useState('');
  const [canLeave, setCanLeave] = useState(false);
  const started = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    const timer = setTimeout(() => setCanLeave(true), 30000);
    return () => clearTimeout(timer);
  }, []);
  useEffect(() => {
    alive.current = true;
    if (started.current) return () => { alive.current = false; };
    started.current = true;
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    (async () => {
      let tx;
      try {
        tx = (await api.post('/pos/tenant-kiosk/sales', { invoice_ids: payload.invoice_ids, amount: payload.amount })).data;
      } catch (error) {
        if (alive.current) { setPhase('failed'); setMessage(formatError(error)); }
        return;
      }
      setPhase('waiting');
      const startedAt = Date.now();
      while (alive.current) {
        await wait(2500);
        try { tx = (await api.get(`/pos/tenant-kiosk/transactions/${tx.transaction_id}`)).data; } catch { continue; }
        if (!alive.current) return;
        if (tx.status === 'SUCCESS' && tx.booked) { onPaid(tx); return; }
        if (tx.status === 'SUCCESS' && (tx.needs_review || Date.now() - startedAt > 60000)) {
          setPhase('unsure'); setMessage('De betaling is gelukt maar nog niet verwerkt. Betaal niet opnieuw; meld dit bij de beheerder.'); return;
        }
        if (tx.status === 'FAILED') { setPhase('failed'); setMessage(tx.message || 'Betaling mislukt.'); return; }
        if (tx.status === 'TIMEOUT' && Date.now() - startedAt > 180000) {
          setPhase('unsure'); setMessage('Het resultaat is nog niet bevestigd. Betaal niet opnieuw; meld dit bij de beheerder.'); return;
        }
      }
    })();
    return () => { alive.current = false; };
  }, []);
  const busy = phase === 'starting' || phase === 'waiting';
  return (
    <div className="fixed inset-0 z-[140] flex items-center justify-center bg-slate-950/70 p-4" data-testid="tk-pos-panel">
      <div role="dialog" aria-modal="true" className="w-full max-w-md rounded-3xl bg-white p-6 text-center shadow-2xl">
        <CreditCard className="mx-auto h-12 w-12 text-[#FF5C00]" />
        <p className="mt-3 text-2xl font-black text-slate-900">{fmtMoney(payload.amount, payload.currency || 'SRD')}</p>
        {busy ? (
          <>
            <Loader2 className="mx-auto mt-4 h-8 w-8 animate-spin text-orange-500" />
            <p className="mt-3 font-bold text-slate-900">Volg de instructies op de pinautomaat{terminalName ? ` (${terminalName})` : ''}</p>
            <p className="mt-1 text-sm text-slate-500">Sluit dit venster niet. Betaal niet opnieuw.</p>
            {canLeave && <button type="button" onClick={onClose}
              className="mt-4 min-h-11 w-full rounded-xl border border-slate-300 text-sm font-bold text-slate-700">Stop met wachten</button>}
          </>
        ) : (
          <>
            <p role="alert" className={`mt-4 text-sm font-semibold ${phase === 'failed' ? 'text-red-700' : 'text-amber-700'}`}>{message}</p>
            <button type="button" onClick={onClose} className="mt-5 min-h-12 w-full rounded-xl bg-slate-900 font-bold text-white">Sluiten</button>
          </>
        )}
      </div>
    </div>
  );
}

export function TenantPayMethod({ payload, onConfirm }) {
  const cur = payload.currency || 'SRD';
  const [methods, setMethods] = useState([PIN_METHOD]);
  const [posTerminal, setPosTerminal] = useState(null);
  const [posOpen, setPosOpen] = useState(false);
  useEffect(() => {
    api.get('/pos/tenant-kiosk/terminal').then((r) => { if (r?.data?.available) setPosTerminal(r.data); }).catch(() => {});
  }, []);
  const posInvoiceIds = (payload.plain_items || []).flatMap((item) => item.invoice_ids || item.pos_invoice_ids || []);
  const posEligible = !!posTerminal && posInvoiceIds.length > 0 && !(payload.plan_items || []).length;
  const [qrOpen, setQrOpen] = useState(false);
  const [mopeOpen, setMopeOpen] = useState(false);
  const [uni5payMethod, setUni5PayMethod] = useState(null);
  const [methodsError, setMethodsError] = useState('');
  useEffect(() => {
    api.get('/tenant-portal/payment-methods')
      .then(({ data }) => {
        const list = (data?.methods || [])
          .filter((m) => ['pin', 'creditcard', 'mope'].includes(m.id)
            || (cur === 'SRD' && (m.id === 'uni5pay_link' || (m.id === 'uni5pay_qr' && m.hosted_qr_supported))))
          .map((m) => {
            const base = m.id.startsWith('uni5pay_')
              ? { v: m.id, l: m.label, sub: m.sub, icon: m.id === 'uni5pay_qr' ? QrCode : Smartphone }
              : m.id === 'creditcard' ? CARD_METHOD : m.id === 'mope' ? MOPE_METHOD : PIN_METHOD;
            return { ...base, l: m.label || base.l, sub: m.id === 'pin' ? base.sub : m.sub || base.sub };
          });
        if (list.length) setMethods(list);
      })
      .catch((error) => setMethodsError(formatError(error, 'Betaalmethoden konden niet worden geladen.')));
  }, [cur]);
  return (
    <div className="h-full flex flex-col" style={{ padding: '1.5vh 1.5vw 0' }} data-testid="tk-pay-method">
      <div className="flex items-center justify-between flex-wrap gap-2 px-1 sm:px-2 py-3">
        <h2 className="text-2xl sm:text-3xl font-black text-white tracking-tight">Hoe wilt u betalen?</h2>
        <span className="bg-white text-[#F26A12] font-black text-lg sm:text-2xl rounded-2xl px-4 py-1.5 shadow-md" data-testid="tk-method-amount">
          {fmtMoney(payload.amount, cur)}
        </span>
      </div>
      <div className="flex-1 min-h-0 flex items-center justify-center pb-6 overflow-auto">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 max-w-3xl w-full px-2">
          {posEligible && (
            <button onClick={() => setPosOpen(true)} data-testid="tk-method-pos"
              className="bg-white rounded-3xl p-5 sm:p-8 flex items-center gap-5 text-left hover:scale-[1.02] active:scale-[0.98] transition shadow-lg">
              <div className="w-16 h-16 sm:w-24 sm:h-24 shrink-0 rounded-3xl flex items-center justify-center bg-[#FFF1E8] text-[#F26A12]">
                <CreditCard className="w-9 h-9 sm:w-14 sm:h-14" strokeWidth={1.8} />
              </div>
              <div>
                <p className="text-xl sm:text-3xl font-black text-slate-900">Pinautomaat</p>
                <p className="text-sm sm:text-base text-slate-500 mt-1">Betaal direct met uw pinpas</p>
              </div>
            </button>
          )}
          {methods.map((m) => {
            const Icon = m.icon;
            return (
              <button key={m.v} onClick={() => (m.v.startsWith('uni5pay_') ? setUni5PayMethod(m.v.slice('uni5pay_'.length))
                : m.v === 'creditcard' ? setQrOpen(true) : m.v === 'mope' ? setMopeOpen(true) : onConfirm({ ...payload, method: m.v }))}
                data-testid={`tk-method-${m.v}`}
                className="bg-white rounded-3xl p-5 sm:p-8 flex items-center gap-5 text-left hover:scale-[1.02] active:scale-[0.98] transition shadow-lg">
                <div className="w-16 h-16 sm:w-24 sm:h-24 shrink-0 rounded-3xl flex items-center justify-center bg-[#FFF1E8] text-[#F26A12]">
                  <Icon className="w-9 h-9 sm:w-14 sm:h-14" strokeWidth={1.8} />
                </div>
                <div>
                  <p className="text-xl sm:text-3xl font-black text-slate-900">{m.l}</p>
                  <p className="text-sm sm:text-base text-slate-500 mt-1">{m.sub}</p>
                </div>
              </button>
            );
          })}
        </div>
      </div>
      {methodsError && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{methodsError}</p>}
      {posOpen && <TenantPosPanel payload={{ ...payload, invoice_ids: posInvoiceIds }} terminalName={posTerminal?.name}
        onClose={() => setPosOpen(false)}
        onPaid={() => { setPosOpen(false); onConfirm({ ...payload, method: 'pin', pos_paid: true }); }} />}
      {uni5payMethod && <KioskUni5PayPanel payload={payload} method={uni5payMethod} tenantPortal
        onClose={() => setUni5PayMethod(null)}
        onPaid={(id) => {
          setUni5PayMethod(null);
          onConfirm({ ...payload, method: `uni5pay_${uni5payMethod}`, uni5pay_transaction_id: id, uni5pay_paid: true });
        }} />}
      {qrOpen && (
        <TenantStripeQr payload={payload} onClose={() => setQrOpen(false)}
          onPaid={(pi) => { setQrOpen(false); onConfirm({ ...payload, method: 'creditcard', stripe_payment_intent_id: pi, stripe_paid: true }); }} />
      )}
      {mopeOpen && (
        <TenantMopeQr payload={payload} onClose={() => setMopeOpen(false)}
          onPaid={(paymentId) => { setMopeOpen(false); onConfirm({ ...payload, method: 'mope', mope_payment_request_id: paymentId, mope_paid: true }); }} />
      )}
    </div>
  );
}

// =====================================================================
// PAY BANK — kies land + upload bankafschrift (verplicht)
// =====================================================================
function TenantPayBank({ payload, overview, branding, onBack, onConfirm }) {
  const { tenant, apartment: apt } = overview;
  const cur = payload.currency || 'SRD';
  const [country, setCountry] = useState(payload.bank_country || '');
  const [stmt, setStmt] = useState(null); // {id, url, filename, size}
  const [uploading, setUploading] = useState(false);
  const [err, setErr] = useState('');
  const fileRef = useRef(null);

  // Branding heeft bank_account_sr en bank_account_nl velden
  const bankSR = branding?.bank_account_sr || '';
  const bankNL = branding?.bank_account_nl || '';
  const activeBank = country === 'SR' ? bankSR : country === 'NL' ? bankNL : '';

  const onPick = async (file) => {
    setErr('');
    if (!file) return;
    const ALLOWED = ['application/pdf', 'image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
    if (!ALLOWED.includes(file.type)) {
      setErr('Alleen PDF, JPG of PNG bestanden toegestaan.');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setErr('Bestand mag maximaal 5 MB zijn.');
      return;
    }
    setUploading(true);
    try {
      const form = new FormData();
      form.append('file', file);
      const { data } = await api.post('/tenant-portal/bank-statement-upload', form, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      setStmt({ id: data.id, url: data.url, filename: file.name, size: file.size });
    } catch (e) {
      setErr(formatError(e, 'Upload mislukt'));
    } finally { setUploading(false); }
  };

  const canContinue = country && stmt?.id;
  const proceed = () => {
    if (!canContinue) return;
    onConfirm({
      ...payload,
      bank_country: country,
      bank_statement_id: stmt.id,
      bank_statement_filename: stmt.filename,
    });
  };

  return (
    <div className="min-h-full w-full px-3 sm:px-6 py-3 sm:py-6" data-testid="tk-pay-bank">
      <div className="max-w-2xl mx-auto">
        <div className="flex items-center justify-between flex-wrap gap-2 py-2">
          <button onClick={onBack} data-testid="tk-bank-back"
            className="flex items-center gap-1.5 text-white font-bold bg-white/20 backdrop-blur-sm rounded-lg px-3 py-1.5">
            <ArrowLeft className="w-4 h-4" /> <span className="text-xs sm:text-sm">Terug</span>
          </button>
          <span className="text-sm sm:text-base font-semibold text-white">
            Bankoverschrijving · {fmtMoney(payload.amount, cur)}
          </span>
        </div>
        <p className="text-xs text-white/85 mb-3 mt-1">
          {apt ? `Appt. ${apt.number} — ` : 'Geen appartement — '}{tenant.name}
        </p>

        {/* STAP 1 — Land selectie */}
        <div className="bg-white rounded-3xl shadow-xl p-4 sm:p-5 mb-3">
          <p className="text-[11px] font-black uppercase tracking-widest text-slate-500 mb-2">
            1. Vanuit welk land betaalt u?
          </p>
          <div className="grid grid-cols-2 gap-2">
            <button onClick={() => setCountry('SR')} data-testid="tk-bank-country-sr"
              className={`p-3 rounded-2xl border-2 transition text-left ${
                country === 'SR' ? 'border-orange-500 bg-orange-50' : 'border-slate-200 hover:border-slate-300'
              }`}>
              <div className="text-2xl mb-1">🇸🇷</div>
              <div className="text-sm font-extrabold text-slate-900">Suriname</div>
              <div className="text-[10px] text-slate-500">SRD bank</div>
            </button>
            <button onClick={() => setCountry('NL')} data-testid="tk-bank-country-nl"
              className={`p-3 rounded-2xl border-2 transition text-left ${
                country === 'NL' ? 'border-orange-500 bg-orange-50' : 'border-slate-200 hover:border-slate-300'
              }`}>
              <div className="text-2xl mb-1">🇳🇱</div>
              <div className="text-sm font-extrabold text-slate-900">Nederland</div>
              <div className="text-[10px] text-slate-500">EUR bank (IBAN)</div>
            </button>
          </div>
          {country && (
            <div className="mt-3 p-3 rounded-xl bg-slate-50 border border-slate-200" data-testid="tk-bank-info">
              <p className="text-[10px] font-black uppercase tracking-widest text-slate-500 mb-1">
                Maak over naar:
              </p>
              {activeBank ? (
                <p className="text-sm font-bold text-slate-900 break-all leading-snug">{activeBank}</p>
              ) : (
                <p className="text-xs text-amber-700 font-semibold">
                  Bedrijf heeft nog geen rekening voor {country === 'SR' ? 'Suriname' : 'Nederland'} ingesteld. Neem contact op met de beheerder.
                </p>
              )}
              <p className="text-[10px] text-slate-500 mt-1.5">
                Vermeld bij uw overschrijving: <strong>{tenant.name}{apt ? ` — Huis ${apt.number}` : ''}</strong>
              </p>
            </div>
          )}
        </div>

        {/* STAP 2 — Bankafschrift uploaden */}
        <div className="bg-white rounded-3xl shadow-xl p-4 sm:p-5 mb-3">
          <p className="text-[11px] font-black uppercase tracking-widest text-slate-500 mb-2">
            2. Upload bankafschrift (verplicht)
          </p>
          <p className="text-[11px] text-slate-500 mb-3">
            PDF, JPG of PNG · max 5 MB. Maak een screenshot of foto van de gelukte overschrijving.
          </p>
          {stmt ? (
            <div className="flex items-center justify-between gap-3 p-3 rounded-xl bg-emerald-50 border border-emerald-200"
              data-testid="tk-bank-stmt-uploaded">
              <div className="flex items-center gap-2 min-w-0">
                <CheckCircle2 className="w-5 h-5 text-emerald-600 flex-shrink-0" />
                <div className="min-w-0">
                  <p className="text-sm font-bold text-emerald-800 truncate">{stmt.filename}</p>
                  <p className="text-[10px] text-emerald-700">{Math.round(stmt.size / 1024)} KB · geüpload</p>
                </div>
              </div>
              <button onClick={() => { setStmt(null); if (fileRef.current) fileRef.current.value = ''; }}
                data-testid="tk-bank-stmt-remove"
                className="text-xs font-bold text-rose-600 hover:underline flex-shrink-0">
                Verwijderen
              </button>
            </div>
          ) : (
            <label className="block">
              <span className={`block w-full p-4 rounded-xl border-2 border-dashed transition cursor-pointer text-center ${
                uploading ? 'border-slate-200 bg-slate-50' : 'border-orange-300 hover:border-orange-500 hover:bg-orange-50'
              }`}>
                {uploading
                  ? <Loader2 className="w-5 h-5 animate-spin mx-auto text-slate-500" />
                  : <FileUp className="w-6 h-6 mx-auto text-orange-500 mb-1" />}
                <p className="text-sm font-bold text-slate-900">{uploading ? 'Bezig met uploaden…' : 'Klik om bestand te kiezen'}</p>
                <p className="text-[10px] text-slate-500 mt-0.5">PDF, JPG of PNG (max 5 MB)</p>
              </span>
              <input ref={fileRef} type="file" accept=".pdf,.jpg,.jpeg,.png,.webp,application/pdf,image/*"
                className="hidden" data-testid="tk-bank-stmt-file"
                onChange={(e) => onPick(e.target.files?.[0])} disabled={uploading} />
            </label>
          )}
          {err && <p className="text-xs font-bold text-rose-600 mt-2">{err}</p>}
        </div>

        {/* CONTINUE */}
        <button onClick={proceed} disabled={!canContinue}
          data-testid="tk-bank-continue"
          className="w-full h-14 rounded-2xl bg-gradient-to-r from-[#FF8A3D] to-[#FF5C00] text-white font-black text-base shadow-md active:scale-95 transition disabled:opacity-50 disabled:cursor-not-allowed">
          Verder naar bevestiging <ArrowRight className="w-5 h-5 inline ml-1" />
        </button>
      </div>
    </div>
  );
}




// NOTE: TenantPayMobile component verwijderd — geen mobile QR flow meer.

// =====================================================================


// =====================================================================
// PAY CONFIRM — overzicht + Bevestig
// =====================================================================
export function TenantPayConfirm({ payload, overview, onBack, onPaid }) {
  const { tenant, apartment: apt } = overview;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const submit = async () => {
    setBusy(true); setErr('');
    if (payload.pos_paid) { playSuccessPing(); onPaid(); return; }
    try {
      // Gemengde checkout: termijnen via betalingsplan, de rest via /tenant-portal/payments.
      const needsProof = payload.method === 'bank';
      const bankExtras = needsProof ? {
        bank_country: payload.bank_country,
        bank_statement_id: payload.bank_statement_id,
      } : {};
      const stripeExtras = payload.method === 'creditcard'
        ? { stripe_payment_intent_id: payload.stripe_payment_intent_id } : {};
      const mopeExtras = payload.method === 'mope'
        ? { mope_payment_request_id: payload.mope_payment_request_id } : {};
      const uni5payExtras = payload.method.startsWith('uni5pay_')
        ? { uni5pay_transaction_id: payload.uni5pay_transaction_id } : {};
      const planItems = payload.plan_items || [];
      const plainItems = payload.plain_items || [];
      for (const pi of planItems) {
        await api.post(`/tenant-portal/payment-plans/${pi.plan_id}/installments/${pi.seq}/pay`, {
          method: payload.method,
          ...stripeExtras,
          ...mopeExtras,
          ...uni5payExtras,
          amount: pi.amount,
          note: `Huurder Kiosk — termijn ${pi.seq}`,
          ...bankExtras,
        });
      }
      if (plainItems.length > 0) {
        for (const it of plainItems) {
          await api.post('/tenant-portal/payments', {
            amount: it.amount,
            currency: payload.currency,
            method: payload.method,
            category: it.category,
            invoice_ids: it.invoice_ids,
            period_month: it.period_month || undefined,
            period_year: it.period_year || undefined,
            note: payload.note || '',
            ...bankExtras,
            ...stripeExtras,
            ...mopeExtras,
            ...uni5payExtras,
          });
        }
      } else if (planItems.length === 0) {
        // Legacy fallback (geen items doorgegeven — gebruik klassieke flow).
        await api.post('/tenant-portal/payments', {
          amount: payload.amount,
          currency: payload.currency,
          method: payload.method,
          category: payload.category,
          period_month: payload.period_month || undefined,
          period_year: payload.period_year || undefined,
          note: payload.note || '',
          ...bankExtras,
          ...stripeExtras,
          ...mopeExtras,
          ...uni5payExtras,
        });
      }
      playSuccessPing();
      onPaid();
    } catch (e) {
      setErr(payload.method === 'pin'
        ? 'De melding is mogelijk verstuurd. Controleer dit bij de beheerder en stuur niet opnieuw.'
        : payload.stripe_paid || payload.mope_paid || payload.uni5pay_paid
        ? `Uw online betaling is ontvangen, maar kon niet worden verwerkt. Neem contact op met de beheerder en betaal niet opnieuw. ${formatError(e, '')}`
        : formatError(e, 'Betaling mislukt'));
      playErrorBuzz();
    } finally { setBusy(false); }
  };

  // Al betaald op de telefoon: direct boeken, geen extra bevestiging nodig.
  const autoSubmitted = useRef(false);
  useEffect(() => {
    if ((payload.stripe_paid || payload.mope_paid || payload.uni5pay_paid || payload.pos_paid) && !autoSubmitted.current) {
      autoSubmitted.current = true;
      submit();
    }
  }, []);

  const methodLabel = {
    contant: 'Contant',
    pin: 'PIN',
    creditcard: 'Creditcard',
    bank: 'Bankoverschrijving',
    mope: 'Mopé',
    uni5pay_qr: 'Uni5Pay+ QR',
    uni5pay_link: 'Uni5Pay+',
  }[payload.method] || payload.method;

  return (
    <div className="h-full flex flex-col px-3 sm:px-6 pt-2 pb-3" data-testid="tk-pay-confirm">
      <div className="flex items-center justify-between flex-wrap gap-2 py-2">
        <button onClick={onBack} data-testid="tk-confirm-back" disabled={busy}
          className="flex items-center gap-1.5 text-white font-bold bg-white/20 backdrop-blur-sm rounded-lg px-3 py-1.5 sm:px-4 sm:py-2 disabled:opacity-50">
          <ArrowLeft className="w-4 h-4" /> <span className="text-xs sm:text-sm">Terug</span>
        </button>
        <span className="text-sm sm:text-base font-semibold text-white">Controleer & bevestig</span>
        <div className="text-right text-white">
          <p className="text-xs sm:text-sm font-semibold">{tenant.name}</p>
          {apt && <p className="text-[10px] sm:text-xs opacity-70">Appt. {apt.number}</p>}
        </div>
      </div>

      <div className="flex-1 flex items-center justify-center">
        <div className="bg-white rounded-3xl shadow-2xl w-full max-w-md p-5 sm:p-7">
          <div className="text-center mb-5">
            <p className="text-xs font-black uppercase tracking-widest text-slate-400">Te betalen</p>
            <p className="text-4xl sm:text-5xl font-extrabold text-slate-900 mt-1" data-testid="tk-confirm-amount">
              {fmtMoney(payload.amount, payload.currency)}
            </p>
          </div>
          <div className="space-y-2 mb-5">
            <ConfirmRow label="Categorie" value={payload.note || payload.category} />
            <ConfirmRow label="Methode" value={methodLabel} />
            <ConfirmRow label="Huurder" value={tenant.name} />
            {apt && <ConfirmRow label="Appartement" value={apt.number} />}
            {payload.period_month && (
              <ConfirmRow label="Periode"
                value={`${MONTHS_NL[payload.period_month - 1]} ${payload.period_year}`} />
            )}
            {payload.method === 'bank' && payload.bank_statement_filename && (
              <ConfirmRow label="Betaalbewijs" value={payload.bank_statement_filename} />
            )}
            {payload.method === 'bank' && (
              <ConfirmRow label="Land"
                value={payload.bank_country === 'SR' ? '🇸🇷 Suriname' : '🇳🇱 Nederland'} />
            )}
          </div>
          {payload.method === 'bank' && (
            <div className="mb-3 p-3 rounded-xl bg-amber-50 border border-amber-200" data-testid="tk-bank-warning">
              <p className="text-xs font-bold text-amber-800 leading-snug">
                ⏳ Uw betaling wordt automatisch gecontroleerd via OCR. Als het bedrag en de datum kloppen wordt de betaling direct goedgekeurd, anders verifieert een beheerder uw bewijs.
              </p>
            </div>
          )}
          {payload.method === 'pin' && (
            <div className="mb-3 p-3 rounded-xl bg-amber-50 border border-amber-200" data-testid="tk-pin-warning">
              <p className="text-xs font-bold text-amber-800 leading-snug">
                De pinautomaat wordt niet gestart. U verstuurt alleen een melding ter controle door de beheerder; dit bevestigt geen betaling.
              </p>
            </div>
          )}
          {err && <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2 mb-3" data-testid="tk-confirm-error">{err}</p>}
          <button onClick={submit} disabled={busy || (!!err && (payload.method === 'pin' || payload.stripe_paid || payload.mope_paid || payload.uni5pay_paid))} data-testid="tk-confirm-submit"
            className="w-full h-14 rounded-2xl bg-gradient-to-r from-[#FF8A3D] to-[#FF5C00] text-white font-black text-base shadow-lg active:scale-95 transition disabled:opacity-50 flex items-center justify-center gap-2">
            {busy ? <Loader2 className="w-5 h-5 animate-spin" /> : <Check className="w-5 h-5" />}
            {payload.method === 'bank' || payload.method === 'pin' ? 'Verstuur ter controle' : 'Bevestig betaling'}
          </button>
        </div>
      </div>
    </div>
  );
}

function ConfirmRow({ label, value }) {
  return (
    <div className="row-label-value border-b border-slate-100 py-1.5 last:border-0">
      <span className="text-xs font-black uppercase tracking-widest text-slate-400">{label}</span>
      <span className="text-sm font-bold text-slate-900 capitalize">{value}</span>
    </div>
  );
}

// =====================================================================
// HISTORY — alle betalingen van de huurder met bon-JPG
// =====================================================================
export function TenantHistoryView({ overview, onBack }) {
  const [items, setItems] = useState(null);
  const [err, setErr] = useState('');
  const apt = overview?.apartment;

  const loadPayments = useCallback(() => api.get('/tenant-portal/payments')
    .then((r) => { setItems(r.data || []); setErr(''); }).catch((e) => setErr(formatError(e))), []);
  useEffect(() => { loadPayments(); }, [loadPayments]);
  useEffect(() => {
    window.addEventListener('surirent:tenant-live-change', loadPayments);
    return () => window.removeEventListener('surirent:tenant-live-change', loadPayments);
  }, [loadPayments]);

  return (
    <div className="h-full flex flex-col px-3 sm:px-6 pt-2 pb-3" data-testid="tk-history">
      <div className="flex items-center justify-between flex-wrap gap-2 py-2">
        <button onClick={onBack} data-testid="tk-history-back"
          className="flex items-center gap-1.5 text-white font-bold bg-white/20 backdrop-blur-sm rounded-lg px-3 py-1.5 sm:px-4 sm:py-2">
          <ArrowLeft className="w-4 h-4" /> <span className="text-xs sm:text-sm">Terug</span>
        </button>
        <span className="text-sm sm:text-base font-semibold text-white">Betalingsgeschiedenis</span>
        <div className="text-right text-white hidden sm:block">
          {apt && <p className="text-[10px] sm:text-xs opacity-70">Appt. {apt.number}</p>}
        </div>
      </div>

      <div className="flex-1 bg-white rounded-2xl shadow-xl overflow-hidden flex flex-col min-h-0">
        <div className="px-4 sm:px-6 py-3 border-b border-slate-100 flex items-center gap-3 shrink-0">
          <div className="w-9 h-9 rounded-lg bg-orange-100 flex items-center justify-center shrink-0">
            <ClockIcon className="w-4 h-4 text-orange-500" />
          </div>
          <div className="min-w-0">
            <h3 className="text-base font-bold text-slate-900">Mijn betalingen</h3>
            <p className="text-xs text-slate-500 truncate">
              {items ? `${items.length} betaling${items.length === 1 ? '' : 'en'}` : 'Laden…'}
            </p>
          </div>
        </div>
        <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-3"
          style={{ overscrollBehavior: 'contain', WebkitOverflowScrolling: 'touch' }}>
          {err && <p className="text-red-500 text-sm py-4" data-testid="tk-history-error">{err}</p>}
          {!items && !err && (
            <div className="py-10 flex items-center justify-center">
              <Loader2 className="w-7 h-7 animate-spin text-orange-500" />
            </div>
          )}
          {items && items.length === 0 && (
            <div className="py-10 text-center text-slate-400" data-testid="tk-history-empty">
              <Receipt className="w-10 h-10 mx-auto mb-2 opacity-50" />
              <p>Nog geen betalingen.</p>
            </div>
          )}
          {items && items.map((p) => {
            const unconfirmed = isUnconfirmedPin(p);
            return (
            <div key={p.id} className="py-3 border-b border-slate-100 last:border-0 flex items-start gap-3"
              data-testid={`tk-history-row-${p.id}`}>
              {unconfirmed
                ? <AlertCircle className="w-5 h-5 text-amber-600 mt-0.5 shrink-0" />
                : <CheckCircle2 className="w-5 h-5 text-emerald-500 mt-0.5 shrink-0" />}
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <p className="font-extrabold text-slate-900">{fmtMoney(p.amount, p.currency)}</p>
                  <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded bg-orange-100 text-orange-700">{p.category}</span>
                  <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded bg-slate-100 text-slate-600">{p.method}</span>
                  {unconfirmed && <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded bg-amber-100 text-amber-800">{unconfirmedPinLabel(p)}</span>}
                </div>
                <p className="text-xs text-slate-500 mt-1">
                  {new Date(p.paid_at).toLocaleDateString('nl-NL', { day: 'numeric', month: 'short', year: 'numeric' })}
                  {!unconfirmed && <> · {p.receipt_number}</>}
                  {p.period_month ? ` · ${MONTHS_NL[p.period_month - 1]} ${p.period_year}` : ''}
                </p>
                {unconfirmed && <p className="text-xs text-amber-800 mt-1">Geen betaalbevestiging. Neem contact op met de beheerder voordat u opnieuw betaalt.</p>}
                {!unconfirmed && (p.received_by || p.approved_by) && (
                  <p className="text-[11px] text-slate-400 mt-0.5">
                    {p.received_by ? <>Ontvangen door <b className="text-slate-600">{p.received_by}</b></> : null}
                    {p.received_by && p.approved_by && p.received_by !== p.approved_by ? ' · ' : ''}
                    {p.approved_by && p.approved_by !== p.received_by ? <>Goedgekeurd door <b className="text-slate-600">{p.approved_by}</b></> : null}
                  </p>
                )}
              </div>
              {!unconfirmed && <KioskReceiptImageButton paymentId={p.id} filename={`bon-${p.receipt_number || p.id}.jpg`}
                testId={`tk-history-image-${p.id}`}
                className="px-2.5 h-8 rounded-lg bg-orange-500 hover:bg-orange-600 text-white font-bold text-xs flex items-center gap-1 shrink-0 disabled:opacity-50">
                <Printer className="w-3 h-3" /> Bon
              </KioskReceiptImageButton>}
            </div>
          ); })}
        </div>
      </div>
    </div>
  );
}

// =====================================================================
// PAID — succes-scherm
// =====================================================================
export function PaidView({ onContinue, method }) {
  const pendingPin = method === 'pin';
  return (
    <div className="h-full w-full flex items-center justify-center px-5 py-10" data-testid="tk-paid">
      <motion.div
        initial={{ scale: 0.7, opacity: 0 }} animate={{ scale: 1, opacity: 1 }}
        transition={{ type: 'spring', stiffness: 220, damping: 18 }}
        className="bg-white rounded-3xl shadow-2xl p-8 sm:p-10 text-center max-w-md w-full">
        <motion.div
          initial={{ scale: 0 }} animate={{ scale: 1 }}
          transition={{ delay: 0.15, type: 'spring', stiffness: 200 }}
          className={`w-24 h-24 rounded-full ${pendingPin ? 'bg-amber-100' : 'bg-emerald-100'} flex items-center justify-center mx-auto mb-4`}>
          <CheckCircle2 className={`w-14 h-14 ${pendingPin ? 'text-amber-600' : 'text-emerald-500'}`} strokeWidth={2.5} />
        </motion.div>
        <h2 className="text-3xl font-black text-slate-900">{pendingPin ? 'Melding verstuurd' : 'Betaling gelukt'}</h2>
        <p className="text-sm text-slate-500 mt-2 max-w-xs mx-auto">
          {pendingPin
            ? 'De beheerder controleert uw melding. De pinautomaat is niet gestart en er is geen betaling bevestigd.'
            : 'Bedankt voor uw betaling. De kwitantie wordt automatisch naar uw e-mail gestuurd.'}
        </p>
        <button onClick={onContinue} data-testid="tk-paid-continue"
          className="mt-6 h-14 px-10 rounded-2xl bg-gradient-to-r from-[#FF8A3D] to-[#FF5C00] text-white font-black text-base shadow-lg active:scale-95 transition">
          Klaar
        </button>
      </motion.div>
    </div>
  );
}

// =====================================================================
// MAINTENANCE — form
// =====================================================================
function MaintenanceView({ onBack, onDone }) {
  const [data, setData] = useState({ title: '', description: '', priority: 'medium' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async () => {
    if (!data.title.trim()) { setError('Geef uw probleem een korte titel.'); return; }
    setBusy(true); setError('');
    try { await api.post('/tenant-portal/maintenance', data); onDone(); }
    catch (e) { setError(formatError(e)); }
    finally { setBusy(false); }
  };
  return (
    <div className="min-h-full w-full px-4 sm:px-6 py-5 sm:py-8" data-testid="tk-maintenance">
      <div className="max-w-2xl mx-auto">
        <button onClick={onBack} data-testid="tk-mt-back"
          className="inline-flex items-center gap-1 text-xs font-black uppercase tracking-widest text-white/85 hover:text-white mb-4">
          <ArrowLeft className="w-3.5 h-3.5" /> Terug
        </button>
        <h2 className="text-3xl sm:text-4xl font-black text-white tracking-tight">Onderhoud melden</h2>
        <p className="text-sm text-white/85 mt-1 mb-5">De beheerder krijgt direct een melding.</p>
        <div className="bg-white rounded-3xl shadow-xl p-5 sm:p-6 space-y-4">
          <div>
            <label className="text-[11px] font-black uppercase tracking-widest text-slate-500">Wat is er aan de hand?</label>
            <input value={data.title} onChange={(e) => setData({ ...data, title: e.target.value })}
              placeholder="bv. Kraan lekt" data-testid="tk-mt-title"
              className="mt-1 w-full h-12 px-4 rounded-xl border-2 border-slate-100 focus:border-[#FF5C00] outline-none text-base" />
          </div>
          <div>
            <label className="text-[11px] font-black uppercase tracking-widest text-slate-500">Details</label>
            <textarea value={data.description} onChange={(e) => setData({ ...data, description: e.target.value })}
              rows={4} placeholder="Beschrijf het probleem…" data-testid="tk-mt-desc"
              className="mt-1 w-full px-4 py-3 rounded-xl border-2 border-slate-100 focus:border-[#FF5C00] outline-none resize-none" />
          </div>
          <div>
            <label className="text-[11px] font-black uppercase tracking-widest text-slate-500">Urgentie</label>
            <div className="mt-1 grid grid-cols-3 gap-2">
              {[
                { v: 'low', l: 'Laag' },
                { v: 'medium', l: 'Normaal' },
                { v: 'high', l: 'Dringend' },
              ].map((opt) => (
                <button key={opt.v} onClick={() => setData({ ...data, priority: opt.v })}
                  data-testid={`tk-mt-prio-${opt.v}`}
                  className={`h-12 rounded-xl font-bold text-sm transition active:scale-95 ${
                    data.priority === opt.v
                      ? 'bg-[#FF5C00] text-white shadow-md'
                      : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                  }`}>
                  {opt.l}
                </button>
              ))}
            </div>
          </div>
          {error && <p className="text-xs font-bold text-red-600">{error}</p>}
          <button onClick={submit} disabled={busy}
            data-testid="tk-mt-submit"
            className="w-full h-14 rounded-2xl bg-gradient-to-r from-[#FF8A3D] to-[#FF5C00] text-white font-black text-base shadow-md active:scale-95 transition disabled:opacity-50">
            {busy ? <Loader2 className="w-5 h-5 animate-spin mx-auto" /> : 'Melding versturen'}
          </button>
        </div>
      </div>
    </div>
  );
}

// =====================================================================
// ME — Mijn gegevens
// =====================================================================
function InfoCard({ label, value, accent }) {
  const cls = accent === 'red' ? 'text-red-600' : accent === 'emerald' ? 'text-emerald-600' : 'text-slate-900';
  return (
    <div className="bg-white rounded-2xl shadow-md p-4 flex items-center justify-between gap-3">
      <p className="text-[11px] font-black uppercase tracking-widest text-slate-500">{label}</p>
      <p className={`text-sm font-black ${cls} text-right truncate`}>{value}</p>
    </div>
  );
}
function MeView({ overview, onBack }) {
  if (!overview) return null;
  const { tenant, apartment, balance } = overview;
  return (
    <div className="min-h-full w-full px-4 sm:px-6 py-5 sm:py-8" data-testid="tk-me">
      <div className="max-w-2xl mx-auto">
        <button onClick={onBack} data-testid="tk-me-back"
          className="inline-flex items-center gap-1 text-xs font-black uppercase tracking-widest text-white/85 hover:text-white mb-4">
          <ArrowLeft className="w-3.5 h-3.5" /> Terug
        </button>
        <h2 className="text-3xl sm:text-4xl font-black text-white tracking-tight">Mijn gegevens</h2>
        <p className="text-sm text-white/85 mt-1 mb-5">Uw contract & contactinfo.</p>
        <div className="space-y-2.5">
          <InfoCard label="Naam" value={tenant?.name || '—'} />
          <InfoCard label="E-mail" value={tenant?.email || '—'} />
          <InfoCard label="Telefoon" value={tenant?.phone || '—'} />
          <InfoCard label="Appartement"
            value={apartment ? `${apartment.number}${apartment.address ? ' · ' + apartment.address : ''}` : '—'} />
          <InfoCard label="Maandhuur"
            value={apartment ? fmtMoney(apartment.rent_amount, apartment.currency) : '—'} />
          <InfoCard label="Saldo"
            value={fmtMoney(overview?.total_due || 0, balance?.currency || 'SRD')}
            accent={overview?.is_paid === false ? 'red' : 'emerald'} />
        </div>
      </div>
    </div>
  );
}

// =====================================================================
// CONTACT
// =====================================================================
function ContactView({ overview, branding }) {
  const co = overview?.company || {};
  const phone = co.phone || branding?.contact_phone || branding?.phone || '';
  const wa = co.whatsapp || branding?.whatsapp_number || phone;
  const email = co.email || branding?.contact_email || branding?.email || '';
  return (
    <div className="min-h-full w-full px-4 sm:px-6 py-3" data-testid="tk-contact">
      <div className="max-w-2xl mx-auto">
        <h2 className="text-2xl sm:text-3xl font-black text-white tracking-tight">Contact</h2>
        <p className="text-sm text-white/85 mt-1 mb-5">Direct in contact met uw beheerder.</p>
        <div className="space-y-2.5">
          {phone ? (
            <>
              <a href={`tel:${phone}`} data-testid="tk-call"
                className="block bg-white rounded-2xl shadow-lg active:shadow-md p-4 flex items-center gap-4">
                <div className="w-12 h-12 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center"><Phone className="w-6 h-6" /></div>
                <div><p className="text-base font-black text-slate-900">Bel beheerder</p><p className="text-xs text-slate-500">{phone}</p></div>
              </a>
              <a href={`https://wa.me/${String(wa).replace(/[^\d]/g, '')}`} target="_blank" rel="noopener noreferrer"
                data-testid="tk-whatsapp"
                className="block bg-white rounded-2xl shadow-lg active:shadow-md p-4 flex items-center gap-4">
                <div className="w-12 h-12 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center"><Phone className="w-6 h-6" /></div>
                <div><p className="text-base font-black text-slate-900">WhatsApp beheerder</p><p className="text-xs text-slate-500">Open chat</p></div>
              </a>
            </>
          ) : null}
          {email && (
            <a href={`mailto:${email}`} data-testid="tk-mail"
              className="block bg-white rounded-2xl shadow-lg active:shadow-md p-4 flex items-center gap-4">
              <div className="w-12 h-12 rounded-xl bg-sky-50 text-sky-600 flex items-center justify-center"><Mail className="w-6 h-6" /></div>
              <div><p className="text-base font-black text-slate-900">E-mail beheerder</p><p className="text-xs text-slate-500">{email}</p></div>
            </a>
          )}
          {!phone && !email && (
            <div className="bg-white rounded-2xl p-6 text-center shadow-lg">
              <p className="text-sm font-black text-slate-900">Geen contactgegevens beschikbaar.</p>
              <p className="text-xs text-slate-500 mt-1">Vraag uw beheerder om deze in te stellen.</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// =====================================================================
// COMPANY PAIRING
// =====================================================================
function CompanyPicker({ onPicked }) {
  const [pairing, setPairing] = useState(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    let timer;
    setPairing(null);
    setError('');
    const start = async () => {
      try {
        const { data } = await api.post('/tenant-kiosk/pairing');
        if (!active) return;
        const url = new URL('/qr-link', window.location.origin);
        url.searchParams.set('token', data.token);
        url.searchParams.set('type', 'tenant-kiosk');
        setPairing(url.toString());
        const poll = async () => {
          try {
            const result = await api.get(`/tenant-kiosk/pairing/${encodeURIComponent(data.token)}`);
            if (!active) return;
            if (result.data.status === 'claimed') {
              const { data: company } = await api.get(`/public/companies/${encodeURIComponent(result.data.slug)}/branding`);
              if (!active) return;
              localStorage.setItem(TENANT_KIOSK_COMPANY_KEY, company.slug);
              applyBranding(company);
              onPicked(company);
              return;
            }
            timer = setTimeout(poll, 2000);
          } catch (e) {
            if (!active) return;
            if (e?.response?.status === 404) {
              setAttempt((value) => value + 1);
            } else {
              setError(formatError(e, 'De kiosk kon niet worden gekoppeld.'));
            }
          }
        };
        timer = setTimeout(poll, 2000);
      } catch (e) {
        if (active) setError(formatError(e, 'De QR-code kon niet worden geladen.'));
      }
    };
    start();
    return () => { active = false; clearTimeout(timer); };
  }, [attempt, onPicked]);

  return (
    <div className="min-h-full w-full flex flex-col items-center justify-center px-5 py-10"
      data-testid="tk-company-picker">
      <div className="w-full max-w-md bg-white rounded-3xl shadow-2xl p-6 sm:p-8 text-center">
        <div className="w-16 h-16 rounded-2xl bg-orange-50 mx-auto flex items-center justify-center mb-4">
          <Building2 className="w-8 h-8 text-[#FF5C00]" />
        </div>
        <h2 className="text-2xl font-black text-slate-900">Huurderskiosk activeren</h2>
        <p className="text-sm text-slate-500 mt-2 mb-5">
          Laat de beheerder deze QR-code met een telefoon scannen en de koppeling bevestigen.
        </p>
        {pairing && !error ? (
          <div className="inline-flex p-4 bg-white border-2 border-slate-100 rounded-2xl" data-testid="tk-pairing-qr">
            <QRCodeSVG value={pairing} size={220} style={{ maxWidth: '100%', height: 'auto' }} />
          </div>
        ) : !error ? <Loader2 className="w-8 h-8 animate-spin mx-auto text-[#FF5C00]" /> : null}
        {error ? (
          <div role="alert" className="mt-4">
            <p className="text-sm font-bold text-red-600">{error}</p>
            <button onClick={() => setAttempt((value) => value + 1)}
              className="mt-3 rounded-xl bg-[#FF5C00] text-white font-bold px-5 py-3">Opnieuw proberen</button>
          </div>
        ) : <p className="text-xs font-bold text-slate-400 mt-4">Wachten op bevestiging van de beheerder…</p>}
      </div>
    </div>
  );
}

// =====================================================================
// KIOSK SHELL — bovenbalk + onderbalk in dezelfde stijl als de beheerkiosk
// =====================================================================
function TenantTopBar({ branding, subtitle, right }) {
  return (
    <header className="kiosk-chrome fixed top-0 left-0 right-0 z-[100] flex items-center gap-3 md:gap-6 px-3 py-2 md:py-3 bg-[#FF6B1A] border-b border-[#E04E00]/40 shadow-md"
      style={{ paddingTop: 'calc(var(--kiosk-sat, 0px) + 8px)' }}
      data-testid="tk-topbar">
      <div className="flex items-center gap-3 min-w-0">
        {branding?.logo_url ? (
          <img loading="lazy" src={resolveLogoUrl(branding.logo_url)} alt="logo" className="w-10 h-10 object-contain rounded-xl bg-white/95 p-1" />
        ) : (
          <HomeIcon className="w-8 h-8 text-white" strokeWidth={2.4} />
        )}
        <h1 className="text-xl md:text-2xl lg:text-3xl font-black text-white tracking-tight truncate" data-testid="tk-welcome">
          {branding?.app_name || branding?.name || 'Huurder Kiosk'}
        </h1>
      </div>
      <div className="hidden md:flex flex-1 items-center gap-2 min-w-0 text-white/95 font-bold text-sm">
        <MapPin className="w-4 h-4 shrink-0" />
        <span className="truncate">{[branding?.address, subtitle].filter(Boolean).join(' • ')}</span>
      </div>
      <div className="flex-1 md:flex-none flex items-center justify-end gap-2">{right}</div>
    </header>
  );
}

function TenantBarBtn({ dir, onClick, disabled }) {
  const Icon = dir === 'back' ? ChevronLeft : ChevronRight;
  return (
    <button onClick={onClick} disabled={disabled} data-testid={`tk-bar-${dir}`}
      className="shrink-0 w-16 flex flex-col items-center justify-center gap-0.5 rounded-xl py-2.5 text-[#F26A12] bg-white font-semibold text-[10px] lg:text-xs disabled:opacity-35 active:scale-95 transition">
      <Icon className="w-7 h-7" />
      {dir === 'back' ? 'Terug' : 'Volgende'}
    </button>
  );
}

function TenantBottomBar({ items, onBack, onNext, canBack, canNext, keyboardOpen }) {
  if (keyboardOpen) return null;
  return (
    <nav className="fixed bottom-0 left-0 right-0 z-[110] border-t bg-[#FF6B1A] border-[#E04E00]/40 shadow-[0_-8px_24px_-12px_rgba(0,0,0,0.35)]"
      style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}
      data-testid="tk-bottombar">
      <div className="flex items-stretch gap-1 px-2 py-2">
        <TenantBarBtn dir="back" onClick={onBack} disabled={!canBack} />
        {items.map((it) => (
          <button key={it.id} onClick={it.onClick} data-testid={`tk-nav-${it.id}`}
            className={`flex-1 min-w-0 flex flex-col items-center justify-center gap-1 rounded-xl py-2 px-1 transition ${
              it.active ? 'bg-white text-[#F26A12] shadow-md' : 'text-white bg-white/[0.06] hover:bg-white/15'
            }`}>
            <it.icon className="w-6 h-6" strokeWidth={1.8} />
            <span className="text-[10px] lg:text-[11px] xl:text-sm font-semibold truncate max-w-full">{it.label}</span>
          </button>
        ))}
        <TenantBarBtn dir="next" onClick={onNext} disabled={!canNext} />
      </div>
    </nav>
  );
}

// =====================================================================
// CONTAINER
// =====================================================================
export default function TenantKioskLayout() {
  useHidePwaSplash();
  const keyboardOpen = useKeyboardOpen();
  const [searchParams] = useSearchParams();
  const aptId = searchParams.get('apt');
  const tenantIdParam = searchParams.get('t');
  const isGenericKiosk = window.location.pathname.replace(/\/+$/, '') === '/kiosk/huurder'
    && !aptId && !tenantIdParam;
  const [authed, setAuthed] = useState(() => !!localStorage.getItem(TENANT_TOKEN_KEY));
  const [view, setView] = useState('dashboard');
  const viewHistory = useRef({ entries: ['dashboard'], index: 0 });
  const [, setViewHistoryTick] = useState(0);
  const [loginMode, setLoginMode] = useState('pin');
  const [payload, setPayload] = useState(null);  // payment-flow draft = useState(null);  // payment-flow draft
  const [completedPaymentMethod, setCompletedPaymentMethod] = useState(null);
  const [overview, setOverview] = useState(null);
  const [loading, setLoading] = useState(false);
  const [prefill, setPrefill] = useState(null);
  const [tenantSetup, setTenantSetup] = useState(null); // { tenant_id, name, has_pin }
  const [branding, setBranding] = useState(() => isGenericKiosk ? null : readCachedBranding());
  const navigateView = (nextView, { reset = false, replace = false } = {}) => {
    const history = viewHistory.current;
    if (reset) {
      history.entries = [nextView];
      history.index = 0;
    } else {
      history.entries = history.entries.slice(0, history.index + 1);
      if (replace && history.entries.length) history.entries[history.index] = nextView;
      else if (history.entries[history.entries.length - 1] !== nextView) history.entries.push(nextView);
      history.index = history.entries.length - 1;
    }
    setView(nextView);
    setViewHistoryTick((tick) => tick + 1);
  };
  const goViewBack = () => {
    const history = viewHistory.current;
    if (history.index > 0) {
      history.index -= 1;
      setView(history.entries[history.index]);
    } else if (view !== 'dashboard') {
      history.entries = ['dashboard', view];
      history.index = 0;
      setView('dashboard');
    }
    setViewHistoryTick((tick) => tick + 1);
  };
  const goViewNext = () => {
    const history = viewHistory.current;
    if (history.index >= history.entries.length - 1) return;
    history.index += 1;
    setView(history.entries[history.index]);
    setViewHistoryTick((tick) => tick + 1);
  };
  useEffect(() => {
    if (authed) return;
    viewHistory.current = { entries: ['dashboard'], index: 0 };
    setView('dashboard');
    setViewHistoryTick((tick) => tick + 1);
  }, [authed]);

  // 1) Branding laden — primary color toepassen voor de hele kiosk-achtergrond
  const [needsCompanyPick, setNeedsCompanyPick] = useState(false);
  const [brandingLoading, setBrandingLoading] = useState(true);
  const [brandingError, setBrandingError] = useState('');
  const [brandingAttempt, setBrandingAttempt] = useState(0);
  const handleCompanyPicked = useCallback((data) => {
    setBranding(data);
    setNeedsCompanyPick(false);
  }, []);
  useEffect(() => {
    let alive = true;
    (async () => {
      setBrandingLoading(true);
      setBrandingError('');
      if (isGenericKiosk) {
        const pairedSlug = localStorage.getItem(TENANT_KIOSK_COMPANY_KEY);
        if (!pairedSlug) {
          setNeedsCompanyPick(true);
          setBrandingLoading(false);
          return;
        }
        try {
          const { data } = await api.get(`/public/companies/${encodeURIComponent(pairedSlug)}/branding`);
          if (!alive) return;
          applyBranding(data);
          setBranding(data);
          setNeedsCompanyPick(false);
        } catch (e) {
          if (alive) setBrandingError(formatError(e, 'Bedrijf kon niet worden geladen.'));
        } finally {
          if (alive) setBrandingLoading(false);
        }
        return;
      }
      const slug = detectCompanySlug();
      let data = slug ? await fetchBranding(slug) : null;
      if (!data) data = await fetchBrandingByHost();
      // Single-tenant fallback: als er maar één bedrijf is, gebruik dat automatisch.
      if (!data) {
        try {
          const { data: def } = await api.get('/public/branding-default');
          if (def) data = def;
        } catch { /* geen single-tenant — ga door naar picker */ }
      }
      if (!alive) return;
      if (data) {
        applyBranding(data);
        setBranding(data);
        setNeedsCompanyPick(false);
      } else if (!aptId && !tenantIdParam) {
        // Geen context én geen QR — toon picker.
        setNeedsCompanyPick(true);
      }
      setBrandingLoading(false);
    })();
    return () => { alive = false; };
  }, [aptId, tenantIdParam, isGenericKiosk, brandingAttempt]);

  // 2a) QR-mode prefill via ?apt= (legacy: hele appartement)
  useEffect(() => {
    if (!aptId || authed) return;
    let alive = true;
    (async () => {
      try {
        const { data } = await api.get(`/tenant-portal/lookup-apartment/${aptId}`);
        if (!alive) return;
        setPrefill({
          email: data.tenant?.email || '',
          firstName: data.tenant?.first_name || '',
          apartmentNumber: data.apartment?.number || '',
        });
      } catch {
        if (alive) setPrefill(null);
      }
    })();
    return () => { alive = false; };
  }, [aptId, authed]);

  // 2b) Persoonlijke huurder-QR via ?t=<tenant_id>
  //     - Eerste scan zonder PIN → setup-mode (huurder kiest eigen 4-cijferige PIN)
  //     - Volgende scans / bestaande PIN → normale PIN-login pre-filled
  useEffect(() => {
    if (!tenantIdParam || authed) return;
    let alive = true;
    (async () => {
      try {
        const { data } = await api.get(`/tenant-portal/welcome/${tenantIdParam}`);
        if (!alive) return;
        if (data.company?.branding) {
          applyBranding({ ...data.company.branding, id: data.company.id, name: data.company.name, slug: data.company.slug });
          setBranding({ ...data.company.branding, id: data.company.id, name: data.company.name, slug: data.company.slug });
          setNeedsCompanyPick(false);
        }
        setTenantSetup({
          tenant_id: data.tenant_id,
          name: data.tenant_name,
          firstName: (data.tenant_name || '').split(' ')[0],
          has_pin: !!data.has_pin,
        });
      } catch {
        if (alive) setTenantSetup(null);
      }
    })();
    return () => { alive = false; };
  }, [tenantIdParam, authed]);

  // 3) Overview laden na login
  const loadOverview = useCallback(async (quiet = false) => {
    if (!authed) return;
    if (!quiet) setLoading(true);
    try {
      const { data } = await api.get('/tenant-portal/overview');
      setOverview(data);
    } catch (e) {
      if (e?.response?.status === 401) {
        localStorage.removeItem(TENANT_TOKEN_KEY);
        setAuthed(false);
      }
    } finally { if (!quiet) setLoading(false); }
  }, [authed]);
  useEffect(() => {
    if (!authed) return undefined;
    loadOverview();
    startTenantLive();
    const refresh = () => loadOverview(true);
    window.addEventListener('surirent:tenant-live-change', refresh);
    return () => {
      window.removeEventListener('surirent:tenant-live-change', refresh);
      stopTenantLive();
    };
  }, [authed, loadOverview]);

  const logout = () => {
    api.post('/tenant-portal/logout').catch(() => {});
    localStorage.removeItem(TENANT_TOKEN_KEY);
    setAuthed(false);
    navigateView('dashboard', { reset: true });
  };

  // Branded background — gebruik primary color als orange-fallback.
  const primary = branding?.primary_color || '#FF5C00';
  // Voor de PIN-login en company-picker laten we scrollen toe (de keypad
  // kan op kleine viewports langer zijn dan het scherm). Voor de authed
  // kiosk-views willen we exact het volle viewport gebruiken zonder dat
  // er onderaan oranje leegte overblijft — daarom `overflow: hidden`.
  const wrapper = {
    position: 'fixed', inset: 0,
    background: `linear-gradient(155deg, ${primary} 0%, ${primary} 55%, rgba(0,0,0,0.18) 100%), ${primary}`,
    overflowY: 'auto', WebkitOverflowScrolling: 'touch',
    paddingTop: 'var(--kiosk-sat)',
    paddingLeft: 'env(safe-area-inset-left, 0px)',
    paddingRight: 'env(safe-area-inset-right, 0px)',
  };
  // Voor de authed kiosk-views willen we op tablets exact het volle viewport
  // gebruiken zonder onderaan oranje leegte. Op phones kan de inhoud (financieel
  // overzicht + balans-kaart + secundaire tegels) echter langer zijn dan het
  // scherm — daarom houden we scrolling AAN zodat niets weggeknipt wordt.
  // (Eerder stond hier `overflowY: 'hidden'` wat content op kleine schermen
  // onzichtbaar maakte.)
  const wrapperLocked = { ...wrapper, overflowY: 'auto' };

  useEffect(() => {
    // document.title wordt centraal beheerd door usePwaManifest()
    document.documentElement.style.backgroundColor = primary;
    document.body.style.backgroundColor = primary;
    return () => {
      document.documentElement.style.backgroundColor = '';
      document.body.style.backgroundColor = '';
    };
  }, [primary]);

  const FOOTER_H = 64;
  const Footer = ({ withLogout = true }) => (
    <div className="fixed bottom-0 left-0 right-0 z-40 bg-white shadow-[0_-8px_24px_-12px_rgba(0,0,0,0.25)]"
      style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}
      data-testid="tk-footer">
      <div className="flex items-center justify-between px-4 sm:px-6 h-16">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0 text-white"
            style={{ backgroundColor: primary }}>
            <Building2 className="w-5 h-5" />
          </div>
          <span className="text-sm font-black text-slate-800 truncate" data-testid="tk-footer-company">
            {branding?.app_name || branding?.name || 'Huurder Kiosk'}
          </span>
        </div>
        <div className="flex items-center gap-3">
          {authed && overview?.tenant?.name && (
            <span className="hidden sm:inline text-sm font-bold text-slate-500 truncate max-w-[180px]">
              {overview.tenant.name}
            </span>
          )}
          {withLogout && (
            <button onClick={authed ? logout : () => setLoginMode('pin')}
              data-testid="tk-logout"
              className="bg-slate-200 hover:bg-slate-300 text-slate-700 font-black rounded-lg px-4 py-2 text-sm inline-flex items-center gap-1.5">
              <LogOut className="w-4 h-4" /> Uit
            </button>
          )}
        </div>
      </div>
    </div>
  );

  // --- Not authed: show PIN-only login (or company picker if no context) ---
  if (!authed) {
    const nfcOn = loginMode === 'nfc';
    return (
      <div style={wrapper} className="flex flex-col">
        <TenantTopBar branding={branding} subtitle={nfcOn ? 'Inloggen met NFC' : 'Kies uw appartement'} />
        <div className="flex-1" style={{ paddingTop: 'calc(var(--kiosk-sat, 0px) + 72px)', paddingBottom: 96 }}>
          <AnimatePresence mode="wait">
            <motion.div key={brandingLoading ? 'loading' : brandingError ? 'error' : needsCompanyPick ? 'picker' : 'login'} variants={slideVariants}
              initial="enter" animate="center" exit="exit"
              transition={{ duration: 0.25 }}
              className="min-h-full w-full">
              {brandingLoading ? (
                <div className="flex justify-center p-12"><Loader2 className="w-10 h-10 animate-spin text-white" /></div>
              ) : brandingError ? (
                <div role="alert" className="mx-auto max-w-md rounded-3xl bg-white p-8 text-center">
                  <p className="font-bold text-red-600">{brandingError}</p>
                  <button className="mt-4 rounded-xl bg-[#FF5C00] px-5 py-3 font-bold text-white"
                    onClick={() => setBrandingAttempt((value) => value + 1)}>Opnieuw proberen</button>
                </div>
              ) : needsCompanyPick && !prefill?.email && !tenantSetup ? (
                <CompanyPicker onPicked={handleCompanyPicked} />
              ) : (
                <LoginView branding={branding} mode={loginMode}
                  prefill={prefill || (tenantSetup ? { firstName: tenantSetup.firstName } : null)}
                  onLoggedIn={() => setAuthed(true)} />
              )}
            </motion.div>
          </AnimatePresence>
        </div>
        {!brandingLoading && !brandingError && !needsCompanyPick && <TenantBottomBar
          keyboardOpen={keyboardOpen}
          canBack={nfcOn} canNext={!nfcOn}
          onBack={() => setLoginMode('pin')} onNext={() => setLoginMode('nfc')}
          items={[
            { id: 'pin', label: 'Appartement', icon: HomeIcon, active: !nfcOn, onClick: () => setLoginMode('pin') },
            { id: 'nfc', label: 'NFC', icon: Smartphone, active: nfcOn, onClick: () => setLoginMode('nfc') },
            { id: 'close', label: 'Sluiten', icon: X, onClick: () => { setLoginMode('pin'); window.scrollTo?.(0, 0); } },
          ]} />}
      </div>
    );
  }

  // --- Loading overview ---
  if (loading || !overview) {
    return (
      <div style={wrapper} className="flex items-center justify-center">
        <Loader2 className="w-10 h-10 animate-spin text-white" />
      </div>
    );
  }

  // --- Authed views ---
  return (
    <div style={wrapperLocked} className="flex flex-col relative">
      <TenantTopBar branding={branding}
        subtitle={overview?.tenant?.apartment_number || overview?.tenant?.apartment || ''}
        right={(
          <button onClick={logout} data-testid="tk-logout" title="Uitloggen"
            className="bg-white/95 hover:bg-white text-[#F26A12] font-black rounded-full pl-3 pr-4 py-2 text-xs inline-flex items-center gap-1.5 shadow">
            <LogOut className="w-4 h-4" /> Uitloggen
          </button>
        )} />
      <div className="flex-1 min-h-0 flex flex-col" style={{ paddingTop: 'calc(var(--kiosk-sat, 0px) + 72px)', paddingBottom: 96 }}>
        <AnimatePresence mode="wait">
          <motion.div key={view} variants={slideVariants}
            initial="enter" animate="center" exit="exit"
            transition={{ duration: 0.25 }}
            className="w-full flex flex-col md:h-full">
            {view === 'dashboard' && (
              <DashboardView overview={overview}
                onAction={navigateView}
                onHistory={() => navigateView('history')} />
            )}
            {view === 'pay' && (
              <TenantPaySelect overview={overview}
                onBack={goViewBack}
                onConfirm={(p) => { setPayload(p); navigateView('pay-method'); }} />
            )}
            {view === 'pay-method' && payload && (
              <TenantPayMethod payload={payload} overview={overview}
                onBack={goViewBack}
                onConfirm={(p) => {
                  setPayload(p);
                  if (p.method === 'bank') navigateView('pay-bank');
                  else navigateView('pay-confirm');
                }} />
            )}
            {view === 'pay-bank' && payload && (
              <TenantPayBank payload={payload} overview={overview} branding={branding}
                onBack={goViewBack}
                onConfirm={(p) => { setPayload(p); navigateView('pay-confirm'); }} />
            )}
            {view === 'pay-confirm' && payload && (
              <TenantPayConfirm payload={payload} overview={overview}
                onBack={goViewBack}
                onPaid={() => {
                  setCompletedPaymentMethod(payload.method);
                  viewHistory.current = { entries: ['dashboard', 'paid'], index: 1 };
                  setView('paid');
                  setViewHistoryTick((tick) => tick + 1);
                  setPayload(null);
                  loadOverview();
                }} />
            )}
            {view === 'paid' && <PaidView method={completedPaymentMethod} onContinue={() => navigateView('dashboard', { reset: true })} />}
            {view === 'history' && (
              <TenantHistoryView overview={overview} onBack={goViewBack} />
            )}
            {view === 'maintenance' && (
              <MaintenanceView onBack={goViewBack}
                onDone={goViewBack} />
            )}
            {view === 'me' && <MeView overview={overview} onBack={goViewBack} />}
            {view === 'contact' && (
              <ContactView overview={overview} branding={branding}
                onBack={goViewBack} />
            )}
          </motion.div>
        </AnimatePresence>
      </div>
      <TenantBottomBar
        keyboardOpen={keyboardOpen}
        canBack={viewHistory.current.index > 0 || view !== 'dashboard'}
        canNext={viewHistory.current.index < viewHistory.current.entries.length - 1}
        onBack={goViewBack} onNext={goViewNext}
        items={[
          { id: 'dashboard', label: 'Overzicht', icon: Wallet, active: view === 'dashboard', onClick: () => navigateView('dashboard') },
          { id: 'pay', label: 'Betalen', icon: CreditCard, active: view.startsWith('pay'), onClick: () => navigateView('pay') },
          { id: 'history', label: 'Geschiedenis', icon: Receipt, active: view === 'history', onClick: () => navigateView('history') },
          { id: 'maintenance', label: 'Onderhoud', icon: Wrench, active: view === 'maintenance', onClick: () => navigateView('maintenance') },
          { id: 'me', label: 'Gegevens', icon: User, active: view === 'me', onClick: () => navigateView('me') },
          { id: 'contact', label: 'Contact', icon: Phone, active: view === 'contact', onClick: () => navigateView('contact') },
        ]} />
    </div>
  );
}
