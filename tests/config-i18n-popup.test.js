import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ConfigManager, DEFAULT_TWITTER_ZIP_MODE, normalizeTwitterZipMode } from '../src/core/config.js';

const EXPECTED_ZIP_KEYS = [
  'twitterZipTitle',
  'twitterZipModeOff',
  'twitterZipModeOver4',
  'twitterZipModeMulti',
  'twitterZipHint',
  'notifZipTitle',
  'notifZipFetching',
  'notifZipPacking',
  'notifZipDoneTitle',
  'notifZipDoneMessage',
  'notifZipPartialDoneMessage',
  'notifZipAllFailed',
  'notifZipSinglePartialMessage',
  'notifZipFallbackSizeTitle',
  'notifZipFallbackSizeMessage'
];

describe('ConfigManager twitterZipMode', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('defaults to over4 and normalizes invalid values to over4', async () => {
    expect(DEFAULT_TWITTER_ZIP_MODE).toBe('over4');
    expect(normalizeTwitterZipMode('off')).toBe('off');
    expect(normalizeTwitterZipMode('over4')).toBe('over4');
    expect(normalizeTwitterZipMode('multi')).toBe('multi');
    expect(normalizeTwitterZipMode('invalid')).toBe('over4');
    expect(normalizeTwitterZipMode(undefined)).toBe('over4');

    let stored = {};
    vi.stubGlobal('chrome', {
      storage: {
        sync: {
          get: vi.fn(async () => stored),
          set: vi.fn(async data => { Object.assign(stored, data); })
        }
      }
    });

    const config = new ConfigManager();
    expect(await config.getTwitterZipMode()).toBe('over4');

    stored = { twitterZipMode: 'multi' };
    expect(await config.getTwitterZipMode()).toBe('multi');

    stored = { twitterZipMode: 'bad-value' };
    expect(await config.getTwitterZipMode()).toBe('over4');
  });
});

describe('i18n locale completeness', () => {
  it('keeps identical keys across all 8 locales and includes all new ZIP keys', () => {
    const localesDir = path.resolve(process.cwd(), '_locales');
    const locales = fs.readdirSync(localesDir).sort();
    expect(locales).toEqual(['cs', 'de', 'en', 'ja', 'ko', 'ru', 'zh_CN', 'zh_TW']);

    const enMessages = JSON.parse(fs.readFileSync(path.join(localesDir, 'en', 'messages.json'), 'utf8'));
    const enKeys = Object.keys(enMessages).sort();

    for (const key of EXPECTED_ZIP_KEYS) {
      expect(enKeys).toContain(key);
    }

    for (const locale of locales) {
      const messages = JSON.parse(fs.readFileSync(path.join(localesDir, locale, 'messages.json'), 'utf8'));
      const keys = Object.keys(messages).sort();
      expect(keys, `Locale ${locale} keys mismatch`).toEqual(enKeys);
      for (const key of EXPECTED_ZIP_KEYS) {
        expect(messages[key]?.message?.trim().length, `${locale}.${key} is empty`).toBeGreaterThan(0);
      }
    }
  });
});

describe('popup twitterZipMode selector', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('initializes from storage, saves on selection change, and resets to over4', async () => {
    const html = fs.readFileSync(path.resolve(process.cwd(), 'popup.html'), 'utf8');
    document.open();
    document.write(html);
    document.close();

    const syncStore = { twitterZipMode: 'multi' };
    const setMock = vi.fn((items, cb) => {
      Object.assign(syncStore, items);
      if (cb) cb();
    });
    vi.stubGlobal('chrome', {
      storage: {
        sync: {
          get: vi.fn((keys, cb) => {
            if (cb) { cb(syncStore); return; }
            return Promise.resolve(syncStore);
          }),
          set: setMock
        },
        local: {
          get: vi.fn((keys, cb) => {
            if (cb) { cb({ errorLogs: [] }); return; }
            return Promise.resolve({ errorLogs: [] });
          }),
          set: vi.fn((items, cb) => { if (cb) cb(); return Promise.resolve(); })
        }
      },
      i18n: {
        getMessage: vi.fn(() => ''),
        getUILanguage: vi.fn(() => 'en')
      },
      runtime: {
        getManifest: vi.fn(() => ({ version: '1.4.2' }))
      }
    });

    await import('../src/popup.js');
    await vi.runAllTimersAsync();

    const multiBtn = document.querySelector('#twitterZipMode [data-value="multi"]');
    const over4Btn = document.querySelector('#twitterZipMode [data-value="over4"]');
    const offBtn = document.querySelector('#twitterZipMode [data-value="off"]');

    expect(multiBtn.classList.contains('selected')).toBe(true);
    expect(multiBtn.getAttribute('aria-checked')).toBe('true');

    offBtn.click();
    expect(offBtn.classList.contains('selected')).toBe(true);
    expect(setMock).toHaveBeenCalledWith({ twitterZipMode: 'off' });
    expect(syncStore.twitterZipMode).toBe('off');

    document.getElementById('resetButton').click();
    await vi.advanceTimersByTimeAsync(250);
    expect(over4Btn.classList.contains('selected')).toBe(true);
    expect(syncStore.twitterZipMode).toBe('over4');
  });
});
