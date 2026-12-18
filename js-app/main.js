'use strict';

/**
 * PIXhawk Tester JS —— Electron 主进程
 *
 * 设计要点：
 *  - 渲染进程通过 http://127.0.0.1:<port> 加载（localhost 属安全上下文），
 *    这样 ES module、Web Serial、WebUSB 都能直接用，无需打包器。
 *  - Web Serial / WebUSB 的选设备请求由主进程接管：优先自动选 PX4/DFU，
 *    多于一个候选时把列表交给渲染进程弹窗选择（与 Python 版的端口下拉一致）。
 *  - 串口数据全部走渲染进程（Web Serial），主进程不碰串口，避免二次占用。
 */

const { app, BrowserWindow, session, ipcMain, dialog, net, safeStorage } = require('electron');
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { execFile, spawn } = require('node:child_process');

const APP_ROOT = __dirname;
const WEB_ROOT = path.join(APP_ROOT, 'app');
const APP_TITLE = 'ZettaTree PIXhawk 6X 产线检测工具';

let mainWindow = null;
let server = null;
let serverPort = 0;

// 可信公钥清单：只保存经操作员独立核对并确认的 Ed25519 公钥；不保存任何私钥。
const EVIDENCE_TRUST_SCHEMA = 'pixhawk-tester/trusted-keys@1';
function evidenceTrustStorePath() {
  return path.join(app.getPath('userData'), 'evidence-trusted-keys.json');
}
function evidenceKeyFingerprint(keyObject) {
  const der = keyObject.export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(der).digest('hex');
}
function validateEvidenceTrustStore(store) {
  if (!store || store.schema !== EVIDENCE_TRUST_SCHEMA || !Array.isArray(store.keys)) {
    throw new Error('可信公钥清单格式无效；为防止误信任，已拒绝自动重置');
  }
  const seen = new Set();
  const keys = store.keys.map((entry) => {
    if (!entry || typeof entry.fingerprint !== 'string'
      || !['ACTIVE', 'REVOKED'].includes(entry.status)
      || typeof entry.publicKeyPem !== 'string') {
      throw new Error('可信公钥清单包含无效记录；已拒绝使用');
    }
    if (seen.has(entry.fingerprint)) throw new Error('可信公钥清单存在重复指纹；已拒绝使用');
    seen.add(entry.fingerprint);
    if (!entry.publicKeyPem.startsWith('-----BEGIN PUBLIC KEY-----')) {
      throw new Error('可信公钥记录不是 SPKI 公钥；已拒绝使用');
    }
    const key = crypto.createPublicKey(entry.publicKeyPem);
    if (key.asymmetricKeyType !== 'ed25519' || evidenceKeyFingerprint(key) !== entry.fingerprint) {
      throw new Error('可信公钥算法或指纹不匹配；已拒绝使用');
    }
    return {
      fingerprint: entry.fingerprint,
      algorithm: 'Ed25519',
      label: typeof entry.label === 'string' ? entry.label.slice(0, 120) : '未命名公钥',
      status: entry.status,
      publicKeyPem: key.export({ type: 'spki', format: 'pem' }),
      createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : '',
      revokedAt: typeof entry.revokedAt === 'string' ? entry.revokedAt : null,
    };
  });
  return { schema: EVIDENCE_TRUST_SCHEMA, keys };
}
function evidenceTrustMacKeyPath() {
  return path.join(app.getPath('userData'), 'evidence-trust-mac-key.bin');
}
async function evidenceSafeStorageAvailable() {
  try {
    if (!safeStorage || typeof safeStorage.isAsyncEncryptionAvailable !== 'function') return false;
    if (!await safeStorage.isAsyncEncryptionAvailable()) return false;
    if (process.platform === 'linux') {
      const backend = safeStorage.getSelectedStorageBackend?.();
      if (!backend || backend === 'basic_text' || backend === 'unknown') return false;
    }
    return true;
  } catch (_) { return false; }
}
async function decryptEvidenceTrustSecret(keyFile) {
  const encrypted = await fsp.readFile(keyFile, 'utf8');
  const decrypted = await safeStorage.decryptStringAsync(Buffer.from(encrypted, 'base64'));
  if (decrypted.shouldReEncrypt) {
    const rotated = await safeStorage.encryptStringAsync(decrypted.result);
    await atomicWriteEvidenceFile(keyFile, rotated.toString('base64'));
  }
  return decrypted.result;
}
async function atomicWriteEvidenceFile(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const temp = file + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
  try {
    await fsp.writeFile(temp, data, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await fsp.rename(temp, file);
  } catch (err) {
    try { await fsp.unlink(temp); } catch (_) {}
    throw err;
  }
}
function evidenceTrustMac(store, secret) {
  return crypto.createHmac('sha256', secret).update(JSON.stringify(store), 'utf8').digest('hex');
}
async function readEvidenceTrustStore() {
  const file = evidenceTrustStorePath();
  const keyFile = evidenceTrustMacKeyPath();
  let raw;
  try { raw = await fsp.readFile(file, 'utf8'); }
  catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
    try { await fsp.access(keyFile); }
    catch (keyErr) { if (keyErr && keyErr.code === 'ENOENT') return { schema: EVIDENCE_TRUST_SCHEMA, keys: [] }; }
    throw new Error('可信公钥清单缺失但完整性密钥仍存在；拒绝自动重建');
  }
  let encryptedSecret;
  try { encryptedSecret = await fsp.readFile(keyFile, 'utf8'); }
  catch (_) { throw new Error('可信公钥完整性密钥缺失；拒绝使用或重置清单'); }
  if (!await evidenceSafeStorageAvailable()) throw new Error('系统安全存储不可用或 Linux 使用不安全的 basic_text 后端，无法验证可信公钥清单完整性');
  const decrypted = await safeStorage.decryptStringAsync(Buffer.from(encryptedSecret, 'base64'));
  const secret = decrypted.result;
  if (decrypted.shouldReEncrypt) {
    const rotated = await safeStorage.encryptStringAsync(secret);
    await atomicWriteEvidenceFile(keyFile, rotated.toString('base64'));
  }
  const envelope = JSON.parse(raw);
  const store = validateEvidenceTrustStore(envelope && envelope.store);
  if (!envelope.integrity || envelope.integrity.algorithm !== 'HMAC-SHA256' || typeof envelope.integrity.mac !== 'string' || !/^[a-f0-9]{64}$/.test(envelope.integrity.mac)) {
    throw new Error('可信公钥清单完整性元数据无效');
  }
  const expected = Buffer.from(evidenceTrustMac(store, secret), 'hex');
  const actual = Buffer.from(envelope.integrity.mac, 'hex');
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) throw new Error('可信公钥清单完整性校验失败；拒绝信任其中的公钥');
  return store;
}
async function writeEvidenceTrustStore(store) {
  const valid = validateEvidenceTrustStore(store);
  if (!await evidenceSafeStorageAvailable()) throw new Error('系统安全存储不可用或 Linux 使用不安全的 basic_text 后端；不能安全维护可信公钥清单');
  const file = evidenceTrustStorePath();
  const keyFile = evidenceTrustMacKeyPath();
  let secret;
  try {
    secret = await decryptEvidenceTrustSecret(keyFile);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw new Error('无法解密可信公钥完整性密钥；拒绝重置信任清单');
    try { await fsp.access(file); throw new Error('可信公钥清单存在但完整性密钥缺失；拒绝覆盖'); }
    catch (accessErr) { if (!accessErr || accessErr.code !== 'ENOENT') throw accessErr; }
    secret = crypto.randomBytes(32).toString('base64');
    await atomicWriteEvidenceFile(keyFile, (await safeStorage.encryptStringAsync(secret)).toString('base64'));
  }
  const envelope = { store: valid, integrity: { algorithm: 'HMAC-SHA256', mac: evidenceTrustMac(valid, secret) } };
  await atomicWriteEvidenceFile(file, JSON.stringify(envelope, null, 2) + String.fromCharCode(10));
}
function evidenceTrustSummary(store) {
  const active = store.keys.filter((entry) => entry.status === 'ACTIVE').length;
  const revoked = store.keys.filter((entry) => entry.status === 'REVOKED').length;
  return { total: store.keys.length, active, revoked };
}

// 签名者私钥库：整个 keystore 作为单一密文保存；私钥只在主进程内存中解封。
const EVIDENCE_SIGNER_SCHEMA = 'pixhawk-tester/signers@1';
function evidenceSignerStorePath() {
  return path.join(app.getPath('userData'), 'evidence-signers.enc');
}
function validateEvidenceSignerStore(store) {
  if (!store || store.schema !== EVIDENCE_SIGNER_SCHEMA || !Array.isArray(store.signers)) {
    throw new Error('签名者密钥库格式无效；拒绝自动重建');
  }
  const seen = new Set();
  const signers = store.signers.map((entry) => {
    if (!entry || typeof entry.id !== 'string' || !entry.id
      || typeof entry.label !== 'string' || !entry.label
      || !['ACTIVE', 'ROTATED', 'REVOKED'].includes(entry.status)
      || typeof entry.publicKeyPem !== 'string' || typeof entry.privateKeyPem !== 'string'
      || typeof entry.fingerprint !== 'string' || seen.has(entry.id)) {
      throw new Error('签名者密钥库记录无效；拒绝使用');
    }
    seen.add(entry.id);
    const publicKey = crypto.createPublicKey(entry.publicKeyPem);
    const privateKey = crypto.createPrivateKey(entry.privateKeyPem);
    const derivedPublic = crypto.createPublicKey(privateKey);
    if (publicKey.asymmetricKeyType !== 'ed25519'
      || privateKey.asymmetricKeyType !== 'ed25519'
      || !derivedPublic.export({ type: 'spki', format: 'der' }).equals(publicKey.export({ type: 'spki', format: 'der' }))
      || evidenceKeyFingerprint(publicKey) !== entry.fingerprint) {
      throw new Error('签名者公私钥配对、算法或指纹校验失败；拒绝使用');
    }
    return {
      id: entry.id, label: entry.label.slice(0, 120), algorithm: 'Ed25519',
      fingerprint: entry.fingerprint,
      publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
      privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      status: entry.status, createdAt: entry.createdAt || '',
      rotatedAt: entry.rotatedAt || null, revokedAt: entry.revokedAt || null,
    };
  });
  if (signers.filter((entry) => entry.status === 'ACTIVE').length > 1) {
    throw new Error('签名者密钥库存在多个 ACTIVE 密钥；拒绝选择默认签名者');
  }
  return { schema: EVIDENCE_SIGNER_SCHEMA, signers };
}
async function readEvidenceSignerStore() {
  const file = evidenceSignerStorePath();
  let encrypted;
  try { encrypted = await fsp.readFile(file, 'utf8'); }
  catch (err) {
    if (err && err.code === 'ENOENT') return { schema: EVIDENCE_SIGNER_SCHEMA, signers: [] };
    throw err;
  }
  if (!await evidenceSafeStorageAvailable()) throw new Error('系统安全存储不可用；签名者私钥库保持锁定');
  const decrypted = await safeStorage.decryptStringAsync(Buffer.from(encrypted, 'base64'));
  const store = validateEvidenceSignerStore(JSON.parse(decrypted.result));
  if (decrypted.shouldReEncrypt) {
    const rotated = await safeStorage.encryptStringAsync(decrypted.result);
    await atomicWriteEvidenceFile(file, rotated.toString('base64'));
  }
  return store;
}
async function writeEvidenceSignerStore(store) {
  const valid = validateEvidenceSignerStore(store);
  if (!await evidenceSafeStorageAvailable()) throw new Error('系统安全存储不可用；拒绝保存签名者私钥');
  const encrypted = await safeStorage.encryptStringAsync(JSON.stringify(valid));
  await atomicWriteEvidenceFile(evidenceSignerStorePath(), encrypted.toString('base64'));
}
function evidenceSignerSummary(store) {
  return {
    total: store.signers.length,
    active: store.signers.filter((entry) => entry.status === 'ACTIVE').length,
    rotated: store.signers.filter((entry) => entry.status === 'ROTATED').length,
    revoked: store.signers.filter((entry) => entry.status === 'REVOKED').length,
  };
}

// Stage 2A：cube:flash-bootloader 活动子进程登记表（按 taskId 隔离，
// 与 ST-LINK 单任务 stlinkTask 完全独立）。模块顶层声明，供测试注入假 child。
const bootloaderChildren = new Map();

// ST-LINK 单任务生命周期（2C-2）：任务身份与当前段子进程分离——段间
// child=null 但任务仍活动，取消请求能定位任务并阻止后续段启动。
// 模块顶层声明，供测试经 stlinkTaskRef 注入/断言。
let stlinkTask = null;

// IO/Main 烧录执行互斥（2C-3）：主进程持有唯一互斥状态，IO 与 Main 共用。
// 申请/释放全部在事件循环内同步完成（无 await 间隙）→ 原子；
// 释放以真实子进程证据裁决：停止未确认（句柄仍在）不释放。
const flashExecution = { owner: null, taskId: null, state: 'IDLE' };

function broadcastFlashMutex() {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('flash:mutex', { owner: flashExecution.owner, state: flashExecution.state });
    }
  } catch (_) { /* 窗口可能已关闭 */ }
}

/** 原子申请执行资源。同 owner 同 taskId（或任一为 null）幂等 granted。 */
function acquireFlash(owner, taskId) {
  if (!owner) return { granted: false, error: '缺少执行资源归属' };
  if (flashExecution.state === 'IDLE') {
    flashExecution.owner = owner;
    flashExecution.taskId = taskId ?? null;
    flashExecution.state = 'RUNNING';
    broadcastFlashMutex();
    return { granted: true, owner, taskId: flashExecution.taskId };
  }
  const sameOwner = flashExecution.owner === owner;
  const sameTask = taskId == null || flashExecution.taskId == null || flashExecution.taskId === taskId;
  if (sameOwner && sameTask) return { granted: true, owner, taskId: flashExecution.taskId, reentrant: true };
  const holder = flashExecution.owner === 'IO' ? 'IO' : 'Main';
  const target = owner === 'IO' ? 'IO' : 'Main';
  return { granted: false, owner: flashExecution.owner, error: `${holder} 烧录正在执行，当前不能启动 ${target} 烧录` };
}

/**
 * 释放执行资源。仅当 owner+taskId 匹配且无该任务的活动子进程句柄才真正释放；
 * 停止未确认（句柄仍在）→ held:true，资源继续占用（2C-3 步骤 3）。
 */
function releaseFlash(owner, taskId) {
  if (flashExecution.state === 'IDLE') return { released: false, reason: 'already_idle' };
  if (flashExecution.owner !== owner) return { released: false, reason: 'owner_mismatch' };
  if (taskId != null && flashExecution.taskId != null && flashExecution.taskId !== taskId) {
    // 旧任务的迟到释放不得清掉新任务的资源（T13）
    return { released: false, reason: 'task_mismatch' };
  }
  const liveHandle = owner === 'IO'
    ? Boolean(stlinkTask && stlinkTask.taskId === flashExecution.taskId)
    : (taskId != null && bootloaderChildren.has(taskId));
  if (liveHandle) return { released: false, held: true, reason: 'stop_unconfirmed' };
  flashExecution.owner = null;
  flashExecution.taskId = null;
  flashExecution.state = 'IDLE';
  broadcastFlashMutex();
  return { released: true };
}

/** IO 任务表释放点 = 互斥释放点（同一判据：任务已收尾且无未确认退出的子进程）。 */
function releaseStlinkSlot(task) {
  if (stlinkTask === task && !task.child) {
    stlinkTask = null;
    releaseFlash('IO', task.taskId);
  }
}

/** Main bootloader 子进程生命周期终点（error/close）：删句柄并兜底释放互斥。 */
function dropBootloaderChild(taskId) {
  if (!taskId) return;
  bootloaderChildren.delete(taskId);
  if (flashExecution.owner === 'MAIN' && flashExecution.taskId === taskId && !bootloaderChildren.has(taskId)) {
    releaseFlash('MAIN', taskId);   // 渲染层 release 若 held（停止未确认），由这里在真实退出后补释放
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

// ---------------------------------------------------------------------------
// 本地设置（记住上次选文件的目录）
// ---------------------------------------------------------------------------

let settingsCache = null;

function settingsFile() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function loadSettings() {
  if (settingsCache) return settingsCache;
  try {
    const raw = fs.readFileSync(settingsFile(), 'utf-8');
    const parsed = JSON.parse(raw);
    settingsCache = parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    settingsCache = {};
  }
  return settingsCache;
}

function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
    fs.writeFileSync(settingsFile(), JSON.stringify(settingsCache || {}, null, 2), 'utf-8');
  } catch (err) {
    console.warn('保存设置失败:', err.message || err);
  }
}

/** 上次选文件的目录；目录已被删除时返回 undefined，交给系统默认。 */
function lastPickDir() {
  const dir = loadSettings().lastPickDir;
  if (typeof dir !== 'string' || !dir) return undefined;
  try {
    return fs.statSync(dir).isDirectory() ? dir : undefined;
  } catch (_) {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// PX4 官方固件（与 QGroundControl 同源：PX4 构建服务器）
// ---------------------------------------------------------------------------

const FW_BASE = 'https://px4-travis.s3.amazonaws.com/Firmware';
const FW_CHANNELS = [
  { id: 'stable', name: '稳定版' },
  { id: 'beta', name: 'Beta 测试版' },
  { id: 'master', name: '开发版（master）' },
];
const FW_ASSETS = {
  app: 'px4_fmu-v6x_default.px4',
  bootloader: 'px4_fmu-v6x_bootloader.px4',
};

let fwChannelCache = { at: 0, list: [] };
let fwChannelLoading = null;
let fwChannelError = '';

function fwChannelDef(channel) {
  return FW_CHANNELS.find((c) => c.id === channel) || null;
}

function fwUrl(channel, kind) {
  return `${FW_BASE}/${channel}/${FW_ASSETS[kind]}`;
}

function fwCacheDir(channel) {
  return path.join(app.getPath('userData'), 'firmware-cache', 'px4-s3', channel);
}

/** HEAD 一次远端文件，拿到大小 / ETag / 最后修改时间，用于判断缓存是否过期。 */
async function fwHead(url, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await net.fetch(url, { method: 'HEAD', signal: controller.signal, redirect: 'follow', cache: 'no-store' });
    return {
      ok: res.ok,
      status: res.status,
      size: Number(res.headers.get('content-length') || 0),
      etag: res.headers.get('etag') || '',
      lastModified: res.headers.get('last-modified') || '',
    };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFwChannels(force = false) {
  if (!force && fwChannelCache.list.length && Date.now() - fwChannelCache.at < 5 * 60 * 1000) {
    return fwChannelCache.list;
  }
  if (fwChannelLoading) return fwChannelLoading;
  fwChannelLoading = (async () => {
    try {
      const list = await Promise.all(FW_CHANNELS.map(async (ch) => {
        const [app, boot] = await Promise.all([
          fwHead(fwUrl(ch.id, 'app')).catch(() => null),
          fwHead(fwUrl(ch.id, 'bootloader')).catch(() => null),
        ]);
        return {
          id: ch.id,
          name: ch.name,
          appUrl: fwUrl(ch.id, 'app'),
          bootUrl: fwUrl(ch.id, 'bootloader'),
          app: app ? { ok: app.ok, size: app.size, updated: app.lastModified, etag: app.etag } : null,
          bootloader: boot ? { ok: boot.ok, size: boot.size, updated: boot.lastModified, etag: boot.etag } : null,
        };
      }));
      fwChannelError = '';
      fwChannelCache = { at: Date.now(), list };
      return list;
    } catch (err) {
      fwChannelError = String(err.message || err);
      if (fwChannelCache.list.length) return fwChannelCache.list;
      // 完全连不上时仍返回通道定义，让操作员看到入口和错误
      return FW_CHANNELS.map((ch) => ({
        id: ch.id, name: ch.name,
        appUrl: fwUrl(ch.id, 'app'), bootUrl: fwUrl(ch.id, 'bootloader'),
        app: null, bootloader: null,
      }));
    } finally {
      fwChannelLoading = null;
    }
  })();
  return fwChannelLoading;
}

async function sha256File(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * 下载 PX4 构建服务器固件到 userData/firmware-cache/px4-s3/<channel>/。
 * 先写 .part 再改名；用 HEAD 的 ETag/大小判断缓存是否过期，连不上时沿用旧缓存。
 */
async function downloadFirmwareAsset(sender, { channel, kind }) {
  const def = fwChannelDef(channel);
  if (!def) throw new Error('未知固件通道');
  if (!['app', 'bootloader'].includes(kind)) throw new Error('未知固件类型');
  const name = FW_ASSETS[kind];
  const url = fwUrl(channel, kind);
  const dir = fwCacheDir(channel);
  const dest = path.join(dir, name);
  const metaFile = `${dest}.meta.json`;

  const remote = await fwHead(url).catch(() => null);
  if (remote?.status === 404) {
    return { ok: false, notFound: true, status: 404, url, name, channel };
  }

  const hit = await fsp.stat(dest).catch(() => null);
  let cachedMeta = null;
  try { cachedMeta = JSON.parse(await fsp.readFile(metaFile, 'utf-8')); } catch (_) { /* noop */ }

  const sameEtag = Boolean(remote?.etag && cachedMeta?.etag === remote.etag);
  const sameSize = Boolean(remote?.size > 0 && hit?.size === remote.size);
  // 有 ETag 时必须以 ETag 为准，避免同尺寸的新构建被误判为缓存命中
  const freshBy = (remote?.etag && cachedMeta?.etag) ? sameEtag : sameSize;
  const cachedFresh = Boolean(hit && hit.isFile() && hit.size > 1024 && freshBy);
  if (cachedFresh) {
    const sha256 = cachedMeta?.sha256 || await sha256File(dest);
    if (sender && !sender.isDestroyed()) {
      sender.send('fw:progress', { channel, kind, received: hit.size, total: hit.size, pct: 100, cached: true });
    }
    return { ok: true, cached: true, path: dest, name, size: hit.size, sha256, url, channel };
  }
  if (!remote && hit && hit.isFile() && hit.size > 1024) {
    // 构建服务器暂时不可达：还能重烧上次下载的文件
    const sha256 = cachedMeta?.sha256 || await sha256File(dest);
    if (sender && !sender.isDestroyed()) {
      sender.send('fw:progress', { channel, kind, received: hit.size, total: hit.size, pct: 100, cached: true });
    }
    return { ok: true, cached: true, offline: true, path: dest, name, size: hit.size, sha256, url, channel };
  }

  await fsp.mkdir(dir, { recursive: true });
  const part = `${dest}.part`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20 * 60 * 1000);
  let out = null;
  try {
    const res = await net.fetch(`${url}?t=${Date.now()}`, { signal: controller.signal, redirect: 'follow', cache: 'no-store' });
    if (res.status === 404) {
      try { await res.body?.cancel(); } catch (_) { /* noop */ }
      return { ok: false, notFound: true, status: 404, url, name, channel };
    }
    if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length') || remote?.size || 0);
    out = fs.createWriteStream(part);
    const hash = crypto.createHash('sha256');
    let received = 0;
    let lastSent = 0;
    const sendProgress = (forceSend = false) => {
      const now = Date.now();
      if (!forceSend && now - lastSent < 150) return;
      lastSent = now;
      if (sender && !sender.isDestroyed()) {
        sender.send('fw:progress', {
          channel, kind, received, total,
          pct: total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0,
        });
      }
    };
    if (res.body) {
      for await (const chunk of Readable.fromWeb(res.body)) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        hash.update(buf);
        received += buf.length;
        if (!out.write(buf)) {
          await new Promise((resolve, reject) => {
            out.once('drain', resolve);
            out.once('error', reject);
          });
        }
        sendProgress();
      }
    }
    await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
    out = null;
    if (received < 1024) throw new Error(`下载内容过小（${received} B），可能不是固件文件`);
    await fsp.rename(part, dest);
    const sha256 = hash.digest('hex');
    const meta = {
      etag: res.headers.get('etag') || remote?.etag || '',
      lastModified: res.headers.get('last-modified') || remote?.lastModified || '',
      size: received,
      sha256,
      downloadedAt: new Date().toISOString(),
    };
    await fsp.writeFile(metaFile, JSON.stringify(meta, null, 2), 'utf-8').catch(() => { /* noop */ });
    sendProgress(true);
    return {
      ok: true, cached: false, path: dest, name, size: received,
      sha256, url, channel,
    };
  } catch (err) {
    if (out) { try { out.destroy(); } catch (_) { /* noop */ } }
    await fsp.unlink(part).catch(() => { /* noop */ });
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// ArduPilot 官方固件（firmware.ardupilot.org，与 Mission Planner 同源）
// ---------------------------------------------------------------------------

const AP_BASE = 'https://firmware.ardupilot.org';
const AP_VEHICLES = {
  Copter: { file: 'arducopter.apj', name: 'ArduCopter' },
  Plane: { file: 'arduplane.apj', name: 'ArduPlane' },
  Rover: { file: 'ardurover.apj', name: 'ArduRover' },
  Sub: { file: 'ardusub.apj', name: 'ArduSub' },
};
const AP_CHANNELS = ['stable', 'beta', 'latest'];

let apBoardsCache = new Map(); // `${vehicle}/${channel}` → { at, list }

function apDef(vehicle, channel) {
  const v = AP_VEHICLES[vehicle];
  if (!v) throw new Error('未知机型');
  if (!AP_CHANNELS.includes(channel)) throw new Error('未知通道');
  return v;
}

function apFileName(vehicle, channel, kind) {
  const v = apDef(vehicle, channel);
  return kind === 'with_bl' ? v.file.replace(/\.apj$/, '_with_bl.hex') : v.file;
}

function apUrl(vehicle, channel, board, kind = 'apj') {
  return `${AP_BASE}/${vehicle}/${channel}/${encodeURIComponent(board)}/${apFileName(vehicle, channel, kind)}`;
}

/** 拉取某个机型/通道下所有板型目录（目录索引页里的文件夹链接）。 */
async function apListBoards(vehicle, channel) {
  const key = `${vehicle}/${channel}`;
  const hit = apBoardsCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.list;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await net.fetch(`${AP_BASE}/${vehicle}/${channel}/`, {
      signal: controller.signal, redirect: 'follow', cache: 'no-store',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const re = new RegExp(`href="/${vehicle}/${channel}/([^"/]+)"`, 'g');
    const seen = new Set();
    let m;
    while ((m = re.exec(html))) {
      const name = m[1];
      // 目录列表里混着 __METADATA__ / SITL_* 这类非板型项，别塞进下拉
      if (!name || name === '..' || name.startsWith('.') || name.startsWith('_')) continue;
      if (/^SITL/i.test(name)) continue;
      seen.add(name);
    }
    const list = [...seen].sort((a, b) => a.localeCompare(b));
    apBoardsCache.set(key, { at: Date.now(), list });
    return list;
  } finally {
    clearTimeout(timer);
  }
}

async function apInfo({ vehicle, channel, board }) {
  apDef(vehicle, channel);
  const url = apUrl(vehicle, channel, board);
  const head = await fwHead(url).catch(() => null);
  let version = '';
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 12000);
  try {
    const res = await net.fetch(`${AP_BASE}/${vehicle}/${channel}/${encodeURIComponent(board)}/firmware-version.txt`, {
      signal: ctl.signal, redirect: 'follow', cache: 'no-store',
    });
    if (res.ok) version = (await res.text()).split(/\r?\n/)[0].trim();
  } catch (_) { /* 版本信息可选 */ } finally {
    clearTimeout(timer);
  }
  return {
    ok: Boolean(head?.ok), size: head?.size || 0, updated: head?.lastModified || '', version, url,
  };
}

/**
 * 下载 .apj（串口上传）或 _with_bl.hex（DFU 整包）到 userData 缓存。
 * 缓存策略与 PX4 一致：ETag 优先、大小兜底，连不上时沿用旧缓存。
 */
async function downloadApAsset(sender, { vehicle, channel, board, kind = 'apj' }) {
  apDef(vehicle, channel);
  if (!board) throw new Error('未指定板型');
  const name = apFileName(vehicle, channel, kind);
  const url = apUrl(vehicle, channel, board, kind);
  const dir = path.join(app.getPath('userData'), 'firmware-cache', 'ardupilot', vehicle, channel, board);
  const dest = path.join(dir, name);
  const metaFile = `${dest}.meta.json`;
  const send = (info) => {
    if (sender && !sender.isDestroyed()) sender.send('ap:progress', { vehicle, channel, board, kind, ...info });
  };

  const remote = await fwHead(url).catch(() => null);
  if (remote?.status === 404) return { ok: false, notFound: true, status: 404, url, name };

  const hit = await fsp.stat(dest).catch(() => null);
  let cachedMeta = null;
  try { cachedMeta = JSON.parse(await fsp.readFile(metaFile, 'utf-8')); } catch (_) { /* noop */ }
  const sameEtag = Boolean(remote?.etag && cachedMeta?.etag === remote.etag);
  const sameSize = Boolean(remote?.size > 0 && hit?.size === remote.size);
  const freshBy = (remote?.etag && cachedMeta?.etag) ? sameEtag : sameSize;
  if (hit?.isFile() && hit.size > 1024 && freshBy) {
    const sha256 = cachedMeta?.sha256 || await sha256File(dest);
    send({ received: hit.size, total: hit.size, pct: 100, cached: true });
    return { ok: true, cached: true, path: dest, name, size: hit.size, sha256, url, vehicle, channel, board, kind };
  }
  if (!remote && hit?.isFile() && hit.size > 1024) {
    const sha256 = cachedMeta?.sha256 || await sha256File(dest);
    send({ received: hit.size, total: hit.size, pct: 100, cached: true });
    return { ok: true, cached: true, offline: true, path: dest, name, size: hit.size, sha256, url, vehicle, channel, board, kind };
  }

  await fsp.mkdir(dir, { recursive: true });
  const part = `${dest}.part`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20 * 60 * 1000);
  let out = null;
  try {
    const res = await net.fetch(`${url}?t=${Date.now()}`, {
      signal: controller.signal, redirect: 'follow', cache: 'no-store',
    });
    if (res.status === 404) {
      try { await res.body?.cancel(); } catch (_) { /* noop */ }
      return { ok: false, notFound: true, status: 404, url, name };
    }
    if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length') || remote?.size || 0);
    out = fs.createWriteStream(part);
    const hash = crypto.createHash('sha256');
    let received = 0;
    let lastSent = 0;
    const sendProgress = (forceSend = false) => {
      const now = Date.now();
      if (!forceSend && now - lastSent < 150) return;
      lastSent = now;
      send({ received, total, pct: total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0 });
    };
    if (res.body) {
      for await (const chunk of Readable.fromWeb(res.body)) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        hash.update(buf);
        received += buf.length;
        if (!out.write(buf)) {
          await new Promise((resolve, reject) => {
            out.once('drain', resolve);
            out.once('error', reject);
          });
        }
        sendProgress();
      }
    }
    await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
    out = null;
    if (received < 1024) throw new Error(`下载内容过小（${received} B），可能不是固件文件`);
    await fsp.rename(part, dest);
    const sha256 = hash.digest('hex');
    await fsp.writeFile(metaFile, JSON.stringify({
      etag: res.headers.get('etag') || remote?.etag || '',
      lastModified: res.headers.get('last-modified') || remote?.lastModified || '',
      size: received,
      sha256,
      downloadedAt: new Date().toISOString(),
    }, null, 2), 'utf-8').catch(() => { /* noop */ });
    sendProgress(true);
    return { ok: true, cached: false, path: dest, name, size: received, sha256, url, vehicle, channel, board, kind };
  } catch (err) {
    if (out) { try { out.destroy(); } catch (_) { /* noop */ } }
    await fsp.unlink(part).catch(() => { /* noop */ });
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function startStaticServer() {
  return new Promise((resolve, reject) => {
    server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url, 'http://127.0.0.1');
        let rel = decodeURIComponent(url.pathname);
        if (rel === '/' || rel === '') rel = '/index.html';
        const target = path.normalize(path.join(WEB_ROOT, rel));
        if (!target.startsWith(WEB_ROOT + path.sep)) {
          res.writeHead(403); res.end('Forbidden'); return;
        }
        const stat = await fsp.stat(target).catch(() => null);
        if (!stat || !stat.isFile()) { res.writeHead(404); res.end('Not Found'); return; }
        res.writeHead(200, {
          'Content-Type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream',
          'Cache-Control': 'no-store',
        });
        fs.createReadStream(target).pipe(res);
      } catch (err) {
        res.writeHead(500); res.end(String(err));
      }
    });
    // 固定端口，别用 listen(0)：WebUSB 的授权按「源」(scheme+host+port) 存，
    // 每次启动换随机端口就等于换了源——上次授权过的 DFU 设备再也看不到，
    // DETACH 也发不出去，表现就是「bootloader 烧完不启动」。固定端口后授权可以复用。
    const ports = [47931, 47932, 47933];
    let idx = 0;
    const tryListen = () => {
      if (idx >= ports.length) {
        server.listen(0, '127.0.0.1', () => {
          serverPort = server.address().port;
          resolve(serverPort);
        });
        return;
      }
      const p = ports[idx++];
      const onError = (err) => {
        server.removeListener('listening', onListening);
        if (err && err.code === 'EADDRINUSE') { tryListen(); return; }
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        serverPort = p;
        resolve(serverPort);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(p, '127.0.0.1');
    };
    tryListen();
  });
}

// ---------------------------------------------------------------------------
// 串口 / USB 选择
// ---------------------------------------------------------------------------

let pendingSerial = null;   // { ports, callback, timer }
let pendingUsb = null;
// 产线烧录等待 bootloader 串口时置为 0x3162：现场常同时挂着别的飞控（比如 ArduPilot
// 0x1209 也是 PX4 系 VID），不能弹选择框让人点，直接把这块板的串口选中。
let serialPreferredVendor = null;
// 检测页自动连接时由主进程代调 requestPort（带用户手势）。此时若串口不唯一且认不出飞控，
// 直接放弃本次请求，不能弹选择框打断产线。
let serialAutoMode = false;

function serialPortInfo(p) {
  return {
    portId: p.portId,
    portName: p.portName,
    displayName: p.displayName || p.portName,
    vendorId: p.vendorId || null,
    productId: p.productId || null,
    serialNumber: p.serialNumber || '',
  };
}

function looksLikePixhawk(p) {
  const s = `${p.displayName || ''} ${p.portName || ''} ${p.serialNumber || ''}`.toLowerCase();
  return /(pixhawk|px4|fmuv|px4 fmu|3dr|ardupilot|v6x|zp-mh743)/.test(s)
    || [0x26ac, 0x2da3, 0x1209, 0x1b8c, 0x3162, 0x317d, 0x3185].includes(p.vendorId);
}

function settleSerial(portId) {
  if (!pendingSerial) return;
  const { callback, timer } = pendingSerial;
  pendingSerial = null;
  clearTimeout(timer);
  try { callback(portId || ''); } catch (_) { /* noop */ }
}

function settleUsb(deviceId) {
  if (!pendingUsb) return;
  const { callback, timer } = pendingUsb;
  pendingUsb = null;
  clearTimeout(timer);
  try { callback(deviceId || ''); } catch (_) { /* noop */ }
}

function installDeviceHandlers(ses) {
  ses.setPermissionCheckHandler((_wc, permission) => {
    if (permission === 'serial' || permission === 'usb') return true;
    return true;
  });
  ses.setDevicePermissionHandler(() => true);

  ses.on('select-serial-port', (event, portList, _webContents, callback) => {
    event.preventDefault();
    const ports = portList.map(serialPortInfo);
    if (!ports.length) { callback(''); return; }
    const preferred = ports.find(looksLikePixhawk) || ports[0];
    // 烧录流程在等 bootloader：按厂商号直选（先把这块板挑出来，别再弹选择框）
    if (serialPreferredVendor) {
      const byVendor = ports.filter((p) => Number(p.vendorId) === Number(serialPreferredVendor));
      if (byVendor.length === 1) {
        callback(byVendor[0].portId);
        if (mainWindow) mainWindow.webContents.send('serial:auto-selected', byVendor[0]);
        return;
      }
    }
    // 只有一个候选或能明确认出 PX4/ArduPilot：直接选，不打断操作员
    if (ports.length === 1 || ports.filter(looksLikePixhawk).length === 1) {
      callback(preferred.portId);
      if (mainWindow) mainWindow.webContents.send('serial:auto-selected', preferred);
      return;
    }
    // 自动扫描模式下面临多个无法识别的串口：静默放弃，等操作员手动选择
    if (serialAutoMode) { callback(''); return; }
    if (pendingSerial) settleSerial('');
    pendingSerial = {
      ports,
      callback,
      timer: setTimeout(() => settleSerial(preferred.portId), 30000),
    };
    if (mainWindow) mainWindow.webContents.send('serial:pick-request', ports);
  });

  ses.on('select-usb-device', (event, details, callback) => {
    event.preventDefault();
    const devices = (details.deviceList || []).map((d) => ({
      deviceId: d.deviceId,
      deviceName: d.deviceName || '',
      vendorId: d.vendorId,
      productId: d.productId,
      serialNumber: d.serialNumber || '',
      manufacturerName: d.manufacturerName || '',
      productName: d.productName || '',
      interfaces: d.interfaces || [],
    }));
    if (!devices.length) { callback(''); return; }
    const isDfu = (d) => (d.interfaces || []).some((it) => it.interfaceClass === 0xFE
      && (it.interfaceSubclass === 0x01 || it.interfaceSubclass === 0x02));
    const dfu = devices.find(isDfu);
    const chosen = dfu || devices[0];
    if (devices.length === 1 || dfu) {
      callback(chosen.deviceId);
      if (mainWindow) mainWindow.webContents.send('usb:auto-selected', chosen);
      return;
    }
    if (pendingUsb) settleUsb('');
    pendingUsb = {
      devices,
      callback,
      timer: setTimeout(() => settleUsb(chosen.deviceId), 30000),
    };
    if (mainWindow) mainWindow.webContents.send('usb:pick-request', devices);
  });
}

// ---------------------------------------------------------------------------
// 窗口
// ---------------------------------------------------------------------------

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 940,
    minWidth: 1180,
    minHeight: 760,
    title: APP_TITLE,
    backgroundColor: '#0b111a',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(APP_ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      // 长时间烧录/下载时窗口常被最小化；Chromium 会把 setTimeout 节流到 1 s，
      // 让 DFU 每块 20 ms 的轮询变成 1 s，几十 MB 的写入会被拖到半小时。
      backgroundThrottling: false,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // 只拦外部导航；同源刷新/进程内跳转放行（否则页面无法 reload）
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(`http://127.0.0.1:${serverPort}/`)) e.preventDefault();
  });
  mainWindow.on('closed', () => {
    settleSerial('');
    settleUsb('');
    mainWindow = null;
  });

  mainWindow.loadURL(`http://127.0.0.1:${serverPort}/index.html`);
  if (process.argv.includes('--dev')) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// STM32CubeProgrammer CLI
// ---------------------------------------------------------------------------

// 随附 CLI 的候选路径（优先级：环境变量 > 随附 > 系统安装）：
// - resources/stm32cubeprogrammer/bin/…：electron-builder extraResources 与便携版
//   build.js 都放在 resources 同级，process.resourcesPath 指向 resources；
// - vendor/…：开发模式（npm start）下从项目目录直接找。
const bundledCliPaths = [
  process.resourcesPath
    ? path.join(process.resourcesPath, 'stm32cubeprogrammer', 'bin', 'STM32_Programmer_CLI.exe')
    : '',
  path.join(__dirname, 'vendor', 'stm32cubeprogrammer', 'bin', 'STM32_Programmer_CLI.exe'),
].filter(Boolean);

const CUBE_CLI_PATHS = [
  process.env.STM32_PROGRAMMER_CLI,
  ...bundledCliPaths,
  'C:\\Program Files\\STMicroelectronics\\STM32Cube\\STM32CubeProgrammer\\bin\\STM32_Programmer_CLI.exe',
  'C:\\Program Files (x86)\\STMicroelectronics\\STM32Cube\\STM32CubeProgrammer\\bin\\STM32_Programmer_CLI.exe',
  'D:\\Program Files\\STMicroelectronics\\STM32Cube\\STM32CubeProgrammer\\bin\\STM32_Programmer_CLI.exe',
  'D:\\Program Files (x86)\\STMicroelectronics\\STM32Cube\\STM32CubeProgrammer\\bin\\STM32_Programmer_CLI.exe',
].filter(Boolean);

function findCubeCli() {
  for (const p of CUBE_CLI_PATHS) {
    try { if (fs.existsSync(p)) return p; } catch (_) { /* noop */ }
  }
  return null;
}

function registerIpc() {
  ipcMain.handle('serial:choose', (_e, portId) => { settleSerial(portId); return true; });
  ipcMain.handle('usb:choose', (_e, deviceId) => { settleUsb(deviceId); return true; });
  // 产线流程专用：等待 bootloader 串口期间按厂商号自动选中（0x3162 = ZettaTree/PX4）。
  // 传 0 / null 取消。现场有其他飞控的串口时，避免弹「选择串口设备」把自动流程卡住。
  ipcMain.handle('serial:prefer-vendor', (_e, vid) => {
    serialPreferredVendor = Number(vid) || null;
    return true;
  });

  // 产线流程：bootloader 用 STM32CubeProgrammer 写入（ST 官方 DFU 实现），
  // 写完后复位让 bootloader 自己枚举串口，应用段再走 QGC 同款的 PX4 串口上传。
  ipcMain.handle('cube:info', () => {
    const cli = findCubeCli();
    return { ok: Boolean(cli), path: cli };
  });

  // 只读预检：`-l usb` 不连接、不擦除，只让 CLI 读一遍每台 DFU 设备的身份。
  // H7 的 ROM DFU 在「上一次擦除/写入被硬中断」后会进入能枚举、但类请求停摆的降级态：
  // Product ID / Serial number 为空、Device ID unknown。此时一执行 -e all 必卡死，
  // 而且卡死前往往已经把全片擦掉——板子上既没有 bootloader 也起不来。
  // 所以动手前先探一次，降级态直接拒绝并让操作员断电重上电。
  ipcMain.handle('cube:probe-dfu', async () => {
    const cli = findCubeCli();
    if (!cli) return { ok: false, error: '未找到 STM32_Programmer_CLI.exe（STM32CubeProgrammer）' };
    return await new Promise((resolve) => {
      let out = '';
      let child;
      try {
        child = spawn(cli, ['-l', 'usb'], { windowsHide: true });
      } catch (err) {
        resolve({ ok: false, error: `启动 CLI 失败：${err.message || err}` });
        return;
      }
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch (_) { /* noop */ }
        try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch (_) { /* noop */ }
        resolve({ ok: false, error: '探测 DFU 超时（CLI 没有返回）', output: out });
      }, 20000);
      child.stdout.on('data', (b) => { out += b.toString('utf8'); });
      child.stderr.on('data', (b) => { out += b.toString('utf8'); });
      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({ ok: false, error: `CLI 错误：${err.message || err}`, output: out });
      });
      child.on('close', () => {
        clearTimeout(timer);
        const devices = [];
        // 每一台设备一段，段首是 "Device Index : USB1"
        for (const block of out.split(/Device Index\s*:/).slice(1)) {
          // 只能用 [ \t]*：\s* 会把行尾的 \r\n 一起吃掉，空字段就会串到下一行的值上
          const field = (name) => {
            const m = new RegExp(`${name}[ \\t]*:[ \\t]*([^\\r\\n]*)`).exec(block);
            return m ? m[1].trim() : '';
          };
          const index = (block.split(/[\r\n]+/).find((s) => s.trim()) || '').trim();
          const productId = field('Product ID');
          const serial = field('Serial number');
          const deviceId = field('Device ID');
          devices.push({
            index,
            bus: field('USB Bus Number'),
            address: field('USB Address Number'),
            productId,
            serial,
            deviceId,
            fwVersion: field('Firmware version'),
            // 字符串描述符都读不出来 = USB 层已经停摆（降级态）
            degraded: !productId || !serial,
            // Device ID 要经过 DFU 类请求；读不到说明类请求被 stall
            idUnknown: !deviceId || /unknown/i.test(deviceId),
          });
        }
        resolve({ ok: true, devices, output: out });
      });
    });
  });

  // 注意：不要用 CubeProgrammer 的 `-detach`。CLI 帮助里它列在
  // “Available commands for STM32 MPU”下，是 MPU 专用；对 MCU 的 ROM DFU 发送后
  // 芯片不会复位，反而会把设备留在不响应类请求的状态（实测 13:30 那次就死在这里）。
  // 让 bootloader 跑起来要用 GUI「烧录后运行」同款的 `-g <address>`（见下方 args）。

  // Stage 2A：Main Cube bootloader 子进程按 taskId 登记（表在模块顶层声明，
  // 见下方 module.exports，供测试注入假 child）。竞态安全由 handler 内
  // settled 守卫 + 本表的增删时序保证。

  ipcMain.handle('cube:flash-bootloader', async (event, { data, address = 0x08000000, serial = '', taskId = null, productionTaskId = null } = {}) => {
    const cli = findCubeCli();
    if (!cli) return { ok: false, error: '未找到 STM32_Programmer_CLI.exe（STM32CubeProgrammer）' };
    if (!data || !data.length) return { ok: false, error: 'bootloader 数据为空' };
    // 主进程互斥最终防线（2C-3）：同 owner 同 taskId 幂等；被 IO 占用即拒绝，
    // 不进入 spawn（渲染层未拦住时主进程仍拒绝非法启动——T15）。
    if (taskId && bootloaderChildren.has(taskId)) {
      return { ok: false, rejected: true, error: '同一任务的重复烧录请求（已有子进程在运行）' };
    }
    const acq = acquireFlash('MAIN', taskId);
    if (!acq.granted) return { ok: false, rejected: true, error: acq.error };
    const tmp = path.join(app.getPath('temp'), `px4-boot-${process.pid}-${Date.now()}.bin`);
    try {
      fs.writeFileSync(tmp, Buffer.from(data));
    } catch (err) {
      return { ok: false, error: `写临时文件失败：${err.message || err}` };
    }
    // -e all 全片擦除：顺带清掉旧应用，bootloader 复位后才会停在 bootloader 等串口上传
    const addr = `0x${(Number(address) >>> 0).toString(16).padStart(8, '0')}`;
    // sn= 必须带上：现场可能同时有两块 STM32 处于 ROM DFU（0483:DF11），
    // 不指定序列号时 CLI 自己挑一块，就会出现「烧了 A、却给 B 发 DETACH / 写错板」。
    const serialArg = String(serial || '').trim();
    const connectArgs = ['-c', 'port=USB1'];
    if (serialArg) connectArgs.push(`sn=${serialArg}`);
    // 不加 -rst：CLI 的 -rst 只在 ST-LINK/JTAG 下有效，走 USB DFU 会以
    // "Reset command is only available with JTAG/SWD debug interface" 失败（退出码 1）。
    // 用 -g <地址> 代替：这就是 GUI 勾选「烧录后运行 / Run after programming」时发的命令，
    // 写完校验后让 ROM 跳到 0x08000000 执行新 bootloader，bootloader 随即枚举串口。
    // 实测 GUI 日志为「下载验证成功 → 运行程序…地址 0x08000000 → 自动程序启动 → 与设备断开」。
    const args = [...connectArgs, '-e', 'all', '-w', tmp, addr, '-v', '-g', addr];
    const lines = [];
    let pending = '';
    // Stage 2A：事件身份在产生时由本 handler 闭包绑定（不读任何全局活动任务状态）
    const evIds = { source: 'bootloader', taskId, productionTaskId };
    // CLI 的进度条不按行刷新（既不用 \n 也不总是用 \r），整段会粘成一行，
    // 所以这里直接在数据流里抓百分比，另外单独发结构化事件给界面。
    let phase = '连接';
    let lastPctByPhase = new Map();
    const phaseFromText = (t) => {
      // 取文本里“最后出现”的阶段标记：一个 chunk 可能同时含擦除结束和下载开始
      const marks = [
        [/Opening and parsing/i, '准备'],
        [/Mass erase|Erasing|Erase /i, '擦除'],
        [/Download in Progress|Writing/i, '写入'],
        [/Verifying|Read progress/i, '校验'],
      ];
      let ph = phase;
      let pos = -1;
      for (const [re, name] of marks) {
        const m = re.exec(t);
        if (m && m.index > pos) { pos = m.index; ph = name; }
      }
      return ph;
    };
    const sendPct = (text) => {
      const re = /(\d{1,3})\s*%/g;
      let m;
      while ((m = re.exec(text))) {
        const v = Number(m[1]);
        if (v > 100) continue;
        const prev = lastPctByPhase.get(phase);
        if (prev !== undefined && v <= prev) continue;
        lastPctByPhase.set(phase, v);
        try { event.sender.send('cube:progress', { ...evIds, pct: v, phase }); } catch (_) { /* 渲染进程可能已关闭 */ }
      }
    };
    const pushLine = (raw) => {
      const line = raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/[\x00-\x08\x0b-\x1f]/g, '').trimEnd();
      if (!line.trim()) return;
      const ph = phaseFromText(line);
      if (ph !== phase) { phase = ph; lastPctByPhase = new Map(); }
      const pctHits = line.match(/\d{1,3}\s*%/g) || [];
      if (pctHits.length) sendPct(line);
      // 纯进度条（0% [====]）不写日志，只更新进度；带文字的保留
      if (pctHits.length && !/[A-Za-z]{3,}/.test(line.replace(/\d{1,3}\s*%/g, ''))) return;
      lines.push(line);
      try { event.sender.send('cube:progress', { ...evIds, line }); } catch (_) { /* noop */ }
    };
    // chunk 边界可能落在半行中间：按 \r/\n 一起切，半行留到下一块。
    const emit = (text) => {
      const ph = phaseFromText(text);
      if (ph !== phase) { phase = ph; lastPctByPhase = new Map(); }
      sendPct(text);
      const parts = String(pending + text).split(/[\r\n]+/);
      pending = parts.pop() ?? '';
      for (const raw of parts) pushLine(raw);
    };
    const flush = () => { if (pending) { const p = pending; pending = ''; pushLine(p); } };
    const code = await new Promise((resolve) => {
      let settled = false;
      // 2A.1：done 只负责 resolve（settled 守卫防重复结算），不再清理登记表——
      // 句柄清理只发生在"确认进程不存在"的事件（close / error）里；
      // 180 s 看门狗强制收尾时进程可能仍未退出，此时必须保留唯一追踪句柄。
      const done = (v) => {
        if (settled) return;                 // 防重复 resolve / 重复终态
        settled = true;
        resolve(v);
      };
      let child;
      try {
        child = spawn(cli, args, { windowsHide: true });
      } catch (err) {
        emit(`启动 CLI 失败：${err.message || err}`);
        done(-1);
        return;
      }
      if (taskId) bootloaderChildren.set(taskId, child);
      const killTree = () => {
        try { child.kill('SIGKILL'); } catch (_) { /* noop */ }
        // child.kill 在 Windows 上偶尔杀不掉卡在驱动里的 CLI，再用 taskkill 兜底
        try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch (_) { /* noop */ }
      };
      const killTimer = setTimeout(() => {
        emit(`CLI 超时（180 s，卡在「${phase}」），终止。设备可能需要拔插一次再试`);
        // 超时这条最关键：half-line 必须先 flush，否则它会留在 pending 里永远不显示
        flush();
        killTree();
        // 卡在 USB 驱动里的 CLI 可能杀不掉（0 句柄、taskkill 拒绝访问），
        // 此时 close 事件不会来：等 3 s 强制结束这次调用，避免界面一直转圈。
        setTimeout(() => done(-2), 3000);
      }, 180000);
      // 静默看门狗：正常擦除/写入/校验都会持续吐字节，90 s 没动静基本就是卡住了。
      // 只提示不中止——真卡死时进程也杀不掉，让操作员早点拔插，别干等 3 分钟。
      let lastDataAt = Date.now();
      let stallWarned = false;
      const stallTimer = setInterval(() => {
        const quiet = Date.now() - lastDataAt;
        if (!stallWarned && quiet > 90000) {
          stallWarned = true;
          emit(`CLI 已 ${Math.round(quiet / 1000)} s 无任何输出，可能卡在「${phase}」（USB 驱动没返回）。`
            + '继续等也大概率不会恢复；建议拔插一次 USB 后重试');
          flush();
        }
      }, 5000);
      const stopTimers = () => { clearInterval(stallTimer); clearTimeout(killTimer); };
      child.stdout.on('data', (b) => { lastDataAt = Date.now(); emit(b.toString('utf8')); });
      child.stderr.on('data', (b) => { lastDataAt = Date.now(); emit(b.toString('utf8')); });
      child.on('error', (err) => {
        // error 不等于退出，但 spawn 失败等场景不会再有 close：句柄在此清理（delete 幂等）
        dropBootloaderChild(taskId);
        stopTimers(); flush(); emit(`CLI 错误：${err.message || err}`); done(-1);
      });
      child.on('close', (c) => {
        // close = 进程确认退出（exit + stdio 关闭），唯一可安全删表的正常路径
        dropBootloaderChild(taskId);
        stopTimers(); flush(); done(c);
      });
    });
    try { fs.unlinkSync(tmp); } catch (_) { /* noop */ }
    // 某些 CLI/ROM 组合会在写完并校验通过后仍返回非 0（例如运行程序后设备复位、
    // 连接中断的警告）。只要输出里明确 "Download verified successfully"，镜像就是可用的；
    // 出现「运行程序 / Run program … 0x08000000」说明 -g 已让芯片跳转执行新 bootloader。
    const text = lines.join('\n');
    const verified = /Download verified successfully/i.test(text);
    const ran = /(RUNNING Program|Run program|Running program|运行程序|Automatic program start|自动程序启动|Start operation achieved)/i.test(text);
    // 启动/执行失败且无活动句柄：释放执行资源（2C-3 T08 防泄漏）。
    // 正常路径 close 已经释放，此处 already_idle 幂等；句柄仍在（停止未确认）不释放。
    if (!bootloaderChildren.has(taskId)) releaseFlash('MAIN', taskId);
    return { ok: code === 0 || verified, verified, ran, code, output: text };
  });

  // Stage 2A：Main Cube bootloader 子进程取消（按 taskId 精确定位，绝不碰 stlinkTask）。
  // - 只查 bootloaderChildren 表：重复取消 / 已退出 / 未创建 → not_running（幂等）；
  // - stopped:true 仅代表"已确认进程不存在"：观察到 close、或 exitCode/signalCode 已置位；
  // - kill 抛错 ≠ 进程已退出：记录后继续观察 close，3 s 未确认 → stopped:false；
  // - stopped:false 时句柄保留（进程可能仍在运行，不能清除唯一追踪手段）；
  // - 自然退出与取消并发：finish 守卫 + handler settled 守卫只结算一次。
  ipcMain.handle('cube:flash-bootloader-abort', async (event, taskId) => {
    if (!taskId) return { stopped: true, reason: 'no_task_id' };
    const child = bootloaderChildren.get(taskId);
    if (!child) return { stopped: true, reason: 'not_running' };
    // 进程已退出（exit 已发生、close 处理中）：幂等确认停止，不再重复 kill
    if (child.exitCode !== null || child.signalCode !== null) {
      bootloaderChildren.delete(taskId);
      return { stopped: true, reason: 'exited' };
    }
    const result = await new Promise((resolve) => {
      let done = false;
      let timer = null;
      let killError = null;
      const finish = (r) => {
        if (done) return;                 // 迟到的 close / 超时只认第一次
        done = true;
        if (timer) clearTimeout(timer);
        resolve(r);
      };
      child.once('close', () => finish({ stopped: true, reason: 'exited' }));
      timer = setTimeout(() => finish({ stopped: false, reason: killError ? 'kill_error' : 'timeout' }), 3000);
      // kill 失败不等于进程已退出：记录错误后继续观察 close，由超时如实上报
      try { child.kill(); } catch (err) { killError = err; }
    });
    // 仅确认停止才清理句柄；未确认停止必须保留唯一追踪句柄供后续取消/观察
    if (result.stopped) bootloaderChildren.delete(taskId);
    return result;
  });

  // ST-LINK 枚举与烧录见下方 handler；单任务生命周期 stlinkTask 声明在模块顶层。

  // 枚举 ST-LINK（SWD 调试器）。注意：`-l usb` 只列 DFU，ST-LINK 出现在
  // 裸 `-l` 的「STLink Interface」段里，格式是 `ST-Link Probe N :` + `ST-LINK SN :`，
  // 与 DFU 的 `Device Index` 块完全不同，必须按这个格式解析。
  ipcMain.handle('cube:stlink-list', async () => {
    const cli = findCubeCli();
    if (!cli) return { ok: false, error: '未找到 STM32_Programmer_CLI.exe（STM32CubeProgrammer）' };
    const output = await new Promise((resolve) => {
      let out = '';
      let child;
      try {
        child = spawn(cli, ['-l'], { windowsHide: true });
      } catch (err) {
        resolve({ error: `启动 CLI 失败：${err.message || err}`, output: '' });
        return;
      }
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch (_) { /* noop */ }
        try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch (_) { /* noop */ }
        resolve({ error: '探测 ST-LINK 超时（CLI 没有返回）', output: out });
      }, 20000);
      child.stdout.on('data', (b) => { out += b.toString('utf8'); });
      child.stderr.on('data', (b) => { out += b.toString('utf8'); });
      child.on('error', (err) => { clearTimeout(timer); resolve({ error: `CLI 错误：${err.message || err}`, output: out }); });
      child.on('close', () => { clearTimeout(timer); resolve({ output: out }); });
    });
    if (output.error) return { ok: false, error: output.error, output: output.output };
    const devices = [];
    // 按 `ST-Link Probe N :` 切块，块内取 SN / FW；没有 SN 的块视为解析失败丢弃
    for (const block of String(output.output).split(/^ST-Link Probe\s*\d+\s*:\s*$/m).slice(1)) {
      const field = (name) => {
        // 只吃行内空格，别让 \s 跨行把下一段的分隔线当值抓进来
        const m = new RegExp(`${name}[ \\t]*:[ \\t]*([^\\r\\n]*)`).exec(block);
        return m ? m[1].trim() : '';
      };
      const serial = field('ST-LINK\\s+SN');
      if (!serial) continue;
      devices.push({
        index: `Probe ${devices.length}`,
        productId: 'ST-LINK',
        serial,
        fwVersion: field('ST-LINK\\s+FW'),
        boardName: field('Board Name'),
      });
    }
    return { ok: true, devices, output: output.output };
  });

  // ST-LINK（SWD）烧录：逐段 `-c port=SWD mode=UR -w <file> <addr> [-v] [-g]`。
  // 与 DFU 路径的区别只在连接方式；第一段按需 `-e all` 全片擦除（SWD 下可靠），
  // 段按地址从小到大依次写入，进度按「已完成字节 + 当前段百分比」折算成总进度。
  ipcMain.handle('cube:flash-stlink', async (event, { segments, erase = true, verify = true, run = true, serial = '', runAddress = null, taskId = null, productionTaskId = null } = {}) => {
    const cli = findCubeCli();
    if (!cli) return { ok: false, error: '未找到 STM32_Programmer_CLI.exe（STM32CubeProgrammer）' };
    if (!Array.isArray(segments) || !segments.length) return { ok: false, error: '没有可写入的固件段' };
    const segs = segments.filter((s) => s && s.data && s.data.length);
    const total = segs.reduce((n, s) => n + s.data.length, 0);
    if (!total) return { ok: false, error: '固件数据为空' };
    // 主进程互斥最终防线（2C-3）：同一活动任务的重复请求不产生第二个子进程；
    // 被 Main 占用即拒绝，不进入 spawn（T01/T04/T15）。
    if (stlinkTask && stlinkTask.active && stlinkTask.taskId === taskId) {
      return { ok: false, rejected: true, error: '同一任务的重复烧录请求（已有子进程在运行）' };
    }
    const acq = acquireFlash('IO', taskId);
    if (!acq.granted) return { ok: false, rejected: true, error: acq.error };

    const addrHex = (a) => `0x${(Number(a) >>> 0).toString(16).padStart(8, '0')}`;
    // 事件身份在产生时由闭包绑定：本 handler 发出的所有 progress 都带
    // source='stlink' + 本次调用的 taskId/productionTaskId，渲染层据此路由。
    // 2A.1：evIds 放在最后——身份是主进程可信上下文绑定的路由元数据，
    // 不允许被业务 payload（line/pct/phase）覆盖。
    const evIds = { source: 'stlink', taskId, productionTaskId };
    const send = (payload) => { try { event.sender.send('cube:progress', { ...payload, ...evIds }); } catch (_) { /* 渲染进程可能已关闭 */ } };
    const logs = [];
    let doneBytes = 0;
    // 本次调用的任务身份：段间保持活动；取消标记跨段传递（2C-2 §4.3）。
    const task = {
      taskId: taskId || `stlink-${Date.now().toString(36)}`,
      active: true,
      child: null,
      cancelRequested: false,
    };
    stlinkTask = task;

    const runOne = async (tmp, args, segLen) => {
      let pending = '';
      let phase = '连接';
      let lastPct = -1;
      const emitLine = (raw) => {
        const line = raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/[\x00-\x08\x0b-\x1f]/g, '').trimEnd();
        if (!line.trim()) return;
        logs.push(line);
        send({ line });
      };
      const onText = (chunk) => {
        const marks = [
          [/Opening and parsing/i, '准备'],
          [/Mass erase|Erasing|Erase /i, '擦除'],
          [/Download in Progress|Writing/i, '写入'],
          [/Verifying|Read progress/i, '校验'],
        ];
        for (const [re, name] of marks) if (re.test(chunk)) phase = name;
        const hits = chunk.match(/\d{1,3}\s*%/g) || [];
        for (const hit of hits) {
          const v = Number.parseInt(hit, 10);
          if (!Number.isFinite(v) || v > 100 || v <= lastPct) continue;
          lastPct = v;
          const overall = Math.min(99, Math.round(((doneBytes + (segLen * v) / 100) / total) * 100));
          send({ pct: overall, phase });
        }
        const parts = (pending + chunk).split(/[\r\n]+/);
        pending = parts.pop() ?? '';
        for (const raw of parts) emitLine(raw);
      };
      const flush = () => { if (pending) { const p = pending; pending = ''; emitLine(p); } };
      const code = await new Promise((res) => {
        let settled = false;
        const done = (v) => { if (!settled) { settled = true; res(v); } };
        let child;
        try {
          child = spawn(cli, args, { windowsHide: true });
        } catch (err) {
          onText(`启动 CLI 失败：${err.message || err}`);
          done(-1);
          return;
        }
        task.child = child;
        const killTree = () => {
          try { child.kill('SIGKILL'); } catch (_) { /* noop */ }
          try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch (_) { /* noop */ }
        };
        const killTimer = setTimeout(() => {
          onText(`CLI 超时（240 s，卡在「${phase}」），终止。检查 ST-LINK 接线后重试`);
          flush();
          killTree();
          setTimeout(() => done(-2), 3000);
        }, 240000);
        let lastDataAt = Date.now();
        let stallWarned = false;
        const stallTimer = setInterval(() => {
          if (!stallWarned && Date.now() - lastDataAt > 90000) {
            stallWarned = true;
            onText(`CLI 已 90 s 无输出，可能卡在「${phase}」（接线/供电问题）。建议检查后重试`);
            flush();
          }
        }, 5000);
        const stopTimers = () => { clearInterval(stallTimer); clearTimeout(killTimer); };
        child.stdout.on('data', (b) => { lastDataAt = Date.now(); onText(b.toString('utf8')); });
        child.stderr.on('data', (b) => { lastDataAt = Date.now(); onText(b.toString('utf8')); });
        child.on('error', (err) => {
          // error ≠ 进程已退出（2C-2 §4.5/P2-01）：仅当无 pid（spawn 失败、
          // 进程从未存在）才清理句柄；有 pid 的 error 保留，等待 close 证据。
          stopTimers();
          flush();
          if (task.child === child && child.pid == null) {
            task.child = null;
            if (!task.active) releaseStlinkSlot(task);
          }
          onText(`CLI 错误：${err.message || err}`);
          done(-1);
        });
        child.on('close', (c) => {
          // 句柄按身份清理：只有仍是本任务当前段的 child 才动——迟到的旧段
          // close 不得清掉新任务的句柄（2C-2 T10）。
          stopTimers();
          flush();
          if (task.child === child) task.child = null;
          if (!task.active) releaseStlinkSlot(task);
          done(c);
        });
      });
      // CLI 退出后再删临时文件：spawn 后立刻删会让 CLI 打不开 -w 的输入
      try { fs.unlinkSync(tmp); } catch (_) { /* noop */ }
      return code;
    };

    const sn = String(serial || '').trim();
    let verified = false;
    let ran = false;
    // 任务收尾：段间 child=null 且无未确认退出的子进程才释放任务表；
    // task.child 仍存在（停止未确认/看门狗后 close 未到）时保留，供停止确认观察。
    const finishTask = () => {
      task.active = false;
      releaseStlinkSlot(task);
    };
    for (let i = 0; i < segs.length; i++) {
      // 段间取消（2C-2 AC-05）：收到取消后不启动后续段，任务层面停止。
      if (task.cancelRequested) {
        finishTask();
        return { ok: false, cancelled: true, code: -1, error: `已中止（段 ${i + 1} 未启动）`, output: logs.join('\n') };
      }
      const seg = segs[i];
      const tmp = path.join(app.getPath('temp'), `px4-stlink-${process.pid}-${Date.now()}-${i}.bin`);
      try {
        fs.writeFileSync(tmp, Buffer.from(seg.data));
      } catch (err) {
        finishTask();
        return { ok: false, error: `写临时文件失败：${err.message || err}`, output: logs.join('\n') };
      }
      const args = ['-c', 'port=SWD', 'mode=UR'];
      if (sn) args.push(`sn=${sn}`);
      // 只在第一段擦一次：-e all 是全片擦除，多段各擦一遍纯属浪费且第二段会白写
      if (i === 0 && erase) args.push('-e', 'all');
      args.push('-w', tmp, addrHex(seg.address));
      if (verify) args.push('-v');
      // -g 让芯片写完直接从 Flash 启动；只有最后一段（全部写完）才加。
      // 跳转地址由渲染层按「有 bootloader 段就跳 bootloader」给出：
      // 跳 0x08000000 是已验证可用的路径，bootloader 起来后再自己拉起应用。
      if (run && i === segs.length - 1) {
        args.push('-g', addrHex(runAddress ?? segs[segs.length - 1].address));
      }
      const logStart = logs.length;
      const code = await runOne(tmp, args, seg.data.length);
      doneBytes += seg.data.length;
      // 只看本次调用新增的日志：用累积日志会让第 1 段的「校验成功」掩盖第 2 段的失败
      const text = logs.slice(logStart).join('\n');
      const segVerified = /Download verified successfully|Verified successfully/i.test(text);
      const segRan = /(RUNNING Program|Run program|Running program|运行程序|Automatic program start|自动程序启动|Start operation achieved)/i.test(text);
      verified = verified || segVerified;
      ran = ran || segRan;
      // 写完跑 -g 时设备复位会把 CLI 的退出码带成非 0（与 DFU 路径同款），以输出为准
      const segOk = code === 0 || segVerified || (run && i === segs.length - 1 && segRan);
      if (!segOk) {
        finishTask();
        return {
          ok: false,
          cancelled: task.cancelRequested === true,
          code,
          error: code === -2 ? 'CLI 超时被终止' : `第 ${i + 1} 段写入失败（退出码 ${code}）`,
          output: text,
        };
      }
    }
    send({ pct: 100, phase: '完成' });
    finishTask();
    return { ok: true, cancelled: task.cancelRequested === true, verified, ran, code: 0, output: logs.join('\n') };
  });

  // 中止当前 ST-LINK 烧录（2C-2）：与 cube:flash-bootloader-abort 同款
  // "真实停止确认"模型——kill 请求本身不是停止证据，只有观察到真实退出
  // 证据（close / exitCode / signalCode）才返回 stopped:true。
  ipcMain.handle('cube:stlink-abort', async () => {
    const task = stlinkTask;
    if (!task) return { ok: true, stopped: true, reason: 'not_running' };
    if (!task.active && !task.child) {
      // 任务已彻底结束（无进程、无未确认退出）：幂等确认。
      if (stlinkTask === task) stlinkTask = null;
      return { ok: true, stopped: true, reason: 'not_running' };
    }
    // 先置取消标记：段间时阻止后续段启动（任务层面停止，2C-2 §4.3）。
    task.cancelRequested = true;
    const child = task.child;
    if (!child) {
      // 任务在段间且无子进程：不存在需要停止的进程 → 进程层停止确认成立；
      // 任务层由 cancelRequested 保证不再启动后续段。
      return { ok: true, stopped: true, reason: 'no_active_process' };
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      // 退出状态已写入（close 尚未派发的窗口）：真实退出证据成立。
      if (task.child === child) task.child = null;
      if (!task.active) releaseStlinkSlot(task);
      return { ok: true, stopped: true, reason: 'exited' };
    }
    const result = await new Promise((resolve) => {
      let done = false;
      const finish = (r) => { if (!done) { done = true; resolve(r); } };
      child.once('close', () => finish({ ok: true, stopped: true, reason: 'exited' }));
      try {
        child.kill('SIGKILL');
        try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch (_) { /* noop */ }
        // 观察窗口与 bootloader abort 一致：3 秒无退出证据 → 未确认。
        setTimeout(() => finish({ ok: false, stopped: false, reason: 'timeout' }), 3000);
      } catch (_) {
        // kill 抛错 ≠ 进程已停：继续观察 close，窗口内无证据同样未确认。
        setTimeout(() => finish({ ok: false, stopped: false, reason: 'kill_error' }), 3000);
      }
    });
    // 停止未确认（stopped:false）：句柄保留，供后续退出观察/再次取消；
    // 只有确认退出才按身份清理。
    if (result.stopped && task.child === child) {
      task.child = null;
      if (!task.active) releaseStlinkSlot(task);
    }
    return result;
  });

  // IO/Main 烧录执行互斥（2C-3）：渲染层入口申请/释放统一经主进程裁决；
  // handler 内部 acquireFlash 为最终防线（UI 与主进程不一致时仍拒绝非法启动）。
  ipcMain.handle('cube:flash-acquire', (event, owner, taskId = null) => acquireFlash(owner, taskId));
  ipcMain.handle('cube:flash-release', (event, owner, taskId = null) => releaseFlash(owner, taskId));

  // 烧录流程中需要自动等待 bootloader 串口。requestPort 必须带用户手势，
  // 这里由主进程以 userGesture=true 代调用；select-serial-port 会自动选中 PX4 端口。
  // 进程重启后本地服务端口会变（origin 变化），WebUSB 授权会丢失。
  // 写完 bootloader 需要 DETACH 时若拿不到设备，用这个带用户手势的请求补授权。
  ipcMain.handle('usb:request', async () => {
    if (!mainWindow) return { ok: false, result: 'no-window' };
    try {
      const result = await mainWindow.webContents.executeJavaScript(
        'navigator.usb.requestDevice({ filters: [{ vendorId: 0x0483, productId: 0xdf11 }] })'
        + '.then((d) => (d ? "ok" : "empty"))'
        + '.catch((e) => "err:" + ((e && e.name) || "Error") + ":" + ((e && e.message) || e))',
        true,
      );
      return { ok: result === 'ok', result: String(result) };
    } catch (err) {
      return { ok: false, result: String((err && err.message) || err) };
    }
  });

  ipcMain.handle('serial:request', async (_e, options = {}) => {
    if (!mainWindow) return { ok: false, result: 'no-window' };
    serialAutoMode = Boolean(options && options.auto);
    try {
      // 把 requestPort 拿到的 SerialPort 存回页面，自动连接可直接用它，
      // 避免 getPorts() 里残留的已拔掉设备被再次选中。
      const result = await mainWindow.webContents.executeJavaScript(
        '(window.__serialAutoGranted = null, navigator.serial.requestPort()'
        + '.then((p) => { window.__serialAutoGranted = p || null; return p ? "ok" : "empty"; })'
        + '.catch((e) => "err:" + ((e && e.name) || "Error") + ":" + ((e && e.message) || e)))',
        true,
      );
      return { ok: result === 'ok', result: String(result) };
    } catch (err) {
      return { ok: false, result: String((err && err.message) || err) };
    } finally {
      serialAutoMode = false;
    }
  });

  ipcMain.handle('file:pick', async (_e, options = {}) => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: options.title || '选择文件',
      defaultPath: options.defaultPath || lastPickDir(),
      properties: ['openFile'],
      filters: options.filters || [{ name: '所有文件', extensions: ['*'] }],
    });
    if (result.canceled || !result.filePaths.length) return null;
    const filePath = result.filePaths[0];
    if (!path.isAbsolute(filePath)) return null;
    const dir = path.dirname(filePath);
    if (loadSettings().lastPickDir !== dir) {
      loadSettings().lastPickDir = dir;
      saveSettings();
    }
    return filePath;
  });

  ipcMain.handle('file:read', async (_e, filePath) => {
    if (typeof filePath !== 'string' || !filePath) throw new Error('无效路径');
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) throw new Error('不是文件');
    if (stat.size > 64 * 1024 * 1024) throw new Error('文件超过 64 MB，拒绝读取');
    const buf = await fsp.readFile(filePath);
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    return {
      name: path.basename(filePath),
      path: filePath,
      size: buf.length,
      sha256,
      mtime: stat.mtime.toISOString(),
      data: new Uint8Array(buf),
    };
  });

  ipcMain.handle('report:save', async (_e, { defaultName, text, ext = 'txt' }) => {
    const e = String(ext || 'txt').toLowerCase();
    const filters = e === 'json'
      ? [{ name: 'JSON', extensions: ['json'] }]
      : [{ name: '文本', extensions: ['txt'] }, { name: 'Markdown', extensions: ['md'] }];
    const result = await dialog.showSaveDialog(mainWindow, {
      title: '保存检测报告',
      defaultPath: path.join(app.getPath('documents'), defaultName || '检测报告.txt'),
      filters,
    });
    if (result.canceled || !result.filePath) return null;
    await fsp.writeFile(result.filePath, text, 'utf-8');
    return result.filePath;
  });

  // 数字签名状态：公钥信任清单可管理，但签名/验签功能仍未开放。
  ipcMain.handle('evidence:signing-status', async (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) {
      return { ok: false, state: 'UNAUTHORIZED_CALLER', signingEnabled: false };
    }
    const secureStorageAvailable = await evidenceSafeStorageAvailable();
    try {
      const store = await readEvidenceTrustStore();
      const summary = evidenceTrustSummary(store);
      let signerSummary = { total: 0, active: 0, rotated: 0, revoked: 0 };
      let signerState = 'NOT_CONFIGURED';
      let signerError = '';
      try {
        const signerStore = await readEvidenceSignerStore();
        signerSummary = evidenceSignerSummary(signerStore);
        signerState = signerSummary.active ? 'ACTIVE_SIGNER_CONFIGURED'
          : signerSummary.total ? 'NO_ACTIVE_SIGNER' : 'NOT_CONFIGURED';
      } catch (signerErr) {
        signerState = 'STORE_ERROR';
        signerError = signerErr?.message || String(signerErr);
      }
      return {
        ok: true, algorithm: 'Ed25519',
        secureStorage: secureStorageAvailable ? 'AVAILABLE' : 'UNAVAILABLE',
        keyState: signerState, signers: signerSummary, signerError,
        trustState: summary.active ? 'TRUSTED_KEYS_CONFIGURED' : 'NO_ACTIVE_TRUST_ANCHOR',
        trustedKeys: summary,
        signingEnabled: false, verificationEnabled: false,
        reason: '签名者身份与本地加密密钥库可管理；报告签名/验签仍关闭。密钥丢失不提供恢复保证。',
      };
    } catch (err) {
      return {
        ok: false, state: 'TRUST_STORE_ERROR',
        secureStorage: secureStorageAvailable ? 'AVAILABLE' : 'UNAVAILABLE',
        keyState: 'NOT_CONFIGURED', trustState: 'STORE_ERROR',
        signingEnabled: false, verificationEnabled: false,
        reason: err?.message || String(err),
      };
    }
  });

  // 签名者身份/私钥生命周期管理。任何私钥操作都只在主进程进行；不提供签名/验签 IPC。
  ipcMain.handle('evidence:signer-manage', async (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) {
      return { ok: false, state: 'UNAUTHORIZED_CALLER' };
    }
    let store;
    try { store = await readEvidenceSignerStore(); }
    catch (err) { return { ok: false, state: 'SIGNER_STORE_ERROR', message: err?.message || String(err) }; }
    const active = store.signers.find((entry) => entry.status === 'ACTIVE');
    const choices = ['创建/轮换签名者'];
    if (active) choices.push('导出活动公钥', '吊销活动签名者');
    choices.push('查看签名者', '关闭');
    const choice = await dialog.showMessageBox(mainWindow, {
      type: 'info', title: '签名者身份与密钥管理',
      message: '私钥仅在本机主进程中加密保存；此功能不会签名或验证任何报告。',
      detail: '密钥绑定当前操作系统用户的安全存储。更换电脑、系统账户或安全存储丢失可能导致私钥永久不可恢复；当前没有备份/恢复机制。',
      buttons: choices, defaultId: choices.length - 1, cancelId: choices.length - 1,
    });
    const action = choices[choice.response];
    if (action === '查看签名者') {
      const lines = store.signers.length
        ? store.signers.map((entry) => `${entry.status} · ${entry.label}\nID: ${entry.id}\nSHA-256: ${entry.fingerprint}\n创建: ${entry.createdAt}${entry.rotatedAt ? `\n轮换: ${entry.rotatedAt}` : ''}${entry.revokedAt ? `\n吊销: ${entry.revokedAt}` : ''}`).join('\n\n')
        : '尚未配置签名者。';
      await dialog.showMessageBox(mainWindow, { type: 'info', title: '签名者记录', message: `${store.signers.length} 条记录`, detail: lines, buttons: ['关闭'] });
      return { ok: true, state: 'LISTED', summary: evidenceSignerSummary(store) };
    }
    if (action === '创建/轮换签名者') {
      if (!await evidenceSafeStorageAvailable()) {
        return { ok: false, state: 'SECURE_STORAGE_UNAVAILABLE', message: '系统安全存储不可用或 Linux 后端不安全；拒绝生成/保存私钥。' };
      }
      const exportChoice = await dialog.showSaveDialog(mainWindow, {
        title: '选择签名者公钥导出位置，并在文件名中填写签名者标签',
        defaultPath: path.join(app.getPath('documents'), 'PIXhawk-Signer.pub.pem'),
        buttonLabel: '继续创建密钥',
        filters: [{ name: 'Ed25519 公钥 PEM', extensions: ['pem'] }],
      });
      if (exportChoice.canceled || !exportChoice.filePath) return { ok: true, state: 'CANCELLED' };
      const baseName = path.basename(exportChoice.filePath).replace(/\.pem$/i, '').replace(/\.pub$/i, '').trim();
      const label = baseName.slice(0, 120);
      if (!label || label === '.' || label === '..') {
        return { ok: false, state: 'INVALID_LABEL', message: '请在导出文件名中填写有效的签名者标签。' };
      }
      const pair = crypto.generateKeyPairSync('ed25519');
      const publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' });
      const privateKeyPem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' });
      const fingerprint = evidenceKeyFingerprint(pair.publicKey);
      const confirm = await dialog.showMessageBox(mainWindow, {
        type: 'warning', title: '确认创建本机签名者密钥',
        message: `签名者标签：${label}`,
        detail: `算法：Ed25519\nSHA-256 公钥指纹：\n${fingerprint}\n\n私钥将只以 safeStorage 加密形式保存在本机。请确认当前操作员有权建立该签名者身份。密钥丢失/换机后无法由本工具恢复。公钥文件只提供公开材料，不会自动加入可信清单。\n\n此操作不会启用报告签名或验签。`,
        buttons: ['确认创建并导出公钥', '取消'], defaultId: 1, cancelId: 1,
      });
      if (confirm.response !== 0) return { ok: true, state: 'CANCELLED', fingerprint };
      try {
        await atomicWriteEvidenceFile(exportChoice.filePath, publicKeyPem);
        if (active) {
          active.status = 'ROTATED';
          active.rotatedAt = new Date().toISOString();
        }
        store.signers.push({
          id: crypto.randomUUID(), label, algorithm: 'Ed25519', fingerprint,
          publicKeyPem, privateKeyPem, status: 'ACTIVE',
          createdAt: new Date().toISOString(), rotatedAt: null, revokedAt: null,
        });
        await writeEvidenceSignerStore(store);
      } catch (err) {
        return { ok: false, state: 'SIGNER_SAVE_FAILED', message: err?.message || String(err), fingerprint };
      }
      return { ok: true, state: 'SIGNER_CREATED', fingerprint, label, summary: evidenceSignerSummary(store) };
    }
    if (action === '导出活动公钥' && active) {
      const picked = await dialog.showSaveDialog(mainWindow, {
        title: '导出签名者公开密钥（不含私钥）',
        defaultPath: path.join(app.getPath('documents'), `${active.label}.pub.pem`),
        filters: [{ name: 'Ed25519 公钥 PEM', extensions: ['pem'] }],
      });
      if (picked.canceled || !picked.filePath) return { ok: true, state: 'CANCELLED' };
      await atomicWriteEvidenceFile(picked.filePath, active.publicKeyPem);
      return { ok: true, state: 'PUBLIC_KEY_EXPORTED', fingerprint: active.fingerprint };
    }
    if (action === '吊销活动签名者' && active) {
      const confirm = await dialog.showMessageBox(mainWindow, {
        type: 'warning', title: '吊销本机签名者',
        message: `确认吊销 ${active.label}？`,
        detail: `SHA-256: ${active.fingerprint}\n吊销后不再作为活动签名者；历史密钥材料保留在加密库中，但报告签名功能仍关闭。`,
        buttons: ['确认吊销', '取消'], defaultId: 1, cancelId: 1,
      });
      if (confirm.response !== 0) return { ok: true, state: 'CANCELLED' };
      active.status = 'REVOKED';
      active.revokedAt = new Date().toISOString();
      await writeEvidenceSignerStore(store);
      return { ok: true, state: 'SIGNER_REVOKED', fingerprint: active.fingerprint, summary: evidenceSignerSummary(store) };
    }
    return { ok: true, state: 'CLOSED' };
  });

  // 导入流程只接受 Ed25519 SPKI 公钥 PEM；导入前展示完整 SHA-256 指纹并要求明确确认。
  ipcMain.handle('evidence:trust-manage', async (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) {
      return { ok: false, state: 'UNAUTHORIZED_CALLER' };
    }
    let store;
    try { store = await readEvidenceTrustStore(); }
    catch (err) { return { ok: false, state: 'TRUST_STORE_ERROR', message: err?.message || String(err) }; }
    const active = store.keys.filter((entry) => entry.status === 'ACTIVE');
    const choices = ['导入公钥'];
    if (active.length) choices.push('吊销公钥');
    choices.push('查看清单', '关闭');
    const choice = await dialog.showMessageBox(mainWindow, {
      type: 'info', title: '证据报告可信公钥管理',
      message: '可信公钥仅用于未来的报告签名验证。请通过独立可信渠道核对完整 SHA-256 指纹。',
      detail: '导入公钥不会启用签名或验签。吊销操作会保留历史记录，不会删除审计信息。',
      buttons: choices, defaultId: choices.length - 1, cancelId: choices.length - 1,
    });
    const action = choices[choice.response];
    if (action === '查看清单') {
      const lines = store.keys.length
        ? store.keys.map((entry) => `${entry.status} · ${entry.label}\nSHA-256: ${entry.fingerprint}\n创建: ${entry.createdAt}${entry.revokedAt ? `\n吊销: ${entry.revokedAt}` : ''}`).join('\n\n')
        : '可信公钥清单为空。';
      await dialog.showMessageBox(mainWindow, { type: 'info', title: '可信公钥清单', message: `${store.keys.length} 条记录（有效 ${active.length}）`, detail: lines, buttons: ['关闭'] });
      return { ok: true, state: 'LISTED', summary: evidenceTrustSummary(store) };
    }
    if (action === '导入公钥') {
      const picked = await dialog.showOpenDialog(mainWindow, {
        title: '选择 Ed25519 公钥 PEM（仅 PUBLIC KEY）',
        properties: ['openFile'], filters: [{ name: 'PEM 公钥', extensions: ['pem', 'pub', 'key', 'txt'] }],
      });
      if (picked.canceled || !picked.filePaths.length) return { ok: true, state: 'CANCELLED' };
      const filePath = picked.filePaths[0];
      const stat = await fsp.stat(filePath);
      if (!stat.isFile() || stat.size > 64 * 1024) return { ok: false, state: 'INVALID_FILE', message: '公钥文件必须是小于 64 KB 的普通文件。' };
      const pem = await fsp.readFile(filePath, 'utf8');
      if (!pem.includes('-----BEGIN PUBLIC KEY-----') || /-----BEGIN (?:.* )?PRIVATE KEY-----/.test(pem)) {
        return { ok: false, state: 'INVALID_KEY', message: '仅接受 -----BEGIN PUBLIC KEY----- 格式；拒绝私钥或其他 PEM 类型。' };
      }
      let key;
      try { key = crypto.createPublicKey(pem); }
      catch (err) { return { ok: false, state: 'INVALID_KEY', message: err?.message || String(err) }; }
      if (key.asymmetricKeyType !== 'ed25519') return { ok: false, state: 'UNSUPPORTED_KEY_TYPE', message: '仅支持 Ed25519 公钥。' };
      const fingerprint = evidenceKeyFingerprint(key);
      if (store.keys.some((entry) => entry.fingerprint === fingerprint)) {
        return { ok: false, state: 'DUPLICATE_KEY', fingerprint, message: '该指纹已存在；如已吊销，不允许通过重复导入自动恢复信任。' };
      }
      const confirmation = await dialog.showMessageBox(mainWindow, {
        type: 'warning', title: '确认信任此公钥',
        message: '请先通过独立可信渠道核对以下完整 SHA-256 指纹。',
        detail: `文件: ${path.basename(filePath)}\n算法: Ed25519\nSHA-256: ${fingerprint}\n\n只有在指纹已被独立核验后才确认。仅凭文件来源或文件名不能建立信任。`,
        buttons: ['已独立核对，加入可信清单', '取消'], defaultId: 1, cancelId: 1,
      });
      if (confirmation.response !== 0) return { ok: true, state: 'CANCELLED', fingerprint };
      store.keys.push({
        fingerprint, algorithm: 'Ed25519', label: path.basename(filePath).slice(0, 120),
        status: 'ACTIVE', publicKeyPem: key.export({ type: 'spki', format: 'pem' }),
        createdAt: new Date().toISOString(), revokedAt: null,
      });
      await writeEvidenceTrustStore(store);
      return { ok: true, state: 'IMPORTED_AND_TRUSTED', fingerprint, summary: evidenceTrustSummary(store) };
    }
    if (action === '吊销公钥') {
      const buttons = active.map((entry) => `${entry.label.slice(0, 28)} · ${entry.fingerprint.slice(0, 12)}`);
      buttons.push('取消');
      const selection = await dialog.showMessageBox(mainWindow, {
        type: 'warning', title: '选择要吊销的公钥',
        message: '吊销后该公钥不再属于有效信任集合；历史记录仍保留。',
        detail: active.map((entry) => `${entry.label}\nSHA-256: ${entry.fingerprint}`).join('\n\n'),
        buttons, defaultId: buttons.length - 1, cancelId: buttons.length - 1,
      });
      const selected = active[selection.response];
      if (!selected) return { ok: true, state: 'CANCELLED' };
      const confirm = await dialog.showMessageBox(mainWindow, {
        type: 'warning', title: '确认吊销公钥',
        message: '确认将此公钥标记为 REVOKED？',
        detail: `SHA-256: ${selected.fingerprint}\n吊销记录将保留，不会删除历史证据。`,
        buttons: ['确认吊销', '取消'], defaultId: 1, cancelId: 1,
      });
      if (confirm.response !== 0) return { ok: true, state: 'CANCELLED' };
      selected.status = 'REVOKED';
      selected.revokedAt = new Date().toISOString();
      await writeEvidenceTrustStore(store);
      return { ok: true, state: 'REVOKED', fingerprint: selected.fingerprint, summary: evidenceTrustSummary(store) };
    }
    return { ok: true, state: 'CLOSED' };
  });

  ipcMain.handle('fw:releases', async (_e, { force = false } = {}) => {
    try {
      const list = await fetchFwChannels(Boolean(force));
      const reachable = list.some((c) => c.app?.ok || c.bootloader?.ok);
      return {
        ok: reachable,
        channels: list,
        updatedAt: fwChannelCache.at,
        error: reachable ? '' : (fwChannelError || '无法连接 PX4 构建服务器'),
      };
    } catch (err) {
      return {
        ok: false,
        channels: fwChannelCache.list,
        updatedAt: fwChannelCache.at,
        error: `获取 PX4 固件通道失败：${err.message || err}`,
      };
    }
  });

  ipcMain.handle('fw:download', async (event, payload = {}) => {
    try {
      return await downloadFirmwareAsset(event.sender, payload);
    } catch (err) {
      return { ok: false, error: String(err.message || err) };
    }
  });

  ipcMain.handle('ap:boards', async (_e, { vehicle, channel } = {}) => {
    try {
      return { ok: true, list: await apListBoards(vehicle, channel) };
    } catch (err) {
      return { ok: false, list: [], error: String(err.message || err) };
    }
  });

  ipcMain.handle('ap:info', async (_e, payload = {}) => {
    try {
      return await apInfo(payload);
    } catch (err) {
      return { ok: false, error: String(err.message || err) };
    }
  });

  ipcMain.handle('ap:download', async (event, payload = {}) => {
    try {
      return await downloadApAsset(event.sender, payload);
    } catch (err) {
      return { ok: false, error: String(err.message || err) };
    }
  });

  ipcMain.handle('net:ping', async (_e, host) => {
    if (typeof host !== 'string' || !/^[0-9a-fA-F:.]+$/.test(host)) {
      return { ok: false, output: '非法地址' };
    }
    return new Promise((resolve) => {
      const args = process.platform === 'win32'
        ? ['-n', '4', '-w', '1000', host]
        : ['-c', '4', '-W', '1', host];
      execFile('ping', args, { timeout: 15000, windowsHide: true }, (err, stdout) => {
        resolve({ ok: !err, output: stdout || (err ? String(err) : '') });
      });
    });
  });

  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    platform: process.platform,
    userData: app.getPath('userData'),
  }));

  ipcMain.handle('app:open-devtools', () => {
    if (mainWindow) mainWindow.webContents.openDevTools({ mode: 'detach' });
  });
}

// ---------------------------------------------------------------------------
// 生命周期
// ---------------------------------------------------------------------------

app.whenReady().then(async () => {
  await startStaticServer();
  installDeviceHandlers(session.defaultSession);
  registerIpc();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (server) { try { server.close(); } catch (_) { /* noop */ } }
  if (process.platform !== 'darwin') app.quit();
});

// 供 Stage 2A 自动化测试：注入假 child（验证取消/退出竞态）、直接注册 IPC handler
// （不走 app 生命周期）。运行时无副作用。
module.exports = {
  bootloaderChildren,
  registerIpc,
  // 2C-2：ST-LINK 单任务生命周期的测试注入/断言访问器
  get stlinkTaskRef() { return stlinkTask; },
  set stlinkTaskRef(v) { stlinkTask = v; },
  // 2C-3：IO/Main 执行互斥状态的测试断言访问器
  get flashExecutionRef() { return flashExecution; },
};
