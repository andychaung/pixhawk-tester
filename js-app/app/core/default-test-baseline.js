'use strict';

// Frozen default production test set ported from master:
// 8e9f567205776c27e6722cd6e799127db6d9e16b
// Source: pixhawk_tester.py + pixhawk_tester_gui.py + sensor_tests.py +
// memory_tests.py + pixhawk_v6x_tests.py + hardware_tests.py.

export const DEFAULT_BASELINE_VERSION = 'master-8e9f5672';

export const DEFAULT_BASELINE_SENSOR_SLOTS = Object.freeze({
  gyro: Object.freeze([0, 1, 2]),
  accel: Object.freeze([0, 1, 2]),
  mag: Object.freeze([0]),
  baro: Object.freeze([0, 1]),
});

export const DEFAULT_BASELINE_SELECTED_IDS = Object.freeze([
  'boot:dmesg',
  'gyro:0', 'gyro:1', 'gyro:2',
  'accel:0', 'accel:1', 'accel:2',
  'mag:0',
  'baro:0', 'baro:1',
  'storage:fram', 'storage:param', 'storage:write',
  'storage:base', 'storage:imu', 'storage:sd',
  'hardware:io', 'hardware:phy',
]);

export const DEFAULT_BASELINE_OPTIONAL_IDS = Object.freeze([
  'mag:1', 'mag:2',
  'gps:0', 'gps:1',
  'battery:0',
  'hardware:ping',
  'can:loop',
]);
