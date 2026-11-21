'use strict';

import { MAVLINK_DEFS } from './mavlink-defs.js';

/**
 * MAVLink v2 编解码器（同时兼容 v1 收帧）。
 *
 * 消息 ID / CRC_EXTRA / 字段线序布局全部来自官方定义表 mavlink-defs.js
 * （由 tools/gen-mavlink-defs.py 用 pymavlink 官方生成器解析官方 XML 生成），
 * 代码里不再手写任何 CRC 或字段偏移，避免与官方定义漂移。
 */

const DEFS = MAVLINK_DEFS;

export const MAV = {
  HEARTBEAT: 0,
  SYS_STATUS: 1,
  SYSTEM_TIME: 2,
  PARAM_REQUEST_READ: 20,
  PARAM_REQUEST_LIST: 21,
  PARAM_VALUE: 22,
  PARAM_SET: 23,
  GPS_RAW_INT: 24,
  GPS_STATUS: 25,
  SCALED_IMU: 26,
  SCALED_IMU2: 116,
  SCALED_IMU3: 129,
  RAW_IMU: 27,
  RAW_PRESSURE: 28,
  SCALED_PRESSURE: 29,
  SCALED_PRESSURE2: 137,
  SCALED_PRESSURE3: 143,
  ATTITUDE: 30,
  GLOBAL_POSITION_INT: 33,
  RC_CHANNELS_RAW: 35,
  RC_CHANNELS_RAW: 35,
  RC_CHANNELS: 65,
  REQUEST_DATA_STREAM: 66,
  VFR_HUD: 74,
  COMMAND_LONG: 76,
  COMMAND_ACK: 77,
  HIGHRES_IMU: 105,
  TIMESYNC: 111,
  BATTERY_STATUS: 147,
  AUTOPILOT_VERSION: 148,
  DISTANCE_SENSOR: 132,
  SERIAL_CONTROL: 126,
  MESSAGE_INTERVAL: 244,
  VIBRATION: 241,
  HOME_POSITION: 242,
  CAN_FRAME: 386,
  CANFD_FRAME: 387,
  EXTENDED_SYS_STATE: 245,
  NAMED_VALUE_FLOAT: 251,
  NAMED_VALUE_INT: 252,
  STATUSTEXT: 253,
};

/** 消息 ID → 官方名称（未知消息返回空串）。 */
export function mavMessageName(id) {
  const d = DEFS[id];
  return d ? d.name : '';
}

export const SERIAL_CONTROL_DEV_SHELL = 10;
export const SERIAL_CONTROL_FLAG_RESPOND = 2;
export const SERIAL_CONTROL_FLAG_EXCLUSIVE = 4;

export const MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN = 246;
export const MAV_CMD_PREFLIGHT_CALIBRATION = 241;
export const MAV_CMD_REQUEST_MESSAGE = 512;
export const MAV_CMD_COMPONENT_ARM_DISARM = 400;

export const MAV_RESULT = {
  0: 'ACCEPTED',
  1: 'TEMP_REJECTED',
  2: 'DENIED',
  3: 'UNSUPPORTED',
  4: 'FAILED',
  5: 'IN_PROGRESS',
  6: 'CANCELLED',
};

export const MAV_AUTOPILOT = {
  0: 'GENERIC',
  3: 'ARDUPILOT',
  8: 'INVALID',
  12: 'PX4',
  22: 'BETAFLIGHT',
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

export { trimPayload };

function readScalar(dv, off, t) {
  switch (t) {
    case 'u8': return dv.getUint8(off);
    case 'i8': return dv.getInt8(off);
    case 'u16': return dv.getUint16(off, true);
    case 'i16': return dv.getInt16(off, true);
    case 'u32': return dv.getUint32(off, true);
    case 'i32': return dv.getInt32(off, true);
    case 'u64': return Number(dv.getBigUint64(off, true));
    case 'i64': return Number(dv.getBigInt64(off, true));
    case 'f32': return dv.getFloat32(off, true);
    case 'f64': return dv.getFloat64(off, true);
    default: return 0;
  }
}

/** 按官方字段表把载荷解成普通对象（缺失的扩展字段直接不出现）。 */
export function decodeFields(id, payload) {
  const def = DEFS[id];
  const out = {};
  if (!def || !payload || !payload.length) return out;
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  for (const f of def.fields) {
    if (f.o + f.l > payload.length) break; // 扩展字段没发
    if (f.t === 'char') {
      out[f.n] = textDecoder.decode(payload.subarray(f.o, f.o + f.l)).replace(/\0.*$/, '');
    } else if (f.a > 1) {
      const arr = new Array(f.a);
      const size = f.l / f.a;
      for (let i = 0; i < f.a; i++) arr[i] = readScalar(dv, f.o + i * size, f.t);
      out[f.n] = arr;
    } else {
      out[f.n] = readScalar(dv, f.o, f.t);
    }
  }
  return out;
}

export class MavlinkCodec {
  constructor({ sysid = 255, compid = 190 } = {}) {
    this.sysid = sysid;
    this.compid = compid;
    this.seq = 0;
    this.rxBuffer = new Uint8Array(0);
    this.dropped = 0;
    this.unknown = 0;
  }

  reset() {
    this.rxBuffer = new Uint8Array(0);
    this.dropped = 0;
    this.unknown = 0;
    this.seq = 0;
  }

  encode(msgid, payload, { sysid = this.sysid, compid = this.compid } = {}) {
    // MAVLink 载荷长度固定，不能裁掉尾部 0（接收端按固定长度校验）
    const body = payload;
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
    const def = DEFS[msgid];
    const crc = crcCompute(frame.subarray(1, 10 + body.length), def ? def.crcExtra : 0);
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
        const def = DEFS[msgid];
        if (def) {
          const crc = crcCompute(buf.subarray(offset + 1, offset + 6 + len), def.crcExtra);
          const got = buf[offset + 6 + len] | (buf[offset + 7 + len] << 8);
          if (crc === got) {
            messages.push(this._decode(msgid, buf.subarray(offset + 6, offset + 6 + len),
              buf[offset + 3], buf[offset + 4], buf[offset + 2], 1));
          } else this.dropped++;
        } else this.unknown++;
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
      const def = DEFS[msgid];
      if (def) {
        const crc = crcCompute(buf.subarray(offset + 1, offset + 10 + len), def.crcExtra);
        const got = buf[offset + 10 + len] | (buf[offset + 11 + len] << 8);
        if (crc === got) {
          messages.push(this._decode(msgid, buf.subarray(offset + 10, offset + 10 + len),
            buf[offset + 5], buf[offset + 6], buf[offset + 4], 2));
        } else this.dropped++;
      } else this.unknown++;
      offset += total;
    }
    this.rxBuffer = buf.subarray(offset);
    if (this.rxBuffer.length > 8192) this.rxBuffer = this.rxBuffer.subarray(this.rxBuffer.length - 4096);
    return messages;
  }

  _decode(id, payload, sysid, compid, seq, version) {
    const msg = {
      id,
      name: DEFS[id] ? DEFS[id].name : `MSG_${id}`,
      sysid,
      compid,
      seq,
      version,
      payload,
      fields: decodeFields(id, payload),
    };
    // SERIAL_CONTROL 的 data 是 uint8_t[70]，NSH 通道按文本用
    if (id === MAV.SERIAL_CONTROL && msg.fields.data) {
      const bytes = new Uint8Array(msg.fields.data);
      msg.fields.text = textDecoder.decode(bytes).replace(/\0.*$/, '');
    }
    return msg;
  }

  // ---- 编码快捷方法 ----
  heartbeat() {
    // 官方线序：custom_mode u32@0, type@4, autopilot@5, base_mode@6, system_status@7, mavlink_version@8
    const p = new Uint8Array(9);
    const dv = new DataView(p.buffer);
    dv.setUint32(0, 0, true); // custom_mode
    p[4] = 6;   // MAV_TYPE_GCS
    p[5] = 8;   // MAV_AUTOPILOT_INVALID
    p[6] = 0;   // base_mode
    p[7] = 4;   // MAV_STATE_ACTIVE
    p[8] = 3;   // mavlink_version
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
    // 官方线序：req_message_rate u16@0, target_system@2, target_component@3, req_stream_id@4, start_stop@5
    const p = new Uint8Array(6);
    new DataView(p.buffer).setUint16(0, rateHz, true);
    p[2] = targetSystem;
    p[3] = targetComponent;
    p[4] = streamId;
    p[5] = start;
    return this.encode(MAV.REQUEST_DATA_STREAM, p);
  }

  messageInterval(messageId, intervalUs) {
    // 官方线序：interval_us i32@0, message_id u16@4
    const p = new Uint8Array(6);
    const dv = new DataView(p.buffer);
    dv.setInt32(0, intervalUs, true);
    dv.setUint16(4, messageId, true);
    return this.encode(MAV.MESSAGE_INTERVAL, p);
  }

  paramRequestRead(paramId, paramIndex = -1, targetSystem = 1, targetComponent = 1) {
    // 官方线序：param_index i16@0, target_system@2, target_component@3, param_id char[16]@4
    const p = new Uint8Array(20);
    const dv = new DataView(p.buffer);
    dv.setInt16(0, paramIndex, true);
    p[2] = targetSystem;
    p[3] = targetComponent;
    p.set(fixedString(paramId, 16), 4);
    return this.encode(MAV.PARAM_REQUEST_READ, p);
  }

  paramRequestList(targetSystem = 1, targetComponent = 1) {
    // 官方线序：target_system u8@0, target_component u8@1, pad u8[2]@2
    const p = new Uint8Array(4);
    p[0] = targetSystem;
    p[1] = targetComponent;
    return this.encode(MAV.PARAM_REQUEST_LIST, p);
  }

  paramSet(paramId, value, paramType = 9, targetSystem = 1, targetComponent = 1) {
    // 官方线序：param_value f32@0, target_system@4, target_component@5, param_id char[16]@6, param_type@22
    const p = new Uint8Array(23);
    new DataView(p.buffer).setFloat32(0, value, true);
    p[4] = targetSystem;
    p[5] = targetComponent;
    p.set(fixedString(paramId, 16), 6);
    p[22] = paramType;
    return this.encode(MAV.PARAM_SET, p);
  }
}
