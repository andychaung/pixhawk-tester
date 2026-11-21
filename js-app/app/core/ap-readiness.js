'use strict';

/**
 * 产线初始化状态噪声剥离（R17）。
 *
 * 生产板都是刚烧完、没标定、没接外部模块的"初始化状态"。ArduPilot 上电后固件自己
 * 会报一堆未就绪：GPS 没有定位、罗盘没标定、EKF 没收敛、RC 没接、PreArm 拦住解锁、
 * 电池没接。这些是初始化态的固有输出，不是器件坏了——如果不剥离，每台好板都会被误判。
 *
 * 本模块只做"归因"，不做判定：
 *   1. 传感器健康位分级：自带器件位（陀螺/加计/磁/气压）不健康才算器件异常；
 *      依赖外部条件的位（GPS/光流/测距/RC/日志…）不健康只说明"外部条件没满足"；
 *      算法功能位（EKF/姿态/高度…）根本不是器件位，不看。
 *   2. 健康位与数据流交叉验证：健康位说不健康、但对应数据流判定通过时以数据流为准
 *      （固件健康位在初始化过程中可能还没刷新）。
 *   3. 固件文本消息（STATUSTEXT）只作开机信息展示，不参与任何器件判定。
 */

/** MAV_SYS_STATUS_SENSOR 位值（common.xml MAV_SYS_STATUS_SENSOR 枚举）。 */
export const SENSOR_BIT = {
  GYRO: 0x01,
  ACCEL: 0x02,
  MAG: 0x04,
  BARO: 0x08,
  DIFF_PRESSURE: 0x10,
  GPS: 0x20,
  OPTICAL_FLOW: 0x40,
  VISION_POSITION: 0x80,
  LASER_POSITION: 0x100,
  GROUND_TRUTH: 0x200,
  ANGULAR_RATE_CONTROL: 0x400,
  ATTITUDE_STABILIZATION: 0x800,
  YAW_POSITION: 0x1000,
  Z_ALTITUDE_CONTROL: 0x2000,
  XY_POSITION_CONTROL: 0x4000,
  MOTOR_OUTPUTS: 0x8000,
  RC_RECEIVER: 0x10000,
  GYRO2: 0x20000,
  ACCEL2: 0x40000,
  MAG2: 0x80000,
  GEOFENCE: 0x100000,
  AHRS: 0x200000,
  TERRAIN: 0x400000,
  REVERSE_MOTOR: 0x800000,
  LOGGING: 0x1000000,
  BATTERY: 0x2000000,
  PROXIMITY: 0x4000000,
  SATCOM: 0x8000000,
  PREARM_CHECK: 0x10000000,
  OBSTACLE_AVOIDANCE: 0x20000000,
  PROPULSION: 0x40000000,
};

/**
 * 自带器件位：芯片焊在板上、开机即工作，不健康就是器件/驱动自证异常。
 * 只有这几类位允许判器件 FAIL。
 */
export const DEVICE_SENSOR_BITS = [
  { bit: SENSOR_BIT.GYRO, name: '陀螺仪', key: 'gyro' },
  { bit: SENSOR_BIT.ACCEL, name: '加速度计', key: 'accel' },
  { bit: SENSOR_BIT.MAG, name: '磁力计', key: 'mag' },
  { bit: SENSOR_BIT.BARO, name: '气压计', key: 'baro' },
];

/**
 * 外部依赖位：健康与否取决于板外条件（天空、标定、RC、其它外设）。
 * 生产台架上这些位不健康是常态，只说明"条件没满足"，不判器件。
 */
export const EXTERNAL_SENSOR_BITS = [
  { bit: SENSOR_BIT.GPS, name: 'GPS', why: '没有卫星/未定位' },
  { bit: SENSOR_BIT.OPTICAL_FLOW, name: '光流', why: '无光流模块或无有效读数' },
  { bit: SENSOR_BIT.VISION_POSITION, name: '视觉定位', why: '无视觉模块或未初始化' },
  { bit: SENSOR_BIT.LASER_POSITION, name: '激光测距', why: '无测距模块或无有效读数' },
  { bit: SENSOR_BIT.GROUND_TRUTH, name: '外部真值', why: '无外部定位源' },
  { bit: SENSOR_BIT.RC_RECEIVER, name: 'RC 接收', why: '未接遥控接收机' },
  { bit: SENSOR_BIT.DIFF_PRESSURE, name: '差压', why: '无差压计' },
  { bit: SENSOR_BIT.GYRO2, name: '第二陀螺', why: '第二实例未启用/未就绪' },
  { bit: SENSOR_BIT.ACCEL2, name: '第二加计', why: '第二实例未启用/未就绪' },
  { bit: SENSOR_BIT.MAG2, name: '第二磁力计', why: '第二实例未启用/未就绪' },
  { bit: SENSOR_BIT.PROXIMITY, name: '接近传感器', why: '未配置/无读数' },
  { bit: SENSOR_BIT.SATCOM, name: '卫星通信', why: '未配置/无读数' },
];

/**
 * 算法 / 功能位：不是器件位（EKF、姿态解算、高度控制、电机输出、日志、
 * 解锁检查……）。固件没置这些位不代表器件坏，一律不参与器件判定。
 */
export const FEATURE_SENSOR_BITS = [
  SENSOR_BIT.ANGULAR_RATE_CONTROL, SENSOR_BIT.ATTITUDE_STABILIZATION,
  SENSOR_BIT.YAW_POSITION, SENSOR_BIT.Z_ALTITUDE_CONTROL, SENSOR_BIT.XY_POSITION_CONTROL,
  SENSOR_BIT.MOTOR_OUTPUTS, SENSOR_BIT.GEOFENCE, SENSOR_BIT.AHRS, SENSOR_BIT.TERRAIN,
  SENSOR_BIT.REVERSE_MOTOR, SENSOR_BIT.LOGGING, SENSOR_BIT.BATTERY,
  SENSOR_BIT.PREARM_CHECK, SENSOR_BIT.OBSTACLE_AVOIDANCE, SENSOR_BIT.PROPULSION,
];

/** 功能位展示名（不是器件位，只作说明用）。 */
const FEATURE_NAMES = {
  [SENSOR_BIT.ANGULAR_RATE_CONTROL]: '角速度控制',
  [SENSOR_BIT.ATTITUDE_STABILIZATION]: '姿态稳定',
  [SENSOR_BIT.YAW_POSITION]: '偏航位置',
  [SENSOR_BIT.Z_ALTITUDE_CONTROL]: '高度控制',
  [SENSOR_BIT.XY_POSITION_CONTROL]: '水平位置控制',
  [SENSOR_BIT.MOTOR_OUTPUTS]: '电机输出',
  [SENSOR_BIT.GEOFENCE]: '地理围栏',
  [SENSOR_BIT.AHRS]: 'AHRS',
  [SENSOR_BIT.TERRAIN]: '地形',
  [SENSOR_BIT.REVERSE_MOTOR]: '电机反向',
  [SENSOR_BIT.LOGGING]: '日志',
  [SENSOR_BIT.BATTERY]: '电池',
  [SENSOR_BIT.PREARM_CHECK]: '解锁检查',
  [SENSOR_BIT.OBSTACLE_AVOIDANCE]: '避障',
  [SENSOR_BIT.PROPULSION]: '动力系统',
};

const BIT_LABEL = new Map([
  ...DEVICE_SENSOR_BITS.map((b) => [b.bit, b.name]),
  ...EXTERNAL_SENSOR_BITS.map((b) => [b.bit, b.name]),
]);

/** 位值 → 展示名。 */
export function bitLabel(bit) {
  return BIT_LABEL.get(bit) || FEATURE_NAMES[bit] || '功能位';
}

/**
 * 把 SYS_STATUS 的三个位掩码拆成三类。
 *
 * @param {{present:number, enabled:number, health:number}} s
 * @returns {{
 *   deviceBad: Array<{bit:number,name:string,key:string}>,
 *   deviceOk: Array<{bit:number,name:string,key:string}>,
 *   externalNotReady: Array<{bit:number,name:string,why:string}>,
 *   featureNotReady: Array<{bit:number,name:string}>,
 * }}
 */
export function classifySensorBits({ present = 0, enabled = 0, health = 0 } = {}) {
  const p = Number(present) >>> 0;
  const e = Number(enabled) >>> 0;
  const h = Number(health) >>> 0;
  const deviceBad = [];
  const deviceOk = [];
  for (const b of DEVICE_SENSOR_BITS) {
    if (!(e & b.bit)) continue;                 // 固件没启用，不归本项管
    if (h & b.bit) deviceOk.push(b);
    else deviceBad.push(b);
  }
  const externalNotReady = [];
  for (const b of EXTERNAL_SENSOR_BITS) {
    if (!(e & b.bit)) continue;
    if (h & b.bit) continue;                   // 已就绪，不提
    externalNotReady.push(b);
  }
  const featureNotReady = [];
  for (const bit of FEATURE_SENSOR_BITS) {
    if ((e & bit) && !(h & bit)) {
      featureNotReady.push({ bit, name: bitLabel(bit) });
    }
  }
  return {
    deviceBad,
    deviceOk,
    externalNotReady,
    featureNotReady,
    presentBits: p,
    enabledBits: e,
    healthBits: h,
  };
}

// ---------------------------------------------------------------------
// 固件文本消息（STATUSTEXT）分类
// ---------------------------------------------------------------------

/**
 * 开机消息分类。判定顺序：硬件访问异常 → 外部条件未就绪 → 启动过程信息 → 其它。
 * 所有分类都只作展示，不参与器件判定。
 */
export const BOOT_TEXT_KIND = {
  HARDWARE: 'hardware',
  EXTERNAL: 'external',
  INIT: 'init',
  OTHER: 'other',
};

const TEXT_RULES = [
  // EKF 初始化失败通常是"没 GPS 还没收敛"，属外部条件，必须排在硬件规则前面
  {
    kind: BOOT_TEXT_KIND.EXTERNAL,
    label: '外部条件未就绪（未标定/无卫星/未接外部模块）',
    re: /(failed to initiali[sz]e|not initiali[sz]ed)\s+ekf/i,
  },
  {
    kind: BOOT_TEXT_KIND.EXTERNAL,
    label: '外部条件未就绪（未标定/无卫星/未接外部模块）',
    re: /ekf\w*.*(not ready|waiting|unavailable|isn'?t gps ready)/i,
  },
  {
    kind: BOOT_TEXT_KIND.HARDWARE,
    label: '疑似硬件访问异常',
    re: /(failed|unable|cannot|could not|can't)\s+(to\s+)?(open|read|write|init\w*)/i,
  },
  {
    kind: BOOT_TEXT_KIND.HARDWARE,
    label: '疑似硬件访问异常',
    re: /(bus error|bad crc|crc error|checksum error|device not found|no response from|not responding)/i,
  },
  {
    kind: BOOT_TEXT_KIND.EXTERNAL,
    label: '外部条件未就绪（未标定/无卫星/未接外部模块）',
    re: /(prearm|pre-?arm|arming disabled|not calibrated|calibrat\w*|needs calibration)/i,
  },
  {
    kind: BOOT_TEXT_KIND.EXTERNAL,
    label: '外部条件未就绪（未标定/无卫星/未接外部模块）',
    re: /(waits? for shared|waiting for|gps.*(not ready|no fix|unavailable)|no fix|not enough satellites)/i,
  },
  {
    kind: BOOT_TEXT_KIND.EXTERNAL,
    label: '外部条件未就绪（未标定/无卫星/未接外部模块）',
    re: /(no rc|rc.*(not connected|missing|disconnect|no signal)|no battery|battery.*0\s*v)/i,
  },
  {
    kind: BOOT_TEXT_KIND.INIT,
    label: '启动过程信息',
    re: /^(APM:|Ardu(Copter|Plane|Rover|Sub|Blimp|Tracker)|FRAME |Frame |IMU\d|BARO\d|COMPASS\d|RC:|GPS \d|BAT\d|SERVO\d|INS |Parachute|Initialis\w+|Initializing)/i,
  },
  {
    kind: BOOT_TEXT_KIND.INIT,
    label: '启动过程信息',
    re: /(connected|detected|found|version|Hz$|starting|loaded|loaded defaults)/i,
  },
];

/**
 * 单条固件文本 → 分类。
 * @param {string} text
 * @returns {{kind:string,label:string}}
 */
export function classifyBootText(text) {
  const s = String(text || '').trim();
  if (!s) return { kind: BOOT_TEXT_KIND.OTHER, label: '空消息' };
  for (const rule of TEXT_RULES) {
    if (rule.re.test(s)) return { kind: rule.kind, label: rule.label };
  }
  return { kind: BOOT_TEXT_KIND.OTHER, label: '其它固件消息' };
}

/**
 * 汇总一批固件文本消息。
 * @param {Array<string|{text:string}>} texts
 * @returns {{init:Array,external:Array,hardware:Array,other:Array,total:number}}
 */
export function summarizeBootTexts(texts) {
  const out = { init: [], external: [], hardware: [], other: [], total: 0 };
  for (const raw of texts || []) {
    const text = typeof raw === 'string' ? raw : String(raw?.text || '');
    if (!text.trim()) continue;
    out.total += 1;
    const c = classifyBootText(text);
    if (c.kind === BOOT_TEXT_KIND.INIT) out.init.push(text.trim());
    else if (c.kind === BOOT_TEXT_KIND.EXTERNAL) out.external.push(text.trim());
    else if (c.kind === BOOT_TEXT_KIND.HARDWARE) out.hardware.push(text.trim());
    else out.other.push(text.trim());
  }
  return out;
}
