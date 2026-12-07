import fs from 'fs';
import path from 'path';
import vm from 'vm';

test('push and clear updates preserve event order even while notification display is pending', async () => {
  const source = fs.readFileSync(path.join(process.cwd(), 'public', 'sw.js'), 'utf8');
  const handlers = {};
  let stored = '35';
  const calls = [];
  let display;
  const showNotification = jest.fn(() => new Promise((resolve) => { display = resolve; }));
  const self = {
    addEventListener: (name, handler) => { handlers[name] = handler; },
    navigator: { setAppBadge: async (count) => calls.push(count), clearAppBadge: async () => calls.push(0) },
    clients: { matchAll: async () => [] },
    registration: { showNotification },
  };
  const caches = { open: async () => ({
    match: async () => ({ text: async () => stored }),
    put: async (_, response) => { stored = await response.text(); },
  }) };
  class Response {
    constructor(value) { this.value = value; }
    async text() { return this.value; }
  }
  vm.runInNewContext(source.slice(source.indexOf('let _badgeCount = 0;')), { self, caches, Response, console });
  let pushWait, clearWait;
  handlers.push({ data: { json: () => ({ title: 'Betaling', data: { kind: 'payment' } }) }, waitUntil: (p) => { pushWait = p; } });
  handlers.message({ data: { type: 'CLEAR_BADGE' }, waitUntil: (p) => { clearWait = p; } });
  await clearWait;
  display();
  await pushWait;
  expect(calls).toEqual([36, 0]);
  expect(stored).toBe('0');
});
