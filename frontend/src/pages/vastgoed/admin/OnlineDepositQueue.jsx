import { useEffect, useRef, useState } from 'react';
import { api, formatError } from '../../../lib/api';
import OnlineDepositReview from './OnlineDepositReview';

const checkoutStates = {
  creating: 'Betaalverzoek in aanmaak of onbevestigd',
  pending: 'Betaalverzoek loopt; betaling niet bevestigd',
  paid: 'Borg geboekt; vervolgverwerking niet afgerond',
};

export default function OnlineDepositQueue() {
  const [page, setPage] = useState(null);
  const [selected, setSelected] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  const load = async (offset) => {
    setLoading(true);
    setError('');
    setPage(null);
    try {
      const { data } = await api.get('/online-deposits/review-queue', { params: { offset } });
      if (!Array.isArray(data?.items) || data.offset !== offset || typeof data.has_more !== 'boolean') {
        throw new Error('Het controleoverzicht gaf een ongeldig antwoord.');
      }
      if (active.current) setPage(data);
    } catch (e) {
      if (active.current) setError(formatError(e, 'Het controleoverzicht kon niet worden geladen.'));
    } finally {
      if (active.current) setLoading(false);
    }
  };

  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-4 space-y-3" data-testid="online-deposit-queue">
      <h2 className="font-black text-slate-900">Lopende online borgbetalingen</h2>
      <p className="text-sm text-slate-600">Inclusief betalingen zonder borgregistratie en geboekte borgen met onafgeronde vervolgstappen. Een lopende betaling is niet per se mislukt.</p>
      <button type="button" disabled={loading} onClick={() => { setSelected(null); load(0); }}
        data-testid="online-deposit-queue-load"
        className="min-h-11 rounded-xl border border-slate-300 px-3 text-sm font-bold text-slate-700 disabled:opacity-50">
        {loading ? 'Laden…' : page ? 'Overzicht verversen' : 'Toon lopende betalingen'}
      </button>
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      {page && <>
        <p className="text-xs text-slate-500">Momentopname: tijdens het bladeren kunnen gegevens wijzigen. Een betaalstatus is geen bevestiging van de provider.</p>
        {page.items.length === 0 && <p className="text-sm text-slate-600">Geen lopende betalingen op deze pagina.</p>}
        <div className="space-y-2">
          {page.items.map((row, index) => {
            const checkout = row.checkout || {};
            const usable = typeof row.tenant_id === 'string' && row.tenant_id && typeof checkout.id === 'string' && checkout.id;
            return (
              <div key={`${row.tenant_id || 'onbekend'}-${checkout.id || index}`} className="rounded-xl border border-slate-200 p-3 text-sm">
                <p className="font-bold text-slate-900">{row.tenant_name || 'Onbekende huurder'}</p>
                <p className="text-slate-600">{checkoutStates[checkout.status] || 'Status vereist controle'}</p>
                <p className="break-all text-xs text-slate-500">Referentie: {checkout.id || 'Onbekend'}{checkout.created_at ? ` · ${checkout.created_at}` : ''}</p>
                {usable ? (
                  <button type="button" onClick={() => setSelected({ tenant_id: row.tenant_id, id: checkout.id })}
                    data-testid={`online-deposit-queue-select-${row.tenant_id}`}
                    className="mt-2 min-h-11 rounded-xl bg-slate-100 px-3 font-bold text-slate-700">Controleer</button>
                ) : <p className="mt-2 text-red-700">Identificatie ontbreekt. Laat dit dossier handmatig controleren.</p>}
              </div>
            );
          })}
        </div>
        <div className="flex gap-2">
          <button type="button" disabled={loading || page.offset === 0} onClick={() => { setSelected(null); load(Math.max(0, page.offset - 25)); }}
            className="min-h-11 rounded-xl border border-slate-300 px-3 text-sm font-bold disabled:opacity-50">Vorige</button>
          <button type="button" disabled={loading || !page.has_more} onClick={() => { setSelected(null); load(page.offset + 25); }}
            className="min-h-11 rounded-xl border border-slate-300 px-3 text-sm font-bold disabled:opacity-50">Volgende</button>
        </div>
      </>}
      {selected && <OnlineDepositReview key={`${selected.tenant_id}:${selected.id}`} deposit={selected} />}
    </section>
  );
}
