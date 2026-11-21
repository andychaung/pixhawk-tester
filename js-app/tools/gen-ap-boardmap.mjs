// 从 firmware.ardupilot.org 官方固件包生成 board_id → 板型目录 映射。
// .apj 的 JSON 头第一个字段就是 board_id，用 Range 只取前 160 B，不下载整包。
// 用法：node tools/gen-ap-boardmap.mjs
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const BASE = 'https://firmware.ardupilot.org';
const VEHICLES = {
  Copter: 'arducopter',
  Plane: 'arduplane',
  Rover: 'ardurover',
  Sub: 'ardusub',
};
const CHANNELS = ['stable', 'latest'];
const CONCURRENCY = 24;
const RESULTS = {}; // RESULTS[vehicle][dir] = board_id

const here = dirname(fileURLToPath(import.meta.url));
const outFile = join(here, '..', 'app', 'core', 'ap-boardmap.js');

async function fetchText(url, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 400 * (i + 1)));
    }
  }
  throw lastErr;
}

async function listBoards(vehicle, channel) {
  const html = await fetchText(`${BASE}/${vehicle}/${channel}/`);
  const names = new Set();
  const re = new RegExp(`href="/${vehicle}/${channel}/([^"/]+)"`, 'g');
  for (const m of html.matchAll(re)) {
    if (m[1].startsWith('.')) continue;
    names.add(m[1]);
  }
  return [...names].sort();
}

async function readBoardId(vehicle, channel, dir, apjName) {
  const url = `${BASE}/${vehicle}/${channel}/${encodeURIComponent(dir)}/${apjName}.apj`;
  const res = await fetch(url, {
    headers: { Range: 'bytes=0-200' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  const m = text.match(/"board_id"\s*:\s*(\d+)/);
  if (!m) throw new Error('no board_id in APJ header');
  return Number(m[1]);
}

async function pool(items, worker) {
  let next = 0;
  let done = 0;
  const failures = [];
  async function run() {
    while (next < items.length) {
      const idx = next++;
      const item = items[idx];
      try {
        await worker(item);
      } catch (err) {
        failures.push({ item, err: String(err && err.message || err) });
      }
      done += 1;
      if (done % 100 === 0) process.stdout.write(`  ${done}/${items.length}\n`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, run));
  return failures;
}

for (const [vehicle, apjName] of Object.entries(VEHICLES)) {
  RESULTS[vehicle] = {};
  const dirs = new Set();
  for (const channel of CHANNELS) {
    try {
      const list = await listBoards(vehicle, channel);
      console.log(`${vehicle}/${channel}: ${list.length} 个目录`);
      for (const d of list) dirs.add(d);
    } catch (err) {
      console.warn(`${vehicle}/${channel} 列表失败：${err.message || err}`);
    }
  }
  const items = [...dirs].map((dir) => ({ dir }));
  console.log(`${vehicle}: 共 ${items.length} 个，读取 board_id…`);
  const failures = await pool(items, async ({ dir }) => {
    // stable 优先，取不到再试 latest（新板可能只在 latest）
    for (const channel of CHANNELS) {
      try {
        RESULTS[vehicle][dir] = await readBoardId(vehicle, channel, dir, apjName);
        return;
      } catch (_) { /* try next */ }
    }
    throw new Error('两个通道都读不到 board_id');
  });
  console.log(`${vehicle}: 成功 ${Object.keys(RESULTS[vehicle]).length}，失败 ${failures.length}`);
  if (failures.length) {
    for (const f of failures.slice(0, 8)) console.log('  跳过', f.item.dir, f.err);
  }
}

const meta = {
  source: BASE,
  generated: new Date().toISOString().slice(0, 10),
  channels: CHANNELS,
};
const body = [
  "'use strict';",
  '',
  '// 由 tools/gen-ap-boardmap.mjs 生成：从官方 .apj 头读取 board_id，勿手改。',
  `export const AP_BOARD_MAP_META = ${JSON.stringify(meta)};`,
  '',
  'export const AP_BOARD_MAP = {',
  ...Object.entries(RESULTS).map(([vehicle, map]) => {
    const entries = Object.entries(map).sort((a, b) => a[0].localeCompare(b[0]));
    return `  ${vehicle}: {\n${entries.map(([d, id]) => `    ${JSON.stringify(d)}: ${id},`).join('\n')}\n  },`;
  }),
  '};',
  '',
].join('\n');

writeFileSync(outFile, body, 'utf8');
console.log(`写入 ${outFile}（${body.length} 字节）`);
