import { useState } from 'react';
import { hostConfirm } from '../../../../components/EmbedConfirm';
import {
  ChevronRight, Mail, PiggyBank, Loader2, MessageCircle,
  Calendar, AlertTriangle, Clock, Check, Banknote, Share2, Trash2, RefreshCw,
} from 'lucide-react';
import { api, formatError, fmtMoney, MONTHS_NL } from '../../../../lib/api';
import { openWhatsApp } from '../../../../lib/external-link';
import { SendDialog } from '../../../../components/EmailDialog';
import PaidHistorySection from './PaidHistorySection';
import QuickPayModal from './QuickPayModal';
import RentCheckoutSmsDialog from '../../../../components/RentCheckoutSmsDialog';

// =====================================================================
// InvoiceDetailPage — 1:1 gestileerd zoals PaymentDetail:
//   • Terug-pil bovenaan
//   • Hoofdcard met huurder-naam links + TOTAAL OPENSTAAND rechts + badges
//   • Sub-card "Overzicht" (DetailRow lijst met aantal maanden etc.)
//   • Sub-card "Openstaande facturen" (klikbare rijen → QuickPay)
//   • Sub-card "Betalingsgeschiedenis"
//   • Sub-card "Acties" (E-mail herinnering + WhatsApp deeplink + Registreer)
// =====================================================================
export default function InvoiceDetailPage({ group, credits, tenants = [], onBack, onReminder, onPaid, onCreditClick: _onCreditClick, canManage = true, allowPayment = true, onDeleteInvoice }) {
  const g = group;
  const overdue = (g.overdue || []).filter((i) => (i.status || '') !== 'paid');
  const current = (g.current || []).filter((i) => (i.status || '') !== 'paid');
  const future = (g.upcoming || []).filter((i) => (i.status || '') !== 'paid');
  const paid = (g.all || []).filter((i) => (i.status || '') === 'paid');
  const sev = g.severity;
  const [quickPayInv, setQuickPayInv] = useState(null);
  // Onderscheid maken: klik op rij ("factuur X betalen") vs klik op de
  // "Nieuwe" knop bovenaan ("snelle betaling voor deze huurder"). De modal
  // toont in het laatste geval het totaal van álle openstaande maanden en
  // laat bedrag beginnen bij 0 zodat admin zelf toetst.
  const [quickPayAll, setQuickPayAll] = useState(false);
  const [sendInv, setSendInv] = useState(null);
  const [sendCheckout, setSendCheckout] = useState(false);
  const tenant = tenants.find((t) => t.id === g.tenant_id) || {};
  const [applyingCredit, setApplyingCredit] = useState(false);
  const [rebalancing, setRebalancing] = useState(false);
  const [rebalanceMsg, setRebalanceMsg] = useState('');
  // Sub-page toggle voor "Betalingsgeschiedenis" — vervangt de inline
  // sub-card door een volledige details view die de admin via de Acties
  // knop opent. Terug-knop reset dit naar false.
  const [showHistoryPage, setShowHistoryPage] = useState(false);

  const primaryOpen = overdue[0] || current[0] || future[0] || null;
  const currency = g.currency || primaryOpen?.currency || 'SRD';
  const availableCredit = Number((credits && credits[currency]) || 0);
  const canApplyCredit = canManage && allowPayment && availableCredit > 0 && (overdue.length + current.length) > 0;
  const openCount = overdue.length + current.length;
  const totalOpen = [...overdue, ...current].reduce((s, inv) => {
    const remaining = Number(
      inv.remaining_amount != null
        ? inv.remaining_amount
        : Math.max(0, Number(inv.amount || 0) - Number(inv.paid_amount || 0)),
    );
    return s + remaining;
  }, 0);

  const statusBadge = (() => {
    if (sev === 'critical') return { l: 'Kritiek achterstallig', cls: 'bg-red-100 text-red-700' };
    if (sev === 'late') return { l: 'Achterstallig', cls: 'bg-orange-100 text-orange-700' };
    if ((g.currentCount || 0) > 0) return { l: 'Lopende maand open', cls: 'bg-amber-100 text-amber-700' };
    return { l: 'Op tijd', cls: 'bg-emerald-100 text-emerald-700' };
  })();

  const applyCredit = async () => {
    const target = overdue[0] || current[0];
    if (!target || applyingCredit) return;
    setApplyingCredit(true);
    try {
      const { data } = await api.post(`/invoices/${target.id}/apply-credit`);
      if (onPaid) {
        onPaid({
          receipt_number: 'krediet-verrekening',
          amount: data.applied,
          currency,
          _credit_applied: true,
          _message: `${fmtMoney(data.applied, currency)} tegoed verrekend met ${target.invoice_number}`,
        });
      }
    } catch (e) {
      alert(formatError(e) || 'Kon tegoed niet verrekenen');
    } finally {
      setApplyingCredit(false);
    }
  };

  // Herverdeelt ALLE openstaande tegoeden (payment.credit_remaining) én
  // corrigeert overshoot-facturen FIFO over de openstaande facturen. Handig
  // wanneer een grote betaling van vroeger nog niet volledig is doorgezet
  // naar later aangemaakte (historische) facturen.
  const rebalanceCredits = async () => {
    if (rebalancing) return;
    setRebalancing(true);
    setRebalanceMsg('');
    try {
      const { data } = await api.post(`/tenants/${g.tenant_id}/rebalance-credits`);
      const applied = Number(data.applied || 0);
      const before = Number(data.credit_before || 0);
      const after = Number(data.credit_after || 0);
      if (applied > 0) {
        setRebalanceMsg(`${fmtMoney(applied, currency)} verrekend over ${data.invoices_updated.length} factu${data.invoices_updated.length === 1 ? 'ur' : 'ren'}`);
        if (onPaid) {
          onPaid({
            receipt_number: 'herverdeling',
            amount: applied,
            currency,
            _credit_applied: true,
            _message: `${fmtMoney(applied, currency)} tegoed herverdeeld`,
          });
        }
      } else if (before === 0 && after === 0) {
        setRebalanceMsg('Geen openstaand tegoed gevonden — alles klopt al.');
      } else {
        setRebalanceMsg(`${fmtMoney(after, currency)} tegoed staat nog open (geen passende factuur).`);
      }
    } catch (e) {
      setRebalanceMsg(formatError(e) || 'Herverdeling mislukt');
    } finally {
      setRebalancing(false);
    }
  };

  // ==============================================================
  // Reminder helpers — gedeeld tussen alle openstaande factuur-rijen.
  // E-mail knop triggert een bulk-reminder (alle openstaande maanden
  // in één e-mail). WhatsApp gebruikt Web Share met een gegenereerde
  // JPG-bijlage en valt terug op wa.me deeplink met tekst.
  // Elke knop per rij roept dezelfde helper aan zodat de admin overal
  // dezelfde acties heeft naast Deel/Verwijder.
  // ==============================================================
  const phoneDigits = String(tenant.phone || '').replace(/\D/g, '');
  const hasPhone = phoneDigits.length >= 7;
  const buildReminderText = () => {
    const openInvs = [...overdue, ...current];
    const lines = [
      `Hallo ${tenant.name || ''},`, '',
      'Vriendelijke herinnering — de volgende huurbetalingen staan nog open:', '',
    ];
    openInvs.forEach((inv) => {
      const period = `${MONTHS_NL[inv.period_month - 1]} ${inv.period_year}`;
      const rem = Number(inv.remaining_amount != null ? inv.remaining_amount : Math.max(0, (inv.amount || 0) - (inv.paid_amount || 0)));
      lines.push(`• ${period}: ${inv.currency} ${rem.toLocaleString('nl-NL', { minimumFractionDigits: 2 })}`);
    });
    lines.push('', `Totaal openstaand: ${currency} ${totalOpen.toLocaleString('nl-NL', { minimumFractionDigits: 2 })}`);
    lines.push('', 'Wij verzoeken u vriendelijk het openstaande saldo z.s.m. te voldoen.');
    return lines.join('\n');
  };
  const openWa = async () => {
    if (!hasPhone) return;
    const text = buildReminderText();
    try {
      const resp = await fetch(`${process.env.REACT_APP_BACKEND_URL}/api/tenants/${g.tenant_id}/reminder-image`);
      if (resp.ok) {
        const blob = await resp.blob();
        const file = new File([blob], `herinnering-${(tenant.name || 'huurder').replace(/\s+/g, '-').toLowerCase()}.jpg`, { type: 'image/jpeg' });
        if (typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], text, title: 'Betalingsherinnering' });
          return;
        }
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      // eslint-disable-next-line no-console
      console.warn('[reminder] share fout, fallback wa.me', err);
    }
    openWhatsApp(phoneDigits, text);
  };

  return (
    <div className="space-y-4 pb-24 sm:pb-6" data-testid={`invoice-detail-page-${g.tenant_id}`}>
      {/* ================= SUB-PAGE: BETALINGSGESCHIEDENIS =================
          Wanneer de admin op "Betalingsgeschiedenis" klikt in de Acties-
          kaart, tonen we een volledige details-view i.p.v. de facturen-
          lijst. Terug-knop reset naar de hoofdview. */}
      {showHistoryPage ? (
        <>
          <div className="flex items-center justify-between gap-2">
            <button onClick={() => setShowHistoryPage(false)}
              data-testid="history-back-btn"
              className="inline-flex items-center gap-1.5 text-slate-700 font-bold bg-white hover:bg-slate-50 border-2 border-slate-200 rounded-2xl px-4 py-3 text-sm">
              <ChevronRight className="w-4 h-4 rotate-180" /> Terug
            </button>
          </div>
          <div className="bg-white rounded-2xl shadow-sm p-5 border border-slate-100">
            <div className="flex items-start justify-between gap-3 mb-1">
              <div className="min-w-0 flex-1">
                <h1 className="text-lg sm:text-xl font-black text-slate-900 truncate">{g.apartment_number || 'Geen appartement'}</h1>
                <p className="text-[11px] sm:text-xs text-slate-500 truncate">
                  {g.tenant_name || 'Onbekende huurder'}{g.location_name ? ` · ${g.location_name}` : ''}
                </p>
              </div>
              <span className="text-[10px] font-black uppercase tracking-widest text-slate-400 shrink-0">
                Historie
              </span>
            </div>
          </div>
          <div className="bg-white rounded-2xl shadow-sm border border-slate-100 overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between">
              <h2 className="text-sm font-black text-slate-900 uppercase tracking-widest">Betalingsgeschiedenis</h2>
              <span className="text-[10px] font-bold text-slate-400">
                {paid.length} {paid.length === 1 ? 'betaling' : 'betalingen'}
              </span>
            </div>
            <div className="p-4">
              {paid.length === 0 ? (
                <p className="text-sm text-slate-500 text-center py-6">
                  Nog geen betalingen voor deze huurder.
                </p>
              ) : (
                <PaidHistorySection paidInvoices={paid} currency={currency} testidPrefix={`history-paid-${g.tenant_id}`} />
              )}
            </div>
          </div>
        </>
      ) : (
      <>
      {/* ================= TERUG + NIEUWE (SNEL) ================= */}
      {/* Terug-knop links, "Nieuwe" (snelle betaling) rechts — beide op
          dezelfde hoogte als de "Nieuwe factuur" knop op de facturen-lijst
          (px-4 py-3, rounded-2xl) zodat ze visueel gelijk aanvoelen tussen
          lijst-pagina en detail-pagina. */}
      <div className="flex items-center justify-between gap-2">
        <button onClick={onBack} data-testid="invoice-detail-back"
          className="inline-flex items-center gap-1.5 text-slate-700 font-bold bg-white hover:bg-slate-50 border-2 border-slate-200 rounded-2xl px-4 py-3 text-sm">
          <ChevronRight className="w-4 h-4 rotate-180" /> Terug
        </button>
        <div className="flex items-center gap-2">
          {/* Kleine icon-only "Herverdeel" knop — verplaatst vanuit de
              HOOFDCARD naar hier, naast de "Nieuwe" betaling. Bewust zonder
              tekst zodat de header niet vol staat; title-attribuut + aria
              label geven context voor screen readers en tooltips. */}
          {canManage && allowPayment && <button
            type="button"
            onClick={rebalanceCredits}
            disabled={rebalancing}
            data-testid="rebalance-credits-btn"
            title="Herverdeel alle openstaande tegoeden FIFO over de openstaande facturen."
            aria-label="Herverdeel tegoeden"
            className="inline-flex items-center justify-center w-11 h-11 rounded-2xl bg-white hover:bg-slate-50 border-2 border-slate-200 text-slate-700 transition disabled:opacity-60"
          >
            {rebalancing
              ? <Loader2 className="w-4 h-4 animate-spin" />
              : <RefreshCw className="w-4 h-4" />}
          </button>}
          {canManage && allowPayment && primaryOpen && (
            <button type="button" onClick={() => { setQuickPayAll(true); setQuickPayInv(primaryOpen); }}
              data-testid="quickpay-top-btn"
              className="inline-flex items-center justify-center gap-2 px-4 py-3 bg-[#FF5C00] hover:bg-[#E05200] text-white font-bold rounded-2xl text-sm shadow-[0_10px_25px_-5px_rgba(255,92,0,0.5)] active:scale-[0.98] transition-transform">
              <Banknote className="w-4 h-4" /> Nieuwe
            </button>
          )}
        </div>
      </div>

      {/* ================= HOOFDCARD ================= */}
      <div className="bg-white rounded-2xl shadow-sm p-5 border border-slate-100">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h1 className="text-lg sm:text-xl font-black text-slate-900 truncate">{g.apartment_number || 'Geen appartement'}</h1>
            <p className="text-[11px] sm:text-xs text-slate-500 truncate">
              {g.tenant_name || 'Onbekende huurder'}{g.location_name ? ` · ${g.location_name}` : ''}
            </p>
          </div>
          <div className="text-right shrink-0">
            <p className="text-[10px] sm:text-xs font-black uppercase tracking-widest text-slate-400">Openstaand</p>
            <p className="text-base sm:text-2xl font-black text-slate-900 whitespace-nowrap">{fmtMoney(totalOpen, currency)}</p>
            <p className="text-[10px] sm:text-[11px] text-slate-500">totaal saldo</p>
          </div>
        </div>
        {rebalanceMsg && (
          <p className="text-[11px] font-bold text-slate-700 text-center mt-2" data-testid="rebalance-msg">
            {rebalanceMsg}
          </p>
        )}
        {/* Badges op eigen regel = volledige kaartbreedte. Ultracompact
            (`text-[9px]`, `px-1.5`, `gap-1`) + verkorte labels zodat alle 3
            ook op een smalle Android-viewport (~320px) op één regel passen. */}
        <div className="flex items-center gap-1 flex-wrap mt-3">
          <span className={`text-[9px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded whitespace-nowrap ${statusBadge.cls}`}>{statusBadge.l}</span>
          {openCount > 0 && (
            <span className="text-[9px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded whitespace-nowrap bg-orange-50 text-[#FF5C00]">
              {openCount}× open
            </span>
          )}
          {overdue.length > 0 && (
            <span className="text-[9px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded whitespace-nowrap bg-red-50 text-red-700">
              {overdue.length}× laat
            </span>
          )}
        </div>
      </div>

      {/* SUB-CARD "Overzicht" verwijderd op verzoek gebruiker (2026-02):
          de KPI's (achterstand/lopend/toekomstig) zijn al zichtbaar via
          de badges in de hoofdcard, en de facturenlijst hieronder toont
          de details per regel. */}

      {/* ================= SUB-CARD: TEGOED VERREKENEN (indien) ================= */}
      {canApplyCredit && (
        <div className="bg-white rounded-2xl shadow-sm border border-emerald-200 overflow-hidden">
          <div className="px-4 py-3 border-b border-emerald-100 flex items-center justify-between">
            <h2 className="text-sm font-black text-emerald-900 uppercase tracking-widest">Tegoed beschikbaar</h2>
            <span className="text-[10px] font-bold text-emerald-600">{fmtMoney(availableCredit, currency)}</span>
          </div>
          <div className="px-4 py-3 flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-emerald-100 text-emerald-600 flex items-center justify-center shrink-0">
              <PiggyBank className="w-4 h-4" />
            </div>
            <p className="text-sm text-slate-700 flex-1">Verreken met de oudste openstaande factuur.</p>
            <button type="button" onClick={applyCredit} disabled={applyingCredit}
              data-testid="apply-credit-btn"
              className="shrink-0 px-3 py-2 bg-emerald-500 hover:bg-emerald-600 text-white text-xs font-black rounded-xl disabled:opacity-50 inline-flex items-center gap-1.5">
              {applyingCredit ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
              Verreken
            </button>
          </div>
        </div>
      )}

      {/* ================= SUB-CARD: OPENSTAANDE FACTUREN ================= */}
      {(overdue.length + current.length + future.length) > 0 && (
        <div className="bg-white rounded-2xl shadow-sm border border-slate-100 overflow-hidden" data-testid="invoice-detail-open-list">
          <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between">
            <h2 className="text-sm font-black text-slate-900 uppercase tracking-widest">Openstaande facturen</h2>
            <span className="text-[10px] font-bold text-slate-400">{overdue.length + current.length + future.length} factu{(overdue.length + current.length + future.length) === 1 ? 'ur' : 'ren'}</span>
          </div>
          <div className="divide-y divide-slate-100">
            {[...overdue, ...current, ...future].map((inv) => {
              const bucket = overdue.includes(inv) ? 'overdue' : current.includes(inv) ? 'current' : 'future';
              const cfg = bucket === 'overdue'
                ? { chip: 'bg-red-50 text-red-700', iconBg: 'bg-red-50 text-red-600', label: 'Te laat', Icon: AlertTriangle }
                : bucket === 'current'
                  ? { chip: 'bg-orange-50 text-[#FF5C00]', iconBg: 'bg-orange-50 text-[#FF5C00]', label: 'Deze maand', Icon: Calendar }
                  : { chip: 'bg-slate-100 text-slate-600', iconBg: 'bg-slate-100 text-slate-500', label: 'Toekomst', Icon: Clock };
              const monthName = MONTHS_NL[(inv.period_month || 1) - 1];
              const canPay = canManage && allowPayment && bucket !== 'future';
              const remaining = Number(
                inv.remaining_amount != null
                  ? inv.remaining_amount
                  : Math.max(0, Number(inv.amount || 0) - Number(inv.paid_amount || 0)),
              );
              const partial = Number(inv.paid_amount || 0) > 0;
              return (
                <div key={inv.id} className="px-4 py-3 hover:bg-slate-50 transition"
                  data-testid={`inv-row-${inv.id}`}>
                  {/* Regel 1: klikbare kern (icoon + maand + bedrag rechts) */}
                  <button type="button"
                    onClick={() => canPay && (setQuickPayAll(false), setQuickPayInv(inv))}
                    disabled={!canPay}
                    data-testid={`inv-card-${inv.id}`}
                    className={`w-full text-left flex items-center gap-3 ${canPay ? '' : 'opacity-70 cursor-default'}`}>
                    <div className={`w-9 h-9 rounded-xl ${cfg.iconBg} flex items-center justify-center shrink-0`}>
                      <cfg.Icon className="w-4 h-4" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="font-bold text-slate-900 text-sm truncate">
                        {monthName} {inv.period_year}
                      </p>
                      <p className="text-[11px] text-slate-500 mt-0.5 font-mono truncate">{inv.invoice_number}</p>
                    </div>
                    <div className="text-right shrink-0">
                      <p className="font-black text-slate-900 text-sm whitespace-nowrap">{fmtMoney(remaining, inv.currency)}</p>
                      <p className="text-[10px] text-slate-400">{bucket === 'future' ? 'toekomst' : 'nog open'}</p>
                    </div>
                  </button>
                  {/* Regel 2: badges links + acties rechts — eigen regel zodat
                      niks wordt afgekapt op smalle iPhone-viewport. */}
                  <div className="mt-2 flex items-center justify-between gap-2 pl-12">
                    <div className="flex items-center gap-1 flex-wrap min-w-0">
                      <span className={`text-[9px] font-black uppercase tracking-wider px-1.5 py-0.5 rounded whitespace-nowrap ${cfg.chip}`}>
                        {cfg.label}
                      </span>
                      {partial && (
                        <span className="text-[9px] font-black uppercase tracking-wider px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 whitespace-nowrap">
                          partieel
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {/* Deel-knop: opent SendDialog voor deze specifieke factuur */}
                      {canManage && <button type="button"
                        onClick={(e) => { e.stopPropagation(); setSendInv(inv); }}
                        data-testid={`inv-share-${inv.id}`}
                        title="Deel deze factuur via WhatsApp of E-mail"
                        className="w-8 h-8 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-600 inline-flex items-center justify-center transition active:scale-95">
                        <Share2 className="w-3.5 h-3.5" />
                      </button>}
                      {/* E-mail herinnering — stuurt bulk-reminder met ALLE
                          openstaande maanden naar huurder via backend. Toont
                          bij elke openstaande rij zodat admin niet naar een
                          apart actie-blok hoeft te scrollen. */}
                      {canManage && <button type="button"
                        onClick={(e) => { e.stopPropagation(); onReminder && onReminder(g, 'email'); }}
                        data-testid={`inv-email-${inv.id}`}
                        title="Stuur e-mail herinnering met alle openstaande maanden"
                        className="w-8 h-8 rounded-lg bg-blue-50 hover:bg-blue-100 text-blue-600 inline-flex items-center justify-center transition active:scale-95">
                        <Mail className="w-3.5 h-3.5" />
                      </button>}
                      {/* WhatsApp — Web Share met JPG-bijlage, fallback wa.me
                          deeplink. Disabled wanneer huurder geen telefoon heeft. */}
                      {canManage && <button type="button"
                        disabled={!hasPhone}
                        onClick={(e) => { e.stopPropagation(); openWa(); }}
                        data-testid={`inv-wa-${inv.id}`}
                        title={hasPhone ? `Deel herinnering-foto via WhatsApp met ${tenant.name}` : 'Huurder heeft geen telefoonnummer'}
                        className="w-8 h-8 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-600 inline-flex items-center justify-center transition active:scale-95 disabled:opacity-40 disabled:cursor-not-allowed">
                        <MessageCircle className="w-3.5 h-3.5" />
                      </button>}
                      {/* Verwijder-knop: alleen onbetaalde facturen zonder plan */}
                      {canManage && !partial && !(inv.plans && inv.plans.length > 0) && (
                        <button type="button"
                          onClick={async (e) => {
                            e.stopPropagation();
                            const periodLabel = `${monthName} ${inv.period_year}`;
                            if (!(await hostConfirm(`Factuur ${inv.invoice_number} (${periodLabel}) definitief verwijderen?\n\nDit kan niet ongedaan worden gemaakt.`))) return;
                            if (onDeleteInvoice) onDeleteInvoice(inv);
                            else window.dispatchEvent(new CustomEvent('invoice-delete', { detail: { invoice: inv } }));
                          }}
                          data-testid={`inv-delete-${inv.id}`}
                          title="Factuur verwijderen"
                          className="w-8 h-8 rounded-lg bg-red-50 hover:bg-red-500 hover:text-white text-red-500 inline-flex items-center justify-center transition active:scale-95">
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ================= SUB-CARD: ALLES OP TIJD ================= */}
      {openCount === 0 && future.length === 0 && (
        <div className="bg-white rounded-2xl shadow-sm border border-emerald-200 overflow-hidden">
          <div className="p-6 text-center">
            <div className="w-14 h-14 rounded-2xl bg-emerald-500 flex items-center justify-center mx-auto mb-3">
              <Check className="w-7 h-7 text-white" />
            </div>
            <p className="text-lg font-black text-emerald-900">Alles op tijd</p>
            <p className="text-sm text-emerald-700 mt-1">Geen openstaande facturen — deze huurder loopt netjes bij.</p>
          </div>
        </div>
      )}

      {/* ================= SUB-CARD: ACTIES ================= */}
      {/* Bevat nu 1 primaire actie: navigeren naar "Betalingsgeschiedenis"
          detail-view. De Herverdeel-actie is verhuisd naar de hoofdcard
          (compacte knop rechts naast de huurder-naam). */}
      <div className="bg-white rounded-2xl shadow-sm border border-slate-100 overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-100">
          <h2 className="text-sm font-black text-slate-900 uppercase tracking-widest">Acties</h2>
        </div>
        <div className="p-4">
          {canManage && allowPayment && openCount > 0 && <button type="button" onClick={() => setSendCheckout(true)} disabled={!hasPhone}
            className="mb-3 inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl border-2 border-orange-200 px-4 py-3 text-sm font-bold text-orange-700 hover:bg-orange-50 disabled:opacity-40"
            title={hasPhone ? 'Stuur een persoonlijke link om huur online te betalen' : 'Huurder heeft geen telefoonnummer'}>
            <MessageCircle className="h-4 w-4" /> SMS-betaallink versturen
          </button>}
          <button
            type="button"
            onClick={() => setShowHistoryPage(true)}
            data-testid="open-payment-history-btn"
            className="w-full h-12 rounded-xl bg-[#FF5C00] hover:bg-orange-600 text-white font-bold text-sm inline-flex items-center justify-center gap-2 transition shadow-sm"
          >
            <Clock className="w-4 h-4" />
            Betalingsgeschiedenis
            <ChevronRight className="w-4 h-4" />
          </button>
          <p className="text-[10px] text-slate-500 text-center leading-tight mt-2">
            Bekijk alle betaalde facturen van deze huurder in detail.
          </p>
        </div>
      </div>

      {/* De "Betalingsgeschiedenis" sub-card (inline lijst) is verwijderd
          op verzoek van de gebruiker — de admin opent nu de aparte
          detail-view via de Acties-knop hierboven. */}

      </>
      )}

      {/* ================= SUB-CARD: ACTIES (onderaan) VERWIJDERD =================
          De acties (Registreer betaling, E-mail, WhatsApp) staan nu compact
          bovenaan Openstaande Facturen. De reparatie-actie (Herverdeel
          tegoeden) is verplaatst naar de eigen Acties-kaart hierboven. */}

      {/* QuickPay modal */}
      {sendCheckout && <RentCheckoutSmsDialog invoices={[...overdue, ...current]} phone={tenant.phone}
        onClose={() => setSendCheckout(false)} />}
      {quickPayInv && (
        <QuickPayModal
          invoice={quickPayInv}
          tenantName={g.tenant_name}
          tenantPhone={tenant.phone || ''}
          otherOpenInvoices={[...overdue, ...current].filter((i) => i.id !== quickPayInv.id)}
          showAllOpen={quickPayAll}
          onClose={() => { setQuickPayInv(null); setQuickPayAll(false); }}
          onSuccess={(payment) => {
            setQuickPayInv(null);
            setQuickPayAll(false);
            if (onPaid) onPaid(payment);
          }}
        />
      )}

      {/* Send factuur dialog — E-mail of WhatsApp met JPG-bijlage */}
      {sendInv && (
        <SendDialog
          documentType="invoice"
          documentId={sendInv.id}
          documentLabel="factuur"
          title={`Factuur ${sendInv.invoice_number} verzenden`}
          tenantEmail={tenant.email || ''}
          tenantPhone={tenant.phone || ''}
          tenantName={g.tenant_name}
          onClose={() => setSendInv(null)}
        />
      )}
    </div>
  );
}

// DetailRow — identiek aan PaymentDetail voor consistente look & feel.
function DetailRow({ label, value }) {
  return (
    <div className="row-label-value">
      <span className="text-slate-500">{label}</span>
      <span className="text-slate-900 font-semibold">{value}</span>
    </div>
  );
}
