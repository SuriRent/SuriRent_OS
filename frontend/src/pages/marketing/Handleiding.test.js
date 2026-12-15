import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { EditableProvider } from '../../lib/landing-editable';
import Handleiding from './Handleiding';

jest.mock('react-router-dom', () => ({
  useLocation: () => ({ pathname: '/handleiding', search: '', hash: '' }),
}));

async function renderGuide(content = {}, editMode = false) {
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () => root.render(<EditableProvider initialContent={content} editMode={editMode}><Handleiding /></EditableProvider>));
  return { host, root };
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  delete globalThis.IS_REACT_ACT_ENVIRONMENT;
});

test('shows clearly labelled video placeholders without dead video links', async () => {
  const { host, root } = await renderGuide();
  expect(host.querySelectorAll('article')).toHaveLength(6);
  expect(host.textContent).toContain('Video volgt binnenkort');
  expect(host.querySelectorAll('iframe')).toHaveLength(0);
  expect(host.querySelector('a[href="#"]')).toBeNull();
  expect(host.textContent).not.toContain('Twee manieren om de kiosk te gebruiken');
  await act(async () => root.unmount());
});

test('embeds a configured YouTube video and exposes it on YouTube', async () => {
  const content = { marketing: { video_manual: { lessons: { starten: { youtube_url: 'https://youtu.be/abcdefghijk', title: 'Eerste stappen' } } } } };
  const { host, root } = await renderGuide(content);
  const iframe = host.querySelector('iframe');
  expect(iframe.getAttribute('src')).toBe('https://www.youtube-nocookie.com/embed/abcdefghijk');
  expect(iframe.title).toBe('Video: Eerste stappen');
  expect(host.querySelector('a[href="https://youtu.be/abcdefghijk"]')).not.toBeNull();
  expect(host.textContent).not.toContain('De video’s worden later toegevoegd.');
  await act(async () => root.unmount());
});

test('keeps invalid video links unavailable and editable', async () => {
  const content = { marketing: { video_manual: { lessons: { starten: { youtube_url: 'https://youtube.com.example.org/watch?v=abcdefghijk' } } } } };
  const { host, root } = await renderGuide(content, true);
  expect(host.querySelector('iframe')).toBeNull();
  expect(host.textContent).toContain('Ongeldige YouTube-link wijzigen');
  expect(host.querySelector('[data-edit-path="marketing.video_manual.lessons.starten.youtube_url"]')).not.toBeNull();
  await act(async () => root.unmount());
});
