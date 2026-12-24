'use strict';
/**
 * Low-level Electron ASAR header, tree, integrity, atomic copy, append, and verification helpers.
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { escapeRegExp } = require('../utils');

const CHUNK = 4 * 1024 * 1024;

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function integrityOf(buf) {
  const blockSize = CHUNK;
  const blocks = [];
  for (let off = 0; off < buf.length; off += blockSize) {
    blocks.push(sha256(buf.subarray(off, Math.min(buf.length, off + blockSize))));
  }
  return {
    algorithm: 'SHA256',
    hash: sha256(buf),
    blockSize,
    blocks,
  };
}

function readUInt32LE(buf, off) {
  return buf.readUInt32LE(off);
}

function align4(n) {
  return (n + 3) & ~3;
}

/**
 * Electron ASAR 标准 16 字节双 Pickle 头：
 *   u32[0]=4
 *   u32[1]=headerPickleTotal (= 4 + headerPicklePayload = 8 + alignedJsonLen)
 *   u32[2]=headerPicklePayload (= 4 + alignedJsonLen)
 *   u32[3]=jsonByteLen
 *   @16: jsonBytes + 0x00 对齐 4
 *   dataOffset = 8 + u32[1] === 16 + alignedJsonLen
 */
function parseAsarHeader(fdOrBuf) {
  const read = (off, len) => {
    if (Buffer.isBuffer(fdOrBuf)) return fdOrBuf.subarray(off, off + len);
    const out = Buffer.alloc(len);
    fs.readSync(fdOrBuf, out, 0, len, off);
    return out;
  };
  const head = read(0, 16);
  const sizePicklePayload = readUInt32LE(head, 0);
  const headerPickleTotal = readUInt32LE(head, 4);
  const headerPicklePayload = readUInt32LE(head, 8);
  const jsonSize = readUInt32LE(head, 12);
  if (sizePicklePayload !== 4) {
    throw new Error('invalid asar size-pickle payload: ' + sizePicklePayload);
  }
  if (!Number.isFinite(headerPickleTotal) || headerPickleTotal < 8 || headerPickleTotal > 64 * 1024 * 1024) {
    throw new Error('invalid asar headerPickleTotal: ' + headerPickleTotal);
  }
  if (headerPicklePayload !== headerPickleTotal - 4) {
    throw new Error('invalid asar headerPicklePayload: ' + headerPicklePayload);
  }
  if (!Number.isFinite(jsonSize) || jsonSize <= 0 || jsonSize > headerPicklePayload - 4) {
    throw new Error('invalid asar json size: ' + jsonSize);
  }
  const alignedJsonLen = align4(jsonSize);
  if (headerPicklePayload !== 4 + alignedJsonLen) {
    throw new Error('invalid asar aligned json payload: ' + headerPicklePayload);
  }
  const jsonBytes = read(16, jsonSize);
  const headerJson = jsonBytes.toString('utf8');
  const headerObj = JSON.parse(headerJson);
  const dataOffset = 8 + headerPickleTotal;
  if (dataOffset !== 16 + alignedJsonLen) {
    throw new Error('invalid asar dataOffset: ' + dataOffset);
  }
  return {
    headerPickleTotal,
    headerPicklePayload,
    headerPickleSize: headerPickleTotal,
    jsonSize,
    alignedJsonLen,
    headerJson,
    headerObj,
    dataOffset,
  };
}

function walkFiles(node, prefix, out) {
  if (!node || typeof node !== 'object') return;
  const files = node.files;
  if (!files || typeof files !== 'object') return;
  for (const name of Object.keys(files)) {
    const child = files[name];
    const p = prefix ? `${prefix}/${name}` : name;
    if (child && child.files) walkFiles(child, p, out);
    else out.push({ path: p, node: child });
  }
}

function getNodeByPath(root, relPath) {
  const parts = String(relPath).replace(/\\/g, '/').split('/').filter(Boolean);
  let cur = root;
  for (const part of parts) {
    if (!cur || !cur.files || !cur.files[part]) return null;
    cur = cur.files[part];
  }
  return cur;
}

function ensureDirNode(root, relDir) {
  const parts = String(relDir).replace(/\\/g, '/').split('/').filter(Boolean);
  let cur = root;
  for (const part of parts) {
    if (!cur.files) cur.files = {};
    if (!cur.files[part]) cur.files[part] = { files: {} };
    if (!cur.files[part].files) cur.files[part].files = {};
    cur = cur.files[part];
  }
  return cur;
}

function buildHeaderBuffer(headerObj) {
  const json = Buffer.from(JSON.stringify(headerObj), 'utf8');
  const jsonByteLen = json.length;
  const alignedJsonLen = align4(jsonByteLen);
  const headerPicklePayload = 4 + alignedJsonLen;
  const headerPickleTotal = 4 + headerPicklePayload; // === 8 + alignedJsonLen
  const out = Buffer.alloc(16 + alignedJsonLen); // 末尾对齐区已清零
  out.writeUInt32LE(4, 0);
  out.writeUInt32LE(headerPickleTotal, 4);
  out.writeUInt32LE(headerPicklePayload, 8);
  out.writeUInt32LE(jsonByteLen, 12);
  json.copy(out, 16);
  return out;
}

async function copyFileChunked(src, dest) {
  // 先写入同目录带随机后缀的 .tmp 再原子 rename，避免并发冲突或异常中断留下半截 .orig 备份
  const tmpPath = `${dest}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fsp.copyFile(src, tmpPath);
    await fsp.rename(tmpPath, dest);
  } catch (err) {
    try { await fsp.unlink(tmpPath); } catch { /* ignore cleanup error */ }
    throw err;
  }
}

function isLockedError(err) {
  const msg = String(err && err.message ? err.message : err);
  return /EPERM|EBUSY|EACCES|locked|busy/i.test(msg);
}

/** 清理同名历史失败残留的 app.asar.<pid>.tmp 临时文件。 */
function cleanupStaleAsarTmps(asarPath, maxAgeMs = 10 * 60 * 1000) {
  let removed = 0;
  try {
    if (!asarPath) return 0;
    const dir = path.dirname(asarPath);
    const base = path.basename(asarPath);
    if (!dir || !base || !fs.existsSync(dir)) return 0;
    const pat = new RegExp(`^${escapeRegExp(base)}(?:\\.\\d+(?:\\.\\d+\\.[0-9a-f]{8})?)?\\.tmp$`, 'i');
    const now = Date.now();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !pat.test(entry.name)) continue;
      const full = path.join(dir, entry.name);
      try {
        const st = fs.statSync(full);
        if (maxAgeMs <= 0 || (now - st.mtimeMs) >= maxAgeMs) {
          fs.unlinkSync(full);
          removed++;
        }
      } catch { /* ignore busy/missing tmp */ }
    }
  } catch { /* ignore */ }
  return removed;
}

function readEntryUtf8(fd, parsed, relPath) {
  const node = getNodeByPath(parsed.headerObj, relPath);
  if (!node || node.offset == null) return null;
  const size = Number(node.size);
  if (!Number.isFinite(size) || size < 0) return null;
  const buf = Buffer.alloc(size);
  fs.readSync(fd, buf, 0, size, parsed.dataOffset + Number(node.offset));
  return buf.toString('utf8');
}

function computeMaxPayloadEnd(headerObj, sourceAsar, dataOffset) {
  const all = [];
  walkFiles(headerObj, '', all);
  let computedMaxEnd = 0;
  for (const ent of all) {
    const n = ent.node;
    if (!n || n.unpacked || n.offset == null) continue;
    const end = Number(n.offset) + Number(n.size || 0);
    if (end > computedMaxEnd) computedMaxEnd = end;
  }
  // 保底：旧数据区一字节不漏（含填充）
  const sourceBodyLen = Math.max(0, fs.statSync(sourceAsar).size - dataOffset);
  return Math.max(computedMaxEnd, sourceBodyLen);
}

async function writeAndVerifyPatchedAsar({ sourceAsar, destAsar, parsed, headerObj, maxEnd, appendBuffers, verifyFn, onRenamed }) {
  const headerBuf = buildHeaderBuffer(headerObj);
  const tmp = `${destAsar}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    const outFd = fs.openSync(tmp, 'w');
    try {
      let writePos = 0;
      const writeAt = (buf) => {
        fs.writeSync(outFd, buf, 0, buf.length, writePos);
        writePos += buf.length;
      };
      writeAt(headerBuf);
      // Copy old data body (payload offsets are relative to data start)
      const inFd = fs.openSync(sourceAsar, 'r');
      try {
        let remaining = maxEnd;
        let readPos = parsed.dataOffset;
        const chunk = Buffer.alloc(CHUNK);
        while (remaining > 0) {
          const n = Math.min(CHUNK, remaining);
          const got = fs.readSync(inFd, chunk, 0, n, readPos);
          if (got <= 0) break;
          fs.writeSync(outFd, chunk, 0, got, writePos);
          writePos += got;
          readPos += got;
          remaining -= got;
        }
      } finally {
        fs.closeSync(inFd);
      }
      for (const buf of appendBuffers) {
        if (buf) writeAt(buf);
      }
    } finally {
      fs.closeSync(outFd);
    }

    const verifyFd = fs.openSync(tmp, 'r');
    try {
      const v = parseAsarHeader(verifyFd);
      if (typeof verifyFn === 'function') {
        verifyFn(verifyFd, v);
      }
      const pkg = getNodeByPath(v.headerObj, 'package.json');
      if (pkg && pkg.offset != null) {
        const pb = Buffer.alloc(Number(pkg.size));
        fs.readSync(verifyFd, pb, 0, pb.length, v.dataOffset + Number(pkg.offset));
        JSON.parse(pb.toString('utf8'));
      }
    } finally {
      fs.closeSync(verifyFd);
    }

    await fsp.rename(tmp, destAsar);
    if (typeof onRenamed === 'function') onRenamed();
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

module.exports = {
  CHUNK,
  sha256,
  integrityOf,
  readUInt32LE,
  align4,
  parseAsarHeader,
  walkFiles,
  getNodeByPath,
  ensureDirNode,
  buildHeaderBuffer,
  readEntryUtf8,
  copyFileChunked,
  isLockedError,
  cleanupStaleAsarTmps,
  computeMaxPayloadEnd,
  writeAndVerifyPatchedAsar,
};
