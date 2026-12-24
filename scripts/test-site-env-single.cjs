'use strict';
/**
 * test-site-env-single.cjs —— 网站管理：环境标签改单选 + 首列「环境标签 + 名称」
 *
 * 守五块：
 *   1. 集合定义：sites.env 是 select（默认 test），不再单独占 listFields 一列，
 *      但 filterField 仍是 env（右栏「环境」筛选照旧可用）；
 *   2. 迁移 v13：旧数组取第一个非空值、空数组归一空串、字符串不动、幂等；
 *   3. 写入端：OpenAPI 导入 / 示例数据 / 预览 mock 都写字符串；
 *   4. 表单与详情：旧数组兜底取第一个非空值，不把数组塞进单选控件；
 *   5. 首列渲染：sites 在名称前渲染环境 Tag（复用 api-method-tag 样式），
 *      接口记录的方法标签逻辑不受影响。
 *
 * 跑法：node scripts/test-site-env-single.cjs（unit 档：不联网、不碰真实数据）
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra === undefined ? null : extra) });

const { COLLECTIONS, ENV_OPTIONS } = require('../shared/collections');
const migrations = require('../electron/migrations');
const { sampleValue, buildTemplateRecord } = require('../shared/importTemplate');
const { DEMO_RECORDS } = require('../electron/demo');

/* ============================================================
 * 1. 集合定义
 * ============================================================ */
const sites = COLLECTIONS.find((c) => c.key === 'sites');
const envField = sites && sites.fields.find((f) => f.key === 'env');
check('sites 集合存在', !!sites);
check('sites.env 是单选 select', envField && envField.type === 'select', envField);
check('sites.env 默认值是字符串 test', envField && envField.default === 'test', envField && envField.default);
check('sites.env 仍走运行时选项 opt.env', envField && envField.optionsKey === 'env', envField && envField.optionsKey);
check('sites.listFields 不再包含 env（不单独占一列）', sites && !sites.listFields.includes('env'), sites && sites.listFields);
check('sites.listFields 仍保留 accounts', sites && sites.listFields.includes('accounts'), sites && sites.listFields);
check('sites.filterField 仍是 env（按环境筛选保留）', sites && sites.filterField === 'env', sites && sites.filterField);
check(
  'ENV_OPTIONS 仍是四档（test/staging/prod/other）',
  Array.isArray(ENV_OPTIONS) &&
    ENV_OPTIONS.length === 4 &&
    ['test', 'staging', 'prod', 'other'].every((v) => ENV_OPTIONS.some((o) => o.value === v)),
  ENV_OPTIONS
);
check(
  'ENV_OPTIONS 每项都有 label 和 color（首列 Tag 直接用）',
  Array.isArray(ENV_OPTIONS) && ENV_OPTIONS.every((o) => !!o.label && !!o.color),
  ENV_OPTIONS
);

/* ============================================================
 * 2. 迁移 v13
 * ============================================================ */
const v13 = migrations.MIGRATIONS.find((m) => m.to === 13);
check('迁移链里有 v13', !!v13, migrations.MIGRATIONS.map((m) => m.to));
check('v13 的 note 说清是环境标签单选', !!v13 && /环境标签/.test(String(v13.note || '')) && /单选/.test(String(v13.note || '')), v13 && v13.note);
check('SCHEMA_VERSION 与迁移链末位一致且为 13', migrations.SCHEMA_VERSION === 13 && migrations.MIGRATIONS[migrations.MIGRATIONS.length - 1].to === 13, {
  version: migrations.SCHEMA_VERSION,
  last: migrations.MIGRATIONS[migrations.MIGRATIONS.length - 1].to
});
check('v4 历史迁移仍在（旧库先转数组再收敛）', migrations.MIGRATIONS.some((m) => m.to === 4));

function runV13(records) {
  const writes = [];
  const calls = [];
  const api = {
    records(coll) {
      calls.push(coll);
      return coll === 'sites' ? records : [];
    },
    write(rec) {
      writes.push(rec);
    }
  };
  v13.run(api);
  return { writes, calls };
}

const oldRecords = [
  { id: 's1', data: { name: '多选取第一个', env: ['test', 'staging'] } },
  { id: 's2', data: { name: '跳过空值', env: ['', 'prod'] } },
  { id: 's3', data: { name: '空数组', env: [] } },
  { id: 's4', data: { name: '去空格', env: ['  ', ' other '] } },
  { id: 's5', data: { name: '已是字符串', env: 'staging' } },
  { id: 's6', data: { name: '没有 env 字段' } },
  { id: 's7', data: { name: '全是空值', env: ['', null, '  '] } }
];
const firstRun = runV13(oldRecords);
check('v13 只扫 sites 集合', firstRun.calls.length === 1 && firstRun.calls[0] === 'sites', firstRun.calls);
check('v13 多选取第一个非空值', oldRecords[0].data.env === 'test', oldRecords[0].data.env);
check('v13 跳过空字符串取下一个', oldRecords[1].data.env === 'prod', oldRecords[1].data.env);
check('v13 空数组归一为空字符串', oldRecords[2].data.env === '', oldRecords[2].data.env);
check('v13 取到的值去掉首尾空格', oldRecords[3].data.env === 'other', oldRecords[3].data.env);
check('v13 已是字符串的记录不动', oldRecords[4].data.env === 'staging', oldRecords[4].data.env);
check('v13 没有 env 字段的记录不凭空补', !Object.prototype.hasOwnProperty.call(oldRecords[5].data, 'env'), oldRecords[5].data);
check('v13 全是空值归一为空字符串', oldRecords[6].data.env === '', oldRecords[6].data.env);
check('v13 只写被改动的 5 条', firstRun.writes.length === 5, firstRun.writes.map((r) => r.id));
check('v13 不写字符串/无 env 的记录', !firstRun.writes.some((r) => r.id === 's5' || r.id === 's6'), firstRun.writes.map((r) => r.id));
const secondRun = runV13(oldRecords);
check('v13 幂等：第二次跑不再写', secondRun.writes.length === 0, secondRun.writes.length);
check('v13 幂等：值保持不变', oldRecords[0].data.env === 'test' && oldRecords[1].data.env === 'prod' && oldRecords[2].data.env === '', oldRecords.map((r) => r.data.env));

/* ============================================================
 * 3. 写入端：导入模板 / 示例数据 / OpenAPI / mock
 * ============================================================ */
check('导入模板 sites.env 给字符串 test', sampleValue(envField) === 'test', sampleValue(envField));
const tpl = buildTemplateRecord('sites');
check('导入模板整条记录的 env 是字符串', tpl && tpl.data && tpl.data.env === 'test', tpl && tpl.data && tpl.data.env);

const demoSites = DEMO_RECORDS.filter((r) => r.collection === 'sites');
check('示例数据有 2 条站点', demoSites.length === 2, demoSites.length);
check('示例数据 env 全是字符串', demoSites.every((r) => typeof r.data.env === 'string'), demoSites.map((r) => r.data.env));
check('示例数据 env 值分别是 test / staging', demoSites[0].data.env === 'test' && demoSites[1].data.env === 'staging', demoSites.map((r) => r.data.env));
check('示例数据说明改成「只属于一个环境」', /只属于一个环境/.test(String(demoSites[1].data.note || '')), demoSites[1].data.note);

const ipcEnv = read('electron/ipc/ipc-env.js');
check('OpenAPI 导入写 env 字符串（env: it.env）', /env:\s*it\.env\b/.test(ipcEnv));
check('OpenAPI 导入不再写 env 数组（env: [it.env]）', !/env:\s*\[it\.env\]/.test(ipcEnv));

const mockSrc = read('src/mockApi.ts');
check('mock 种子 sites.env 是字符串（不再有 env: [\'...\']）', !/env:\s*\[\s*'/.test(mockSrc.slice(0, mockSrc.indexOf('function seedData'))), 'seed 区域仍有 env 数组');
check('mock seedData 对旧数组取第一个非空值', /Array\.isArray\(d\.env\)/.test(mockSrc) && /d\.env\.find\(/.test(mockSrc));
check('mock sitesCreateFromServers 写 env 字符串', /data:\s*\{\s*name,\s*url:\s*baseUrl,\s*baseUrl,\s*env,\s*variables:\s*'\[\]'\s*\}/.test(mockSrc));

/* ============================================================
 * 4. 表单 / 详情：旧数组兜底
 * ============================================================ */
const formSrc = read('src/components/RecordForm.tsx');
check('RecordForm 单选分支识别旧数组', /f\.type === 'select' && Array\.isArray\(raw\)/.test(formSrc));
check('RecordForm 旧数组取第一个非空值', /const first = raw\.find\(/.test(formSrc) && /init\[f\.key\] = first === undefined \? '' : String\(first\)\.trim\(\);/.test(formSrc));
check('RecordForm 多选分支仍保留（accounts 等不受影响）', /f\.type === 'multiselect'/.test(formSrc) && /f\.type === 'accounts'/.test(formSrc));

const detailSrc = read('src/components/RecordDetail.tsx');
check('RecordDetail select 分支兼容旧数组', /case 'select': \{[\s\S]*?Array\.isArray\(raw\)[\s\S]*?raw\.find\(/.test(detailSrc));
check('RecordDetail select 空值显示破折号', /if \(val === undefined \|\| val === null \|\| val === ''\) return <span className="muted">—<\/span>;/.test(detailSrc));
check('RecordDetail select 未知值转字符串再渲染', /String\(val\)/.test(detailSrc));

/* ============================================================
 * 5. 首列渲染与筛选
 * ============================================================ */
const pageSrc = read('src/components/CollectionPage.tsx');
check('CollectionPage 只对 sites 启用首列环境标签', /const titleEnvField = conf\.key === 'sites' \?/.test(pageSrc));
  check('首列环境标签复用 api-method-tag 样式', /className="api-method-tag site-env-badge"/.test(pageSrc));
check('首列环境标签颜色/文案取 fieldOptions', /fieldOptions\(titleEnvField, opts\)\.find\(/.test(pageSrc) && /envOpt \? envOpt\.label : String\(envVal\)/.test(pageSrc));
check('首列环境标签兼容旧数组（取第一个非空值）', /Array\.isArray\(rawEnv\)[\s\S]*?rawEnv\.find\(/.test(pageSrc));
const titleStart = pageSrc.indexOf('const titleEnvField');
const titleBlock = pageSrc.slice(titleStart, pageSrc.indexOf('const split = conf.layout', titleStart));
  check('环境标签渲染在名称之前', titleBlock.indexOf('site-env-badge') >= 0 && titleBlock.indexOf('site-env-badge') < titleBlock.indexOf('rowTipOf(conf.key, r.data)'));
check('接口记录的方法标签逻辑未动', /const meta = hasApiMethod \? apiCellMeta\(r\) : null;/.test(pageSrc) && /meta\.method/.test(pageSrc));
check('筛选仍由 filterField 驱动（sites 的 env 维度保留）', /if \(conf\.filterField\)/.test(pageSrc) && /pushFieldDim\(conf\.filterField/.test(pageSrc));
check(
  '筛选匹配同时兼容字符串与数组',
  /Array\.isArray\(v\) \? v\.indexOf\(val\) >= 0 : String\(v === undefined \|\| v === null \? '' : v\) === val/.test(pageSrc)
);

/* ============================================================
 * 报告
 * ============================================================ */
const passed = results.filter((r) => r.ok).length;
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.ok ? '' : '  -> ' + r.extra));
console.log('\n' + passed + '/' + results.length + ' passed');
process.exit(passed === results.length ? 0 : 1);
