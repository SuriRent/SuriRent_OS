import { useEffect, useRef, useState } from 'react';
import { Html5Qrcode } from 'html5-qrcode';
import { ArrowRight, Camera, Link2, Monitor, ShieldCheck } from 'lucide-react';
import { customerDisplayRequest } from '../lib/customer-display';

function parsePair(value) {
  let url;
  try { url = new URL(value.trim()); } catch { throw new Error('Gebruik de volledige klantenschermkoppeling van de kassa.'); }
  const id = url.searchParams.get('display') || '';
  const token = new URLSearchParams(url.hash.slice(1)).get('token') || '';
  if (!/^\/(?:.*\/)?kiosk\/klant\/?$/.test(url.pathname)
      || !/^[a-f0-9]{32}$/.test(id) || !token || token.length > 200
      || (url.protocol !== 'https:' && url.origin !== window.location.origin)) {
    throw new Error('Dit is geen geldige klantenschermkoppeling.');
  }
  return { id, token };
}

export default function CustomerDisplaySetup({ onPaired, initialError }) {
  const [scanning, setScanning] = useState(false);
  const [link, setLink] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(initialError || '');
  const inFlight = useRef(false);
  const alive = useRef(true);
  const pairRef = useRef(null);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  pairRef.current = async (value) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      const pair = parsePair(value);
      await customerDisplayRequest(pair.id, pair.token);
      if (!alive.current) return;
      localStorage.setItem(`customer_display_token_${pair.id}`, pair.token);
      localStorage.setItem('customer_display_active_id', pair.id);
      onPaired(pair);
    } catch (failure) {
      if (alive.current) setError(failure.message || 'Koppelen is mislukt. Probeer het opnieuw.');
    } finally {
      inFlight.current = false;
      if (alive.current) setBusy(false);
    }
  };

  useEffect(() => {
    if (!scanning) return undefined;
    let active = true;
    const scanner = new Html5Qrcode('customer-display-scanner');
    const started = scanner.start(
      { facingMode: 'environment' }, { fps: 10, qrbox: { width: 220, height: 220 } },
      (value) => { if (active) pairRef.current(value); }, () => {},
    ).catch(() => {
      if (active) {
        setScanning(false);
        setError('Camera niet beschikbaar. Geef cameratoegang of plak de koppeling hieronder.');
      }
    });
    return () => {
      active = false;
      started.then(() => {
        if (scanner.isScanning) return scanner.stop();
        return undefined;
      }).catch(() => { console.warn('[customer-display] Camera stoppen mislukt.'); });
    };
  }, [scanning]);

  return <main className="cd-setup" data-testid="customer-display-setup">
    <section className="cd-setup-card">
      <header className="cd-setup-header">
        <span className="cd-setup-icon"><Monitor size={28} aria-hidden="true" /></span>
        <div><span className="cd-setup-eyebrow">SuriRent klantenscherm</span>
          <h1>Koppel uw terminal</h1>
          <p>Eenmalig instellen, daarna direct klaar voor gebruik.</p>
        </div>
      </header>
      <div className="cd-setup-steps">
        <div><span>1</span><p>Open op de kassa <strong>Snel toevoegen → Klantenscherm</strong> en maak zo nodig een koppeling.</p></div>
        <div><span>2</span><p>Scan de QR-code op de kassa met de camera van deze terminal.</p></div>
      </div>
      {scanning && <div id="customer-display-scanner" className="cd-setup-scanner" />}
      <button type="button" className="cd-setup-primary" disabled={busy} onClick={() => setScanning(!scanning)}>
        <Camera size={19} aria-hidden="true" />{scanning ? 'Camera sluiten' : 'QR-code scannen'}<ArrowRight size={18} aria-hidden="true" />
      </button>
      <div className="cd-setup-divider"><span>of gebruik een koppeling</span></div>
      <form onSubmit={(event) => { event.preventDefault(); pairRef.current(link); }}>
        <label htmlFor="customer-display-pair-link"><Link2 size={16} aria-hidden="true" /> Plak de volledige koppeling</label>
        <input id="customer-display-pair-link" type="password" value={link}
          autoComplete="off" placeholder="Koppeling van de kassa" onChange={(event) => setLink(event.target.value)} />
        <button type="submit" disabled={busy || !link.trim()}>Koppelen</button>
      </form>
      {busy && <p role="status">Koppeling controleren...</p>}
      {error && <p role="alert">{error}</p>}
      <p className="cd-setup-security"><ShieldCheck size={18} aria-hidden="true" />Gebruik deze koppeling alleen op uw eigen terminal en deel haar niet met klanten.</p>
    </section>
  </main>;
}
