'use strict';
/**
 * capabilities 完整性（v1.0.1）
 *
 * 为什么需要它：`CollectionCapabilities` 接口声明了 15 个字段，
 * 而 `capabilitiesOf()` 的 return 只给了 7 个 —— 另外 8 个永远 undefined。
 *
 * 类型系统抓不到这个，因为：
 *   · return 对象少给字段，在"没标返回类型"时都不报错；
 *   · 消费方读 `caps.respExamplePreview` 拿到 undefined 也不报错（类型上它有值）。
 * 结果就是静默失效 —— 用户报的「AI 按钮找不到」正是这么来的。
 *
 * 这个套件把「声明了就必须给」变成可执行断言，将来加字段忘了同步会立刻红。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');

let passed = 0;
let failed = 0;

function check(name, ok, detail) {
  if (ok) {
    passed += 1;
    console.log('PASS  ' + name);
  } else {
    failed += 1;
    console.log('FAIL  ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail).slice(0, 140) : ''));
  }
}

/**
 * 用 esbuild **只转译不打包**，再把相对 specifier 改写成绝对路径。
 *
 * 为什么不用 bundle：bundle 会把 shared/collections.js 一起打进来，
 * 而那份文件有自己的 module.exports（COLLECTIONS 数组），
 * 打包后两边引用的是两份副本 —— 断言比的是不同实例，容易出怪问题。
 * 只转译 + 路径改写，保证 ts 模块和 cjs require 拿到的是同一个模块实例。
 */
function loadTs(relPath) {
  const abs = path.join(ROOT, relPath);
  const src = fs.readFileSync(abs, 'utf8');
  const out = esbuild.transformSync(src, {
    loader: 'ts',
    format: 'cjs',
    target: 'node20'
  }).code;

  /* 把 './xxx' / '../xxx' 改成绝对路径，并补 .js / 指向目录时补 /index.js */
  const dir = path.dirname(abs);
  const fixed = out.replace(/require\("(\.[^"]+)"\)/g, (m, spec) => {
    let p = path.resolve(dir, spec);
    if (!fs.existsSync(p)) {
      if (fs.existsSync(p + '.js')) p = p + '.js';
      else if (fs.existsSync(p + '.ts')) p = p + '.ts';
      else if (fs.existsSync(path.join(p, 'index.js'))) p = path.join(p, 'index.js');
    }
    return 'require(' + JSON.stringify(p) + ')';
  });

  const tmp = path.join(os.tmpdir(), 'cap-test-' + process.pid + '-' + Math.random().toString(36).slice(2) + '.cjs');
  fs.writeFileSync(tmp, fixed, 'utf8');
  try {
    delete require.cache[tmp];
    return require(tmp);
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch (e) {
      /* 忽略 */
    }
  }
}

const mod = loadTs('src/features/collections/capabilities.ts');
const cs = require(path.join(ROOT, 'shared', 'collections.js'));
const list = cs.COLLECTIONS || [];

/* ❗ 与接口声明保持同步：这里列全，将来接口加字段这个文件要一起改（故意的） */
const ALL_FIELDS = [
  'open',
  'copyKinds',
  'sync',
  'showRunLog',
  'favorite',
  'headerActions',
  'titleWidthPct',
  'formPrefillAsEnv',
  'envUrlHint',
  'envRefreshOnSave',
  'flowDetail',
  'respExamplePreview',
  'sqlEditorField',
  'runSummary',
  'linkedReport'
];

console.log('===== capabilities 完整性 =====');
console.log('集合 ' + list.length + ' 个 / 字段 ' + ALL_FIELDS.length + ' 个\n');

for (const conf of list) {
  const caps = mod.capabilitiesOf(conf);
  const missing = ALL_FIELDS.filter((k) => caps[k] === undefined);
  check(conf.key + '：' + ALL_FIELDS.length + ' 个字段全部有值（不许 undefined）', missing.length === 0, missing);
}

/* 关键回归：apis 的 respExamplePreview 必须为 true，否则 AI 断言面板永不渲染 */
{
  const apis = list.find((c) => c.key === 'apis');
  const caps = apis ? mod.capabilitiesOf(apis) : {};
  check(
    'apis.respExamplePreview === true（AI 断言面板的开关，曾经恒为 undefined）',
    caps.respExamplePreview === true,
    caps.respExamplePreview
  );
}

/* 其余集合的显式声明也必须真的落到结果上 */
const EXPECT = [
  ['sites', 'envUrlHint', true],
  ['sites', 'envRefreshOnSave', true],
  ['sqls', 'sqlEditorField', 'sql'],
  ['runs', 'runSummary', true],
  ['flows', 'flowDetail', true]
];

for (const [key, field, want] of EXPECT) {
  const conf = list.find((c) => c.key === key);
  if (!conf) {
    check(key + ' 集合存在', false);
    continue;
  }
  const caps = mod.capabilitiesOf(conf);
  check(
    key + '.' + field + ' === ' + JSON.stringify(want) + '（集合里显式声明了，必须落到结果上）',
    caps[field] === want,
    caps[field]
  );
}

/* 没声明 respExample 字段的集合不该被误判成接口记录 */
{
  const bad = list.filter((c) => c.key !== 'apis').filter((c) => mod.capabilitiesOf(c).respExamplePreview === true);
  check('只有 apis 被判成接口记录（respExamplePreview）', bad.length === 0, bad.map((x) => x.key));
}

console.log('\n' + passed + '/' + (passed + failed) + ' passed');
process.exit(failed ? 1 : 0);
