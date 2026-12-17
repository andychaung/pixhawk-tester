'use strict';

/**
 * PX4 / ArduPilot 串口 bootloader 协议
 * （与 QGC Tools/px_uploader.py、ArduPilot Tools/scripts/uploader.py 逐字节一致）。
 * 两家的 bootloader 同源，命令字、应答、CRC 算法都相同；差异只在 board_id 语义。
 *
 * 帧格式（不是“每个命令都带两字节长度”！）：
 *   GET_SYNC      : 21 20
 *   GET_DEVICE    : 22 <param> 20              → <u32 LE> 12 10
 *   CHIP_ERASE    : 23 20                       → 12 10（擦完才回，可能十几秒）
 *   PROG_MULTI    : 27 <len:1> <data:len> 20    → 12 10   （len 必须 4 的倍数，≤252）
 *   GET_CRC       : 29 20                       → <u32 LE> 12 10
 *   REBOOT        : 30 20                       → 12 10，随后跳进应用
 *
 * 早期实现给 GET_SYNC 多发了两个 0x00（21 00 00 20）。bootloader 收到 21 后
 * 只等 2 ms 的 EOC，看到 00 就判 cmd_bad；而此时 bl_type 还是 NONE，
 * invalid_response() 什么都不发，于是表现成“串口活着但完全没反应”。
 *
 * 只在用户确认后写入；烧录前必须校验 board_id 与固件包一致（若固件包带 board_id）。
 */

export const PROTO = {
  GET_SYNC: 0x21,
  GET_DEVICE: 0x22,
  CHIP_ERASE: 0x23,
  CHIP_VERIFY: 0x24,
  PROG_MULTI: 0x27,
  READ_MULTI: 0x28,
  GET_CRC: 0x29,
  SET_BOOT_DELAY: 0x2d,
  REBOOT: 0x30,
};

// GET_DEVICE 的参数（= bl.c 里的 PROTO_DEVICE_*）
export const INFO = {
  BL_REV: 0x01,
  BOARD_ID: 0x02,
  BOARD_REV: 0x03,
  FW_SIZE: 0x04,
};

const INSYNC = 0x12;
const OK = 0x10;
const FAILED = 0x11;
const INVALID = 0x13;
const BAD_SILICON = 0x14;
const EOC = 0x20;
export const PROG_MULTI_MAX = 252; // 协议上限 255，且必须是 4 的倍数

export const FAMILY_NAMES = { px4: 'PX4', ap: 'ArduPilot' };

// ArduPilot uploader.py 的 compatible_IDs：bootloader board_id → 兼容的固件 board_id
const AP_COMPATIBLE_BOARD_IDS = { 33: 9 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function crcTable() {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
}
const CRC_TABLE = crcTable();

/**
 * PX4 bootloader 的 CRC32：初值 0，进出都不取反（与 zlib 的 crc32 不同！）。
 * bootloader 计算的是整个应用区（fw_size 字节）的 CRC，未写到的部分按 0xFF 补。
 */
export function px4Crc32(bytes, fwSize = 0) {
  let state = 0;
  for (let i = 0; i < bytes.length; i++) {
    state = (CRC_TABLE[(state ^ bytes[i]) & 0xff] ^ (state >>> 8)) >>> 0;
  }
  // 应用区尾部按 flash 擦除态 0xFF 补齐；一次 4 KB，避免为 2 MB 再开一块大内存。
  let left = Math.max(0, fwSize - bytes.length);
  while (left > 0) {
    const n = Math.min(left, 4096);
    for (let i = 0; i < n; i++) {
      state = (CRC_TABLE[(state ^ 0xff) & 0xff] ^ (state >>> 8)) >>> 0;
    }
    left -= n;
  }
  return state >>> 0;
}

function u32le(b, off = 0) {
  return ((b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24)) >>> 0);
}

export class Px4Bootloader {
  constructor(link, log = () => {}, { family = 'px4' } = {}) {
    this.link = link;
    this.log = log;
    this.family = family === 'ap' ? 'ap' : 'px4';
    this.rx = new Uint8Array(0);
    this.off = 0;
    this.unsub = null;
    this._notify = null;
  }

  _wake() {
    const n = this._notify;
    this._notify = null;
    if (n) n();
  }

  _append(bytes) {
    const out = new Uint8Array(this.rx.length + bytes.length);
    out.set(this.rx, 0); out.set(bytes, this.rx.length);
    this.rx = out;
    if (this.rx.length > 65536) this.rx = this.rx.subarray(this.rx.length - 32768);
    if (this.off > 4096) { this.rx = this.rx.subarray(this.off); this.off = 0; }
    this._wake();
  }

  _resetRx() {
    this.rx = new Uint8Array(0);
    this.off = 0;
  }

  start() {
    this.link.setRawMode(true);
    this._resetRx();
    this.unsub = this.link.on('raw', (b) => this._append(b));
  }

  stop() {
    if (this.unsub) this.unsub();
    this.unsub = null;
    this._notify = null;
    this.link.setRawMode(false);
  }

  available() { return this.rx.length - this.off; }

  /** 数据一到就被 _append 唤醒；比固定 8 ms 轮询每帧省 8 ms（7600 帧就是 60 s）。 */
  _waitData(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this._notify = null; resolve(); }, Math.max(1, ms));
      this._notify = () => { clearTimeout(timer); resolve(); };
    });
  }

  async readExact(n, timeoutMs = 2000, aborted = null) {
    const deadline = Date.now() + timeoutMs;
    while (this.available() < n) {
      // P2-05：等待期间响应用户中止——中止先到立即抛出（≤100 ms 粒度）；
      // 数据先到则照常返回（应答优先，两者竞态按先到者结算，只结算一次）。
      if (aborted && aborted()) throw new Error('用户中止');
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`bootloader 响应超时（需 ${n} B，现有 ${this.available()} B）`);
      await this._waitData(Math.min(left, 100));
    }
    const out = this.rx.slice(this.off, this.off + n);
    this.off += n;
    return out;
  }

  async readAck(command, timeoutMs = 2000, aborted = null) {
    const head = await this.readExact(2, timeoutMs, aborted);
    if (head[0] !== INSYNC) {
      throw new Error(`bootloader 应答失步（command=0x${command.toString(16)}, got 0x${head[0].toString(16)} 0x${head[1].toString(16)}）`);
    }
    if (head[1] !== OK) {
      const map = { [FAILED]: 'FAILED（写入/校验失败）', [INVALID]: 'INVALID（命令顺序或参数不合法）', [BAD_SILICON]: 'BAD_SILICON' };
      throw new Error(`bootloader ${map[head[1]] || `错误 0x${head[1].toString(16)}`}（command=0x${command.toString(16)}）`);
    }
  }

  /** 发一条命令：命令字 + 可选的命令专有负载 + EOC。 */
  async send(command, payload = null) {
    const p = payload ? (payload instanceof Uint8Array ? payload : Uint8Array.from(payload)) : new Uint8Array(0);
    const frame = new Uint8Array(2 + p.length);
    frame[0] = command;
    frame.set(p, 1);
    frame[1 + p.length] = EOC;
    await this.link.write(frame);
  }

  async sync(retries = 5, timeoutMs = 900) {
    for (let i = 0; i < retries; i++) {
      try {
        this._resetRx();
        if (this.link.clearRaw) this.link.clearRaw();
        await this.send(PROTO.GET_SYNC);
        await this.readAck(PROTO.GET_SYNC, timeoutMs);
        return true;
      } catch (err) {
        if (i === 0) this.log('debug', `bootloader 同步第 1 次未应答（${err.message || err}），继续重试`);
        await sleep(120);
      }
    }
    throw new Error(`无法与 ${FAMILY_NAMES[this.family]} bootloader 同步`
      + '（确认已进入 bootloader、串口选对、bootloader 已烧录）');
  }

  async getInfo(param) {
    await this.send(PROTO.GET_DEVICE, [param]);
    const v = await this.readExact(4, 2000);
    await this.readAck(PROTO.GET_DEVICE, 1000);
    return u32le(v);
  }

  async getDevice() {
    const info = {
      bootloaderVersion: await this.getInfo(INFO.BL_REV),
      boardId: await this.getInfo(INFO.BOARD_ID),
      boardRev: await this.getInfo(INFO.BOARD_REV),
      flashSize: await this.getInfo(INFO.FW_SIZE),
    };
    this.log('info', `bootloader 协议 v${info.bootloaderVersion}，board_id=${info.boardId}，`
      + `board_rev=${info.boardRev}，flash=${info.flashSize} B`);
    if (info.bootloaderVersion < 2 || info.bootloaderVersion > 5) {
      throw new Error(`不支持的 bootloader 协议版本 v${info.bootloaderVersion}（支持 v2–v5）`);
    }
    return info;
  }

  async chipErase({ aborted = () => false } = {}) {
    this.log('warn', '擦除应用区（可能要数秒到数十秒）…');
    await this.send(PROTO.CHIP_ERASE);
    // 擦除完成前 bootloader 不会回 12 10；这颗 H7 全片 2 MB 约 15 s。
    // P2-05：应答事件驱动、任意应答立即返回；完全无应答才等满 40000 ms；
    // 等待期间 aborted 先到立即抛出（不再像旧行为那样中止后仍干等到超时）。
    await this.readAck(PROTO.CHIP_ERASE, 40000, aborted);
    this.log('info', '擦除完成');
  }

  async program(image, { onProgress = () => {}, aborted = () => false, label = '写入' } = {}) {
    // 镜像按 4 字节补齐 0xFF：PROG_MULTI 的长度必须是 4 的倍数。
    let img = image;
    if (img.length % 4) {
      const pad = new Uint8Array(img.length + (4 - (img.length % 4))).fill(0xff);
      pad.set(img, 0);
      img = pad;
    }
    let written = 0;
    for (let off = 0; off < img.length; off += PROG_MULTI_MAX) {
      if (aborted()) throw new Error('用户中止');
      const chunk = img.subarray(off, Math.min(off + PROG_MULTI_MAX, img.length));
      const payload = new Uint8Array(1 + chunk.length);
      payload[0] = chunk.length;
      payload.set(chunk, 1);
      await this.send(PROTO.PROG_MULTI, payload);
      await this.readAck(PROTO.PROG_MULTI, 5000);
      written += chunk.length;
      onProgress(written, img.length);
    }
    this.log('info', `${label}完成：${written} 字节`);
    return { written, image: img };
  }

  async getCrc() {
    await this.send(PROTO.GET_CRC);
    const b = await this.readExact(4, 15000);
    await this.readAck(PROTO.GET_CRC, 3000);
    return u32le(b);
  }

  async reboot() {
    // REBOOT 回 12 10 之后设备会立刻跳进应用、USB 重新枚举；读不到也不算失败。
    try {
      await this.send(PROTO.REBOOT);
      await this.readAck(PROTO.REBOOT, 1500);
    } catch (_) { /* 设备已经跳走 */ }
  }
}

/**
 * 完整烧录流程：同步 → 读设备 → 校验 board_id → 擦除 → 写 → CRC 校验 → 重启
 */
export async function flashPx4(link, image, {
  expectedBoardId = null, verify = true, runAfter = true, erase = true,
  family = 'px4',
  onProgress = () => {}, log = () => {}, aborted = () => false,
} = {}) {
  const fam = family === 'ap' ? 'ap' : 'px4';
  const bl = new Px4Bootloader(link, log, { family: fam });
  bl.start();
  try {
    await bl.sync();
    const info = await bl.getDevice();
    if (expectedBoardId !== null && expectedBoardId !== undefined && info.boardId !== expectedBoardId) {
      const compatible = fam === 'ap' && AP_COMPATIBLE_BOARD_IDS[info.boardId] === expectedBoardId;
      if (!compatible) {
        throw new Error(`板型不匹配：固件 board_id=${expectedBoardId}，bootloader board_id=${info.boardId}。`
          + `已中止，未擦除任何内容。`
          + (fam === 'ap' ? 'ArduPilot 与 PX4 的 bootloader 不通用，请先写入对应 bootloader。' : ''));
      }
    }
    if (image.length > info.flashSize) {
      throw new Error(`固件 ${image.length} B 超过应用区 ${info.flashSize} B，已中止`);
    }
    if (erase) {
      await bl.chipErase({ aborted });
    } else {
      // 产线流程：bootloader 刚由 CubeProgrammer 全片擦除过，应用区已是 0xFF。
      log('info', '跳过应用区擦除（bootloader 刚写入且全片已擦除）');
    }
    const { written, image: padded } = await bl.program(image, { onProgress, aborted, label: '写入应用' });
    let crcOk = null;
    if (verify) {
      // bootloader 返回的是整个应用区（flashSize）的 CRC，尾部未写区域按 0xFF 计入。
      const expected = px4Crc32(padded, info.flashSize);
      const got = await bl.getCrc();
      log('info', `CRC：期望 0x${expected.toString(16)}，bootloader 0x${got.toString(16)}`);
      if (expected !== got) {
        throw new Error(`CRC 不一致（期望 0x${expected.toString(16)}，实际 0x${got.toString(16)}），已停止，未重启`);
      }
      crcOk = true;
      log('ok', 'CRC 校验通过');
    }
    if (runAfter) await bl.reboot();
    return { device: info, bytes: written, crcOk };
  } finally {
    bl.stop();
  }
}

export { PROG_MULTI_MAX as MAX_PROG_CHUNK };
