import { useCallback, useEffect, useRef, useState } from 'react';
import { Bell, RotateCw } from 'lucide-react';
import { api } from '../../../lib/api';
import { useAutoRefresh } from '../../../lib/auto-refresh';

const LABELS = {
  payments: 'Betalingen', plans: 'Betalingsregelingen', overdue: 'Achterstand & herinneringen',
  kasgeld: 'Kasgeld', power: 'Stroom', maintenance: 'Onderhoud', invoices: 'Facturen',
  kiosk_session: 'Kiosk in-/uitloggen', billing: 'Abonnement', deposits: 'Borg',
  bills: 'Vaste betalingen', other: 'Overige melding',
};

export default function NotificationHistory({ embedded = false, active = true, kiosk = false }) {
  const [items, setItems] = useState([]);
  const [next, setNext] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const request = useRef(0);

  const load = useCallback(async (before = null) => {
    const current = ++request.current;
    setLoading(true);
    setError('');
    try {
      const { data } = await api.get('/push/history', { params: before ? { before } : {} });
      if (current !== request.current) return;
      setItems((previous) => before ? [...previous, ...data.items] : data.items);
      setNext(data.next_before);
    } catch (err) {
      if (current === request.current) setError('Meldingen konden niet worden geladen. Probeer het opnieuw.');
    } finally {
      if (current === request.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (active) load();
    return () => { request.current += 1; };
  }, [active, load]);
  useAutoRefresh(load, { enabled: active });

  return (
    <section className={kiosk ? '' : `${embedded ? 'mb-3 rounded-3xl border-slate-100 p-4' : 'mb-6 rounded-2xl border-orange-100 p-6'} bg-white border`} data-testid="notification-history">
      <div className="flex items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 font-black text-slate-900"><Bell className="w-5 h-5 text-[#FF5C00]" /> Meldingenoverzicht</h2>
        <button type="button" onClick={() => load()} disabled={loading} aria-label="Meldingen vernieuwen" className="p-2 rounded-lg text-slate-600 hover:bg-slate-100 disabled:opacity-50"><RotateCw className="w-4 h-4" /></button>
      </div>
      <p className="mt-1 text-xs text-slate-500">Nieuwe beheermeldingen voor jouw account worden hier bewaard, ook als ze niet op een toestel aankomen. Oudere meldingen van vóór deze functie zijn niet beschikbaar. Het rode cijfer op het app-icoon wordt bij openen gewist, niet de geschiedenis.</p>
      {error && <p role="alert" className="mt-3 text-sm text-red-600">{error}</p>}
      {loading && !items.length && <p className="mt-3 text-sm text-slate-500">Meldingen laden…</p>}
      {!loading && !error && !items.length && <p className="mt-3 text-sm text-slate-500">Nog geen meldingen.</p>}
      {items.length > 0 && (
        <ul className="mt-3 divide-y divide-slate-100">
          {items.map((item) => (
            <li key={item.id} className="py-3">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                <span className="text-xs font-bold text-orange-700">{LABELS[item.category] || 'Overige melding'}</span>
                <time dateTime={item.created_at} className="text-xs text-slate-500">{new Date(item.created_at).toLocaleString('nl-NL', { dateStyle: 'medium', timeStyle: 'short' })}</time>
              </div>
              <p className="mt-1 text-sm font-bold text-slate-900 break-words">{item.title}</p>
              {item.body && <p className="mt-1 whitespace-pre-wrap text-sm text-slate-600 break-words">{item.body}</p>}
            </li>
          ))}
        </ul>
      )}
      {next && <button type="button" onClick={() => load(next)} disabled={loading} className="mt-3 rounded-xl bg-slate-100 px-4 py-2 text-sm font-bold text-slate-700 disabled:opacity-50">{loading ? 'Laden…' : 'Meer meldingen'}</button>}
    </section>
  );
}
