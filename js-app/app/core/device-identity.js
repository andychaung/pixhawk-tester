'use strict';

/**
 * 设备实例身份（改造计划 4.3-4~6）。
 *
 * - 稳定内部标识：topic + 真实实例号（uORB 真实编号），禁止用数组下标当身份；
 * - 实例对齐：预期槽位 vs 实际发现按真实编号一一对应，编号不连续时保留原编号
 *   （#0、#2 不得被重排成 #0、#1，P0-02）；
 * - 身份字段：dmesg 注册行的 driver/model/bus/addr 与 listener 的 device_id
 *   作为辅助证据（可获得时记录，不可获得时为 null，不虚构）。
 */

/**
 * 稳定设备标识。
 * @param {string} topic   uORB topic（如 sensor_gyro）
 * @param {number} instance 真实实例号
 * @param {{deviceId?:number|null}} [identity] 可获得的身份字段
 */
export function stableDeviceKey(topic, instance, identity = null) {
  const base = `${topic}#${instance}`;
  const did = identity?.deviceId;
  if (did !== null && did !== undefined && did !== '') return `${base}+dev${did}`;
  return base;
}

/**
 * 预期槽位与实际发现对齐（保留真实编号，不压缩重排）。
 *
 * @param {number[]} expectedSlots 预期槽位（来自 Profile）
 * @param {number[]|null|undefined} discovered 实际发现的真实实例号；
 *        null/undefined = 实例明细未确认 → 不做缺失裁决（found 标 null）
 * @returns {{
 *   confirmed: boolean,
 *   pairs: Array<{slot:number, instance:number, found:boolean|null}>,
 *   missing: number[], extras: number[]
 * }}
 */
export function alignInstances(expectedSlots, discovered) {
  const exp = [...new Set(expectedSlots || [])].sort((a, b) => a - b);
  if (discovered === null || discovered === undefined) {
    return {
      confirmed: false,
      pairs: exp.map((slot) => ({ slot, instance: slot, found: null })),
      missing: [],
      extras: [],
    };
  }
  const found = new Set(discovered);
  const expSet = new Set(exp);
  return {
    confirmed: true,
    pairs: exp.map((slot) => ({ slot, instance: slot, found: found.has(slot) })),
    missing: exp.filter((s) => !found.has(s)),
    extras: [...discovered].filter((i) => !expSet.has(i)).sort((a, b) => a - b),
  };
}

/**
 * 从 dmesg 注册行条目生成身份描述（有几分说几分，缺字段不补）。
 * @param {{model?:string, bus?:string, busNum?:number, addr?:string|null, inst?:number}|null} regEntry
 */
export function describeIdentity(regEntry) {
  if (!regEntry) return '';
  const parts = [];
  if (regEntry.model) parts.push(regEntry.model);
  if (regEntry.bus && regEntry.busNum !== undefined && regEntry.busNum !== null) {
    parts.push(`${regEntry.bus} bus ${regEntry.busNum}`);
  }
  if (regEntry.addr) parts.push(regEntry.addr);
  return parts.join(' / ');
}


/**
 * 构建逐实例传感器身份档案，并在同一应用会话内追踪槽位身份变化。
 * 不把实例号当作物理身份；优先 device_id，其次使用型号/总线/地址组合。
 */
export function recordSensorIdentity(state, { topic, instance, sample, device, profile, inventoryDiff }) {
  const type = ({
    sensor_gyro: 'gyro', sensor_accel: 'accel', sensor_mag: 'mag',
    sensor_baro: 'baro', sensor_gps: 'gps', battery_status: 'battery',
  })[topic] || topic;
  const expected = (profile?.expectedDevices || []).find((entry) => entry.type === type) || null;
  const profileExpected = profile?.configured
    ? !!expected && instance >= 0 && instance < Number(expected.expectedCount || 0)
    : null;
  const inventoryMatch = inventoryDiff?.matched?.some((entry) => entry.type === type && entry.instance === instance) ?? null;
  const inventoryMissing = inventoryDiff?.missing?.some((entry) => entry.type === type && entry.instance === instance) ?? null;
  const bus = sample?.device_bus || null;
  const deviceId = Number.isInteger(sample?.device_id) ? sample.device_id : null;
  const model = device?.model || '';
  const driver = device?.driver || '';
  const isExternal = typeof sample?.is_external === 'boolean' ? sample.is_external : null;
  const physicalToken = deviceId !== null
    ? ['dev', deviceId, model, driver, bus?.type || '', bus?.num ?? '', bus?.addr || '', isExternal ?? ''].join('|')
    : (model || driver || bus)
      ? [model, driver, bus?.type || '', bus?.num ?? '', bus?.addr || '', isExternal ?? ''].join('|')
      : null;
  const slotKey = `${topic}#${instance}`;
  const history = state.sensorIdentityHistory instanceof Map
    ? state.sensorIdentityHistory
    : (state.sensorIdentityHistory = new Map());
  const previous = history.get(slotKey) || null;
  const changed = !!(previous?.physicalToken && physicalToken && previous.physicalToken !== physicalToken);
  const record = {
    slotKey,
    stableKey: stableDeviceKey(topic, instance, { deviceId }),
    topic,
    type,
    instance,
    deviceId,
    deviceType: sample?.device_type || null,
    model: model || null,
    driver: driver || null,
    bus: bus ? { type: bus.type, number: bus.num, address: bus.addr || null } : null,
    isExternal,
    profileId: profile?.profileId || null,
    profileVersion: profile?.profileVersion || null,
    profileExpected,
    profileInventoryStatus: inventoryMatch ? 'MATCHED' : inventoryMissing ? 'MISSING' : profileExpected === false ? 'EXTRA' : null,
    expected: expected ? {
      logicalId: expected.logicalId,
      required: !!expected.required,
      expectedCount: expected.expectedCount,
      identification: expected.identification || null,
    } : null,
    physicalToken,
    identityChangedSincePreviousObservation: changed,
    previous: changed ? {
      deviceId: previous.deviceId ?? null,
      model: previous.model ?? null,
      driver: previous.driver ?? null,
      bus: previous.bus ?? null,
      isExternal: previous.isExternal ?? null,
    } : null,
  };
  if (changed) {
    state.sensorIdentityEvents ||= [];
    state.sensorIdentityEvents.push({
      at: new Date().toISOString(),
      slotKey,
      topic,
      instance,
      previous: record.previous,
      current: {
        deviceId,
        deviceType: record.deviceType,
        model: record.model,
        driver: record.driver,
        bus: record.bus,
        isExternal,
        physicalToken,
      },
    });
  }
  history.set(slotKey, record);
  state.sensorIdentityInventory ||= {};
  state.sensorIdentityInventory[slotKey] = record;
  return record;
}
