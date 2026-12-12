/* 代码骨架生成 + 造数导出 */
const fs = require('fs');
const path = require('path');

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });

/* ---------- 1. 生成目标列表 ---------- */
const cg = require('../shared/codegen.js');
const targets = cg.listTargets();

/* v0.74.1 加两个配置读取器（7→9）；v0.74.4 再加登录辅助 + DB 工具各两个（9→13） */
check('有 13 个生成目标（测试基类 + 配置读取器 + 登录辅助 + DB 工具）', targets.length === 13, targets.length);
check(
  '有 Java 配置读取器（读 config.yaml 的 Config 类）',
  targets.some((t) => t.key === 'java-config' && t.kind === 'base'),
  targets.map((t) => t.key + ':' + t.kind)
);
check(
  '有 Python 配置读取器（config_loader 模块）',
  targets.some((t) => t.key === 'python-config' && t.kind === 'base'),
  targets.map((t) => t.key + ':' + t.kind)
);
check(
  '有 Java Playwright 测试基类（不需要数据源的那个）',
  targets.some((t) => t.key === 'java-playwright-base' && t.kind === 'base'),
  targets.map((t) => t.key + ':' + t.kind)
);
check('有 Java REST Assured', targets.some((t) => t.key === 'java-restassured'), targets.map((t) => t.key));
check('有 Python pytest', targets.some((t) => t.key === 'python-pytest'), targets.map((t) => t.key));
check('有 Playwright Java POM', targets.some((t) => t.key === 'playwright-java'), targets.map((t) => t.key));
check('有 Playwright Python POM', targets.some((t) => t.key === 'playwright-python'), targets.map((t) => t.key));
check('有 Java POJO', targets.some((t) => t.key === 'pojo-java'), targets.map((t) => t.key));
check('有 Python Pydantic', targets.some((t) => t.key === 'dataclass-python'), targets.map((t) => t.key));

// 每个目标有必需字段
for (const t of targets) {
  check(`${t.key} 有 label/desc/lang/ext/kind`, !!(t.label && t.desc && t.lang && t.ext && t.kind), t);
}

/* ---------- 2. 工具函数 ---------- */
check('camel: pet-detail → petDetail', cg.camel('pet-detail') === 'petDetail', cg.camel('pet-detail'));
check('pascal: pet-detail → PetDetail', cg.pascal('pet-detail') === 'PetDetail', cg.pascal('pet-detail'));
check('classNameFromUrl: /pet/{id} → Pet', cg.classNameFromUrl('/pet/{id}') === 'Pet', cg.classNameFromUrl('/pet/{id}'));
check('methodNameFromApi: POST /pet → createPet', cg.methodNameFromApi('POST', '/pet') === 'createPet', cg.methodNameFromApi('POST', '/pet'));
check('methodNameFromApi: GET /pet → getPet', cg.methodNameFromApi('GET', '/pet') === 'getPet', cg.methodNameFromApi('GET', '/pet'));
check('methodNameFromApi: DELETE /pet → deletePet', cg.methodNameFromApi('DELETE', '/pet') === 'deletePet', cg.methodNameFromApi('DELETE', '/pet'));

/* ---------- 3. 生成 Java REST Assured ---------- */
const api = {
  name: '新建宠物',
  method: 'POST',
  url: '/pet',
  module: '宠物',
  paramTable: JSON.stringify([
    { in: 'query', name: 'page', type: 'integer', required: false, example: '1', desc: '' },
    { in: 'header', name: 'api_key', type: 'string', required: true, example: '', desc: '' }
  ]),
  body: 'name=Kitty&status=sold',
  bodyType: 'x-www-form-urlencoded'
};

const java = cg.generate('java-restassured', { api });
check('Java 生成成功', java.ok === true, java.message);
check('Java 文件名 PetApiTest.java', java.filename === 'PetApiTest.java', java.filename);
check('Java 有 package', /package com\.test\.api;/.test(java.code), 'no package');
check('Java 有 class', /public class PetApiTest/.test(java.code), 'no class');
check('Java 有 @Test', /@Test/.test(java.code), 'no @Test');
check('Java 有 testCreatePet', /testCreatePet/.test(java.code), 'no method');
check('Java 有 queryParam', /queryParam\("page"/.test(java.code), 'no queryParam');
check('Java 有 header', /header\("api_key"/.test(java.code), 'no header');
check('Java 有 formParam', /formParam\("name", "Kitty"\)/.test(java.code), 'no formParam');
check('Java contentType 只出现一次', (java.code.match(/contentType/g) || []).length === 1, (java.code.match(/contentType/g) || []).length);
check('Java 用 x-www-form-urlencoded', /application\/x-www-form-urlencoded/.test(java.code), 'wrong content type');

/* ---------- 4. 生成 Python pytest ---------- */
const py = cg.generate('python-pytest', { api });
check('Python 生成成功', py.ok === true, py.message);
check('Python 文件名 PetApiTest.py', py.filename === 'PetApiTest.py', py.filename);
check('Python 有 import requests', /import requests/.test(py.code), 'no requests');
check('Python 有 class TestPet', /class TestPet/.test(py.code), 'no class');
check('Python 有 test_create_pet', /def test_create_pet/.test(py.code), 'no method');
check('Python 有 data 字典', /data = \{/.test(py.code), 'no data');
check('Python 有 status_code 断言', /assert resp\.status_code == 200/.test(py.code), 'no assert');

/* ---------- 5. 生成 POJO ---------- */
const pojo = cg.generate('pojo-java', {
  json: JSON.stringify({ code: 0, msg: 'ok', list: [1], data: { id: 1 }, flag: true }),
  className: 'ApiResponse'
});
check('POJO 生成成功', pojo.ok === true, pojo.message);
check('POJO 有 @Data', /@Data/.test(pojo.code), 'no @Data');
check('POJO 有 Integer code', /private Integer code;/.test(pojo.code), 'no Integer');
check('POJO 有 String msg', /private String msg;/.test(pojo.code), 'no String');
check('POJO 有 Boolean flag', /private Boolean flag;/.test(pojo.code), 'no Boolean');
check('POJO 的 List 没被 HTML 转义', /java\.util\.List<Object>/.test(pojo.code), 'escaped!');
check('POJO 没有 &lt;', !/&lt;/.test(pojo.code), 'has &lt;');

/* ---------- 6. 生成 Pydantic ---------- */
const dc = cg.generate('dataclass-python', {
  json: JSON.stringify({ code: 0, msg: 'ok', flag: true }),
  className: 'ApiResponse'
});
check('Pydantic 生成成功', dc.ok === true, dc.message);
check('Pydantic 有 BaseModel', /class ApiResponse\(BaseModel\)/.test(dc.code), 'no BaseModel');
check('Pydantic 有 Optional[int]', /Optional\[int\]/.test(dc.code), 'no int');
check('Pydantic 有 Optional[str]', /Optional\[str\]/.test(dc.code), 'no str');
check('Pydantic 有 Optional[bool]', /Optional\[bool\]/.test(dc.code), 'no bool');

/* ---------- 7. 生成 Playwright POM ---------- */
const pom = cg.generate('playwright-java', {
  page: {
    name: 'login',
    url: '/login',
    elements: [
      { name: 'usernameInput', selector: '#username', desc: '用户名' },
      { name: 'submitBtn', selector: 'button[type=submit]', desc: '提交' }
    ]
  }
});
check('POM 生成成功', pom.ok === true, pom.message);
check('POM 文件名 LoginPage.java', pom.filename === 'LoginPage.java', pom.filename);
check('POM 有 Page 注入', /private final Page page;/.test(pom.code), 'no page');
check('POM 有 Locator 方法', /public Locator usernameInput\(\)/.test(pom.code), 'no locator');
check('POM 有 selector', /page\.locator\("#username"\)/.test(pom.code), 'no selector');
check('POM 有 open 方法', /public void open\(String baseUrl\)/.test(pom.code), 'no open');

/* ---------- 8. 边界 ---------- */
check('未知目标报错', cg.generate('nonexistent', {}).ok === false);
check('缺 api 报错', cg.generate('java-restassured', {}).ok === false);
check('空 JSON 报错', cg.generate('pojo-java', { json: '{}' }).ok === false);
check('坏 JSON 报错', cg.generate('pojo-java', { json: '{bad' }).ok === false);

/* ---------- 9. IPC 已注册 ---------- */
const mainSrc = require('./_electron-src.cjs').readElectronSource();
check('有 codegen:targets', /handle\('codegen:targets'/.test(mainSrc), 'no targets');
check('有 codegen:preview', /handle\('codegen:preview'/.test(mainSrc), 'no preview');
check('有 codegen:save', /handle\('codegen:save'/.test(mainSrc), 'no save');

/* ---------- 9.1 v0.60：积木视图能直接存文件 ---------- */
{
  const { checkInlineFilename } = require('../electron/ipc/ipc-codegen.js');

  check('文件名守卫放行正常名字', checkInlineFilename('LoginTest.java', 'java-playwright-pom') === null, checkInlineFilename('LoginTest.java', 'java-playwright-pom'));
  check('放行 Python 名字', checkInlineFilename('test_login.py', 'python-pytest') === null, checkInlineFilename('test_login.py', 'python-pytest'));
  check('拦目录穿越', (checkInlineFilename('../evil.java', 'java-playwright-pom') || {}).ok === false, checkInlineFilename('../evil.java', 'java-playwright-pom'));
  check('拦带分隔符的名字', (checkInlineFilename('a/b.java', 'java-playwright-pom') || {}).ok === false, checkInlineFilename('a/b.java', 'java-playwright-pom'));
  check('拦 Windows 非法字符', (checkInlineFilename('a:b.java', 'java-playwright-pom') || {}).ok === false, checkInlineFilename('a:b.java', 'java-playwright-pom'));
  check('拦扩展名不匹配（Java 目标写 .py）', (checkInlineFilename('x.py', 'java-playwright-pom') || {}).ok === false, checkInlineFilename('x.py', 'java-playwright-pom'));
  check('拦没有扩展名', (checkInlineFilename('x', 'java-playwright-pom') || {}).ok === false, checkInlineFilename('x', 'java-playwright-pom'));
  check('拦空文件名', (checkInlineFilename('', 'java-playwright-pom') || {}).ok === false, checkInlineFilename('', 'java-playwright-pom'));

  // handler 真的会走 inline code 分支（源码层：有 code 就不调 codegen.generate）
  const ipcSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'ipc', 'ipc-codegen.js'), 'utf8');
  check('codegen:save 支持直接写传入的 code', /inlineCode \? \{ ok: true, code: inlineCode/.test(ipcSrc), 'no inline branch');
  check('inline 分支也过目录守卫（assertPathIn 在生成之前）', ipcSrc.indexOf('assertPathIn(wantDir)') < ipcSrc.indexOf('inlineCode ?'), 'guard order');
}

/* ---------- 9.2 v0.63：一个类里放多个接口 ---------- */
{
  const MULTI_APIS = [
    { name: '登录', method: 'POST', url: '/api/login', module: '用户', bodyType: 'json', body: '{"u":"a","p":"b"}' },
    { name: '查订单', method: 'GET', url: '/api/order/1', module: '订单' }
  ];

  const multiJava = cg.generate('java-restassured', { apis: MULTI_APIS });
  check('多接口：生成成功且标记条数', !!multiJava.ok && multiJava.count === 2, multiJava.message);
  check(
    '多接口：一个类里两个 @Test 方法',
    (multiJava.code.match(/@Test/g) || []).length === 2,
    (multiJava.code.match(/@Test/g) || []).length
  );
  check('多接口：类名只出现一次（不是两个类）', (multiJava.code.match(/public class /g) || []).length === 1, 'multiple classes');
  check(
    '多接口：中文模块名不会变成非法类名（回退到接口名）',
    /public class LoginApiTest \{/.test(multiJava.code) && !/class 户/.test(multiJava.code),
    (multiJava.code.match(/public class [^\s{]+/) || [])[0]
  );
  check('多接口：setUp 只出现一次（共用一个类头）', (multiJava.code.match(/public void setUp/g) || []).length === 1, 'dup setUp');

  const multiPy = cg.generate('python-pytest', { apis: MULTI_APIS });
  check(
    '多接口（Python）：一个类里两个 test_ 方法',
    !!multiPy.ok && (multiPy.code.match(/    def test_/g) || []).length === 2,
    multiPy.ok ? multiPy.code.slice(0, 200) : multiPy.message
  );

  // 单接口必须和以前逐字一致：模板没动过（这条防「改多接口顺手改坏了单接口」）
  const single = cg.generate('java-restassured', { api: MULTI_APIS[0] });
  check('单接口仍然只有一个 @Test', (single.code.match(/@Test/g) || []).length === 1, 'single changed');
  check(
    '单接口 JSON body 不会漏出 JS 片段（旧模板三元表达式写在 EJS 标签外，v0.63 修掉）',
    single.code.indexOf('.body(') >= 0 && !/bodyParams\.length/.test(single.code),
    (single.code.match(/\.body[\s\S]{0,160}/) || [])[0]
  );
  const bodyBlock = single.code.slice(single.code.indexOf('.body('), single.code.indexOf('.when()'));
  // Java 源码里键名是转义的（\"u\"），先去掉反斜杠再断言，免得正则里堆一堆 \\\"
  const flatBody = bodyBlock.replace(/\\"/g, '"');
  check(
    'JSON body 的项目之间逗号正确（第一个带逗号、最后一个不带）',
    /"u": "a",/.test(flatBody) && /"p": "b"(?!,)/.test(flatBody),
    bodyBlock
  );
}

/* ---------- 9.3 v0.63：「选择已有类」从文件里读类名 ---------- */
{
  const { guessClassFromFile } = require('../electron/ipc/ipc-codegen.js');
  const j = guessClassFromFile('D:/p/LoginPage.java', 'package x;\npublic class LoginPage { }');
  check('Java：读到 class 声明', j.className === 'LoginPage' && j.source === 'declared', j);
  const k = guessClassFromFile('D:/p/H.java', 'public final class HelperUils { }');
  check('Java：多个修饰符也能读到类名', k.className === 'HelperUils', k);
  const p = guessClassFromFile('D:/p/login_page.py', '# class Fake:\nclass LoginPage(Base):\n    pass');
  check('Python：跳过被注释掉的 class', p.className === 'LoginPage' && p.kind === 'python', p);
  const n = guessClassFromFile('D:/p/NoDecl.java', 'just text');
  check('没有 class 声明时退回文件名并标记 source=filename', n.className === 'NoDecl' && n.source === 'filename', n);
  check(
    'preload / mock 都接了这个通道',
    /codegenPickClass: \(\) => invoke\('codegen:pickClass'\)/.test(fs.readFileSync(path.join(__dirname, '..', 'electron', 'preload.js'), 'utf8')),
    'preload missing'
  );
}

/* ---------- 9.4 v0.64/0.65：Java · Playwright 测试基类（不需要数据源） ---------- */
{
  const r = cg.generate('java-playwright-base', {});
  check('基类：默认类名 BaseTest，文件名对得上', !!r.ok && r.filename === 'BaseTest.java', r.filename);
  check(
    '基类：四个生命周期方法都在（@BeforeClass / @BeforeMethod / @AfterMethod / @AfterClass）',
    /@BeforeClass/.test(r.code) &&
      /@BeforeMethod/.test(r.code) &&
      /@AfterMethod/.test(r.code) &&
      /@AfterClass/.test(r.code),
    'missing lifecycle annotation'
  );
  check(
    '基类：headless/slowMo 支持 -D 覆盖，默认仍是 false / 500',
    /System\.getProperty\("headless",\s*"false"\)/.test(r.code) &&
      /System\.getProperty\("slowMo",\s*"500"\)/.test(r.code),
    'no -D override'
  );

  /* ---- v0.65 架构评审提出的三条硬伤，逐条守 ---- */
  check('基类：类声明是 abstract（否则 TestNG 扫包会当空测试类跑一遍）', /public abstract class /.test(r.code), 'not abstract');
  check(
    '基类：playwright / browser 是实例字段，不是 static（static 在基类上 JVM 级共享，parallel 会互相关浏览器）',
    /protected Playwright playwright;/.test(r.code) &&
      /protected Browser browser;/.test(r.code) &&
      !/static\s+Playwright/.test(r.code) &&
      !/static\s+Browser/.test(r.code),
    'still static'
  );

  /** 取某个注解方法的方法体，用来断言「context 是在哪个生命周期里建的」 */
  function bodyOf(code, annotation) {
    const at = code.indexOf(annotation);
    if (at < 0) return '';
    const open = code.indexOf('{', at);
    if (open < 0) return '';
    let depth = 0;
    for (let i = open; i < code.length; i += 1) {
      if (code[i] === '{') depth += 1;
      else if (code[i] === '}') {
        depth -= 1;
        if (depth === 0) return code.slice(open + 1, i);
      }
    }
    return '';
  }
  const beforeMethodBody = bodyOf(r.code, '@BeforeMethod');
  const beforeClassBody = bodyOf(r.code, '@BeforeClass');
  check(
    '基类：context / page 建在 @BeforeMethod 里（每用例一套，方法间不污染）',
    /newContext\(\)/.test(beforeMethodBody) && /newPage\(\)/.test(beforeMethodBody),
    beforeMethodBody.slice(0, 120)
  );
  check(
    '基类：@BeforeClass 里不再建 context（只起 browser）',
    !/newContext\(\)/.test(beforeClassBody),
    beforeClassBody.slice(0, 120)
  );
  check(
    '基类：收尾打日志而不是静默吞掉（否则浏览器没关掉看不见）',
    /System\.err\.println\("关闭 context 失败/.test(r.code) &&
      /System\.err\.println\("关闭 browser 失败/.test(r.code),
    'silent swallow'
  );
  check(
    '基类：示例用绝对地址（相对路径需要 context 设 baseURL，基类没设）',
    /page\.navigate\("https:\/\//.test(r.code),
    'relative url example'
  );
  check(
    '基类：简化后不再有 Properties / loadConfig',
    !/Properties/.test(r.code) && !/loadConfig/.test(r.code),
    'still has config code'
  );
  check(
    '基类：收尾按 context → browser → playwright 三级关闭',
    /context\.close\(\)/.test(r.code) && /browser\.close\(\)/.test(r.code) && /playwright\.close\(\)/.test(r.code),
    'no teardown'
  );
  check('基类：自定义类名生效', cg.generate('java-playwright-base', { className: 'BaseUi' }).filename === 'BaseUi.java', 'name not applied');
  check('基类：kind=base 且不进积木视图（页面元素那套与它无关）', r.target.kind === 'base', r.target.kind);
  check(
    '基类：desc 不再写「配置读取」（v0.65 前是假描述，代码里根本没有配置读取）',
    !/配置读取/.test(r.target.desc),
    r.target.desc
  );
}

/* ---------- 9.5 v0.65：类名校验（堵路径穿越 + 非法标识符） ---------- */
{
  check('isSafeIdent 放行正常类名', cg.isSafeIdent('BaseTest') === true, cg.isSafeIdent('BaseTest'));
  check('isSafeIdent 放行中文（Java 允许 Unicode 标识符）', cg.isSafeIdent('我的基类') === true, cg.isSafeIdent('我的基类'));
  check('isSafeIdent 拦路径穿越', cg.isSafeIdent('../evil') === false, cg.isSafeIdent('../evil'));
  check('isSafeIdent 拦空格 / 连字符 / 数字开头 / 斜杠', ['Base Test', 'my-base', '2024Test', 'a/b', 'a\\b'].every((n) => cg.isSafeIdent(n) === false), ['Base Test', 'my-base', '2024Test', 'a/b']);
  check('isSafeIdent 拦空串', cg.isSafeIdent('') === false && cg.isSafeIdent(undefined) === false, [cg.isSafeIdent(''), cg.isSafeIdent(undefined)]);

  /** 端到端：非法类名不许生成出可写盘的 filename */
  const traversal = cg.generate('java-playwright-base', { className: '../evil' });
  check('生成器拒绝非法类名（不再产出 ../evil.java）', traversal.ok === false, traversal.filename || traversal.message);
  check('拒绝时给出人话提示', /类名/.test(String(traversal.message || '')), traversal.message);

  /** 生成名分支也必须过文件名守卫（v0.60 只守了 inline 分支） */
  const ipcSrc2 = fs.readFileSync(path.join(__dirname, '..', 'electron', 'ipc', 'ipc-codegen.js'), 'utf8');
  check(
    'codegen:save 的生成名分支也过 checkInlineFilename',
    /checkInlineFilename\(gen\.filename, targetKey\)/.test(ipcSrc2),
    'generate-name branch not guarded'
  );
  check('保存已存在文件时会先问（不静默覆盖）', /showMessageBox/.test(ipcSrc2) && /文件已存在/.test(ipcSrc2), 'no overwrite confirm');
  check('按生成目标记住上次保存目录', /lastDirByTarget/.test(ipcSrc2), 'no dir memory');
}

/* ---------- 9.6 v0.65：生成目标排序（语言分组 + 接口 → POJO → UI） ---------- */
{
  /**
   * v0.74.1：新增两个配置读取器（java-config / python-config），kind 都是 'base'，
   * 所以顺序变成 Java 5 个、Python 4 个，base 排在各自组末尾。
   */
  const order = cg.listTargets().map((t) => t.lang + ':' + t.kind);
  check(
    '目标顺序：Java 全在前，组内 接口 → POJO → UI → 基类×4（基类/配置/登录/DB）',
    order.slice(0, 7).join(',') === 'java:api,java:model,java:page,java:base,java:base,java:base,java:base',
    order
  );
  check(
    '目标顺序：Python 组在 Java 之后，组内 接口 → POJO → UI → 基类×3',
    order.slice(7).join(',') === 'python:api,python:model,python:page,python:base,python:base,python:base',
    order
  );
  check('排序不丢目标（13 个都在）', order.length === 13, order.length);
}

const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'preload.js'), 'utf8');
check('preload 有 codegenTargets', /codegenTargets:/.test(preloadSrc), 'no targets');
check('preload 有 codegenPreview', /codegenPreview:/.test(preloadSrc), 'no preview');
check('preload 有 codegenSave', /codegenSave:/.test(preloadSrc), 'no save');

/* ---------- 10. 前端页面 ---------- */
const pageSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'pages', 'CodegenPage.tsx'), 'utf8');
check('页面有生成预览', /doPreview/.test(pageSrc), 'no preview');
check('页面有保存', /doSave/.test(pageSrc), 'no save');
check('页面有复制', /doCopy/.test(pageSrc), 'no copy');
check('页面支持三种数据源', /kind === 'api'/.test(pageSrc) && /kind === 'page'/.test(pageSrc) && /kind === 'model'/.test(pageSrc), 'missing kind');
check('页面有元素增删', /addElement/.test(pageSrc) && /removeElement/.test(pageSrc), 'no element edit');

/* ---------- 10.1 「收起设置」（v0.76.4 起，v0.76.5 改过默认行为） ---------- */
/*
 * 这块要钉住的是四件事，任何一件破了功能都会退化：
 *   1) 默认必须是**展开**（用户明确要求），折叠只能是手动触发；
 *   2) 折叠状态**不落 localStorage** —— 切 tab 回来 / 重开程序都要回到展开
 *      （v0.76.4 曾经记在本机，用户实测「上次收起了这次还是收起的」，v0.76.5 改掉）；
 *   3) 动作按钮必须在折叠区**之外** —— 否则「收起设置」之后页面对象类 /
 *      接口骨架这两个视图就没有生成入口了；
 *   4) App 一次只渲染一个页面（切页 = 卸载），所以不记忆就天然是「回来即展开」。
 */
const bricksSrc = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'components', 'ui-bricks', 'BricksPanel.tsx'),
  'utf8'
);
const cssSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'styles.css'), 'utf8');
const appSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'App.tsx'), 'utf8');

check('页面有折叠状态 cfgCollapsed', /const \[cfgCollapsed, setCfgCollapsed\]/.test(pageSrc), 'no state');
check('默认展开：useState(false)', /const \[cfgCollapsed, setCfgCollapsed\] = useState\(false\)/.test(pageSrc), 'default must be expanded');
check(
  '折叠状态不落 localStorage（切回来 / 重开都回到展开）',
  // 只认「真的去读写 localStorage」（localStorage.xxx），注释里提到这个词是说明性的
  !/localStorage\s*\./.test(pageSrc) && !/CFG_COLLAPSED_KEY/.test(pageSrc),
  'still persisted — 用户要求每次进来都默认展开'
);
check(
  'App 一次只渲染一个页面（切页会卸载，回来必然重新初始化）',
  (appSrc.match(/\{renderPage\(\)\}/g) || []).length === 1 && /toolPages\[route\.key as ToolKey\]/.test(appSrc),
  'page may stay mounted — 「切回来默认展开」就不成立'
);
check(
  '折叠开关双态文案：收起设置 / 展开设置',
  /收起设置/.test(pageSrc) && /展开设置/.test(pageSrc),
  'no toggle label'
);
check(
  /*
   * v0.91.2：动作按钮从「配置区上方那一行」搬进了**页头右侧**（用户批注）。
   * 断言相应改严：不但要「不在折叠区里」，还要「真的挂在页头的 actions 上」——
   * 原来只要求类名 codegen-cfg-actions 存在，那种写法把按钮放回标题下面也能过。
   */
  '动作按钮挂在页头右侧（不在折叠区里，收起后仍能生成）',
  /const actionButtons = inBricksView \? null :/.test(pageSrc) &&
    /actions=\{actionButtons\}/.test(pageSrc) &&
    !/codegen-cfg-actions/.test(pageSrc),
  'buttons not in page header actions'
);
check(
  '工具条里不再重复渲染生成预览（全页只有一处 doPreview 按钮）',
  (pageSrc.match(/onClick=\{doPreview\}/g) || []).length === 1,
  (pageSrc.match(/onClick=\{doPreview\}/g) || []).length
);
check('存在可折叠区（cfgCollapsed ? null : <>）', /\{cfgCollapsed \? null : \(/.test(pageSrc), 'no collapsible region');
check(
  '两个积木面板都跟随折叠（hideSettings）',
  (pageSrc.match(/hideSettings=\{cfgCollapsed\}/g) || []).length === 2,
  (pageSrc.match(/hideSettings=\{cfgCollapsed\}/g) || []).length
);
check(
  '折叠摘要带动 生成 / 类名 / 包名（收起后还知道在生成什么）',
  /codegen-cfg-sum/.test(pageSrc) &&
    /<span className="muted">生成<\/span>/.test(pageSrc) &&
    /<span className="muted">类名<\/span>/.test(pageSrc) &&
    /<span className="muted">包名<\/span>/.test(pageSrc),
  'summary incomplete'
);
check('积木面板：hideSettings 只是不渲染设置条', /hideSettings \? null : \(/.test(bricksSrc), 'no guard');
check('积木面板声明了 hideSettings 入参', /hideSettings\?: boolean/.test(bricksSrc), 'no prop type');
check('CSS 有 .codegen-cfg-head', /\.codegen-cfg-head \{/.test(cssSrc), 'no css');

/* ---------- 11. 侧边栏入口 ---------- */
const collections = require('../shared/collections.js');
check('TOOLS 有代码生成', collections.TOOLS.some((t) => t.key === 'codegen'), collections.TOOLS.map((t) => t.key));
// appSrc 在 §10.1 折叠断言处已经读过（那里要证明「切页会卸载」），这里直接复用。

/* ============================================================
 * App.tsx 落点检查（评审 §4.6 S4）
 *
 * 旧断言：/route\.key === 'codegen'/ —— 守的约定是「侧栏点『代码生成』，
 * 主内容区真的渲染出页面」，不是「源码里必须写这个表达式」。
 * 改造后路由是「判别联合 + 一处 switch + toolPages 映射表 + <PageMissing> 兜底」，
 * 同一个 key 现在落在两处：TOOL_KEYS 里声明它是工具页、toolPages 里给出组件。
 * 所以这里按「key → 落点」去读；以后再换渲染结构，只要这条约定还在，断言就还站得住。
 * 反过来，**不能**为了让断言变绿去把 switch 改回三元表达式 —— 那是把改造退回去。
 * ============================================================ */

/** 从 head 之后第一个括号开始、括号配平的那一段（跳过字符串与注释）；用来读映射表 / 数组 */
function balancedBlock(src, head) {
  const at = src.indexOf(head);
  if (at < 0) return '';
  const rel = src.slice(at).search(/[[{]/);
  if (rel < 0) return '';
  const start = at + rel;
  const stack = [];
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      if (nl < 0) break;
      i = nl;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      for (i++; i < src.length; i++) {
        if (src[i] === '\\') {
          i++;
          continue;
        }
        if (src[i] === ch) break;
      }
      continue;
    }
    if (ch === '[' || ch === '{') {
      stack.push(ch === '[' ? ']' : '}');
      continue;
    }
    if (ch === ']' || ch === '}') {
      stack.pop();
      if (!stack.length) return src.slice(start, i + 1);
    }
  }
  return '';
}

/**
 * 工具页落点：TOOL_KEYS 里有这个 key **且** toolPages 里有 `key: () => <页面/>`。
 * 缺任何一半，运行期都会走到 <PageMissing>（评审 §3.6 A7 要挡的正是「点了空白」）。
 */
function appToolPageLanded(src, key) {
  const keys = balancedBlock(src, 'const TOOL_KEYS');
  const pages = balancedBlock(src, 'const toolPages');
  const inKeys = new RegExp("'" + key + "'").test(keys);
  const inPages = new RegExp('(^|[\\s{,])' + key + '\\s*:\\s*\\(\\s*\\)\\s*=>').test(pages);
  return !!(keys && pages && inKeys && inPages);
}

check('App 有 codegen 落点（TOOL_KEYS + toolPages）', appToolPageLanded(appSrc, 'codegen'), { toolKeys: !!balancedBlock(appSrc, 'const TOOL_KEYS'), toolPages: !!balancedBlock(appSrc, 'const toolPages') });

/* ---------- 12. 造数导出 ---------- */
const dataSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'pages', 'DataTool.tsx'), 'utf8');
check('造数上限 10 万', /Math\.min\(100000/.test(dataSrc), 'limit not raised');
check('有 CSV 导出', /doExport\('csv'\)/.test(dataSrc), 'no csv');
check('有 JSON 导出', /doExport\('json'\)/.test(dataSrc), 'no json');
check('CSV 加 BOM', /\\uFEFF/.test(dataSrc), 'no BOM');
check('CSV 转义引号', /replace\(\/"\/g, '""'\)/.test(dataSrc), 'no escape');

const failed = results.filter((r) => !r.ok);
console.log('===== 代码生成 + 造数导出测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
