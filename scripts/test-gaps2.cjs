/* v0.38.0：补齐规划剩余 6 项 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const esbuild = require('esbuild');

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });
/* 真实项目不存在时显式跳过：跳过要进汇总，不能静默变全绿 */
const skipped = [];
const skip = (name) => skipped.push(name);

/* ============================================================
 * 1. 造数：时间范围
 * ============================================================ */
{
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'pages', 'DataTool.tsx'), 'utf8');
  // genDate 已抽到 shared/faker.js（前后端共用）
  const fakerSrc = fs.readFileSync(path.join(__dirname, '..', 'shared', 'faker.js'), 'utf8');
  check('genDate 接受 from/to', /function genDate\(from, to\)/.test(fakerSrc), 'no params');
  check('有 dateFrom 状态', /dateFrom/.test(src), 'no state');
  check('有 dateTo 状态', /dateTo/.test(src), 'no state');
  check('日期范围 UI 存在', src.includes('dateFrom') && src.includes('dateTo') && src.includes('type="date"'), 'no ui');
  check('单类型用自定义范围', /def\.value === 'date' \? genDate\(dateFrom, dateTo\)/.test(src), 'not used');
  check('多字段也用自定义范围', /t\.value === 'date' \? \(\) => genDate\(dateFrom, dateTo\)/.test(src), 'not used');
  check('范围非法时兜底', /endMs <= startMs/.test(fakerSrc), 'no fallback');
}

/* ============================================================
 * 2. 断言库：新分类 + 模板
 *
 * v0.78.0：8 条删到 2 条。理由记在 shared/scriptTemplates.js 的长注释里 ——
 * 状态码 / 字段值 / 可见性 / 文本 / 属性这 6 种，「代码生成」页的积木库能直接
 * 拼出成品代码，再摆一份手写片段就是两套东西、迟早不一致。
 * 所以这里不再要求「8 个」，反过来钉住「别把删掉的又加回来」。
 * ============================================================ */
{
  const t = require('../shared/scriptTemplates.js');
  const cats = t.TEMPLATE_CATEGORIES.map((c) => c.key);
  check('有 api-assert 分类', cats.includes('api-assert'), cats);
  check('ui-assert 分类已撤（UI 断言改由积木生成）', !cats.includes('ui-assert'), cats);
  check('模板总数 = 12（Groovy 10 + 代码片段 2）', t.TEMPLATES.length === 12, t.TEMPLATES.length);

  const api = t.TEMPLATES.filter((x) => x.category === 'api-assert');
  check('代码片段只剩 2 条 Schema 校验', api.length === 2, api.map((x) => x.name));

  check('有 JSON Schema（RestAssured）', api.some((x) => /Schema/.test(x.name)), api.map((x) => x.name));
  check('有 JSON Schema（pytest）', api.some((x) => /Schema/.test(x.name) && /pytest/.test(x.name)), 'no');
  /*
   * 钉具体 id 而不是正则扫 code：剩下的 Schema 片段里本来就有 `.statusCode(200)`
   * （REST Assured 的链式调用绕不开），拿正则扫会误判成「又加回来了」。
   */
  check(
    '积木能覆盖的 6 条片段没有被加回来',
    ['api-assert-status', 'api-assert-json-field', 'api-assert-pytest-json', 'ui-assert-visible', 'ui-assert-text', 'ui-assert-attr'].every(
      (id) => !t.TEMPLATES.some((x) => x.id === id)
    ),
    t.TEMPLATES.map((x) => x.id)
  );

  // 每个模板字段完整
  const bad = t.TEMPLATES.filter((x) => !x.id || !x.category || !x.name || !x.code || !x.gotcha);
  check('所有模板字段完整', bad.length === 0, bad.map((x) => x.id));

  // 分类都有模板
  const usedCats = new Set(t.TEMPLATES.map((x) => x.category));
  check('每个分类都有模板', cats.every((c) => usedCats.has(c)), [...usedCats]);
}

/* ============================================================
 * 3. POJO：从 CREATE TABLE
 * ============================================================ */
{
  const { parseCreateTable, toCamel } = require('../shared/sqlschema.js');

  const mysql = `
CREATE TABLE \`t_order\` (
  \`id\` bigint(20) NOT NULL AUTO_INCREMENT COMMENT '主键',
  \`order_no\` varchar(64) NOT NULL COMMENT '订单号',
  \`amount\` decimal(10,2) COMMENT '金额',
  \`status\` tinyint(4) COMMENT '状态',
  \`created_at\` datetime COMMENT '创建时间',
  \`is_deleted\` bit(1) COMMENT '删除标记',
  \`remark\` text COMMENT '备注',
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`uk_no\` (\`order_no\`)
);`;
  const r = parseCreateTable(mysql);
  check('解析 CREATE TABLE 成功', r.ok === true, r.message);
  check('表名正确', r.table === 't_order', r.table);
  check('字段数 7（跳过 PRIMARY/UNIQUE）', r.columns.length === 7, r.columns.length);
  check('bigint → Long', r.columns[0].javaType === 'Long', r.columns[0].javaType);
  check('varchar → String', r.columns[1].javaType === 'String', r.columns[1].javaType);
  check('decimal → BigDecimal', r.columns[2].javaType === 'java.math.BigDecimal', r.columns[2].javaType);
  check('tinyint → Integer', r.columns[3].javaType === 'Integer', r.columns[3].javaType);
  check('datetime → LocalDateTime', r.columns[4].javaType === 'java.time.LocalDateTime', r.columns[4].javaType);
  check('bit → Boolean', r.columns[5].javaType === 'Boolean', r.columns[5].javaType);
  check('text → String', r.columns[6].javaType === 'String', r.columns[6].javaType);
  check('注释提取', r.columns[1].comment === '订单号', r.columns[1].comment);
  check('下划线转驼峰', r.columns[1].camel === 'orderNo', r.columns[1].camel);

  // SQLite
  const sqlite = `CREATE TABLE IF NOT EXISTS "user_info" (id INTEGER PRIMARY KEY, user_name VARCHAR(50), avatar BLOB);`;
  const r2 = parseCreateTable(sqlite);
  check('SQLite 解析成功', r2.ok === true, r2.message);
  check('SQLite 表名', r2.table === 'user_info', r2.table);
  check('SQLite 字段数 3', r2.columns.length === 3, r2.columns.length);
  check('BLOB → byte[]', r2.columns[2].javaType === 'byte[]', r2.columns[2].javaType);

  // 边界
  check('空串报错', parseCreateTable('').ok === false);
  check('非建表报错', parseCreateTable('select 1').ok === false);

  // codegen 集成
  const cg = require('../shared/codegen.js');
  const g = cg.generate('pojo-java', { sql: mysql, className: '' });
  check('codegen 从 SQL 生成成功', g.ok === true, g.message);
  check('类名从表名推断（t_order → Order）', g.filename === 'Order.java', g.filename);
  check('生成的代码有字段', /private Long id;/.test(g.code), 'no id');
  check('生成的代码有注释', /主键/.test(g.code), 'no comment');
}

/* ============================================================
 * 4. jmx：CSV 参数化
 * ============================================================ */
{
  const { generateJmx } = require('../shared/jmxgen.js');
  const jmx = require('../electron/jmx.js');

  const apis = [{ data: { name: 'T', method: 'GET', url: 'http://x.com/a', headers: '', body: '', bodyType: 'none' } }];

  // 不启用
  const g1 = generateJmx({ apis, name: 'T' });
  check('不传 csv 时不生成', !/CSVDataSet/.test(g1.xml), 'has CSVDataSet');

  // 启用
  const g2 = generateJmx({
    apis,
    name: 'T',
    csv: { fileName: 'data.csv', variableNames: 'userName,mobile', delimiter: ',', recycle: true }
  });
  check('生成 CSVDataSet', /CSVDataSet/.test(g2.xml), 'no CSVDataSet');
  check('有文件名', /data\.csv/.test(g2.xml), 'no filename');
  check('有变量名', /userName,mobile/.test(g2.xml), 'no vars');

  // 能被解析器读
  const p2 = jmx.parseJmx(g2.xml, 't.jmx');
  check('解析无错误', p2.parseError === '', p2.parseError);
  check('解析出 1 个 CSV', p2.csvs.length === 1, p2.csvs.length);
  check('CSV 文件名正确', p2.csvs[0].filename === 'data.csv', p2.csvs[0].filename);
  check('CSV 变量名正确', p2.csvs[0].variableNames === 'userName,mobile', p2.csvs[0].variableNames);
  check('recycle=true', p2.csvs[0].recycle === true, p2.csvs[0].recycle);

  // stopThread
  const g3 = generateJmx({ apis, name: 'T', csv: { fileName: 'd.csv', variableNames: 'a', stopThread: true } });
  check('stopThread=true', jmx.parseJmx(g3.xml, 't.jmx').csvs[0].stopThread === true, 'not set');
}

/* ============================================================
 * 5. 依赖冲突检查
 * ============================================================ */
{
  const { checkDeps, parsePom, parseRequirements } = require('../electron/deps.js');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deps-t-'));
  fs.writeFileSync(
    path.join(tmp, 'pom.xml'),
    `<?xml version="1.0"?>
<project>
  <properties><junit.version>5.9.0</junit.version></properties>
  <dependencies>
    <dependency><groupId>org.junit</groupId><artifactId>junit-jupiter</artifactId><version>5.9.0</version></dependency>
    <dependency><groupId>org.junit</groupId><artifactId>junit-jupiter</artifactId><version>5.10.0</version></dependency>
    <dependency><groupId>com.foo</groupId><artifactId>bar</artifactId><version>\${undefined.prop}</version></dependency>
    <dependency><groupId>com.ok</groupId><artifactId>good</artifactId><version>\${junit.version}</version></dependency>
  </dependencies>
</project>`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(tmp, 'requirements.txt'),
    ['requests==2.28.0', 'flask>=2.0', 'requests==2.31.0'].join('\n'),
    'utf8'
  );

  const r = checkDeps(tmp);
  const kinds = r.issues.map((i) => i.kind);
  check('检查出 pom + req', r.poms === 1 && r.reqs === 1, { poms: r.poms, reqs: r.reqs });
  check('发现 Maven 版本冲突', kinds.includes('maven-version-conflict'), kinds);
  check('发现 Maven 重复声明', kinds.includes('maven-duplicate'), kinds);
  check('发现占位符未定义', kinds.includes('maven-unresolved-property'), kinds);
  check('已定义的占位符不误报', !r.issues.some((i) => /junit\.version/.test(i.detail)), 'false positive');
  check('发现 pip 版本冲突', kinds.includes('pip-version-conflict'), kinds);
  check('summary 有 high', r.summary.high >= 2, r.summary);

  // 边界
  check('空目录不报错', checkDeps('').ok === false);
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'deps-e-'));
  const er = checkDeps(empty);
  check('没依赖文件时返回提示', er.ok === true && !!er.message, er.message);
  fs.rmSync(empty, { recursive: true, force: true });
  fs.rmSync(tmp, { recursive: true, force: true });

  // 真实项目（可选增强）：路径相对本仓库，不写死 D:/AI_Workspace/...
  const real = path.resolve(__dirname, '..', '..', 'example');
  if (fs.existsSync(real)) {
    const rr = checkDeps(real);
    check('真实项目能检查', rr.ok === true && rr.poms >= 1, { poms: rr.poms });
  } else {
    skip('真实项目依赖检查（不存在：' + real + '，1 项断言跳过）');
  }
}

/* ============================================================
 * 6. 页面元素可视化编辑
 *
 * 2026-11-29（评审 §4.6 S6）：elements 的纯函数从 PageElementsEditor.tsx
 * 搬到了 src/features/elements/logic.ts，组件只 re-export（对外路径不变）。
 *
 * 这一步为什么要改断言：原来这 5 条是 grep 组件源码 ——
 *   /export function parseElements/、/JSON\.parse\(s\)/、/indexOf\('='\)/ …
 * 它们守的约定是对的（「解析器同时支持 JSON 与旧文本两种格式」「保存前丢空行」），
 * 但落点已经搬走，正则只会假红。
 * 现在改成**直接 require logic.ts 做行为断言**：它是纯函数（不碰 React / DOM），
 * 在 node 里随 require 随用（这正是 S6 外迁的理由之一），验行为比验写法结实。
 * 另外留一条结构性断言，守住「组件仍然从 logic.ts 转出这些函数」——
 * 那是 CodegenPage / RecordDetail / RecordForm 的既有 import 路径。
 * ============================================================ */
{
  const ROOT2 = path.join(__dirname, '..');
  const editorPath = path.join(ROOT2, 'src', 'components', 'PageElementsEditor.tsx');
  const logicPath = path.join(ROOT2, 'src', 'features', 'elements', 'logic.ts');

  /** 把 src 下的纯 TS 模块转成 CJS 直接跑（相对依赖按文件位置解析，.js 直接 require） */
  const TS_CACHE = new Map();
  function loadTs(file) {
    const abs = path.resolve(file);
    if (TS_CACHE.has(abs)) return TS_CACHE.get(abs);
    const { code } = esbuild.transformSync(fs.readFileSync(abs, 'utf8'), {
      loader: abs.endsWith('.tsx') ? 'tsx' : 'ts',
      format: 'cjs',
      jsx: 'automatic',
      target: 'node18',
      charset: 'utf8'
    });
    const mod = { exports: {} };
    TS_CACHE.set(abs, mod.exports); // 先占位，循环依赖时拿到的是半成品（和 node 一致）
    const req = (id) => {
      if (id.charAt(0) !== '.') return require(id);
      const base = path.resolve(path.dirname(abs), id);
      for (const cand of [base, base + '.ts', base + '.tsx', base + '.js']) {
        if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
          return /\.tsx?$/.test(cand) ? loadTs(cand) : require(cand);
        }
      }
      throw new Error('纯 TS 加载器解析不到依赖 "' + id + '"（来自 ' + path.relative(ROOT2, abs) + '）');
    };
    new Function('require', 'module', 'exports', code)(req, mod, mod.exports);
    TS_CACHE.set(abs, mod.exports);
    return mod.exports;
  }

  const ed = fs.readFileSync(editorPath, 'utf8');
  check('有 PageElementsEditor 组件', /export default function PageElementsEditor/.test(ed), 'no comp');
  check(
    '组件从 features/elements/logic 转出纯函数（对外路径不变）',
    /export\s*\{[\s\S]*?\bparseElements\b[\s\S]*?\}\s*from\s*'\.\.\/features\/elements\/logic'/.test(ed),
    're-export missing'
  );

  const logic = loadTs(logicPath);
  check('logic.ts 导出 parseElements', typeof logic.parseElements === 'function', Object.keys(logic));
  check('logic.ts 导出 serializeElements', typeof logic.serializeElements === 'function', Object.keys(logic));
  check('logic.ts 导出 dropEmptyElements', typeof logic.dropEmptyElements === 'function', Object.keys(logic));

  // 「支持 JSON 格式解析」——旧断言 /JSON\.parse\(s\)/ 守的就是这条
  const parsedJson = logic.parseElements('[{"name":"usernameInput","selector":"#username","desc":"用户名"}]');
  check(
    '支持 JSON 格式解析',
    parsedJson.length === 1 && parsedJson[0].name === 'usernameInput' && parsedJson[0].selector === '#username',
    parsedJson
  );
  // 「兼容旧文本格式」——旧断言 /indexOf\('='\)/ 守的就是这条（每行 name = selector）
  const parsedText = logic.parseElements('usernameInput = #username\nsubmitBtn = button[type=submit]');
  check('兼容旧文本格式（name = selector）', parsedText.length === 2 && parsedText[1].selector === 'button[type=submit]', parsedText);
  // 「保存前丢掉空行」——dropEmptyElements 就是 RecordForm 保存时调的那个
  check(
    'dropEmptyElements 丢掉空行并序列化',
    logic.dropEmptyElements('[{"name":"a","selector":"#a"},{"name":"","selector":""}]') === '[{"name":"a","selector":"#a","desc":""}]',
    logic.dropEmptyElements('[{"name":"a","selector":"#a"},{"name":"","selector":""}]')
  );

  // collections 里 type 是 elements
  const c = require('../shared/collections.js');
  const pg = c.COLLECTIONS.find((x) => x.key === 'pages');
  const el = pg.fields.find((f) => f.key === 'elements');
  check('pages.elements 类型是 elements', el.type === 'elements', el.type);

  // RecordForm 有分支
  const rf = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'RecordForm.tsx'), 'utf8');
  check('RecordForm 有 elements 分支', /case 'elements'/.test(rf), 'no case');
  check('保存前清理空元素', /dropEmptyElements/.test(rf), 'no cleanup');
}

/* ============================================================
 * 7. IPC / preload
 * ============================================================ */
{
  const mainSrc = require('./_electron-src.cjs').readElectronSource();
  const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'preload.js'), 'utf8');

  check('有 codescan:deps', /handle\('codescan:deps'/.test(mainSrc), 'no deps ipc');
  check('preload 有 codescanDeps', /codescanDeps:/.test(preloadSrc), 'no preload');
  check('codegen IPC 透传 sql', /sql: payload\.sql/.test(mainSrc), 'no sql');
  check('jmxgen IPC 透传 csv', /csv: payload\.csv/.test(mainSrc), 'no csv');

  const scanSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'pages', 'CodeScanPage.tsx'), 'utf8');
  check('代码体检有依赖按钮', /依赖检查/.test(scanSrc), 'no button');
  check('代码体检有依赖视图', /view === 'deps'/.test(scanSrc), 'no view');

  const cgSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'pages', 'CodegenPage.tsx'), 'utf8');
  check('代码生成有 CREATE TABLE 模式', /modelSource === 'sql'/.test(cgSrc), 'no sql mode');

  const sgSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'pages', 'ScriptGenPage.tsx'), 'utf8');
  check('脚本生成有 CSV 配置', /csvEnabled/.test(sgSrc), 'no csv ui');
}

const failed = results.filter((r) => !r.ok);
console.log('===== v0.38.0 补齐 6 项测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
for (const name of skipped) console.log('  SKIP  ' + name);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed, ${skipped.length} skipped`);
process.exit(failed.length ? 1 : 0);