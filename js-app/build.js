'use strict';

/**
 * 无依赖打包脚本：把本地 node_modules/electron/dist 复制成便携目录，
 * 应用代码放到 resources/app，不依赖 electron-packager 联网下载。
 *
 * 用法：node build.js
 * 产物：release/PIXhawkTesterJS/PIXhawkTesterJS.exe
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = __dirname;
const DIST = path.join(ROOT, 'node_modules', 'electron', 'dist');
const OUT = path.join(ROOT, 'release', 'PIXhawkTesterJS');
const APP = path.join(OUT, 'resources', 'app');
const EXE_FROM = path.join(OUT, 'electron.exe');
const EXE_TO = path.join(OUT, 'PIXhawkTesterJS.exe');

function fail(message) {
  console.error(`[build] ${message}`);
  process.exit(1);
}

if (!fs.existsSync(path.join(DIST, 'electron.exe'))) {
  fail('找不到 node_modules/electron/dist，请先运行 npm install');
}

console.log(`[build] 清理 ${OUT}`);
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(APP, { recursive: true });

console.log('[build] 复制 Electron 运行时…');
fs.cpSync(DIST, OUT, { recursive: true });

// 有 resources/app 时 Electron 会忽略 default_app，删掉避免误判入口
fs.rmSync(path.join(OUT, 'resources', 'default_app.asar'), { force: true });

for (const file of ['main.js', 'preload.js', 'package.json']) {
  fs.copyFileSync(path.join(ROOT, file), path.join(APP, file));
}
fs.cpSync(path.join(ROOT, 'app'), path.join(APP, 'app'), { recursive: true });

// 随附 STM32CubeProgrammer CLI（与 resources/app 同级，运行时经 process.resourcesPath 定位）
const VENDOR = path.join(ROOT, 'vendor', 'stm32cubeprogrammer');
if (fs.existsSync(VENDOR)) {
  console.log('[build] 复制随附 STM32CubeProgrammer CLI…');
  fs.cpSync(VENDOR, path.join(OUT, 'resources', 'stm32cubeprogrammer'), { recursive: true });
}

fs.renameSync(EXE_FROM, EXE_TO);

// 便携版：告诉用户产物与启动方式
fs.writeFileSync(path.join(OUT, '启动说明.txt'),
  'PIXhawk 6X 产线检测工具（JavaScript/Electron 版）\r\n'
  + '直接双击 PIXhawkTesterJS.exe 启动，无需安装。\r\n'
  + '串口/DFU 权限由系统弹窗授权；首次使用请选择飞控串口。\r\n', 'utf8');

console.log(`[build] 完成：${EXE_TO}`);
