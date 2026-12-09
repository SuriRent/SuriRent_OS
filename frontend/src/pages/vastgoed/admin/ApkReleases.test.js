import { act } from 'react';
import { createRoot } from 'react-dom/client';
import ApkReleases, { uploadApkChunks } from './ApkReleases';
import { api } from '../../../lib/api';

jest.mock('../../../lib/api', () => ({
  api: { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn() },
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

  test.each(['exe', 'huurder-exe', 'huurder-apk', 'klantenscherm-exe', 'klantenscherm-apk'])('uploads installers through the separate %s endpoints', async (type) => {
    jest.clearAllMocks();
    const android = type.endsWith('-apk');
    const releaseVersion = type === 'exe' ? '1.1.7' : '1.0.0';
    jest.useFakeTimers();
    const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement('div');
    const root = createRoot(host);
    api.get.mockImplementation(async (url) => ({ data: url.endsWith('/status') ? { state: 'done' } : [] }));
    api.post.mockImplementation(async (url) => ({ data: url.endsWith('/init') ? { upload_id: 'windows-1', chunk_size: 1024 } : { state: 'processing' } }));
    api.put.mockResolvedValue({ data: { ok: true } });
    try {
      await act(async () => root.render(<><ApkReleases /><ApkReleases type="exe" /><ApkReleases type="huurder-exe" /><ApkReleases type="huurder-apk" /><ApkReleases type="klantenscherm-exe" /><ApkReleases type="klantenscherm-apk" /></>));
      expect(host.querySelector('[data-testid="apk-file-input"]').accept).toContain('.apk');
      const fileInput = host.querySelector(`[data-testid="${type}-file-input"]`);
      expect(fileInput.accept).toContain(android ? '.apk' : '.exe');
      const filename = type === 'klantenscherm-apk' ? 'SuriRent-Klantenscherm-Kiosk-1.0.0.apk' : type === 'klantenscherm-exe' ? 'SuriRent-Klantenscherm-Setup-1.0.0-x64.exe' : android ? 'SuriRent-Huurder-Kiosk-1.0.0.apk' : type === 'huurder-exe' ? 'SuriRent-Huurder-Setup-1.0.0-x64.exe' : 'SuriRent-Setup-1.1.7-x64.exe';
      const file = new File([android ? 'PK test installer' : 'MZ test installer'], filename);
      Object.defineProperty(fileInput, 'files', { value: [file] });
      await act(async () => fileInput.dispatchEvent(new Event('change', { bubbles: true })));
      const version = host.querySelector(`[data-testid="${type}-version-input"]`);
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(version, releaseVersion);
        version.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => host.querySelector(`[data-testid="${type}-upload-btn"]`).click());
      expect(api.post).toHaveBeenCalledWith(`/superadmin/${type}/upload/init`, {
        filename: file.name, size: file.size, version: releaseVersion, notes: '',
      });
      expect(api.put.mock.calls[0][0]).toBe(`/superadmin/${type}/upload/windows-1/chunk/0`);
      expect(api.post).toHaveBeenCalledWith(`/superadmin/${type}/upload/windows-1/complete`);
      await act(async () => jest.advanceTimersByTime(2000));
      expect(api.get).toHaveBeenCalledWith(`/superadmin/${type}/upload/windows-1/status`);
      expect(fileInput.value).toBe('');
    } finally {
      await act(async () => root.unmount());
      jest.clearAllTimers();
      jest.useRealTimers();
      globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    }
  });

  test.each(['huurder-exe', 'huurder-apk', 'klantenscherm-exe', 'klantenscherm-apk'])('lists, downloads and deletes %s releases separately from beheer releases', async (type) => {
    jest.clearAllMocks();
    const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement('div');
    const root = createRoot(host);
    const confirm = jest.spyOn(window, 'confirm').mockReturnValue(true);
    const tenant = { id: 'tenant-1', version: '1.0.0', size: type === 'huurder-apk' ? 32992 : type === 'klantenscherm-apk' ? 34708 : 1048576, created_at: '2026-01-01' };
    const beheer = { ...tenant, id: 'beheer-1', version: '1.1.8' };
    const beheerType = type.endsWith('-apk') ? 'apk' : 'exe';
    let deleted = false;
    api.get.mockImplementation(async (url) => ({
      data: url === `/superadmin/${type}` ? deleted ? [] : [tenant] : [beheer],
    }));
    api.delete.mockImplementation(async () => {
      deleted = true;
      return { data: { ok: true } };
    });
    try {
      await act(async () => root.render(<><ApkReleases type={beheerType} /><ApkReleases type={type} /></>));
      expect(host.textContent).toContain(type === 'klantenscherm-apk' ? 'Klantenscherm voor Android (APK)' : type === 'klantenscherm-exe' ? 'Klantenscherm voor Windows (EXE)' : type === 'huurder-apk' ? 'Huurderskiosk voor Android (APK)' : 'Huurderskiosk voor Windows (EXE)');
      expect(host.querySelector(`[data-testid="${type}-download-link"]`).getAttribute('href')).toBe(`/api/public/${type}/download`);
      if (type.endsWith('-apk')) expect(host.querySelector(`[data-testid="${type}-release-tenant-1"]`).textContent).toContain(type === 'huurder-apk' ? '33 KB' : '34 KB');
      expect(host.querySelector(`[data-testid="${beheerType}-download-link"]`).getAttribute('href')).toBe(`/api/public/${beheerType}/download`);
      await act(async () => host.querySelector(`[data-testid="${type}-delete-tenant-1"]`).click());
      expect(api.delete).toHaveBeenCalledTimes(1);
      expect(api.delete).toHaveBeenCalledWith(`/superadmin/${type}/tenant-1`);
      expect(host.querySelector(`[data-testid="${type}-empty"]`)).not.toBeNull();
      expect(host.querySelector(`[data-testid="${type}-download-link"]`)).toBeNull();
      expect(host.querySelector(`[data-testid="${beheerType}-release-beheer-1"]`)).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      confirm.mockRestore();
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
