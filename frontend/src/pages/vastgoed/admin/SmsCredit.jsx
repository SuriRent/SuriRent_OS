import { useCallback, useEffect, useState } from 'react';
import { api, formatError } from '../../../lib/api';

export default function SmsCredit({ platform = false }) {
  const [credit, setCredit] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const { data } = await api.get(`${platform ? '/superadmin' : ''}/settings/messente/credit`);
      setCredit(data.credit_eur);
    } catch (e) {
      setCredit(null);
      setError(formatError(e));
    } finally { setLoading(false); }
  }, [platform]);
  useEffect(() => { load(); }, [load]);
  return <div className="flex flex-wrap items-center gap-3 rounded-xl border border-orange-100 bg-orange-50 px-4 py-3" data-testid="budgetsms-balance">
    <span className="text-sm font-bold text-slate-900">
      BudgetSMS-saldo: {loading ? 'Ophalen...' : credit !== null ? `€ ${credit}` : 'niet beschikbaar'}
    </span>
    <button type="button" onClick={load} disabled={loading} className="text-sm font-bold text-orange-700 disabled:opacity-50">
      Saldo vernieuwen
    </button>
    {error && <span role="alert" className="text-xs text-red-700">{error}</span>}
  </div>;
}
