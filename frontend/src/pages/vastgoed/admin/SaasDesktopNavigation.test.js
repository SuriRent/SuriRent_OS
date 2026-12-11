import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Building2, FileText, LayoutDashboard } from 'lucide-react';
import { SaasDashboardTopbar, SaasDesktopSidebar } from './SaasDesktopNavigation';

let host;
let root;
let previousActEnvironment;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
});

test('desktop sidebar retains additional management pages and can collapse', async () => {
  const onChange = jest.fn();
  const onToggle = jest.fn();
  const tabs = [
    { id: 'saas_overview', label: 'Dashboard', icon: LayoutDashboard },
    { id: 'companies', label: 'Bedrijven', icon: Building2 },
    { id: 'saas_contracts', label: 'Contracten', icon: FileText },
  ];
  await act(async () => root.render(<SaasDesktopSidebar tab="saas_overview" tabs={tabs} onChange={onChange} onToggle={onToggle} />));
  expect(host.querySelector('[data-testid="desktop-tab-saas_contracts"]')).toBeNull();
  await act(async () => host.querySelector('[aria-controls="saas-desktop-more"]').click());
  await act(async () => host.querySelector('[data-testid="desktop-tab-saas_contracts"]').click());
  expect(onChange).toHaveBeenCalledWith('saas_contracts');
  await act(async () => host.querySelector('[aria-label="Zijbalk inklappen"]').click());
  expect(onToggle).toHaveBeenCalled();
});

test('dashboard search submits the entered company query', async () => {
  const onSearch = jest.fn();
  await act(async () => root.render(<SaasDashboardTopbar user={{ name: 'Voorbeeld Beheerder' }} onSearch={onSearch} onChange={jest.fn()} onMenu={jest.fn()} />));
  const input = host.querySelector('[aria-label="Zoek bedrijven"]');
  const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  await act(async () => {
    valueSetter.call(input, '  Voorbeeld  ');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => host.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  expect(onSearch).toHaveBeenCalledWith('Voorbeeld');
});

test('desktop topbar opens notifications and settings', async () => {
  const onChange = jest.fn();
  await act(async () => root.render(<SaasDashboardTopbar user={{ name: 'Voorbeeld Beheerder' }} onSearch={jest.fn()} onChange={onChange} onMenu={jest.fn()} />));
  await act(async () => host.querySelector('[aria-label="Notificaties"]').click());
  await act(async () => host.querySelector('[aria-label="Superadmin instellingen"]').click());
  expect(onChange.mock.calls).toEqual([['saas_notifications'], ['saas_settings']]);
});
