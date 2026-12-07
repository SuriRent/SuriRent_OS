import { useState } from 'react';
import { Trash2 } from 'lucide-react';
import { api, fmtMoney, formatError } from '../lib/api';

export default function KioskKasgeldPaymentDelete({ item, onClose, onDeleted, Shell }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const close = () => { if (!busy) onClose(); };
  const remove = async () => {
    setBusy(true);
    setError('');
    try {
      await api.delete(`/payments/${item.payment_id}`);
      onDeleted();
    } catch (e) {
      setError(formatError(e, 'Betaling kon niet worden verwijderd.'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Shell title="Betaling verwijderen" Icon={Trash2} testId="kasgeld-payment-delete" onClose={close}
      footer={<div className="flex gap-2">
        <button type="button" disabled={busy} onClick={close} data-testid="kasgeld-payment-delete-cancel"
          className="h-12 flex-1 rounded-xl border border-slate-200 font-bold text-slate-700 disabled:opacity-50">Annuleren</button>
        <button type="button" disabled={busy} onClick={remove} data-testid="kasgeld-payment-delete-confirm"
          className="h-12 flex-1 rounded-xl bg-red-600 font-bold text-white disabled:opacity-50">Definitief verwijderen</button>
      </div>}>
      <div className="space-y-3 text-sm text-slate-700">
        <p>Je staat op het punt betaling <strong>{item.payment_ref || item.description}</strong> van <strong>{fmtMoney(item.amount, item.currency)}</strong> permanent te verwijderen.</p>
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-amber-900">
          Gekoppelde facturen kunnen ook worden verwijderd als er geen andere betalingen aan hangen. Anders wordt het betaalde bedrag teruggedraaid. Gekoppelde regelingtermijnen worden weer opengezet.
        </div>
        <p className="font-bold text-red-600">Deze actie kan niet ongedaan worden gemaakt.</p>
        {error && <p role="alert" className="text-red-600">{error}</p>}
      </div>
    </Shell>
  );
}
