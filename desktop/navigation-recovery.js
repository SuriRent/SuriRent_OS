const RETRY_DELAYS = [2000, 4000, 8000, 15000, 30000];
const RETRYABLE_STATUS = new Set([502, 503, 504]);
const RETRYABLE_NETWORK_ERRORS = new Set([-7, -21, -100, -101, -102, -104, -105, -106, -109, -118, -130, -324]);

class NavigationRecovery {
  constructor({ isTrusted, reload, setTimer = setTimeout, clearTimer = clearTimeout }) {
    this.isTrusted = isTrusted;
    this.reload = reload;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.timer = null;
    this.attempts = 0;
    this.target = null;
    this.request = null;
  }

  cancelTimer() {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  navigationStarted(url) {
    this.cancelTimer();
    this.request = null;
    if (url !== this.target) {
      this.attempts = 0;
      this.target = null;
    }
  }

  requestStarted(details, webContentsId) {
    if (details.webContentsId !== webContentsId || details.resourceType !== 'mainFrame') return;
    this.request = { url: details.url, method: details.method };
  }

  debuggerRequest(params, mainFrameId) {
    if (params.type !== 'Document' || params.frameId !== mainFrameId) return;
    this.request = { url: params.request.url, method: params.request.method };
  }

  schedule(url) {
    if (!this.isTrusted(url) || new URL(url).pathname.startsWith('/api/')) return false;
    const sameRequest = this.request && (() => {
      const requestUrl = new URL(this.request.url);
      const navigationUrl = new URL(url);
      requestUrl.hash = '';
      navigationUrl.hash = '';
      return requestUrl.href === navigationUrl.href;
    })();
    if (!sameRequest || this.request.method !== 'GET') return false;
    this.cancelTimer();
    this.target = url;
    const delay = RETRY_DELAYS[Math.min(this.attempts, RETRY_DELAYS.length - 1)];
    this.attempts += 1;
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.reload(url);
    }, delay);
    return true;
  }

  navigated(url, status) {
    if (RETRYABLE_STATUS.has(status)) return this.schedule(url);
    this.reset();
    return false;
  }

  networkFailed(url, code) {
    return RETRYABLE_NETWORK_ERRORS.has(code) && this.schedule(url);
  }

  reset() {
    this.cancelTimer();
    this.attempts = 0;
    this.target = null;
    this.request = null;
  }
}

async function observeNavigationRequests(contents, recovery) {
  const debuggerClient = contents.debugger;
  debuggerClient.attach('1.3');
  let timeout;
  try {
    const setup = async () => {
      await debuggerClient.sendCommand('Network.enable');
      await debuggerClient.sendCommand('Page.enable');
      return debuggerClient.sendCommand('Page.getFrameTree');
    };
    const { frameTree } = await Promise.race([
      setup(),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Navigatiebewaking reageert niet.')), 5000);
      }),
    ]);
    let mainFrameId = frameTree.frame.id;
    debuggerClient.on('message', (_event, method, params) => {
      if (method === 'Network.requestWillBeSent') recovery.debuggerRequest(params, mainFrameId);
      if (method === 'Page.frameNavigated' && !params.frame.parentId) mainFrameId = params.frame.id;
    });
    debuggerClient.on('detach', (_event, reason) => {
      recovery.reset();
      if (reason !== 'target_closed' && !contents.isDestroyed()) console.error('Automatisch herstellen: navigatiebewaking is gestopt.');
    });
  } catch (error) {
    if (debuggerClient.isAttached()) debuggerClient.detach();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = { NavigationRecovery, observeNavigationRequests };
