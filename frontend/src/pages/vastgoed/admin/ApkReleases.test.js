import { act } from 'react';
import { createRoot } from 'react-dom/client';
import ApkReleases, { uploadApkChunks } from './ApkReleases';
import { api } from '../../../lib/api';

jest.mock('../../../lib/api', () => ({
  api: { get: jest.fn(), post: jest.fn(), put: jest.fn() },
  formatError: (error) => error.message,
}));

describe('uploadApkChunks', () => {
  test('uploads all chunks with bounded concurrency and reports progress', async () => {
    const file = { size: 7, slice: (start, end) => ({ start, end }) };
    const uploaded = [];
    const progress = [];
    let active = 0;
    let maxActive = 0;

    await uploadApkChunks(file, 2, async (index, chunk) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 0));
      uploaded.push([index, chunk]);
      active -= 1;
    }, (completed, total) => progress.push([completed, total]));

    expect(maxActive).toBe(3);
    expect(uploaded.sort((a, b) => a[0] - b[0])).toEqual([
      [0, { start: 0, end: 2 }],
      [1, { start: 2, end: 4 }],
      [2, { start: 4, end: 6 }],
      [3, { start: 6, end: 7 }],
    ]);
    expect(progress).toHaveLength(4);
    expect(progress[progress.length - 1]).toEqual([4, 4]);
  });

  test('uploads Windows installers through the EXE endpoints without changing the APK flow', async () => {
    jest.useFakeTimers();
    const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement('div');
    const root = createRoot(host);
    api.get.mockImplementation(async (url) => ({ data: url.endsWith('/status') ? { state: 'done' } : [] }));
    api.post.mockImplementation(async (url) => ({ data: url.endsWith('/init') ? { upload_id: 'windows-1', chunk_size: 1024 } : { state: 'processing' } }));
    api.put.mockResolvedValue({ data: { ok: true } });
    try {
      await act(async () => root.render(<><ApkReleases /><ApkReleases type="exe" /></>));
      expect(host.querySelector('[data-testid="apk-file-input"]').accept).toContain('.apk');
      const fileInput = host.querySelector('[data-testid="exe-file-input"]');
      expect(fileInput.accept).toBe('.exe');
      const file = new File(['MZ test installer'], 'SuriRent-Setup-1.1.7-x64.exe');
      Object.defineProperty(fileInput, 'files', { value: [file] });
      await act(async () => fileInput.dispatchEvent(new Event('change', { bubbles: true })));
      const version = host.querySelector('[data-testid="exe-version-input"]');
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(version, '1.1.7');
        version.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => host.querySelector('[data-testid="exe-upload-btn"]').click());
      expect(api.post).toHaveBeenCalledWith('/superadmin/exe/upload/init', {
        filename: file.name, size: file.size, version: '1.1.7', notes: '',
      });
      expect(api.put.mock.calls[0][0]).toBe('/superadmin/exe/upload/windows-1/chunk/0');
      expect(api.post).toHaveBeenCalledWith('/superadmin/exe/upload/windows-1/complete');
      await act(async () => jest.advanceTimersByTime(2000));
      expect(api.get).toHaveBeenCalledWith('/superadmin/exe/upload/windows-1/status');
      expect(fileInput.value).toBe('');
    } finally {
      await act(async () => root.unmount());
      jest.clearAllTimers();
      jest.useRealTimers();
      globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    }
  });

  test('stops scheduling new chunks and propagates upload errors', async () => {
    const file = { size: 12, slice: (start, end) => ({ start, end }) };
    let releasePendingChunks;
    const pendingChunks = new Promise((resolve) => {
      releasePendingChunks = resolve;
    });
    const sendChunk = jest.fn((index) => {
      if (index === 1) return Promise.reject(new Error('upload failed'));
      return pendingChunks;
    });

    const upload = uploadApkChunks(file, 2, sendChunk);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sendChunk).toHaveBeenCalledTimes(3);
    releasePendingChunks();
    await expect(upload).rejects.toThrow('upload failed');
  });
});
