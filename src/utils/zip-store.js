const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

const UTF8_FLAG = 0x0800;
const STORE_METHOD = 0;
const ZIP_VERSION = 20;
const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const MAX_ENTRY_NAME_BYTES = 255;
const MAX_UINT16 = 0xffff;
const MAX_UINT32 = 0xffffffff;

const textEncoder = new TextEncoder();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function splitNameExt(name) {
  const dot = name.lastIndexOf('.');
  const hasExt = dot > 0;
  return {
    stem: hasExt ? name.slice(0, dot) : name,
    ext: hasExt ? name.slice(dot) : ''
  };
}

function truncateUtf8ByCodePoints(str, maxBytes) {
  if (maxBytes <= 0 || !str) return '';
  let result = '';
  let usedBytes = 0;
  // Iterate by Unicode code point so surrogate pairs (emoji) are never split
  for (const ch of str) {
    const codePoint = ch.codePointAt(0);
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) continue;
    const chBytes = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    if (usedBytes + chBytes > maxBytes) break;
    result += ch;
    usedBytes += chBytes;
  }
  return result;
}

function fitEntryNameBytes(stem, suffixStr, ext, maxBytes = MAX_ENTRY_NAME_BYTES) {
  const suffixBytes = textEncoder.encode(suffixStr).length;
  const safeExt = textEncoder.encode(ext).length <= maxBytes - suffixBytes - 1 ? ext : '';
  const reservedBytes = suffixBytes + textEncoder.encode(safeExt).length;
  const trimmedStem = truncateUtf8ByCodePoints(stem, Math.max(0, maxBytes - reservedBytes));
  return `${trimmedStem}${suffixStr}${safeExt}`;
}

export function sanitizeEntryName(name, fallback = 'file') {
  if (!name || typeof name !== 'string') return fallback;
  // Normalize separators, strip NUL/control chars and Windows drive prefix to block Zip-Slip
  const cleaned = name
    .replace(/[\x00-\x1f]/g, '') // eslint-disable-line no-control-regex
    .replace(/\\/g, '/')
    .replace(/^[A-Za-z]:/, '');
  const segments = cleaned.split('/').filter(seg => seg && seg !== '.' && seg !== '..');
  let base = segments.length > 0 ? segments[segments.length - 1] : '';
  base = base
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/^[.\s]+/, '')
    .replace(/[\s.]+$/, '')
    .replace(/\.\.+/g, '_');
  const { stem, ext } = splitNameExt(base || fallback);
  return fitEntryNameBytes(stem, '', ext) || fallback;
}

function deduplicateName(name, usedLowerNames) {
  const { stem, ext } = splitNameExt(name);
  let candidate = fitEntryNameBytes(stem, '', ext);
  let suffix = 1;

  while (usedLowerNames.has(candidate.toLowerCase())) {
    candidate = fitEntryNameBytes(stem, `_${suffix}`, ext);
    suffix += 1;
  }

  usedLowerNames.add(candidate.toLowerCase());
  return candidate;
}

function toUint8Array(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new TypeError('ZIP entry data must be a Uint8Array, ArrayBuffer, or ArrayBufferView');
}

function toDosDateTime(dateInput) {
  const date = dateInput instanceof Date && !Number.isNaN(dateInput.getTime())
    ? dateInput
    : new Date();
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);

  return {
    dosTime: ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f),
    dosDate: (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f)
  };
}

export function createZipStore(entries = [], { date } = {}) {
  if (entries.length > MAX_UINT16) {
    throw new RangeError(`ZIP32 supports at most ${MAX_UINT16} entries (got ${entries.length})`);
  }

  const usedNames = new Set();
  const records = [];
  let localTotalSize = 0;
  let centralTotalSize = 0;
  const fallbackDate = date || new Date();

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const safeBase = sanitizeEntryName(entry?.name, `file_${i + 1}`);
    const uniqueName = deduplicateName(safeBase, usedNames);
    const nameBytes = textEncoder.encode(uniqueName);
    if (nameBytes.length > MAX_UINT16) {
      throw new RangeError(`ZIP32 entry name exceeds ${MAX_UINT16} bytes (got ${nameBytes.length})`);
    }
    const dataBytes = toUint8Array(entry.data);
    const checksum = crc32(dataBytes);
    const { dosTime, dosDate } = toDosDateTime(entry.date || fallbackDate);

    records.push({
      nameBytes,
      dataBytes,
      checksum,
      dosTime,
      dosDate,
      localHeaderOffset: localTotalSize
    });

    localTotalSize += 30 + nameBytes.length + dataBytes.length;
    centralTotalSize += 46 + nameBytes.length;
  }

  const totalSize = localTotalSize + centralTotalSize + 22;
  if (totalSize > MAX_UINT32) {
    throw new RangeError(`ZIP32 archive exceeds ${MAX_UINT32} bytes (got ${totalSize})`);
  }

  const output = new Uint8Array(totalSize);
  const view = new DataView(output.buffer);

  let offset = 0;
  for (const rec of records) {
    view.setUint32(offset, LOCAL_FILE_HEADER_SIG, true);
    view.setUint16(offset + 4, ZIP_VERSION, true);
    view.setUint16(offset + 6, UTF8_FLAG, true);
    view.setUint16(offset + 8, STORE_METHOD, true);
    view.setUint16(offset + 10, rec.dosTime, true);
    view.setUint16(offset + 12, rec.dosDate, true);
    view.setUint32(offset + 14, rec.checksum, true);
    view.setUint32(offset + 18, rec.dataBytes.length, true);
    view.setUint32(offset + 22, rec.dataBytes.length, true);
    view.setUint16(offset + 26, rec.nameBytes.length, true);
    view.setUint16(offset + 28, 0, true);
    offset += 30;

    output.set(rec.nameBytes, offset);
    offset += rec.nameBytes.length;

    output.set(rec.dataBytes, offset);
    offset += rec.dataBytes.length;
  }

  const centralDirOffset = offset;
  for (const rec of records) {
    view.setUint32(offset, CENTRAL_DIR_HEADER_SIG, true);
    view.setUint16(offset + 4, ZIP_VERSION, true);
    view.setUint16(offset + 6, ZIP_VERSION, true);
    view.setUint16(offset + 8, UTF8_FLAG, true);
    view.setUint16(offset + 10, STORE_METHOD, true);
    view.setUint16(offset + 12, rec.dosTime, true);
    view.setUint16(offset + 14, rec.dosDate, true);
    view.setUint32(offset + 16, rec.checksum, true);
    view.setUint32(offset + 20, rec.dataBytes.length, true);
    view.setUint32(offset + 24, rec.dataBytes.length, true);
    view.setUint16(offset + 28, rec.nameBytes.length, true);
    view.setUint16(offset + 30, 0, true);
    view.setUint16(offset + 32, 0, true);
    view.setUint16(offset + 34, 0, true);
    view.setUint16(offset + 36, 0, true);
    view.setUint32(offset + 38, 0, true);
    view.setUint32(offset + 42, rec.localHeaderOffset, true);
    offset += 46;

    output.set(rec.nameBytes, offset);
    offset += rec.nameBytes.length;
  }

  view.setUint32(offset, EOCD_SIG, true);
  view.setUint16(offset + 4, 0, true);
  view.setUint16(offset + 6, 0, true);
  view.setUint16(offset + 8, records.length, true);
  view.setUint16(offset + 10, records.length, true);
  view.setUint32(offset + 12, centralTotalSize, true);
  view.setUint32(offset + 16, centralDirOffset, true);
  view.setUint16(offset + 20, 0, true);

  return output;
}

export function bytesToBase64(bytes) {
  const parts = [];
  // Must be a multiple of 3 so intermediate chunks never emit '=' padding
  const chunkSize = 32766;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + chunkSize))));
  }
  return parts.join('');
}
