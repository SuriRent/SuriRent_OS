import { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { Wifi, X } from 'lucide-react';
import { useAuth } from '../../lib/auth';
import { brandedSlugFromPath, buildBrandedPath } from '../../lib/branded-nav';
import PosConnector from './admin/PosConnector';
import surirentLogo from './launcher-surirent.png';
import posLogo from './launcher-pos.png';
import './WebLauncher.css';

const WEB_APPS = {
  boekhouding: { name: 'Boekhouding', path: '/admin' },
  huurder: { name: 'Huurder', path: '/kiosk/huurder' },
  klantenscherm: { name: 'Klantenscherm', path: '/kiosk/klant' },
};

function formatClock(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getDate())}-${pad(date.getMonth() + 1)}-${date.getFullYear()}  ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export default function WebLauncher() {
  const { user } = useAuth();
  const { pathname } = useLocation();
  const slug = brandedSlugFromPath(pathname);
  const canManagePos = !user?.staff && ['admin', 'owner', 'superadmin'].includes(user?.role);
  const [active, setActive] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [online, setOnline] = useState(navigator.onLine);
  const [clock, setClock] = useState(() => new Date());
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    const updateNetwork = () => setOnline(navigator.onLine);
    const timer = window.setInterval(() => setClock(new Date()), 15000);
    window.addEventListener('online', updateNetwork);
    window.addEventListener('offline', updateNetwork);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('online', updateNetwork);
      window.removeEventListener('offline', updateNetwork);
    };
  }, []);

  useEffect(() => {
    if (!settingsOpen) return undefined;
    const onKey = (event) => {
      if (event.key === 'Escape') setSettingsOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [settingsOpen]);

  const openApp = (id) => {
    setSettingsOpen(false);
    setActive(id);
  };
  const selected = WEB_APPS[active];

  if (active) {
    return (
      <main className="web-launcher-app">
        <header className="web-launcher-appbar">
          <button type="button" onClick={() => setActive('')}>← Home</button>
          <span>{active === 'posbridge' ? 'POS Bridge' : selected.name}</span>
          <button type="button" onClick={() => setReloadKey((value) => value + 1)}>Vernieuwen</button>
        </header>
        {active === 'posbridge' ? (
          <div className="web-launcher-pos">
            <p>PIN-terminalbeheer in de webapp. De lokale POS Bridge blijft nodig om de terminal te verbinden.</p>
            <PosConnector key={reloadKey} />
          </div>
        ) : (
          <iframe
            key={reloadKey}
            title={selected.name}
            className="web-launcher-frame"
            src={buildBrandedPath(selected.path, slug)}
          />
        )}
      </main>
    );
  }

  return (
    <main className="web-launcher">
      <header className="web-launcher-top">
        <div className="web-launcher-brand">
          <img src={surirentLogo} alt="" />
          <div><h1>Suri<span>Rent</span></h1><p>Digitaal Vastgoedbeheer in Suriname</p></div>
        </div>
        <div className="web-launcher-status" aria-live="polite">
          <Wifi aria-hidden="true" size={22} />
          <span className={`web-launcher-dot ${online ? 'online' : 'offline'}`} />
          <div><b>{online ? 'Browser online' : 'Offline'}</b><small>{formatClock(clock)}</small></div>
        </div>
      </header>

      <section className="web-launcher-tiles" aria-label="SuriRent apps">
        <button type="button" className="web-launcher-tile" data-testid="launcher-app-boekhouding" onClick={() => openApp('boekhouding')}>
          <img src={surirentLogo} alt="" />
          <span className="web-launcher-name">Boekhouding</span>
          <span className="web-launcher-sub">Direct openen</span>
        </button>
        <button type="button" className="web-launcher-tile" data-testid="launcher-app-posbridge"
          onClick={() => openApp('posbridge')} disabled={!canManagePos}>
          <img src={posLogo} alt="" />
          <span className="web-launcher-name">POS Bridge</span>
          <span className="web-launcher-sub">{canManagePos ? 'Webbeheer openen' : 'Alleen voor beheerders'}</span>
        </button>
      </section>

      <footer className="web-launcher-actions">
        <div><b>SuriRent Launcher</b><small>Webversie</small></div>
        <button type="button" className="web-launcher-button" onClick={() => setSettingsOpen(true)}>Instellingen</button>
      </footer>

      {settingsOpen && (
        <div className="web-launcher-overlay" onClick={() => setSettingsOpen(false)}>
          <section className="web-launcher-dialog" role="dialog" aria-modal="true" aria-labelledby="launcher-settings-title"
            onClick={(event) => event.stopPropagation()}>
            <div className="web-launcher-dialog-heading">
              <h2 id="launcher-settings-title">Instellingen</h2>
              <button type="button" aria-label="Instellingen sluiten" onClick={() => setSettingsOpen(false)}><X size={20} /></button>
            </div>
            <b>Apps openen</b>
            <div className="web-launcher-options">
              <button type="button" onClick={() => openApp('huurder')}>Huurder</button>
              <button type="button" onClick={() => openApp('klantenscherm')}>Klantenscherm</button>
            </div>
            <p>Wifi, automatisch starten en een tweede scherm instellen kan alleen in de geïnstalleerde launcher.</p>
            <div className="web-launcher-dialog-actions">
              <button type="button" onClick={() => setSettingsOpen(false)}>Sluiten</button>
            </div>
          </section>
        </div>
      )}
    </main>
  );
}
