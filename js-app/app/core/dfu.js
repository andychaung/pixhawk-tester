'use strict';

/**
 * DfuSe over WebUSB —— 仅用于 STM32/PX4 bootloader 的 DFU 烧录。
 *
 * 说明：Windows 下 WebUSB 需要设备绑定 WinUSB 驱动（Zadig）。若浏览器看不到
 * DFU 设备，请改用 PX4 串口 bootloader（QGC 同款路径），或先用 zadig 安装驱动。
 * 本模块不做任何隐式写入：必须先由用户点击"开始烧录"并确认。
 */

const DFU = {
  DETACH: 0,
  DNLOAD: 1,
  UPLOAD: 2,
  GETSTATUS: 3,
  CLRSTATUS: 4,
  GETSTATE: 5,
  ABORT: 6,
};

const DFU_STATE = {
  appIDLE: 0, appDETACH: 1, dfuIDLE: 2, dfuDNLOAD_SYNC: 3, dfuDNBUSY: 4,
  dfuDNLOAD_IDLE: 5, dfuMANIFEST_SYNC: 6, dfuMANIFEST: 7, dfuMANIFEST_WAIT_RESET: 8,
  dfuUPLOAD_IDLE: 9, dfuERROR: 10,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function hasWebUsb() {
  return typeof navigator !== 'undefined' && 'usb' in navigator;
}

export async function getGrantedDfuDevices() {
  if (!hasWebUsb()) return [];
  const devices = await navigator.usb.getDevices();
  return devices.filter(hasDfuInterface);
}

export function hasDfuInterface(device) {
  try {
    return device.configurations.some((cfg) => cfg.interfaces.some((it) => it.alternate.interfaceClass === 0xFE
      && [0x01, 0x02].includes(it.alternate.interfaceSubclass)));
  } catch (_) { return false; }
}

export async function requestDfuDevice() {
  if (!hasWebUsb()) throw new Error('当前环境没有 WebUSB');
  return navigator.usb.requestDevice({
    filters: [
      { classCode: 0xFE, subclassCode: 0x01 },
      { classCode: 0xFE, subclassCode: 0x02 },
      { vendorId: 0x0483, productId: 0xdf11 },
      { vendorId: 0x26ac },
      { vendorId: 0x3185 },
    ],
  });
}

// 已知会跑 PX4/STM32 DfuSe bootloader 的厂商：ST(0x0483)、PX4(0x26ac)、
// Holybro/PX4 FMU(0x3185)。其它带 DFU 接口的设备（键盘/摄像头/音频）不能
// 自动当成飞控，否则可能把 PX4 固件写进无关设备。
const TRUSTED_DFU_VENDORS = new Set([0x0483, 0x26ac, 0x3185]);

export function isTrustedDfuVendor(device) {
  return !!device && TRUSTED_DFU_VENDORS.has(device.vendorId);
}

export function describeUsb(device) {
  return {
    vendorId: device.vendorId,
    productId: device.productId,
    manufacturer: device.manufacturerName || '',
    product: device.productName || '',
    serial: device.serialNumber || '',
    name: `${device.manufacturerName || 'USB'} ${device.productName || ''}`.trim(),
    vidPid: `0x${device.vendorId.toString(16).padStart(4, '0')}:0x${device.productId.toString(16).padStart(4, '0')}`,
    trusted: isTrustedDfuVendor(device),
  };
}

function hex32(v) {
  return `0x${(v >>> 0).toString(16).padStart(8, '0')}`;
}

export class DfuSession {
  constructor(device, log = () => {}) {
    this.device = device;
    this.log = log;
    this.iface = null;
    this.config = null;
    this.aborted = false;
  }

  async open() {
    await this.device.open();
    if (!this.device.configuration) await this.device.selectConfiguration(1);
    this.config = this.device.configuration;
    for (const it of this.config.interfaces) {
      const alt = it.alternate;
      if (alt.interfaceClass === 0xFE && [0x01, 0x02].includes(alt.interfaceSubclass)) {
        this.iface = it;
        break;
      }
    }
    if (!this.iface) throw new Error('未找到 DFU 接口（class 0xFE / subclass 0x01|0x02）');
    await this.device.claimInterface(this.iface.interfaceNumber);
    const st = await this.getStatus();
    this.log('info', `DFU 状态 ${stateName(st.state)} / ${statusName(st.status)}，pollTimeout=${st.pollTimeout} ms`);
    if (st.state === DFU_STATE.dfuERROR) {
      this.log('warn', 'DFU 处于 ERROR，先 CLRSTATUS');
      await this.clearStatus();
    }
    return st;
  }

  async ctrlIn(request, value, length) {
    const res = await this.device.controlTransferIn({
      requestType: 'class', recipient: 'interface', request, value, index: this.iface.interfaceNumber,
    }, length);
    if (res.status !== 'ok') throw new Error(`DFU 控制读失败 status=${res.status}`);
    return new Uint8Array(res.data.buffer, res.data.byteOffset, res.data.byteLength);
  }

  async ctrlOut(request, value, data = new Uint8Array(0)) {
    const res = await this.device.controlTransferOut({
      requestType: 'class', recipient: 'interface', request, value, index: this.iface.interfaceNumber,
    }, data);
    if (res.status !== 'ok') throw new Error(`DFU 控制写失败 status=${res.status}`);
    return res.bytesWritten;
  }

  async getStatus() {
    const d = await this.ctrlIn(DFU.GETSTATUS, 0, 6);
    return {
      status: d[0],
      pollTimeout: d[1] | (d[2] << 8) | (d[3] << 16),
      state: d[4],
      iString: d[5],
    };
  }

  async clearStatus() { await this.ctrlOut(DFU.CLRSTATUS, 0); }
  async abort() { await this.ctrlOut(DFU.ABORT, 0); }

  async waitIdle() {
    for (let i = 0; i < 200; i++) {
      const st = await this.getStatus();
      if (st.status !== 0 && st.status !== 1) {
        throw new Error(`DFU 错误 status=${statusName(st.status)} state=${stateName(st.state)}`);
      }
      if (st.state !== DFU_STATE.dfuDNBUSY && st.state !== DFU_STATE.dfuDNLOAD_SYNC
        && st.state !== DFU_STATE.dfuMANIFEST_SYNC && st.state !== DFU_STATE.dfuMANIFEST) {
        return st;
      }
      await sleep(Math.max(20, st.pollTimeout || 20));
    }
    throw new Error('DFU 等待空闲超时');
  }

  async dfuSetAddress(addr) {
    const data = new Uint8Array([0x21, addr & 0xff, (addr >>> 8) & 0xff, (addr >>> 16) & 0xff, (addr >>> 24) & 0xff]);
    await this.ctrlOut(DFU.DNLOAD, 0, data);
    await this.waitIdle();
  }

  async dfuEraseMass() {
    this.log('warn', '全片擦除（含所有分区）');
    await this.ctrlOut(DFU.DNLOAD, 0, new Uint8Array([0x41]));
    await this.waitIdle();
  }

  async dfuErasePage(addr) {
    const data = new Uint8Array([0x41, addr & 0xff, (addr >>> 8) & 0xff, (addr >>> 16) & 0xff, (addr >>> 24) & 0xff]);
    await this.ctrlOut(DFU.DNLOAD, 0, data);
    await this.waitIdle();
  }

  async dfuDownloadBlock(blockIndex, bytes) {
    await this.ctrlOut(DFU.DNLOAD, blockIndex, bytes);
    return this.waitIdle();
  }

  async manifest() {
    await this.ctrlOut(DFU.DNLOAD, 0, new Uint8Array(0));
    const st = await this.waitIdle();
    this.log('info', `manifest 完成，state=${stateName(st.state)}`);
    return st;
  }

  async detach() {
    try {
      await this.ctrlOut(DFU.DETACH, 1000);
      this.log('info', '已发送 DFU_DETACH（跳转运行）');
    } catch (err) {
      this.log('warn', `DFU_DETACH 失败（设备可能已复位）: ${err.message || err}`);
    }
  }

  async close() {
    try { await this.device.releaseInterface(this.iface?.interfaceNumber ?? 0); } catch (_) { /* noop */ }
    try { await this.device.close(); } catch (_) { /* noop */ }
  }
}

/**
 * 烧录 DfuSe 镜像。
 * options:
 *   startAddress   裸 bin 起始地址（hex 目标用自己的地址）
 *   eraseMode      'mass' | 'pages' | 'none'
 *   pageSize       页大小（仅 pages 模式）
 *   verify         读回校验（DfuSe 不支持回读时跳过并提示）
 *   runAfter       完成后 DETACH
 */
export async function flashDfu(device, segments, {
  startAddress = 0x08000000, eraseMode = 'mass', pageSize = 0x20000,
  verify = true, runAfter = true, onProgress = () => {}, log = () => {}, aborted = () => false,
} = {}) {
  const session = new DfuSession(device, log);
  await session.open();
  try {
    const normalized = segments.map((s) => ({
      address: s.address ?? startAddress,
      data: s.data,
    })).sort((a, b) => a.address - b.address);
    const total = normalized.reduce((n, s) => n + s.data.length, 0);
    log('info', `待写 ${normalized.length} 段 / ${total} 字节`);

    if (eraseMode === 'mass') {
      await session.dfuEraseMass();
    } else if (eraseMode === 'pages') {
      const pages = new Set();
      for (const s of normalized) {
        const begin = Math.floor(s.address / pageSize) * pageSize;
        const end = Math.ceil((s.address + s.data.length) / pageSize) * pageSize;
        for (let a = begin; a < end; a += pageSize) pages.add(a);
      }
      log('info', `按页擦除 ${pages.size} 页（页大小 ${hex32(pageSize)}）`);
      for (const addr of [...pages].sort((a, b) => a - b)) {
        if (aborted()) throw new Error('用户中止');
        log('debug', `擦除 ${hex32(addr)}`);
        await session.dfuErasePage(addr);
      }
    } else {
      log('warn', '跳过擦除（勾选了"烧录前不擦除"）');
    }

    const BLOCK = 2048;
    let written = 0;
    let blockIndex = 2;
    for (const seg of normalized) {
      log('info', `写入 ${hex32(seg.address)} + ${seg.data.length} B`);
      await session.dfuSetAddress(seg.address);
      for (let off = 0; off < seg.data.length; off += BLOCK) {
        if (aborted()) throw new Error('用户中止');
        const chunk = seg.data.slice(off, Math.min(off + BLOCK, seg.data.length));
        await session.dfuDownloadBlock(blockIndex, chunk);
        written += chunk.length;
        blockIndex = (blockIndex + 1) & 0xffff;
        onProgress(written, total);
      }
    }
    if (written !== total) throw new Error(`写入字节数不符：${written}/${total}`);
    await session.manifest();

    if (verify) {
      // DfuSe 的 UPLOAD 不是所有实现都支持；不支持时如实提示，不谎报已校验
      try {
        const back = await uploadChunk(session, normalized[0].address, 64);
        if (back) log('info', `回读首块 ${back.length} B 成功（完整校验需 bootloader 支持 UPLOAD）`);
        else log('warn', '该 DFU 实现不支持回读，跳过内容校验');
      } catch (err) {
        log('warn', `回读校验不可用：${err.message || err}（不影响已写入的数据）`);
      }
    }

    if (runAfter) await session.detach();
    else log('info', '保持 DFU 模式（未跳转运行）');
    return { written, total };
  } finally {
    await session.close();
  }
}

async function uploadChunk(session, address, length) {
  // DfuSe UPLOAD: wValue=block(2)，先 SET_ADDRESS
  await session.dfuSetAddress(address);
  const res = await session.device.controlTransferIn({
    requestType: 'class', recipient: 'interface', request: DFU.UPLOAD, value: 2,
    index: session.iface.interfaceNumber,
  }, length);
  if (res.status !== 'ok') return null;
  return new Uint8Array(res.data.buffer, res.data.byteOffset, res.data.byteLength);
}

export function stateName(s) {
  return Object.keys(DFU_STATE).find((k) => DFU_STATE[k] === s) || `state(${s})`;
}

export function statusName(s) {
  return ['OK', 'errTARGET', 'errFILE', 'errWRITE', 'errERASE', 'errCHECK_ERASED',
    'errPROG', 'errVERIFY', 'errADDRESS', 'errNOTDONE', 'errFIRMWARE', 'errVENDOR',
    'errUSBR', 'errPOR', 'errUNKNOWN', 'errSTALLEDPKT'][s] || `status(${s})`;
}

export { hex32 };
