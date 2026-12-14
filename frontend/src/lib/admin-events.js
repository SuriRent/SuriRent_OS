/**
 * useAdminEvents — Server-Sent Events stream voor instant admin updates.
 *
 * SINGLETON PATTERN. Voorheen opende elke hook-instantie een eigen
 * EventSource-connection — met 4-5 hooks tegelijk (Bells + Payments +
 * Dashboard) resulteerde dat in 4-5 parallelle SSE-connecties per tab.
 * Browsers/proxies throttlen dat (max 6 per domein incl. andere requests),
 * waardoor sommige connecties nooit bytes doorkregen en updates traag
 * of niet aankwamen.
 *
 * Nu: EEN gedeelde EventSource op module-niveau met pub/sub. Alle hooks
 * abonneren zich op dezelfde stream. Auto-reconnect met exp-backoff.
 * Latency: <100ms van backend broadcast tot React callback.
 *
 * DEFAULT BEHAVIOR (2026-02):
 *   • Auto-registreert een globale SWR-invalidator zodat een change-event
 *     op device A ALTIJD SWR caches op device B refresht — óók op pagina's
 *     die zelf geen useAdminEvents hook hebben (Invoices, Companies, …).
 *   • `visibilitychange` → bij terugkeer uit sleep: force reconnect +
 *     revalidate alles zodat mobiel na screen-lock weer instant sync heeft.
 */
import { useEffect, useRef } from 'react';
import { mutate as swrGlobalMutate } from 'swr';

// --- Singleton state (module-scope) -----------------------------------
let _es = null;
let _closed = false;
let _retryTimer = null;
let _retryDelay = 1000;
let _hadFirstConnect = false;
let _visibilityBound = false;
let _lastMessageAt = 0;   // performance.now() van laatste event/heartbeat
let _watchdogTimer = null;
const _listeners = new Set();
let _liveRefreshTimer = null;
const _pendingLiveChanges = new Map();

// Watchdog: als er >25s geen event/heartbeat binnenkwam terwijl de tab
// zichtbaar is, forceer een reconnect. iOS Safari kan een EventSource
// silent doden zonder onerror te firen — dan blijft `readyState=1` maar
// komen er nooit meer bytes door. Backend stuurt elke 15s heartbeat,
// dus 25s zonder message = betrouwbaar signaal dat de connectie dood is.
const _WATCHDOG_TIMEOUT_MS = 25_000;
const _WATCHDOG_TICK_MS = 3_000;  // check elke 3s voor snellere detectie
function _startWatchdog() {
  if (_watchdogTimer) return;
  _watchdogTimer = setInterval(() => {
    if (_closed || !_es) return;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    const idle = performance.now() - _lastMessageAt;
    if (idle > _WATCHDOG_TIMEOUT_MS) {
      _log('watchdog: stale connection detected (idle', Math.round(idle), 'ms) → force reconnect');
      try { _es.close(); } catch { /* noop */ }
      _es = null;
      _retryDelay = 500;
      _connect();
      _forceFullRevalidate();
    }
  }, _WATCHDOG_TICK_MS);
}

// =====================================================================
// Debug logging — schakel in met localStorage.setItem('sse_debug','1')
// zodat je in productie kan diagnosticeren zonder de console te
// spammen voor iedereen. Alle logs zijn timestamped in ms sinds boot.
// =====================================================================
const _DEBUG = (() => {
  try { return localStorage.getItem('sse_debug') === '1'; } catch { return false; }
})();
const _t0 = performance.now();
function _log(...args) {
  if (!_DEBUG) return;
  const t = (performance.now() - _t0).toFixed(0);
  // eslint-disable-next-line no-console
  console.log(`[SSE +${t}ms]`, ...args);
}

// Expose helper voor makkelijk aanzetten vanuit devtools:
//   window.__sseDebug(true)  → aan
//   window.__sseDebug(false) → uit + refresh
if (typeof window !== 'undefined' && !window.__sseDebug) {
  window.__sseDebug = (on) => {
    try {
      if (on) localStorage.setItem('sse_debug', '1');
      else localStorage.removeItem('sse_debug');
    } catch { /* noop */ }
    // eslint-disable-next-line no-console
    console.log('[SSE] debug =', on, '— refresh om effectief te maken');
  };
}

function _dispatch(data) {
  // Kopieer eerst — een listener mag zichzelf uit-registreren tijdens
  // zijn eigen callback zonder de iteratie stuk te maken.
  Array.from(_listeners).forEach((fn) => {
    try { fn(data); } catch { /* zwijgende fout: 1 listener mag anderen niet breken */ }
  });
}

// =====================================================================
// Global SWR invalidator — draait ALTIJD zodra we minstens één keer
// verbonden zijn geweest. Zorgt dat een change op device A → SWR caches
// op device B automatisch revalideren, ook als de huidige pagina geen
// eigen useAdminEvents hook heeft.
// =====================================================================
function _flushLiveChanges() {
  _liveRefreshTimer = null;
  const changes = Array.from(_pendingLiveChanges.values());
  _pendingLiveChanges.clear();
  if (!changes.length) return;
  const first = changes[0];
  try {
    window.dispatchEvent(new CustomEvent('surirent:live-change', {
      detail: { ...first, paths: changes.map((item) => item.path) },
    }));
  } catch { /* noop */ }
  const keys = new Set();
  changes.forEach((change) => {
    const path = String(change.path || '');
    if (path === '/api/notifications' || change.type === 'notification') {
      ['/notifications', '/admin/stats'].forEach((key) => keys.add(key));
      return;
    }
    const root = path.slice(4).split('/').filter(Boolean)[0];
    if (!root) return;
    keys.add(`/${root}`);
    const related = {
      apartments: ['/tenants', '/contracts', '/maintenance', '/invoices', '/payment-plans'],
      contracts: ['/tenants', '/apartments'],
      tenants: ['/apartments', '/contracts', '/invoices', '/payments', '/payment-plans', '/deposits'],
      payments: ['/invoices', '/payment-plans', '/tenants', '/admin/stats'],
      invoices: ['/payment-plans', '/tenants', '/admin/stats'],
      'payment-plans': ['/invoices', '/tenants'],
      deposits: ['/tenants', '/contracts', '/kasgeld', '/kasgeld/balance', '/admin/stats'],
      locations: ['/apartments'],
      kasgeld: ['/kasgeld/balance'],
      employees: ['/salaries'],
      salaries: ['/employees'],
      'salary-payouts': ['/kasgeld', '/kasgeld/balance', '/admin/stats'],
      maintenance: ['/apartments'],
      kiosk: ['/apartments', '/locations', '/tenants', '/contracts', '/payments', '/invoices', '/payment-plans', '/kasgeld', '/kasgeld/balance'],
      'tenant-portal': ['/payments', '/invoices', '/payment-plans', '/tenants', '/apartments', '/contracts', '/maintenance'],
      'companies': ['/settings', '/admin/stats'],
      'settings': ['/companies/me/branding', '/admin/stats'],
      power: ['/apartments'],
    };
    (related[root] || []).forEach((key) => keys.add(key));
    if (!related[root] && !new Set([
      'apartments', 'contracts', 'tenants', 'payments', 'invoices',
      'payment-plans', 'deposits', 'locations', 'kasgeld', 'employees',
      'salaries', 'maintenance', 'kiosk', 'tenant-portal', 'companies',
      'settings', 'power', 'notifications', 'employees',
    ]).has(root)) {
      _forceFullRevalidate();
      return;
    }
  });
  if (!keys.size) return;
  try {
    swrGlobalMutate(
      (key) => typeof key === 'string' && Array.from(keys).some((base) =>
        key === base || key.startsWith(`${base}/`) || key.startsWith(`${base}?`)),
      undefined,
      { revalidate: true },
    );
  } catch (e) { _log('targeted mutate throw', e); }
  _infinite.forEach((entry) => {
    if (Array.from(keys).some((key) => key === entry.prefix
      || key.startsWith(`${entry.prefix}/`) || key.startsWith(`${entry.prefix}?`)
      || entry.prefix.startsWith(`${key}/`) || entry.prefix.startsWith(`${key}?`))) {
      entry.fn();
    }
  });
}

function _globalInvalidate(data) {
  if (data?.type !== 'change' && data?.type !== 'notification') {
    _log('skip (type niet change/notification):', data?.type);
    return;
  }
  const rawPath = String(data?.path || '');
  if (rawPath && !rawPath.startsWith('/api/')) {
    _log('skip (path niet /api/):', rawPath);
    return;
  }
  const key = `${rawPath}:${String(data?.method || '').toUpperCase()}`;
  _pendingLiveChanges.set(key, data);
  if (!_liveRefreshTimer) _liveRefreshTimer = setTimeout(_flushLiveChanges, 100);
  _log('live refresh queued', { path: rawPath, method: data?.method });
}

// =====================================================================
// Force full revalidate — na reconnect (bijv. iOS sleep→wake) missen we
// mogelijk events die tijdens de disconnect uitgezonden werden. We
// revalideren alle actieve SWR-keys zodat de UI 100% in-sync komt met
// server-state, ongeacht welke events we misten.
// =====================================================================
function _forceFullRevalidate() {
  try {
    swrGlobalMutate((k) => typeof k === 'string' && k.startsWith('/'), undefined, { revalidate: true });
    _infinite.forEach((e) => e.fn());
  } catch { /* noop */ }
}

// visibilitychange handler — één keer registreren, ongeacht hoeveel
// hook-instances er zijn. Bij `visible` na sleep/background:
//   1. Direct HTTP re-fetch alle SWR-keys (kunnen we niet wachten op SSE
//      reconnect want iOS Safari houdt EventSource soms in stalled state).
//   2. Force disconnect + reconnect van EventSource, ongeacht readyState
//      (iOS zet 'em vaak op readyState=1 (OPEN) terwijl geen data flows).
function _bindVisibility() {
  if (_visibilityBound || typeof document === 'undefined') return;
  _visibilityBound = true;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || _closed) return;
    _log('visibility → visible: force revalidate + reconnect');
    // 1) Direct HTTP-refetch — dan is UI in-sync ongeacht SSE-state.
    _forceFullRevalidate();
    // 2) Force reconnect ALTIJD (iOS: readyState=1 kan misleidend zijn).
    if (_es) { try { _es.close(); } catch { /* noop */ } _es = null; }
    if (_retryTimer) { clearTimeout(_retryTimer); _retryTimer = null; }
    _retryDelay = 500;
    _connect();
  });
  // pageshow met persisted=true → iOS bfcache restore → altijd re-sync
  window.addEventListener('pageshow', (e) => {
    if (_closed || !e.persisted) return;
    _log('pageshow (bfcache) → force revalidate + reconnect');
    _forceFullRevalidate();
    if (_es) { try { _es.close(); } catch { /* noop */ } _es = null; }
    if (_retryTimer) { clearTimeout(_retryTimer); _retryTimer = null; }
    _retryDelay = 500;
    _connect();
  });
  // Ook `online` event (na netwerkverlies) triggert dezelfde flow —
  // altijd reconnecten (iOS EventSource kan readyState=1 zijn maar
  // niks meer doorgeven na een netwerk-transitie).
  window.addEventListener('online', () => {
    if (_closed) return;
    _log('online → force revalidate + reconnect');
    _forceFullRevalidate();
    if (_es) { try { _es.close(); } catch { /* noop */ } _es = null; }
    if (_retryTimer) { clearTimeout(_retryTimer); _retryTimer = null; }
    _retryDelay = 500;
    _connect();
  });
}

function _connect() {
  if (_closed || _es) return;
  _bindVisibility();
  const apiBase = `${process.env.REACT_APP_BACKEND_URL}/api`;
  const token =
    localStorage.getItem('admin_token') ||
    localStorage.getItem('access_token') ||
    '';
  const url = token
    ? `${apiBase}/admin/events?token=${encodeURIComponent(token)}`
    : `${apiBase}/admin/events`;
  _log('connect →', apiBase + '/admin/events');
  try {
    _es = new EventSource(url, { withCredentials: true });
  } catch (e) {
    _log('EventSource ctor fout', e);
    _scheduleRetry();
    return;
  }
  _es.onopen = () => {
    _log('open, retry-delay reset');
    _retryDelay = 1000;
    _lastMessageAt = performance.now();
    _startWatchdog();
    // Na een RE-connect (niet de eerste): revalidate alles zodat we niks
    // missen dat tijdens de disconnect gebeurde. Bij eerste connect is
    // dat overbodig — pagina laadt sowieso via initial SWR fetch.
    if (_hadFirstConnect) {
      _log('reconnect → force full revalidate');
      _forceFullRevalidate();
    }
    _hadFirstConnect = true;
  };
  _es.onmessage = (e) => {
    _lastMessageAt = performance.now();
    try {
      const data = JSON.parse(e.data);
      // Heartbeats: alleen bijhouden dat de connectie leeft, geen SWR-refresh.
      if (data?.type === 'heartbeat' || data?.type === 'ready') {
        _log('heartbeat/ready', data?.type);
        return;
      }
      _log('message', data);
      // Eerst globale invalidator, daarna hook-specifieke listeners.
      // Zo krijgen alle pagina's automatisch SWR-refresh — hooks blijven
      // vrij voor pagina-specifieke effects (toast, teller, animatie).
      _globalInvalidate(data);
      _dispatch(data);
    } catch (e) { _log('parse fout', e); }
  };
  _es.onerror = (e) => {
    _log('error, readyState=', _es?.readyState, e);
    if (_es) { try { _es.close(); } catch { /* noop */ } _es = null; }
    _scheduleRetry();
  };
}

function _scheduleRetry() {
  if (_closed) return;
  if (_retryTimer) clearTimeout(_retryTimer);
  _retryTimer = setTimeout(() => { _retryTimer = null; _connect(); }, _retryDelay);
  _retryDelay = Math.min(_retryDelay * 1.5, 30000);
}

function _ensureConnected() {
  _closed = false;
  if (!_es && !_retryTimer) _connect();
}

/** Laat een wijziging die buiten de SSE-stream binnenkwam (kiosk-WebSocket)
 *  dezelfde SWR-verversing doen als een SSE-event. */
export function applyLiveChange(path, method = 'POST') {
  _globalInvalidate({ type: 'change', path, method });
}

/** Verwerk een burst kiosk-WebSocket updates als één live-refresh. */
export function applyLiveChanges(paths, method = 'POST') {
  (paths || []).forEach((path) => _globalInvalidate({ type: 'change', path, method }));
}

/** Bootstrap zonder React-hook — vanuit AuthProvider aan te roepen zodra
 *  de admin ingelogd is, zodat SSE actief is óók op pagina's die geen
 *  eigen `useAdminEvents` gebruiken (Facturen-lijst, Bedrijven, …). */
export function bootstrapAdminEvents() {
  _ensureConnected();
}

/** Sluit alles bij logout — anders blijft de connectie hangen met stale token. */
export function closeAdminEvents() {
  _closed = true;
  if (_retryTimer) { clearTimeout(_retryTimer); _retryTimer = null; }
  if (_liveRefreshTimer) { clearTimeout(_liveRefreshTimer); _liveRefreshTimer = null; }
  _pendingLiveChanges.clear();
  if (_es) { try { _es.close(); } catch { /* noop */ } _es = null; }
  _listeners.clear();
}

/**
 * React hook — registreert een listener op de gedeelde SSE-stream.
 * @param {(evt:any)=>void} onEvent
 * @param {{enabled?: boolean}} opts
 */
export function useAdminEvents(onEvent, { enabled = true } = {}) {
  const onEventRef = useRef(onEvent);
  useEffect(() => { onEventRef.current = onEvent; }, [onEvent]);

  useEffect(() => {
    if (!enabled) return undefined;
    const listener = (data) => {
      try { onEventRef.current && onEventRef.current(data); } catch { /* noop */ }
    };
    _listeners.add(listener);
    _ensureConnected();
    return () => {
      _listeners.delete(listener);
      // Als er niemand meer luistert, mogen we de connectie behouden:
      // hij is goedkoop (1 idle SSE) en re-open vertraagt UX. We sluiten
      // pas expliciet via `closeAdminEvents()` bij logout.
    };
  }, [enabled]);
}

// useSWRInfinite-keys worden door SWR's filter-mutate overgeslagen; daarom
// registreren infinite-lijsten (bv. Facturen) hier zelf hun refresh.
const _infinite = new Set();
export function registerInfiniteRefresh(prefix, fn) {
  const e = { prefix, fn };
  _infinite.add(e);
  return () => _infinite.delete(e);
}
