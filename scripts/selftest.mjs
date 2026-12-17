/*
 * thinking-space（商店版）自检（不需要宿主，不起任何服务）：
 *   1) 结构：plugin.yaml 的 id / version / sub 列表 与 sub/ 目录对得上
 *   2) 每个 .ts 过一遍 node --check（语法，含类型的）
 *   3) 逐个跑 test/*.mjs 与 scripts/*selftest.mjs，汇总
 *
 * 用法：node scripts/selftest.mjs
 */
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 防套娃：selftest 只该在最外层跑。若某个测试又把它拉起来（列表漏了过滤就会这样），
// 直接退出，不再 spawn 下一层。2026-12-18 凌晨就这样套了 200 层 node。
// 被嵌套说明列表过滤坏了（或某个测试又起了自检）——按失败处理，不能算「通过」。
if (process.env.TS_SELFTEST_CHILD === '1') {
  console.error('自检被嵌套调用：测试列表里混进了 selftest.mjs，或某个测试又起了自检。这不算通过。');
  process.exit(1);
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fail = [];

function field(text, name) {
  const m = text.match(new RegExp('^' + name + ':\\s*(.+?)\\s*$', 'm'));
  return m ? m[1].replace(/^["']|["']$/g, '') : '';
}

// ---- 1. 结构 ----
console.log('[1] 结构');
const parent = readFileSync(join(root, 'plugin.yaml'), 'utf8');
const id = field(parent, 'id');
const ver = field(parent, 'version');
const subs = (field(parent, 'sub').replace(/^\[|\]$/g, '')).split(',').map((s) => s.trim()).filter(Boolean);
const subDirs = readdirSync(join(root, 'sub'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
if (id !== 'thinking-space') fail.push('插件 id 不是 thinking-space：' + id);
if (!/^\d+\.\d+\.\d+$/.test(ver)) fail.push('version 不像样：' + ver);
if (JSON.stringify([...subs].sort()) !== JSON.stringify(subDirs)) {
  fail.push('sub 列表 [' + subs.join(',') + '] 和目录 [' + subDirs.join(',') + '] 对不上');
}
for (const name of subs) {
  const subYaml = readFileSync(join(root, 'sub', name, 'plugin.yaml'), 'utf8');
  if (field(subYaml, 'id') !== name) fail.push(`sub/${name}/plugin.yaml 的 id=${field(subYaml, 'id')}，应是 ${name}`);
}
console.log('  插件 ' + id + ' ' + ver + ' · 子插件 ' + subs.length + ' 个：' + subs.join(' / '));

// ---- 2. 语法 ----
console.log('[2] node --check');
const tsFiles = [];
(function walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (['.git', 'data', 'node_modules', '.tmp', '.artifacts'].includes(e.name)) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) walk(full);
    else if (e.isFile() && e.name.endsWith('.ts')) tsFiles.push(full);
  }
})(root);
// 仓库自己没有 package.json，node --check 会把 .ts 当 CJS 解析；
// 搭一个带 {"type":"module"} 的临时镜像，再逐个查。
const mirror = mkdtempSync(join(tmpdir(), 'ts-tscheck-'));
try {
  writeFileSync(join(mirror, 'package.json'), '{"type":"module"}');
  let checked = 0;
  for (const f of tsFiles.sort()) {
    const rel = relative(root, f);
    const dst = join(mirror, rel);
    mkdirSync(dirname(dst), { recursive: true });
    cpSync(f, dst);
    const r = spawnSync(process.execPath, ['--check', dst], { encoding: 'utf8', windowsHide: true });
    if (r.status === 0) { checked++; continue; }
    const err = (r.stderr || r.stdout || '').trim().split('\n').slice(0, 3).join(' | ').replaceAll(mirror, '.');
    fail.push('node --check ' + rel + ' 失败：' + err);
  }
  console.log('  检查 ' + checked + ' 个 .ts');
} finally {
  rmSync(mirror, { recursive: true, force: true });
}

// ---- 3. 跑测试 ----
const SKIP = {};
console.log('[3] 测试');
const files = [];
for (const d of ['test', 'scripts']) {
  let names = [];
  try { names = readdirSync(join(root, d)); } catch { continue; }
  for (const n of names.sort()) {
    if (!n.endsWith('.mjs')) continue;
    if (d === 'scripts' && (!n.endsWith('selftest.mjs') || n === 'selftest.mjs')) continue;
    files.push(d + '/' + n);
  }
}
let ran = 0, passed = 0;
for (const f of files) {
  const base = f.split('/').pop();
  if (SKIP[base]) { console.log('  - 跳过 ' + f + '（' + SKIP[base] + '）'); continue; }
  ran++;
  const r = spawnSync(process.execPath, [join(root, f)], { encoding: 'utf8', cwd: root, env: { ...process.env, TS_SELFTEST_CHILD: '1' }, windowsHide: true, timeout: 120000 });
  const timedOut = !!r.error && r.error.code === 'ETIMEDOUT';
  const tail = ((r.stdout || '') + (r.stderr || '')).trim().split('\n').filter(Boolean).slice(-3).join(' | ');
  if (timedOut) { console.log('  ✗ ' + f + '  →  超时（120 秒没结束）'); fail.push(f + ' 超时（120 秒没结束）'); }
  else if (r.status === 0) { passed++; console.log('  ✓ ' + f); }
  else { console.log('  ✗ ' + f + '  →  ' + tail); fail.push(f + ' 失败：' + tail); }
}
console.log('  ' + passed + '/' + ran + ' 通过');

console.log('');
if (fail.length) {
  console.error('自检没通过：');
  for (const f of fail) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log('自检通过');
