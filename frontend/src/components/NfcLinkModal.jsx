import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2, ChevronRight, Loader2, Nfc, Search, Users, X } from 'lucide-react';
import { api } from '../lib/api';
import { subscribeNfc } from '../lib/nfc-bus';
import { TenantPhoto } from './KioskFx';
import { UiBar, UiHero } from './KioskInvoicesUi';
import useVisualViewportPosition from '../lib/use-visual-viewport-position';
import { useWhitePageBehindModal } from '../lib/ios-status-bar';

// Koppelscherm: onbekende NFC-tag → huurder kiezen → opslaan.
export function NfcLinkModal({ uid: initialUid, onLinked, onClose, whiteBackground = true }) {
  const [uid, setUid] = useState(initialUid || '');
  const [apts, setApts] = useState(null);
  const [q, setQ] = useState('');
  const [pick, setPick] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [clash, setClash] = useState('');
  const sheetRef = useRef(null);
  useVisualViewportPosition(sheetRef);
  useWhitePageBehindModal(639, whiteBackground);

  const [linkedTo, setLinkedTo] = useState('');
  useEffect(() => subscribeNfc((id) => { setUid(id); setErr(''); setClash(''); }), []);
  // Gescande tag al gekoppeld? Toon aan wie (koppelen zet hem dan over).
  useEffect(() => {
    setLinkedTo('');
    if (!uid) return;
    api.post('/kiosk/nfc-lookup', { card_id: uid }).then(({ data }) => setLinkedTo(data?.found ? (data.tenant?.name || 'een huurder') : '')).catch(() => {});
  }, [uid]);
  useEffect(() => {
    api.get('/kiosk/apartments').then(({ data }) => setApts((data || []).filter((a) => a.tenant_id))).catch(() => setApts([]));
  }, []);

  const list = useMemo(() => {
    const n = q.trim().toLowerCase();
    return (apts || []).filter((a) => !n || `${a.tenant_name || ''} ${a.number || ''}`.toLowerCase().includes(n)).slice(0, 60);
  }, [apts, q]);

  const save = async (replace = false) => {
    setBusy(true); setErr('');
    try {
      const { data } = await api.post('/kiosk/nfc-link', { card_id: uid, tenant_id: pick.tenant_id, replace });
      onLinked(data);
    } catch (e) {
      if (e?.response?.status === 409) setClash(e.response.data?.detail || 'Tag al gekoppeld');
      else setErr(e?.response?.data?.detail || 'Opslaan mislukt');
    } finally { setBusy(false); }
  };

  return createPortal((
    <div className="keyboard-opaque-backdrop fixed inset-0 z-[140] overflow-hidden bg-white sm:bg-black/50 sm:backdrop-blur-md flex flex-col sm:items-center sm:justify-center sm:p-4" data-testid="nfc-link-modal"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={sheetRef} className="kiosk-standard-form kiosk-management-popup kiosk-management-narrow kiosk-nfc-popup absolute inset-x-0 top-0 w-full h-full sm:static sm:inset-auto sm:h-auto sm:max-w-[42rem] sm:max-h-[90dvh] bg-white sm:rounded-3xl sm:shadow-2xl flex flex-col overflow-hidden">
        <div className="kiosk-theme-page sm:hidden bg-[#F4F6FB] shrink-0 pb-2" data-testid="nfc-ui-head">
          <UiBar title="NFC-tag" onBack={onClose} testId="nfc-link-close-ui" />
          <UiHero icon={<Nfc className="w-7 h-7" strokeWidth={2} />} title="NFC-tag koppelen" sub="Kies de huurder voor de gescande tag" />
        </div>
        <div className="kiosk-modal-head kiosk-theme-header hidden sm:flex flex-none items-center justify-between gap-3 px-5 pb-4 bg-white border-b border-slate-100"
          style={{ paddingTop: 'max(var(--kiosk-sat, 0px), 16px)' }}>
          <div className="flex min-w-0 items-center gap-3">
            <div className="kiosk-modal-icon w-14 h-14 shrink-0 rounded-2xl bg-orange-100 flex items-center justify-center">
              <Nfc className="w-7 h-7 text-orange-600" strokeWidth={2.5} />
            </div>
            <div className="min-w-0">
              <h3 className="text-xl font-black leading-tight text-slate-900">NFC-tag koppelen</h3>
              <p className="mt-1 text-sm leading-tight text-slate-500">Kies de huurder voor de gescande tag</p>
            </div>
          </div>
          <button onClick={onClose} data-testid="nfc-link-close" aria-label="Sluiten"
            className="w-14 h-14 shrink-0 rounded-2xl bg-slate-100 hover:bg-slate-200 flex items-center justify-center"><X className="w-7 h-7 text-slate-700" /></button>
        </div>
        <div className="kiosk-nfc-body flex-1 min-h-0 overflow-y-auto overscroll-contain px-5 py-4 space-y-4" style={{ WebkitOverflowScrolling: 'touch' }}>
          <div className="grid grid-cols-3 gap-1.5 px-0.5" data-testid="nfc-fx-stats">
            {[
              { label: 'Huurders', value: apts ? String(apts.length) : '…', code: 'BESCHIKBAAR', Icon: Users, tone: 'orange' },
              { label: 'NFC-tag', value: uid ? 'Gescand' : 'Wachten…', code: uid ? 'GELEZEN' : 'SCAN', Icon: Nfc, tone: uid ? 'emerald' : 'blue' },
              { label: 'Gekozen', value: pick ? `${pick.number || '—'} · ${pick.tenant_name || 'Huurder'}` : '—', code: 'KOPPELING', Icon: CheckCircle2, tone: pick ? 'emerald' : 'slate' },
            ].map(({ label, value, code, Icon, tone }, i) => (
              <div key={label} className={`kiosk-nfc-stat kiosk-ui-stat relative grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 gap-y-0.5 overflow-hidden rounded-2xl border px-2 py-2 shadow-[0_10px_22px_-16px_rgba(15,23,42,0.5)] md:grid-cols-[auto_1fr_auto] md:gap-x-3 md:px-3.5 md:py-2 ${
                tone === 'orange' ? 'border-orange-100 bg-gradient-to-br from-orange-50 to-white' :
                  tone === 'emerald' ? 'border-emerald-100 bg-gradient-to-br from-emerald-50 to-white' :
                    tone === 'blue' ? 'border-blue-100 bg-gradient-to-br from-blue-50 to-white' : 'border-slate-200 bg-gradient-to-br from-slate-50 to-white'
              }`} data-testid={`nfc-fx-stats-${i}`}>
                <span aria-hidden="true" className={`absolute -right-5 -top-6 h-16 w-16 rounded-full ${
                  tone === 'orange' ? 'bg-orange-200/35' : tone === 'emerald' ? 'bg-emerald-200/35' : tone === 'blue' ? 'bg-blue-200/35' : 'bg-slate-200/45'
                }`} />
                <span className="relative row-span-2 flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-white/80 bg-white shadow-sm md:h-9 md:w-9 md:rounded-lg">
                  <Icon className={`h-4 w-4 ${
                    tone === 'orange' ? 'text-orange-600' : tone === 'emerald' ? 'text-emerald-600' : tone === 'blue' ? 'text-blue-600' : 'text-slate-500'
                  }`} />
                </span>
                <p className="kiosk-nfc-stat-label relative col-start-2 row-start-1 min-w-0 truncate text-[9px] font-semibold leading-tight text-slate-500 md:text-xs">{label}</p>
                <p className="kiosk-nfc-stat-value relative col-start-2 row-start-2 min-w-0 truncate text-[11px] font-black leading-tight tabular-nums text-[#1B2A5C] md:text-base"
                  title={value}>{value}</p>
                <p className={`kiosk-nfc-stat-code relative hidden rounded-full bg-white/75 px-2 py-1 text-[9px] font-extrabold tracking-wider md:col-start-3 md:row-span-2 md:block md:self-center ${
                  tone === 'orange' ? 'text-orange-700' : tone === 'emerald' ? 'text-emerald-700' : tone === 'blue' ? 'text-blue-700' : 'text-slate-600'
                }`}>{code}</p>
              </div>
            ))}
          </div>
          <section className="space-y-3 rounded-3xl border border-slate-100 bg-white p-3 shadow-[0_8px_22px_-14px_rgba(15,23,42,0.28)]"
            data-testid="nfc-link-panel">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h2 className="font-black tracking-tight text-slate-900">Koppel NFC-tag</h2>
                <p className="text-sm text-slate-500">Selecteer de juiste huurder en woning</p>
              </div>
              <span className="shrink-0 rounded-full bg-orange-50 px-3 py-1.5 text-xs font-bold text-[#FF5C00]"
                data-testid="nfc-link-result-count">{list.length} resultaten</span>
            </div>
            {uid ? (
              <div className="rounded-2xl border border-slate-100 bg-slate-50 px-4 py-3">
                <div className="text-[11px] font-bold uppercase tracking-wide text-slate-400">Gescande tag</div>
                <div className="font-mono text-base font-black text-slate-900" data-testid="nfc-link-uid">{uid}</div>
                <div className="text-xs text-slate-500">
                  {linkedTo ? <>Gekoppeld aan <b data-testid="nfc-link-linked-to">{linkedTo}</b> — kies een huurder om hem over te zetten.</> : 'Nog niet gekoppeld — kies de huurder.'}
                </div>
              </div>
            ) : (
              <div className="flex items-center gap-3 rounded-2xl border border-orange-100 bg-orange-50 px-4 py-3 text-sm font-bold text-[#FF5C00]" data-testid="nfc-link-waiting">
                <Loader2 className="h-4 w-4 animate-spin" /> Houd de NFC-tag tegen de lezer…
              </div>
            )}
            <label className="apt-search-field flex h-12 items-center rounded-2xl border bg-slate-50 px-3 transition focus-within:border-orange-300 focus-within:bg-white focus-within:ring-2 focus-within:ring-orange-100">
              <Search className="h-5 w-5 shrink-0 text-slate-400" />
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Zoek huurder of appartement…" data-testid="nfc-link-search"
                aria-label="Zoek huurder of appartement"
                className="apt-search-input h-full min-w-0 flex-1 px-3 text-sm text-slate-800 outline-none placeholder:text-slate-400" />
              {q && <button type="button" onClick={() => setQ('')} aria-label="Zoekopdracht wissen"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-400 hover:bg-slate-100 hover:text-slate-700">
                <X className="h-4 w-4" />
              </button>}
            </label>
            {apts === null ? <div className="flex justify-center py-10"><Loader2 className="h-6 w-6 animate-spin text-[#FF5C00]" /></div> : (
              <div className="space-y-2" data-testid="nfc-link-tenants">
                {list.map((a) => {
                  const on = pick?.id === a.id;
                  return (
                    <button key={a.id} type="button" onClick={() => { setPick(a); setClash(''); }} data-testid={`nfc-link-tenant-${a.tenant_id}`}
                      className={`w-full rounded-2xl border px-3 py-3 text-left transition-colors ${on ? 'border-orange-300 bg-orange-50 ring-2 ring-orange-100' : 'border-slate-200 bg-white hover:border-orange-300'}`}>
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex min-w-0 items-center gap-3">
                          <TenantPhoto tenantId={a.tenant_id} name={a.tenant_name}
                            photoUrl={a.tenant_avatar_url || a.tenant_id_photo_url} size={44} />
                          <div className="min-w-0">
                            <div className="truncate text-sm font-black text-slate-900">{a.number || '—'}</div>
                            <div className="truncate text-xs text-slate-500">{a.tenant_name || 'Onbekende huurder'}</div>
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          {on && <span className="text-[11px] font-bold uppercase tracking-wide text-[#FF5C00]">Gekozen</span>}
                          {on ? <CheckCircle2 className="h-5 w-5 text-[#FF5C00]" /> : <ChevronRight className="h-4 w-4 text-slate-300" />}
                        </div>
                      </div>
                    </button>
                  );
                })}
                {!list.length && <div className="py-10 text-center text-sm text-slate-500">Geen huurders gevonden.</div>}
              </div>
            )}
            {clash && (
              <div className="space-y-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-800" data-testid="nfc-link-clash">
                <p>{clash}. Wil je de tag overzetten naar {pick?.tenant_name}?</p>
                <button onClick={() => save(true)} disabled={busy} data-testid="nfc-link-replace"
                  className="h-12 rounded-xl bg-amber-500 px-5 font-black text-white">Ja, overzetten</button>
              </div>
            )}
            {err && <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm font-semibold text-red-700" data-testid="nfc-link-error">{err}</div>}
          </section>
        </div>
        <div className="flex-none px-5 py-3 border-t border-slate-100 bg-white grid grid-cols-2 gap-2"
          style={{ paddingBottom: 'max(env(safe-area-inset-bottom, 0px), 12px)' }}>
          <button onClick={() => save(false)} disabled={!uid || !pick || busy} data-testid="nfc-link-save"
            className="col-span-2 h-16 rounded-2xl bg-[#FF5C00] hover:bg-orange-600 text-white font-black text-lg inline-flex items-center justify-center gap-3 shadow-lg shadow-orange-200 disabled:opacity-40">
            {busy ? <Loader2 className="w-5 h-5 animate-spin" /> : <Nfc className="w-5 h-5" />} Koppeling opslaan
          </button>
        </div>
      </div>
    </div>
  ), document.body);
}
