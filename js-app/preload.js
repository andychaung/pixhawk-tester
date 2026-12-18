'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('native', {
  pickFile: (options) => ipcRenderer.invoke('file:pick', options),
  readFile: (filePath) => ipcRenderer.invoke('file:read', filePath),
  saveReport: (payload) => ipcRenderer.invoke('report:save', payload),
  evidenceSigningStatus: () => ipcRenderer.invoke('evidence:signing-status'),
  evidenceTrustManage: () => ipcRenderer.invoke('evidence:trust-manage'),
  evidenceSignerManage: () => ipcRenderer.invoke('evidence:signer-manage'),
  ping: (host) => ipcRenderer.invoke('net:ping', host),
  appInfo: () => ipcRenderer.invoke('app:info'),
  openDevTools: () => ipcRenderer.invoke('app:open-devtools'),

  listFirmwareReleases: (options) => ipcRenderer.invoke('fw:releases', options),
  downloadFirmware: (payload) => ipcRenderer.invoke('fw:download', payload),
  onFirmwareProgress: (cb) => {
    const fn = (_e, info) => cb(info);
    ipcRenderer.on('fw:progress', fn);
    return () => ipcRenderer.removeListener('fw:progress', fn);
  },

  listApBoards: (payload) => ipcRenderer.invoke('ap:boards', payload),
  apInfo: (payload) => ipcRenderer.invoke('ap:info', payload),
  downloadApFirmware: (payload) => ipcRenderer.invoke('ap:download', payload),
  onApFirmwareProgress: (cb) => {
    const fn = (_e, info) => cb(info);
    ipcRenderer.on('ap:progress', fn);
    return () => ipcRenderer.removeListener('ap:progress', fn);
  },

  chooseSerial: (portId) => ipcRenderer.invoke('serial:choose', portId),
  requestSerialPort: (options) => ipcRenderer.invoke('serial:request', options),
  preferSerialVendor: (vid) => ipcRenderer.invoke('serial:prefer-vendor', vid),
  requestUsbDevice: () => ipcRenderer.invoke('usb:request'),
  chooseUsb: (deviceId) => ipcRenderer.invoke('usb:choose', deviceId),
  cubeCliInfo: () => ipcRenderer.invoke('cube:info'),
  probeDfuDevices: () => ipcRenderer.invoke('cube:probe-dfu'),
  flashBootloaderCli: (payload) => ipcRenderer.invoke('cube:flash-bootloader', payload),
  stlinkList: () => ipcRenderer.invoke('cube:stlink-list'),
  flashStlink: (payload) => ipcRenderer.invoke('cube:flash-stlink', payload),
  abortStlink: () => ipcRenderer.invoke('cube:stlink-abort'),
  abortCubeBootloader: (taskId) => ipcRenderer.invoke('cube:flash-bootloader-abort', taskId),
  // 2C-3 IO/Main 执行互斥：申请/释放经主进程裁决，状态广播驱动入口禁用
  acquireFlash: (owner, taskId) => ipcRenderer.invoke('cube:flash-acquire', owner, taskId),
  releaseFlash: (owner, taskId) => ipcRenderer.invoke('cube:flash-release', owner, taskId),
  onFlashMutex: (cb) => {
    const fn = (_e, v) => cb(v);
    ipcRenderer.on('flash:mutex', fn);
    return () => ipcRenderer.removeListener('flash:mutex', fn);
  },
  onCubeCliProgress: (cb) => {
    const fn = (_e, line) => cb(line);
    ipcRenderer.on('cube:progress', fn);
    return () => ipcRenderer.removeListener('cube:progress', fn);
  },
  onSerialPickRequest: (cb) => {
    const fn = (_e, ports) => cb(ports);
    ipcRenderer.on('serial:pick-request', fn);
    return () => ipcRenderer.removeListener('serial:pick-request', fn);
  },
  onSerialAutoSelected: (cb) => {
    const fn = (_e, port) => cb(port);
    ipcRenderer.on('serial:auto-selected', fn);
    return () => ipcRenderer.removeListener('serial:auto-selected', fn);
  },
  onUsbPickRequest: (cb) => {
    const fn = (_e, devices) => cb(devices);
    ipcRenderer.on('usb:pick-request', fn);
    return () => ipcRenderer.removeListener('usb:pick-request', fn);
  },
  onUsbAutoSelected: (cb) => {
    const fn = (_e, device) => cb(device);
    ipcRenderer.on('usb:auto-selected', fn);
    return () => ipcRenderer.removeListener('usb:auto-selected', fn);
  },
});
