import { useEffect, useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import Modal from './Modal';
import { formatError } from '../lib/api';
import { customerDisplayUrl } from '../lib/customer-display';

export default function CustomerDisplayControls({ display, onClose }) {
  const [name, setName] = useState('Kassa 1');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dialog = useRef(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const previous = document.activeElement;
    dialog.current.querySelector('button').focus();
    const keydown = (event) => {
      if (event.key === 'Escape') { event.preventDefault(); close.current(); }
      if (event.key !== 'Tab') return;
      const items = [...dialog.current.querySelectorAll('button:not(:disabled), input, a[href]')];
      const first = items[0], last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', keydown);
    return () => { document.removeEventListener('keydown', keydown); if (previous?.isConnected) previous.focus(); };
  }, []);
  const url = display.pair ? customerDisplayUrl(display.pair) : '';
  const run = async (action) => {
    setBusy(true); setError('');
    try { await action(); } catch (failure) { setError(formatError(failure)); }
    finally { setBusy(false); }
  };
  return <Modal>
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-slate-950/60 p-4">
      <section ref={dialog} role="dialog" aria-modal="true" aria-labelledby="customer-display-title" className="kiosk-customer-display max-h-[95dvh] w-full max-w-lg overflow-auto rounded-3xl bg-white p-6 text-slate-900">
        <div className="kiosk-customer-display-head flex items-center justify-between gap-4">
          <h2 id="customer-display-title" className="text-xl font-black">Klantenscherm koppelen</h2>
          <button type="button" onClick={onClose} className="min-h-11 px-3 font-bold">Sluiten</button>
        </div>
        <p className="my-4 text-sm text-slate-600">Gebruik de koppeling alleen op uw eigen klantenscherm. Een andere kassa kan de besturing overnemen.</p>
        {display.loading && <p role="status" className="mb-4 text-sm font-bold">Uw vaste klantenscherm ophalen...</p>}
        {!display.pair ? <form onSubmit={(event) => { event.preventDefault(); run(() => display.create(name.trim())); }}>
          <p className="mb-4 text-sm text-slate-600">Al gekoppeld? Open eerst de oorspronkelijke kiosk om uw link te behouden.</p>
          <label htmlFor="customer-register-name" className="text-sm font-bold">Naam van uw kassa</label>
          <input id="customer-register-name" value={name} onChange={(event) => setName(event.target.value)} required maxLength={80}
            className="my-3 h-12 w-full rounded-xl border border-slate-300 px-3" />
          <button disabled={busy || display.loading || !display.resolved || !name.trim()} className="h-12 w-full rounded-xl bg-orange-500 font-black text-white disabled:opacity-50">Koppeling maken</button>
        </form> : <>
          <p role="status" className="mb-4 font-bold">{display.pair.name}: {display.takenOver ? 'Actief op een ander apparaat' : display.connected ? 'Klantenscherm verbonden' : 'Wachten op klantenscherm'}</p>
          {display.takenOver && <div className="mb-4 rounded-xl bg-amber-50 p-4 text-sm text-amber-900">
            <p>De andere kassa stopt met het bijwerken van het klantenscherm.</p>
            <button type="button" disabled={display.loading} onClick={display.retry} className="mt-3 min-h-11 w-full rounded-xl bg-amber-900 px-3 font-bold text-white disabled:opacity-50">Besturing op deze kassa overnemen</button>
          </div>}
          <div className="flex justify-center rounded-2xl bg-white p-4"><QRCodeSVG value={url} size={200} /></div>
          <p className="my-3 text-sm text-slate-600">Scan met uw klanttablet of open op een tweede scherm.</p>
          <a href={url} target="_blank" rel="noopener noreferrer" className="flex min-h-12 items-center justify-center rounded-xl bg-orange-500 px-3 font-black text-white">Klantenscherm openen</a>
          <label htmlFor="customer-display-link" className="mt-4 block text-sm font-bold">Koppeling voor de klanttablet</label>
          <input id="customer-display-link" readOnly value={url} onFocus={(event) => event.target.select()} className="my-2 h-12 w-full rounded-xl border border-slate-300 px-3 text-xs" />
          <button type="button" disabled={busy || display.takenOver} onClick={() => run(display.disconnect)} className="mt-3 min-h-11 w-full rounded-xl border border-red-200 font-bold text-red-700 disabled:opacity-50">Klantenscherm ontkoppelen</button>
        </>}
        {!display.loading && !display.resolved && <button type="button" onClick={display.retry} className="mt-3 min-h-11 w-full rounded-xl border border-slate-300 font-bold">Koppeling opnieuw ophalen</button>}
        {(error || display.error) && <p role="alert" className="mt-4 text-sm text-red-700">{error || display.error}</p>}
      </section>
    </div>
  </Modal>;
}
