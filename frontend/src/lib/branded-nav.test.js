jest.mock('react-router-dom', () => ({
  useNavigate: jest.fn(),
  useLocation: jest.fn(),
}));

import { brandedSlugFromPath } from './branded-nav';

test('does not treat the launcher Kasgeld route as a company slug', () => {
  expect(brandedSlugFromPath('/launcher/kasgeld')).toBeNull();
  expect(brandedSlugFromPath('/voorbeeld/kasgeld')).toBe('voorbeeld');
});
