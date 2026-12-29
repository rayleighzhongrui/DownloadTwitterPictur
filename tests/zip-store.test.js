import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { crc32, sanitizeEntryName, createZipStore, bytesToBase64 } from '../src/utils/zip-store.js';

const encoder = new TextEncoder();

describe('zip-store', () => {
  it('computes standard IEEE 802.3 CRC32 vectors', () => {
    expect(crc32(new Uint8Array(0))).toBe(0x00000000);
    expect(crc32(encoder.encode('123456789'))).toBe(0xcbf43926);
  });

  it('sanitizes Zip-Slip and illegal filenames down to a safe flat basename', () => {
    expect(sanitizeEntryName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeEntryName('C:\\Users\\test\\..\\photo.jpg')).toBe('photo.jpg');
    expect(sanitizeEntryName('sub/dir/bad\0name?.png')).toBe('badname_.png');
    expect(sanitizeEntryName('../..', 'fallback.jpg')).toBe('fallback.jpg');
    expect(sanitizeEntryName('  ...leading_and_trailing...  ')).toBe('leading_and_trailing');
    expect(sanitizeEntryName('a..b.jpg')).toBe('a_b.jpg');
  });

  it('builds a valid multi-file ZIP STORE with UTF-8 flag, deduped names, and passes unzip -t', () => {
    const entries = [
      { name: '../../dir/示例_p01.jpg', data: encoder.encode('fake-jpeg-data-1') },
      { name: '示例_p01.jpg', data: encoder.encode('fake-jpeg-data-2') },
      { name: 'folder\\IMG.JPG', data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]) },
      { name: 'img.jpg', data: encoder.encode('case-insensitive-dup') }
    ];
    const zipBytes = createZipStore(entries, { date: new Date(2026, 11, 29, 10, 30, 0) });

    // Local file header signature & flags
    const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    expect(view.getUint16(6, true)).toBe(0x0800); // UTF-8 bit 11
    expect(view.getUint16(8, true)).toBe(0);      // STORE method

    // Verify with system unzip tool
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtp-zip-test-'));
    const zipPath = path.join(tmpDir, 'test.zip');
    try {
      fs.writeFileSync(zipPath, zipBytes);
      const testOutput = execFileSync('unzip', ['-t', zipPath], { encoding: 'utf8' });
      expect(testOutput).toContain('No errors detected');

      const listOutput = execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' });
      const names = listOutput.trim().split('\n');
      expect(names).toHaveLength(4);
      expect(names.some(n => n.includes('/') || n.includes('\\') || n.includes('..'))).toBe(false);
      expect(names[1]).toMatch(/_1\.jpg$/);
      expect(names[3]).toMatch(/_1\.jpg$/);
      expect(new Set(names.map(n => n.toLowerCase())).size).toBe(4);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('produces a valid empty ZIP archive when given zero entries', () => {
    const zipBytes = createZipStore([]);
    expect(zipBytes.byteLength).toBe(22);
    const view = new DataView(zipBytes.buffer);
    expect(view.getUint32(0, true)).toBe(0x06054b50);
  });

  it('encodes buffers across the 32766-byte chunk boundary accurately with bytesToBase64', () => {
    for (const size of [0, 1, 32765, 32766, 32767, 65533, 100000]) {
      const buf = new Uint8Array(size);
      for (let i = 0; i < buf.length; i += 1) {
        buf[i] = (i * 31 + 7) & 0xff;
      }
      const encoded = bytesToBase64(buf);
      expect(encoded).toBe(Buffer.from(buf).toString('base64'));
      expect(Buffer.from(encoded, 'base64').equals(Buffer.from(buf))).toBe(true);
    }
  });

  it('truncates long CJK and 4-byte emoji filenames safely to <=255 UTF-8 bytes without lone surrogates', () => {
    const longCjk = `${'漢'.repeat(95)}.jpg`;
    const longEmoji = `${'🎨'.repeat(70)}.png`;
    const zipBytes = createZipStore([
      { name: longCjk, data: encoder.encode('cjk-1') },
      { name: longCjk, data: encoder.encode('cjk-2') },
      { name: longEmoji, data: encoder.encode('emoji-1') },
      { name: longEmoji, data: encoder.encode('emoji-2') }
    ], { date: new Date(2026, 11, 29, 10, 30, 0) });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtp-zip-utf8-'));
    const zipPath = path.join(tmpDir, 'utf8.zip');
    try {
      fs.writeFileSync(zipPath, zipBytes);
      const testOutput = execFileSync('unzip', ['-t', zipPath], { encoding: 'utf8' });
      expect(testOutput).toContain('No errors detected');

      // Inspect exact central directory / local header entry names directly as UTF-8
      const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
      const decoder = new TextDecoder('utf-8', { fatal: true });
      const parsedNames = [];
      let offset = 0;
      while (view.getUint32(offset, true) === 0x04034b50) {
        const dataLen = view.getUint32(offset + 18, true);
        const nameLen = view.getUint16(offset + 26, true);
        const nameBytes = zipBytes.subarray(offset + 30, offset + 30 + nameLen);
        expect(nameBytes.byteLength).toBeLessThanOrEqual(255);
        const decoded = decoder.decode(nameBytes);
        expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(decoded)).toBe(false);
        parsedNames.push(decoded);
        offset += 30 + nameLen + dataLen;
      }
      expect(parsedNames).toHaveLength(4);
      expect(parsedNames[0].endsWith('.jpg')).toBe(true);
      expect(parsedNames[1].endsWith('_1.jpg')).toBe(true);
      expect(parsedNames[2].endsWith('.png')).toBe(true);
      expect(parsedNames[3].endsWith('_1.png')).toBe(true);
      expect(new Set(parsedNames).size).toBe(4);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('throws RangeError when entry count exceeds ZIP32 limit', () => {
    const tooMany = new Array(0x10000);
    expect(() => createZipStore(tooMany)).toThrow(RangeError);
  });
});
