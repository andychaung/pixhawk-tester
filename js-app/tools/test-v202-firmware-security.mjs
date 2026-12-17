'use strict';

// ============================================================================
// V2.0.2 固件安全基础模块 · 独立离线测试
// 运行：node tools/test-v202-firmware-security.mjs
//
// 边界：不 import 任何烧录模块、不调用 main IPC、不连接硬件、
//       测试密钥仅在运行时生成、不持久化、不写入仓库。
// ============================================================================

import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, generateKeyPairSync } from 'node:crypto';
import canonicalize from 'canonicalize';

import { validateManifest, hasPending } from '../app/security/manifest-schema.js';
import { calculateFileSha256, compareSha256, verifyFileSha256, isSha256Format } from '../app/security/hash.js';
import { canonicalManifestBytes, verifyManifestSignature, signManifest, parseEd25519PublicKey } from '../app/security/signature.js';
import { loadTrustedKeys, findKey } from '../app/security/trusted-keys.js';
import { inspectFirmware } from '../app/security/inspect.js';

let n = 0;
let failed = 0;
const ok = (c, m) => {
  n++;
  if (c) { console.log('ok   ' + m); return; }
  failed++;
  console.error('FAIL ' + m);
};
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), `${m}（期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}）`);
const hasErr = (r, path, code) => ok(r.errors.some((e) => e.path === path && e.code === code), `错误含 ${path}[${code}]`);

// —— 运行时测试密钥（不落盘、不进仓库）——
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
function rawPub() {
  try { return publicKey.export({ format: 'raw' }).toString('base64'); }
  catch { return publicKey.export({ type: 'spki', format: 'der' }).slice(-32).toString('base64'); }
}
const PUB_B64 = rawPub();

const goodManifest = () => ({
  manifestVersion: '1.0',
  firmware: {
    fileName: 'pixhawk6x_app.px4',
    sha256: 'a'.repeat(64),
    size: 1048576,
    format: 'px4',
    kind: 'application',
    version: '1.16.0',
    buildId: 'B-1001',
    gitCommit: 'abc1234',
    builtAt: '2026-12-16T00:00:00Z',
  },
  compatibility: {
    profileIds: ['pixhawk6x'],
    boardIds: [53],
    revisions: ['V1'],
    mcu: ['STM32H743'],
    flashSize: 0x200000,
    apTarget: 'Pixhawk6X',
    px4Target: 'pixhawk6x',
  },
  authorization: {
    issuer: 'factory-01',
    issuedAt: '2026-12-16T00:00:00Z',
    expiresAt: '2027-12-16T00:00:00Z',
    nonce: '00112233445566778899aabbccddeeff',
    batchScope: 'BATCH-001',
  },
  signature: { algorithm: 'Ed25519', keyId: 'test-key-1', value: 'PENDING' },
});

// ===========================================================================
// 1. Manifest Schema
// ===========================================================================
{
  const r = validateManifest(goodManifest());
  ok(r.ok, 'S01 合法 Manifest 通过');
  ok(r.errors.length === 0, 'S02 合法 Manifest 无错误');

  let m = goodManifest(); delete m.manifestVersion;
  hasErr(validateManifest(m), '$.manifestVersion', 'missing');

  m = goodManifest(); m.manifestVersion = '2.0';
  hasErr(validateManifest(m), '$.manifestVersion', 'version');

  m = goodManifest(); m.extra = 1;
  hasErr(validateManifest(m), '$.extra', 'unknown_key');

  m = goodManifest(); delete m.firmware;
  hasErr(validateManifest(m), '$.firmware', 'missing');

  m = goodManifest(); m.firmware.sha256 = 'xyz';
  hasErr(validateManifest(m), '$.firmware.sha256', 'format');

  m = goodManifest(); m.firmware.sha256 = 'A'.repeat(64);
  ok(validateManifest(m).ok, 'S08 sha256 大写 64 位合法（比对时规范化）');

  m = goodManifest(); m.firmware.sha256 = 'a'.repeat(63);
  hasErr(validateManifest(m), '$.firmware.sha256', 'format');

  m = goodManifest(); m.firmware.size = -1;
  hasErr(validateManifest(m), '$.firmware.size', 'range');

  m = goodManifest(); m.firmware.size = 600 * 1024 * 1024;
  hasErr(validateManifest(m), '$.firmware.size', 'range');

  m = goodManifest(); m.firmware.format = 'elf';
  hasErr(validateManifest(m), '$.firmware.format', 'enum');

  m = goodManifest(); m.firmware.kind = 'app';
  hasErr(validateManifest(m), '$.firmware.kind', 'enum');

  m = goodManifest(); m.firmware.builtAt = '2026/12/16';
  hasErr(validateManifest(m), '$.firmware.builtAt', 'format');

  m = goodManifest(); m.firmware.version = 'PENDING';
  ok(validateManifest(m).ok, 'S15 version=PENDING 结构合法（语义待消费方判定）');

  m = goodManifest(); m.firmware.version = null;
  hasErr(validateManifest(m), '$.firmware.version', 'null_not_allowed');

  m = goodManifest(); delete m.firmware.version;
  hasErr(validateManifest(m), '$.firmware.version', 'missing');

  m = goodManifest(); m.compatibility.boardIds = [];
  ok(validateManifest(m).ok, 'S18 空数组结构合法（空≠通配，语义由消费方判定）');

  m = goodManifest(); m.compatibility.boardIds = ['53'];
  hasErr(validateManifest(m), '$.compatibility.boardIds[0]', 'range');

  m = goodManifest(); m.compatibility.flashSize = null;
  ok(validateManifest(m).ok, 'S20 flashSize=null 结构合法（明确无值≠通配）');

  m = goodManifest(); m.compatibility.profileIds = ['BadID'];
  hasErr(validateManifest(m), '$.compatibility.profileIds[0]', 'format');

  m = goodManifest(); delete m.compatibility.mcu;
  hasErr(validateManifest(m), '$.compatibility.mcu', 'missing');

  m = goodManifest(); m.signature.algorithm = 'RSA';
  hasErr(validateManifest(m), '$.signature.algorithm', 'algorithm');

  m = goodManifest(); m.signature.keyId = '';
  hasErr(validateManifest(m), '$.signature.keyId', 'type');

  m = goodManifest(); delete m.signature;
  hasErr(validateManifest(m), '$.signature', 'missing');

  m = goodManifest(); delete m.authorization.nonce;
  hasErr(validateManifest(m), '$.authorization.nonce', 'missing');

  m = goodManifest(); m.authorization.expiresAt = 'PENDING';
  ok(validateManifest(m).ok, 'S27 expiresAt=PENDING 结构合法（不得当有效授权）');

  m = goodManifest(); m.compatibility = null;
  hasErr(validateManifest(m), '$.compatibility', 'type');

  m = goodManifest(); m.firmware.unknown = 'x';
  hasErr(validateManifest(m), '$.firmware.unknown', 'unknown_key');

  ok(hasPending({ a: 'PENDING' }) === true, 'S30 hasPending 识别顶层');
  ok(hasPending(goodManifest()) === false, 'S31 合法样本无 PENDING');
  ok(hasPending({ firmware: { v: ['PENDING'] } }) === true, 'S32 hasPending 识别数组内');
}

// ===========================================================================
// 2. SHA-256
// ===========================================================================
const tmp = mkdtempSync(join(tmpdir(), 'v202-'));
try {
  const emptyPath = join(tmp, 'empty.bin');
  writeFileSync(emptyPath, '');
  eq(await calculateFileSha256(emptyPath), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', 'H01 空文件标准向量');

  const abcPath = join(tmp, 'abc.txt');
  writeFileSync(abcPath, 'abc');
  eq(await calculateFileSha256(abcPath), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', 'H02 "abc" 标准向量');

  const binPath = join(tmp, 'rand.bin');
  const bin = Buffer.alloc(2 * 1024 * 1024);
  for (let i = 0; i < bin.length; i++) bin[i] = (i * 31 + 7) & 0xff;
  writeFileSync(binPath, bin);
  const expect = createHash('sha256').update(bin).digest('hex');
  eq(await calculateFileSha256(binPath), expect, 'H03 2MB 二进制流式哈希与一次性计算一致');

  ok(await verifyFileSha256(abcPath, 'BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD').then((r) => r.match), 'H04 哈希比对大小写不敏感');

  const bad = await verifyFileSha256(abcPath, '0'.repeat(64));
  eq([bad.match, bad.reason], [false, 'mismatch'], 'H05 哈希不匹配');

  const fmt = await verifyFileSha256(abcPath, 'zz');
  eq([fmt.match, fmt.reason], [false, 'expected_invalid'], 'H06 期望值格式非法');

  const miss = await verifyFileSha256(join(tmp, 'no-such.bin'), '0'.repeat(64));
  ok(miss.match === false && miss.reason.startsWith('io_error'), 'H07 文件不存在 → io_error 不吞异常');

  const cmp = compareSha256('A'.repeat(64), 'a'.repeat(64));
  eq([cmp.match, cmp.reason], [true, 'ok'], 'H08 compareSha256 规范化比较');
  eq(isSha256Format('a'.repeat(64)), true, 'H09 格式校验通过');
  eq(isSha256Format('a'.repeat(63)), false, 'H10 63 位拒绝');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

// ===========================================================================
// 3. JCS (RFC 8785) 规范化
// ===========================================================================
{
  eq(canonicalize({ b: 1, a: 2 }), canonicalize({ a: 2, b: 1 }), 'J01 属性顺序不同 → JCS 结果相同');
  eq(canonicalManifestBytes({ x: 1, signature: { v: 2 } }).toString('utf8'), canonicalManifestBytes({ x: 1 }).toString('utf8'), 'J02 去除 signature 后参与签名的字节一致');
  const esc = canonicalize({ s: 'he"llo\\w\n\t' });
  ok(esc.includes('\\n') && esc.includes('\\"') && esc.includes('\\\\'), 'J03 字符串转义符合 JSON 规则');
  eq(canonicalize({ n: 1.0 }), '{"n":1}', 'J04 数字 1.0 规范化为 1');
  eq(canonicalize({ n: 1e2 }), '{"n":100}', 'J05 科学计数法规范化');
  const uni = canonicalize({ '中': 1, 'a': 2 });
  ok(typeof uni === 'string' && uni.includes('中'), 'J06 Unicode 键保留');
  const o1 = canonicalize({ a: [1, { z: 1, y: 2 }], b: 'x' });
  const o2 = canonicalize({ b: 'x', a: [1, { y: 2, z: 1 }] });
  eq(o1, o2, 'J07 嵌套结构顺序无关');
  ok(Buffer.byteLength(canonicalize({ s: '汉' }), 'utf8') > 1, 'J08 多字节字符串按 UTF-8 字节处理');
}

// ===========================================================================
// 4. Ed25519 签名
// ===========================================================================
{
  const m = signManifest(goodManifest(), privateKey, 'test-key-1');
  ok(m.signature.algorithm === 'Ed25519' && m.signature.value.length > 0, 'G01 运行时签名生成');

  let r = verifyManifestSignature(m, PUB_B64);
  eq([r.ok, r.reason], [true, 'ok'], 'G02 合法签名验证通过');

  r = verifyManifestSignature(m, Buffer.from('wrong-key-padding-32-bytes!!').toString('base64'));
  eq([r.ok, r.reason], [false, 'bad_key'], 'G03 非法公钥 → bad_key');

  const tampered = structuredClone(m);
  tampered.firmware.sha256 = 'b'.repeat(64);
  r = verifyManifestSignature(tampered, PUB_B64);
  eq([r.ok, r.reason], [false, 'verify_failed'], 'G04 篡改 sha256 → 验签失败');

  const t2 = structuredClone(m);
  t2.compatibility.boardIds = [9999];
  r = verifyManifestSignature(t2, PUB_B64);
  eq(r.ok, false, 'G05 篡改 boardIds → 验签失败');

  const t3 = structuredClone(m);
  t3.authorization.expiresAt = '2099-01-01T00:00:00Z';
  r = verifyManifestSignature(t3, PUB_B64);
  eq(r.ok, false, 'G06 篡改授权有效期 → 验签失败');

  const t4 = structuredClone(m);
  delete t4.signature;
  r = verifyManifestSignature(t4, PUB_B64);
  eq([r.ok, r.reason], [false, 'missing_signature'], 'G07 缺签名');

  const t5 = structuredClone(m);
  t5.signature.value = 'AAAA';
  r = verifyManifestSignature(t5, PUB_B64);
  eq([r.ok, r.reason], [false, 'bad_format'], 'G08 签名长度非法');

  const t6 = structuredClone(m);
  t6.signature.algorithm = 'RSA';
  r = verifyManifestSignature(t6, PUB_B64);
  eq([r.ok, r.reason], [false, 'bad_format'], 'G09 算法非 Ed25519 拒绝');

  const other = generateKeyPairSync('ed25519');
  const otherRaw = (() => {
    try { return other.publicKey.export({ format: 'raw' }).toString('base64'); }
    catch { return other.publicKey.export({ type: 'spki', format: 'der' }).slice(-32).toString('base64'); }
  })();
  r = verifyManifestSignature(m, otherRaw);
  eq([r.ok, r.reason], [false, 'verify_failed'], 'G10 他人公钥验签失败');

  let threw = false;
  try { parseEd25519PublicKey('AAAA'); } catch { threw = true; }
  ok(threw, 'G11 非 32 字节公钥抛错');
}

// ===========================================================================
// 5. 可信公钥配置
// ===========================================================================
{
  const empty = { version: 1, keys: [] };
  const lr = loadTrustedKeys(empty);
  eq([lr.ok, lr.keys.length], [true, 0], 'K01 空配置结构合法');
  eq(findKey(empty, 'any').status, 'not_configured', 'K02 空列表 → not_configured（绝不等于可信）');
  eq(findKey(null, 'any').status, 'not_configured', 'K03 无配置 → not_configured');

  const one = { version: 1, keys: [{ keyId: 'k1', publicKey: PUB_B64 }] };
  eq(findKey(one, 'k1').status, 'ok', 'K04 已知 keyId → ok');
  eq(findKey(one, 'k2').status, 'unknown_keyId', 'K05 未知 keyId → unknown（不自动信任）');

  const dup = { version: 1, keys: [{ keyId: 'k1', publicKey: PUB_B64 }, { keyId: 'k1', publicKey: PUB_B64 }] };
  const dr = loadTrustedKeys(dup);
  ok(!dr.ok && dr.errors.some((e) => e.includes('重复')), 'K06 重复 keyId 报错');

  const badKey = { version: 1, keys: [{ keyId: 'k', publicKey: 'AAAA' }] };
  ok(!loadTrustedKeys(badKey).ok, 'K07 非法公钥长度报错');

  const rev = { version: 1, keys: [{ keyId: 'k1', publicKey: PUB_B64, revoked: true }] };
  eq(findKey(rev, 'k1').status, 'revoked', 'K08 已撤销密钥拒绝');

  const badVer = { version: 2, keys: [] };
  ok(!loadTrustedKeys(badVer).ok, 'K09 不支持的配置版本报错');

  const unknownField = { version: 1, keys: [{ keyId: 'k', publicKey: PUB_B64, backdoor: 1 }] };
  ok(!loadTrustedKeys(unknownField).ok, 'K10 密钥条目未知字段报错');
}

// ===========================================================================
// 6. 独立检查 API 状态语义
// ===========================================================================
{
  const tmp2 = mkdtempSync(join(tmpdir(), 'v202i-'));
  try {
    const fw = join(tmp2, 'f.px4');
    writeFileSync(fw, 'firmware-bytes');
    const sha = await calculateFileSha256(fw);

    // 6a. 空公钥配置：绝不出现 passed
    const m1 = { ...goodManifest(), firmware: { ...goodManifest().firmware, sha256: sha } };
    let r = await inspectFirmware({ firmwarePath: fw, manifest: m1, trustedKeys: { version: 1, keys: [] } });
    eq(r.ok, false, 'I01 空公钥列表 → ok=false');
    eq(r.checks.signature, 'not_configured', 'I02 signature=not_configured（非 passed）');
    eq(r.checks.trustedKey, 'not_configured', 'I03 trustedKey=not_configured');
    ok(['incomplete', 'integrity_failed'].includes(r.status), 'I04 状态非通过');

    // 6b. 未提供文件路径：fileHash=not_checked
    r = await inspectFirmware({ firmwarePath: null, manifest: m1, trustedKeys: { version: 1, keys: [{ keyId: 'test-key-1', publicKey: PUB_B64 }] } });
    eq(r.checks.fileHash, 'not_checked', 'I05 无文件路径 → not_checked');

    // 6c. 完整通过路径（运行时密钥；size 与实际文件 14 字节一致）
    const signed = signManifest(
      { ...goodManifest(), firmware: { ...goodManifest().firmware, sha256: sha, size: Buffer.byteLength('firmware-bytes') } },
      privateKey, 'test-key-1');
    r = await inspectFirmware({ firmwarePath: fw, manifest: signed, trustedKeys: { version: 1, keys: [{ keyId: 'test-key-1', publicKey: PUB_B64 }] } });
    eq(r.checks.manifestSchema, 'passed', 'I06 schema passed');
    eq(r.checks.fileSize, 'passed', 'I06b fileSize passed（实际字节=声明）');
    eq(r.checks.fileHash, 'passed', 'I07 哈希 passed');
    eq(r.checks.signature, 'passed', 'I08 签名 passed');
    eq(r.checks.trustedKey, 'passed', 'I09 可信公钥 passed');
    eq(r.status, 'integrity_verified', 'I10 完整性验证通过 → integrity_verified');
    eq(r.ok, true, 'I11 ok=true（=完整性通过，非生产放行）');

    // 6d. 文件被篡改：哈希失败
    writeFileSync(fw, 'tampered-bytes');
    r = await inspectFirmware({ firmwarePath: fw, manifest: signed, trustedKeys: { version: 1, keys: [{ keyId: 'test-key-1', publicKey: PUB_B64 }] } });
    eq(r.checks.fileHash, 'failed', 'I12 文件篡改 → fileHash=failed');
    eq(r.status, 'integrity_failed', 'I13 integrity_failed 状态');

    // 6e. 未知 keyId
    const m2 = signManifest(goodManifest(), privateKey, 'other-key');
    r = await inspectFirmware({ firmwarePath: null, manifest: m2, trustedKeys: { version: 1, keys: [{ keyId: 'test-key-1', publicKey: PUB_B64 }] } });
    eq(r.checks.trustedKey, 'failed', 'I14 未知 keyId → trustedKey=failed');
    ok(r.errors.some((e) => e.includes('unknown_keyId')), 'I15 错误明细含 unknown_keyId');

    // 6f. PENDING 声明 → compatibility=pending（完整性仍可独立成立，但绝不产生放行）
    const m3 = signManifest(goodManifest(), privateKey, 'test-key-1');
    m3.compatibility.apTarget = 'PENDING';
    r = await inspectFirmware({ manifest: m3, trustedKeys: { version: 1, keys: [{ keyId: 'test-key-1', publicKey: PUB_B64 }] } });
    eq(r.checks.compatibility, 'pending', 'I16 存在 PENDING → compatibility=pending');
    eq(r.productionAuthorized, false, 'I17 pending 场景绝不产生生产授权');

    // 6g. schema 失败时不计算哈希/签名
    const bad = { ...goodManifest() }; delete bad.firmware;
    r = await inspectFirmware({ firmwarePath: fw, manifest: bad, trustedKeys: { version: 1, keys: [{ keyId: 'test-key-1', publicKey: PUB_B64 }] } });
    eq(r.checks.manifestSchema, 'failed', 'I18 schema failed');
    eq(r.checks.fileHash, 'not_checked', 'I19 schema 失败 → fileHash 不计算');
  } finally {
    rmSync(tmp2, { recursive: true, force: true });
  }
}

// ===========================================================================
// 8. 第二轮审查新增：状态语义（P0-1）
// ===========================================================================
{
  const tmp3 = mkdtempSync(join(tmpdir(), 'v202r-'));
  try {
    const fw = join(tmp3, '固件-测试.px4');   // 非 ASCII 文件名（Windows 兼容）
    writeFileSync(fw, 'firmware-bytes');
    const sha = await calculateFileSha256(fw);
    const full = signManifest(
      { ...goodManifest(), firmware: { ...goodManifest().firmware, fileName: '固件-测试.px4', sha256: sha, size: Buffer.byteLength('firmware-bytes') } },
      privateKey, 'test-key-1');
    const tk = { version: 1, keys: [{ keyId: 'test-key-1', publicKey: PUB_B64 }] };
    const r = await inspectFirmware({ firmwarePath: fw, manifest: full, trustedKeys: tk });

    eq(r.productionAuthorized, false, 'R01 integrity_verified 也绝不 productionAuthorized');
    eq(r.scope, 'offline_only', 'R02 scope 恒为 offline_only');
    eq(r.checks.revision, 'not_checked', 'R03 revision 恒 not_checked（无观测）');
    eq(r.checks.deviceIdentity, 'not_checked', 'R04 deviceIdentity 恒 not_checked（离线不接触设备）');
    eq(r.checks.compatibility, 'declared', 'R05 完整样本 compatibility=declared');
    ok(r.status === 'integrity_verified' && r.ok, 'R06 完整性通过 → integrity_verified');
    ok(r.warnings.some((w) => w.includes('不能作为生产烧录放行依据')), 'R07 警告明确"不能作为放行依据"');
    ok(r.warnings.some((w) => w.includes('实际设备兼容性尚未验证')), 'R08 警告明确"设备兼容未验证"');
    eq(r.checks.keyValidity, 'not_checked', 'R09 默认不判窗 → keyValidity=not_checked（不伪装已验证）');
    ok(r.warnings.some((w) => w.includes('有效期')), 'R10 警告披露密钥有效期未检查');
    eq(r.status !== 'compatibility_verified' && r.status !== 'production_authorized', true, 'R11 永不产出兼容/生产授权状态');

    // 中文文件名哈希与 size 一致
    eq(r.checks.fileHash, 'passed', 'R12 非 ASCII 文件名哈希正常');
  } finally {
    rmSync(tmp3, { recursive: true, force: true });
  }
}

// ===========================================================================
// 9. 第二轮审查新增：签名覆盖与 schema 预检（P0-2）
// ===========================================================================
{
  const base = signManifest(goodManifest(), privateKey, 'test-key-1');
  eq(verifyManifestSignature({ ...structuredClone(base), firmware: { ...structuredClone(base.firmware), kind: 'recovery' } }, PUB_B64).ok, false, 'R13 篡改 kind → 验签失败');
  eq(verifyManifestSignature({ ...structuredClone(base), compatibility: { ...structuredClone(base.compatibility), revisions: ['V9'] } }, PUB_B64).ok, false, 'R14 篡改 revisions → 验签失败');
  eq(verifyManifestSignature({ ...structuredClone(base), authorization: { ...structuredClone(base.authorization), issuer: 'evil' } }, PUB_B64).ok, false, 'R15 篡改 issuer → 验签失败');
  const withUnknown = structuredClone(base);
  withUnknown.extra = { injected: 1 };
  eq(verifyManifestSignature(withUnknown, PUB_B64).reason, 'schema_invalid', 'R16 未知字段 → 验签前 schema 预检拒绝');
  const badSize = structuredClone(base);
  badSize.firmware.size = -1;
  eq(verifyManifestSignature(badSize, PUB_B64).reason, 'schema_invalid', 'R17 非法结构不进规范化');
}

// ===========================================================================
// 10. 第二轮审查新增：JCS 边界
// ===========================================================================
{
  let threw = false;
  const cyc = { a: 1 }; cyc.self = cyc;
  try { canonicalManifestBytes(cyc); } catch { threw = true; }
  ok(threw, 'R18 循环引用 → 规范化抛错（不静默、不死循环）');
  eq(canonicalManifestBytes({ b: 1, a: 2 }).toString('utf8'), canonicalManifestBytes({ a: 2, b: 1 }).toString('utf8'), 'R19 JCS 顺序无关（签名字节级一致）');
}

// ===========================================================================
// 11. 第二轮审查新增：公钥格式边界（RFC 8410 SPKI）
// ===========================================================================
{
  const raw = Buffer.from(PUB_B64, 'base64');
  const goodPrefix = Buffer.from('302a300506032b6570032100', 'hex');
  const badPrefix = Buffer.from('302a300506032b656f032100', 'hex');   // OID 尾字节被改（非 Ed25519）
  const derOf = (buf) => Buffer.concat([badPrefix, buf]).toString('base64');
  const m = signManifest(goodManifest(), privateKey, 'test-key-1');
  eq(verifyManifestSignature(m, derOf(raw)).reason, 'bad_key', 'R20 错误 OID 的 DER 公钥拒绝');
  eq(verifyManifestSignature(m, Buffer.concat([goodPrefix, raw.subarray(0, 31)]).toString('base64')).reason, 'bad_key', 'R21 31 字节公钥拒绝');
  eq(verifyManifestSignature(m, Buffer.concat([goodPrefix, raw, Buffer.alloc(1)]).toString('base64')).reason, 'bad_key', 'R22 33 字节公钥拒绝');
}

// ===========================================================================
// 12. 第二轮审查新增：密钥有效期（P0-4 / P0-3）
// ===========================================================================
{
  const raw = Buffer.from(PUB_B64, 'base64').toString('base64');
  const badTime = { version: 1, keys: [{ keyId: 'k', publicKey: raw, notBefore: '2026/12/16' }] };
  ok(!loadTrustedKeys(badTime).ok, 'R23 notBefore 格式非法 → 拒绝配置');
  const badTime2 = { version: 1, keys: [{ keyId: 'k', publicKey: raw, notAfter: 'not-a-time' }] };
  ok(!loadTrustedKeys(badTime2).ok, 'R24 notAfter 非法 → 拒绝配置（防 Date.parse NaN 恒通过）');
  const conf = { version: 1, keys: [{ keyId: 'k', publicKey: raw, notBefore: '2026-01-01T00:00:00Z', notAfter: '2026-06-01T00:00:00Z' }] };
  const d1 = findKey(conf, 'k');
  eq([d1.status, d1.windowChecked], ['ok', false], 'R25 默认不判窗 → windowChecked=false');
  const d2 = findKey(conf, 'k', { now: '2026-12-16T00:00:00Z', checkWindow: true });
  eq([d2.status, d2.windowChecked], ['expired', true], 'R26 已过 notAfter → expired');
  const d3 = findKey(conf, 'k', { now: '2025-06-01T00:00:00Z', checkWindow: true });
  eq(d3.status, 'expired', 'R27 未到 notBefore → expired');
  const d4 = findKey(conf, 'k', { now: 'garbage', checkWindow: true });
  eq(d4.status, 'expired', 'R28 now 非法 → 拒绝而非放行');
}

// ===========================================================================
// 13. 第二轮审查新增：Manifest 规模与路径安全（P1-2 / P1-3）
// ===========================================================================
{
  let m = goodManifest(); m.firmware.version = 'x'.repeat(5000);
  ok(!validateManifest(m).ok, 'R29 超长字符串 → 拒绝');
  m = goodManifest(); m.compatibility.boardIds = Array.from({ length: 1100 }, (_, i) => i + 1);
  ok(!validateManifest(m).ok, 'R30 超长数组 → 拒绝');
  const proto = JSON.parse('{"manifestVersion":"1.0","__proto__":{"polluted":1}}');
  const pr = validateManifest(proto);
  ok(!pr.ok && pr.errors.some((e) => e.code === 'unknown_key'), 'R31 JSON __proto__ 自有键 → unknown_key 拒绝');
  eq(({}).polluted, undefined, 'R32 原型未被污染');
  m = goodManifest(); m.firmware.fileName = '../../evil.px4';
  ok(!validateManifest(m).ok, 'R33 路径穿越文件名拒绝');
  m = goodManifest(); m.firmware.fileName = 'C:\\fw.px4';
  ok(!validateManifest(m).ok, 'R34 盘符路径文件名拒绝');
  m = goodManifest(); m.firmware.fileName = 'sub/fw.px4';
  ok(!validateManifest(m).ok, 'R35 目录分隔符文件名拒绝');
}

// ===========================================================================
// 14. 第二轮审查新增：文件一致性与异常（P1-1 / P1-4）
// ===========================================================================
{
  const tmp4 = mkdtempSync(join(tmpdir(), 'v202f-'));
  try {
    const fw = join(tmp4, 'f.bin');
    writeFileSync(fw, 'abc');   // 3 字节
    const sha = await calculateFileSha256(fw);
    const tk = { version: 1, keys: [{ keyId: 'test-key-1', publicKey: PUB_B64 }] };
    const wrongSize = signManifest(
      { ...goodManifest(), firmware: { ...goodManifest().firmware, format: 'bin', sha256: sha, size: 999 } },
      privateKey, 'test-key-1');
    let r = await inspectFirmware({ firmwarePath: fw, manifest: wrongSize, trustedKeys: tk });
    eq(r.checks.fileSize, 'failed', 'R36 size 不匹配 → fileSize=failed');
    eq(r.status, 'integrity_failed', 'R37 size 不匹配 → 整体 integrity_failed');

    const noFile = join(tmp4, 'missing.bin');
    const okSize = signManifest(
      { ...goodManifest(), firmware: { ...goodManifest().firmware, format: 'bin', sha256: sha, size: 3 } },
      privateKey, 'test-key-1');
    r = await inspectFirmware({ firmwarePath: noFile, manifest: okSize, trustedKeys: tk });
    eq(r.checks.fileSize, 'failed', 'R38 文件不存在 → fileSize=failed');
    eq(r.checks.fileHash, 'failed', 'R39 文件不存在 → fileHash=failed');
    ok(!r.errors.some((e) => /[A-Za-z]:\\|\/tmp\/|v202f/.test(e)), 'R40 错误信息不泄露完整路径');
    ok(r.errors.some((e) => e.includes('io_error') || e.includes('无法读取')), 'R41 IO 错误以错误码呈现');
  } finally {
    rmSync(tmp4, { recursive: true, force: true });
  }
}

// ===========================================================================
// 15. 第二轮审查新增：inspect 前置失败顺序（9.1）
// ===========================================================================
{
  const bad = { ...goodManifest() }; delete bad.firmware;
  const r = await inspectFirmware({ firmwarePath: 'C:\\any\\path.bin', manifest: bad, trustedKeys: { version: 1, keys: [{ keyId: 'test-key-1', publicKey: PUB_B64 }] } });
  eq(r.checks.manifestSchema, 'failed', 'R42 schema 失败');
  eq(r.checks.fileSize, 'not_checked', 'R43 schema 失败 → 不读文件（fileSize not_checked）');
  eq(r.checks.signature, 'not_checked', 'R44 schema 失败 → 不验签');
  eq(r.status, 'integrity_failed', 'R45 关键失败 → integrity_failed');
}

// ===========================================================================
// 7. 独立性：安全模块与测试不得引用烧录模块 / IPC
// ===========================================================================
{
  const here = dirname(fileURLToPath(import.meta.url));
  const secDir = join(here, '..', 'app', 'security');
  const files = ['manifest-schema.js', 'hash.js', 'signature.js', 'trusted-keys.js', 'inspect.js', 'trusted-keys.json'];
  // 用拼接构造违禁词，避免检查语句的字面量自我命中
  const banned = ['views/' + 'flash', 'px4' + 'boot', 'core/' + 'link', 'ipc' + 'Renderer', 'ma' + 'in.js', 'ele' + 'ctron'];
  let clean = true;
  const offenders = [];
  for (const f of files) {
    const src = readFileSync(join(secDir, f), 'utf8');
    for (const b of banned) {
      if (src.includes(b)) { clean = false; offenders.push(`${f}:${b}`); }
    }
  }
  ok(clean, `N01 安全模块不引用烧录/IPC 模块${offenders.length ? `（违例 ${offenders.join(',')}）` : ''}`);

  const self = readFileSync(join(here, 'test-v202-firmware-security.mjs'), 'utf8');
  // 只检查 import 语句：本测试仅允许 node:*、app/security 与授权的 JCS 依赖
  const imports = [...self.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);
  const allowed = (p) => p.startsWith('node:') || p.startsWith('../app/security/') || p === 'canonicalize';
  const onlyAllowed = imports.every(allowed);
  ok(onlyAllowed, `N02 测试仅 import node:* / app/security / canonicalize（违规：${imports.filter((p) => !allowed(p)).join(',') || '无'}）`);

  ok(!self.includes('child' + '_process'), 'N04 测试不启动外部进程（无子进程调用）');
}

// ===========================================================================
console.log(`\n总计 ${n} 项，失败 ${failed} 项`);
if (failed) process.exit(1);
