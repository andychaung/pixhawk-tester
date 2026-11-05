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

/** WebUSB 的控制传输没有超时参数；个别固件会一直 NAK，必须自己设上限。 */
function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}超时（${ms} ms），设备无响应`)), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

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
    await this.readFunctionalDescriptor();
    const st = await this.getStatus();
    this.log('info', `DFU 状态 ${stateName(st.state)} / ${statusName(st.status)}，pollTimeout=${st.pollTimeout} ms`);
    if (st.state === DFU_STATE.dfuERROR) {
      this.log('warn', 'DFU 处于 ERROR，先 CLRSTATUS');
      await this.clearStatus();
    }
    return st;
  }

  /**
   * 读配置描述符里的 DFU Functional Descriptor（type 0x21）。
   * wTransferSize 是设备允许的单次下载上限；超过它会被 STALL。
   */
  async readFunctionalDescriptor() {
    try {
      const res = await this.device.controlTransferIn({
        requestType: 'standard', recipient: 'device', request: 6, value: 0x0200, index: 0,
      }, 255);
      if (res.status !== 'ok') throw new Error(`status=${res.status}`);
      const b = new Uint8Array(res.data.buffer, res.data.byteOffset, res.data.byteLength);
      for (let i = 0; i < b.length;) {
        const len = b[i];
        const type = b[i + 1];
        if (type === 0x21 && len >= 9) {
          this.detachTimeout = b[i + 3] | (b[i + 4] << 8);
          this.transferSize = b[i + 5] | (b[i + 6] << 8);
          this.dfuVersion = b[i + 7] | (b[i + 8] << 8);
          break;
        }
        if (!len) break;
        i += len;
      }
    } catch (err) {
      this.log('warn', `读取 DFU 功能描述符失败：${err.message || err}，按 1024 B 传输`);
    }
    // 未声明时按 1024 B（STM32 FS DFU 常见值）；上限 4096，避免一次下发过大
    this.transferSize = Math.max(64, Math.min(this.transferSize || 1024, 4096));
    this.log('info', `DFU 传输块 ${this.transferSize} B`
      + (this.dfuVersion ? `，DFU ${((this.dfuVersion >> 8) & 0xff)}.${this.dfuVersion & 0xff}` : ''));
  }

  async ctrlIn(request, value, length) {
    const res = await withTimeout(this.device.controlTransferIn({
      requestType: 'class', recipient: 'interface', request, value, index: this.iface.interfaceNumber,
    }, length), 8000, 'DFU 控制读');
    if (res.status !== 'ok') throw new Error(`DFU 控制读失败 status=${res.status}`);
    return new Uint8Array(res.data.buffer, res.data.byteOffset, res.data.byteLength);
  }

  async ctrlOut(request, value, data = new Uint8Array(0)) {
    const res = await withTimeout(this.device.controlTransferOut({
      requestType: 'class', recipient: 'interface', request, value, index: this.iface.interfaceNumber,
    }, data), 8000, 'DFU 控制写');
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

  async waitIdle(timeoutMs = 120000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const st = await this.getStatus();
      if (st.status !== 0 && st.status !== 1) {
        throw new Error(`DFU 错误 status=${statusName(st.status)} state=${stateName(st.state)}`);
      }
      if (st.state !== DFU_STATE.dfuDNBUSY && st.state !== DFU_STATE.dfuDNLOAD_SYNC
        && st.state !== DFU_STATE.dfuMANIFEST_SYNC && st.state !== DFU_STATE.dfuMANIFEST) {
        return st;
      }
      await sleep(Math.min(250, Math.max(20, st.pollTimeout || 20)));
    }
    throw new Error('DFU 等待空闲超时（擦除大容量 Flash 可能较慢，请重试）');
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
    try {
      const st = await this.waitIdle(15000);
      this.log('info', `manifest 完成，state=${stateName(st.state)}`);
      return st;
    } catch (err) {
      // 部分 STM32 DFU 在 manifest 后立即复位跳转运行，GETSTATUS 会直接失败；
      // 此时数据已经写完，不能当成烧录失败。
      const msg = String(err?.message || err);
      if (/controlTransfer|transfer error|NetworkError|device|断开|reset/i.test(msg)) {
        this.log('warn', `manifest 后设备已复位（${msg}），按跳转运行处理`);
        return null;
      }
      throw err;
    }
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
      log('warn', '跳过擦除（未勾选「烧录前擦除 FLASH」）');
    }

    const BLOCK = session.transferSize || 1024;
    log('info', `DFU 写块 ${BLOCK} B`);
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
    const manifestState = await session.manifest();

    if (manifestState === null) {
      // 设备在 manifest 后立刻复位跳转：UPLOAD/DETACH 都无处可发，直接按成功返回
      log('ok', `已写入 ${written} B，设备已自动跳转运行`);
      return { written, total, jumped: true };
    }

    if (verify) {
      // DfuSe 的 UPLOAD 不是所有实现都支持；不支持时如实提示，不谎报已校验
      try {
        const back = await uploadChunk(session, normalized[0].address, Math.min(64, session.transferSize || 64));
        if (back) log('info', `回读首块 ${back.length} B 成功（完整校验需 bootloader 支持 UPLOAD）`);
        else log('warn', '该 DFU 实现不支持回读，跳过内容校验');
      } catch (err) {
        log('warn', `回读校验不可用：${err.message || err}（不影响已写入的数据）`);
        // 回读失败可能让 DFU 停在 ERROR；清掉再跳转，避免 DETACH 失败
        try { await session.clearStatus(); } catch (_) { /* noop */ }
      }
    }

    if (runAfter) await session.detach();
    else log('info', '保持 DFU 模式（未跳转运行）');
    return { written, total, jumped: false };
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
