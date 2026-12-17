import { useState, useEffect, useCallback, useRef } from 'react';
import { readSeed, writeSeed } from '../../../lib/swr';
import {
  Loader2, Check, Mail, Paintbrush, Save, X, Trash2, CheckCircle2,
  AlertCircle, ChevronRight, Shield, Power, PowerOff, FileText, Printer, ShieldCheck, Globe,
} from 'lucide-react';
import { api, formatError } from '../../../lib/api';
import { useAutoRefresh } from '../../../lib/auto-refresh';
import { apkBridge, apkPrintMessage } from '../../../lib/kiosk-print';
import { getSavedPrinter, paperWidth, printLinesBluetooth } from '../../../lib/bt-printer';
import { usePrintOptions } from '../../../components/PrintChoiceMenu';
import { trackKtpJob } from '../../../components/KtpPrintToast';
import SwitchControl from '../../../components/SwitchControl';

const SECTIONS = [
  { id: 'smtp', label: 'E-mail (SMTP)', icon: Mail, desc: 'Verstuur kwitanties en facturen via je eigen SMTP server.' },
  { id: 'invoicing', label: 'Facturen automatisering', icon: FileText, desc: 'Automatische maand-facturen na grace periode.' },
  { id: 'deposit', label: 'Borg', icon: ShieldCheck, desc: 'Stel de standaardborg in als veelvoud van de maandhuur.' },
  { id: 'receipts', label: 'Kwitantie afdrukformaat', icon: Printer, desc: 'A4 kantoorprinter of 80mm thermische bonprinter.' },
];

function FieldLabel({ children, htmlFor, kiosk = false }) {
  return <label htmlFor={htmlFor} className={kiosk ? 'text-xs font-bold text-slate-700' : 'text-xs font-bold uppercase tracking-widest text-slate-500'}>{children}</label>;
}

function TextField({ label, value, onChange, type = 'text', placeholder, disabled, testid, helper, min, max, step, kiosk = false }) {
  return (
    <div>
      <FieldLabel htmlFor={kiosk ? testid : undefined} kiosk={kiosk}>{label}</FieldLabel>
      <input type={type} value={value ?? ''} onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder} disabled={disabled} min={min} max={max} step={step} data-testid={testid} id={kiosk ? testid : undefined}
        className={kiosk ? 'w-full mt-1 h-10 px-3 border-2 border-slate-200 rounded-lg text-sm focus:border-slate-900 focus:outline-none' : 'w-full mt-1 h-11 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none disabled:bg-slate-50 disabled:text-slate-400'} />
      {helper && <p className="text-[11px] text-slate-400 mt-1">{helper}</p>}
    </div>
  );
}

function SwitchField({ label, value, onChange, testid, desc }) {
  return (
    <div className="flex items-center justify-between gap-4 p-3 rounded-xl bg-slate-50 border border-slate-100">
      <div>
        <p className="text-sm font-bold text-slate-900">{label}</p>
        {desc && <p className="text-[11px] text-slate-500 mt-0.5">{desc}</p>}
      </div>
      <SwitchControl checked={value} onChange={() => onChange(!value)} label={label} testid={testid} />
    </div>
  );
}

function SectionShell({ children, msg, err }) {
  return (
    <div className="bg-white rounded-2xl border border-orange-100 p-5 md:p-6 space-y-4">
      {err && <div className="flex gap-2 items-start text-sm text-red-700 bg-red-50 border border-red-200 rounded-xl px-3 py-2"><AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />{err}</div>}
      {msg && <div className="flex gap-2 items-start text-sm text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-xl px-3 py-2"><Check className="w-4 h-4 mt-0.5 shrink-0" />{msg}</div>}
      {children}
    </div>
  );
}

function ActionRow({ onSave, onTest, saving, testing, canTest }) {
  return (
    <div className="flex flex-wrap gap-3 pt-2">
      <button onClick={onSave} disabled={saving} data-testid="settings-save"
        className="h-11 px-5 rounded-xl bg-[#FF5C00] hover:bg-[#E05200] text-white font-bold flex items-center gap-2 disabled:opacity-50">
        {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />} Bewaar
      </button>
      {onTest && (
        <button onClick={() => onTest()} disabled={testing || !canTest} data-testid="settings-test"
          className="h-11 px-5 rounded-xl border-2 border-[#FF5C00] text-[#FF5C00] hover:bg-orange-50 font-bold flex items-center gap-2 disabled:opacity-50">
          {testing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Power className="w-4 h-4" />} Test verbinding
        </button>
      )}
    </div>
  );
}

function useSection(section, initial, onSaved, onDirty, basePath = '/settings') {
  const [data, setData] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  // Live-sync: als de parent (SettingsPage) via useAutoRefresh een verse
  // /settings-payload heeft opgehaald (bv. een andere admin heeft SMTP
  // aangepast), krijgt deze form een NIEUWE `initial`-prop maar useState
  // hield de oude snapshot. Dirty-guard: we overschrijven de lokale state
  // alléén als de gebruiker géén ongesavede wijzigingen heeft. Anders zou
  // een SSE-refresh de invoer van een actief typende admin wissen.
  const initialRef = useRef(initial);
  const dirtyRef = useRef(false);
  useEffect(() => {
    const prev = initialRef.current;
    initialRef.current = initial;
    if (dirtyRef.current) return;
    if (JSON.stringify(prev) === JSON.stringify(initial)) return;
    setData(initial);
  }, [initial]);
  const onField = (k, v) => {
    dirtyRef.current = true;
    onDirty?.();
    setData((p) => ({ ...p, [k]: v }));
  };
  const save = async () => {
    setErr(''); setMsg(''); setSaving(true);
    try {
      const { data: res } = await api.put(`${basePath}/${section}`, data);
      setData(res.data);
      dirtyRef.current = false;
      setMsg('Instellingen opgeslagen.');
      onSaved?.(res.data);
    } catch (e) { setErr(formatError(e)); }
    finally { setSaving(false); }
  };
  const test = async (payload) => {
    setErr(''); setMsg(''); setTesting(true);
    try {
      const { data: res } = await api.post(`${basePath}/${section}/test`, payload);
      if (res.ok) setMsg(res.detail || 'Test geslaagd.');
      else setErr(res.detail || 'Test mislukt.');
    } catch (e) { setErr(formatError(e)); }
    finally { setTesting(false); }
  };
  return { data, setData, onField, save, test, saving, testing, msg, err, setMsg, setErr };
}

// ============== Per-section forms ==============
export function SmtpForm({ initial, onSaved, onDirty, kiosk = false }) {
  const s = useSection('smtp', initial, onSaved, onDirty);
  const d = s.data;
  const fields = (
    <>
      <SwitchField label="Ingeschakeld" testid="smtp-enabled"
        desc="Wanneer aan kun je via e-mail kwitanties, facturen en herinneringen versturen."
        value={d.enabled} onChange={(v) => s.onField('enabled', v)} />
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <TextField kiosk={kiosk} label="SMTP host" testid="smtp-host" value={d.host} onChange={(v) => s.onField('host', v)} placeholder="smtp.gmail.com" />
        <TextField kiosk={kiosk} label="Poort" testid="smtp-port" type="number" value={d.port} onChange={(v) => s.onField('port', parseInt(v, 10) || 587)} placeholder="587" helper="465 voor SSL, 587 voor STARTTLS" />
        <TextField kiosk={kiosk} label="Gebruikersnaam" testid="smtp-username" value={d.username} onChange={(v) => s.onField('username', v)} placeholder="info@bedrijf.sr" />
        <TextField kiosk={kiosk} label="Wachtwoord" testid="smtp-password" type="password" value={d.password ?? ''} onChange={(v) => s.onField('password', v)} placeholder="••••• (laat leeg om huidige te behouden)" />
        <TextField kiosk={kiosk} label="Afzender naam" testid="smtp-from-name" value={d.from_name} onChange={(v) => s.onField('from_name', v)} placeholder="SuriRent N.V." />
        <TextField kiosk={kiosk} label="Afzender e-mail" testid="smtp-from-email" value={d.from_email} onChange={(v) => s.onField('from_email', v)} placeholder="info@surirent.sr" />
      </div>
      <SwitchField label="TLS gebruiken (STARTTLS)" testid="smtp-tls"
        value={d.use_tls} onChange={(v) => s.onField('use_tls', v)}
        desc="Aan voor poort 587. Uit voor poort 465 (impliciete SSL)." />
    </>
  );
  if (kiosk) return (
    <div className="space-y-4" data-testid="smtp-kiosk-page">
      <div className="sticky top-0 z-10 flex flex-wrap items-start justify-between gap-3 bg-[#F4F5F7] py-3">
        <div>
          <h2 className="flex items-center gap-2 text-2xl font-extrabold text-slate-900">
            <Mail className="h-6 w-6" /> E-mail (SMTP)
          </h2>
          <p className="mt-0.5 text-sm text-slate-500">Verstuur kwitanties en facturen via uw eigen e-mailserver.</p>
        </div>
        <button type="button" onClick={s.save} disabled={s.saving || s.testing} data-testid="settings-save"
          className="flex h-11 items-center gap-2 rounded-xl bg-gradient-to-r from-[#FF8A3D] to-[#FF5C00] px-5 font-bold text-white shadow-md transition active:scale-95 disabled:opacity-50">
          {s.saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Opslaan
        </button>
      </div>
      {s.err && <div role="alert" className="flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm font-bold text-red-600"><AlertCircle className="h-4 w-4" />{s.err}</div>}
      {s.msg && <div role="status" className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm font-bold text-emerald-700"><Check className="h-4 w-4" />{s.msg}</div>}
      <fieldset disabled={s.saving || s.testing} className="space-y-6 rounded-2xl border border-slate-200 bg-white p-4 md:p-6" data-testid="smtp-kiosk-card">
        {fields}
        <div className="border-t border-slate-100 pt-4">
          <button type="button" onClick={() => s.test()} disabled={!d.enabled} data-testid="settings-test"
            className="flex h-11 items-center gap-2 rounded-xl border-2 border-[#FF5C00] px-5 font-bold text-[#FF5C00] hover:bg-orange-50 disabled:opacity-50">
            {s.testing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Power className="h-4 w-4" />} Test verbinding
          </button>
          <p className="mt-2 text-xs text-slate-500">De test gebruikt de opgeslagen instellingen. Sla wijzigingen eerst op.</p>
        </div>
      </fieldset>
    </div>
  );
  return (
    <SectionShell msg={s.msg} err={s.err}>
      {fields}
      <ActionRow onSave={s.save} onTest={s.test} saving={s.saving} testing={s.testing} canTest={d.enabled} />
    </SectionShell>
  );
}

export function DepositForm({ initial }) {
  const s = useSection('deposit', initial);
  const multiplier = Number(s.data.rent_multiplier ?? 1);
  return (
    <SectionShell msg={s.msg} err={s.err}>
      <div>
        <FieldLabel>Snelle keuze</FieldLabel>
        <div className="mt-1 flex gap-2">
          {[1, 2].map((months) => (
            <button key={months} type="button" onClick={() => s.onField('rent_multiplier', months)}
              data-testid={`deposit-rent-preset-${months}`}
              className={`h-10 rounded-xl px-4 text-sm font-bold ${multiplier === months ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-700 hover:bg-orange-50'}`}>
              {months} {months === 1 ? 'maand huur' : 'maanden huur'}
            </button>
          ))}
        </div>
      </div>
      <div>
        <TextField label="Of stel zelf het aantal maanden in" testid="deposit-rent-multiplier"
          type="number" min="0.01" step="0.01" value={s.data.rent_multiplier ?? 1}
          onChange={(v) => s.onField('rent_multiplier', v === '' ? '' : Number(v))}
          placeholder="Bijvoorbeeld 1,5" helper="De standaardborg is de maandhuur × deze factor. Je kunt het borgbedrag bij het registreren nog aanpassen." />
        {Number.isFinite(multiplier) && multiplier > 0 && (
          <p className="text-xs text-slate-500 mt-2">Huidige instelling: {multiplier} × de maandhuur.</p>
        )}
      </div>
      <ActionRow onSave={s.save} saving={s.saving} />
    </SectionShell>
  );
}

export function MessenteForm({ initial, receiptMediaUrl, platform = false }) {
  const s = useSection('messente', initial || {}, undefined, undefined, platform ? '/superadmin/settings' : '/settings');
  const [testNumber, setTestNumber] = useState('');
  const [testTemplate, setTestTemplate] = useState('');
  const [testChannel, setTestChannel] = useState(platform ? 'sms' : 'whatsapp');
  const [simulateBudgetSms, setSimulateBudgetSms] = useState(true);
  const d = s.data;
  return (
    <SectionShell msg={s.msg} err={s.err}>
      {platform && <p className="text-sm text-slate-600">
        Dit platformaccount verstuurt automatische SMS-meldingen over het abonnement en
        platformgebeurtenissen. Het wordt ook gebruikt voor SMS-wachtwoordherstel als er geen
        eigen bedrijfsaccount actief is. Bonnen en huurdersberichten gebruiken de bedrijfsinstellingen.
        Activeren kan kosten veroorzaken. Bewaar deze koppeling met de eigen Bewaar-knop hieronder.
      </p>}
      <SwitchField label="Ingeschakeld" testid="messente-enabled"
        value={d.enabled} onChange={(v) => s.onField('enabled', v)}
        desc="Schakel WhatsApp en SMS in. WhatsApp gebruikt Messente; kies hieronder de SMS-aanbieder." />
      <div>
        <FieldLabel>SMS-aanbieder</FieldLabel>
        <select value={d.sms_provider || 'messente'} onChange={(event) => s.onField('sms_provider', event.target.value)}
          data-testid="sms-provider" className="mt-1 h-11 w-full rounded-xl border-2 border-slate-200 bg-white px-3">
          <option value="messente">Messente</option>
          <option value="gatewayapi">GatewayAPI</option>
          <option value="budgetsms">BudgetSMS</option>
        </select>
      </div>
      {d.sms_provider === 'budgetsms' && <div className="space-y-3 rounded-xl border border-slate-200 p-4">
        <TextField label="BudgetSMS gebruikersnaam" testid="budgetsms-username" type="password" value={d.budgetsms_username ?? ''}
          onChange={(v) => s.onField('budgetsms_username', v)} placeholder="Laat leeg om huidige te behouden"
          helper="De gebruikersnaam wordt versleuteld opgeslagen." />
        <TextField label="BudgetSMS gebruikers-ID" testid="budgetsms-userid" value={d.budgetsms_userid ?? ''}
          onChange={(v) => s.onField('budgetsms_userid', v)} placeholder="Alleen cijfers" />
        <TextField label="BudgetSMS API-handle" testid="budgetsms-handle" type="password" value={d.budgetsms_handle ?? ''}
          onChange={(v) => s.onField('budgetsms_handle', v)} placeholder="Laat leeg om huidige te behouden"
          helper="De API-handle wordt versleuteld opgeslagen." />
        <TextField label="BudgetSMS afzender" testid="budgetsms-sender" value={d.budgetsms_sender ?? ''}
          onChange={(v) => s.onField('budgetsms_sender', v)} placeholder="SuriRent"
          helper="Maximaal 11 letters/cijfers of 16 cijfers; gebruik een toegestane afzender." />
        <p className="text-xs text-slate-600">De afleverstatus is niet beschikbaar in SuriRent; controleer die in BudgetSMS. WhatsApp-reserve werkt bij directe afwijzing, niet bij latere afleverfouten.</p>
      </div>}
      {d.sms_provider === 'gatewayapi' && <div className="space-y-3 rounded-xl border border-slate-200 p-4">
        <TextField label="GatewayAPI API-token" testid="gatewayapi-token" type="password" value={d.gatewayapi_token ?? ''}
          onChange={(v) => s.onField('gatewayapi_token', v)} placeholder="Laat leeg om huidige te behouden"
          helper="Maak een API-token aan in GatewayAPI. Het token wordt versleuteld opgeslagen." />
        <TextField label="GatewayAPI afzender" testid="gatewayapi-sender" value={d.gatewayapi_sender ?? ''}
          onChange={(v) => s.onField('gatewayapi_sender', v)} placeholder="SuriRent"
          helper="Gebruik een door GatewayAPI toegestane afzender." />
        <div>
          <FieldLabel>GatewayAPI accountregio</FieldLabel>
          <select value={d.gatewayapi_region || 'global'} onChange={(event) => s.onField('gatewayapi_region', event.target.value)}
            data-testid="gatewayapi-region" className="mt-1 h-11 w-full rounded-xl border-2 border-slate-200 bg-white px-3">
            <option value="global">Global (.com)</option>
            <option value="eu">EU (.eu)</option>
          </select>
        </div>
        <p className="text-xs text-slate-600">GatewayAPI kan berichten als RCS of SMS versturen. De afleverstatus is niet beschikbaar in SuriRent; controleer die in GatewayAPI. WhatsApp-reserve werkt bij directe afwijzing, niet bij latere afleverfouten.</p>
      </div>}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <TextField label="Messente API-gebruikersnaam" testid="messente-username" type="password" value={d.api_username ?? ''}
          onChange={(v) => s.onField('api_username', v)} placeholder="Laat leeg om huidige te behouden"
          helper="API-gebruikersnaam uit Messente, niet je dashboard-login. Wordt versleuteld opgeslagen." />
        <TextField label="Messente API-wachtwoord" testid="messente-password" type="password" value={d.api_password ?? ''}
          onChange={(v) => s.onField('api_password', v)} placeholder="Laat leeg om huidige te behouden" />
        <TextField label="WhatsApp afzender" testid="messente-wa-from" value={d.whatsapp_from} onChange={(v) => s.onField('whatsapp_from', v)}
          placeholder="Afzender uit Messente" helper="Neem de geregistreerde WhatsApp-afzender exact over uit Messente, zonder whatsapp:-prefix." />
        <TextField label="Messente SMS afzender" testid="messente-sms-from" value={d.sms_from} onChange={(v) => s.onField('sms_from', v)}
          placeholder="SuriRent" helper="Een door Messente toegestane afzendernaam of telefoonnummer." />
        <p className="text-sm text-muted-foreground">{platform
          ? 'Platformmeldingen kunnen maximaal twee SMS-delen gebruiken; Messente kan per deel kosten rekenen.'
          : 'SMS-berichten worden beperkt tot één segment: 160 GSM-tekens (sommige tekens tellen dubbel) of 70 Unicode-tekens. Bon- en factuurlinks zijn 30 dagen geldig. Bij automatisch aangemaakte huurfacturen wordt direct een SMS geprobeerd.'}</p>
      </div>
      <div className="space-y-3 rounded-xl border border-slate-200 p-4">
        <p className="text-sm font-bold text-slate-900">Goedgekeurde WhatsApp-templates</p>
        <p className="text-xs text-slate-600">
          Koppel je WhatsApp Business-account aan Messente en laat de templates goedkeuren door Meta.
          Vul de templatenaam en exacte taalcode in, geen Content SID.
          Zonder template kun je alleen binnen het 24-uursvenster antwoorden.
          Een beperking van je Meta-account wordt niet opgeheven door deze overstap.
        </p>
        <TextField label="Template taalcode" testid="messente-language" value={d.template_language ?? 'nl'}
          onChange={(v) => s.onField('template_language', v)} placeholder="nl"
          helper="Dezelfde taal voor alle ingestelde templates, bijvoorbeeld nl of en_US." />
        <TextField label="Betaalbewijs templatenaam" testid="messente-receipt-template" value={d.receipt_template}
          onChange={(v) => s.onField('receipt_template', v)} placeholder="betaalbewijs"
          helper="Teksttemplate voor betaalbewijzen en betaalde termijnen." />
        <TextField label="Betaalbewijs als afbeelding templatenaam" testid="messente-receipt-media-template" value={d.receipt_media_template}
          onChange={(v) => s.onField('receipt_media_template', v)} placeholder="betaalbewijs_jpg"
          helper="Template met een afbeeldingsheader en vier tekstvariabelen. Deze heeft voorrang op de teksttemplate." />
        <TextField label="Herinnering templatenaam" testid="messente-reminder-template" value={d.reminder_template}
          onChange={(v) => s.onField('reminder_template', v)} placeholder="betalingsherinnering"
          helper="Voor facturen, openstaande saldi en betalingsherinneringen." />
        <TextField label="Herstelcode templatenaam" testid="messente-authentication-template" value={d.authentication_template}
          onChange={(v) => s.onField('authentication_template', v)} placeholder="herstelcode"
          helper="Authentication-template met een code in {{1}} en een code-kopieren-knop (index 0), voor WhatsApp PIN-herstel. Wachtwoordherstel gaat via SMS." />
        <p className="text-xs text-slate-600">
          Gebruik precies deze invulvelden: {'{{1}}'} naam huurder, {'{{2}}'} bedrijfsnaam,
          {' {{3}}'} bedrag met valuta, {'{{4}}'} bonnummer/factuur/periode, {'{{5}}'} link.
          Dit geldt voor teksttemplates; de vaste tekst vervangt het vrije bericht en eventuele extra tekst.
        </p>
        <p className="text-xs text-slate-600">
          Voor de afbeeldingstemplate: kies een afbeeldingsheader en gebruik {'{{1}}'} t/m {'{{4}}'} in de tekst.
          De echte bon wordt automatisch als header meegestuurd, met een link die 24 uur geldig is.
          Gebruik deze fictieve JPG als voorbeeld voor de goedkeuring:
        </p>
        <p className="text-xs text-slate-600">
          Voorbeeldtekst: Hallo {'{{1}}'}, uw betaling aan {'{{2}}'} van {'{{3}}'} is ontvangen.
          Uw betaalbewijs met referentie {'{{4}}'} vindt u als afbeelding bij dit bericht. Bedankt.
        </p>
        <code data-testid="messente-receipt-media-url" className="block break-all rounded bg-slate-50 p-2 text-xs">
          {receiptMediaUrl?.startsWith('https://') ? receiptMediaUrl : 'Configureer eerst een publieke HTTPS APP_PUBLIC_URL voor deze omgeving.'}
        </code>
        <p className="text-xs text-slate-600">
          De apporigin moet publiek bereikbaar zijn via HTTPS. De afbeeldingstemplate heeft geen {'{{5}}'} in de tekst.
        </p>
        <p className="text-xs text-slate-600">
          Betaalbewijs: {'Hallo {{1}}, {{2}} heeft uw betaling van {{3}} ontvangen. Referentie: {{4}}. Bekijk uw betaalbewijs: {{5}}. Bedankt.'}
        </p>
        <p className="text-xs text-slate-600">
          Herinnering: {'Hallo {{1}}, een betalingsherinnering van {{2}} voor {{3}}. Referentie: {{4}}. Bekijk de gegevens: {{5}}. Neem contact op bij vragen.'}
        </p>
        <p className="text-xs text-slate-600">
          Verstuur alleen naar huurders die toestemming hebben gegeven voor WhatsApp-berichten.
        </p>
      </div>
      <TextField label="Testnummer" testid="messente-test-number" type="tel" value={testNumber} onChange={setTestNumber}
        placeholder="+597..." helper="Vul een ontvangend nummer met landcode in. Bewaar eerst de instellingen." />
      <div>
        <FieldLabel>Testkanaal</FieldLabel>
        <select value={testChannel} onChange={(event) => { setTestChannel(event.target.value); setTestTemplate(''); }}
          data-testid="messente-test-channel" className="mt-1 h-11 w-full rounded-xl border-2 border-slate-200 bg-white px-3">
          <option value="whatsapp">WhatsApp</option>
          <option value="sms">SMS</option>
        </select>
      </div>
      {testChannel === 'whatsapp' && (
      <div>
        <FieldLabel>Testbericht</FieldLabel>
        <select value={testTemplate} onChange={(event) => setTestTemplate(event.target.value)} data-testid="messente-test-template"
          className="mt-1 h-11 w-full rounded-xl border-2 border-slate-200 bg-white px-3">
          <option value="">Vrije tekst (alleen binnen 24 uur)</option>
          <option value="receipt">Betaalbewijs-template</option>
          <option value="receipt_media">Betaalbewijs-afbeeldingstemplate</option>
          <option value="reminder">Herinnering-template</option>
          <option value="authentication">Herstelcode-template (testcode)</option>
        </select>
      </div>
      )}
      {testChannel === 'sms' && d.sms_provider === 'budgetsms' && <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={simulateBudgetSms} onChange={(event) => setSimulateBudgetSms(event.target.checked)}
          data-testid="budgetsms-simulate" />
        Simulatie zonder SMS-verzending of kosten. Uitschakelen verstuurt een echte SMS en kan kosten veroorzaken.
      </label>}
      <ActionRow onSave={s.save} onTest={() => s.test({ to: testNumber.trim(), channel: testChannel, ...(testTemplate ? { template_kind: testTemplate } : {}),
        ...(testChannel === 'sms' && d.sms_provider === 'budgetsms'
          ? { simulate: simulateBudgetSms, expected_sms_provider: 'budgetsms' } : {}) })}
        saving={s.saving} testing={s.testing} canTest={d.enabled && !!testNumber.trim()} />
    </SectionShell>
  );
}

export function ShellyForm({ initial }) {
  const s = useSection('shelly', initial);
  const d = s.data;
  return (
    <SectionShell msg={s.msg} err={s.err}>
      <SwitchField label="Ingeschakeld" testid="shelly-enabled"
        value={d.enabled} onChange={(v) => s.onField('enabled', v)}
        desc="Wanneer aan kun je Shelly smart breakers per appartement aan/uit zetten en verbruik aflezen." />
      <TextField label="Shelly Cloud token" testid="shelly-token" type="password" value={d.cloud_token ?? ''} onChange={(v) => s.onField('cloud_token', v)} placeholder="••••• (laat leeg om huidige te behouden)" helper="Te vinden in je Shelly Cloud account onder Gebruikersinstellingen > Authorization key" />
      <TextField label="Server (regionaal)" testid="shelly-server" value={d.server} onChange={(v) => s.onField('server', v)} placeholder="shelly-cloud.shelly.cloud" helper="Standaard: shelly-cloud.shelly.cloud" />
      <ActionRow onSave={s.save} onTest={s.test} saving={s.saving} testing={s.testing} canTest={d.enabled} />
    </SectionShell>
  );
}

export function DomainForm({ initial, kiosk = false }) {
  const s = useSection('domain', initial);
  const d = s.data;
  // Haal het echte productie target-host + IP op van de backend zodat de
  // DNS instructie exacte waarden toont (i.p.v. placeholders). Deze
  // env-vars worden op de productie server geconfigureerd door Emergent.
  const [target, setTarget] = useState(() => readSeed('/settings/domain/target') || { host: '', ip: '', configured: false, error: '' });
  useEffect(() => {
    let alive = true;
    api.get('/settings/domain/target')
      .then((r) => { if (alive) setTarget(writeSeed('/settings/domain/target', r.data || {})); })
      .catch(() => { /* stil — fallback naar placeholder */ });
    return () => { alive = false; };
  }, []);
  const exampleTarget = target.host || 'app.surirent.sr';
  const exampleIp = target.ip || '<IP van je productie server>';

  // Live DNS + SSL status — refresh elke 30s zodat gebruiker realtime
  // ziet wanneer HTTPS certificaat actief is (via Cloudflare of eigen proxy).
  const [status, setStatus] = useState(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const refreshStatus = useCallback(async () => {
    if (!d.custom_domain) { setStatus(null); return; }
    setStatusLoading(true);
    try {
      const r = await api.get('/settings/domain/status');
      setStatus(r.data);
    } catch { /* stil */ }
    finally { setStatusLoading(false); }
  }, [d.custom_domain]);
  useEffect(() => {
    // Éénmalig laden bij mount + wanneer domain-veld verandert.
    // Polling (voorheen 30s setInterval) VERWIJDERD — de widget heeft
    // een expliciete refresh-knop en de user opent deze pagina zelden.
    // SSE dekt overige mutations; DNS/SSL status is een externe check
    // die niet via SSE binnenkomt, dus we vertrouwen op de refresh-knop.
    refreshStatus();
  }, [refreshStatus]);

  const fields = (
    <>
      <SwitchField label="Ingeschakeld" testid="domain-enabled"
        value={d.enabled} onChange={(v) => s.onField('enabled', v)}
        desc="Wanneer aan, herkent het platform inkomende requests op jouw domein." />
      <TextField kiosk={kiosk} label="Custom domein (login)" testid="domain-custom" value={d.custom_domain} onChange={(v) => s.onField('custom_domain', v.trim().toLowerCase())} placeholder="login.mijnbedrijf.com" helper="Inlogportaal van je klant. Zonder https:// en zonder pad." />

      {/* Live status widget — vervangt de losse verificatie-badge */}
      {d.custom_domain && (
        <div>
          {kiosk && <p className="mb-2 text-xs text-slate-500">De status toont het opgeslagen domein.</p>}
          <DomainStatusWidget status={status} loading={statusLoading} onRefresh={refreshStatus} />
        </div>
      )}

      <div className="bg-orange-50 border border-orange-200 rounded-xl p-4 text-xs text-slate-700 space-y-2">
        <p className="font-bold flex items-center gap-2 text-slate-900"><Shield className="w-4 h-4 text-[#FF5C00]" /> DNS configuratie (bij de klant)</p>
        {!target.configured && target.error && (
          <p className="text-amber-700 bg-amber-50 border border-amber-200 rounded p-2">
            <b>Let op:</b> {target.error} — Zet <code>APP_PUBLIC_HOST</code> in de server-omgeving (Coolify). De waarden hieronder zijn tot dan voorbeelden.
          </p>
        )}
        <p>Laat de klant bij zijn domeinregistrar één van deze records aanmaken:</p>
        <pre className="bg-white border border-slate-200 rounded-lg p-2 font-mono text-[11px] overflow-x-auto">
{`Type:   CNAME
Naam:   ${d.custom_domain || 'login'}
Waarde: ${exampleTarget}
TTL:    3600

OF (als CNAME niet kan op root):

Type:   A
Naam:   ${d.custom_domain || '@'}
Waarde: ${exampleIp}
TTL:    3600`}
        </pre>
        <p className="text-slate-500">Na DNS-propagatie (max 24u): klik <b>Test verbinding</b> om te verifiëren.</p>
      </div>

      <div className="bg-blue-50 border border-blue-200 rounded-xl p-4 text-xs text-slate-700 space-y-2">
        <p className="font-bold flex items-center gap-2 text-slate-900"><Shield className="w-4 h-4 text-blue-600" /> Server (Coolify) — door de beheerder</p>
        <ol className="list-decimal ml-4 space-y-1 text-slate-600">
          <li>Open in Coolify de applicatie → <b>Configuration</b> → veld <b>Domains</b>.</li>
          <li>Voeg het domein van de klant toe aan de web-service, komma-gescheiden, bv. <code>https://app.example.com,https://{d.custom_domain || 'login.klant.nl'}</code>.</li>
          <li>Zorg dat de DNS van de klant naar het IP van je Coolify-server wijst.</li>
          <li>Klik <b>Save</b> en <b>Redeploy</b>. Coolify maakt automatisch een gratis Let&rsquo;s Encrypt-certificaat.</li>
          <li>Zet hierboven <b>Ingeschakeld</b> aan, sla op en klik <b>Test verbinding</b>.</li>
        </ol>
        <p className="text-slate-500">Gebruikt de klant Cloudflare? Zet de DNS-record dan eerst op &ldquo;DNS only&rdquo; (grijze wolk) tot het certificaat is uitgegeven.</p>
      </div>
      <div className="border-t border-slate-200 pt-4 space-y-3">
        <SwitchField label="Marketing website" testid="domain-marketing-enabled"
          value={d.marketing_enabled} onChange={(v) => s.onField('marketing_enabled', v)}
          desc="Toont je publieke verhuur-website (beschikbare en bezette appartementen) op dit domein." />
        <TextField kiosk={kiosk} label="Marketing domein" testid="domain-marketing" value={d.marketing_domain}
          onChange={(v) => s.onField('marketing_domain', v.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))}
          placeholder="mijnbedrijf.com" helper="Bijv. mijnbedrijf.com voor de website en login.mijnbedrijf.com voor inloggen. Zelfde DNS- en Coolify-stappen als hierboven. De inhoud bewerk je bij Landing editor." />
      </div>
    </>
  );
  if (kiosk) return (
    <div className="space-y-4" data-testid="domain-kiosk-page">
      <div className="sticky top-0 z-10 bg-[#F4F5F7] py-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-2xl font-extrabold text-slate-900"><Globe className="h-6 w-6" /> Eigen domein</h2>
            <p className="mt-0.5 text-sm text-slate-500">Beheer het domein voor inloggen en uw website.</p>
          </div>
          <button type="button" onClick={s.save} disabled={s.saving || s.testing} data-testid="settings-save"
            className="flex h-11 items-center gap-2 rounded-xl bg-gradient-to-r from-[#FF8A3D] to-[#FF5C00] px-5 font-bold text-white shadow-md transition active:scale-95 disabled:opacity-50">
            {s.saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Opslaan
          </button>
        </div>
        {s.err && <div role="alert" className="mt-3 flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm font-bold text-red-600"><AlertCircle className="h-4 w-4" />{s.err}</div>}
        {s.msg && <div role="status" className="mt-3 flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm font-bold text-emerald-700"><Check className="h-4 w-4" />{s.msg}</div>}
      </div>
      <fieldset disabled={s.saving || s.testing} className="min-w-0 space-y-6 rounded-2xl border border-slate-200 bg-white p-4 md:p-6" data-testid="domain-kiosk-card">
        {fields}
        <div className="border-t border-slate-100 pt-4">
          <button type="button" onClick={() => s.test()} disabled={!d.enabled || !d.custom_domain} data-testid="settings-test"
            className="flex h-11 items-center gap-2 rounded-xl border-2 border-[#FF5C00] px-5 font-bold text-[#FF5C00] hover:bg-orange-50 disabled:opacity-50">
            {s.testing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Power className="h-4 w-4" />} Test verbinding
          </button>
          <p className="mt-2 text-xs text-slate-500">De test gebruikt het opgeslagen domein. Sla wijzigingen eerst op.</p>
        </div>
      </fieldset>
    </div>
  );
  return (
    <SectionShell msg={s.msg} err={s.err}>
      {fields}
      <ActionRow onSave={s.save} onTest={s.test} saving={s.saving} testing={s.testing} canTest={d.enabled && !!d.custom_domain} />
    </SectionShell>
  );
}

// =====================================================================
// DomainStatusWidget — live 4-staps status kaart. Toont waar in de flow
// de gebruiker is (DNS → Emergent linking → SSL → Live) met kleuren en
// duidelijke volgende-stap aanwijzing.
// =====================================================================
function DomainStatusWidget({ status, loading, onRefresh }) {
  if (!status) {
    return (
      <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 text-xs text-slate-500 flex items-center gap-2">
        <Loader2 className="w-3.5 h-3.5 animate-spin" /> Status ophalen…
      </div>
    );
  }
  const STATE_META = {
    not_configured: { color: 'slate', label: 'Niet ingesteld', icon: '○', desc: 'Vul een domein in en sla op.' },
    disabled: { color: 'slate', label: 'Uitgeschakeld', icon: '⏸', desc: 'Zet Ingeschakeld aan om te activeren.' },
    dns_missing: { color: 'red', label: 'DNS ontbreekt', icon: '✕', desc: 'DNS record is nog niet gepropageerd of niet ingesteld.' },
    dns_wrong: { color: 'red', label: 'DNS wijst verkeerd', icon: '✕', desc: 'CNAME/A-record wijst niet naar de juiste target.' },
    dns_ok_ssl_pending: { color: 'amber', label: 'SSL vereist', icon: '⏳', desc: 'DNS ✓ — regel zelf HTTPS via Cloudflare of eigen reverse-proxy.' },
    cloudflare_loop: { color: 'red', label: 'Cloudflare loop', icon: '⚠', desc: 'DNS + SSL ✓ maar Cloudflare blokkeert — zet CNAME op DNS-only (grijze wolk).' },
    live: { color: 'emerald', label: 'Live', icon: '✓', desc: 'Domein is bereikbaar via HTTPS.' },
  };
  const m = STATE_META[status.status] || STATE_META.not_configured;
  const colorMap = {
    slate: 'bg-slate-50 border-slate-200 text-slate-700',
    red: 'bg-red-50 border-red-200 text-red-800',
    amber: 'bg-amber-50 border-amber-200 text-amber-800',
    emerald: 'bg-emerald-50 border-emerald-200 text-emerald-800',
  };
  const dotMap = {
    slate: 'bg-slate-400', red: 'bg-red-500', amber: 'bg-amber-500', emerald: 'bg-emerald-500',
  };
  return (
    <div className={`border rounded-xl p-4 ${colorMap[m.color]}`} data-testid="domain-status-widget">
      <div className="flex items-start justify-between gap-3 mb-3">
        <div className="flex items-center gap-2">
          <span className={`w-2.5 h-2.5 rounded-full ${dotMap[m.color]} ${m.color === 'amber' || m.color === 'emerald' ? 'animate-pulse' : ''}`} />
          <span className="text-xs font-black uppercase tracking-widest">Status: {m.label}</span>
        </div>
        <button onClick={onRefresh} disabled={loading}
          data-testid="domain-status-refresh"
          className="text-[10px] font-bold hover:opacity-70 inline-flex items-center gap-1">
          {loading ? <Loader2 className="w-3 h-3 animate-spin" /> : '↻'} Vernieuwen
        </button>
      </div>
      <p className="text-xs mb-3">{status.message}</p>

      {/* 4-stappen progress */}
      <div className="grid grid-cols-4 gap-2 mb-3" data-testid="domain-status-steps">
        <StatusStep label="Domein" ok={!!status.custom_domain} />
        <StatusStep label="DNS" ok={status.dns_ok} />
        <StatusStep label="SSL" ok={status.ssl_ok} />
        <StatusStep label="Live" ok={status.status === 'live'} />
      </div>

      {/* Details */}
      <div className="text-[10px] space-y-0.5 opacity-80">
        {status.custom_domain && <p>Domein: <code className="font-mono">{status.custom_domain}</code></p>}
        {status.target_host && <p>Target: <code className="font-mono">{status.target_host}</code>{status.target_ip ? ` (${status.target_ip})` : ''}</p>}
        {status.resolved_ip && <p>Resolveert naar: <code className="font-mono">{status.resolved_ip}</code></p>}
        {status.https_status_code && <p>HTTPS response: <b>{status.https_status_code}</b></p>}
        {status.ssl_provider_label && (
          <p className="text-emerald-700 font-bold" data-testid="domain-status-ssl-provider">
            ✓ SSL provider: {status.ssl_provider_label}
          </p>
        )}
      </div>
    </div>
  );
}

function StatusStep({ label, ok }) {
  return (
    <div className={`text-center p-2 rounded-lg text-[10px] font-bold ${ok ? 'bg-emerald-100 text-emerald-700' : 'bg-white text-slate-400 border border-slate-200'}`}>
      <div className="text-base mb-0.5">{ok ? '✓' : '○'}</div>
      {label}
    </div>
  );
}

export function InvoicingForm({ initial, onSaved, onDirty }) {
  const s = useSection('invoicing', initial, onSaved, onDirty);
  const d = s.data;
  const mode = d.mode || 'grace_workdays';
  return (
    <SectionShell msg={s.msg} err={s.err}>
      <SwitchField label="Ingeschakeld" testid="invoicing-enabled"
        value={d.enabled} onChange={(v) => s.onField('enabled', v)}
        desc="Wanneer aan, kan het systeem automatisch maandelijkse huur-facturen aanmaken." />
      <SwitchField label="Automatisch genereren" testid="invoicing-auto"
        value={d.auto_generate} onChange={(v) => s.onField('auto_generate', v)}
        desc="Genereer facturen automatisch voor elke bewoonde woning na het verlopen van de deadline." />

      {/* Modus-keuze */}
      <div>
        <FieldLabel>Factuur-datum bepalen op basis van</FieldLabel>
        <div className="mt-2 grid grid-cols-1 sm:grid-cols-3 gap-2">
          {[
            {
              id: 'grace_workdays',
              title: 'Grace-periode (werkdagen)',
              desc: 'Na einde vorige maand + N werkdagen. Slaat weekenden over.',
            },
            {
              id: 'fixed_day',
              title: 'Vaste dag van de maand',
              desc: 'Altijd op een specifieke dag (bv. de 5e). 31 wordt indien nodig teruggezet naar de laatste van de maand.',
            },
            {
              id: 'due_next_month',
              title: 'Vervalt in volgende maand',
              desc: 'Factuur op vaste dag van huidige maand, vervalt op vaste dag van de volgende maand (bv. 1 juli → vervalt 10 augustus).',
            },
          ].map((opt) => (
            <button type="button" key={opt.id}
              onClick={() => s.onField('mode', opt.id)}
              data-testid={`invoicing-mode-${opt.id}`}
              className={`text-left rounded-xl border-2 p-3 transition ${
                mode === opt.id
                  ? 'border-[#FF5C00] bg-orange-50'
                  : 'border-slate-200 hover:border-slate-300 bg-white'
              }`}>
              <div className="flex items-center gap-2 mb-1">
                <span className={`w-4 h-4 rounded-full border-2 ${mode === opt.id ? 'border-[#FF5C00] bg-[#FF5C00]' : 'border-slate-300'}`} />
                <span className="font-bold text-sm text-slate-900">{opt.title}</span>
              </div>
              <p className="text-[11px] text-slate-500">{opt.desc}</p>
            </button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        {mode === 'fixed_day' || mode === 'due_next_month' ? (
          <TextField label="Vaste factuurdag (1–31)" testid="invoicing-billing-day"
            type="number"
            value={d.billing_day} onChange={(v) => s.onField('billing_day', Math.max(1, Math.min(31, parseInt(v, 10) || 1)))}
            placeholder="1"
            helper="Dag van elke maand waarop de facturen worden aangemaakt. 30/31 wordt naar laatste dag verplaatst indien nodig." />
        ) : (
          <TextField label="Grace periode (werkdagen)" testid="invoicing-grace"
            type="number"
            value={d.grace_workdays} onChange={(v) => s.onField('grace_workdays', parseInt(v, 10) || 0)}
            placeholder="10"
            helper="Aantal werkdagen na einde van de maand voordat de volgende factuur automatisch wordt aangemaakt." />
        )}
        {mode === 'due_next_month' ? (
          <TextField label="Vervaldag (in volgende maand)" testid="invoicing-due-day"
            type="number"
            value={d.due_day} onChange={(v) => s.onField('due_day', Math.max(1, Math.min(31, parseInt(v, 10) || 1)))}
            placeholder="10"
            helper="Dag van de VOLGENDE maand waarop de factuur vervalt. Bv. juli-factuur + 10 → vervalt 10 augustus." />
        ) : (
          <TextField label="Betaaltermijn (dagen)" testid="invoicing-payment-term"
            type="number"
            value={d.payment_term_days} onChange={(v) => s.onField('payment_term_days', Math.max(0, Math.min(180, parseInt(v, 10) || 0)))}
            placeholder="14"
            helper="Aantal KALENDERdagen tussen factuurdatum en vervaldatum. De factuur wordt overdue zodra deze datum is verstreken." />
        )}
        <TextField label="Herinnering (dagen vóór vervaldatum)" testid="invoicing-reminder-days"
          type="number"
          value={d.reminder_days_before} onChange={(v) => s.onField('reminder_days_before', Math.max(0, Math.min(14, parseInt(v, 10) || 0)))}
          placeholder="3"
          helper="Aantal dagen vóór vervaldatum waarop een herinnering (eerst SMS, daarna eventueel WhatsApp, plus email) wordt gestuurd. 0 = uit. Bericht wordt max. 1× per drempel verstuurd." />
        <div>
          <FieldLabel>Laatst uitgevoerd</FieldLabel>
          <input type="text" value={d.last_auto_run || '—'} disabled
            data-testid="invoicing-last-run"
            className="w-full mt-1 h-11 px-3 rounded-xl border-2 border-slate-200 bg-slate-50 text-slate-400" />
          <p className="text-[11px] text-slate-400 mt-1">Read-only: laatste keer dat de auto-generatie liep.</p>
        </div>
      </div>
      {(d.reminder_days_before || 0) > 0 && (
        <div className="bg-purple-50 border border-purple-200 rounded-xl p-3 text-xs text-slate-700 flex items-start gap-2"
          data-testid="invoicing-reminder-info">
          <span className="text-purple-600 text-lg leading-none">🔔</span>
          <div className="flex-1">
            <b className="text-purple-800">Automatische reminder actief:</b>{' '}
            huurders krijgen <b>{d.reminder_days_before}</b> dag{Number(d.reminder_days_before) === 1 ? '' : 'en'} vóór de vervaldatum
            eerst een SMS + email (mits kanaal is ingeschakeld en huurder een telefoon/email heeft).
            Bij een geweigerde SMS wordt WhatsApp geprobeerd als een WhatsApp-afzender is ingesteld.
            Bij een onzekere verzendstatus gebeurt dit niet, om dubbele berichten te voorkomen.
            Ook bij een later afleverrapport ‘niet afgeleverd’ volgt WhatsApp.
            Als de factuur nog openstaat, volgt eenmalig een dringende herinnering op de dag na de vervaldatum,
            met dezelfde kanaalvolgorde, mits Messente is ingeschakeld en de huurder een telefoonnummer heeft.
            De loop draait tussen 09:00 en 10:00 (Suriname-tijd).
          </div>
          <button type="button"
            onClick={async () => {
              try {
                await api.post('/admin/run-upcoming-invoice-reminders');
                s.setMsg('Reminder-cyclus handmatig uitgevoerd. Controleer WhatsApp/mail-log voor bezorging.');
              } catch (e) { s.setErr(formatError(e)); }
            }}
            data-testid="invoicing-reminder-run-now"
            className="shrink-0 h-8 px-3 rounded-lg bg-purple-600 hover:bg-purple-700 text-white text-xs font-bold">
            Test nu
          </button>
        </div>
      )}
      {(d.next_auto_run || d.billing_day_of_month) && (
        <div className="bg-blue-50 border border-blue-200 rounded-xl p-4"
          data-testid="invoicing-next-run-info">
          <p className="text-[11px] font-black uppercase tracking-widest text-blue-700 mb-1">Volgende automatische run</p>
          <div className="flex items-baseline gap-3 flex-wrap">
            <span className="text-2xl font-black text-slate-900">
              {d.next_auto_run
                ? new Date(d.next_auto_run).toLocaleDateString('nl-NL', { day: 'numeric', month: 'long', year: 'numeric' })
                : '—'}
            </span>
            {d.billing_day_of_month && (
              <span className="text-xs text-slate-600">
                (= dag <b>{d.billing_day_of_month}</b> van de maand)
              </span>
            )}
          </div>
          <p className="text-[11px] text-slate-500 mt-1">
            {mode === 'fixed_day'
              ? <>Vaste factuurdag: <b>dag {d.billing_day || 1}</b> van elke maand. Wijzig hierboven om eerder of later te factureren.</>
              : mode === 'due_next_month'
              ? <>Factuur op <b>dag {d.billing_day || 1}</b> van de maand, vervalt op <b>dag {d.due_day || 10}</b> van de volgende maand.</>
              : <>Berekend uit: einde vorige maand + {d.grace_workdays || 10} werkdagen (weekenden overslaan). Verlaag om eerder in de maand te factureren.</>}
          </p>
        </div>
      )}
      <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-4 text-xs text-slate-700">
        <p className="font-bold text-emerald-800 mb-1">Hoe werkt het?</p>
        <ol className="list-decimal pl-5 space-y-1">
          {mode === 'fixed_day' ? (
            <>
              <li>Op dag <b>{d.billing_day || 1}</b> van elke maand genereert het systeem de facturen voor alle bewoonde woningen.</li>
              <li>Valt de dag niet in de maand (bv. 31 februari) → laatste dag van die maand.</li>
              <li>Vervaldatum = factuurdatum + <b>{d.payment_term_days || 14}</b> kalenderdagen.</li>
              <li>Eventueel vooruitbetaald saldo wordt automatisch verrekend.</li>
            </>
          ) : mode === 'due_next_month' ? (
            <>
              <li>Op dag <b>{d.billing_day || 1}</b> van elke maand genereert het systeem de facturen voor alle bewoonde woningen.</li>
              <li>De vervaldatum wordt gezet op dag <b>{d.due_day || 10}</b> van de <b>volgende</b> maand.</li>
              <li>Voorbeeld: Huur-factuur aangemaakt op {d.billing_day || 1} juli → vervalt op {d.due_day || 10} augustus.</li>
              <li>Handig als je huurders altijd tot een vaste dag in de volgende maand tijd wil geven om te betalen.</li>
              <li>Eventueel vooruitbetaald saldo wordt automatisch verrekend.</li>
            </>
          ) : (
            <>
              <li>Aan het einde van elke maand wordt de huidige huur als verlopen beschouwd.</li>
              <li>De huurder krijgt <b>{d.grace_workdays || 10}</b> werkdagen om alsnog te betalen.</li>
              <li>Daarna genereert het systeem automatisch de volgende factuur voor elke bewoonde woning.</li>
              <li>Vervaldatum = factuurdatum + <b>{d.payment_term_days || 14}</b> kalenderdagen.</li>
              <li>Eventueel vooruitbetaald saldo wordt automatisch verrekend.</li>
            </>
          )}
        </ol>
        <p className="mt-2 text-slate-500">De achtergrond-taak loopt elk uur — meestal binnen 1 uur na de deadline staat alles klaar.</p>
      </div>

      {/* ─── BOETES — automatisch berekenen bij overdue facturen ────────── */}
      <div className="bg-white border-2 border-slate-200 rounded-xl p-4 sm:p-5 space-y-4" data-testid="invoicing-fines-block">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-red-100 text-red-600 flex items-center justify-center shrink-0">
            <AlertCircle className="w-5 h-5" />
          </div>
          <div className="flex-1 min-w-0">
            <h3 className="text-base font-black text-slate-900">Automatische boetes</h3>
            <p className="text-xs text-slate-500 mt-0.5">Reken automatisch een boete door wanneer een huurder achter raakt met betalen. De boete verschijnt dan als aparte regel in het Financieel overzicht van de huurder.</p>
          </div>
        </div>

        <SwitchField label="Ingeschakeld" testid="invoicing-fines-enabled"
          value={d.fines_enabled} onChange={(v) => s.onField('fines_enabled', v)}
          desc="Wanneer aan, berekent het systeem de boete per huurder op basis van hun openstaande achterstallige facturen." />

        {d.fines_enabled && (
          <>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <TextField label="Boete bedrag" testid="invoicing-fines-amount"
                type="number"
                value={d.fines_amount} onChange={(v) => s.onField('fines_amount', Math.max(0, parseFloat(v) || 0))}
                placeholder="50.00"
                helper="Bedrag in de gekozen valuta — per overdue factuur of per dag te laat (afhankelijk van modus)." />
              <div>
                <FieldLabel>Valuta</FieldLabel>
                <select value={d.fines_currency || 'SRD'}
                  onChange={(e) => s.onField('fines_currency', e.target.value)}
                  data-testid="invoicing-fines-currency"
                  className="w-full mt-1 h-11 px-3 rounded-xl border-2 border-slate-200 bg-white font-semibold">
                  <option value="SRD">SRD</option>
                  <option value="USD">USD</option>
                  <option value="EUR">EUR</option>
                </select>
                <p className="text-[11px] text-slate-400 mt-1">Valuta waarin de boete wordt gerekend.</p>
              </div>
              <TextField label="Grace dagen" testid="invoicing-fines-grace"
                type="number"
                value={d.fines_grace_days} onChange={(v) => s.onField('fines_grace_days', Math.max(0, parseInt(v, 10) || 0))}
                placeholder="0"
                helper="Aantal dagen na vervaldatum voordat de boete start. 0 = direct vanaf de 1e dag te laat." />
            </div>

            <div>
              <FieldLabel>Berekeningsmodus</FieldLabel>
              <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-2">
                {[
                  { id: 'per_overdue', title: 'Per vervallen factuur', desc: 'Vast bedrag × aantal achterstallige facturen.' },
                  { id: 'per_day', title: 'Per dag te laat', desc: 'Vast bedrag × totaal dagen te laat (alle overdue facturen samen).' },
                ].map((opt) => {
                  const active = (d.fines_mode || 'per_overdue') === opt.id;
                  return (
                    <button type="button" key={opt.id}
                      onClick={() => s.onField('fines_mode', opt.id)}
                      data-testid={`invoicing-fines-mode-${opt.id}`}
                      className={`text-left rounded-xl border-2 p-3 transition ${
                        active ? 'border-[#FF5C00] bg-orange-50' : 'border-slate-200 hover:border-slate-300 bg-white'
                      }`}>
                      <div className="flex items-center gap-2 mb-1">
                        <span className={`w-4 h-4 rounded-full border-2 ${active ? 'border-[#FF5C00] bg-[#FF5C00]' : 'border-slate-300'}`} />
                        <span className="font-bold text-sm text-slate-900">{opt.title}</span>
                      </div>
                      <p className="text-[11px] text-slate-500">{opt.desc}</p>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-xs text-slate-700 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <div>
                <b className="text-amber-800">Opmerking:</b> De boete wordt alleen zichtbaar in het Financieel overzicht van huurders zodra ze echt een overdue factuur hebben (voorbij grace-dagen). Niets wordt automatisch geïncasseerd — de boete-rij informeert kiosk-medewerker en huurder zodat ze de boete bewust mee kunnen rekenen bij de volgende betaling.
              </div>
            </div>
          </>
        )}
      </div>

      <RecomputeDueDatesButton />

      <ActionRow onSave={s.save} saving={s.saving} canTest={false} />
    </SectionShell>
  );
}

// =====================================================================
// ReceiptsForm — welk formaat gebruikt de Kiosk voor kwitantie-afdruk
// =====================================================================
function ReceiptsForm({ initial, kioskLayout = false, onBack }) {
  const s = useSection('receipts', initial);
  const d = s.data;
  const bon = { ...BON_DEFAULT_OPTS, ...(d.bon || {}) };
  const setBon = (k, v) => s.onField('bon', { ...bon, [k]: v });
  const [kind, setKind] = useState('betaling');
  const kasbon = { show_balance: true, show_employee: true, show_note: true, footer: '', ...(d.kasbon || {}) };
  const borgbon = { show_apartment: true, show_method: true, footer: 'Borg ontvangen.', ...(d.borgbon || {}) };
  const financieel = { show_phone: true, show_apartment: true, show_credit: true, show_details: true, footer: 'Vriendelijk bedankt!', ...(d.financieel || {}) };
  const setFin = (k, v) => s.onField('financieel', { ...financieel, [k]: v });
  const setKas = (k, v) => s.onField('kasbon', { ...kasbon, [k]: v });
  const setBorg = (k, v) => s.onField('borgbon', { ...borgbon, [k]: v });
  const chk = (id, label, obj, set, k) => (
    <label key={id} className="flex items-center gap-3 text-sm text-slate-700">
      <input type="checkbox" id={id} name={id} checked={!!obj[k]} onChange={(e) => set(k, e.target.checked)} className="w-5 h-5 accent-[#FF5C00]" />
      {label}
    </label>
  );
  const footerField = (id, obj, set, ph) => (
    <label className="block pt-2">
      <span className="text-xs font-bold uppercase tracking-widest text-slate-500">Voettekst (optioneel)</span>
      <input type="text" id={id} name={id} maxLength={120} value={obj.footer || ''} onChange={(e) => set('footer', e.target.value)}
        placeholder={ph} className="mt-1 w-full h-11 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none" />
    </label>
  );
  const formEl = (
        <div className="space-y-4">
          {kind === 'kasbon' && (
            <div className="rounded-2xl border-2 border-slate-200 bg-white p-4 space-y-3" data-testid="kasbon-options">
              <p className="text-xs font-bold uppercase tracking-widest text-slate-500">Kasbon — zichtbare velden</p>
              {chk('kasbon-balance', 'Kassaldo', kasbon, setKas, 'show_balance')}
              {chk('kasbon-employee', 'Medewerker', kasbon, setKas, 'show_employee')}
              {chk('kasbon-note', 'Opmerking', kasbon, setKas, 'show_note')}
              {footerField('kasbon-footer', kasbon, setKas, 'Bijv. Bedankt')}
            </div>
          )}
          {kind === 'financieel' && (
            <div className="rounded-2xl border-2 border-slate-200 bg-white p-4 space-y-3" data-testid="financieel-options">
              <p className="text-xs font-bold uppercase tracking-widest text-slate-500">Financieel overzicht — zichtbare velden</p>
              {chk('fin-phone', 'Telefoon', financieel, setFin, 'show_phone')}
              {chk('fin-apartment', 'Appartement', financieel, setFin, 'show_apartment')}
              {chk('fin-details', 'Factuurregels per maand', financieel, setFin, 'show_details')}
              {chk('fin-credit', 'Tegoed', financieel, setFin, 'show_credit')}
              {footerField('fin-footer', financieel, setFin, 'Vriendelijk bedankt!')}
            </div>
          )}
          {kind === 'borgbon' && (
            <div className="rounded-2xl border-2 border-slate-200 bg-white p-4 space-y-3" data-testid="borgbon-options">
              <p className="text-xs font-bold uppercase tracking-widest text-slate-500">Borgbon — zichtbare velden</p>
              {chk('borgbon-apartment', 'Appartement', borgbon, setBorg, 'show_apartment')}
              {chk('borgbon-method', 'Betaalmethode', borgbon, setBorg, 'show_method')}
              {footerField('borgbon-footer', borgbon, setBorg, 'Borg ontvangen.')}
            </div>
          )}
          {kind === 'betaling' && (
          <div className="rounded-2xl border-2 border-slate-200 bg-white p-4 space-y-3" data-testid="bon-options">
            <label className="flex items-center gap-3 text-sm font-bold text-slate-800">
              <input type="checkbox" id="bon-split-name" name="bon-split-name" checked={!!bon.split_name}
                onChange={(e) => setBon('split_name', e.target.checked)} className="w-5 h-5 accent-[#FF5C00]" />
              Bedrijfsnaam splitsen (eerste woord op regel 1, rest op regel 2)
            </label>
            <label className="flex items-center gap-3 text-sm font-bold text-slate-800">
              <input type="checkbox" id="bon-apk-normal" name="bon-apk-normal" checked={!!bon.apk_normal}
                onChange={(e) => setBon('apk_normal', e.target.checked)} className="w-5 h-5 accent-[#FF5C00]" />
              KT-V520: bon door webapp laten bepalen (compact, vereist nieuwe APK)
            </label>
            <p className="text-xs font-bold uppercase tracking-widest text-slate-500 pt-2">Zichtbare velden</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {BON_SHOW_FIELDS.map((f) => (
                <label key={f.k} className="flex items-center gap-3 text-sm text-slate-700">
                  <input type="checkbox" id={`bon-${f.k}`} name={`bon-${f.k}`} checked={!!bon[f.k]}
                    onChange={(e) => setBon(f.k, e.target.checked)} className="w-5 h-5 accent-[#FF5C00]" />
                  {f.label}
                </label>
              ))}
            </div>
            <label className="block pt-2">
              <span className="text-xs font-bold uppercase tracking-widest text-slate-500">Voettekst (optioneel)</span>
              <input type="text" id="bon-footer" name="bon-footer" maxLength={120} value={bon.footer || ''}
                onChange={(e) => setBon('footer', e.target.value)} placeholder="Bijv. Bedankt voor uw betaling!"
                data-testid="bon-footer-input"
                className="mt-1 w-full h-11 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none" />
            </label>
          </div>
          )}
          <ExtraLinesEditor
            items={(kind === 'kasbon' ? kasbon : kind === 'borgbon' ? borgbon : kind === 'financieel' ? financieel : bon).extra_lines || []}
            onChange={(v) => (kind === 'kasbon' ? setKas : kind === 'borgbon' ? setBorg : kind === 'financieel' ? setFin : setBon)('extra_lines', v)}
            space={(kind === 'kasbon' ? kasbon : kind === 'borgbon' ? borgbon : kind === 'financieel' ? financieel : bon).bottom_space}
            defSpace={kind === 'betaling' ? 3 : 2}
            onSpace={(v) => (kind === 'kasbon' ? setKas : kind === 'borgbon' ? setBorg : kind === 'financieel' ? setFin : setBon)('bottom_space', v)}
          />
        </div>
  );
  const previewEl = (
    <BonPreview bon={bon} kasbon={kasbon} borgbon={borgbon} financieel={financieel} kind={kind} setKind={setKind} fit={kioskLayout} />
  );
  if (kioskLayout) {
    return (
              <div className="h-full w-full bg-[#FF5C00] flex flex-col" style={{ paddingLeft: '1.5vw', paddingRight: '1.5vw' }} data-testid="kiosk-bon-panel">
                <div className="flex-1 min-h-0 flex gap-3 py-3 overflow-hidden">
                  <section className="flex min-h-0 min-w-0 flex-[3] flex-col overflow-hidden rounded-2xl bg-white p-5" data-testid="kiosk-bon-form">
                    <div className="mb-3 flex items-center justify-between gap-3 shrink-0">
                      <div className="min-w-0">
                        <h1 className="truncate text-xl font-black tracking-tight text-slate-900">Bon &amp; afdrukken</h1>
                        <p className="text-xs font-semibold text-slate-500">Kies wat er op de bon staat.</p>
                      </div>
                      <Printer className="h-5 w-5 text-[#FF5C00]" />
                    </div>
                    {s.err && <p className="mb-2 shrink-0 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{s.err}</p>}
                    {s.msg && <p className="mb-2 shrink-0 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{s.msg}</p>}
                    <div className="min-h-0 flex-1 overflow-y-auto pr-1">
                      {formEl}
                      <ActionRow onSave={s.save} saving={s.saving} canTest={false} />
                    </div>
                  </section>
                  <aside className="flex min-h-0 flex-[2] flex-col overflow-y-auto rounded-2xl bg-white p-6" data-testid="kiosk-bon-summary">
                    <div className="mb-4 flex items-center justify-between gap-3">
                      <h2 className="text-2xl font-black tracking-tight text-slate-900">Voorbeeld</h2>
                      <button type="button" onClick={() => window.dispatchEvent(new CustomEvent('bon-print-sample'))} data-testid="bon-preview-print"
                        title="Print dit voorbeeld" aria-label="Print voorbeeld" className="rounded-full p-2 hover:bg-orange-50 active:scale-95">
                        <Printer className="h-5 w-5 text-[#FF5C00]" />
                      </button>
                    </div>
                    {previewEl}
                    <button type="button" onClick={onBack} data-testid="bon-exit"
                      className="mt-auto inline-flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-slate-100 text-sm font-bold text-slate-700 hover:bg-slate-200">
                      Terug naar kiosk
                    </button>
                  </aside>
                </div>
              </div>
    );
  }
  return (
    <SectionShell msg={s.msg} err={s.err}>
              <p className="text-sm text-slate-600">
                Bepaalt wat er op de bon staat die de Kiosk naar de KT-V520 printer stuurt.
                De opmaak (groottes, vet, uitlijning) ligt vast; hieronder kies je de inhoud.
              </p>
              <div className="grid grid-cols-1 lg:grid-cols-[1fr_auto] gap-6 items-start">
                {formEl}
                {previewEl}
              </div>
              <ActionRow onSave={s.save} saving={s.saving} canTest={false} />
    </SectionShell>
  );
}

const EXTRA_PRESETS = [
  { label: '+ Bankgegevens', items: [
    { text: 'Bankoverschrijving:', bold: true, divider: true }, { text: 'Bank: ' }, { text: 'Rek.nr: ' }, { text: 'T.n.v.: ' },
  ] },
  { label: '+ Eigen blok (met streepjes)', items: [{ text: '', divider: true }] },
  { label: '+ Extra regel', items: [{ text: '' }] },
];

function ExtraLinesEditor({ items, onChange, space, onSpace, defSpace }) {
  const upd = (i, patch) => onChange(items.map((it, j) => (j === i ? { ...it, ...patch } : it)));
  const add = (list) => onChange([...items, ...list.map((x) => ({ where: 'bottom', align: 'left', bold: false, size: 'normal', divider: false, ...x }))].slice(0, 10));
  const sel = 'h-9 px-2 rounded-lg border-2 border-slate-200 text-sm';
  return (
    <div className="rounded-2xl border-2 border-slate-200 bg-white p-4 space-y-3" data-testid="extra-lines">
      <p className="text-xs font-bold uppercase tracking-widest text-slate-500">Extra regels (eigen tekst, max 10)</p>
      {items.map((it, i) => (
        <div key={i} className="space-y-1 border-b border-slate-100 pb-2">
          <input type="text" maxLength={200} value={it.text || ''} onChange={(e) => upd(i, { text: e.target.value })}
            aria-label={`Extra regel ${i + 1}`} placeholder="Tekst, bijv. Rek.nr: 123456"
            className="w-full h-10 px-3 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none" />
          <div className="flex flex-wrap gap-2 items-center">
            <select className={sel} value={it.where || 'bottom'} onChange={(e) => upd(i, { where: e.target.value })} aria-label="Plaats">
              <option value="top">Bovenaan</option><option value="bottom">Onderaan</option>
            </select>
            <select className={sel} value={it.align || 'left'} onChange={(e) => upd(i, { align: e.target.value })} aria-label="Uitlijning">
              <option value="left">Links</option><option value="center">Midden</option><option value="right">Rechts</option>
            </select>
            <select className={sel} value={it.size || 'normal'} onChange={(e) => upd(i, { size: e.target.value })} aria-label="Grootte">
              <option value="normal">Normaal</option><option value="large">Groot</option>
            </select>
            <label className="flex items-center gap-1 text-sm">
              <input type="checkbox" checked={it.divider !== false} onChange={(e) => upd(i, { divider: e.target.checked })} className="w-4 h-4 accent-[#FF5C00]" /> Streepjes erboven
            </label>
            <label className="flex items-center gap-1 text-sm">
              <input type="checkbox" checked={!!it.bold} onChange={(e) => upd(i, { bold: e.target.checked })} className="w-4 h-4 accent-[#FF5C00]" /> Vet
            </label>
            <button type="button" onClick={() => onChange(items.filter((_, j) => j !== i))} className="ml-auto text-sm text-red-600 font-bold">Verwijder</button>
          </div>
        </div>
      ))}
      <div className="flex flex-wrap gap-2">
        {EXTRA_PRESETS.map((p) => (
          <button key={p.label} type="button" onClick={() => add(p.items)}
            className="h-9 px-3 rounded-xl border-2 border-slate-200 text-sm font-bold hover:border-[#FF5C00]">{p.label}</button>
        ))}
      </div>
      <label className="flex items-center gap-2 text-sm text-slate-700" data-testid="bon-bottom-space">
        Witruimte onderaan de bon
        <select className={sel} value={space ?? defSpace} onChange={(e) => onSpace(Number(e.target.value))} aria-label="Witruimte onderaan">
          {[0, 1, 2, 3, 4, 5, 6].map((n) => <option key={n} value={n}>{n === 0 ? 'Geen' : `${n} regel${n > 1 ? 's' : ''}`}</option>)}
        </select>
      </label>
    </div>
  );
}

const BON_DEFAULT_OPTS = {
  split_name: true, apk_normal: true, footer: 'Bedankt voor uw betaling',
  show_address: true, show_phone: true, show_tenant_phone: true, show_apartment: true,
  show_tenant_address: true, show_method: true, show_outstanding_period: true, show_employee: true, show_note: true,
};

const BON_SHOW_FIELDS = [
  { k: 'show_address', label: 'Adres bedrijf' },
  { k: 'show_phone', label: 'Telefoon bedrijf' },
  { k: 'show_apartment', label: 'Appartementnummer' },
  { k: 'show_tenant_address', label: 'Adres bij huurder' },
  { k: 'show_tenant_phone', label: 'Telefoon huurder' },
  { k: 'show_method', label: 'Betaalwijze' },
  { k: 'show_outstanding_period', label: 'Openstaande maand(en)' },
  { k: 'show_employee', label: 'Ontvangen door' },
  { k: 'show_note', label: 'Opmerking' },
];

// Live voorbeeld van de bon: exact de regels die naar de KT-V520 APK gaan.
function BonPreview({ bon, kasbon, borgbon, financieel, layouts, kind, setKind, fit = false }) {
  const [lines, setLines] = useState([]);
  const [loading, setLoading] = useState(true);
  const [scale, setScale] = useState(1);
  const [natH, setNatH] = useState(0);
  const wrapRef = useRef(null);
  const innerRef = useRef(null);
  const [printMsg, setPrintMsg] = useState('');
  const opts = usePrintOptions(true);
  const printSample = async () => {
    setPrintMsg('');
    try {
      const bridge = apkBridge();
      const bt = getSavedPrinter();
      if (bridge) {
        const data = { lines, template: 'lines', receipt_type: { kasbon: 'kasgeld', borgbon: 'deposit', financieel: 'financieel' }[kind] || 'betaling', size_mode: 'normal', paper_width: paperWidth() };
        bridge(JSON.stringify(apkPrintMessage('', data)));
      } else if (opts.first) {
        const { data } = await api.post('/settings/receipts/preview-remote-print', { bon, kasbon, borgbon, financieel, kind, printer_id: opts.first.id });
        trackKtpJob(data.job_id, opts.first.name);
      } else if (bt?.via === 'web') {
        await printLinesBluetooth(lines);
      } else {
        const w = window.open('', '_blank', 'width=320,height=600');
        if (!w) throw new Error('Pop-up geblokkeerd');
        const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
        w.document.write(`<html><body style="margin:0"><div style="width:54mm;font-family:monospace;color:#000">${lines.map((l) => `<div style="text-align:${l.align || 'left'};font-weight:${l.bold ? 700 : 400};font-size:${px[l.size] || px.normal}px;white-space:pre-wrap;min-height:1em">${esc(l.text)}</div>`).join('')}</div></body></html>`);
        w.document.close();
        w.focus();
        w.print();
      }
      setPrintMsg('Voorbeeld naar printer gestuurd');
    } catch (e) {
      setPrintMsg(`Printen mislukt: ${e?.message || e}`);
    }
  };
  const printRef = useRef(printSample);
  printRef.current = printSample;
  useEffect(() => {
    const on = () => printRef.current();
    window.addEventListener('bon-print-sample', on);
    return () => window.removeEventListener('bon-print-sample', on);
  }, []);
  useEffect(() => {
    if (!fit) return undefined;
    const calc = () => {
      const wrap = wrapRef.current;
      const inner = innerRef.current;
      const box = wrap?.closest('[data-testid="kiosk-bon-summary"]');
      if (!wrap || !inner || !box) return;
      const nat = inner.offsetHeight;
      const avail = box.getBoundingClientRect().bottom - wrap.getBoundingClientRect().top - 24 - 64;
      setNatH(nat);
      setScale(Math.max(0.3, Math.min(1, avail / nat)));
    };
    calc();
    window.addEventListener('resize', calc);
    return () => window.removeEventListener('resize', calc);
  }, [fit, lines, kind]);
  const key = JSON.stringify({ bon, kasbon, borgbon, financieel, layouts });
  useEffect(() => {
    let alive = true;
    setLoading(true);
    const h = setTimeout(() => {
      api.post('/settings/receipts/preview-lines', { ...JSON.parse(key), kind })
        .then(({ data }) => { if (alive) setLines(data.lines?.length ? data.lines : [{ text: data.empty || 'Voorbeeld niet beschikbaar', align: 'center' }]); })
        .catch(() => { if (alive) setLines([{ text: 'Voorbeeld niet beschikbaar', align: 'center' }]); })
        .finally(() => { if (alive) setLoading(false); });
    }, 250);
    return () => { alive = false; clearTimeout(h); };
  }, [key, kind]);
  const px = kind === 'betaling'
    ? { normal: 12, small: 13, medium: 14, large: 20 }
    : { normal: 15, small: 15, medium: 18, large: 21 };
  return (
    <div className="lg:sticky lg:top-4" data-testid="bon-preview">
      <div className="flex gap-1 mb-2 justify-center" data-testid="bon-preview-tabs">
        {[['betaling', 'Kwitantie'], ['kasbon', 'Kasbon'], ['borgbon', 'Borgbon'], ['financieel', 'Financieel']].map(([k, l]) => (
          <button key={k} type="button" onClick={() => setKind(k)} data-testid={`bon-tab-${k}`}
            className={`px-3 h-8 rounded-full text-xs font-bold ${kind === k ? 'bg-[#FF5C00] text-white' : 'bg-slate-100 text-slate-600'}`}>{l}</button>
        ))}
      </div>
      <div className="flex items-center justify-between mb-2">
        <p className="text-xs font-bold uppercase tracking-widest text-slate-500 flex items-center gap-2">
          Voorbeeld (58mm) {loading && <Loader2 className="w-3.5 h-3.5 animate-spin text-orange-500" />}
        </p>
        {!fit && (
          <button type="button" onClick={printSample} disabled={loading || !lines.length} data-testid="bon-preview-print-inline"
            title="Print dit voorbeeld" aria-label="Print voorbeeld"
            className="h-9 w-9 rounded-full bg-[#FF5C00] hover:bg-[#e65200] text-white flex items-center justify-center disabled:opacity-50">
            <Printer className="w-4 h-4" />
          </button>
        )}
      </div>
      {printMsg && <p className="text-xs font-semibold text-slate-600 mb-2 text-center">{printMsg}</p>}
      <div ref={wrapRef} style={fit ? { height: natH * scale } : undefined}>
      <div ref={innerRef} className="mx-auto w-fit bg-slate-100 rounded-2xl p-4" style={fit ? { transform: `scale(${scale})`, transformOrigin: 'top center' } : undefined}>
        <div className="bg-white shadow-[0_10px_30px_-12px_rgba(15,23,42,0.35)] border-t-4 border-dashed border-slate-200 p-2"
          data-testid="bon-preview-frame" style={{ width: '58mm', fontFamily: 'monospace', color: '#000', opacity: loading ? 0.5 : 1 }}>
          {lines.map((l, i) => (
            <div key={i} style={{ textAlign: l.align || 'left', fontWeight: l.bold ? 700 : 400, fontSize: px[l.size] || px.normal, whiteSpace: 'pre-wrap', wordBreak: 'break-word', minHeight: '1em' }}>
              {l.text}
            </div>
          ))}
        </div>
      </div>
      </div>
    </div>
  );
}

// Knop om de vervaldata van alle open+partial facturen bij te werken naar
// de HUIDIGE instellingen. Handig na een wijziging in de factureringsmodus.
function RecomputeDueDatesButton() {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [err, setErr] = useState('');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const run = async () => {
    setBusy(true); setErr(''); setResult(null);
    try {
      const { data } = await api.post('/invoices/recompute-due-dates');
      setResult(data);
    } catch (e) {
      setErr(e?.response?.data?.detail || 'Herberekenen is mislukt.');
    } finally {
      setBusy(false);
      setConfirmOpen(false);
    }
  };
  return (
    <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 text-xs text-slate-700 space-y-2">
      <p className="font-bold text-amber-800">Bestaande openstaande facturen bijwerken</p>
      <p className="text-slate-600">
        Bestaande facturen behouden de vervaldatum waarmee ze zijn aangemaakt.
        Klik hieronder om de vervaldatum van alle <b>open</b> en <b>gedeeltelijk betaalde</b>
        facturen te herberekenen volgens de instellingen hierboven. Betaalde en
        verwijderde facturen worden overgeslagen.
      </p>
      {result && (
        <p className="text-emerald-700 font-semibold" data-testid="recompute-result">
          ✓ {result.updated} facturen bijgewerkt{result.skipped ? ` — ${result.skipped} overgeslagen` : ''}.
        </p>
      )}
      {err && <p className="text-red-600 font-semibold" data-testid="recompute-err">{err}</p>}
      {!confirmOpen ? (
        <button type="button" onClick={() => setConfirmOpen(true)}
          data-testid="recompute-btn"
          className="inline-flex items-center gap-2 bg-amber-500 hover:bg-amber-600 text-white font-bold rounded-lg px-4 py-2 text-xs">
          Vervaldata herberekenen
        </button>
      ) : (
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-amber-800 font-semibold">Weet je het zeker?</span>
          <button type="button" onClick={run} disabled={busy}
            data-testid="recompute-confirm"
            className="inline-flex items-center gap-2 bg-emerald-500 hover:bg-emerald-600 text-white font-bold rounded-lg px-4 py-2 text-xs disabled:opacity-50">
            {busy ? 'Bezig…' : 'Ja, bijwerken'}
          </button>
          <button type="button" onClick={() => setConfirmOpen(false)} disabled={busy}
            data-testid="recompute-cancel"
            className="inline-flex items-center gap-2 bg-slate-200 hover:bg-slate-300 text-slate-700 font-bold rounded-lg px-4 py-2 text-xs">
            Annuleren
          </button>
        </div>
      )}
    </div>
  );
}


// ============== Main ==============
export default function SettingsPage({ initialSection, hideSubNav = false, kioskLayout = false, kiosk = false, onBack }) {
  const [section, setSection] = useState(initialSection || 'smtp');
  useEffect(() => {
    if (initialSection) setSection(initialSection);
  }, [initialSection]);
  const [settings, setSettings] = useState(() => readSeed('/settings') || null);
  const [loading, setLoading] = useState(() => !readSeed('/settings'));
  const [err, setErr] = useState('');

  const load = useCallback(async () => {
    setErr('');
    try {
      const { data } = await api.get('/settings');
      setSettings(writeSeed('/settings', data));
    } catch (e) { setErr(formatError(e)); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);
  // Live-sync: settings van andere admin refreshen automatisch.
  useAutoRefresh(load);

  // Content-blok — hergebruikt in beide modes (met/zonder sub-nav).
  const contentBlock = loading || !settings ? (
    <div className="bg-white rounded-2xl border border-orange-100 p-10 flex items-center justify-center text-slate-400 text-sm">
      <Loader2 className="w-4 h-4 animate-spin mr-2" /> Laden...
    </div>
  ) : (
    <>
      {!hideSubNav && (
        <div className="mb-4">
          <p className="text-xs font-bold uppercase tracking-widest text-slate-400">{SECTIONS.find((s) => s.id === section)?.label}</p>
          <p className="text-sm text-slate-600 mt-0.5">{SECTIONS.find((s) => s.id === section)?.desc}</p>
        </div>
      )}
      {section === 'smtp' && <SmtpForm initial={settings.smtp} kiosk={kiosk} />}
      {section === 'messente' && <MessenteForm initial={settings.messente} receiptMediaUrl={settings.whatsapp_receipt_media_url} />}
      {section === 'shelly' && <ShellyForm initial={settings.shelly} />}
      {section === 'invoicing' && <InvoicingForm initial={settings.invoicing} />}
      {section === 'deposit' && <DepositForm initial={settings.deposit} />}
      {section === 'receipts' && <ReceiptsForm initial={settings.receipts} kioskLayout={kioskLayout} onBack={onBack} />}
      {section === 'domain' && <DomainForm initial={settings.domain} kiosk={kiosk} />}
    </>
  );

  // Wanneer we in InstellingenHub geëmbed worden (hideSubNav=true), tonen
  // we alleen de content — de hub levert de header + top-tabs zelf.
  if (kioskLayout) {
    return <div className="h-full min-h-0">{contentBlock}</div>;
  }

  if (hideSubNav) {
    return (
      <div>
        {err && <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-xl px-3 py-2 mb-4">{err}</p>}
        {contentBlock}
      </div>
    );
  }

  return (
    <div>
      <div className="mb-6">
        <h1 className="text-2xl md:text-3xl font-black text-slate-900 tracking-tight">Instellingen</h1>
        <p className="text-sm text-slate-500 mt-1">Beheer instellingen per bedrijf. Wachtwoorden worden versleuteld opgeslagen.</p>
      </div>

      {err && <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-xl px-3 py-2 mb-4">{err}</p>}

      <div className="grid grid-cols-1 lg:grid-cols-[260px,1fr] gap-6">
        {/* Sub-nav */}
        <aside className="lg:sticky lg:top-4 self-start">
          <div className="bg-white rounded-2xl border border-orange-100 p-2 space-y-0.5">
            {SECTIONS.map((s) => {
              const Icon = s.icon;
              const isActive = section === s.id;
              const enabled = s.id !== 'kiosk' && settings?.[s.id]?.enabled;
              return (
                <button key={s.id} onClick={() => setSection(s.id)}
                  data-testid={`settings-tab-${s.id}`}
                  className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-semibold transition-all text-left ${
                    isActive ? 'bg-[#FF5C00] text-white shadow-[0_8px_20px_-5px_rgba(255,92,0,0.55)]'
                      : 'text-slate-700 hover:bg-orange-50 hover:text-[#FF5C00]'
                  }`}>
                  <Icon className="w-4 h-4 shrink-0" />
                  <span className="flex-1 truncate">{s.label}</span>
                  {enabled ? (
                    <span className={`w-2 h-2 rounded-full ${isActive ? 'bg-white' : 'bg-emerald-500'}`} title="Ingeschakeld" />
                  ) : s.id !== 'kiosk' && (
                    <PowerOff className={`w-3 h-3 ${isActive ? 'text-white/60' : 'text-slate-300'}`} />
                  )}
                  <ChevronRight className={`w-3.5 h-3.5 ${isActive ? 'text-white/70' : 'text-slate-300'}`} />
                </button>
              );
            })}
          </div>
        </aside>

        {/* Content */}
        <div className="min-w-0">
          {contentBlock}
        </div>
      </div>
    </div>
  );
}
