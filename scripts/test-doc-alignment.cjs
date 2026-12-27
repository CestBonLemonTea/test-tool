/* 说明与界面口径对齐（v1.19.2）：文档真相 / 设置指引 / 导出文案 / 发一次原因 / 目录校验 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const pkg = require(path.join(ROOT, 'package.json'));
const readme = read('README.md');
const guide = read('docs/接续指南.md');
const changelog = read('docs/changelog.md');
const migrations = require(path.join(ROOT, 'electron/migrations.js'));

/* ---------- 1. 版本 / 发布说明 / 变更记录同一口径 ---------- */
check('README 当前版本与 package.json 一致', readme.indexOf('| 当前版本 | **v' + pkg.version + '** |') >= 0, pkg.version);
check(
  '接续指南「对应版本」与 package.json 一致',
  new RegExp('最后更新：[^\\n]*对应版本 `v' + pkg.version.replace(/\./g, '\\.') + '`').test(guide),
  pkg.version
);
check('接续指南不再把 v1.15.4 写成「最后更新」', !/最后更新：2026-12-25 · 对应版本 `v1\.15\.4`/.test(guide));
check('发布说明 scripts/release-notes/v<version>.md 存在', fs.existsSync(path.join(ROOT, 'scripts', 'release-notes', 'v' + pkg.version + '.md')));
const firstChangelogVersion = changelog.match(/^\*\*v(\d+\.\d+\.\d+)（/m);
check('changelog 最顶部的版本条目是当前版本', !!firstChangelogVersion && firstChangelogVersion[1] === pkg.version, firstChangelogVersion && firstChangelogVersion[1]);

/* ---------- 2. 驱动与许可证口径 ---------- */
check('README 不再说「不装任何数据库驱动 / 没装任何驱动」', !/不装任何数据库驱动/.test(readme) && !/没装任何驱动/.test(readme));
check('README 说明不连公司业务库、本地数据用 SQLite', /不连接公司业务数据库/.test(readme) && /SQLite/.test(readme));
check('package.json 不再声明 MIT（与 README 的未声明许可一致）', pkg.license === 'UNLICENSED', pkg.license);
check('README 写明未声明开源许可', /未声明开源许可/.test(readme));
check('README 文档索引列全 5 份（含脱敏收敛建议）', /脱敏收敛建议/.test(readme));

/* ---------- 3. 接续指南现状 / §9 三态 ---------- */
check(
  '接续指南 SCHEMA_VERSION 与代码一致',
  new RegExp('当前 SCHEMA_VERSION \\| \\*\\*' + migrations.SCHEMA_VERSION + '\\*\\*').test(guide),
  migrations.SCHEMA_VERSION
);
check('接续指南不再写 SCHEMA_VERSION = 11', !/SCHEMA_VERSION\s*=\s*11|SCHEMA_VERSION \| \*\*11\*\*/.test(guide));
check('接续指南不再写旧测试数 139 套件 / 12066 项', !/139 套件|12066 项/.test(guide));
check('接续指南 §9 有「待办 / 已修 / 不做」三态', guide.indexOf('### 9.1 待办') > 0 && guide.indexOf('### 9.2 已修') > 0 && guide.indexOf('### 9.3 不做') > 0);
check(
  '接续指南 §9 把已修项移出待办（不再列成高优先待办）',
  guide.indexOf('| **高** | 设置任意目录 → 可信根') < 0 && guide.indexOf('| **高** | `sites.accounts` 存成字符串时密码明文入库') < 0
);
check('接续指南文档清单列全 5 份', /本文、changelog、AI 功能说明、MCP 说明/.test(guide) && /脱敏收敛建议/.test(guide));

/* ---------- 4. 应用内设置指引：旧路径清零 ---------- */
const stale = [
  '设置 → 用例目录',
  '设置 → 笔记',
  '设置 → 知识库',
  '设置 → 压测',
  '设置 → 开发环境里的项目目录'
];
function walk(dir, out) {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.(js|ts|tsx)$/.test(name)) out.push(p);
  }
}
const files = [];
for (const d of ['src', 'shared', 'electron']) walk(path.join(ROOT, d), files);
const hits = [];
for (const f of files) {
  const s = fs.readFileSync(f, 'utf8');
  for (const phrase of stale) if (s.indexOf(phrase) >= 0) hits.push({ file: path.relative(ROOT, f), phrase });
}
check('应用源码（src/shared/electron）里不再有旧的设置路径', hits.length === 0, hits);
check('README 不再写「设置 → 压测」', !/设置 → 压测/.test(readme));

const casePage = read('src/pages/CasePage.tsx');
const jmxPage = read('src/pages/JmxPage.tsx');
const notesPage = read('src/pages/NotesPage.tsx');
const kbPage = read('src/pages/KnowledgePage.tsx');
const scanPage = read('src/pages/CodeScanPage.tsx');
check('用例页指引 → 「设置 → 目录配置 → 测试用例」', casePage.indexOf('设置 → 目录配置 → 测试用例') >= 0);
check(
  '压测页指引 → 开发环境 JMeter / 目录配置 压测脚本',
  jmxPage.indexOf('设置 → 开发环境 → JMeter') >= 0 && jmxPage.indexOf('设置 → 目录配置 → 压测脚本') >= 0
);
check('笔记页指引 → 「设置 → 目录配置 → 测试笔记」', notesPage.indexOf('设置 → 目录配置 → 测试笔记') >= 0);
check('知识库页指引 → 「设置 → 目录配置 → 知识库」', kbPage.indexOf('设置 → 目录配置 → 知识库') >= 0);
check('代码体检页指引 → 「设置 → 目录配置 → 项目代码」', scanPage.indexOf('设置 → 目录配置 → 项目代码') >= 0);

/* ---------- 5. 目录校验接线 ---------- */
const ipcSettings = read('electron/ipc/ipc-settings.js');
check(
  'settings:set 对 DIR_SETTING_KEYS 做 isForbiddenScanRoot 校验',
  /for \(const key of sharedHelpers\.DIR_SETTING_KEYS\)/.test(ipcSettings) &&
    /isForbiddenScanRoot\(text\)/.test(ipcSettings) &&
    /FORBIDDEN_DIR/.test(ipcSettings)
);
check(
  '被拒目录键不进 plain 归一、不触发工作区派生',
  /rejectedDirKeys\.has\(key\)/.test(ipcSettings) &&
    /dirPatch = \{ \.\.\.\(patch \|\| \{\}\) \}/.test(ipcSettings) &&
    /applyWorkspaceChange\(settings, dirPatch/.test(ipcSettings)
);
check('test-security 覆盖 FORBIDDEN_DIR 的拒绝与不写库', read('scripts/test-security.cjs').indexOf('FORBIDDEN_DIR') >= 0);

const failed = results.filter((r) => !r.ok);
console.log('===== 说明与界面口径对齐测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
