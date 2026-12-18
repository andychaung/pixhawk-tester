'use strict';

// Regression guard: the PX4 default selection must remain identical to master.
import { buildPlan, defaultSelection } from '../app/core/registry.js';
import {
  DEFAULT_BASELINE_VERSION,
  DEFAULT_BASELINE_SELECTED_IDS,
  DEFAULT_BASELINE_OPTIONAL_IDS,
} from '../app/core/default-test-baseline.js';

let pass = 0;
let fail = 0;
function check(condition, message) {
  if (condition) { pass++; return; }
  fail++;
  console.error('FAIL ' + message);
}

const plan = buildPlan({
  confirmed: false,
  source: 'baseline-regression-fixture',
  gyro: 0, accel: 0, mag: 0, baro: 0, gps: 0, battery: 0,
  profileId: null,
  instances: null,
}, { firmware: 'px4' });

const selected = [...defaultSelection(plan.items)];
check(
  JSON.stringify(selected) === JSON.stringify(DEFAULT_BASELINE_SELECTED_IDS),
  `default IDs equal ${DEFAULT_BASELINE_VERSION}; expected ${DEFAULT_BASELINE_SELECTED_IDS.join(',')}; got ${selected.join(',')}`,
);

const byId = new Map(plan.items.map((item) => [item.id, item]));
for (const id of DEFAULT_BASELINE_SELECTED_IDS) {
  check(byId.has(id), `baseline item exists: ${id}`);
  check(byId.get(id)?.default === true, `baseline item selected by default: ${id}`);
  check(byId.get(id)?.required === true, `baseline item is required: ${id}`);
}
for (const id of DEFAULT_BASELINE_OPTIONAL_IDS) {
  if (byId.has(id)) {
    check(byId.get(id).default === false, `optional item not selected by default: ${id}`);
    check(byId.get(id).required === false, `optional item does not block baseline: ${id}`);
  }
}

// ZettaTree V6X Profile declares three magnetometers, but master defaults only #1.
const profiled = buildPlan({
  confirmed: true, source: 'profile-regression-fixture',
  gyro: 3, accel: 3, mag: 3, baro: 2, gps: 2, battery: 1,
  profileId: 'zettatree-v6x',
  instances: { gyro: [0, 1, 2], accel: [0, 1, 2], mag: [0, 1, 2], baro: [0, 1], gps: [0, 1], battery: [0] },
}, { firmware: 'px4' });
const profiledSelected = [...defaultSelection(profiled.items)];
check(JSON.stringify(profiledSelected) === JSON.stringify(DEFAULT_BASELINE_SELECTED_IDS),
  `Profile 模式默认项目仍严格等于 master 清单；实际 ${profiledSelected.join(',')}`);
for (const id of DEFAULT_BASELINE_OPTIONAL_IDS) {
  const item = profiled.items.find((x) => x.id === id);
  if (item) check(item.default === false && item.required === false, `${id} 在 Profile 模式下仍为可选且默认不选`);
}

console.log(`默认测试基线 ${DEFAULT_BASELINE_VERSION}: 通过 ${pass} / 失败 ${fail}`);
if (fail) process.exit(1);
