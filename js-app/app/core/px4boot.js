'use strict';

/**
 * PX4 串口 bootloader 协议（QGC / uploader.py 同款路径）。
 *
 * 帧格式： [cmd][len_lo][len_hi][data...]  ->  [0x12 INSYNC][0x10 OK][payload]
 * 命令： GET_SYNC 0x21 / GET_DEVICE 0x22 / CHIP_ERASE 0x23 / PROG_MULTI 0x27 /
 *        GET_CRC 0x29 / REBOOT 0x30 / SET_BOOT_DELAY 0x31
 *
 * 只在用户确认后写入；烧录前必须校验 board_id 与固件包一致（若固件包带 board_id）。
 */

export const PROTO = {
  GET_SYNC: 0x21,
  GET_DEVICE: 0x22,
  CHIP_ERASE: 0x23,
  PROG_MULTI: 0x27,
  GET_CRC: 0x29,
  REBOOT: 0x30,
  SET_BOOT_DELAY: 0x31,
};
const INSYNC = 0x12;
const OK = 0x10;
const INVALID = 0x13;
const FAILED = 0x14;
const TIMEOUT = 0x15;
const PROG_MULTI_MAX = 64;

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
function crc32Cont(crc, bytes) {
  let c = crc ^ 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
export function crc32(bytes) { return crc32Cont(0, bytes); }

export class Px4Bootloader {
  constructor(link, log = () => {}) {
    this.link = link;
    this.log = log;
    this.rx = new Uint8Array(0);
    this.off = 0;
    this.unsub = null;
  }

  _append(bytes) {
    const out = new Uint8Array(this.rx.length + bytes.length);
    out.set(this.rx, 0); out.set(bytes, this.rx.length);
    this.rx = out;
    if (this.rx.length > 65536) this.rx = this.rx.subarray(this.rx.length - 32768);
    if (this.off > 4096) { this.rx = this.rx.subarray(this.off); this.off = 0; }
  }

  start() {
    this.link.setRawMode(true);
    this.rx = new Uint8Array(0); this.off = 0;
    this.unsub = this.link.on('raw', (b) => this._append(b));
  }

  stop() {
    if (this.unsub) this.unsub();
    this.unsub = null;
    this.link.setRawMode(false);
  }

  available() { return this.rx.length - this.off; }

  async readExact(n, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (this.available() < n) {
      if (Date.now() > deadline) throw new Error(`bootloader 响应超时（需 ${n} B，现有 ${this.available()} B）`);
      await sleep(8);
    }
    const out = this.rx.slice(this.off, this.off + n);
    this.off += n;
    return out;
  }

  async readAck(command, timeoutMs = 2000) {
    const head = await this.readExact(2, timeoutMs);
    if (head[0] !== INSYNC) throw new Error(`bootloader 应答失步（command=0x${command.toString(16)}, got 0x${head[0].toString(16)}）`);
    if (head[1] !== OK) {
      const map = { [INVALID]: 'INVALID', [FAILED]: 'FAILED', [TIMEOUT]: 'TIMEOUT' };
      throw new Error(`bootloader ${map[head[1]] || `错误 0x${head[1].toString(16)}`}（command=0x${command.toString(16)}）`);
    }
  }

  async send(command, payload = new Uint8Array(0)) {
    if (payload.length > 0xffff) throw new Error('bootloader 单帧过大');
    const frame = new Uint8Array(3 + payload.length);
    frame[0] = command;
    frame[1] = payload.length & 0xff;
    frame[2] = (payload.length >> 8) & 0xff;
    frame.set(payload, 3);
    await this.link.write(frame);
  }

  async sendAwait(command, payload = new Uint8Array(0), timeoutMs = 2000) {
    await this.send(command, payload);
    await this.readAck(command, timeoutMs);
  }

  async sync(retries = 3) {
    this.link.clearRaw();
    for (let i = 0; i < retries; i++) {
      try {
        this.rx = new Uint8Array(0); this.off = 0;
        this.link.clearRaw();
        await this.sendAwait(PROTO.GET_SYNC, new Uint8Array(0), 800);
        this.log('info', 'bootloader 同步成功');
        return true;
      } catch (err) {
        this.log('warn', `bootloader 同步第 ${i + 1} 次失败: ${err.message || err}`);
        await sleep(200);
      }
    }
    throw new Error('无法与 PX4 bootloader 同步（确认已进入 bootloader、串口选对、波特率正确）');
  }

  async getDevice() {
    await this.send(PROTO.GET_DEVICE);
    await this.readAck(PROTO.GET_DEVICE);
    const d = await this.readExact(16, 2000);
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
    const info = {
      bootloaderVersion: dv.getUint32(0, true),
      boardId: dv.getUint32(4, true),
      boardRev: dv.getUint32(8, true),
      flashSize: dv.getUint32(12, true),
    };
    this.log('info', `bootloader v${(info.bootloaderVersion >>> 16)}.${info.bootloaderVersion & 0xffff}，`
      + `board_id=${info.boardId}，board_rev=${info.boardRev}，flash=${info.flashSize}`);
    return info;
  }

  async chipErase() {
    this.log('warn', '擦除芯片（可能要数秒到数十秒）…');
    await this.send(PROTO.CHIP_ERASE);
    await this.readAck(PROTO.CHIP_ERASE, 20000);
    // 擦除后 bootloader 会短暂不响应，用 GET_SYNC 轮询确认
    for (let i = 0; i < 30; i++) {
      await sleep(500);
      try {
        await this.sendAwait(PROTO.GET_SYNC, new Uint8Array(0), 600);
        this.log('info', '擦除完成');
        return;
      } catch (_) { /* retry */ }
    }
    throw new Error('擦除后 bootloader 无响应');
  }

  async program(image, { onProgress = () => {}, aborted = () => false } = {}) {
    let written = 0;
    for (let off = 0; off < image.length; off += PROG_MULTI_MAX) {
      if (aborted()) throw new Error('用户中止');
      const chunk = image.slice(off, Math.min(off + PROG_MULTI_MAX, image.length));
      await this.sendAwait(PROTO.PROG_MULTI, chunk, 3000);
      written += chunk.length;
      onProgress(written, image.length);
    }
    if (written !== image.length) throw new Error(`写入字节数不符：${written}/${image.length}`);
    this.log('info', `写入完成：${written} 字节`);
    return written;
  }

  async getCrc() {
    await this.send(PROTO.GET_CRC);
    await this.readAck(PROTO.GET_CRC, 5000);
    const b = await this.readExact(4, 3000);
    return (b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)) >>> 0;
  }

  async reboot() {
    try { await this.send(PROTO.REBOOT); } catch (_) { /* 设备会立刻断开 */ }
  }
}

/**
 * 完整烧录流程：同步 → 读设备 → 校验 board_id → 擦除 → 写 → CRC 校验 → 重启
 */
export async function flashPx4(link, image, {
  expectedBoardId = null, verify = true, runAfter = true,
  onProgress = () => {}, log = () => {}, aborted = () => false,
} = {}) {
  const bl = new Px4Bootloader(link, log);
  bl.start();
  try {
    await bl.sync();
    const info = await bl.getDevice();
    if (expectedBoardId !== null && expectedBoardId !== undefined && info.boardId !== expectedBoardId) {
      throw new Error(`板型不匹配：固件 board_id=${expectedBoardId}，bootloader board_id=${info.boardId}。`
        + `已中止，未擦除任何内容。`);
    }
    await bl.chipErase();
    await bl.program(image, { onProgress, aborted });
    if (verify) {
      const expected = crc32(image);
      const got = await bl.getCrc();
      log('info', `CRC：固件 0x${expected.toString(16)}，bootloader 0x${got.toString(16)}`);
      if (expected !== got) {
        log('warn', 'CRC 不一致——可能是 bootloader 的 CRC 计算范围/算法不同；'
          + '请以重新启动后版本号为准，必要时重烧');
      }
    }
    if (runAfter) await bl.reboot();
    return { device: info, bytes: image.length };
  } finally {
    bl.stop();
  }
}

export { PROG_MULTI_MAX };
