// Superadmin: SaaS Pakketten beheer.
// Lijst van alle plan_catalog entries met inline edit (naam, prijs, features,
// active toggle). Maakt nieuwe plans aan en kan ze (soft-)deleten.
//
// Backend-koppeling:
//   GET    /api/superadmin/plans
//   POST   /api/superadmin/plans           — nieuw plan
//   PUT    /api/superadmin/plans/{id}      — bewerken
//   DELETE /api/superadmin/plans/{id}      — (soft) delete

import { useState, useEffect, useCallback } from 'react';
import { Save, Trash2, Loader2, Package } from 'lucide-react';
import { api, formatError } from '../../../lib/api';
import { PLAN_MODULES } from '../../../lib/plan-modules';
import SaasPageHeader from './SaasPageHeader';

function LimitsEditor({ value, onChange }) {
  const v = value || {};
  const set = (k, val) => onChange({ ...v, [k]: val });
  const numericFields = [
    { key: 'max_apartments', label: 'Max appartementen' },
    { key: 'max_tenants', label: 'Max huurders' },
    { key: 'max_locations', label: 'Max locaties' },
    { key: 'max_employees', label: 'Max medewerkers' },
  ];
  return (
    <div className="space-y-3 bg-slate-50 rounded-xl p-3">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {numericFields.map((f) => (
          <div key={f.key}>
            <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-1">{f.label}</label>
            <div className="flex items-center gap-1">
              <input type="number" value={v[f.key] ?? 0}
                onChange={(e) => set(f.key, parseInt(e.target.value, 10) || 0)}
                data-testid={`plan-limit-${f.key}`}
                className="min-w-0 w-full h-9 px-2.5 rounded-lg border border-slate-200 focus:border-orange-500 outline-none text-sm font-mono" />
              <button onClick={() => set(f.key, -1)} title="Onbeperkt"
                className="px-2 h-9 rounded-lg border border-slate-200 hover:border-orange-400 text-xs font-bold text-slate-600 shrink-0">∞</button>
            </div>
            {v[f.key] === -1 && (
              <p className="text-[10px] font-bold text-emerald-600 mt-0.5">ONBEPERKT</p>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function ModulesEditor({ value, onChange, planId }) {
  const v = value || {};
  const kioskRequired = planId === 'starter' || planId === 'professional';
  return (
    <div>
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-1 gap-2">
        {PLAN_MODULES.map((f) => {
          const required = kioskRequired && f.key === 'allow_kiosk';
          return (
            <label key={f.key} className="flex items-center gap-2 px-3 py-2 rounded-lg border border-slate-200 hover:border-orange-400 cursor-pointer">
              <input type="checkbox" checked={required || !!v[f.key]} disabled={required}
                onChange={(e) => onChange({ ...v, [f.key]: e.target.checked })}
                data-testid={`plan-feature-${f.key}`}
                className="w-4 h-4 accent-orange-500" />
              <span className="text-sm font-bold text-slate-700">{f.label}</span>
            </label>
          );
        })}
      </div>
      {kioskRequired && <p className="mt-2 text-[11px] text-slate-500">Kiosk is altijd inbegrepen bij Starter en Professional.</p>}
    </div>
  );
}

function PlanCard({ plan, onSave, onDelete, isNew = false, onCancel }) {
  const [draft, setDraft] = useState(plan);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const dirty = JSON.stringify(draft) !== JSON.stringify(plan);

  const update = (k, v) => setDraft((d) => ({ ...d, [k]: v }));

  const save = async () => {
    setSaving(true); setError('');
    try {
      await onSave(draft);
    } catch (e) {
      setError(formatError(e, 'Opslaan mislukt'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className={`min-w-0 overflow-hidden rounded-3xl border bg-white shadow-sm ${draft.active ? 'border-slate-200' : 'border-slate-200 opacity-70'}`}
      data-testid={`plan-card-${plan.id || 'new'}`}>
      <div className="flex items-center justify-between gap-2 border-b border-emerald-100 bg-emerald-50/60 px-5 py-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="w-10 h-10 rounded-xl bg-emerald-700 text-white flex items-center justify-center">
            <Package className="w-4.5 h-4.5" />
          </div>
          <div className="min-w-0">
            <p className="text-xs font-bold uppercase tracking-wider text-slate-500">Plan ID</p>
            <p className="truncate text-sm font-extrabold text-slate-900 font-mono" title={plan.id || 'nieuw'}>{plan.id || 'nieuw'}</p>
          </div>
        </div>
        <label className="flex items-center gap-2 text-xs font-bold text-slate-600 cursor-pointer">
          <input type="checkbox" checked={!!draft.active}
            onChange={(e) => update('active', e.target.checked)}
            data-testid={`plan-active-toggle-${plan.id}`}
            className="w-4 h-4 accent-orange-500" />
          Actief
        </label>
      </div>

      <div className="space-y-4 p-5">
        {isNew && (
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 mb-1">Plan ID (slug)</label>
            <input value={draft.id || ''} onChange={(e) => update('id', e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))}
              placeholder="bv. enterprise"
              data-testid="plan-new-id-input"
              className="w-full h-10 px-3 rounded-lg border-2 border-slate-200 focus:border-orange-500 outline-none font-mono text-sm" />
            <p className="text-[11px] text-slate-400 mt-1">Alleen kleine letters, cijfers en streepjes. Niet aanpasbaar na opslaan.</p>
          </div>
        )}

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 mb-1">Naam</label>
            <input value={draft.name || ''} onChange={(e) => update('name', e.target.value)}
              data-testid={`plan-name-input-${plan.id}`}
              className="w-full h-10 px-3 rounded-lg border-2 border-slate-200 focus:border-orange-500 outline-none" />
          </div>
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 mb-1">Volgorde</label>
            <input type="number" value={draft.sort_order ?? 50}
              onChange={(e) => update('sort_order', parseInt(e.target.value, 10) || 0)}
              data-testid={`plan-sort-input-${plan.id}`}
              className="w-full h-10 px-3 rounded-lg border-2 border-slate-200 focus:border-orange-500 outline-none" />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)] xl:grid-cols-2">
          <div className="min-w-0 xl:col-span-2">
            <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 mb-1">Prijs</label>
            <input type="number" step="0.01" value={draft.amount ?? 0}
              onChange={(e) => update('amount', parseFloat(e.target.value) || 0)}
              data-testid={`plan-amount-input-${plan.id}`}
              className="w-full h-10 px-3 rounded-lg border-2 border-slate-200 focus:border-orange-500 outline-none font-mono" />
          </div>
          <div className="min-w-0">
            <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 mb-1">Valuta</label>
            <select value={draft.currency || 'SRD'} onChange={(e) => update('currency', e.target.value)}
              data-testid={`plan-currency-input-${plan.id}`}
              className="w-full h-10 px-3 rounded-lg border-2 border-slate-200 focus:border-orange-500 outline-none">
              <option value="SRD">SRD</option>
              <option value="EUR">EUR</option>
              <option value="USD">USD</option>
            </select>
          </div>
          <div className="min-w-0">
            <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 mb-1">Interval</label>
            <select value={draft.interval || 'month'} onChange={(e) => update('interval', e.target.value)}
              data-testid={`plan-interval-input-${plan.id}`}
              className="w-full h-10 px-3 rounded-lg border-2 border-slate-200 focus:border-orange-500 outline-none">
              <option value="month">Per maand</option>
              <option value="quarter">Per kwartaal</option>
              <option value="year">Per jaar</option>
              <option value="lifetime">Eenmalig (levenslang)</option>
            </select>
          </div>
        </div>

        <div>
          <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 mb-1">Beschrijving</label>
          <textarea value={draft.description || ''} onChange={(e) => update('description', e.target.value)}
            data-testid={`plan-description-input-${plan.id}`}
            rows={2}
            className="w-full px-3 py-2 rounded-lg border-2 border-slate-200 focus:border-orange-500 outline-none text-sm" />
        </div>

        <div>
          <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 mb-2">Modules (zichtbaar in pricing)</label>
          <ModulesEditor value={draft.limits || {}} onChange={(v) => update('limits', v)} planId={draft.id} />
        </div>

        <div>
          <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 mb-2">Limieten</label>
          <p className="text-[11px] text-slate-400 mb-2">Bepaal hoeveel een bedrijf mag aanmaken. Gebruik ∞ voor onbeperkt.</p>
          <LimitsEditor value={draft.limits || {}} onChange={(v) => update('limits', v)} />
        </div>

        {error && (
          <div className="px-3 py-2 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">{error}</div>
        )}

        <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
          {isNew ? (
            <>
              <button onClick={onCancel} data-testid="plan-cancel-new"
                className="px-4 h-10 rounded-lg text-sm font-bold text-slate-600 hover:bg-slate-50">
                Annuleren
              </button>
              <button onClick={save} disabled={saving || !draft.id || !draft.name}
                data-testid="plan-save-new"
                className="px-5 h-10 rounded-lg bg-orange-500 hover:bg-orange-600 text-white text-sm font-bold disabled:opacity-50 flex items-center gap-2">
                {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                Aanmaken
              </button>
            </>
          ) : (
            <>
              <button onClick={() => onDelete(plan)} data-testid={`plan-delete-${plan.id}`}
                className="px-3 h-10 rounded-lg text-sm font-bold text-red-600 hover:bg-red-50 flex items-center gap-2">
                <Trash2 className="w-4 h-4" /> Verwijderen
              </button>
              <div className="flex-1" />
              <button onClick={save} disabled={!dirty || saving}
                data-testid={`plan-save-${plan.id}`}
                className="px-5 h-10 rounded-lg bg-orange-500 hover:bg-orange-600 text-white text-sm font-bold disabled:opacity-50 flex items-center gap-2">
                {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                Opslaan
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export default function PlansAdmin({ createRequest = 0 } = {}) {
  const [plans, setPlans] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const { data } = await api.get('/superadmin/plans');
      setPlans(data || []);
    } catch (e) {
      setError(formatError(e, 'Kon plannen niet laden'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (createRequest > 0) setCreating(true);
  }, [createRequest]);

  const handleSave = async (draft) => {
    await api.put(`/superadmin/plans/${draft.id}`, draft);
    await load();
  };
  const handleCreate = async (draft) => {
    await api.post('/superadmin/plans', draft);
    setCreating(false);
    await load();
  };
  const handleDelete = async (plan) => {
    const confirmMsg = `Plan "${plan.name}" verwijderen? Als er nog bedrijven op dit plan zitten wordt hij alleen op inactief gezet.`;
    if (!window.confirm(confirmMsg)) return;
    try {
      await api.delete(`/superadmin/plans/${plan.id}`);
      await load();
    } catch (e) {
      setError(formatError(e, 'Pakket verwijderen mislukt'));
    }
  };

  return (
    <div className="space-y-4" data-testid="plans-admin-page">
      <SaasPageHeader title="Pakketten" icon={Package}
        description="Beheer prijzen, modules en limieten van abonnementen."
        badge={!loading && !error ? `${plans.length} ${plans.length === 1 ? 'pakket' : 'pakketten'}` : null} />
      {error && (
        <div className="px-4 py-3 rounded-xl bg-red-50 border border-red-200 text-sm text-red-700 flex items-center justify-between gap-3">
          <span>{error}</span>
          <button onClick={load} disabled={loading} className="shrink-0 font-bold underline disabled:opacity-50">Opnieuw laden</button>
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center py-20">
          <Loader2 className="w-8 h-8 text-orange-500 animate-spin" />
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3" data-testid="plan-grid">
          {creating && (
            <PlanCard
              plan={{ id: '', name: '', amount: 0, currency: 'SRD', interval: 'month', description: '', features: [], active: true, sort_order: 50 }}
              isNew
              onSave={handleCreate}
              onCancel={() => setCreating(false)} />
          )}
          {plans.map((p) => (
            <PlanCard key={p.id} plan={p} onSave={handleSave} onDelete={handleDelete} />
          ))}
        </div>
      )}
    </div>
  );
}
