import { useState, useEffect, useCallback, useRef } from 'react';
import { readSeed, writeSeed } from '../../../lib/swr';
import {
  Save, Loader2, Check, AlertCircle, Building2, Mail, Phone, MapPin, Landmark,
} from 'lucide-react';
import { api, formatError } from '../../../lib/api';
import { useAutoRefresh } from '../../../lib/auto-refresh';
import { LandlordSignatureSection } from './Branding';

export default function BusinessInfo({ kiosk = false }) {
  const [b, setB] = useState(() => readSeed('/companies/me/branding') || {});
  const [loading, setLoading] = useState(() => !readSeed('/companies/me/branding'));
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [signatureDraft, setSignatureDraft] = useState(null);
  const dirtyRef = useRef(false);

  // Live-sync: initial-load zet setLoading(true) niet meer — die is al
  // true via useState. Bij een SSE-triggered refresh (andere admin op
  // ander apparaat wijzigt bedrijfsgegevens) willen we juist GEEN
  // spinner flash → daarom is setLoading(true) hier weg. Data wordt
  // stil overschreven.
  const load = useCallback(async () => {
    try {
      const { data } = await api.get('/companies/me/branding');
      writeSeed('/companies/me/branding', data);
      if (!kiosk || !dirtyRef.current) setB(data || {});
    } catch (e) { setErr(formatError(e)); }
    finally { setLoading(false); }
  }, [kiosk]);
  useEffect(() => { load(); }, [load]);
  useAutoRefresh(load);

  const upd = (k, v) => {
    dirtyRef.current = true;
    setB((prev) => ({ ...prev, [k]: v }));
  };
  const updateSignatureDraft = (draft) => {
    dirtyRef.current = true;
    setSignatureDraft(draft);
  };

  const save = async () => {
    setSaving(true); setErr(''); setMsg('');
    let signatureChange = '';
    try {
      if (kiosk && signatureDraft) {
        let signature;
        if (signatureDraft.type === 'remove') {
          await api.delete('/companies/me/landlord-signature');
          signature = { landlord_signature_url: '', landlord_signature_signed_at: '' };
        } else {
          const blob = signatureDraft.type === 'draw'
            ? await new Promise((resolve) => signatureDraft.canvas.toBlob(resolve, 'image/png'))
            : signatureDraft.file;
          if (!blob) throw new Error('De handtekening kon niet worden verwerkt. Probeer opnieuw.');
          const form = new FormData();
          form.append('file', blob, signatureDraft.file?.name || 'landlord-signature.png');
          const response = await api.post('/companies/me/landlord-signature', form, {
            headers: { 'Content-Type': 'multipart/form-data' },
          });
          signature = response.data;
        }
        signatureChange = signatureDraft.type === 'remove' ? 'verwijderd' : 'opgeslagen';
        setSignatureDraft(null);
        setB((prev) => ({ ...prev, ...signature }));
      }
      const { data } = await api.put('/companies/me/profile', {
        name: b.name || '',
        contact_email: b.contact_email || '',
        contact_phone: b.contact_phone || '',
        address: b.address || '',
        kkf_number: b.kkf_number || '',
        bank_account_sr: b.bank_account_sr || '',
        bank_account_nl: b.bank_account_nl || '',
        landlord_name: b.landlord_name || '',
        landlord_birth_date: b.landlord_birth_date || '',
        landlord_id_number: b.landlord_id_number || '',
      });
      setB((prev) => ({ ...prev, ...data }));
      dirtyRef.current = false;
      if (kiosk) writeSeed('/companies/me/branding', data);
      setMsg('Opgeslagen! Bedrijfsgegevens zijn direct actief.');
      setTimeout(() => setMsg(''), 4000);
    } catch (e) { setErr(`${signatureChange ? `De handtekening is ${signatureChange}, maar de bedrijfsgegevens niet. ` : ''}${formatError(e)}`); }
    finally { setSaving(false); }
  };

  if (loading) return (
    <div className="flex items-center justify-center h-64 text-slate-400">
      <Loader2 className="w-6 h-6 animate-spin" />
    </div>
  );

  return (
    <div className="space-y-4" data-testid="business-info-page">
      <div className={`flex items-start justify-between gap-3 flex-wrap ${kiosk ? 'sticky top-0 z-10 bg-[#F4F5F7] py-3' : ''}`}>
        <div>
          <h2 className="text-2xl font-extrabold text-slate-900 flex items-center gap-2">
            <Building2 className="w-6 h-6" /> Bedrijfsgegevens
          </h2>
          <p className="text-sm text-slate-500 mt-0.5">Contact, bankrekeningen en mobile wallets voor huurder-betalingen.</p>
        </div>
        <button onClick={save} disabled={saving} data-testid="business-info-save"
          className="px-5 h-11 rounded-xl bg-gradient-to-r from-[#FF8A3D] to-[#FF5C00] text-white font-bold shadow-md disabled:opacity-50 flex items-center gap-2 active:scale-95 transition">
          {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
          Opslaan
        </button>
      </div>
      {msg && <div className="flex items-center gap-2 px-3 py-2 bg-emerald-50 border border-emerald-200 text-emerald-700 rounded-xl text-sm font-bold"><Check className="w-4 h-4" />{msg}</div>}
      {err && <div role="alert" className="flex items-center gap-2 px-3 py-2 bg-red-50 border border-red-200 text-red-600 rounded-xl text-sm font-bold"><AlertCircle className="w-4 h-4" />{err}</div>}

      <fieldset disabled={kiosk && saving} className="bg-white border border-slate-200 rounded-2xl p-4 md:p-6 space-y-6" data-testid="business-info-card">
        {/* 1. Contact & Adres */}
        <section>
          <h3 className="text-sm font-extrabold text-slate-900 mb-3 flex items-center gap-2">
            <Building2 className="w-4 h-4" /> Contact &amp; Adres
          </h3>
          <div className="grid md:grid-cols-2 gap-3">
            <label className="block">
              <span className="block text-xs font-bold text-slate-700 mb-1">Bedrijfsnaam</span>
              <input type="text" value={b.name || ''} onChange={(e) => upd('name', e.target.value)}
                placeholder="bv. SuriRent N.V." data-testid="bi-name"
                className="w-full h-10 px-3 border-2 border-slate-200 rounded-lg text-sm focus:border-slate-900 focus:outline-none" />
              <p className="text-[11px] text-slate-400 mt-0.5">Verschijnt op kwitanties, contracten en de gouden QR-plaquette.</p>
            </label>
            <label className="block">
              <span className="block text-xs font-bold text-slate-700 mb-1 flex items-center gap-1.5"><Mail className="w-3.5 h-3.5" /> Contact e-mail</span>
              <input type="email" value={b.contact_email || ''} onChange={(e) => upd('contact_email', e.target.value)}
                placeholder="info@bedrijf.sr" data-testid="bi-email"
                className="w-full h-10 px-3 border-2 border-slate-200 rounded-lg text-sm focus:border-slate-900 focus:outline-none" />
            </label>
            <label className="block">
              <span className="block text-xs font-bold text-slate-700 mb-1 flex items-center gap-1.5"><Phone className="w-3.5 h-3.5" /> Telefoonnummer</span>
              <input type="tel" value={b.contact_phone || ''} onChange={(e) => upd('contact_phone', e.target.value)}
                placeholder="+597 ..." data-testid="bi-phone"
                className="w-full h-10 px-3 border-2 border-slate-200 rounded-lg text-sm focus:border-slate-900 focus:outline-none" />
            </label>
            <label className="block">
              <span className="block text-xs font-bold text-slate-700 mb-1 flex items-center gap-1.5"><MapPin className="w-3.5 h-3.5" /> Adres</span>
              <input type="text" value={b.address || ''} onChange={(e) => upd('address', e.target.value)}
                placeholder="Straat 123, Paramaribo" data-testid="bi-address"
                className="w-full h-10 px-3 border-2 border-slate-200 rounded-lg text-sm focus:border-slate-900 focus:outline-none" />
            </label>
            <label className="block md:col-span-2">
              <span className="block text-xs font-bold text-slate-700 mb-1 flex items-center gap-1.5"><Landmark className="w-3.5 h-3.5" /> KKF-nummer</span>
              <input type="text" value={b.kkf_number || ''} onChange={(e) => upd('kkf_number', e.target.value)}
                placeholder="bv. 173157" data-testid="bi-kkf"
                className="w-full h-10 px-3 border-2 border-slate-200 rounded-lg text-sm focus:border-slate-900 focus:outline-none" />
              <p className="text-[11px] text-slate-400 mt-0.5">Kamer van Koophandel en Fabrieken registratienummer — verschijnt in de footer van uw publieke landing.</p>
            </label>
          </div>
        </section>

        <div className="border-t border-slate-100" />

        {/* 2. Bankrekeningen */}
        <section>
          <h3 className="text-sm font-extrabold text-slate-900 mb-1 flex items-center gap-2">
            <Landmark className="w-4 h-4" /> Bankrekeningen
          </h3>
          <p className="text-[11px] text-slate-500 mb-3 leading-relaxed">
            Huurders kiezen in de kiosk uit welk land ze betalen — de juiste rekening wordt automatisch getoond.
          </p>
          <div className="grid md:grid-cols-2 gap-3">
            <label className="block">
              <span className="block text-xs font-bold text-slate-700 mb-1 flex items-center gap-1.5">🇸🇷 Suriname</span>
              <input type="text" value={b.bank_account_sr || ''} onChange={(e) => upd('bank_account_sr', e.target.value)}
                placeholder="bv. DSB Bank — 12.34.56.789 (Bedrijfsnaam)" data-testid="bi-bank-sr"
                className="w-full h-10 px-3 border-2 border-slate-200 rounded-lg text-sm focus:border-slate-900 focus:outline-none" />
              <p className="text-[10px] text-slate-400 mt-0.5">Bank + rekeningnummer + tenaamstelling</p>
            </label>
            <label className="block">
              <span className="block text-xs font-bold text-slate-700 mb-1 flex items-center gap-1.5">🇳🇱 Nederland</span>
              <input type="text" value={b.bank_account_nl || ''} onChange={(e) => upd('bank_account_nl', e.target.value)}
                placeholder="bv. NL12RABO0123456789 (Bedrijfsnaam)" data-testid="bi-bank-nl"
                className="w-full h-10 px-3 border-2 border-slate-200 rounded-lg text-sm focus:border-slate-900 focus:outline-none" />
              <p className="text-[10px] text-slate-400 mt-0.5">IBAN + tenaamstelling</p>
            </label>
          </div>
        </section>

        <div className="border-t border-slate-100" />

        {/* 3. Verhuurder (contract) */}
        <section>
          <h3 className="text-sm font-extrabold text-slate-900 mb-1 flex items-center gap-2">
            <Building2 className="w-4 h-4" /> Verhuurder (contract)
          </h3>
          <p className="text-[11px] text-slate-500 mb-3 leading-relaxed">
            Deze persoonsgegevens worden automatisch ingevuld op elk huurcontract PDF. Laat leeg voor invulplekken.
          </p>
          <div className="grid md:grid-cols-3 gap-3">
            <label className="block">
              <span className="block text-xs font-bold text-slate-700 mb-1">Volledige naam</span>
              <input type="text" value={b.landlord_name || ''} onChange={(e) => upd('landlord_name', e.target.value)}
                placeholder="bv. J. de Vries" data-testid="bi-landlord-name"
                className="w-full h-10 px-3 border-2 border-slate-200 rounded-lg text-sm focus:border-slate-900 focus:outline-none" />
              <p className="text-[10px] text-slate-400 mt-0.5">Standaard = bedrijfsnaam wanneer leeg</p>
            </label>
            <label className="block">
              <span className="block text-xs font-bold text-slate-700 mb-1">Geboortedatum</span>
              <input type="date" value={b.landlord_birth_date || ''} onChange={(e) => upd('landlord_birth_date', e.target.value)}
                data-testid="bi-landlord-dob"
                className="w-full h-10 px-3 border-2 border-slate-200 rounded-lg text-sm focus:border-slate-900 focus:outline-none" />
            </label>
            <label className="block">
              <span className="block text-xs font-bold text-slate-700 mb-1">ID-nummer</span>
              <input type="text" value={b.landlord_id_number || ''} onChange={(e) => upd('landlord_id_number', e.target.value.toUpperCase())}
                placeholder="bv. AB123456" data-testid="bi-landlord-id"
                className="w-full h-10 px-3 border-2 border-slate-200 rounded-lg text-sm focus:border-slate-900 focus:outline-none uppercase" />
            </label>
          </div>
        </section>
        {kiosk && <>
          <div className="border-t border-slate-100" />
          <LandlordSignatureSection value={b.landlord_signature_url} signedAt={b.landlord_signature_signed_at}
            kiosk draft={signatureDraft} onDraftChange={updateSignatureDraft} disabled={saving} />
        </>}
      </fieldset>
    </div>
  );
}
