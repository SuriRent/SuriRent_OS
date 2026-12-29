const fs = require('node:fs');
const path = require('node:path');
const { PushReceiver } = require('@eneris/push-receiver');
const { changesIdentity } = require('./navigation');

const RETRY_MS = 60_000;

function readFirebaseConfig(file) {
  const entries = Object.fromEntries(fs.readFileSync(file, 'utf8').split(/\r?\n/)
    .filter((line) => /^[A-Z_]+=/.test(line))
    .map((line) => {
      const index = line.indexOf('=');
      return [line.slice(0, index), line.slice(index + 1).trim()];
    }));
  for (const key of ['FIREBASE_API_KEY', 'FIREBASE_PROJECT_ID', 'FIREBASE_APP_ID', 'FIREBASE_SENDER_ID', 'FIREBASE_VAPID_KEY']) {
    if (!entries[key]) throw new Error(`Firebase-configuratie ontbreekt: ${key}`);
  }
  return {
    firebase: {
      apiKey: entries.FIREBASE_API_KEY,
      projectId: entries.FIREBASE_PROJECT_ID,
      appId: entries.FIREBASE_APP_ID,
      messagingSenderId: entries.FIREBASE_SENDER_ID,
    },
    vapidKey: entries.FIREBASE_VAPID_KEY,
  };
}

function notificationContent(message) {
  const notification = message?.notification || message;
  if (!notification || typeof notification.title !== 'string' || typeof notification.body !== 'string') return null;
  const url = message?.data?.url || notification.data?.url;
  let destination = '/';
  if (typeof url === 'string' && url.startsWith('/') && !url.startsWith('//') && !/[\\\x00-\x1f]/.test(url)) {
    const parsed = new URL(url, 'https://app.surirent.sr');
    if (parsed.origin === 'https://app.surirent.sr') destination = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  }
  return {
    title: notification.title.slice(0, 120),
    body: notification.body.slice(0, 1000),
    url: destination,
  };
}

class PushController {
  constructor({ session, safeStorage, userData, configPath, showNotification, getAuthToken, receiverFactory = (config) => new PushReceiver(config) }) {
    this.session = session;
    this.getAuthToken = getAuthToken;
    this.safeStorage = safeStorage;
    this.file = path.join(userData, 'push-credentials.bin');
    this.configPath = configPath;
    this.showNotification = showNotification;
    this.receiverFactory = receiverFactory;
    this.state = null;
    this.receiver = null;
    this.generation = 0;
    this.starting = null;
    this.resuming = null;
    this.retry = null;
  }

  async request(route, body) {
    const headers = body === undefined ? {} : { 'Content-Type': 'application/json' };
    let token = '';
    try { token = this.getAuthToken ? await this.getAuthToken() : ''; } catch (_error) { token = ''; }
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await this.session.fetch(`https://app.surirent.sr/api${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      credentials: 'include',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      const error = new Error(response.status === 404 && route === '/push/fcm/windows/status'
        ? 'De server ondersteunt Windows-meldingen nog niet.'
        : `Meldingsservice geeft HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return response.json();
  }

  async identity() {
    const user = await this.request('/auth/me');
    if (!user?.id || !user?.company_id || !['admin', 'owner', 'boekhouder'].includes(user.role) || user.staff || user.original_user_id) {
      throw new Error('Log in als beheerder om meldingen te gebruiken.');
    }
    return { userId: user.id, companyId: user.company_id };
  }

  matches(user) {
    return this.state?.userId === user.userId && this.state?.companyId === user.companyId;
  }

  write() {
    if (!this.safeStorage.isEncryptionAvailable()) throw new Error('Windows kan de meldingsgegevens niet veilig opslaan.');
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.tmp`;
    fs.writeFileSync(temporary, this.safeStorage.encryptString(JSON.stringify(this.state)));
    fs.renameSync(temporary, this.file);
  }

  load() {
    if (!fs.existsSync(this.file)) return;
    if (!this.safeStorage.isEncryptionAvailable()) throw new Error('Windows kan de meldingsgegevens niet veilig openen.');
    const value = JSON.parse(this.safeStorage.decryptString(fs.readFileSync(this.file)));
    if (!value?.userId || !value?.companyId || !value?.credentials?.fcm?.token || !Array.isArray(value.persistentIds)) {
      throw new Error('Opgeslagen meldingsgegevens zijn ongeldig.');
    }
    this.state = value;
  }

  async registrationStatus() {
    const state = this.state;
    if (!state) return 'changed';
    const identity = await this.identity();
    if (this.state !== state) return 'changed';
    if (!this.matches(identity)) return 'different-user';
    const result = await this.request('/push/fcm/windows/status', { token: state.credentials.fcm.token });
    if (this.state !== state) return 'changed';
    if (!result.configured) throw new Error('Firebase is niet ingesteld op de server.');
    return result.registered === true ? 'registered' : 'unregistered';
  }

  async connect(generation, credentials, persistentIds, identity) {
    const config = readFirebaseConfig(this.configPath);
    const receiver = this.receiverFactory({ ...config, credentials, persistentIds: [...persistentIds] });
    this.receiver = receiver;
    receiver.whenReady.catch(() => {});
    let updatedCredentials = credentials;
    receiver.onCredentialsChanged(({ newCredentials }) => {
      updatedCredentials = newCredentials;
      if (identity && this.matches(identity) && generation === this.generation) {
        this.state.credentials = newCredentials;
        try { this.write(); } catch (error) { console.error('Meldingsgegevens opslaan mislukt:', error.message); }
      }
    });
    receiver.onNotification(({ message }) => {
      this.receive(message, receiver, generation).catch((error) => console.error('Melding verwerken mislukt:', error.message));
    });
    let timer;
    try {
      await Promise.race([
        receiver.connect(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Firebase-verbinding duurt te lang.')), 45000); }),
      ]);
      if (generation !== this.generation || this.receiver !== receiver) throw new Error('Meldingen zijn intussen uitgeschakeld.');
      if (!updatedCredentials?.fcm?.token) throw new Error('Firebase gaf geen registratietoken terug.');
      return { receiver, credentials: updatedCredentials };
    } catch (error) {
      receiver.destroy();
      if (this.receiver === receiver) this.receiver = null;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async receive(message, receiver, generation) {
    const content = notificationContent(message);
    if (!content || generation !== this.generation || this.receiver !== receiver || !this.state) return;
    const status = await this.registrationStatus();
    if (generation !== this.generation || this.receiver !== receiver || !this.state) return;
    if (status === 'different-user') {
      this.suspend();
      return;
    }
    if (status !== 'registered') {
      await this.disable();
      return;
    }
    this.state.persistentIds = receiver.persistentIds.slice(-100);
    this.write();
    this.showNotification(content);
  }

  async enable() {
    if (this.starting) throw new Error('Meldingen worden al gestart.');
    if (this.resuming) this.suspend();
    const generation = ++this.generation;
    const operation = (async () => {
      const identity = await this.identity();
      if (generation !== this.generation) throw new Error('Aanmelden is onderbroken.');
      const previousState = this.state;
      const sameUser = this.matches(identity);
      if (this.receiver && sameUser) {
        const status = await this.registrationStatus();
        if (generation !== this.generation) throw new Error('Aanmelden is onderbroken.');
        if (status === 'registered') return { enabled: true };
      }
      if (generation !== this.generation) throw new Error('Aanmelden is onderbroken.');
      this.stopReceiver();
      const existing = sameUser ? previousState.credentials : undefined;
      const { credentials } = await this.connect(generation, existing, sameUser ? previousState.persistentIds : [], identity);
      let registered = false;
      let nextState;
      try {
        const availability = await this.request('/push/fcm/windows/status', { token: credentials.fcm.token });
        if (!availability.configured) throw new Error('Firebase is niet ingesteld op de server.');
        if (generation !== this.generation) throw new Error('Aanmelden is onderbroken.');
        const result = await this.request('/push/fcm/register', {
          token: credentials.fcm.token, device_name: 'Windows · SuriRent', platform: 'windows',
        });
        registered = true;
        if (!result.configured) throw new Error('Firebase is niet ingesteld op de server.');
        if (generation !== this.generation) throw new Error('Aanmelden is onderbroken.');
        nextState = { ...identity, credentials, persistentIds: sameUser ? previousState.persistentIds : [] };
        this.state = nextState;
        if (await this.registrationStatus() !== 'registered' || generation !== this.generation) throw new Error('Het Windows-apparaat kon niet worden gekoppeld.');
        this.write();
        return { enabled: true };
      } catch (error) {
        this.stopReceiver();
        if (this.state === nextState) this.state = previousState;
        if (registered) {
          try { await this.request('/push/fcm/unregister', { token: credentials.fcm.token }); }
          catch (cleanupError) { console.error('Meldingsregistratie opruimen mislukt:', cleanupError.message); }
        }
        throw error;
      }
    })();
    this.starting = operation;
    try { return await operation; } finally { this.starting = null; }
  }

  stopReceiver() {
    if (this.receiver) {
      this.receiver.destroy();
      this.receiver = null;
    }
  }

  suspend() {
    ++this.generation;
    clearTimeout(this.retry);
    this.retry = null;
    this.stopReceiver();
  }

  async disable() {
    this.suspend();
    const token = this.state?.credentials?.fcm?.token;
    this.state = null;
    if (fs.existsSync(this.file)) fs.unlinkSync(this.file);
    if (token) await this.request('/push/fcm/unregister', { token });
  }

  async resume() {
    if (!this.state || this.receiver) return;
    if (this.starting || this.resuming) {
      const pending = this.starting || this.resuming;
      try { await pending; } catch (error) { console.error('Meldingen starten mislukt:', error.message); }
      if (this.starting === pending || this.resuming === pending) await new Promise((resolve) => setTimeout(resolve, 0));
      if (this.state && !this.receiver) return this.resume();
      return;
    }
    const generation = this.generation;
    const operation = (async () => {
      try {
        const status = await this.registrationStatus();
        if (generation !== this.generation || !this.state) return;
        if (status === 'different-user' || status === 'changed') return;
        if (status === 'unregistered') {
          await this.disable();
          return;
        }
        const { userId, companyId, credentials, persistentIds } = this.state;
        await this.connect(generation, credentials, persistentIds, { userId, companyId });
      } catch (error) {
        if (generation !== this.generation || !this.state) return;
        if (error.status === 401 || error.status === 403) return;
        console.error('Meldingsverbinding herstellen mislukt:', error.message);
        this.retry = setTimeout(() => this.resume(), RETRY_MS);
      }
    })();
    this.resuming = operation;
    try { await operation; } finally {
      if (this.resuming === operation) this.resuming = null;
    }
  }

  async status() {
    if (!this.state) return { enabled: false };
    const generation = this.generation;
    const status = await this.registrationStatus();
    if (generation !== this.generation) return { enabled: false };
    if (status === 'different-user' || status === 'changed') return { enabled: false };
    if (status === 'unregistered') {
      await this.disable();
      return { enabled: false };
    }
    return { enabled: true };
  }

  async test() {
    if (!this.state || await this.registrationStatus() !== 'registered') throw new Error('Activeer eerst meldingen op dit apparaat.');
    return this.request('/push/fcm/windows/test', { token: this.state.credentials.fcm.token });
  }
}

function createIdentityMonitor(push) {
  const pending = new Set();
  return {
    before(details) {
      if ((!push.state && !push.starting) || !changesIdentity(details.method, new URL(details.url).pathname)) return;
      pending.add(details.id);
      push.suspend();
    },
    finished(details) {
      if (!pending.delete(details.id)) return;
      push.suspend();
      if (!pending.size) {
        push.resume().catch((error) => console.error('Meldingen na aanmelden herstellen mislukt:', error.message));
      }
    },
  };
}

module.exports = { PushController, createIdentityMonitor, notificationContent, readFirebaseConfig };
