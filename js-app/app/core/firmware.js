'use strict';

/**
 * 固件文件解析：.bin / .hex(Intel HEX) / .dfu(DfuSe) / .px4(PX4 包)
 * 只做本地解析与校验，不碰设备。所有多字节字段按小端。
 */

export class FirmwareError extends Error {}

function u32le(buf, off) {
  return (buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24)) >>> 0;
}

export function sha256Short(hex) {
  return hex ? `${hex.slice(0, 12)}…${hex.slice(-8)}` : '—';
}

export function parseIntelHex(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  const segments = [];
  let base = 0;
  let eof = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line.startsWith(':')) throw new FirmwareError(`HEX 行格式错误: ${line.slice(0, 20)}`);
    const bytes = [];
    for (let i = 1; i < line.length; i += 2) bytes.push(parseInt(line.slice(i, i + 2), 16));
    if (bytes.some((b) => Number.isNaN(b))) throw new FirmwareError('HEX 含非法十六进制字符');
    const len = bytes[0];
    const addr = (bytes[1] << 8) | bytes[2];
    const type = bytes[3];
    const data = bytes.slice(4, 4 + len);
    const checksum = bytes[4 + len];
    const sum = bytes.slice(0, 4 + len).reduce((a, b) => (a + b) & 0xff, 0);
    if (((0x100 - sum) & 0xff) !== checksum) throw new FirmwareError(`HEX 校验和错误: ${line.slice(0, 12)}…`);
    if (type === 0x00) {
      segments.push({ address: base + addr, data: new Uint8Array(data) });
    } else if (type === 0x01) { eof = true; break; }
    else if (type === 0x02) base = ((data[0] << 8) | data[1]) << 4;
    else if (type === 0x04) base = ((data[0] << 8) | data[1]) << 16;
  }
  if (!segments.length) throw new FirmwareError('HEX 没有数据记录');
  if (!eof) throw new FirmwareError('HEX 缺少 EOF 记录（文件可能被截断）');
  // Intel HEX 通常每行 16 B 一条记录；不合并会变成上千个 16 B 段，
  // DFU 每段都要 SET_ADDRESS 并占一个块号，既慢又容易超过块号范围。
  return mergeContiguous(segments);
}

function mergeContiguous(segments) {
  const sorted = segments.slice().sort((a, b) => a.address - b.address);
  const out = [];
  let run = null;
  for (const seg of sorted) {
    if (run && run.address + run.length === seg.address) {
      run.chunks.push(seg.data);
      run.length += seg.data.length;
    } else {
      if (run) out.push(flushRun(run));
      run = { address: seg.address, length: seg.data.length, chunks: [seg.data] };
    }
  }
  if (run) out.push(flushRun(run));
  return out;
}

// 一次分配、一次拷贝：逐条 new Uint8Array 合并会让 2 MB 的 HEX 退化成
// 上百 GB 的拷贝量（记录数是 16 B 一条）。
function flushRun(run) {
  const data = new Uint8Array(run.length);
  let off = 0;
  for (const chunk of run.chunks) {
    data.set(chunk, off);
    off += chunk.length;
  }
  return { address: run.address, data };
}

export function parseDfuSe(data) {
  const magic = String.fromCharCode(...data.slice(0, 5));
  if (magic !== 'DfuSe') throw new FirmwareError('不是 DfuSe 文件（缺少 "DfuSe" 头）');
  const version = data[5];
  const imageSize = u32le(data, 6);
  const targets = data[10];
  let off = 11;
  if (off + imageSize > data.length) throw new FirmwareError('DfuSe 图像长度超出文件');
  const out = { version, imageSize, targets: [] };
  for (let t = 0; t < targets; t++) {
    const sig = String.fromCharCode(...data.slice(off, off + 6));
    if (sig !== 'Target') throw new FirmwareError('DfuSe Target 签名错误');
    off += 6;
    const name = new TextDecoder().decode(data.slice(off, off + 255)).replace(/\0.*$/, '');
    off += 255;
    const size = u32le(data, off); off += 4;
    const nElems = u32le(data, off); off += 4;
    const target = { name, size, elements: [] };
    for (let e = 0; e < nElems; e++) {
      const address = u32le(data, off); off += 4;
      const elemSize = u32le(data, off); off += 4;
      if (off + elemSize > data.length) throw new FirmwareError('DfuSe 元素数据越界');
      target.elements.push({ address, data: data.slice(off, off + elemSize) });
      off += elemSize;
    }
    out.targets.push(target);
  }
  return out;
}

export function parsePx4Package(data) {
  if (data.length < 12) throw new FirmwareError('.px4 文件过短');
  const magic = String.fromCharCode(data[0], data[1], data[2], data[3]);
  if (!magic.startsWith('PX4')) throw new FirmwareError('不是 PX4 固件包（缺少 PX4 magic）');
  const headerLen = u32le(data, 4);
  if (headerLen <= 0 || 8 + headerLen > data.length || headerLen > 65535) {
    throw new FirmwareError('.px4 头长度异常');
  }
  const headerText = new TextDecoder().decode(data.slice(8, 8 + headerLen)).replace(/\0+$/, '');
  let meta;
  try { meta = JSON.parse(headerText); } catch (err) {
    throw new FirmwareError(`.px4 头 JSON 解析失败: ${err.message}`);
  }
  const image = data.slice(8 + headerLen);
  if (!image.length) throw new FirmwareError('.px4 不含固件镜像');
  return { meta, image };
}

function base64ToBytes(text) {
  const bin = atob(String(text || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function inflateZlib(bytes) {
  if (typeof DecompressionStream === 'undefined') {
    throw new FirmwareError('当前运行环境不支持 zlib 解压（需要 DecompressionStream）');
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * PX4 现行 .px4 包（PX4FWv1）：整个文件是一个 JSON，image 字段为 base64(zlib(裸镜像))。
 * 这是 PX4 1.15/1.16 及以后发布页给出的标准格式。
 */
async function parsePx4JsonPackage(data) {
  let meta;
  try {
    meta = JSON.parse(new TextDecoder().decode(data));
  } catch (err) {
    throw new FirmwareError(`PX4 包 JSON 解析失败: ${err.message}`);
  }
  if (meta.magic !== 'PX4FWv1') throw new FirmwareError(`未知 PX4 包版本 magic=${meta.magic || '?'}`);
  if (!meta.image) throw new FirmwareError('PX4 包缺少 image 字段');
  let image;
  try {
    image = await inflateZlib(base64ToBytes(meta.image));
  } catch (err) {
    throw new FirmwareError(`PX4 镜像解压失败: ${err.message}`);
  }
  if (meta.image_size && image.length !== meta.image_size) {
    throw new FirmwareError(`PX4 镜像长度不符（头部 ${meta.image_size}，实际 ${image.length}）`);
  }
  return { format: 'px4', kind: 'app', segments: [], image, meta };
}

/**
 * ArduPilot .apj（APJFWv1）：JSON 头 + base64(zlib(裸镜像))。
 * 字段：board_id / image_size / image_maxsize / summary / git_identity。
 * APJ 是应用固件，不含 bootloader；bootloader 需另行用 DFU 写整包 HEX。
 */
async function parseApjPackage(data) {
  let meta;
  try {
    meta = JSON.parse(new TextDecoder().decode(data));
  } catch (err) {
    throw new FirmwareError(`APJ 包 JSON 解析失败: ${err.message}`);
  }
  if (!meta.image) throw new FirmwareError('APJ 包缺少 image 字段');
  let image;
  try {
    image = await inflateZlib(base64ToBytes(meta.image));
  } catch (err) {
    throw new FirmwareError(`APJ 镜像解压失败: ${err.message}`);
  }
  if (meta.image_size && image.length !== meta.image_size) {
    throw new FirmwareError(`APJ 镜像长度不符（头部 ${meta.image_size}，实际 ${image.length}）`);
  }
  if (meta.image_maxsize && image.length > meta.image_maxsize) {
    throw new FirmwareError(`APJ 镜像 ${image.length} B 超过板型上限 ${meta.image_maxsize} B`);
  }
  return { format: 'apj', kind: 'app', segments: [], image, meta };
}

export function stripPrefix(name) {
  return name.replace(/\.[^.]+$/, '');
}

/**
 * 解析任意固件文件，返回：
 * { format, kind:'bootloader'|'app'|'auto', segments:[{address,data}], image, meta }
 * 注意：PX4FWv1 包需要解压 zlib，因此该函数是异步的。
 */
export async function parseFirmware(file) {
  const data = file.data instanceof Uint8Array ? file.data : new Uint8Array(file.data);
  const lower = (file.name || '').toLowerCase();
  const u32_0 = data.length >= 4 ? u32le(data, 0) : 0;

  if (lower.endsWith('.hex') || lower.endsWith('.ihex')) {
    const text = new TextDecoder('ascii').decode(data);
    const segments = parseIntelHex(text);
    const total = segments.reduce((n, s) => n + s.data.length, 0);
    return {
      format: 'hex', kind: 'auto', segments,
      image: null, meta: { segments: segments.length, bytes: total, start: segments[0].address },
    };
  }

  if (lower.endsWith('.dfu') || String.fromCharCode(...data.slice(0, 5)) === 'DfuSe') {
    const dfu = parseDfuSe(data);
    const segments = dfu.targets.flatMap((t) => t.elements.map((e) => ({ address: e.address, data: e.data })));
    return {
      format: 'dfu', kind: 'auto', segments, image: null,
      meta: {
        version: dfu.version, targets: dfu.targets.length,
        targetNames: dfu.targets.map((t) => t.name || '未命名'),
        bytes: segments.reduce((n, s) => n + s.data.length, 0),
        start: segments.length ? segments[0].address : null,
      },
    };
  }

  // 现行 .px4（PX4FWv1）：JSON 头 + base64(zlib(镜像))
  if (data.length > 16 && data[0] === 0x7b
    && new TextDecoder().decode(data.slice(0, 512)).includes('PX4FWv1')) {
    return parsePx4JsonPackage(data);
  }

  // ArduPilot .apj（APJFWv1）：同样是 JSON + base64(zlib(镜像))
  if (data.length > 16 && data[0] === 0x7b
    && new TextDecoder().decode(data.slice(0, 512)).includes('APJFWv1')) {
    return parseApjPackage(data);
  }

  // 旧式 .px4：二进制 "PX4" 头 + 明文镜像
  if (lower.endsWith('.px4') || (data.length > 8 && String.fromCharCode(data[0], data[1], data[2], data[3]) === 'PX4\0')
    || u32_0 === 0x50415834 || u32_0 === 0x00345850) {
    const pkg = parsePx4Package(data);
    return {
      format: 'px4', kind: 'app', segments: [], image: pkg.image, meta: pkg.meta,
    };
  }

  // 其余按裸 bin 处理
  return {
    format: 'bin', kind: 'auto', segments: [{ address: null, data }], image: null,
    meta: { bytes: data.length, start: null },
  };
}

/** 固件摘要（文件卡片显示用） */
export function summarizeFirmware(parsed) {
  const m = parsed.meta || {};
  if (parsed.format === 'px4') {
    const ver = m.git_identity || (m.version !== undefined ? `v${m.version}` : '?');
    return {
      lines: [
        `PX4 包 ${ver} · board_id=${m.board_id ?? '?'} · 镜像 ${parsed.image.length} B`
          + (m.image_maxsize ? ` / 上限 ${m.image_maxsize} B` : ''),
        m.description ? String(m.description).slice(0, 120) : '',
      ].filter(Boolean),
    };
  }
  if (parsed.format === 'apj') {
    const ver = m.git_identity || (m.version !== undefined ? String(m.version) : '?');
    return {
      lines: [
        `ArduPilot ${m.summary || ''} · board_id=${m.board_id ?? '?'} · 镜像 ${parsed.image.length} B`
          + (m.image_maxsize ? ` / 上限 ${m.image_maxsize} B` : ''),
        [m.description ? String(m.description).slice(0, 80) : '', `构建 ${ver}`].filter(Boolean).join(' · '),
      ].filter(Boolean),
    };
  }
  if (parsed.format === 'dfu') {
    return { lines: [`DfuSe v${m.version} · ${m.targets} 个 Target · ${m.bytes} B`, m.targetNames?.join(' / ') || ''] };
  }
  if (parsed.format === 'hex') {
    return { lines: [`Intel HEX · ${m.segments} 段 · ${m.bytes} B`, `首段地址 0x${(m.start >>> 0).toString(16).padStart(8, '0')}`] };
  }
  return { lines: [`裸 BIN · ${m.bytes} B`, '写入地址由下方起始地址决定'] };
}

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}
