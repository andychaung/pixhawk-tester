import assert from 'node:assert/strict';
import { MavlinkCodec, MAV, mavMessageName } from '../app/core/mavlink.js';
import { MAVLINK_DEFS } from '../app/core/mavlink-defs.js';

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
  } catch (err) {
    console.error(`FAIL ${name}: ${err.message}`);
    process.exitCode = 1;
  }
}

// 1) 代码里的 MAV 常量必须与官方定义表一致（防止手抄 ID 出错）
for (const [key, id] of Object.entries(MAV)) {
  check(`MAV.${key}`, () => {
    const def = MAVLINK_DEFS[id];
    assert.ok(def, `id ${id} 不在官方定义表里`);
    assert.equal(mavMessageName(id), key, `id ${id} 实际是 ${mavMessageName(id)}，不是 ${key}`);
  });
}

// 2) 官方表里不能有重复 ID / 名称
check('定义表自洽', () => {
  const ids = Object.keys(MAVLINK_DEFS).map(Number);
  assert.equal(new Set(ids).size, ids.length);
  const names = Object.values(MAVLINK_DEFS).map((d) => d.name);
  assert.equal(new Set(names).size, names.length);
});

// 3) HEARTBEAT 线序（custom_mode u32@0，type@4 …）
check('HEARTBEAT 编解码', () => {
  const codec = new MavlinkCodec();
  const [msg] = codec.push(codec.heartbeat());
  assert.equal(msg.id, MAV.HEARTBEAT);
  assert.equal(msg.fields.type, 6, 'type 应为 MAV_TYPE_GCS');
  assert.equal(msg.fields.autopilot, 8, 'autopilot 应为 MAV_AUTOPILOT_INVALID');
  assert.equal(msg.fields.custom_mode, 0);
  assert.equal(msg.fields.system_status, 4);
  assert.equal(msg.fields.mavlink_version, 3);
});

// 4) STATUSTEXT：severity u8@0 + text char[50]@1
check('STATUSTEXT 解码', () => {
  const codec = new MavlinkCodec();
  const text = 'hello px4';
  const payload = new Uint8Array(51);
  payload[0] = 6;
  payload.set(new TextEncoder().encode(text), 1);
  const [msg] = codec.push(codec.encode(MAV.STATUSTEXT, payload));
  assert.equal(msg.fields.severity, 6);
  assert.equal(msg.fields.text, text);
});

// 5) PARAM_VALUE：param_value f32@0 / param_id char[16]@8 / param_type u8@24
check('PARAM_VALUE 解码', () => {
  const codec = new MavlinkCodec();
  const payload = new Uint8Array(25);
  new DataView(payload.buffer).setFloat32(0, 400, true);
  new DataView(payload.buffer).setUint16(4, 3, true);
  new DataView(payload.buffer).setUint16(6, 7, true);
  payload.set(new TextEncoder().encode('IMU_GYRO_RATEMAX'), 8);
  payload[24] = 9;
  const [msg] = codec.push(codec.encode(MAV.PARAM_VALUE, payload));
  assert.equal(msg.fields.param_value, 400);
  assert.equal(msg.fields.param_count, 3);
  assert.equal(msg.fields.param_index, 7);
  assert.equal(msg.fields.param_id, 'IMU_GYRO_RATEMAX');
  assert.equal(msg.fields.param_type, 9);
});

// 6) PARAM_SET 线序：param_value f32@0 / target_system@4 / param_id@6 / param_type@22
check('PARAM_SET 编解码', () => {
  const codec = new MavlinkCodec();
  const [msg] = codec.push(codec.paramSet('MPC_XY_P', 0.5, 9, 1, 1));
  assert.equal(msg.fields.param_value, 0.5);
  assert.equal(msg.fields.target_system, 1);
  assert.equal(msg.fields.target_component, 1);
  assert.equal(msg.fields.param_id, 'MPC_XY_P');
  assert.equal(msg.fields.param_type, 9);
});

// 7) MESSAGE_INTERVAL：消息 ID 必须是 244，线序 interval_us i32@0 / message_id u16@4
check('MESSAGE_INTERVAL 编解码', () => {
  assert.equal(MAV.MESSAGE_INTERVAL, 244);
  const codec = new MavlinkCodec();
  const [msg] = codec.push(codec.messageInterval(105, 100000));
  assert.equal(msg.fields.interval_us, 100000);
  assert.equal(msg.fields.message_id, 105);
});

// 8) REQUEST_DATA_STREAM 线序：rate u16@0 / target_system@2 / stream_id@4 / start@5
check('REQUEST_DATA_STREAM 编解码', () => {
  const codec = new MavlinkCodec();
  const [msg] = codec.push(codec.requestDataStream(6, 5, 1, 1, 1));
  assert.equal(msg.fields.req_message_rate, 5);
  assert.equal(msg.fields.target_system, 1);
  assert.equal(msg.fields.target_component, 1);
  assert.equal(msg.fields.req_stream_id, 6);
  assert.equal(msg.fields.start_stop, 1);
});

// 9) PARAM_REQUEST_READ 线序：param_index i16@0 / target_system@2 / param_id@4
check('PARAM_REQUEST_READ 编解码', () => {
  const codec = new MavlinkCodec();
  const [msg] = codec.push(codec.paramRequestRead('IMU_GYRO_RATEMAX', -1, 1, 1));
  assert.equal(msg.fields.param_index, -1);
  assert.equal(msg.fields.target_system, 1);
  // PARAM_ID 是 char[16]，最多 15 个字符 + NUL
  assert.equal(msg.fields.param_id, 'IMU_GYRO_RATEMA');
});

// 10) SERIAL_CONTROL 线序：baudrate u32@0 / device@6 / flags@7 / count@8 / data@9
check('SERIAL_CONTROL 编解码', () => {
  const codec = new MavlinkCodec();
  const [msg] = codec.push(codec.serialControl(new TextEncoder().encode('ver all\n')));
  assert.equal(msg.fields.device, 10);
  assert.equal(msg.fields.flags, 6);
  assert.equal(msg.fields.count, 8);
  assert.equal(msg.fields.text, 'ver all\n');
  assert.equal(msg.fields.data.length, 70);
});

// 11) COMMAND_LONG 线序：param1..7 f32 / command u16@28 / target_system@30
check('COMMAND_LONG 编解码', () => {
  const codec = new MavlinkCodec();
  const [msg] = codec.push(codec.commandLong(246, 1, 0, 0, 0, 0, 0, 0, 1, 1));
  assert.equal(msg.fields.command, 246);
  assert.equal(msg.fields.param1, 1);
  assert.equal(msg.fields.target_system, 1);
  assert.equal(msg.fields.target_component, 1);
});

// 12) CRC 错误的帧必须被丢弃；CRC 正确的帧必须解出
check('CRC 校验', () => {
  const codec = new MavlinkCodec();
  const frame = codec.heartbeat();
  const bad = frame.slice();
  bad[bad.length - 1] ^= 0xff;
  assert.equal(codec.push(bad).length, 0);
  assert.ok(codec.dropped > 0);
  assert.equal(codec.push(codec.heartbeat()).length, 1);
});

// 13) 未知消息 ID 不应被当成已知消息解出（但也不能崩）
check('未知消息不崩溃', () => {
  const codec = new MavlinkCodec();
  const payload = new Uint8Array(4);
  assert.equal(codec.push(codec.encode(60000, payload)).length, 0);
  assert.ok(codec.unknown > 0);
});

// 14) 官方表里每条消息的字段偏移必须单调不重叠
check('字段偏移不重叠', () => {
  for (const [id, def] of Object.entries(MAVLINK_DEFS)) {
    const spans = def.fields.map((f) => [f.o, f.o + f.l]).sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < spans.length; i++) {
      assert.ok(spans[i][0] >= spans[i - 1][1],
        `${def.name}(${id}) 字段区间重叠: ${spans[i - 1]} vs ${spans[i]}`);
    }
    assert.ok(def.minLen <= def.len, `${def.name} minLen>len`);
  }
});

console.log(`mavlink-defs: ${passed} 项断言通过`);
