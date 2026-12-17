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

// 所有 DFU 控制传输共用一档超时（集中管理，避免散落魔法数字）：
// 描述符读取、ctrlIn、ctrlOut 统一 8 s——正常设备毫秒级返回，8 s 足够宽松。
const CTRL_TIMEOUT_MS = 8000;

export function hasWebUsb() {
  return typeof navigator !== 'undefined' && 'usb' in navigator;
}

// 系统里如果挂着一台「USB 类请求不应答」的降级 DFU，Chromium 的 getDevices()
// 会卡在它上面一直不返回（不是返回空，是 promise 永远 pending），整个检测定时器
// 就跟着卡死。这里加 4 s 上限并合并并发调用；拔插设备时重置，允许重新枚举。
let pendingEnumeration = null;
let enumSeq = 0;
let usbListenerInstalled = false;
function resetEnumeration() { enumSeq += 1; pendingEnumeration = null; }
function ensureUsbListener() {
  if (usbListenerInstalled || !hasWebUsb()) return;
  usbListenerInstalled = true;
  try {
    navigator.usb.addEventListener('connect', resetEnumeration);
    navigator.usb.addEventListener('disconnect', resetEnumeration);
  } catch (_) { /* noop */ }
}

export function getGrantedDfuDevices() {
  if (!hasWebUsb()) return Promise.resolve([]);
  ensureUsbListener();
  if (pendingEnumeration) return pendingEnumeration;
  const seq = ++enumSeq;
  pendingEnumeration = withTimeout(navigator.usb.getDevices(), 4000, 'WebUSB 枚举设备')
    .then((devices) => devices.filter(hasDfuInterface))
    .finally(() => { if (seq === enumSeq) pendingEnumeration = null; });
  return pendingEnumeration;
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

// STM32H7 的内部 Flash 以 32 字节 flash word 编程；末块不足 32 B 时补 0xFF，
// 避免部分 ROM DFU 在最后一块返回 errVENDOR。补出的字节落在镜像末尾之后，
// 仍处于已擦除的页内，不影响镜像本身。
function padToFlashWord(bytes) {
  const pad = (32 - (bytes.length % 32)) % 32;
  if (!pad) return { data: bytes, logicalLength: bytes.length };
  const data = new Uint8Array(bytes.length + pad);
  data.fill(0xFF);
  data.set(bytes, 0);
  return { data, logicalLength: bytes.length };
}

export class DfuSession {
  constructor(device, log = () => {}, ctrlTimeoutMs = CTRL_TIMEOUT_MS) {
    this.device = device;
    this.log = log;
    this.iface = null;
    this.config = null;
    this.aborted = false;
    // 控制传输超时档（默认与全局一致；测试可注入短值，不影响正常行为）
    this.ctrlTimeoutMs = ctrlTimeoutMs;
    // 状态轮询统计：DFU 的耗时几乎全在「等 dnBUSY 结束」，留证据便于解释烧录时长
    this.stats = { polls: 0, sleepMs: 0, maxPollTimeout: 0 };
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
   *
   * 超时治理（2C-4）：
   *  - 底层 controlTransferIn 无超时参数 → withTimeout 明确上限（默认 8 s）；
   *  - 超时 / 设备断开 / 底层 API 异常 → **明确失败向上抛**，绝不降级伪装成功；
   *  - 设备有响应（status 非 ok）或响应中无 0x21 描述符 → 维持原降级（1024 B）；
   *  - withTimeout 的外层 promise 超时 reject 后，迟到的底层结果只会被忽略
   *    （Promise 一次性结算），不产生二次结算，也不声称底层请求已被取消。
   */
  async readFunctionalDescriptor() {
    let res;
    try {
      res = await withTimeout(
        this.device.controlTransferIn({
          requestType: 'standard', recipient: 'device', request: 6, value: 0x0200, index: 0,
        }, 255),
        this.ctrlTimeoutMs,
        'DFU 功能描述符读取',
      );
    } catch (err) {
      // 超时 / 断开 / API 异常：可识别失败传递给调用方（open 的调用方负责结算）
      throw new Error(`读取 DFU 功能描述符失败：${err.message || err}`);
    }
    try {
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
      // 设备有响应但读取/解析不成立（如 STALL）：维持原有降级容错，不改正常行为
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
    }, length), CTRL_TIMEOUT_MS, 'DFU 控制读');
    if (res.status !== 'ok') throw new Error(`DFU 控制读失败 status=${res.status}`);
    return new Uint8Array(res.data.buffer, res.data.byteOffset, res.data.byteLength);
  }

  async ctrlOut(request, value, data = new Uint8Array(0)) {
    const res = await withTimeout(this.device.controlTransferOut({
      requestType: 'class', recipient: 'interface', request, value, index: this.iface.interfaceNumber,
    }, data), CTRL_TIMEOUT_MS, 'DFU 控制写');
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

  /**
   * 等设备离开 dnBUSY，严格按 ROM 自报的 bwPollTimeout 节流。
   * 实测：这台 H7 的 ROM 每 1 KB 自报忙 ~60 ms；把轮询提到 1 ms 每块仍是 ~65 ms，
   * 只会把控制请求放大 60 倍，连续写约 40 s 后 ROM 直接复位（设备消失）——
   * 所以这里不加预睡、不抢轮询，按设备说的等。
   */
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
      const to = st.pollTimeout || 0;
      if (to > this.stats.maxPollTimeout) this.stats.maxPollTimeout = to;
      const delay = Math.min(250, Math.max(20, to));
      this.stats.polls += 1;
      this.stats.sleepMs += delay;
      await sleep(delay);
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

  /**
   * 写块失败后的恢复：先 CLRSTATUS 回到 dfuIDLE，再重新 SET_ADDRESS 并重写该块。
   * ROM DFU 在 errVENDOR 之后可能直接停止响应（后续 GETSTATUS 都是 transfer error），
   * 这时返回 false，由上层提示操作员拔插 USB 重新进入 DFU。
   */
  async recoverBlock(address, blockIndex, chunk, log = this.log) {
    try {
      await this.clearStatus();
      const st = await this.getStatus();
      if (st.state !== DFU_STATE.dfuIDLE) {
        log('err', `DFU 清除错误后仍处于 ${stateName(st.state)} / ${statusName(st.status)}`);
        return false;
      }
      log('warn', `已清除 DFU 错误，重写块 #${blockIndex} @ ${hex32(address)}`);
      await this.dfuSetAddress(address);
      await this.dfuDownloadBlock(blockIndex, chunk);
      return true;
    } catch (err) {
      log('err', `DFU 错误恢复失败：${err.message || err}`);
      return false;
    }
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
      // wValue = 1000 ms，与 dfu-util 的 `:leave` 一致；ROM 收到后在状态阶段结束后
      // 关 USB 并复位。只代表“DETACH 已被接受”，是否真的运行由后面的串口枚举确认。
      await this.ctrlOut(DFU.DETACH, 1000);
      this.log('info', '已发送 DFU_DETACH（等待 ROM 复位）');
      return true;
    } catch (err) {
      this.log('warn', `DFU_DETACH 失败（设备可能已复位）: ${err.message || err}`);
      return false;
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
  try {
    await session.open();
  } catch (err) {
    // open 失败（含描述符读取超时/断开）也要释放已 claim 的接口，不留 USB 资源残留（2C-4）
    try { await session.close(); } catch (_) { /* noop */ }
    throw err;
  }
  try {
    const source = segments.map((s) => ({
      address: s.address ?? startAddress,
      data: s.data,
    })).sort((a, b) => a.address - b.address);
    const total = source.reduce((n, s) => n + s.data.length, 0);
    const normalized = source.map((s) => {
      const p = padToFlashWord(s.data);
      return { address: s.address, data: p.data, logicalLength: p.logicalLength };
    });
    const paddedTotal = normalized.reduce((n, s) => n + s.data.length, 0);
    log('info', `待写 ${normalized.length} 段 / ${total} 字节`
      + (paddedTotal > total ? `（DFU 末块按 32 B 补齐到 ${paddedTotal} B）` : ''));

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
      const tErase = Date.now();
      for (const addr of [...pages].sort((a, b) => a - b)) {
        if (aborted()) throw new Error('用户中止');
        log('debug', `擦除 ${hex32(addr)}`);
        await session.dfuErasePage(addr);
      }
      log('info', `擦除耗时 ${((Date.now() - tErase) / 1000).toFixed(1)} s`);
    } else {
      log('warn', '跳过擦除（未勾选「烧录前擦除 FLASH」）');
    }

    const BLOCK = session.transferSize || 1024;
    log('info', `DFU 写块 ${BLOCK} B`);
    const tWrite = Date.now();
    const stats0 = { ...session.stats };
    let blocks = 0;
    let logicalWritten = 0;
    let blockIndex = 2;
    for (const seg of normalized) {
      log('info', `写入 ${hex32(seg.address)} + ${seg.logicalLength} B`
        + (seg.data.length !== seg.logicalLength ? `（末块补齐到 ${seg.data.length} B）` : ''));
      await session.dfuSetAddress(seg.address);
      for (let off = 0; off < seg.data.length; off += BLOCK) {
        if (aborted()) throw new Error('用户中止');
        const chunk = seg.data.slice(off, Math.min(off + BLOCK, seg.data.length));
        const address = seg.address + off;
        try {
          await session.dfuDownloadBlock(blockIndex, chunk);
        } catch (err) {
          // 把出错块的位置打出来：只有状态码无法判断是偶发 USB 错误还是某个扇区写坏。
          log('err', `DFU 写块失败：块 #${blockIndex}，地址 ${hex32(address)}，长度 ${chunk.length} B`);
          const recovered = await session.recoverBlock(address, blockIndex, chunk, log);
          if (!recovered) {
            throw new Error(`${err.message || err}（块 #${blockIndex} @ ${hex32(address)}）`);
          }
        }
        blocks += 1;
        logicalWritten = Math.min(logicalWritten + chunk.length, total);
        blockIndex = (blockIndex + 1) & 0xffff;
        // 每 1 KB 刷一次进度会反复触发 DOM 重排；按 16 块（约 16 KB）节流。
        if (blocks % 16 === 0 || logicalWritten === total || off + BLOCK >= seg.data.length) {
          onProgress(logicalWritten, total);
        }
      }
    }
    if (logicalWritten !== total) throw new Error(`写入字节数不符：${logicalWritten}/${total}`);
    {
      const secs = (Date.now() - tWrite) / 1000;
      const polls = session.stats.polls - stats0.polls;
      const slept = session.stats.sleepMs - stats0.sleepMs;
      log('info', `写入耗时 ${secs.toFixed(1)} s（${blocks} 块，平均 ${(secs * 1000 / Math.max(1, blocks)).toFixed(1)} ms/块；`
        + `状态轮询 ${polls} 次（${(polls / Math.max(1, blocks)).toFixed(1)}/块），累计等待 ${(slept / 1000).toFixed(1)} s，`
        + `设备 pollTimeout 最大 ${session.stats.maxPollTimeout} ms）`);
    }
    const manifestState = await session.manifest();

    if (manifestState === null) {
      // 设备在 manifest 后立刻复位跳转：UPLOAD/DETACH 都无处可发，直接按成功返回
      log('ok', `已写入 ${logicalWritten} B，设备已自动跳转运行`);
      return { written: logicalWritten, total, jumped: true };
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
    return { written: logicalWritten, total, jumped: false };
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
