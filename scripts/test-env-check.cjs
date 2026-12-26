/*
 * v1.18.0「环境对比 + 环境体检」测试套件
 *
 * 三块证据：
 *   1. shared/envCheck.js 纯函数：
 *      · diffSites —— 固定 7 行、一致/不一致/空值、账号顺序无关、密码只看有无、
 *        secret 只显示 *** 且签名只留 has/none、备注多行原样且精确比较、坏数据不抛；
 *      · envHealth —— 每条静态规则各一组、正常站点 0 问题、坏数据不抛、顺序稳定、
 *        根地址归一后重复检测、text 不含账号密码或 secret 原值；
 *      · 小工具 normalizeBase / connectTargetOf。
 *   2. 源码契约：shared/envCheck.js 零外部依赖；EnvCompareButton.tsx 默认导出、
 *      antd Button/Modal/Segmented/Select、文案齐全、宽度走 DIALOG_W；
 *      api.sendApi 只出现在 checkConnect 里、checkConnect 只绑在「检测连通」onClick；
 *      useEffect 只读本地 sites（不碰 sendApi）；11-envcheck.css 全在 .envck- 作用域、
 *      无 hex/rgba 硬编码、无 11.5px、引用的 token 都在 01-tokens.css 有定义。
 *   3. 汇总：末行 `X passed, Y failed, 0 skipped`，有失败 process.exit(1)。
 *
 * 零依赖：只用 node 内置 fs/path + 手写 check/checkFn（风格照 test-redact-tool.cjs）。
 * 跑法：node scripts/test-env-check.cjs
 */
'use strict';
const fs = require('fs');
const path = require('path');

const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : String(extra == null ? '' : extra) });
const checkFn = (name, fn) => {
  try {
    fn();
    check(name, true);
  } catch (e) {
    check(name, false, e && e.message ? e.message : e);
  }
};
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error((label ? label + '：' : '') + '期望 ' + b + '，实际 ' + a);
};
const ok = (cond, msg) => {
  if (!cond) throw new Error(msg || '断言失败');
};

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const envCheck = require('../shared/envCheck.js');
const { diffSites, envHealth, normalizeBase, connectTargetOf } = envCheck;

/* 明文哨兵：这些值绝不允许出现在任何展示文本 / 体检文案 / 比较签名里 */
const PWD_A = 'Sup3rSecret!PwdA_9f8e7d';
const PWD_B = 'An0therSecret!PwdB_1a2b3c';
const TOK_A = 'tok_live_SECRET_9f8e7d6c5b';
const TOK_B = 'db_SECRET_pw_456_xyz';
const PWD_LEAK = 'P@ssw0rd_LEAK_123_zz';
const TOK_LEAK = 'tok_LEAK_abcdef_987';

const clone = (o) => JSON.parse(JSON.stringify(o));
const rowOf = (diff, key) => {
  const row = diff && diff.rows ? diff.rows.find((r) => r.key === key) : null;
  if (!row) throw new Error('缺对比行：' + key);
  return row;
};
const textsOfDiff = (diff) => diff.rows.map((r) => r.aText + '\n' + r.bText).join('\n');
const allIssueText = (issues) => issues.map((i) => i.text).join('\n');

/** 一条字段都齐全、地址合法、账号有默认且有密码、密钥变量有值的正常站点 */
function goodSite(id) {
  return {
    id: id || 'g1',
    data: {
      name: '正常测试环境',
      url: 'https://test.example.com/admin',
      baseUrl: 'https://test.example.com',
      env: 'test',
      accounts: JSON.stringify([
        { label: '管理员', account: 'admin', password: PWD_A, isDefault: true, note: '', tags: [] }
      ]),
      variables: JSON.stringify([
        { key: 'HOST', value: 'https://test.example.com', secret: false },
        { key: 'TOKEN', value: TOK_A, secret: true }
      ]),
      note: ''
    }
  };
}
const withData = (over, id) => {
  const s = goodSite(id);
  Object.assign(s.data, over || {});
  return s;
};

/* ============================================================
 * 1. diffSites：固定字段 / 基本对比
 * ============================================================ */
checkFn('diffSites：固定 7 行、顺序与标签正确（名称/访问地址/根地址/环境/账号/环境变量/备注）', () => {
  const r = diffSites(goodSite('a'), goodSite('b'));
  eq(r.rows.map((x) => x.key), ['name', 'url', 'baseUrl', 'env', 'accounts', 'variables', 'note'], 'keys');
  eq(r.rows.map((x) => x.label), ['名称', '访问地址', '根地址', '环境', '账号', '环境变量', '备注'], 'labels');
  r.rows.forEach((x) => {
    eq(Object.keys(x).sort(), ['aText', 'bText', 'key', 'label', 'same'], x.key + ' 字段形状');
  });
});

checkFn('diffSites：两个完全一样的站点 → 7 行全 same、diffCount=0', () => {
  const a = goodSite('a');
  const b = clone(a);
  b.id = 'b';
  const r = diffSites(a, b);
  eq(r.diffCount, 0, 'diffCount');
  ok(r.rows.length === 7 && r.rows.every((x) => x.same === true), '应全部 same');
  ok(r.rows.every((x) => x.aText === x.bText), '一致时两边文本应相同');
});

checkFn('diffSites：七个字段各改一个 → 逐个识别，diffCount=7', () => {
  const a = goodSite('a');
  const b = goodSite('b');
  b.data.name = '预发环境';
  b.data.url = 'https://pre.example.com/admin';
  b.data.baseUrl = 'https://pre.example.com';
  b.data.env = 'pre';
  b.data.accounts = JSON.stringify([{ label: '预发管理员', account: 'pre_admin', password: PWD_B, isDefault: true }]);
  b.data.variables = JSON.stringify([{ key: 'HOST', value: 'https://pre.example.com', secret: false }]);
  b.data.note = '预发备注';
  const r = diffSites(a, b);
  eq(r.diffCount, 7, 'diffCount');
  r.rows.forEach((x) => ok(x.same === false, x.key + ' 应为不同'));
  eq(rowOf(r, 'name').aText, '正常测试环境');
  eq(rowOf(r, 'name').bText, '预发环境');
  eq(rowOf(r, 'url').bText, 'https://pre.example.com/admin');
  eq(rowOf(r, 'baseUrl').bText, 'https://pre.example.com');
  eq(rowOf(r, 'env').bText, 'pre');
  eq(rowOf(r, 'note').aText, '—', 'A 备注空应显示 —');
  eq(rowOf(r, 'note').bText, '预发备注');
  ok(!textsOfDiff(r).includes(PWD_A) && !textsOfDiff(r).includes(PWD_B), '密码明文泄漏');
  ok(!textsOfDiff(r).includes(TOK_A) && !textsOfDiff(r).includes(TOK_B), 'secret 明文泄漏');
});

checkFn('diffSites：空 / null / undefined 显示「—」，两边都空算一致', () => {
  const r0 = diffSites({ data: {} }, null);
  eq(r0.diffCount, 0, '两边全空 diffCount');
  r0.rows.forEach((x) => {
    eq(x.aText, '—', x.key + '.aText');
    eq(x.bText, '—', x.key + '.bText');
    ok(x.same === true, x.key + ' 两边都空应 same');
  });
  const r1 = diffSites({ data: { name: 'A', env: null, note: undefined, url: '' } }, { data: {} });
  const name = rowOf(r1, 'name');
  eq(name.aText, 'A');
  eq(name.bText, '—');
  ok(name.same === false, 'name 应不同');
  ['url', 'env', 'note'].forEach((k) => ok(rowOf(r1, k).same === true, k + ' 空值应对空值 same'));
  eq(r1.diffCount, 1, '只 name 不同');
  // 坏数据当空，不抛
  const r2 = diffSites({ data: 'oops' }, 42);
  eq(r2.diffCount, 0);
  r2.rows.forEach((x) => eq(x.aText, '—'));
  const r3 = diffSites(undefined, undefined);
  eq(r3.diffCount, 0);
  // 裸字段对象也认（不包 data）
  const r4 = diffSites({ name: '裸A', url: 'https://a.com' }, { name: '裸B', url: 'https://a.com' });
  eq(rowOf(r4, 'name').aText, '裸A');
  eq(rowOf(r4, 'name').bText, '裸B');
  ok(rowOf(r4, 'name').same === false && rowOf(r4, 'url').same === true);
});

/* ============================================================
 * 2. diffSites：账号（摘要格式 / 顺序无关 / 密码有无 / 不泄露）
 * ============================================================ */
checkFn('diffSites：账号摘要是一行一个纯文本 `标签 · 账号 · 默认 · 密码已设置/未设置`，不含密码明文', () => {
  const s = goodSite('a');
  s.data.accounts = JSON.stringify([
    { label: '管理员', account: 'admin', password: PWD_A, isDefault: true, note: '主账号', tags: ['管理员', '写'] },
    { label: '只读', account: 'viewer', password: '', isDefault: false, note: '', tags: ['只读'] }
  ]);
  const r = diffSites(s, goodSite('b'));
  const cell = rowOf(r, 'accounts');
  eq(cell.aText, '管理员 · admin · 默认 · 密码已设置\n只读 · viewer · 密码未设置', 'A 账号摘要');
  eq(cell.bText, '管理员 · admin · 默认 · 密码已设置', 'B 账号摘要');
  ok(cell.same === false, '账号集合不同应不同');
  ok(!textsOfDiff(r).includes(PWD_A), '账号密码明文泄漏');
});

checkFn('diffSites：accounts 兼容 JSON 字符串与已解析数组；坏数据当空', () => {
  const parsed = [{ label: '管理员', account: 'admin', password: PWD_A, isDefault: true, note: '', tags: [] }];
  const a = goodSite('a');
  a.data.accounts = JSON.stringify(parsed);
  const b = goodSite('b');
  b.data.accounts = parsed; // 已解析数组
  let cell = rowOf(diffSites(a, b), 'accounts');
  ok(cell.same === true, 'JSON 字符串与等价数组应一致');
  eq(cell.aText, cell.bText);

  const empty = goodSite('e');
  empty.data.accounts = '';
  for (const bad of ['{bad json', 'not-json', '{}', '123', 'null', '[1,"x",null]', '[]']) {
    const s = goodSite('bad');
    s.data.accounts = bad;
    const r = diffSites(s, empty);
    const c = rowOf(r, 'accounts');
    eq(c.aText, '—', '坏数据 ' + bad + ' 当空显示 —');
    ok(c.same === true, '坏数据 ' + bad + ' 应与空一致');
  }
  const arrBad = goodSite('x');
  arrBad.data.accounts = [null, 'x', 3];
  eq(rowOf(diffSites(arrBad, empty), 'accounts').aText, '—');
  const nonArr = goodSite('y');
  nonArr.data.accounts = { label: 'x', account: 'y' };
  eq(rowOf(diffSites(nonArr, empty), 'accounts').aText, '—');
});

checkFn('diffSites：账号列表顺序不同视为 same（按不含密码的签名排序比较）', () => {
  const rows = [
    { label: '管理员', account: 'admin', password: PWD_A, isDefault: true, note: '主账号', tags: ['管理员', '写'] },
    { label: '只读', account: 'viewer', password: PWD_B, isDefault: false, note: '看报表', tags: ['只读'] }
  ];
  const reordered = rows.slice().reverse();
  const a = goodSite('a');
  a.data.accounts = JSON.stringify(rows);
  const b = goodSite('b');
  b.data.accounts = JSON.stringify(reordered);
  const r = diffSites(a, b);
  const cell = rowOf(r, 'accounts');
  ok(cell.same === true, '顺序不同应 same');
  eq(r.diffCount, 0, '整体应无差异');
  eq(cell.bText.split('\n')[0], '只读 · viewer · 密码已设置', '展示仍按各自原始顺序');
  ok(!textsOfDiff(r).includes(PWD_A) && !textsOfDiff(r).includes(PWD_B), '密码明文泄漏');
});

checkFn('diffSites：密码只看「有无」——设置 vs 未设置不同；两个不同的密码都设置了仍算 same，且明文不出现', () => {
  const mk = (pwd) => {
    const s = goodSite('s');
    s.data.accounts = JSON.stringify([{ label: '管理员', account: 'admin', password: pwd, isDefault: true }]);
    return s;
  };
  const r1 = diffSites(mk(PWD_A), mk(''));
  const c1 = rowOf(r1, 'accounts');
  ok(c1.same === false, '有密码 vs 无密码应不同');
  ok(c1.aText.includes('密码已设置') && c1.bText.includes('密码未设置'), '摘要要说明有无密码');
  ok(r1.diffCount === 1, '只有账号行不同');
  ok(!textsOfDiff(r1).includes(PWD_A), '密码明文泄漏');

  const r2 = diffSites(mk(PWD_A), mk(PWD_B));
  const c2 = rowOf(r2, 'accounts');
  ok(c2.same === true, '两边都设置了密码（值不同）应视为 same');
  eq(r2.diffCount, 0);
  ok(c2.aText === '管理员 · admin · 默认 · 密码已设置', '摘要不暴露密码值');
  ok(!textsOfDiff(r2).includes(PWD_A) && !textsOfDiff(r2).includes(PWD_B), '两个密码明文都不能出现');

  // 空白密码不算「已设置」（与体检同一口径）
  const r3 = diffSites(mk('   '), mk(''));
  ok(rowOf(r3, 'accounts').same === true, '空白密码应与未设置同口径');
  eq(rowOf(r3, 'accounts').aText, '管理员 · admin · 默认 · 密码未设置');
});

checkFn('diffSites：同账号同密码有无，但 isDefault 不同 → 不同；只填了账号名（无标签）也正常摘要', () => {
  const mk = (isDefault) => {
    const s = goodSite('s');
    s.data.accounts = JSON.stringify([{ account: 'only_name', password: PWD_A, isDefault }]);
    return s;
  };
  const r = diffSites(mk(true), mk(false));
  ok(rowOf(r, 'accounts').same === false, 'isDefault 不同应不同');
  eq(rowOf(r, 'accounts').aText, 'only_name · 默认 · 密码已设置');
  eq(rowOf(r, 'accounts').bText, 'only_name · 密码已设置');
});

/* ============================================================
 * 3. diffSites：环境变量（按 key 排序 / secret 打码 / 签名不含明文）
 * ============================================================ */
checkFn('diffSites：环境变量按 key 排序成 key=value；secret 恒显示 ***，明文不进文本', () => {
  const r = diffSites(goodSite('a'), { data: {} });
  const cell = rowOf(r, 'variables');
  eq(cell.aText, 'HOST=https://test.example.com\nTOKEN=***', '排序与打码');
  ok(cell.same === false, '变量集合不同应不同');
  ok(!cell.aText.includes(TOK_A), 'secret 明文出现在 aText');
  ok(!cell.bText.includes(TOK_A), 'secret 明文出现在 bText');
});

checkFn('diffSites：secret 值不同但两边都有值 → same；一边为空 → 不同（两边文本仍是 ***）', () => {
  const mk = (value) => ({ data: { variables: JSON.stringify([{ key: 'TOKEN', value, secret: true }]) } });
  const r1 = diffSites(mk(TOK_A), mk(TOK_B));
  ok(rowOf(r1, 'variables').same === true, '两个不同的非空 secret 应视为 same');
  eq(rowOf(r1, 'variables').aText, 'TOKEN=***');
  eq(rowOf(r1, 'variables').bText, 'TOKEN=***');
  ok(!textsOfDiff(r1).includes(TOK_A) && !textsOfDiff(r1).includes(TOK_B), 'secret 明文泄漏');

  const r2 = diffSites(mk(TOK_A), mk(''));
  ok(rowOf(r2, 'variables').same === false, 'secret 有值 vs 空 应不同');
  eq(rowOf(r2, 'variables').aText, 'TOKEN=***');
  eq(rowOf(r2, 'variables').bText, 'TOKEN=***');
  ok(!textsOfDiff(r2).includes(TOK_A), 'secret 明文泄漏');

  const r3 = diffSites(mk('   '), mk(''));
  ok(rowOf(r3, 'variables').same === true, '空白 secret 与空同口径');
});

checkFn('diffSites：明文变量比较值；输入顺序不同排序后一致；secret:"true" 字符串也算密钥', () => {
  const a = { data: { variables: JSON.stringify([{ key: 'B', value: '2' }, { key: 'A', value: '1' }]) } };
  const b = { data: { variables: JSON.stringify([{ key: 'A', value: '1' }, { key: 'B', value: '2' }]) } };
  let cell = rowOf(diffSites(a, b), 'variables');
  ok(cell.same === true, '顺序不同应 same');
  eq(cell.aText, 'A=1\nB=2');
  eq(cell.bText, 'A=1\nB=2');
  const c = { data: { variables: JSON.stringify([{ key: 'A', value: '9' }, { key: 'B', value: '2' }]) } };
  cell = rowOf(diffSites(a, c), 'variables');
  ok(cell.same === false, '明文值不同应不同');
  eq(cell.aText, 'A=1\nB=2');
  eq(cell.bText, 'A=9\nB=2');

  // 历史脏值：secret 存成字符串 "true" 也要按密钥打码（parseEnvVariables 的安全口径）
  const raw = JSON.stringify([
    { key: 'S1', value: TOK_A, secret: 'true' },
    { key: 'S2', value: TOK_B, secret: true }
  ]);
  const d = diffSites({ data: { variables: raw } }, { data: {} });
  eq(rowOf(d, 'variables').aText, 'S1=***\nS2=***');
  ok(!textsOfDiff(d).includes(TOK_A) && !textsOfDiff(d).includes(TOK_B), 'secret 明文泄漏');
});

checkFn('diffSites：variables 支持已解析数组 / KEY=VALUE 纯文本；坏数据当空不抛', () => {
  const asArr = { data: { variables: [{ key: 'B', value: '2' }, { key: 'A', value: '1' }] } };
  const asJson = { data: { variables: JSON.stringify([{ key: 'A', value: '1' }, { key: 'B', value: '2' }]) } };
  const asText = { data: { variables: 'B=2\n# 注释\nA=1' } };
  eq(rowOf(diffSites(asArr, asJson), 'variables').same, true, '数组 vs JSON 字符串');
  eq(rowOf(diffSites(asText, asJson), 'variables').same, true, 'KEY=VALUE 纯文本 vs JSON 字符串');
  eq(rowOf(diffSites(asText, asJson), 'variables').aText, 'A=1\nB=2');

  const empty = { data: {} };
  for (const bad of ['{oops', 'not-json', 'null', '[]']) {
    const r = diffSites({ data: { variables: bad } }, empty);
    const cell = rowOf(r, 'variables');
    eq(cell.aText, '—', '坏数据 ' + bad + ' 当空');
    ok(cell.same === true, '坏数据 ' + bad + ' 应与空一致');
  }
  for (const bad of [123, true, { 'bad key': 'x' }, { '': 'x' }, [null]]) {
    const r = diffSites({ data: { variables: bad } }, empty);
    eq(rowOf(r, 'variables').aText, '—');
  }
  // 对象映射形状 {KEY: value} / {KEY: {value, secret}} 是 envResolve 认的合法形状，照常解析
  const asObj = { data: { variables: { HOST: 'https://x', TOKEN: { value: TOK_A, secret: true } } } };
  eq(rowOf(diffSites(asObj, empty), 'variables').aText, 'HOST=https://x\nTOKEN=***');
  ok(!textsOfDiff(diffSites(asObj, empty)).includes(TOK_A), 'secret 明文泄漏');
});

/* ============================================================
 * 4. diffSites：备注 / 原值不被修改 / 总泄漏断言
 * ============================================================ */
checkFn('diffSites：备注多行原样保留、精确比较（多一个尾部空格也算不同）', () => {
  const note = '第一行\n  第二行（缩进保留）\n\n第四行\n';
  const a = { data: { note } };
  const b = { data: { note: note + ' ' } };
  const r = diffSites(a, b);
  const cell = rowOf(r, 'note');
  eq(cell.aText, note, '多行应原样');
  eq(cell.bText, note + ' ', '尾部空格应保留');
  ok(cell.same === false, '精确比较：尾部空格不同');
  ok(cell.aText.split('\n').length === 5, '换行应保留');

  const same = rowOf(diffSites({ data: { note } }, { data: { note: note + '' } }), 'note');
  ok(same.same === true, '完全相同的备注应 same');
  eq(rowOf(diffSites({ data: { note: '' } }, { data: { note: null } }), 'note').aText, '—');
  ok(rowOf(diffSites({ data: { note: '' } }, { data: { note: null } }), 'note').same === true);
});

checkFn('diffSites：纯函数——不改动传入的站点对象（含账号 / 变量原文）', () => {
  const a = goodSite('a');
  const b = goodSite('b');
  b.data.note = '改过';
  const beforeA = JSON.stringify(a);
  const beforeB = JSON.stringify(b);
  diffSites(a, b);
  diffSites(a, null);
  eq(JSON.stringify(a), beforeA, 'A 被改动了');
  eq(JSON.stringify(b), beforeB, 'B 被改动了');
});

checkFn('diffSites：整表文本里绝不出现任何账号密码明文或 secret 原值（即使两边都填满）', () => {
  const a = goodSite('a');
  a.data.accounts = JSON.stringify([
    { label: '管理员', account: 'admin', password: PWD_A, isDefault: true, note: '备注里也没密码', tags: ['管理员'] },
    { label: '备用', account: 'backup', password: PWD_B, isDefault: false, note: '', tags: [] }
  ]);
  a.data.variables = JSON.stringify([
    { key: 'Z_TOKEN', value: TOK_A, secret: true },
    { key: 'A_SECRET', value: TOK_B, secret: true },
    { key: 'HOST', value: 'https://test.example.com', secret: false }
  ]);
  const b = clone(a);
  b.id = 'b';
  b.data.variables = JSON.stringify([
    { key: 'Z_TOKEN', value: TOK_B, secret: true },
    { key: 'A_SECRET', value: TOK_A, secret: true },
    { key: 'HOST', value: 'https://pre.example.com', secret: false }
  ]);
  const r = diffSites(a, b);
  const all = textsOfDiff(r);
  for (const secret of [PWD_A, PWD_B, TOK_A, TOK_B]) {
    ok(!all.includes(secret), '输出里出现了明文：' + secret);
  }
  ok(rowOf(r, 'variables').aText.includes('Z_TOKEN=***') && rowOf(r, 'variables').aText.includes('A_SECRET=***'));
  ok(rowOf(r, 'variables').same === false, '明文 HOST 不同应不同');
});

/* ============================================================
 * 5. envHealth：正常站点 + 每条规则
 * ============================================================ */
checkFn('envHealth：正常站点 0 问题（唯一根地址、同主机、有默认账号且密码已设、secret 有值）', () => {
  const issues = envHealth([goodSite('g1')]);
  eq(issues, [], '正常站点不该报问题');
});

checkFn('envHealth：正常的两站（不同根地址）也是 0 问题；now 参数可传（当前没有时间类规则）', () => {
  const g2 = goodSite('g2');
  g2.data.name = '另一套环境';
  g2.data.url = 'https://other.example.com/admin';
  g2.data.baseUrl = 'https://other.example.com';
  g2.data.accounts = JSON.stringify([{ label: '管理员', account: 'admin', password: PWD_A, isDefault: true }]);
  g2.data.variables = JSON.stringify([{ key: 'TOKEN', value: TOK_A, secret: true }]);
  eq(envHealth([goodSite('g1'), g2]), []);
  eq(envHealth([goodSite('g1')], 1700000000000), []);
});

checkFn('envHealth missing-url：url 为空 → warn missing-url（baseUrl 有值不报 missing-base）', () => {
  const issues = envHealth([withData({ url: '' }, 'm1')]);
  eq(issues.map((i) => i.code), ['missing-url']);
  eq(issues[0].level, 'warn');
  ok(issues[0].text.includes('访问地址') && issues[0].siteId === 'm1' && issues[0].siteName === '正常测试环境');
  ok(issues[0].text.includes('url'));
});

checkFn('envHealth missing-base：baseUrl 为空 → warn missing-base（url 合法不报 missing-url / bad-url）', () => {
  const issues = envHealth([withData({ baseUrl: '' }, 'm2')]);
  eq(issues.map((i) => i.code), ['missing-base']);
  eq(issues[0].level, 'warn');
  ok(issues[0].text.includes('根地址') && issues[0].text.includes('baseUrl'));
});

checkFn('envHealth：url 与 baseUrl 都空 → 两条 warn（missing-url + missing-base），不误报 bad-url', () => {
  const issues = envHealth([withData({ url: '', baseUrl: '' }, 'm3')]);
  eq(issues.map((i) => i.code), ['missing-url', 'missing-base']);
  ok(issues.every((i) => i.level === 'warn'));
});

checkFn('envHealth bad-url：非空但不是 http(s) 地址（ftp / 乱写 / 空主机 / javascript:）→ warn bad-url', () => {
  for (const bad of ['ftp://test.example.com', 'not a url', 'https://', '//test.example.com', 'ws://test.example.com']) {
    const issues = envHealth([withData({ url: bad }, 'b1')]);
    eq(issues.map((i) => i.code), ['bad-url'], 'url=' + bad);
    eq(issues[0].level, 'warn');
    ok(issues[0].text.includes('访问地址'), '文案应指明访问地址');
  }
  const baseBad = envHealth([withData({ baseUrl: 'javascript:alert(1)' }, 'b2')]);
  eq(baseBad.map((i) => i.code), ['bad-url']);
  ok(baseBad[0].text.includes('根地址'), '文案应指明根地址');
  const bothBad = envHealth([withData({ url: 'ftp://a', baseUrl: 'file:///C:/x' }, 'b3')]);
  eq(bothBad.map((i) => i.code), ['bad-url', 'bad-url']);
  ok(bothBad.some((i) => i.text.includes('访问地址')) && bothBad.some((i) => i.text.includes('根地址')));
  // 合法 http(s) 不误报
  eq(envHealth([withData({ url: 'http://test.example.com/admin' }, 'b4')]), []); // 同 host，协议不同不算主机不一致
});

checkFn('envHealth host-mismatch：url 与 baseUrl 都能解析且 host 不同 → info（含端口）', () => {
  const issues = envHealth([withData({ url: 'https://admin.example.com/login' }, 'h1')]);
  eq(issues.map((i) => i.code), ['host-mismatch']);
  eq(issues[0].level, 'info');
  ok(issues[0].text.includes('admin.example.com') && issues[0].text.includes('test.example.com'));
  ok(/同一套环境/.test(issues[0].text));
  // 同主机不同路径 / 协议不同 / 大小写不同 → 不算
  eq(envHealth([withData({ url: 'https://test.example.com/login' }, 'h2')]), []);
  eq(envHealth([withData({ url: 'http://test.example.com/x', baseUrl: 'https://test.example.com/v1' }, 'h3')]), []);
  eq(envHealth([withData({ url: 'https://TEST.Example.COM/x' }, 'h4')]), []);
  // 端口不同 → host 不同
  const port = envHealth([withData({ url: 'https://test.example.com:8443/x' }, 'h5')]);
  eq(port.map((i) => i.code), ['host-mismatch']);
  ok(port[0].text.includes('test.example.com:8443'));
});

checkFn('envHealth no-accounts：没账号 / 空数组 / 坏 JSON / 非对象项 → warn no-accounts，不抛', () => {
  const variants = [undefined, '', '[]', 'not-json', '{}', '123', 'null', JSON.stringify([1, 'x', null, []])];
  for (const v of variants) {
    const issues = envHealth([withData({ accounts: v }, 'n1')]);
    eq(issues.map((i) => i.code), ['no-accounts'], 'accounts=' + String(v));
    eq(issues[0].level, 'warn');
    ok(issues[0].text.includes('账号'));
  }
  // accounts 已是数组也认
  const asArr = withData({ accounts: [{ label: '管理员', account: 'admin', password: PWD_A, isDefault: true }] }, 'n2');
  eq(envHealth([asArr]), []);
});

checkFn('envHealth no-default：有账号但没有 isDefault → info；有默认账号不报', () => {
  const noDefault = withData(
    {
      accounts: JSON.stringify([
        { label: '管理员', account: 'admin', password: PWD_A, isDefault: false },
        { label: '只读', account: 'viewer', password: PWD_B }
      ])
    },
    'd1'
  );
  const issues = envHealth([noDefault]);
  eq(issues.map((i) => i.code), ['no-default']);
  eq(issues[0].level, 'info');
  ok(issues[0].text.includes('默认账号'));

  const hasDefault = withData(
    {
      accounts: JSON.stringify([
        { label: '管理员', account: 'admin', password: PWD_A, isDefault: true },
        { label: '只读', account: 'viewer', password: PWD_B }
      ])
    },
    'd2'
  );
  eq(envHealth([hasDefault]), []);
});

checkFn('envHealth empty-password：有账号名但密码为空/空白 → 逐账号一条 info，带账号名，不带密码', () => {
  const s = withData(
    {
      accounts: JSON.stringify([
        { label: '管理员', account: 'admin', password: '' },
        { label: '只读', account: 'viewer', password: '   ' },
        { label: '超管', account: 'root', password: PWD_A, isDefault: true },
        { label: '没填账号名', account: '', password: '' }
      ])
    },
    'p1'
  );
  const issues = envHealth([s]);
  eq(issues.map((i) => i.code), ['empty-password', 'empty-password']);
  eq(issues.map((i) => i.level), ['info', 'info']);
  eq(issues[0].text, '账号「admin」没设密码');
  eq(issues[1].text, '账号「viewer」没设密码');
  ok(!allIssueText(issues).includes('root'), '有密码的账号不该被点名');
  ok(!allIssueText(issues).includes(PWD_A), '密码明文泄漏');
});

checkFn('envHealth empty-secret-var：secret 值为空/空白 → 逐变量 warn，只带变量名、不带值', () => {
  const s = withData(
    {
      variables: JSON.stringify([
        { key: 'TOKEN', value: '', secret: true },
        { key: 'EMPTY_PLAIN', value: '', secret: false },
        { key: 'BLANK_SECRET', value: '   ', secret: true },
        { key: 'OK_SECRET', value: TOK_A, secret: true }
      ])
    },
    'v1'
  );
  const issues = envHealth([s]);
  eq(issues.map((i) => i.code), ['empty-secret-var', 'empty-secret-var']);
  eq(issues.map((i) => i.level), ['warn', 'warn']);
  // 按 key 排序：BLANK_SECRET 在 TOKEN 前
  ok(issues[0].text.includes('BLANK_SECRET') && issues[1].text.includes('TOKEN'), '应点名缺少值的密钥变量');
  const all = allIssueText(issues);
  ok(!all.includes('EMPTY_PLAIN'), '普通空变量不算密钥缺失');
  ok(!all.includes('OK_SECRET'), '有值的密钥不该报');
  ok(!all.includes(TOK_A), 'secret 明文泄漏');

  // 历史脏值 secret:"true" 也要认
  const dirty = withData({ variables: JSON.stringify([{ key: 'STR_TRUE', value: '', secret: 'true' }]) }, 'v2');
  eq(envHealth([dirty]).map((i) => i.code), ['empty-secret-var']);
  // secret 已是数组形状
  const asArr = withData(
    { variables: [{ key: 'ARR_TOKEN', value: '', secret: true }] },
    'v3'
  );
  eq(envHealth([asArr]).map((i) => i.code), ['empty-secret-var']);
});

checkFn('envHealth dup-base：根地址归一（忽略大小写与末尾斜杠）后相同 → 每个涉及站点一条 info', () => {
  const d1 = withData({ baseUrl: 'HTTPS://Dup.Example.com///' }, 'd1');
  const d2 = withData({ baseUrl: 'https://dup.example.com/' }, 'd2');
  const d3 = withData({ baseUrl: 'https://dup.example.com/other' }, 'd3'); // 路径不同不算重复
  const d4 = withData({ baseUrl: 'https://unique.example.com' }, 'd4');
  const issues = envHealth([d1, d2, d3, d4]);
  const dups = issues.filter((i) => i.code === 'dup-base');
  eq(dups.map((i) => i.siteId), ['d1', 'd2'], '涉及站点');
  dups.forEach((i) => {
    eq(i.level, 'info');
    ok(i.text.includes('https://dup.example.com'), '文案里带归一后的根地址');
    ok(i.text.includes('1 个站点'), '另外 1 个站点相同');
  });
  ok(!dups.some((i) => i.siteId === 'd3' || i.siteId === 'd4'), '不同根地址不该报重复');
});

checkFn('envHealth dup-base：三站同根地址 → 每站各一条；空 baseUrl 不参与分组；唯一站点不报', () => {
  const s1 = withData({ baseUrl: 'https://same.example.com' }, 't1');
  const s2 = withData({ baseUrl: 'https://SAME.example.com/' }, 't2');
  const s3 = withData({ baseUrl: 'https://same.example.com//' }, 't3');
  const dups = envHealth([s1, s2, s3]).filter((i) => i.code === 'dup-base');
  eq(dups.map((i) => i.siteId), ['t1', 't2', 't3']);
  ok(dups.every((i) => i.text.includes('2 个站点')));

  const e1 = withData({ baseUrl: '' }, 'e1');
  const e2 = withData({ baseUrl: '' }, 'e2');
  ok(!envHealth([e1, e2]).some((i) => i.code === 'dup-base'), '空根地址不该判重复');
  ok(!envHealth([goodSite('solo')]).some((i) => i.code === 'dup-base'));
});

checkFn('envHealth：输出顺序稳定——按 sites 顺序、同站按 code 固定顺序', () => {
  const m1 = {
    id: 'm1',
    data: {
      name: '多问题',
      url: 'ftp://x',
      baseUrl: 'Bad Base/',
      accounts: JSON.stringify([
        { label: '甲', account: 'u1', password: '' },
        { label: '乙', account: 'u2', password: '' }
      ]),
      variables: JSON.stringify([{ key: 'K', value: '', secret: true }])
    }
  };
  const m2 = {
    id: 'm2',
    data: {
      name: '另一个',
      url: 'ftp://y',
      baseUrl: 'bad base',
      accounts: '[]',
      variables: '[]'
    }
  };
  const issues = envHealth([m1, m2]);
  const m1Codes = ['bad-url', 'bad-url', 'no-default', 'empty-password', 'empty-password', 'empty-secret-var', 'dup-base'];
  const m2Codes = ['bad-url', 'bad-url', 'no-accounts', 'dup-base'];
  eq(issues.map((i) => i.code), m1Codes.concat(m2Codes), '整体顺序');
  eq(issues.map((i) => i.siteId), m1Codes.map(() => 'm1').concat(m2Codes.map(() => 'm2')), '按站点顺序');
  eq(envHealth([m1, m2]).map((i) => i.code + '@' + i.siteId), issues.map((i) => i.code + '@' + i.siteId), '重复调用结果稳定');
  ok(issues.every((i) => i.level === 'warn' || i.level === 'info'), 'level 只能是 warn/info');
  ok(issues.every((i) => typeof i.siteName === 'string' && typeof i.text === 'string'), '字段形状');
});

/* ============================================================
 * 6. envHealth：坏数据 / 不泄露
 * ============================================================ */
checkFn('envHealth：sites 非数组 / 元素是 null、数字、字符串、数组 → 不抛，返回数组', () => {
  for (const bad of [null, undefined, 'x', 42, {}, { length: 2 }]) {
    eq(envHealth(bad), [], 'sites=' + String(bad));
  }
  const issues = envHealth([null, undefined, 42, 'x', [], { id: 'd1', data: null }, { id: 'd2', data: 'oops' }, { id: 'd3', data: [1, 2] }, { data: {} }]);
  ok(Array.isArray(issues) && issues.length > 0, '应返回问题数组');
  ok(issues.every((i) => ['warn', 'info'].includes(i.level)), 'level 合法');
  ok(issues.every((i) => typeof i.siteId === 'string' && typeof i.siteName === 'string' && typeof i.code === 'string' && typeof i.text === 'string'), '每条字段类型');
  // {id:'d1', data:null} → 三件事：没 url、没 baseUrl、没账号
  eq(issues.filter((i) => i.siteId === 'd1').map((i) => i.code), ['missing-url', 'missing-base', 'no-accounts']);
  ok(issues.filter((i) => i.siteId === 'd1').every((i) => i.siteName === '（未命名站点）'));
  // 未知/缺 id 的坏站点 siteId 退化为空串
  ok(issues.filter((i) => i.siteId === '').length > 0);
});

checkFn('envHealth：账号/变量字段是坏数据（对象、数字、坏 JSON）→ 当空继续检查，不抛', () => {
  for (const bad of ['{bad', 'null', 'x', 123, { a: 1 }, ['not-object']]) {
    const s = withData({ accounts: bad, variables: bad }, 'bad1');
    let issues;
    try {
      issues = envHealth([s]);
    } catch (e) {
      throw new Error('坏数据抛异常：' + e.message);
    }
    ok(issues.some((i) => i.code === 'no-accounts'), '坏账号数据应报 no-accounts');
    ok(!issues.some((i) => i.code === 'empty-secret-var'), '坏变量数据不该报密钥缺失');
  }
  // 本身就不该抛的样例再各来一次
  for (const bad of [null, undefined, {}, [], 0, 'x']) {
    envHealth([bad, goodSite('g')]);
  }
});

checkFn('envHealth：任何 text 里都不出现账号密码明文或 secret 原值', () => {
  const s = withData(
    {
      accounts: JSON.stringify([
        { label: '管理员', account: 'admin', password: PWD_LEAK, isDefault: false },
        { label: '无密', account: 'qa', password: '' }
      ]),
      variables: JSON.stringify([
        { key: 'TOKEN', value: TOK_LEAK, secret: true },
        { key: 'BLANK_SECRET', value: '', secret: true },
        { key: 'PLAIN', value: 'plain-value-ok', secret: false }
      ])
    },
    'leak1'
  );
  const issues = envHealth([s, goodSite('g2')]);
  ok(issues.length >= 3, '样例应至少触发 no-default / empty-password / empty-secret-var');
  const all = allIssueText(issues);
  ok(!all.includes(PWD_LEAK), '账号密码明文出现在体检文案里');
  ok(!all.includes(TOK_LEAK), 'secret 原值出现在体检文案里');
  ok(!/password/i.test(all), '体检文案不该输出密码字段');
  ok(all.includes('BLANK_SECRET'), '缺失的密钥变量名应可见');
  ok(!all.includes('plain-value-ok'), '普通明文变量的值也不该被体检文案带出');
});

/* ============================================================
 * 7. 小工具：normalizeBase / connectTargetOf
 * ============================================================ */
checkFn('normalizeBase：去空白、转小写、去末尾所有斜杠；空值返回空串', () => {
  eq(normalizeBase('HTTPS://A.com///'), 'https://a.com');
  eq(normalizeBase('  https://A.com/Path/  '), 'https://a.com/path');
  eq(normalizeBase('https://a.com'), 'https://a.com');
  eq(normalizeBase(''), '');
  eq(normalizeBase(null), '');
  eq(normalizeBase(undefined), '');
  eq(normalizeBase('///'), '');
});

checkFn('connectTargetOf：baseUrl 优先、没填退回 url；只认能解析的 http(s)', () => {
  eq(connectTargetOf({ data: { baseUrl: 'https://api.example.com', url: 'https://web.example.com' } }), {
    url: 'https://api.example.com',
    ok: true,
    reason: ''
  });
  eq(connectTargetOf({ data: { baseUrl: '', url: 'https://web.example.com/admin' } }), {
    url: 'https://web.example.com/admin',
    ok: true,
    reason: ''
  });
  eq(connectTargetOf({ data: { baseUrl: '   ', url: ' http://web.example.com ' } }), {
    url: 'http://web.example.com',
    ok: true,
    reason: ''
  });
  eq(connectTargetOf({ data: { baseUrl: '', url: '' } }), { url: '', ok: false, reason: 'empty' });
  eq(connectTargetOf(null), { url: '', ok: false, reason: 'empty' });
  eq(connectTargetOf({ data: { baseUrl: 'ftp://x', url: 'https://web.example.com' } }), {
    url: 'ftp://x',
    ok: false,
    reason: 'bad-url'
  });
  eq(connectTargetOf({ data: { url: 'not a url' } }).ok, false);
  eq(connectTargetOf({ data: { url: 'https://' } }).reason, 'bad-url');
});

/* ============================================================
 * 8. 源码契约：shared/envCheck.js
 * ============================================================ */
check('shared/envCheck.js 文件存在', fs.existsSync(path.join(ROOT, 'shared/envCheck.js')));
const sharedSrc = read('shared/envCheck.js');

checkFn('shared/envCheck.js：只 require ./envResolve.js，不碰 electron / fs / http / 存储 / 网络', () => {
  const reqs = [...sharedSrc.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]);
  eq(reqs, ['./envResolve.js'], 'require 列表');
  if (/\b(?:fetch|XMLHttpRequest|WebSocket|localStorage|sessionStorage|indexedDB|ipcRenderer|writeFile|readFileSync|console\.)\s*[.(]/.test(sharedSrc)) {
    throw new Error('shared/envCheck.js 里出现了联网 / 存储 / IPC / 日志调用');
  }
});

check('shared/envCheck.js 导出 diffSites / envHealth / normalizeBase / connectTargetOf', () => {
  const m = sharedSrc.match(/module\.exports\s*=\s*\{([\s\S]*?)\};/);
  const body = m ? m[1] : '';
  return ['diffSites', 'envHealth', 'normalizeBase', 'connectTargetOf'].every((n) => new RegExp('\\b' + n + '\\b').test(body));
});

/* ============================================================
 * 9. 源码契约：EnvCompareButton.tsx
 * ============================================================ */
const compPath = 'src/components/EnvCompareButton.tsx';
check('src/components/EnvCompareButton.tsx 文件存在', fs.existsSync(path.join(ROOT, compPath)));
const compRaw = read(compPath);

/** 去掉 // 与 /* *\/ 注释（尊重字符串字面量，避免把 'https://' 当注释） */
function stripComments(src) {
  let out = '';
  let i = 0;
  let q = '';
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (q) {
      out += c;
      if (c === '\\') {
        if (i + 1 < src.length) {
          out += src[i + 1];
          i += 2;
          continue;
        }
      } else if (c === q) q = '';
      i += 1;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      q = c;
      out += c;
      i += 1;
      continue;
    }
    if (c === '/' && n === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && n === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/** 取某个函数名（const xxx = ... 或 function xxx）的花括号体范围，跳过字符串里的括号 */
function functionBodyRange(code, name) {
  const re = new RegExp('(?:const|let|var)\\s+' + name + '\\s*=|function\\s+' + name + '\\s*\\(');
  const m = re.exec(code);
  if (!m) return null;
  const open = code.indexOf('{', m.index);
  if (open < 0) return null;
  let depth = 0;
  let q = '';
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (q) {
      if (c === '\\') {
        i += 1;
        continue;
      }
      if (c === q) q = '';
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      q = c;
      continue;
    }
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return { start: m.index, open, end: i + 1, body: code.slice(open, i + 1) };
    }
  }
  return null;
}

/** 取所有 `fnName(...)` 调用括号里的原文（括号配对，尊重字符串） */
function extractCallArgs(code, fnName) {
  const out = [];
  const re = new RegExp('\\b' + fnName + '\\s*\\(', 'g');
  let m;
  while ((m = re.exec(code))) {
    let i = re.lastIndex;
    let depth = 1;
    let start = i;
    let q = '';
    for (; i < code.length; i++) {
      const c = code[i];
      if (q) {
        if (c === '\\') {
          i += 1;
          continue;
        }
        if (c === q) q = '';
        continue;
      }
      if (c === "'" || c === '"' || c === '`') {
        q = c;
        continue;
      }
      if (c === '(') depth += 1;
      else if (c === ')') {
        depth -= 1;
        if (depth === 0) {
          out.push(code.slice(start, i));
          break;
        }
      }
    }
  }
  return out;
}

const comp = stripComments(compRaw);

check('组件：默认导出 EnvCompareButton，props 可空（onOpenRecord 可选）', () => {
  return (
    /export\s+default\s+function\s+EnvCompareButton\s*\(/.test(comp) &&
    /onOpenRecord\?:/.test(comp) &&
    /Props\s*=\s*\{\}/.test(comp)
  );
});

const antdImport = (comp.match(/import\s*\{([^}]*)\}\s*from\s*'antd'/) || [])[1] || '';
check('组件：antd 引入 Button / Modal / Segmented / Select（开关 Switch / 提示 Alert / 空态 Empty / Spin）', () => {
  return ['Button', 'Modal', 'Segmented', 'Select', 'Switch', 'Alert', 'Empty', 'Spin'].every((n) =>
    new RegExp('\\b' + n + '\\b').test(antdImport)
  );
});

const iconImport = (comp.match(/import\s*\{([^}]*)\}\s*from\s*'@ant-design\/icons'/) || [])[1] || '';
check('组件：图标来自 @ant-design/icons，入口按钮用已有的 SwapOutlined', () => {
  return /\bSwapOutlined\b/.test(iconImport) && /icon=\{<SwapOutlined\s*\/>\}/.test(comp) && /<Button[\s\S]{0,160}SwapOutlined/.test(comp);
});

check('组件：入口按钮文案「环境对比 / 体检」+ title 写清用途（对比 / 体检 / 手动发请求）', () => {
  return comp.includes('环境对比 / 体检') && /title="[^"]*对比[^"]*体检[^"]*手动[^"]*请求[^"]*"/.test(comp);
});

check('组件：Modal 宽走 DIALOG_W.xl（或 lg），没有写死裸数字宽度', () => {
  return /<Modal[\s\S]{0,300}width=\{DIALOG_W\.(?:xl|lg)\}/.test(comp) && !/width=\{\d+\}/.test(comp);
});

check('组件：顶部 Segmented 两个页签「环境对比」「环境体检」', () => {
  return /<Segmented/.test(comp) && comp.includes("label: '环境对比'") && comp.includes("label: '环境体检'");
});

check('组件：文案齐全（空态 / 单站点提示 / 汇总 / 只看差异 / 静态结论 / 手动连通说明）', () => {
  const need = [
    '还没有网站记录',
    '至少要有两个环境才能对比',
    '个字段不同',
    '两边一致',
    '只看差异',
    '没发现静态问题 ✓',
    '检测连通',
    '连通检测是你手点的一次请求，不会自动发',
    '最近改密时间',
    '上次验证结果',
    '连不上：',
    '读取网站记录失败',
    'HTTP '
  ];
  const miss = need.filter((t) => !comp.includes(t));
  return miss.length === 0 ? true : miss.join(' | ');
});

check('组件：调用 shared/envCheck 的 diffSites / envHealth / connectTargetOf / siteFieldsOf（不自己另算一套）', () => {
  const m = comp.match(/import\s*\{([^}]*)\}\s*from\s*'\.\.\/\.\.\/shared\/envCheck'/);
  const names = m ? m[1] : '';
  return ['diffSites', 'envHealth', 'connectTargetOf', 'siteFieldsOf'].every((n) => new RegExp('\\b' + n + '\\b').test(names)) && /diffSites\(siteA,\s*siteB\)/.test(comp) && /envHealth\(sites\)/.test(comp);
});

check('组件：只读本地记录——api.records(\'sites\') 只调用一次，且位于 useEffect 里（打开时加载）', () => {
  const effects = extractCallArgs(comp, 'useEffect');
  const occurrences = comp.match(/api\.records\(/g) || [];
  return (
    occurrences.length === 1 &&
    /api\.records\('sites'\)/.test(comp) &&
    effects.length === 2 &&
    effects.filter((e) => e.includes("api.records('sites')")).length === 1
  );
});

check('组件：useEffect 回调里没有任何 sendApi / checkConnect / fn( 调用（不自动发网络请求）', () => {
  const effects = extractCallArgs(comp, 'useEffect');
  if (effects.length < 1) return false;
  return effects.every((e) => !/sendApi|checkConnect|\bfn\s*\(/.test(e));
});

check('组件：没有 fetch / XMLHttpRequest / axios / WebSocket 等旁路网络调用', () => {
  return !/\bfetch\s*\(|XMLHttpRequest|axios|EventSource|WebSocket/.test(comp);
});

checkFn('组件：sendApi 只在 checkConnect 里取一次函数引用，且只被「检测连通」按钮的 onClick 触发', () => {
  const refs = comp.match(/\.sendApi\b/g) || [];
  eq(refs.length, 1, '.sendApi 引用次数');
  const range = functionBodyRange(comp, 'checkConnect');
  ok(range, '找不到 checkConnect 函数');
  const idx = comp.indexOf('.sendApi');
  ok(idx >= range.start && idx < range.end, '.sendApi 出现在 checkConnect 之外');
  ok(/const\s+fn\s*=\s*\(api as any\)\.sendApi/.test(range.body), '应从 api 取 sendApi 函数引用');
  ok(/typeof\s+fn\s*!==\s*'function'/.test(range.body), '缺少 mock / 旧主进程没有 sendApi 的兜底');
  ok(/await\s+fn\(\{\s*method:\s*'GET',\s*url:\s*target\s*\}\)/.test(range.body), '应只发一次 GET { method, url }');
  ok(/raw\.ok\s*===\s*true/.test(range.body) && /raw\.status/.test(range.body) && /raw\.durationMs/.test(range.body), '成功分支读 status / durationMs');
  ok(range.body.includes('连不上：'), '失败分支要有「连不上：」文案');
  ok(range.body.includes('catch'), '必须有 catch 兜底');
  // 调用点：全文件只有一处 checkConnect(，且就是按钮 onClick
  const calls = comp.match(/\bcheckConnect\s*\(/g) || [];
  eq(calls.length, 1, 'checkConnect 调用次数');
  ok(/onClick=\{\(\)\s*=>\s*checkConnect\(key,\s*target\.url\)\}/.test(comp), 'checkConnect 必须绑在按钮 onClick 上');
  // fn( 只调用一次且在 checkConnect 内
  const fnCalls = comp.match(/\bfn\s*\(/g) || [];
  eq(fnCalls.length, 1, 'fn( 调用次数');
  ok(comp.indexOf('fn({') > range.start && comp.indexOf('fn({') < range.end, 'fn( 只能在 checkConnect 内');
  // useEffect 最多两个（读 sites + 同步选择），没有第三个用来偷偷发请求
  eq(extractCallArgs(comp, 'useEffect').length, 2, 'useEffect 个数');
});

check('组件：连通按钮按站点渲染、loading/disabled 跟状态走（无地址禁用 + 文案提示）', () => {
  return (
    /sites\.map\(/.test(comp) &&
    /disabled=\{!target\.ok\}/.test(comp) &&
    /loading=\{!!st && st\.phase === 'loading'\}/.test(comp) &&
    /先填根地址或访问地址/.test(comp) &&
    /正在请求…/.test(comp) &&
    /role="status"/.test(comp)
  );
});

check('组件：结果只存组件 state（checks 用 useState；不写库 / 不落盘 / 不 localStorage）', () => {
  return (
    /const \[checks,\s*setChecks\]\s*=\s*useState/.test(comp) &&
    !/saveRecord|saveSettings|localStorage|sessionStorage|indexedDB|writeFile/.test(comp) &&
    !/api\.(?!records|copy|openUrl)[a-zA-Z]+\(/.test(comp)
  );
});

check('组件：没有硬编码颜色（无 hex / rgb / rgba / hsl 内联色）', () => {
  return !/#[0-9a-fA-F]{3,8}\b/.test(comp) && !/\b(?:rgba?|hsla?)\s*\(/.test(comp) && !/style=\{\{/.test(comp);
});

/* ============================================================
 * 10. 源码契约：src/styles/11-envcheck.css
 * ============================================================ */
const cssPath = 'src/styles/11-envcheck.css';
check('src/styles/11-envcheck.css 文件存在', fs.existsSync(path.join(ROOT, cssPath)));
const cssRaw = read(cssPath);
const css = cssRaw.replace(/\/\*[\s\S]*?\*\//g, '');

check('样式：不是占位符，含足够多的 .envck- 类（root / 下拉 / 对比表 / 体检卡片 / 连通结果）', () => {
  const classes = css.match(/\.envck-[a-z0-9-]+/g) || [];
  const need = ['.envck-root', '.envck-opt', '.envck-envtag', '.envck-diff-table', '.envck-health', '.envck-site', '.envck-level-warn', '.envck-level-info', '.envck-check-result'];
  return classes.length >= 20 && need.every((c) => css.includes(c));
});

check('样式：没有 hex 颜色硬编码', () => !/#[0-9a-fA-F]{3,8}\b/.test(css));

check('样式：没有 rgb()/rgba()/hsl()/hsla() 硬编码', () => !/\b(?:rgba?|hsla?)\s*\(/.test(css));

check('样式：没有 11.5px', () => !/11\.5px/.test(css));

check('样式：不用命名色（white/black/red/blue/green/gray/…/transparent）', () => {
  return !/(?:^|[;{]\s*)(?:color|background(?:-color)?|border(?:-[a-z]+)?(?:-color)?)\s*:\s*[^;{}]*\b(?:white|black|red|blue|green|gray|grey|yellow|orange|purple|pink|transparent)\b/i.test(css);
});

checkFn('样式：所有规则都限在 .envck- 作用域（没有全局规则、没有裸 .ant-* 覆盖）', () => {
  const bare = [];
  for (const chunk of css.split('}')) {
    const i = chunk.indexOf('{');
    if (i < 0) continue;
    const selText = chunk.slice(0, i).trim();
    if (!selText) continue;
    // 去掉上一条规则的声明残片：只取最后一个 } 或 ; 之后的部分
    const sel = selText.slice(Math.max(selText.lastIndexOf('}'), selText.lastIndexOf(';')) + 1).trim();
    for (const one of sel.split(',')) {
      const s = one.trim();
      if (!s || s.startsWith('@')) continue;
      if (s.indexOf('.envck-') < 0) bare.push(s);
    }
  }
  eq(bare, [], '发现没限定在 .envck- 的规则');
  ok(!/[{},]\s*\.ant-/.test(css), '发现以 .ant- 开头的全局选择器');
  // 确实用到了 antd Select 宽度修正：.ant- 只能跟在 .envck- 后代后面
  ok(/\.envck-[a-z0-9-]+\s+\.ant-select\b/.test(css), '应只在 .envck- 作用域内修正 Select 宽度');
});

checkFn('样式：引用的每个 var(--…) token 都在 01-tokens.css 里有定义', () => {
  const tokensCss = read('src/styles/01-tokens.css');
  const used = [...new Set([...css.matchAll(/var\(--([a-z0-9-]+)/g)].map((m) => m[1]))];
  ok(used.length >= 15, 'token 用量太少：' + used.length);
  const missing = used.filter((n) => !new RegExp('--' + n + '\\s*:').test(tokensCss));
  eq(missing, [], '未定义的 token');
});

check('样式：关键语义 token 用在正确位置（不同行 --primary-soft/--primary，warn 用 --warning 系，info 用 muted，成功用 --success-text）', () => {
  return (
    /tr\.is-diff td\s*\{[^}]*background:\s*var\(--primary-soft\)/.test(css) &&
    /tr\.is-diff td:first-child\s*\{[^}]*var\(--primary\)/.test(css) &&
    /\.envck-level-warn\s*\{[^}]*var\(--warning-soft\)[^}]*var\(--warning\)/.test(css) &&
    /\.envck-level-info\s*\{[^}]*var\(--muted\)/.test(css) &&
    /\.envck-check-result\.is-ok\s*\{[^}]*var\(--success-text\)/.test(css) &&
    /\.envck-check-result\.is-fail\s*\{[^}]*var\(--danger-text\)/.test(css) &&
    /\.envck-cell-text\s*\{[^}]*white-space:\s*pre-wrap/.test(css) &&
    /overflow-wrap:\s*anywhere/.test(css)
  );
});

/* ============================================================
 * 汇总
 * ============================================================ */
const failed = results.filter((r) => !r.ok);
console.log('===== 环境对比 + 环境体检 测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed, 0 skipped`);
process.exit(failed.length ? 1 : 0);
