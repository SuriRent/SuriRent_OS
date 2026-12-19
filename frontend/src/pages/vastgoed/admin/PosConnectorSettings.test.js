import { act } from 'react';
import { createRoot } from 'react-dom/client';
import PosConnectorSettings from './PosConnectorSettings';
import { api } from '../../../lib/api';

jest.mock('../../../lib/api', () => ({
  api: { get: jest.fn(), post: jest.fn() },
  formatError: error => error.message,
}));

let host, root, previous;
const path = '/settings/pos-connectors';

beforeEach(() => {
  jest.clearAllMocks();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
});

test('hides the feature when not explicitly enabled for the company', async () => {
  api.get.mockResolvedValue({ data: { enabled: false } });
  await act(async () => root.render(<PosConnectorSettings />));
  expect(host.querySelector('[data-testid="pos-connector-settings"]')).toBeNull();
  expect(api.get).toHaveBeenCalledTimes(1);
});

test('prepares one connector and displays its one-time code only in memory', async () => {
  let list = [];
  api.get.mockImplementation(async url => ({ data: url.endsWith('/availability') ? { enabled: true } : list }));
  api.post.mockImplementation(async () => {
    list = [{ id: 'connector', name: 'Kassa', status: 'pending' }];
    return { data: { id: 'connector', enrollment_token: 'one-time-code', expires_at: 'later' } };
  });

  await act(async () => root.render(<PosConnectorSettings />));
  const input = host.querySelector('input');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Kassa');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent.includes('voorbereiden')).click());
  expect(api.post).toHaveBeenCalledWith(path, { name: 'Kassa' });
  expect(host.querySelector('[data-testid="pos-enrollment"]').textContent).toContain('one-time-code');
  expect([...host.querySelectorAll('button')].find(button => button.textContent.includes('voorbereiden')).disabled).toBe(true);
  await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === 'Code verbergen').click());
  expect(host.textContent).not.toContain('one-time-code');
});

test('issues and hides a local release code only for a revoked connector', async () => {
  api.get.mockImplementation(async url => ({ data: url.endsWith('/availability') ? { enabled: true }
    : [{ id: 'connector', name: 'Kassa', status: 'revoked' },
      { id: 'other', name: 'Kassa', status: 'revoked' }] }));
  api.post.mockResolvedValue({ data: { id: 'connector', release_token: 'release-code', expires_at: 'later' } });
  await act(async () => root.render(<PosConnectorSettings />));
  expect(host.textContent).toContain('Connector-ID: connector');
  expect(host.textContent).toContain('Connector-ID: other');
  await act(async () => [...host.querySelectorAll('button')]
    .find(button => button.textContent === 'Code voor lokale ontkoppeling').click());
  expect(api.post).toHaveBeenCalledWith(`${path}/connector/local-release-code`);
  expect(host.querySelector('[data-testid="pos-release"]').textContent).toContain('release-code');
  await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === 'Code verbergen').click());
  expect(host.textContent).not.toContain('release-code');
});

test('shows an uncertain job and does not retry failed operations', async () => {
  api.get.mockImplementation(async url => {
    if (url.endsWith('/availability')) return { data: { enabled: true } };
    if (url.endsWith('/simulation-job')) return { data: { job: { id: 'job-1', mode: 'simulation', state: 'review' } } };
    return { data: [{ id: 'connector', name: 'Kassa', status: 'active', simulation_job: null }] };
  });
  api.post.mockRejectedValue(new Error('Verbinding onderbroken'));
  await act(async () => root.render(<PosConnectorSettings />));
  await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === 'Proefopdracht klaarzetten').click());
  expect(host.querySelector('[role="alert"]').textContent).toContain('Controleer de status');
  expect(api.post).toHaveBeenCalledTimes(1);
  await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === 'Proefstatus bekijken').click());
  expect(host.querySelector('[role="status"]').textContent).toContain('controle vereist');
  expect(api.post).toHaveBeenCalledTimes(1);
});

test('shows only requested review history for a revoked connector', async () => {
  api.get.mockImplementation(async url => {
    if (url.endsWith('/availability')) return { data: { enabled: true } };
    if (url.endsWith('/simulation-review-history')) return { data: { connector_id: 'connector', entries: [{
      job_id: 'job-1', resolved_at: '2026-01-01T10:00:00Z',
      resolved_by: 'beheerder', outcome: 'closed_without_payment',
    }] } };
    return { data: [{ id: 'connector', name: 'Kassa', status: 'revoked' }] };
  });
  await act(async () => root.render(<PosConnectorSettings />));
  await act(async () => [...host.querySelectorAll('button')]
    .find(button => button.textContent === 'Afgesloten proefcontroles bekijken').click());
  expect(api.get).toHaveBeenCalledWith(`${path}/connector/simulation-review-history`);
  expect(host.querySelector('[data-testid="pos-review-history"]').textContent).toContain('job-1');
  expect(host.querySelector('[data-testid="pos-review-history"]').textContent).toContain('geen echte betaling');
  await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === 'Historie verbergen').click());
  expect(host.querySelector('[data-testid="pos-review-history"]')).toBeNull();
});

test('requires confirmation before closing an uncertain simulation without payment', async () => {
  let state = 'review';
  api.get.mockImplementation(async url => {
    if (url.endsWith('/availability')) return { data: { enabled: true } };
    if (url.endsWith('/simulation-job')) return { data: { job: { id: 'job-1', mode: 'simulation', state } } };
    return { data: [{ id: 'connector', name: 'Kassa', status: 'active',
      simulation_job: { id: 'job-1', mode: 'simulation', state } }] };
  });
  api.post.mockImplementation(async () => { state = 'review_resolved'; return { data: { status: state } }; });
  const confirm = jest.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  try {
    await act(async () => root.render(<PosConnectorSettings />));
    await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === 'Proefstatus bekijken').click());
    const resolve = [...host.querySelectorAll('button')].find(button => button.textContent === 'Proef afsluiten na controle');
    await act(async () => resolve.click());
    expect(api.post).not.toHaveBeenCalled();
    await act(async () => resolve.click());
    expect(api.post).toHaveBeenCalledWith(
      `${path}/connector/simulation-jobs/job-1/resolve-review`, { confirmation: 'simulation_only' },
    );
    expect(host.querySelector('[role="status"]').textContent).toContain('geen betaling geboekt');
  } finally { confirm.mockRestore(); }
});

test('shows availability errors and permits an explicit retry', async () => {
  api.get.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({ data: { enabled: false } });
  await act(async () => root.render(<PosConnectorSettings />));
  expect(host.querySelector('[role="alert"]').textContent).toContain('Offline');
  await act(async () => host.querySelector('button').click());
  expect(host.querySelector('[data-testid="pos-connector-settings"]')).toBeNull();
});

test('ignores a late response from a previous company', async () => {
  let resolveFirst;
  api.get.mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve; }))
    .mockResolvedValueOnce({ data: { enabled: false } });
  await act(async () => root.render(<PosConnectorSettings key="first-company" />));
  await act(async () => root.render(<PosConnectorSettings key="other-company" />));
  await act(async () => resolveFirst({ data: { enabled: true } }));
  expect(host.querySelector('[data-testid="pos-connector-settings"]')).toBeNull();
  expect(api.get).toHaveBeenCalledTimes(2);
});

test('refreshes contact and job status, and blocks actions while status is stale', async () => {
  jest.useFakeTimers();
  let state = { online: true, simulation_job: null };
  let offline = false;
  api.get.mockImplementation(async url => {
    if (url.endsWith('/availability')) return { data: { enabled: true } };
    if (offline) throw new Error('Offline');
    return { data: [{ id: 'connector', name: 'Kassa', status: 'active', ...state }] };
  });
  try {
    await act(async () => root.render(<PosConnectorSettings />));
    expect(host.textContent).toContain('recent contact');
    state = { online: false, simulation_job: { id: 'job-1', mode: 'simulation', state: 'review' } };
    await act(async () => { jest.advanceTimersByTime(5000); });
    expect(host.textContent).toContain('geen recent contact');
    expect(host.textContent).toContain('Uitkomst onzeker');
    offline = true;
    await act(async () => { jest.advanceTimersByTime(5000); });
    expect(host.textContent).toContain('Status niet actueel');
    expect(host.textContent).toContain('Contactstatus onbekend');
    expect([...host.querySelectorAll('button')].find(button => button.textContent === 'Proef afsluiten na controle').disabled).toBe(true);
    offline = false;
    await act(async () => { jest.advanceTimersByTime(5000); });
    expect(host.textContent).not.toContain('Status niet actueel');
  } finally { jest.useRealTimers(); }
});

test('a late poll cannot overwrite a newly created job', async () => {
  jest.useFakeTimers();
  let resolvePoll;
  let reads = 0;
  api.get.mockImplementation(async url => {
    if (url.endsWith('/availability')) return { data: { enabled: true } };
    if (++reads === 1) return { data: [{ id: 'connector', name: 'Kassa', status: 'active', simulation_job: null }] };
    return new Promise(resolve => { resolvePoll = resolve; });
  });
  api.post.mockResolvedValue({ data: { id: 'job-1', mode: 'simulation', state: 'queued' } });
  try {
    await act(async () => root.render(<PosConnectorSettings />));
    await act(async () => { jest.advanceTimersByTime(5000); });
    await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === 'Proefopdracht klaarzetten').click());
    await act(async () => resolvePoll({ data: [{ id: 'connector', name: 'Kassa', status: 'active', simulation_job: null }] }));
    expect(host.textContent).toContain('Wacht op de proefconnector');
    expect([...host.querySelectorAll('button')].find(button => button.textContent === 'Proefopdracht klaarzetten').disabled).toBe(true);
  } finally { jest.useRealTimers(); }
});
