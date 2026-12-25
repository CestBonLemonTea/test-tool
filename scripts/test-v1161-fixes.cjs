/*
 * v1.16.1 回归套件：用户实测反馈的两处修补
 *
 *   ① 缺陷台账的详情 / 编辑与原型差太多 → 新增专属弹窗 BugLedger.tsx（BugFormModal / BugDetailModal），
 *      CollectionPage 对 bugs 走专属弹窗、其它集合仍走通用 RecordDetail / RecordForm；
 *   ② 快捷窗跳转后侧边栏分组不高亮 → Sidebar 监听路由变化，把分组切到当前路由所在组。
 *
 * 本套件是源码契约 + 数据口径对账（渲染与交互另由浏览器预览走查、scripts/test-gui-smoke.cjs 兜底）。
 * 零依赖：node:assert + 手写 check，末行打印 `X passed, Y failed, 0 skipped`。
 * 跑法：node scripts/test-v1161-fixes.cjs
 */
'use strict';
const fs = require('fs');
const path = require('path');

const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : String(extra == null ? '' : extra) });

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const { COLLECTIONS } = require('../shared/collections.js');
const bugsConf = COLLECTIONS.find((c) => c.key === 'bugs');

const ledger = read('src/components/BugLedger.tsx');
const page = read('src/components/CollectionPage.tsx');
const sidebar = read('src/components/Sidebar.tsx');
const bugsCss = read('src/styles/08-bugs.css');
const allCss = read('src/styles.css');

/* ============================================================
 * 1. 专属弹窗存在 / 接对了
 * ============================================================ */
check('存在专属组件 BugLedger.tsx（BugFormModal + BugDetailModal）', /export function BugFormModal/.test(ledger) && /export function BugDetailModal/.test(ledger));
check('CollectionPage import 了 BugDetailModal / BugFormModal', /import\s*\{\s*BugDetailModal,\s*BugFormModal\s*\}\s*from\s*'\.\/BugLedger'/.test(page));
check('CollectionPage 对 bugs 渲染专属详情弹窗，其它集合继续走通用 RecordDetail', /conf\.key === 'bugs' \? \([\s\S]{0,620}<BugDetailModal[\s\S]{0,420}\) : \([\s\S]{0,80}<RecordDetail \{\.\.\.detailProps\} window \/>/.test(page));
check('CollectionPage 对 bugs 渲染专属编辑弹窗，其它集合继续走通用 RecordForm', /conf\.key === 'bugs' \? \([\s\S]{0,820}<BugFormModal[\s\S]{0,1400}\) : \([\s\S]{0,140}<RecordForm/.test(page));
check('BugFormModal 用 DIALOG_W.xl（860）+ 专属 className（bugmodal bugmodal-form），遵守全站四档宽度', ledger.includes('width={DIALOG_W.xl}') && ledger.includes('className="bugmodal bugmodal-form"'));
check('BugDetailModal 用 DIALOG_W.xl（860）+ 专属 className（bugmodal bugmodal-detail）', ledger.includes('width={DIALOG_W.xl}') && ledger.includes('className="bugmodal bugmodal-detail"'));

/* ============================================================
 * 2. 字段口径（枚举 / 默认值 / 下一步状态）以 collections.js 为准
 * ============================================================ */
const sevField = bugsConf.fields.find((f) => f.key === 'severity');
const statusField = bugsConf.fields.find((f) => f.key === 'status');
const sevVals = (sevField.options || []).map((o) => (typeof o === 'string' ? o : o.value));
const statusVals = (statusField.options || []).map((o) => (typeof o === 'string' ? o : o.value));
check('严重级 5 档与 collections.js 完全一致：致命 / 严重 / 一般 / 轻微 / 建议', JSON.stringify(sevVals) === JSON.stringify(['致命', '严重', '一般', '轻微', '建议']), JSON.stringify(sevVals));
check('状态 5 档与 collections.js 完全一致', JSON.stringify(statusVals) === JSON.stringify(['待处理', '处理中', '已修待验', '已关闭', '不修']), JSON.stringify(statusVals));
check('BugLedger 的 BUG_SEVERITIES / BUG_STATUSES 常量与字段选项对得上', ledger.includes("export const BUG_SEVERITIES = ['致命', '严重', '一般', '轻微', '建议'];") && ledger.includes("export const BUG_STATUSES = ['待处理', '处理中', '已修待验', '已关闭', '不修'];"));
check('默认严重级 / 状态从字段定义读（不在页面里另抄一份枚举）', /defaultSev = String\(sevDef\.default \|\| '一般'\)/.test(ledger) && /defaultStatus = String\(statusDef\.default \|\| '待处理'\)/.test(ledger));
const nextBlock = (ledger.match(/export const NEXT_STATUS[^;]*;/) || [''])[0];
check('详情「标记为下一状态」只走三步顺向：待处理→处理中→已修待验→已关闭', /待处理: '处理中'/.test(nextBlock) && /处理中: '已修待验'/.test(nextBlock) && /已修待验: '已关闭'/.test(nextBlock) && !/已关闭: '/.test(nextBlock) && !/不修: '/.test(nextBlock));

/* ============================================================
 * 3. 编辑页版式对齐原型（不是通用表单的垂直堆叠）
 * ============================================================ */
check('编辑弹窗：标题 / 严重级 / 状态先用胶囊（.bug-pill，aria-pressed）', ledger.includes('className={\'bug-pill\' + (data[key] === s ? \' is-on\' : \'\')}') && ledger.includes('aria-pressed={data[key] === s}'));
check('编辑弹窗：两排胶囊在 .bugform-row2 内（严重级 + 状态）', /className="bugform-row2"[\s\S]{0,520}严重级[\s\S]{0,380}状态/.test(ledger));
check('编辑弹窗：三个关联下拉 siteId/apiRef/runRef 各一个 Select，带空值占位与清空', ledger.includes("['siteId', 'sites']") && ledger.includes("['apiRef', 'apis']") && ledger.includes("['runRef', 'runs']") && (ledger.match(/<Select\b/g) || []).length >= 3);
check('编辑弹窗：三栏文本行 = 关联用例 + 发现日期（DatePicker，YYYY-MM-DD）+ 修复版本', ledger.includes('id="bugf-case"') && ledger.includes('id="bugf-found"') && ledger.includes('format="YYYY-MM-DD"') && ledger.includes('id="bugf-fixed"'));
check('编辑弹窗：步骤表复用 StepsTableEditor，保存前 normalizeSteps', /<StepsTableEditor\b/.test(ledger) && /steps: normalizeSteps\(data\.steps\)/.test(ledger));
check('编辑弹窗：步骤区 label 只有「复现步骤与预期」，没有括注 / 说明文案', ledger.includes('>复现步骤与预期</div>') && !/复现步骤与预期[（(]/.test(ledger) && !/行号自动|开发问|若你想|自动新增一行/.test(ledger));
check('编辑弹窗：底部左侧「删除」（仅编辑态 Popconfirm）、右侧「取消 / 保存」', ledger.includes('className="bugform-del"') && ledger.includes('className="bugform-foot-gap"') && ledger.includes('loading={saving} onClick={save}'));
check('编辑弹窗：标签用 mode="tags" + ★ 收藏按钮', ledger.includes('mode="tags"') && ledger.includes('aria-pressed={favorite}'));
check('保存走 api.saveRecord({ collection: \'bugs\', id, data, tags, favorite })，步骤经清理', /api\.saveRecord\(\{[\s\S]{0,140}collection: 'bugs'[\s\S]{0,120}tags: tagArr[\s\S]{0,40}favorite/.test(ledger));

/* ============================================================
 * 4. 详情页版式对齐原型
 * ============================================================ */
check('详情头部：标题 + 严重级胶囊 + 状态胶囊 + 自定义关闭按钮', /bugdetail-head[\s\S]{0,380}bugdetail-title[\s\S]{0,260}<ToneChip text=\{severity\}/.test(ledger) && /<ToneChip text=\{status\}/.test(ledger) && ledger.includes('className="bugmodal-x"'));
check('详情信息栅格：发现环境 / 关联接口 / 关联执行 / 发现日期 / 关联用例 / 修复版本', ['发现环境', '关联接口', '关联执行', '发现日期', '关联用例', '修复版本'].every((t) => ledger.includes("'" + t + "'")) && ledger.includes('className="bugdetail-meta"'));
check('详情空值显示「—」（bugShow 不把 placeholder 当内容）', /export function bugShow\(v: any\): string \{[\s\S]{0,200}return s \|\| '—';/.test(ledger) && ledger.includes("['发现日期', bugShow(data.foundAt)]") && ledger.includes("['关联用例', bugShow(data.caseRef)]") && ledger.includes("['修复版本', bugShow(data.fixedIn)]"));
check('详情：步骤只读表 # | 步骤 | 预期结果（stepsToRows 过滤空行），无步骤给空态', ledger.includes('className="bugdetail-steps jmx-table"') && /stepsToRows\(data\.steps\)\.filter/.test(ledger) && ledger.includes('还没有写复现步骤'));
check('详情底栏：删除（Popconfirm）| 编辑 | 标记为「下一状态」主按钮', ledger.includes('className="bugdetail-del"') && ledger.includes('onClick={onEdit}') && ledger.includes('标记为「{next}」'));
check('详情快进状态：只改 status，以当前 data 打底（不丢步骤 / 备注 / 未知键）', /Object\.assign\(\{\}, data, \{ status: next \}\)/.test(ledger) && /toast\('已标记为「' \+ next \+ '」'\)/.test(ledger));
check('详情：状态 / 编辑保存后 onRecordUpdated 回写（父级刷新详情与列表）', /if \(onRecordUpdated\) onRecordUpdated\(saved\)/.test(ledger));

/* ============================================================
 * 5. 样式：专属弹窗类进了片段，也进了聚合文件
 * ============================================================ */
for (const cls of ['.bugmodal .ant-modal-content', '.bugmodal .ant-modal-body', '.bugform-head', '.bugform-title', '.bugform-row2', '.bugform-grid3', '.bugform-pills', '.bug-pill.is-on', '.bugform-foot', '.bugdetail-head', '.bugdetail-meta', '.bugdetail-steps', '.bugdetail-foot', '.bug-chip-red', '.bug-chip-orange', '.bug-chip-purple', '.bug-chip-gray', '.bug-chip-green', '.bug-chip-blue']) {
  check('08-bugs.css 含 ' + cls, bugsCss.includes(cls));
}
check('聚合 styles.css 已重拼（含 .bugmodal 与 .bugdetail-steps）', allCss.includes('.bugmodal .ant-modal-content') && allCss.includes('.bugdetail-steps'));
check('详情步骤表 60/40：第 2 列（步骤）宽 60%，table-layout: fixed', /\.bugdetail-steps\s*\{[\s\S]{0,220}table-layout:\s*fixed/.test(bugsCss) && /\.bugdetail-steps th:nth-child\(2\)\s*\{\s*width:\s*60%/.test(bugsCss));
check('弹窗遮罩/配色无硬编码 rgba/hex（颜色全走令牌）', !/rgba?\([^)]*\)|#[0-9a-fA-F]{3,6}\b/.test(bugsCss.replace(/var\([^)]*\)/g, '')));

/* ============================================================
 * 6. 侧边栏分组跟随路由（快捷窗跳转同步高亮）
 * ============================================================ */
check('Sidebar import 了 useEffect', /import React, \{ useEffect, useState \} from 'react';/.test(sidebar));
check('Sidebar 监听 route 对象变化（按对象身份当依赖：同路由的重复跳转也触发）', /useEffect\(\(\) => \{[\s\S]{0,420}isActive\(it\)[\s\S]{0,160}setPicked\(g\.label\)[\s\S]{0,260}\}, \[route\]\);/.test(sidebar));
check('路由变了就把 picked 设为当前路由所在分组（setPicked(g.label)）', /useEffect\(\(\) => \{[\s\S]{0,420}g\.items\.some\(\(it: any\) => isActive\(it\)\)[\s\S]{0,160}setPicked\(g\.label\)/.test(sidebar));
check('手点分组标签仍然生效（onClick={() => setPicked(g.label)} 保留）', sidebar.includes('onClick={() => setPicked(g.label)}'));
check('activeLabel 仍以 picked 优先（手点后不立刻被拉回）', sidebar.includes('const activeLabel = picked || groupOfRoute || groups[0].label;'));
check('有注释写明这次修的是什么（快捷窗跳转后侧栏停在旧组）', sidebar.includes('v1.16.1') && sidebar.includes('快捷窗'));

/* ============================================================
 * 汇总
 * ============================================================ */
const failed = results.filter((r) => !r.ok);
console.log('===== v1.16.1 缺陷 UI 对齐 + 侧栏同步 测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed, 0 skipped`);
process.exit(failed.length ? 1 : 0);
