import { readFile, stat } from 'node:fs/promises';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const ZIP64_SENTINEL_16 = 0xffff;
const ZIP64_SENTINEL_32 = 0xffffffff;
const DATA_DESCRIPTOR_FLAG = 0x0008;
const UNIX_SYMLINK_TYPE = 0xa000;
const DOS_DIRECTORY_FLAG = 0x10;
const MAX_COMMENT_BYTES = 0xffff;

export const ZIP_LIMITS = Object.freeze({
  maxInputBytes: 64 * 1024 * 1024,
  maxCentralDirectoryBytes: 8 * 1024 * 1024,
  maxEntries: 10_000,
  maxEntryNameBytes: 4096,
  maxEntryUncompressedBytes: 64 * 1024 * 1024,
  maxTotalCompressedBytes: 64 * 1024 * 1024,
  maxTotalUncompressedBytes: 256 * 1024 * 1024,
  maxExpansionRatio: 1000,
  maxSummaryEntries: 128,
});

export class ZipAnalysisError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ZipAnalysisError';
    this.code = code;
    this.details = details;
  }
}

function reject(code, message, details) {
  throw new ZipAnalysisError(code, message, details);
}

function limitsFor(options) {
  const limits = { ...ZIP_LIMITS, ...(options?.limits ?? {}) };
  for (const key of Object.keys(ZIP_LIMITS)) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] < 0) {
      reject('INVALID_LIMIT', `invalid ZIP limit ${key}`);
    }
  }
  return limits;
}

function assertRange(buffer, offset, length, code, message) {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > buffer.length) {
    reject(code, message);
  }
}

function readU16(buffer, offset) {
  return buffer.readUInt16LE(offset);
}

function readU32(buffer, offset) {
  return buffer.readUInt32LE(offset);
}

function decodeName(bytes, utf8) {
  if (utf8) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      reject('INVALID_FILENAME_ENCODING', 'ZIP filename is not valid UTF-8');
    }
  }
  return Buffer.from(bytes).toString('latin1');
}

function validateName(name, nameBytes, limits) {
  if (!nameBytes.length || nameBytes.length > limits.maxEntryNameBytes || !name || name.includes('\0')) {
    reject('UNSAFE_ENTRY_PATH', 'ZIP entry has an invalid filename');
  }
  if (name.includes('\\') || name.startsWith('/') || name.startsWith('//') || /^[A-Za-z]:/.test(name)) {
    reject('UNSAFE_ENTRY_PATH', `ZIP entry path is unsafe: ${name.slice(0, 120)}`);
  }
  const parts = name.split('/');
  if (parts.some(part => part === '..' || part === '.')) {
    reject('UNSAFE_ENTRY_PATH', `ZIP entry path is unsafe: ${name.slice(0, 120)}`);
  }
}

function findEndRecord(buffer) {
  if (buffer.length < 22) reject('MALFORMED_CENTRAL_DIRECTORY', 'ZIP end-of-central-directory record is missing or malformed');
  const first = Math.max(0, buffer.length - (22 + MAX_COMMENT_BYTES));
  for (let offset = buffer.length - 22; offset >= first; offset--) {
    if (readU32(buffer, offset) !== EOCD_SIGNATURE) continue;
    const commentLength = readU16(buffer, offset + 20);
    if (offset + 22 + commentLength === buffer.length) return offset;
  }
  reject('MALFORMED_CENTRAL_DIRECTORY', 'ZIP end-of-central-directory record is missing or malformed');
}

function rejectZip64(value, field) {
  if (value === ZIP64_SENTINEL_16 || value === ZIP64_SENTINEL_32) {
    reject('ZIP64_UNSUPPORTED', `ZIP64 ${field} is not supported by bounded analyzer`);
  }
}

function isSymlink(versionMadeBy, externalAttributes) {
  const platform = versionMadeBy >>> 8;
  const unixMode = externalAttributes >>> 16;
  return (platform === 3 && (unixMode & 0xf000) === UNIX_SYMLINK_TYPE) || (unixMode & 0xf000) === UNIX_SYMLINK_TYPE;
}

function validateRatio(compressedSize, uncompressedSize, limits) {
  if (uncompressedSize === 0) return;
  if (compressedSize === 0 || uncompressedSize / compressedSize > limits.maxExpansionRatio) {
    reject('EXPANSION_LIMIT_EXCEEDED', 'ZIP entry expansion ratio exceeds the configured limit');
  }
}

function parseCentralDirectory(buffer, eocdOffset, limits) {
  const disk = readU16(buffer, eocdOffset + 4);
  const centralDisk = readU16(buffer, eocdOffset + 6);
  const entriesOnDisk = readU16(buffer, eocdOffset + 8);
  const entryCount = readU16(buffer, eocdOffset + 10);
  const centralSize = readU32(buffer, eocdOffset + 12);
  const centralOffset = readU32(buffer, eocdOffset + 16);

  rejectZip64(entriesOnDisk, 'entry count');
  rejectZip64(entryCount, 'entry count');
  rejectZip64(centralSize, 'directory size');
  rejectZip64(centralOffset, 'directory offset');
  if (disk !== 0 || centralDisk !== 0 || entriesOnDisk !== entryCount) {
    reject('MULTI_DISK_UNSUPPORTED', 'multi-disk ZIP archives are not supported');
  }
  if (entryCount > limits.maxEntries) reject('ENTRY_LIMIT_EXCEEDED', 'ZIP entry count exceeds the configured limit');
  if (centralSize > limits.maxCentralDirectoryBytes) reject('CENTRAL_DIRECTORY_LIMIT_EXCEEDED', 'ZIP central directory exceeds the configured limit');
  if (centralOffset + centralSize !== eocdOffset) reject('MALFORMED_CENTRAL_DIRECTORY', 'ZIP central directory range is inconsistent');
  assertRange(buffer, centralOffset, centralSize, 'MALFORMED_CENTRAL_DIRECTORY', 'ZIP central directory is outside the file');

  const entries = [];
  const dataRanges = [];
  let offset = centralOffset;
  let totalCompressed = 0;
  let totalUncompressed = 0;
  let fileCount = 0;
  let directoryCount = 0;

  for (let index = 0; index < entryCount; index++) {
    assertRange(buffer, offset, 46, 'MALFORMED_CENTRAL_DIRECTORY', 'ZIP central directory entry is truncated');
    if (readU32(buffer, offset) !== CENTRAL_SIGNATURE) {
      reject('MALFORMED_CENTRAL_DIRECTORY', 'ZIP central directory entry signature is invalid');
    }
    const versionMadeBy = readU16(buffer, offset + 4);
    const flags = readU16(buffer, offset + 8);
    const compressionMethod = readU16(buffer, offset + 10);
    const crc32 = readU32(buffer, offset + 16);
    const compressedSize = readU32(buffer, offset + 20);
    const uncompressedSize = readU32(buffer, offset + 24);
    const nameLength = readU16(buffer, offset + 28);
    const extraLength = readU16(buffer, offset + 30);
    const commentLength = readU16(buffer, offset + 32);
    const diskStart = readU16(buffer, offset + 34);
    const externalAttributes = readU32(buffer, offset + 38);
    const localOffset = readU32(buffer, offset + 42);
    rejectZip64(compressedSize, 'entry size');
    rejectZip64(uncompressedSize, 'entry size');
    rejectZip64(localOffset, 'local header offset');
    if (diskStart !== 0 || nameLength > limits.maxEntryNameBytes) {
      reject('MALFORMED_CENTRAL_DIRECTORY', 'ZIP entry metadata is outside supported bounds');
    }
    const recordLength = 46 + nameLength + extraLength + commentLength;
    assertRange(buffer, offset, recordLength, 'MALFORMED_CENTRAL_DIRECTORY', 'ZIP central directory entry is truncated');
    if (offset + recordLength > centralOffset + centralSize) {
      reject('MALFORMED_CENTRAL_DIRECTORY', 'ZIP central directory entry exceeds its declared size');
    }

    const rawName = buffer.subarray(offset + 46, offset + 46 + nameLength);
    const name = decodeName(rawName, Boolean(flags & 0x0800));
    validateName(name, rawName, limits);
    if (isSymlink(versionMadeBy, externalAttributes)) reject('UNSAFE_ENTRY_TYPE', `ZIP entry is a symbolic link: ${name.slice(0, 120)}`);
    validateRatio(compressedSize, uncompressedSize, limits);
    if (uncompressedSize > limits.maxEntryUncompressedBytes) reject('SIZE_LIMIT_EXCEEDED', 'ZIP entry size exceeds the configured limit');
    totalCompressed += compressedSize;
    totalUncompressed += uncompressedSize;
    if (totalCompressed > limits.maxTotalCompressedBytes) reject('SIZE_LIMIT_EXCEEDED', 'ZIP compressed size exceeds the configured limit');
    if (totalUncompressed > limits.maxTotalUncompressedBytes) reject('SIZE_LIMIT_EXCEEDED', 'ZIP uncompressed size exceeds the configured limit');

    assertRange(buffer, localOffset, 30, 'MALFORMED_LOCAL_HEADER', 'ZIP local header is truncated');
    if (readU32(buffer, localOffset) !== LOCAL_SIGNATURE) reject('MALFORMED_LOCAL_HEADER', 'ZIP local header signature is invalid');
    const localFlags = readU16(buffer, localOffset + 6);
    const localMethod = readU16(buffer, localOffset + 8);
    const localCrc32 = readU32(buffer, localOffset + 14);
    const localCompressedSize = readU32(buffer, localOffset + 18);
    const localUncompressedSize = readU32(buffer, localOffset + 22);
    const localNameLength = readU16(buffer, localOffset + 26);
    const localExtraLength = readU16(buffer, localOffset + 28);
    const localDataOffset = localOffset + 30 + localNameLength + localExtraLength;
    assertRange(buffer, localOffset, 30 + localNameLength + localExtraLength, 'MALFORMED_LOCAL_HEADER', 'ZIP local header fields are truncated');
    if (localOffset >= centralOffset || localDataOffset > centralOffset || localFlags !== flags || localMethod !== compressionMethod) {
      reject('MALFORMED_LOCAL_HEADER', 'ZIP local and central entry metadata contradict');
    }
    const localName = buffer.subarray(localOffset + 30, localOffset + 30 + localNameLength);
    if (!Buffer.from(localName).equals(rawName)) reject('MALFORMED_LOCAL_HEADER', 'ZIP local and central filenames contradict');
    const hasDataDescriptor = Boolean(flags & DATA_DESCRIPTOR_FLAG);
    if ((localCrc32 && localCrc32 !== crc32) || (localCompressedSize && localCompressedSize !== compressedSize) || (localUncompressedSize && localUncompressedSize !== uncompressedSize)) {
      reject('CONTRADICTORY_ENTRY_METADATA', 'ZIP local and central sizes or CRC contradict');
    }
    if (!hasDataDescriptor && (localCrc32 !== crc32 || localCompressedSize !== compressedSize || localUncompressedSize !== uncompressedSize)) {
      reject('CONTRADICTORY_ENTRY_METADATA', 'ZIP local and central sizes or CRC contradict');
    }
    const dataEnd = localDataOffset + compressedSize;
    assertRange(buffer, localDataOffset, compressedSize, 'MALFORMED_ENTRY_DATA', 'ZIP entry data is outside the file');
    if (dataEnd > centralOffset) reject('MALFORMED_ENTRY_DATA', 'ZIP entry data overlaps central directory');
    dataRanges.push([localDataOffset, dataEnd]);

    const directory = name.endsWith('/') || Boolean(externalAttributes & DOS_DIRECTORY_FLAG);
    if (directory) directoryCount++;
    else fileCount++;
    entries.push({
      name,
      type: directory ? 'directory' : 'file',
      compression_method: compressionMethod,
      compressed_size: compressedSize,
      uncompressed_size: uncompressedSize,
      crc32: crc32.toString(16).padStart(8, '0'),
    });
    offset += recordLength;
  }
  if (offset !== centralOffset + centralSize) reject('MALFORMED_CENTRAL_DIRECTORY', 'ZIP central directory has trailing or missing records');

  dataRanges.sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  for (let index = 1; index < dataRanges.length; index++) {
    if (dataRanges[index][0] < dataRanges[index - 1][1]) reject('OVERLAPPING_ENTRY_DATA', 'ZIP entries overlap in the archive');
  }
  return { entries, entryCount, fileCount, directoryCount, totalCompressed, totalUncompressed, centralOffset, centralSize };
}

export function analyzeZip(buffer, options = {}) {
  if (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) reject('INVALID_INPUT', 'ZIP input must be bytes');
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const limits = limitsFor(options);
  if (bytes.length === 0) reject('EMPTY_ARCHIVE', 'ZIP input is empty');
  if (bytes.length > limits.maxInputBytes) reject('INPUT_TOO_LARGE', 'ZIP input exceeds the configured limit');
  const eocdOffset = findEndRecord(bytes);
  const parsed = parseCentralDirectory(bytes, eocdOffset, limits);
  const expansionRatio = parsed.totalCompressed === 0 ? (parsed.totalUncompressed ? Infinity : 1) : parsed.totalUncompressed / parsed.totalCompressed;
  if (expansionRatio > limits.maxExpansionRatio) reject('EXPANSION_LIMIT_EXCEEDED', 'ZIP expansion ratio exceeds the configured limit');
  const maxSummaryEntries = Math.min(limits.maxSummaryEntries, parsed.entries.length);
  return {
    schema_version: '1.0',
    format: 'zip',
    file_size_bytes: bytes.length,
    central_directory: { offset: parsed.centralOffset, size: parsed.centralSize },
    entry_count: parsed.entryCount,
    file_count: parsed.fileCount,
    directory_count: parsed.directoryCount,
    total_compressed_bytes: parsed.totalCompressed,
    total_uncompressed_bytes: parsed.totalUncompressed,
    expansion_ratio: Number.isFinite(expansionRatio) ? Number(expansionRatio.toFixed(3)) : null,
    entries: parsed.entries.slice(0, maxSummaryEntries),
    entries_truncated: parsed.entries.length > maxSummaryEntries,
  };
}

export async function analyzeZipFile(file, options = {}) {
  let info;
  try {
    info = await stat(file);
  } catch (error) {
    throw new ZipAnalysisError('ZIP_READ_FAILED', `cannot read ZIP file: ${error.message}`);
  }
  if (!info.isFile()) throw new ZipAnalysisError('ZIP_READ_FAILED', 'ZIP input is not a regular file');
  const limits = limitsFor(options);
  if (info.size > limits.maxInputBytes) throw new ZipAnalysisError('INPUT_TOO_LARGE', 'ZIP input exceeds the configured limit');
  let bytes;
  try {
    bytes = await readFile(file);
  } catch (error) {
    throw new ZipAnalysisError('ZIP_READ_FAILED', `cannot read ZIP file: ${error.message}`);
  }
  return analyzeZip(bytes, options);
}

export const analyzeZipBuffer = analyzeZip;
