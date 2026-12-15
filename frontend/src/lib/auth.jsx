import { createContext, useContext, useEffect, useState, useCallback, useRef } from 'react';
import { api } from './api';
import { bootstrapAdminEvents, closeAdminEvents } from './admin-events';
import { prefetchApi } from './swr';

// Laad Overzicht-data alvast op de achtergrond zodat het dashboard direct klaarstaat.
function prefetchDashboard(u) {
  if (!u?.id || u._billing_access_restricted
      || (u.role === 'superadmin' && !localStorage.getItem(ACTIVE_COMPANY_KEY))) return;
  try { prefetchApi('/admin/stats')?.catch(() => {}); } catch { /* niet-fataal */ }
}

const AuthContext = createContext(null);

const ACTIVE_COMPANY_KEY = 'active_company_id';
const CACHED_USER_KEY = 'auth_user_cache';

function readCachedUser() {
  try {
    const cached = JSON.parse(localStorage.getItem(CACHED_USER_KEY) || 'null');
    return cached && typeof cached.id === 'string' ? cached : null;
  } catch {
    return null;
  }
}

function cacheUser(user) {
  try {
    if (user?.id) localStorage.setItem(CACHED_USER_KEY, JSON.stringify(user));
    else localStorage.removeItem(CACHED_USER_KEY);
  } catch { /* cached login display is best-effort */ }
}

function pendingRegistration(user) {
  return user?._billing_status === 'pending_payment'
    || user?.active_company?.billing_status === 'pending_payment'
    || user?.company?.billing_status === 'pending_payment';
}

/**
 * Issue & store een long-lived device-bound QR token.
 * Wordt automatisch aangeroepen na elke succesvolle login (email/password + PIN).
 * Server slaat een bcrypt-hash op gekoppeld aan user_id; client behoudt het
 * raw token in localStorage (key `device_qr_token`).
 *
 * Met dit token kan de PWA later desktop sessies claimen via QR-scan,
 * ZONDER opnieuw in te hoeven loggen of PIN te tikken. Token is alleen
 * geldig voor QR-claim — kan niet voor andere API endpoints worden gebruikt.
 */
// "Onthoud mij": automatisch inloggen met opgeslagen gegevens bij het openen
// van de app (niet na een bewuste uitlog, tot de volgende handmatige login).
async function autoLoginWithSaved() {
  let email = null; let password = null;
  const cachedUser = readCachedUser();
  if (cachedUser?.role === 'superadmin') return null;
  try {
    if (localStorage.getItem('auto_login_paused') === '1') return null;
    email = localStorage.getItem('saved_login_email');
    password = localStorage.getItem('saved_login_password');
  } catch { return null; }
  if (!email || !password) return null;
  try {
    const { data } = await api.post('/auth/login', { email, password });
    if (!data?.token) return null; // bv. kiosk-medewerker (PIN-stap) → handmatig
    localStorage.setItem('admin_token', data.token);
    const { data: me } = await api.get('/auth/me');
    if (me?.access_token) localStorage.setItem('admin_token', me.access_token);
    const userData = { ...me };
    delete userData.access_token;
    return userData;
  } catch { return null; }
}

async function issueDeviceQrTokenSilently() {
  try {
    const { data } = await api.post('/auth/device-qr-token/issue');
    if (data?.device_qr_token) {
      localStorage.setItem('device_qr_token', data.device_qr_token);
    }
  } catch (err) {
    // Niet kritiek — als het uitgeven faalt blijft de gewone bearer flow werken.
    console.warn('Device QR token issue failed (non-fatal):', err);
  }
}


export function AuthProvider({ children }) {
  const [user, setUser] = useState(() => readCachedUser()); // retain the last signed-in UI through transient API failures
  const [loading, setLoading] = useState(true);
  const [activeCompanyId, setActiveCompanyIdState] = useState(() => localStorage.getItem(ACTIVE_COMPANY_KEY) || null);
  const [activeCompany, setActiveCompanyMeta] = useState(null);
  const [registrationReset, setRegistrationReset] = useState(false);
  const currentUser = useRef(user);
  currentUser.current = user;
  const revalidatingRegistration = useRef(false);

  const refresh = useCallback(async () => {
    const userAtStart = readCachedUser();
    const tokenAtStart = localStorage.getItem('admin_token');
    try {
      const { data } = await api.get('/auth/me');
      try {
        if (data?.access_token) localStorage.setItem('admin_token', data.access_token);
        if (data?.staff) localStorage.setItem('kiosk_staff', '1');
        else localStorage.removeItem('kiosk_staff');
      } catch { /* cookie authentication remains available */ }
      const userData = { ...data };
      delete userData.access_token;
      setRegistrationReset(false);
      setUser(userData);
      cacheUser(userData);
      // Resolve active company meta from /me
      if (userData?.active_company) {
        setActiveCompanyMeta(userData.active_company);
      } else {
        setActiveCompanyMeta(null);
      }
      // Start / behoud de globale SSE-connectie zodat live-sync tussen
      // apparaten werkt op ELKE pagina — óók pagina's die zelf geen
      // useAdminEvents-hook gebruiken (Facturen-lijst, Bedrijven, …).
      // De singleton in admin-events.js voorkomt dubbele connecties.
      if (userData?.id) bootstrapAdminEvents();
      prefetchDashboard(userData);
      // Backfill device_qr_token voor gebruikers die al ingelogd waren VOOR
      // we deze feature toevoegden. Eenmalig: als er geen token in
      // localStorage staat én we hebben een geldige sessie → uitgeven.
      // Hiermee werkt QR scan ook voor bestaande PWA installs zonder dat
      // de gebruiker eerst hoeft uit-en-in te loggen.
      try {
        if (!localStorage.getItem('device_qr_token')) {
          issueDeviceQrTokenSilently();
        }
      } catch { /* ignore */ }
      return userData;
    } catch (error) {
      if (error?.response?.status === 401
          && error.response.data?.detail === 'Gebruiker niet gevonden'
          && pendingRegistration(userAtStart)
          && readCachedUser()?.id === userAtStart.id
          && localStorage.getItem('admin_token') === tokenAtStart) {
        localStorage.removeItem('admin_token');
        localStorage.removeItem(ACTIVE_COMPANY_KEY);
        localStorage.setItem('auto_login_paused', '1');
        cacheUser(null);
        setActiveCompanyIdState(null);
        setActiveCompanyMeta(null);
        setUser(null);
        setRegistrationReset(true);
        closeAdminEvents();
        return null;
      }
      const me = await autoLoginWithSaved();
      const retainedUser = me || readCachedUser();
      setUser(retainedUser);
      if (me) cacheUser(me);
      setActiveCompanyMeta(retainedUser?.active_company || null);
      if (retainedUser?.id) bootstrapAdminEvents();
      prefetchDashboard(retainedUser);
      return retainedUser;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  useEffect(() => {
    const revalidate = (event) => {
      if (event.detail?.reason !== 'gebruiker niet gevonden'
          || event.detail?.url?.startsWith('/auth/me')
          || !pendingRegistration(currentUser.current)
          || revalidatingRegistration.current) return;
      revalidatingRegistration.current = true;
      refresh().finally(() => { revalidatingRegistration.current = false; });
    };
    window.addEventListener('surirent:auth-error', revalidate);
    return () => window.removeEventListener('surirent:auth-error', revalidate);
  }, [refresh]);

  const setActiveCompany = useCallback((cid) => {
    if (cid) {
      localStorage.setItem(ACTIVE_COMPANY_KEY, cid);
    } else {
      localStorage.removeItem(ACTIVE_COMPANY_KEY);
    }
    setActiveCompanyIdState(cid);
    // Trigger /auth/me refresh to pull updated active_company meta
    refresh();
  }, [refresh]);

  const login = async (email, password, remember) => {
    const { data } = await api.post('/auth/login', { email, password });
    if (data?.pin_required) {
      // Kiosk-medewerker: wachtwoord klopt, nu de eigen PIN op het bedrijfsportaal.
      try {
        localStorage.setItem('device_user_email', data.user.email);
        localStorage.setItem('device_user_name', data.user.name || data.user.email.split('@')[0]);
        if (data.company?.slug) localStorage.setItem('pwa_company_slug', String(data.company.slug).toLowerCase());
      } catch { /* ignore */ }
      window.location.assign(data.company?.slug ? `/${data.company.slug}/login?target=kiosk&view=pin` : '/login');
      return data;
    }
    if (data?.token) localStorage.setItem('admin_token', data.token);
    setRegistrationReset(false);
    localStorage.removeItem('kiosk_staff');
    const userData = {
      ...data.user,
      active_company: data.company || null,
      _billing_status: data.company?.billing_status || data.user?._billing_status,
      _billing_access_restricted: data.company?.billing_status === 'pending_payment',
    };
    cacheUser(userData);
    prefetchDashboard(userData);
    // "Onthoud mij" vóór setUser opslaan (setUser triggert direct de redirect).
    try {
      localStorage.removeItem('auto_login_paused');
      if (remember === true) {
        localStorage.setItem('saved_login_email', email);
        localStorage.setItem('saved_login_password', password);
      } else if (remember === false) {
        localStorage.removeItem('saved_login_password');
      }
    } catch { /* ignore */ }
    setUser(userData);
    // Onthoud welke gebruiker hier inlogde, voor persoonlijke PIN-flow op PWA.
    try {
      if (data?.user?.email) {
        localStorage.setItem('device_user_email', data.user.email);
        localStorage.setItem('device_user_name', data.user.name || data.user.email.split('@')[0]);
      }
    } catch { /* ignore */ }
    // Kritiek voor PWA: bewaar de bedrijfs-slug zodat het volgende bezoek
    // direct naar de branded /<slug>/login kan redirecten (i.p.v. de
    // generieke /login). iOS PWA's hebben geïsoleerde localStorage van
    // Safari op iOS 16.4+, dus deze opslag binnen de PWA is essentieel.
    try {
      const slug = data?.company?.slug || data?.user?.company_slug;
      if (slug) {
        localStorage.setItem('pwa_company_slug', String(slug).toLowerCase());
      }
    } catch { /* ignore */ }
    // Issue long-lived device QR token zodat de PWA later QR sessies kan
    // claimen zonder opnieuw te hoeven inloggen. Server slaat hash op,
    // client slaat raw token op (90 dagen TTL).
    issueDeviceQrTokenSilently();
    // Clear any stale superadmin company selection
    if (data.user?.role !== 'superadmin') {
      localStorage.removeItem(ACTIVE_COMPANY_KEY);
      setActiveCompanyIdState(null);
    }
    setActiveCompanyMeta(data.company || null);
    return data;
  };

  const loginSuperadminPin = async (pin) => {
    const { data } = await api.post('/auth/superadmin/pin-login', { pin });
    if (data?.user?.role !== 'superadmin' || !data?.access_token) {
      throw new Error('Dit account heeft geen superadmin-PIN ingesteld.');
    }
    localStorage.setItem('admin_token', data.access_token);
    setRegistrationReset(false);
    cacheUser(data.user);
    localStorage.removeItem(ACTIVE_COMPANY_KEY);
    setActiveCompanyIdState(null);
    setUser(data.user);
    setActiveCompanyMeta(null);
    try {
      localStorage.setItem('device_user_email', data.user.email);
      localStorage.setItem('device_user_name', data.user.name || data.user.email.split('@')[0]);
      localStorage.removeItem('auto_login_paused');
      localStorage.removeItem('saved_login_email');
      localStorage.removeItem('saved_login_password');
    } catch { /* ignore */ }
    return data;
  };

  const register = async (payload) => {
    const { data } = await api.post('/auth/register', payload);
    if (data?.token) localStorage.setItem('admin_token', data.token);
    setRegistrationReset(false);
    try { localStorage.removeItem('auto_login_paused'); } catch { /* ignore */ }
    const userData = {
      ...data.user,
      active_company: data.company || null,
      _billing_status: data.company?.billing_status || data.user?._billing_status,
      _billing_access_restricted: data.company?.billing_status === 'pending_payment',
    };
    cacheUser(userData);
    setUser(userData);
    setActiveCompanyMeta(data.company || null);
    return data;
  };

  const logout = async () => {
    // Onthoud of dit een demo-sessie was — daar willen we de pwa_company_slug
    // óók wissen anders stuurt LoginPage de gebruiker direct door naar de
    // branded /<slug>/login PIN-pagina (zie LoginPage useEffect ~1698).
    const wasDemo = (() => {
      try { return localStorage.getItem('is_demo_session') === '1'; }
      catch { return false; }
    })();
    try { await api.post('/auth/logout'); } catch (err) { console.warn('Admin logout API failed (continuing client-side):', err); }
    try { localStorage.setItem('auto_login_paused', '1'); } catch { /* ignore */ }
    localStorage.removeItem('admin_token');
    cacheUser(null);
    try { Object.keys(localStorage).filter((k) => k.startsWith('stats_cache_')).forEach((k) => localStorage.removeItem(k)); } catch { /* ignore */ }
    localStorage.removeItem('kiosk_token');
    localStorage.removeItem(ACTIVE_COMPANY_KEY);
    // PWA-state óók opruimen zodat een volgende gebruiker (bv. een
    // medewerker op een gedeeld toestel) niet automatisch wordt
    // doorgestuurd naar /admin via de bewaarde preferred role.
    try {
      localStorage.removeItem('pwa_preferred_role');
      localStorage.removeItem('kiosk_company');
      localStorage.removeItem('is_demo_session');
      // Demo-sessies wissen ook pwa_company_slug zodat LoginPage NIET naar
      // /<demo-slug>/login (PIN) redirect na uitloggen. Voor echte gebruikers
      // willen we de branded login wel behouden.
      if (wasDemo) {
        localStorage.removeItem('pwa_company_slug');
      }
    } catch { /* ignore */ }
    try {
      sessionStorage.removeItem('kiosk_emp_id');
      sessionStorage.removeItem('kiosk_emp_name');
      sessionStorage.removeItem('kiosk_emp_pin');
    } catch { /* ignore */ }
    setActiveCompanyIdState(null);
    setActiveCompanyMeta(null);
    setUser(null);
    // Sluit de SSE-connectie zodat volgende login met verse token/scope
    // opnieuw connect (voorkomt dat oude admin's events lekken naar
    // nieuwe sessie op hetzelfde device).
    try { closeAdminEvents(); } catch { /* noop */ }
  };

  return (
    <AuthContext.Provider value={{
      user, loading, login, loginSuperadminPin, register, logout, refresh,
      activeCompanyId, activeCompany, setActiveCompany, registrationReset,
    }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
