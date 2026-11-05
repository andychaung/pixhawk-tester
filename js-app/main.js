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

const { app, BrowserWindow, session, ipcMain, dialog, net } = require('electron');
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { execFile, spawn } = require('node:child_process');

const APP_ROOT = __dirname;
const WEB_ROOT = path.join(APP_ROOT, 'app');
const APP_TITLE = 'PIXhawk 6X 产线检测工具';

let mainWindow = null;
let server = null;
let serverPort = 0;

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
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      serverPort = server.address().port;
      resolve(serverPort);
    });
  });
}

// ---------------------------------------------------------------------------
// 串口 / USB 选择
// ---------------------------------------------------------------------------

let pendingSerial = null;   // { ports, callback, timer }
let pendingUsb = null;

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
    // 只有一个候选或能明确认出 PX4：直接选，不打断操作员
    if (ports.length === 1 || ports.filter(looksLikePixhawk).length === 1) {
      callback(preferred.portId);
      if (mainWindow) mainWindow.webContents.send('serial:auto-selected', preferred);
      return;
    }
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

const CUBE_CLI_PATHS = [
  process.env.STM32_PROGRAMMER_CLI,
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

  // 产线流程：bootloader 用 STM32CubeProgrammer 写入（ST 官方 DFU 实现），
  // 写完后复位让 bootloader 自己枚举串口，应用段再走 QGC 同款的 PX4 串口上传。
  ipcMain.handle('cube:info', () => {
    const cli = findCubeCli();
    return { ok: Boolean(cli), path: cli };
  });

  ipcMain.handle('cube:flash-bootloader', async (event, { data, address = 0x08000000 } = {}) => {
    const cli = findCubeCli();
    if (!cli) return { ok: false, error: '未找到 STM32_Programmer_CLI.exe（STM32CubeProgrammer）' };
    if (!data || !data.length) return { ok: false, error: 'bootloader 数据为空' };
    const tmp = path.join(app.getPath('temp'), `px4-boot-${process.pid}-${Date.now()}.bin`);
    try {
      fs.writeFileSync(tmp, Buffer.from(data));
    } catch (err) {
      return { ok: false, error: `写临时文件失败：${err.message || err}` };
    }
    // -e all 全片擦除：顺带清掉旧应用，bootloader 复位后才会停在 bootloader 等串口上传
    const addr = `0x${(Number(address) >>> 0).toString(16).padStart(8, '0')}`;
    // 不加 -rst：CLI 的 -rst 只在 ST-LINK/JTAG 下有效，走 USB DFU 会以
    // "Reset command is only available with JTAG/SWD debug interface" 失败（退出码 1），
    // 尽管镜像其实已经写完并校验通过。复位改由渲染进程用 DFU_DETACH 完成。
    const args = ['-c', 'port=USB1', '-e', 'all', '-w', tmp, addr, '-v'];
    const lines = [];
    let pending = '';
    const pushLine = (raw) => {
      const line = raw.replace(/\x1b\[[0-9;]*m/g, '').trimEnd();
      if (!line.trim()) return;
      lines.push(line);
      try { event.sender.send('cube:progress', line); } catch (_) { /* 渲染进程可能已关闭 */ }
    };
    // CLI 的进度条用 \r 原地刷新，且 chunk 边界可能落在半行中间：
    // 按 \r/\n 一起切，半行留到下一块，避免渲染端只看到碎片。
    const emit = (text) => {
      const parts = String(pending + text).split(/[\r\n]+/);
      pending = parts.pop() ?? '';
      for (const raw of parts) pushLine(raw);
    };
    const flush = () => { if (pending) { const p = pending; pending = ''; pushLine(p); } };
    const code = await new Promise((resolve) => {
      let settled = false;
      const done = (v) => { if (!settled) { settled = true; resolve(v); } };
      let child;
      try {
        child = spawn(cli, args, { windowsHide: true });
      } catch (err) {
        emit(`启动 CLI 失败：${err.message || err}`);
        done(-1);
        return;
      }
      const killTimer = setTimeout(() => {
        emit('CLI 超时（180 s），终止');
        try { child.kill(); } catch (_) { /* noop */ }
        done(-2);
      }, 180000);
      child.stdout.on('data', (b) => emit(b.toString('utf8')));
      child.stderr.on('data', (b) => emit(b.toString('utf8')));
      child.on('error', (err) => { clearTimeout(killTimer); flush(); emit(`CLI 错误：${err.message || err}`); done(-1); });
      child.on('close', (c) => { clearTimeout(killTimer); flush(); done(c); });
    });
    try { fs.unlinkSync(tmp); } catch (_) { /* noop */ }
    // 某些 CLI/ROM 组合会在写完并校验通过后仍返回非 0（例如复位类警告）。
    // 只要输出里明确 "Download verified successfully"，镜像就是可用的。
    const verified = /Download verified successfully/i.test(lines.join('\n'));
    return { ok: code === 0 || verified, verified, code, output: lines.join('\n') };
  });

  // 烧录流程中需要自动等待 bootloader 串口。requestPort 必须带用户手势，
  // 这里由主进程以 userGesture=true 代调用；select-serial-port 会自动选中 PX4 端口。
  ipcMain.handle('serial:request', async () => {
    if (!mainWindow) return { ok: false, result: 'no-window' };
    try {
      const result = await mainWindow.webContents.executeJavaScript(
        'navigator.serial.requestPort()'
        + '.then((p) => (p ? "ok" : "empty"))'
        + '.catch((e) => "err:" + ((e && e.name) || "Error") + ":" + ((e && e.message) || e))',
        true,
      );
      return { ok: result === 'ok', result: String(result) };
    } catch (err) {
      return { ok: false, result: String((err && err.message) || err) };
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

  ipcMain.handle('report:save', async (_e, { defaultName, text }) => {
    const result = await dialog.showSaveDialog(mainWindow, {
      title: '保存检测报告',
      defaultPath: path.join(app.getPath('documents'), defaultName || '检测报告.txt'),
      filters: [{ name: '文本', extensions: ['txt'] }, { name: 'Markdown', extensions: ['md'] }],
    });
    if (result.canceled || !result.filePath) return null;
    await fsp.writeFile(result.filePath, text, 'utf-8');
    return result.filePath;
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
