import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { useRegisterWizard } from './MobileAuthShell';
import DesktopRegisterWizard from './DesktopRegisterWizard';

jest.mock('./MobileAuthShell', () => ({ useRegisterWizard: jest.fn() }));
jest.mock('react-router-dom', () => ({ useLocation: () => ({ pathname: '/', search: '', hash: '' }) }));

test('renders country and plan choices on desktop registration step 4', async () => {
  useRegisterWizard.mockReturnValue({
    step: 3,
    success: false,
    companyName: 'Testbedrijf',
    address: '',
    name: 'Test User',
    telefoon: '',
    email: 'test@example.com',
    password: 'password',
    showPw: false,
    personalPin: '1234',
    confirmPersonalPin: '1234',
    country: 'SR',
    plan: 'starter',
    plans: [{ id: 'starter', name: 'Starter', description: 'Voor kleinere vastgoedbeheerders.', amount: 3000, currency: 'SRD' }],
    loading: false,
    error: '',
    chosenPlanName: '',
    portalPreview: { slug: '', host: '' },
    slugStatus: 'idle',
    stepValid: true,
    next: jest.fn(),
    prev: jest.fn(),
    goToPortal: jest.fn(),
    setCompanyName: jest.fn(),
    setAddress: jest.fn(),
    setName: jest.fn(),
    setTelefoon: jest.fn(),
    setEmail: jest.fn(),
    setPassword: jest.fn(),
    setShowPw: jest.fn(),
    setPersonalPin: jest.fn(),
    setConfirmPersonalPin: jest.fn(),
    setCountry: jest.fn(),
    setPlan: jest.fn(),
  });

  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(<DesktopRegisterWizard onClose={jest.fn()} />));
    expect(host.querySelector('[data-testid="register-country-sr"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="register-plan-starter"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="register-title"]').textContent).toBe('Kies je pakket');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
