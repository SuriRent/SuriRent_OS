import { useEffect, useRef, useState } from 'react';
import { Printer } from 'lucide-react';
import { api } from '../lib/api';
import { printReceipt } from '../lib/kiosk-print';

export function WifiPrintButton({ paymentId }) {
  const [status, setStatus] = useState('sending');
  const [message, setMessage] = useState('');
  const started = useRef(null);
  const send = async () => {
    setStatus('sending');
    setMessage('');
    const success = await printReceipt({ paymentId, apiGet: api.get });
    setStatus(success ? 'done' : 'error');
    if (!success) setMessage('Afdruk niet bevestigd. Controleer of de bon al is afgedrukt voordat je opnieuw probeert.');
  };
  useEffect(() => {
    if (!paymentId || started.current === paymentId) return;
    started.current = paymentId;
    send();
  }, [paymentId]);
  return <div className="flex-1 min-w-0" data-testid="receipt-wifi-print">
    <button type="button" onClick={send} disabled={status === 'sending'} className="w-full h-10 px-3 rounded-xl bg-blue-600 text-white font-bold text-sm disabled:opacity-50">
      <Printer className="w-4 h-4 inline mr-1" /> {status === 'sending' ? 'Bon versturen...' : 'Wifi-printer'}
    </button>
    {status === 'done' && <p className="mt-1 text-xs text-emerald-600">Bon naar Windows verstuurd.</p>}
    {status === 'error' && <p role="alert" className="mt-1 text-xs text-red-600">{message}</p>}
  </div>;
}

export function WifiPrintAlert() {
  const [message, setMessage] = useState('');
  useEffect(() => {
    const onError = () => setMessage('Afdruk niet bevestigd. Controleer de printer en of de bon al is afgedrukt voordat je opnieuw probeert.');
    window.addEventListener('wifi-print-error', onError);
    return () => window.removeEventListener('wifi-print-error', onError);
  }, []);
  if (!message) return null;
  return <div role="alert" className="fixed top-3 left-1/2 -translate-x-1/2 z-[250] max-w-lg w-[90%] bg-red-50 border border-red-300 text-red-800 rounded-xl p-3 shadow-lg">
    <span>{message}</span>
    <button type="button" onClick={() => setMessage('')} className="ml-3 font-bold">Sluiten</button>
  </div>;
}
