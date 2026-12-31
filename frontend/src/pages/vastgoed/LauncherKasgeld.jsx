import { useCallback, useEffect, useState } from 'react';
import { ArrowDownCircle, ArrowUpCircle, Loader2, Plus, RefreshCw, Wallet } from 'lucide-react';
import { api, formatError, fmtMoney } from '../../lib/api';

const CURRENCIES = ['SRD', 'USD', 'EUR'];
const CATEGORIES = [
  ['huur', 'Huur ontvangst'],
  ['onderhoud', 'Onderhoud'],
  ['salaris', 'Salaris'],
  ['storting', 'Bank storting'],
  ['opname', 'Bank opname'],
  ['overig', 'Overig'],
];

export default function LauncherKasgeld() {
  const [items, setItems] = useState([]);
  const [balances, setBalances] = useState({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [form, setForm] = useState({
    type: 'in',
    amount: '',
    currency: 'SRD',
    description: '',
    category: 'overig',
    entry_date: new Date().toISOString().slice(0, 10),
  });

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [entriesResponse, balanceResponse] = await Promise.all([
        api.get('/kasgeld'),
        api.get('/kasgeld/balance'),
      ]);
      setItems(Array.isArray(entriesResponse.data) ? entriesResponse.data : []);
      setBalances(balanceResponse.data || {});
    } catch (loadError) {
      setError(formatError(loadError, 'Kasgeld kon niet worden opgehaald.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const save = async (event) => {
    event.preventDefault();
    if (saving || Number(form.amount) <= 0 || !form.description.trim()) return;
    setSaving(true);
    setError('');
    try {
      await api.post('/kasgeld', { ...form, amount: Number(form.amount) });
      setForm((current) => ({ ...current, amount: '', description: '', category: 'overig' }));
      await load();
    } catch (saveError) {
      setError(formatError(saveError, 'Kasgeldmutatie kon niet worden opgeslagen.'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <main className="min-h-screen bg-slate-50 p-4 text-slate-900 sm:p-8">
      <div className="mx-auto max-w-6xl">
        <header className="mb-6 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-orange-100 text-orange-600">
              <Wallet aria-hidden="true" />
            </span>
            <div>
              <h1 className="text-2xl font-black sm:text-3xl">Kasgeld</h1>
              <p className="text-sm text-slate-500">Gekoppeld aan de SuriRent-boekhouding</p>
            </div>
          </div>
          <button type="button" onClick={load} disabled={loading}
            className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-slate-200 bg-white px-4 font-bold hover:bg-slate-100 disabled:opacity-60">
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} /> Vernieuwen
          </button>
        </header>

        {error && <p role="alert" className="mb-4 rounded-xl border border-red-200 bg-red-50 p-3 font-semibold text-red-700">{error}</p>}

        <section aria-label="Huidige saldi" className="mb-6 grid grid-cols-1 gap-3 sm:grid-cols-3">
          {CURRENCIES.map((currency) => (
            <article key={currency} className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
              <p className="mb-2 text-xs font-black uppercase tracking-widest text-slate-500">{currency}</p>
              <p className="text-2xl font-black">{fmtMoney(balances[currency] || 0, currency)}</p>
            </article>
          ))}
        </section>

        <form onSubmit={save} className="mb-6 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5">
          <h2 className="mb-4 text-lg font-extrabold">Nieuwe mutatie</h2>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
            <div className="flex gap-2 lg:col-span-1">
              <button type="button" aria-label="Inkomst" aria-pressed={form.type === 'in'}
                onClick={() => setForm((current) => ({ ...current, type: 'in' }))}
                className={`flex min-h-12 flex-1 items-center justify-center rounded-xl ${form.type === 'in' ? 'bg-emerald-600 text-white' : 'bg-slate-100 text-slate-600'}`}>
                <ArrowDownCircle />
              </button>
              <button type="button" aria-label="Uitgave" aria-pressed={form.type === 'out'}
                onClick={() => setForm((current) => ({ ...current, type: 'out' }))}
                className={`flex min-h-12 flex-1 items-center justify-center rounded-xl ${form.type === 'out' ? 'bg-red-600 text-white' : 'bg-slate-100 text-slate-600'}`}>
                <ArrowUpCircle />
              </button>
            </div>
            <input aria-label="Bedrag" required type="number" min="0.01" step="0.01" inputMode="decimal" value={form.amount}
              onChange={(event) => setForm((current) => ({ ...current, amount: event.target.value }))}
              placeholder="Bedrag" className="min-h-12 rounded-xl border border-slate-200 px-3 font-bold" />
            <select aria-label="Valuta" value={form.currency}
              onChange={(event) => setForm((current) => ({ ...current, currency: event.target.value }))}
              className="min-h-12 rounded-xl border border-slate-200 px-3 font-bold">
              {CURRENCIES.map((currency) => <option key={currency}>{currency}</option>)}
            </select>
            <input aria-label="Boekdatum" type="date" value={form.entry_date}
              onChange={(event) => setForm((current) => ({ ...current, entry_date: event.target.value }))}
              className="min-h-12 rounded-xl border border-slate-200 px-3" />
            <input aria-label="Omschrijving" required value={form.description}
              onChange={(event) => setForm((current) => ({ ...current, description: event.target.value }))}
              placeholder="Omschrijving" className="min-h-12 rounded-xl border border-slate-200 px-3 lg:col-span-2" />
            <select aria-label="Categorie" value={form.category}
              onChange={(event) => setForm((current) => ({ ...current, category: event.target.value }))}
              className="min-h-12 rounded-xl border border-slate-200 px-3">
              {CATEGORIES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
            <button type="submit" disabled={saving || Number(form.amount) <= 0 || !form.description.trim()}
              className="inline-flex min-h-12 items-center justify-center gap-2 rounded-xl bg-orange-600 px-4 font-black text-white hover:bg-orange-700 disabled:cursor-not-allowed disabled:bg-slate-300">
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />} Boeken
            </button>
          </div>
        </form>

        <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
          <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
            <h2 className="text-lg font-extrabold">Kasmutaties</h2>
            <span className="text-sm text-slate-500">{items.length} regels</span>
          </div>
          {loading && !items.length ? (
            <p className="p-6 text-slate-500">Kasgeld laden...</p>
          ) : !items.length ? (
            <p className="p-6 text-slate-500">Nog geen kasmutaties.</p>
          ) : (
            <div className="max-h-[55vh] overflow-auto">
              <table className="w-full min-w-[640px] text-left text-sm">
                <thead className="sticky top-0 bg-slate-50 text-xs uppercase text-slate-500">
                  <tr><th className="px-5 py-3">Datum</th><th className="px-5 py-3">Omschrijving</th><th className="px-5 py-3">Bron</th><th className="px-5 py-3 text-right">Bedrag</th></tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {items.map((item) => (
                    <tr key={`${item.source || 'kasgeld'}-${item.id}`}>
                      <td className="whitespace-nowrap px-5 py-3">{item.entry_date || item.created_at?.slice(0, 10) || '—'}</td>
                      <td className="px-5 py-3 font-semibold">{item.description || 'Kasmutatie'}</td>
                      <td className="px-5 py-3 text-slate-500">{item.source || 'Handmatig'}</td>
                      <td className={`whitespace-nowrap px-5 py-3 text-right font-bold ${item.type === 'out' ? 'text-red-600' : 'text-emerald-700'}`}>
                        {item.type === 'out' ? '−' : '+'}{fmtMoney(item.amount, item.currency || 'SRD')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
