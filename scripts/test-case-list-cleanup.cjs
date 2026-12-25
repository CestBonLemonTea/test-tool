/* 用例列表精简 + 计数口径：列表只留「用例」「模块 / 分支」两列；计数分母随当前目录/文件收窄。
 * 用 shared/caseTree 的纯函数跑 1998 → 148 的真实形状样例；并对 CasePage 接线做静态核对。 */
'use strict';
const fs = require('fs');
const path = require('path');
const { countCasesInScope, ROOT_LABEL } = require(path.join(__dirname, '..', 'shared', 'caseTree.js'));

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });
const makeCases = (n) => Array.from({ length: n }, (_, i) => ({ title: '用例 ' + (i + 1) }));
const files = [
  { relPath: '毛巾机/TC_登录.md', name: 'TC_登录.md', dir: '毛巾机', cases: makeCases(100) },
  { relPath: '毛巾机/TC_下单.md', name: 'TC_下单.md', dir: '毛巾机', cases: makeCases(48) },
  { relPath: '收银台/TC_结算.md', name: 'TC_结算.md', dir: '收银台', cases: makeCases(1850) },
  { relPath: '根用例.md', name: '根用例.md', dir: '', cases: makeCases(7) }
];
const total = files.reduce((n, f) => n + f.cases.length, 0);

// 1. 计数纯函数
check('样例形状：整库 2005 条（其中毛巾机 148、收银台 1850、根目录 7）', total === 2005);
check('未选目录/文件：「全部」的分母是整个索引 2005', countCasesInScope(files, '', '') === 2005);
check('选中「毛巾机」目录：分母只算当前目录 100+48=148，不是整库 2005', countCasesInScope(files, '毛巾机', '') === 148);
check('选中具体文件：分母只算那份文件的用例数', countCasesInScope(files, '', '毛巾机/TC_登录.md') === 100 && countCasesInScope(files, '毛巾机', '毛巾机/TC_登录.md') === 100 && countCasesInScope(files, '', '毛巾机/TC_下单.md') === 48);
check('文件筛选优先于目录（不叠加成 0 或重复计数）', countCasesInScope(files, '收银台', '毛巾机/TC_下单.md') === 48);
check('根目录用例：选中根目录分组时正常计入', countCasesInScope(files, ROOT_LABEL, '') === 7);
check('不存在的目录或文件：分母为 0，不退回整库', countCasesInScope(files, '不存在', '') === 0 && countCasesInScope(files, '', '不存在.md') === 0);
check('空索引 / 坏入参不抛错：返回 0', countCasesInScope([], '', '') === 0 && countCasesInScope(null, '毛巾机', '') === 0 && countCasesInScope([null, { relPath: 'x' }], '', '') === 0);
check('计数只看范围、不看单条内容（同一目录的 148 条不会因标题不同而漏数）', countCasesInScope(files.map((f) => ({ ...f, cases: f.cases.map((c) => ({ title: c.title + '（已改）' })) })), '毛巾机', '') === 148);

// 2. 列表列 + 计数接线（静态核对真实源码）
const pagePath = path.join(__dirname, '..', 'src', 'pages', 'CasePage.tsx');
const src = fs.readFileSync(pagePath, 'utf8');
const colStart = src.indexOf('const columns: any[] = [');
const colEnd = src.indexOf('const openFile = async', colStart);
const columns = colStart >= 0 && colEnd > colStart ? src.slice(colStart, colEnd) : '';
const titles = columns.match(/title: '([^']+)'/g) || [];
check('列表只保留两列：用例、模块 / 分支', titles.length === 2 && titles.some((x) => x.indexOf("title: '用例'") >= 0) && titles.some((x) => x.indexOf("title: '模块 / 分支'") >= 0), titles);
check('列表定义里没有断言迹列，也没有文件列', columns.length > 0 && !/title:\s*'断言迹'/.test(columns) && !/title:\s*'文件'/.test(columns) && !/dataIndex:\s*'assertions'/.test(columns) && !/dataIndex:\s*'file'/.test(columns));
check('删列后两列宽度重新分配合计 100%（72% + 28%）', /title: '用例',[\s\S]*?width: '72%',/.test(columns) && /title: '模块 \/ 分支',[\s\S]*?width: '28%',/.test(columns));
check('断言迹只是不占列表列：详情抽屉仍显示三维断言迹，复制用例仍带断言迹与来源', src.indexOf('<h3>三维断言迹</h3>') >= 0 && src.indexOf("lines.push('断言迹：'") >= 0 && src.indexOf('来源：${file.relPath}') >= 0);
check('来源文件仍可在详情抽屉与目录树定位（打开源文件 / 修改时间仍在）', src.indexOf('onClick={() => openFile(detail.file.fullPath)}') >= 0 && src.indexOf('修改于 ') >= 0 && src.indexOf('<span className="tag-name sub-name">{f.name}</span>') >= 0);
check('计数分母改用当前范围的 scopeTotal，不再用整库 data.totalCases', /\{filtered\.length\}\s*\/\s*\{scopeTotal\}\s*条/.test(src) && !/\{filtered\.length\}\s*\/\s*\{data\s*\?\s*data\.totalCases\s*:\s*0\}\s*条/.test(src));
check('scopeTotal 由 countCasesInScope(files, dirFilter, fileFilter) 计算并随三者更新', /const scopeTotal = useMemo\(\(\) => countCasesInScope\(files, dirFilter, fileFilter\), \[files, dirFilter, fileFilter\]\)/.test(src) && /import \{ buildCaseTree, inScope, countCasesInScope \} from '\.\.\/\.\.\/shared\/caseTree'/.test(src));
check('安全提示里的全库截断说明仍保留整库数字（那里说的是整个索引，口径不同不混用）', /只索引了前 \$\{data\.totalFiles \|\| 0\} 份文件（\$\{data\.totalCases \|\| 0\} 条用例）/.test(src));

let pass = 0;
for (const r of results) {
  if (r.ok) { pass++; console.log('  |   PASS  ' + r.name); }
  else console.log('  |   FAIL  ' + r.name + '  -> ' + r.extra);
}
console.log('\n  |  ' + pass + '/' + results.length + ' passed');
process.exit(pass === results.length ? 0 : 1);
