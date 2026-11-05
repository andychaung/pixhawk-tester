'use strict';

/**
 * 最小可用的 MAVLink v2 编解码器（同时兼容 v1 收帧）。
 *
 * 只实现本工具真正用到的消息：HEARTBEAT / SERIAL_CONTROL / COMMAND_LONG /
 * COMMAND_ACK / PARAM_REQUEST_READ / PARAM_SET / PARAM_VALUE / REQUEST_DATA_STREAM /
 * MESSAGE_INTERVAL / STATUSTEXT(+ 高级测试用的 HIGHRES_IMU、ATTITUDE、RC_CHANNELS)。
 * 字段布局与 CRC_EXTRA 依据 pymavlink 生成代码，逐条核对，未做猜测。
 */

export const MAV = {
  HEARTBEAT: 0,
  SERIAL_CONTROL: 126,
  COMMAND_LONG: 76,
  COMMAND_ACK: 77,
  PARAM_REQUEST_READ: 20,
  PARAM_SET: 23,
  PARAM_VALUE: 22,
  REQUEST_DATA_STREAM: 66,
  MESSAGE_INTERVAL: 178,
  STATUSTEXT: 253,
  HIGHRES_IMU: 105,
  ATTITUDE: 30,
  RC_CHANNELS: 65,
  GPS_RAW_INT: 24,
};

const CRC_EXTRA = {
  [MAV.HEARTBEAT]: 50,
  [MAV.SERIAL_CONTROL]: 220,
  [MAV.COMMAND_LONG]: 152,
  [MAV.COMMAND_ACK]: 143,
  [MAV.PARAM_REQUEST_READ]: 214,
  [MAV.PARAM_SET]: 168,
  [MAV.PARAM_VALUE]: 220,
  [MAV.REQUEST_DATA_STREAM]: 148,
  [MAV.MESSAGE_INTERVAL]: 47,
  [MAV.STATUSTEXT]: 83,
  [MAV.HIGHRES_IMU]: 93,
  [MAV.ATTITUDE]: 39,
  [MAV.RC_CHANNELS]: 118,
  [MAV.GPS_RAW_INT]: 24,
};

export const SERIAL_CONTROL_DEV_SHELL = 10;
export const SERIAL_CONTROL_FLAG_RESPOND = 2;
export const SERIAL_CONTROL_FLAG_EXCLUSIVE = 4;

export const MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN = 246;
export const MAV_CMD_PREFLIGHT_CALIBRATION = 241;

export const MAV_RESULT = {
  0: 'ACCEPTED',
  1: 'TEMP_REJECTED',
  2: 'DENIED',
  3: 'UNSUPPORTED',
  4: 'FAILED',
  5: 'IN_PROGRESS',
  6: 'CANCELLED',
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: false });

function crcAccumulate(byte, crc) {
  let tmp = (byte ^ (crc & 0xff)) & 0xff;
  tmp = (tmp ^ ((tmp << 4) & 0xff)) & 0xff;
  return (((crc >> 8) ^ (tmp << 8) ^ (tmp << 3) ^ (tmp >> 4)) & 0xffff);
}

function crcCompute(bytes, extra) {
  let crc = 0xffff;
  for (let i = 0; i < bytes.length; i++) crc = crcAccumulate(bytes[i], crc);
  crc = crcAccumulate(extra, crc);
  return crc & 0xffff;
}

function fixedString(str, len) {
  const out = new Uint8Array(len);
  const b = textEncoder.encode(str || '');
  out.set(b.subarray(0, len - 1), 0);
  return out;
}

function trimPayload(payload) {
  let n = payload.length;
  while (n > 1 && payload[n - 1] === 0) n--;
  return payload.subarray(0, n);
}

export class MavlinkCodec {
  constructor({ sysid = 255, compid = 190 } = {}) {
    this.sysid = sysid;
    this.compid = compid;
    this.seq = 0;
    this.rxBuffer = new Uint8Array(0);
    this.dropped = 0;
  }

  reset() {
    this.rxBuffer = new Uint8Array(0);
    this.dropped = 0;
    this.seq = 0;
  }

  encode(msgid, payload, { sysid = this.sysid, compid = this.compid } = {}) {
    const body = trimPayload(payload);
    const frame = new Uint8Array(10 + body.length + 2);
    frame[0] = 0xfd;
    frame[1] = body.length;
    frame[2] = 0;
    frame[3] = 0;
    frame[4] = this.seq & 0xff;
    frame[5] = sysid & 0xff;
    frame[6] = compid & 0xff;
    frame[7] = msgid & 0xff;
    frame[8] = (msgid >> 8) & 0xff;
    frame[9] = (msgid >> 16) & 0xff;
    frame.set(body, 10);
    const crc = crcCompute(frame.subarray(1, 10 + body.length), CRC_EXTRA[msgid] ?? 0);
    frame[frame.length - 2] = crc & 0xff;
    frame[frame.length - 1] = (crc >> 8) & 0xff;
    this.seq = (this.seq + 1) & 0xff;
    return frame;
  }

  /** 追加串口数据并解出完整消息数组。 */
  push(chunk) {
    if (!chunk || !chunk.length) return [];
    const merged = new Uint8Array(this.rxBuffer.length + chunk.length);
    merged.set(this.rxBuffer, 0);
    merged.set(chunk, this.rxBuffer.length);
    this.rxBuffer = merged;

    const messages = [];
    let offset = 0;
    const buf = this.rxBuffer;
    while (offset < buf.length) {
      const magic = buf[offset];
      if (magic !== 0xfd && magic !== 0xfe) { offset++; this.dropped++; continue; }
      if (magic === 0xfe) {
        if (buf.length - offset < 8) break;
        const len = buf[offset + 1];
        const total = 8 + len + 2;
        if (buf.length - offset < total) break;
        const msgid = buf[offset + 5];
        const extra = CRC_EXTRA[msgid];
        if (extra !== undefined) {
          const crc = crcCompute(buf.subarray(offset + 1, offset + 6 + len), extra);
          const got = buf[offset + 6 + len] | (buf[offset + 7 + len] << 8);
          if (crc === got) {
            messages.push(this._decode(msgid, buf.subarray(offset + 6, offset + 6 + len),
              buf[offset + 3], buf[offset + 4], buf[offset + 2], 1));
          } else this.dropped++;
        }
        offset += total;
        continue;
      }
      if (buf.length - offset < 12) break;
      const len = buf[offset + 1];
      const incompat = buf[offset + 2];
      const signed = (incompat & 0x01) !== 0;
      const total = 12 + len + (signed ? 13 : 0);
      if (buf.length - offset < total) break;
      const msgid = buf[offset + 7] | (buf[offset + 8] << 8) | (buf[offset + 9] << 16);
      const extra = CRC_EXTRA[msgid];
      if (extra !== undefined) {
        const crc = crcCompute(buf.subarray(offset + 1, offset + 10 + len), extra);
        const got = buf[offset + 10 + len] | (buf[offset + 11 + len] << 8);
        if (crc === got) {
          messages.push(this._decode(msgid, buf.subarray(offset + 10, offset + 10 + len),
            buf[offset + 5], buf[offset + 6], buf[offset + 4], 2));
        } else this.dropped++;
      }
      offset += total;
    }
    this.rxBuffer = buf.subarray(offset);
    if (this.rxBuffer.length > 8192) this.rxBuffer = this.rxBuffer.subarray(this.rxBuffer.length - 4096);
    return messages;
  }

  _decode(id, payload, sysid, compid, seq, version) {
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const msg = { id, sysid, compid, seq, version, payload, fields: {} };
    const f = msg.fields;
    try {
      switch (id) {
        case MAV.HEARTBEAT:
          if (payload.length >= 9) {
            f.customMode = dv.getUint32(0, true);
            f.type = dv.getUint8(4);
            f.autopilot = dv.getUint8(5);
            f.baseMode = dv.getUint8(6);
            f.systemStatus = dv.getUint8(7);
            f.mavlinkVersion = dv.getUint8(8);
          }
          break;
        case MAV.SERIAL_CONTROL:
          if (payload.length >= 9) {
            f.baudrate = dv.getUint32(0, true);
            f.timeout = dv.getUint16(4, true);
            f.device = dv.getUint8(6);
            f.flags = dv.getUint8(7);
            f.count = dv.getUint8(8);
            f.data = payload.slice(9, 9 + Math.min(f.count, 70));
            f.text = textDecoder.decode(f.data);
          }
          break;
        case MAV.COMMAND_ACK:
          if (payload.length >= 3) {
            f.command = dv.getUint16(0, true);
            f.result = dv.getUint8(2);
          }
          break;
        case MAV.PARAM_VALUE:
          if (payload.length >= 25) {
            f.paramValue = dv.getFloat32(0, true);
            f.paramCount = dv.getUint16(4, true);
            f.paramIndex = dv.getUint16(6, true);
            f.paramId = textDecoder.decode(payload.slice(8, 24)).replace(/\0.*$/, '');
            f.paramType = dv.getUint8(24);
          }
          break;
        case MAV.STATUSTEXT:
          if (payload.length >= 1) {
            f.severity = dv.getUint8(0);
            f.text = textDecoder.decode(payload.slice(1, 51)).replace(/\0.*$/, '');
          }
          break;
        case MAV.HIGHRES_IMU:
          if (payload.length >= 62) {
            f.timeUsec = Number(dv.getBigUint64(0, true));
            f.xacc = dv.getFloat32(8, true); f.yacc = dv.getFloat32(12, true); f.zacc = dv.getFloat32(16, true);
            f.xgyro = dv.getFloat32(20, true); f.ygyro = dv.getFloat32(24, true); f.zgyro = dv.getFloat32(28, true);
            f.xmag = dv.getFloat32(32, true); f.ymag = dv.getFloat32(36, true); f.zmag = dv.getFloat32(40, true);
            f.absPressure = dv.getFloat32(44, true);
            f.diffPressure = dv.getFloat32(48, true);
            f.pressureAlt = dv.getFloat32(52, true);
            f.temperature = dv.getFloat32(56, true);
            f.fieldsUpdated = dv.getUint16(60, true);
            f.id = payload.length >= 63 ? dv.getUint8(62) : 0;
          }
          break;
        case MAV.ATTITUDE:
          if (payload.length >= 28) {
            f.timeBootMs = dv.getUint32(0, true);
            f.roll = dv.getFloat32(4, true);
            f.pitch = dv.getFloat32(8, true);
            f.yaw = dv.getFloat32(12, true);
            f.rollspeed = dv.getFloat32(16, true);
            f.pitchspeed = dv.getFloat32(20, true);
            f.yawspeed = dv.getFloat32(24, true);
          }
          break;
        case MAV.RC_CHANNELS:
          if (payload.length >= 42) {
            f.chancount = dv.getUint8(0);
            f.chan1 = dv.getUint16(4, true);
            f.chan2 = dv.getUint16(6, true);
            f.chan3 = dv.getUint16(8, true);
            f.chan4 = dv.getUint16(10, true);
            f.rssi = dv.getUint8(40);
          }
          break;
        default:
          break;
      }
    } catch (err) {
      msg.decodeError = String(err);
    }
    return msg;
  }

  // ---- 编码快捷方法 ----
  heartbeat() {
    const p = new Uint8Array(9);
    const dv = new DataView(p.buffer);
    dv.setUint32(0, 0, true);
    p[4] = 6;   // MAV_TYPE_GCS
    p[5] = 8;   // MAV_AUTOPILOT_INVALID
    p[6] = 0;
    p[7] = 4;   // MAV_STATE_ACTIVE
    p[8] = 3;
    return this.encode(MAV.HEARTBEAT, p);
  }

  serialControl(dataBytes, { device = SERIAL_CONTROL_DEV_SHELL, flags = 6, timeout = 0, baudrate = 0 } = {}) {
    const p = new Uint8Array(79);
    const dv = new DataView(p.buffer);
    dv.setUint32(0, baudrate, true);
    dv.setUint16(4, timeout, true);
    p[6] = device;
    p[7] = flags;
    p[8] = Math.min(dataBytes.length, 70);
    p.set(dataBytes.subarray(0, 70), 9);
    return this.encode(MAV.SERIAL_CONTROL, p);
  }

  commandLong(command, p1 = 0, p2 = 0, p3 = 0, p4 = 0, p5 = 0, p6 = 0, p7 = 0,
    targetSystem = 1, targetComponent = 1, confirmation = 0) {
    const p = new Uint8Array(33);
    const dv = new DataView(p.buffer);
    dv.setFloat32(0, p1, true);
    dv.setFloat32(4, p2, true);
    dv.setFloat32(8, p3, true);
    dv.setFloat32(12, p4, true);
    dv.setFloat32(16, p5, true);
    dv.setFloat32(20, p6, true);
    dv.setFloat32(24, p7, true);
    dv.setUint16(28, command, true);
    p[30] = targetSystem;
    p[31] = targetComponent;
    p[32] = confirmation;
    return this.encode(MAV.COMMAND_LONG, p);
  }

  requestDataStream(streamId, rateHz, start = 1, targetSystem = 1, targetComponent = 1) {
    const p = new Uint8Array(6);
    p[0] = targetSystem;
    p[1] = targetComponent;
    p[2] = streamId;
    new DataView(p.buffer).setUint16(3, rateHz, true);
    p[5] = start;
    return this.encode(MAV.REQUEST_DATA_STREAM, p);
  }

  messageInterval(messageId, intervalUs) {
    const p = new Uint8Array(6);
    const dv = new DataView(p.buffer);
    dv.setUint16(0, messageId, true);
    dv.setInt32(2, intervalUs, true);
    return this.encode(MAV.MESSAGE_INTERVAL, p);
  }

  paramRequestRead(paramId, paramIndex = -1, targetSystem = 1, targetComponent = 1) {
    const p = new Uint8Array(20);
    const dv = new DataView(p.buffer);
    dv.setInt16(0, paramIndex, true);
    p[2] = targetSystem;
    p[3] = targetComponent;
    p.set(fixedString(paramId, 16), 4);
    return this.encode(MAV.PARAM_REQUEST_READ, p);
  }

  paramSet(paramId, value, paramType = 9, targetSystem = 1, targetComponent = 1) {
    const p = new Uint8Array(23);
    p[0] = targetSystem;
    p[1] = targetComponent;
    p.set(fixedString(paramId, 16), 2);
    new DataView(p.buffer).setFloat32(18, value, true);
    p[22] = paramType;
    return this.encode(MAV.PARAM_SET, p);
  }
}
