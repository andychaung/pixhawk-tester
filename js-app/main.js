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

const { app, BrowserWindow, session, ipcMain, dialog } = require('electron');
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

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
  return /(pixhawk|px4|fmuv|px4 fmu|3dr|ardupilot|v6x)/.test(s)
    || [0x26ac, 0x2da3, 0x1209, 0x317d, 0x3185].includes(p.vendorId);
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

function registerIpc() {
  ipcMain.handle('serial:choose', (_e, portId) => { settleSerial(portId); return true; });
  ipcMain.handle('usb:choose', (_e, deviceId) => { settleUsb(deviceId); return true; });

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
