'use strict';
/**
 * shared/codeLint.js 的守卫测试（v0.85.0，对应 docs/AI接入规划.md §4 阶段 1）。
 *
 * ============================================================
 * 为什么这个套件要写成这样
 * ============================================================
 * 体检模块只有一个失败方向是**致命**的：误报。
 * 规划原文写着「误报率超过 5% 的规则直接下线」——一旦它对着正常产物瞎标红，
 * 用户就会学会无视所有标红，那时它比不存在更糟。
 *
 * 所以每条规则都必须有两组判定：
 *   ① 正例：真实缺陷形状必须被抓住（含两条「javac 全绿、运行时必废」的真实 bug 回归）；
 *   ② 反例：**长得像但其实没问题的代码一个都不许报**（`div span` 是合法 CSS、
 *      `assert resp1.status_code == 200` 不是恒真、注释里提一句 frame 不算使用……）。
 * 另外还要钉死三条契约：永远返回数组、不改入参、同样输入同样输出（稳定排序 + 去重）。
 *
 * 纯 unit 档：只 require shared/codeLint.js，外加读它自己的源码验零依赖；无 IO、无 electron。
 */
const path = require('path');
const fs = require('fs');

const LINT = path.join(__dirname, '..', 'shared', 'codeLint.js');
const { lintCode, RULE_IDS } = require(LINT);

const results = [];
const check = (name, cond, extra) =>
  results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra === undefined ? null : extra) });

const lines = (...ls) => ls.join('\n');
const ids = (r) => r.map((f) => f.ruleId).join(',');
const ofRule = (r, ruleId) => r.filter((f) => f.ruleId === ruleId);
const firstOf = (r, ruleId) => ofRule(r, ruleId)[0] || null;
const hasRule = (r, ruleId) => ofRule(r, ruleId).length > 0;
const totalOf = (r) => r.length;

/* ============================================================
 * 两个「什么毛病都没有」的干净样本
 *   它们是整套反例的地基：任何一条规则在这两份文件上报了东西，都算误报。
 * ============================================================ */
const JAVA_CLEAN = lines(
  'package com.test;',
  '',
  'import com.microsoft.playwright.FrameLocator;',
  'import com.microsoft.playwright.Page;',
  'import org.testng.annotations.Test;',
  '',
  'public class LoginTest {',
  '    protected Page page;',
  '',
  '    @Test',
  '    public void testLogin() {',
  '        // 1. 打开地址 /login',
  '        page.navigate("/login");',
  '        // 2. 切进 iframe：iframe#pay',
  '        FrameLocator frame = page.frameLocator("iframe#pay");',
  '        // 3. 在 frame 里输入账号',
  '        frame.locator("#user").fill("admin");',
  '        // 4. 点击 登录',
  '        page.click("#login");',
  '        // 5. 断言可见：欢迎语',
  '        assertThat(page.locator("#welcome")).isVisible();',
  '    }',
  '}'
);

const PY_CLEAN = lines(
  'import requests',
  '',
  "BASE = 'http://localhost:8080'",
  '',
  '',
  'def test_refund():',
  '    # 1. 调用接口：POST /api/refund',
  "    resp1 = requests.post(f'{BASE}/api/refund', json={'amount': 1})",
  '    # 2. 断言状态码 200',
  '    assert resp1.status_code == 200',
  ''
);

const CLEAN_CTX = { steps: new Array(5).fill(0).map((_, i) => ({ actionId: 'x' + i })), pomMode: 'none', frameCount: 1, pageName: '登录页' };

/** 一个「定位参数不像选择器」的 Java 文件（结构类断言的素材） */
function badSelectorJava() {
  return lines(
    'package com.test;',
    'import com.microsoft.playwright.FrameLocator;',
    'import com.microsoft.playwright.Page;',
    'import org.testng.annotations.Test;',
    '',
    'public class T {',
    '    protected Page page;',
    '',
    '    @Test',
    '    public void testX() {',
    '        page.navigate("/pay");',
    '        FrameLocator frame = page.frameLocator("2444");',
    '        frame.locator("#ok").click();',
    '    }',
    '}'
  );
}

/* ============================================================
 * 1. 契约：永远返回数组 / 不认识的东西一律退化成 []（不许抛）
 * ============================================================ */
{
  check('导出 lintCode 是函数', typeof lintCode === 'function');
  check('导出 RULE_IDS 是数组', Array.isArray(RULE_IDS));
  check('RULE_IDS 只有交付的 8 条（下线的那两条不在里面）', RULE_IDS.length === 8, RULE_IDS);
  check(
    'RULE_IDS 不含 pom-frame-mix / undefined-var（明确下线）',
    RULE_IDS.indexOf('pom-frame-mix') < 0 && RULE_IDS.indexOf('undefined-var') < 0,
    RULE_IDS
  );

  check('干净 Java 文件 → []', Array.isArray(lintCode('java', JAVA_CLEAN, CLEAN_CTX)) && lintCode('java', JAVA_CLEAN, CLEAN_CTX).length === 0, lintCode('java', JAVA_CLEAN, CLEAN_CTX));
  /* PY_CLEAN 里正好两个步骤注释，所以 ctx.steps 也给两步 —— 否则 step-count 会如实报「少了 3 步」 */
  const PY_CLEAN_CTX = { steps: [{ actionId: 'call' }, { actionId: 'assert-status' }], pomMode: 'none', frameCount: 0, pageName: '退款页' };
  check('干净 Python 文件 → []', lintCode('python', PY_CLEAN, PY_CLEAN_CTX).length === 0, lintCode('python', PY_CLEAN, PY_CLEAN_CTX));

  check('lang 为 go → []', lintCode('go', JAVA_CLEAN, CLEAN_CTX).length === 0);
  check('lang 为 xml（脚本生成页）→ []', lintCode('xml', '<a/>', CLEAN_CTX).length === 0);
  check('lang 为 groovy → []（bool(true) 那类不归本模块管）', lintCode('groovy', "bool('false')", CLEAN_CTX).length === 0);
  check('lang 大小写不对（Java）→ []', lintCode('Java', JAVA_CLEAN, CLEAN_CTX).length === 0);
  check('lang 为 undefined → []', lintCode(undefined, JAVA_CLEAN, CLEAN_CTX).length === 0);
  check('lang 为 null → []', lintCode(null, JAVA_CLEAN, CLEAN_CTX).length === 0);
  check('lang 为数字 → []', lintCode(1, JAVA_CLEAN, CLEAN_CTX).length === 0);

  check('code 为空串 → []', lintCode('java', '', CLEAN_CTX).length === 0);
  check('code 为纯空白 → []', lintCode('java', '   \n\t\n', CLEAN_CTX).length === 0);
  check('code 为 null → []（不抛）', lintCode('java', null, CLEAN_CTX).length === 0);
  check('code 为 undefined → []（不抛）', lintCode('java', undefined, CLEAN_CTX).length === 0);
  check('code 为数字 → []（不抛）', lintCode('java', 123, CLEAN_CTX).length === 0);
  check('code 为数组 → []（不抛）', lintCode('java', ['a'], CLEAN_CTX).length === 0);

  check('ctx 缺失（第三个参数不传）→ 仍是数组', Array.isArray(lintCode('java', JAVA_CLEAN)));
  check('ctx 为 undefined → 仍是数组', Array.isArray(lintCode('java', JAVA_CLEAN, undefined)));
  check('ctx 为 null → 仍是数组', Array.isArray(lintCode('java', JAVA_CLEAN, null)));
  check('ctx 为空对象 → 干净文件仍然 []', lintCode('java', JAVA_CLEAN, {}).length === 0);
  check('ctx.steps 是脏类型（字符串）→ 不崩，且不报 step-count', arrayOk(lintCode('java', JAVA_CLEAN, { steps: 'oops' })));
  check('ctx.steps 是数字 → 不崩', arrayOk(lintCode('java', JAVA_CLEAN, { steps: 42 })));
  check('ctx.pageName 是数字 → 不崩（文案退化成「界面」）', arrayOk(lintCode('java', JAVA_CLEAN, { pageName: 99 })));
  check('ctx.pomMode 是脏值 → 不崩', arrayOk(lintCode('java', JAVA_CLEAN, { pomMode: {}, frameCount: 'x' })));
  check('ctx 缺 steps 但其它规则照样跑（坏文件仍然标红）', hasRule(lintCode('java', badSelectorJava(), {}), 'selector-shape'));

  function arrayOk(v) {
    return Array.isArray(v) && v.length === 0;
  }
}

/* ============================================================
 * 2. 返回结构：字段齐全、severity 合法、line 是非负整数
 * ============================================================ */
{
  const r = lintCode('java', badSelectorJava(), {});
  check('返回数组里没有空洞元素', r.every((f) => f && typeof f === 'object'), r);
  check(
    '每条结果正好 5 个字段（ruleId/severity/line/message/hint）',
    r.every((f) => JSON.stringify(Object.keys(f)) === JSON.stringify(['ruleId', 'severity', 'line', 'message', 'hint'])),
    r.map((f) => Object.keys(f))
  );
  check('ruleId 都在 RULE_IDS 里', r.every((f) => RULE_IDS.indexOf(f.ruleId) >= 0), r.map((f) => f.ruleId));
  check('severity 只有 high/mid/low', r.every((f) => ['high', 'mid', 'low'].indexOf(f.severity) >= 0), r.map((f) => f.severity));
  check('line 是非负整数', r.every((f) => Number.isInteger(f.line) && f.line >= 0), r.map((f) => f.line));
  check(
    'message 是一句中文人话（长度 > 8 且含汉字）',
    r.every((f) => f.message.length > 8 && /[\u4e00-\u9fff]/.test(f.message)),
    r.map((f) => f.message)
  );
  check(
    'hint 是一句中文怎么改（长度 > 8 且含汉字）',
    r.every((f) => f.hint.length > 8 && /[\u4e00-\u9fff]/.test(f.hint)),
    r.map((f) => f.hint)
  );
}

/* ============================================================
 * 3. 真实 bug 回归（这两条是本模块存在的理由）
 * ============================================================ */
{
  /* bug ①：page.frameLocator("2444") —— 少写 #，被当成名字而不是 id（javac 全绿、运行时必废） */
  const bug1 = lines(
    'package com.test;',
    '',
    'import com.microsoft.playwright.FrameLocator;',
    'import com.microsoft.playwright.Page;',
    'import org.testng.annotations.Test;',
    '',
    'public class PayTest {',
    '    protected Page page;',
    '',
    '    @Test',
    '    public void testPay() {',
    '        // 1. 打开地址 /pay',
    '        page.navigate("/pay");',
    '        // 2. 切进 iframe：2444',
    '        FrameLocator frame = page.frameLocator("2444");',
    '        // 3. 在 frame 里点击 确认',
    '        frame.locator("#ok").click();',
    '    }',
    '}'
  );
  const r1 = lintCode('java', bug1, {});
  const f1 = firstOf(r1, 'selector-shape');
  check('【真实 bug ①】frameLocator("2444") 被抓住', !!f1, r1);
  check('【真实 bug ①】severity 是 high', f1 && f1.severity === 'high', f1);
  check('【真实 bug ①】line 指向那一行（15）', f1 && f1.line === 15, f1 && f1.line);
  check('【真实 bug ①】message 点出「纯数字」', f1 && /纯数字/.test(f1.message), f1 && f1.message);
  check('【真实 bug ①】hint 给出「#2444」的改法', f1 && f1.hint.indexOf('#2444') >= 0, f1 && f1.hint);
  check('【真实 bug ①】同一个文件里 frame 被用过 → 不报 frame-unused', !hasRule(r1, 'frame-unused'), ids(r1));

  /* bug ②：FrameLocator frame 声明了但没有任何一步在帧内操作（空转） */
  const bug2 = lines(
    'package com.test;',
    '',
    'import com.microsoft.playwright.FrameLocator;',
    'import com.microsoft.playwright.Page;',
    'import org.testng.annotations.Test;',
    '',
    'public class PayTest {',
    '    protected Page page;',
    '',
    '    @Test',
    '    public void testPay() {',
    '        // 1. 打开地址 /pay',
    '        page.navigate("/pay");',
    '        // 2. 切进 iframe：iframe#pay',
    '        FrameLocator frame = page.frameLocator("iframe#pay");',
    '        // 3. 退出 iframe（frame）',
    '        // 之后的定位回到 page（不再用 frame）',
    '        // 4. 点击 确认',
    '        page.click("#ok");',
    '    }',
    '}'
  );
  const r2 = lintCode('java', bug2, {});
  const f2 = firstOf(r2, 'frame-unused');
  check('【真实 bug ②】声明未使用的 FrameLocator 被抓住', !!f2, r2);
  check('【真实 bug ②】severity 是 high', f2 && f2.severity === 'high', f2);
  check('【真实 bug ②】line 指向声明行（15）', f2 && f2.line === 15, f2 && f2.line);
  check('【真实 bug ②】message 点出变量名 frame', f2 && /frame/.test(f2.message), f2 && f2.message);
  check('【真实 bug ②】注释里提到 frame 不算「用过」', f2 && f2.line === 15, f2 && f2.line);

  /* 第三条真实 bug（bool('false') 恒真）是 Groovy / JMeter 侧的，不属于本函数范围 */
  check('【真实 bug ③】Groovy 的 bool(true) 不归本模块（返回 []）', lintCode('groovy', "bool('false')", {}).length === 0);
}

/* ============================================================
 * 4. selector-shape：只抓「有把握不像选择器」的两种
 * ============================================================ */
{
  const mk = (call, arg) =>
    lines(
      'package com.test;',
      'import com.microsoft.playwright.FrameLocator;',
      'import com.microsoft.playwright.Page;',
      'public class T {',
      '    protected Page page;',
      '    @Test',
      '    public void t() {',
      '        ' + call + '("' + arg + '");',
      '    }',
      '}'
    );

  check('locator("2444") 纯数字 → 报', hasRule(lintCode('java', mk('page.locator', '2444'), {}), 'selector-shape'));
  check('locator("登录按钮") 纯中文 → 报', hasRule(lintCode('java', mk('page.locator', '登录按钮'), {}), 'selector-shape'));
  check('locator("登录 按钮") 中文带空格 → 报', hasRule(lintCode('java', mk('page.locator', '登录 按钮'), {}), 'selector-shape'));
  check('frameLocator("2444") → 报', hasRule(lintCode('java', mk('page.frameLocator', '2444'), {}), 'selector-shape'));

  check('locator("#login") → 不报', !hasRule(lintCode('java', mk('page.locator', '#login'), {}), 'selector-shape'));
  check('locator(".btn-primary") → 不报', !hasRule(lintCode('java', mk('page.locator', '.btn-primary'), {}), 'selector-shape'));
  check('locator("[name=\'user\']") → 不报', !hasRule(lintCode('java', mk('page.locator', "[name='user']"), {}), 'selector-shape'));
  check('locator("div span") 是合法后代选择器 → 不报（宁可不抓也不误报）', !hasRule(lintCode('java', mk('page.locator', 'div span'), {}), 'selector-shape'));
  check('locator("text=登录") → 不报', !hasRule(lintCode('java', mk('page.locator', 'text=登录'), {}), 'selector-shape'));
  check('locator("button:has-text(\'登录\')") → 不报', !hasRule(lintCode('java', mk('page.locator', "button:has-text('登录')"), {}), 'selector-shape'));
  check('frameLocator("iframe#pay") → 不报', !hasRule(lintCode('java', mk('page.frameLocator', 'iframe#pay'), {}), 'selector-shape'));

  /* 注释里的示例代码不算 */
  const inComment = lines(
    'package com.test;',
    'public class T {',
    '    @Test',
    '    public void t() {',
    '        // 错误示例：page.frameLocator("2444") 这种写法找不到元素',
    '        page.navigate("/login");',
    '    }',
    '}'
  );
  check('注释里出现的 frameLocator("2444") → 不报', !hasRule(lintCode('java', inComment, {}), 'selector-shape'));

  /* Python 侧同一套判定 */
  const pyNum = lines('def test_a():', '    # 1. 切进 iframe', "    self.frame = self.page.frame_locator('2444')", '');
  check('Python frame_locator(\'2444\') → 报', hasRule(lintCode('python', pyNum, {}), 'selector-shape'));
  const pyCjk = lines('def test_a():', '    # 1. 点击按钮', "    self.page.locator('登录按钮').click()", '');
  check('Python locator(\'登录按钮\') → 报', hasRule(lintCode('python', pyCjk, {}), 'selector-shape'));
  const pyOk = lines('def test_a():', '    # 1. 点击按钮', "    self.page.locator('#login').click()", '');
  check('Python locator(\'#login\') → 不报', !hasRule(lintCode('python', pyOk, {}), 'selector-shape'));
}

/* ============================================================
 * 5. frame-unused：声明了但没用
 * ============================================================ */
{
  const used = lines(
    'public class T {',
    '    @Test',
    '    public void t() {',
    '        FrameLocator frame = page.frameLocator("iframe#pay");',
    '        frame.locator("#ok").click();',
    '    }',
    '}'
  );
  check('frame 之后被用过 → 不报', !hasRule(lintCode('java', used, {}), 'frame-unused'));

  const unused = lines('public class T {', '    @Test', '    public void t() {', '        FrameLocator frame = page.frameLocator("iframe#pay");', '        page.click("#ok");', '    }', '}');
  const r = lintCode('java', unused, {});
  check('frame 之后没用过 → 报', hasRule(r, 'frame-unused'));
  check('frame-unused 的 line 指向声明行（4）', firstOf(r, 'frame-unused').line === 4, firstOf(r, 'frame-unused'));

  /* 两个 frame，一个用一个不用 → 只报没用的那个 */
  const two = lines(
    'public class T {',
    '    @Test',
    '    public void t() {',
    '        FrameLocator outer = page.frameLocator("iframe#a");',
    '        outer.locator("#x").click();',
    '        FrameLocator inner = page.frameLocator("iframe#b");',
    '        page.click("#ok");',
    '    }',
    '}'
  );
  const r2 = lintCode('java', two, {});
  check('嵌套场景：只报没被用的那个 frame', ofRule(r2, 'frame-unused').length === 1 && firstOf(r2, 'frame-unused').line === 6, r2);

  const pyUsed = lines('def test_a():', "    self.frame = self.page.frame_locator('#pay')", '    self.frame.locator("#ok").click()', '');
  check('Python frame 被用过 → 不报', !hasRule(lintCode('python', pyUsed, {}), 'frame-unused'));

  const pyUnused = lines('def test_a():', "    self.frame = self.page.frame_locator('#pay')", '    self.page.click("#ok")', '');
  const r3 = lintCode('python', pyUnused, {});
  check('Python frame 声明未使用 → 报', hasRule(r3, 'frame-unused'));
  check('Python frame-unused 的 line 是 2', firstOf(r3, 'frame-unused').line === 2, firstOf(r3, 'frame-unused'));

  /* 名字相近的变量不许碰瓷：frame2 用过，不代表 frame 用过 */
  const similar = lines(
    'public class T {',
    '    @Test',
    '    public void t() {',
    '        FrameLocator frame = page.frameLocator("iframe#a");',
    '        FrameLocator frame2 = page.frameLocator("iframe#b");',
    '        frame2.locator("#x").click();',
    '    }',
    '}'
  );
  const r4 = lintCode('java', similar, {});
  check('frame 与 frame2 只有 frame2 被用 → 只报 frame', ofRule(r4, 'frame-unused').length === 1 && firstOf(r4, 'frame-unused').line === 4, r4);
}

/* ============================================================
 * 6. assert-tautology：断言恒真
 * ============================================================ */
{
  const wrap = (...body) => lines('public class T {', '    @Test', '    public void t() {', ...body.map((l) => '        ' + l), '    }', '}');

  check('assertEquals(resp1, resp1) → 报', hasRule(lintCode('java', wrap('assertEquals(resp1, resp1);'), {}), 'assert-tautology'));
  check('assertEquals("ok", "ok") → 报', hasRule(lintCode('java', wrap('assertEquals("ok", "ok");'), {}), 'assert-tautology'));
  check('assertEquals(a, a, "msg") 三参形态 → 报', hasRule(lintCode('java', wrap('assertEquals(actual, actual, "不一致");'), {}), 'assert-tautology'));
  check('assertTrue(true) → 报', hasRule(lintCode('java', wrap('assertTrue(true);'), {}), 'assert-tautology'));
  check('assertFalse(false) → 报', hasRule(lintCode('java', wrap('assertFalse(false);'), {}), 'assert-tautology'));
  check('assertNotNull(new String()) → 报', hasRule(lintCode('java', wrap('assertNotNull(new String());'), {}), 'assert-tautology'));
  check('assertNotNull(new Api().call()) → 报', hasRule(lintCode('java', wrap('assertNotNull(new Api().call());'), {}), 'assert-tautology'));

  check('assertEquals(200, resp1.statusCode()) → 不报', !hasRule(lintCode('java', wrap('assertEquals(200, resp1.statusCode());'), {}), 'assert-tautology'));
  check('assertEquals("是", a, a) 前两个不同 → 不报', !hasRule(lintCode('java', wrap('assertEquals("是", a, a);'), {}), 'assert-tautology'));
  check('assertTrue(resp != null) → 不报', !hasRule(lintCode('java', wrap('assertTrue(resp != null);'), {}), 'assert-tautology'));
  check('assertNotNull(resp1) → 不报', !hasRule(lintCode('java', wrap('assertNotNull(resp1);'), {}), 'assert-tautology'));
  check('assertThat(locator).isVisible() → 不报', !hasRule(lintCode('java', wrap('assertThat(page.locator("#x")).isVisible();'), {}), 'assert-tautology'));

  const pyYes = lines('def test_a():', '    resp1 = 1', '    assert resp1 == resp1', '');
  check('Python assert resp1 == resp1 → 报', hasRule(lintCode('python', pyYes, {}), 'assert-tautology'));
  const pyNo = lines('def test_a():', '    resp1 = 1', '    assert resp1.status_code == 200', '');
  check('Python assert resp1.status_code == 200 → 不报', !hasRule(lintCode('python', pyNo, {}), 'assert-tautology'));
  const pyTrue = lines('def test_a():', '    assert_true(True)', '');
  check('Python assert_true(True) → 报', hasRule(lintCode('python', pyTrue, {}), 'assert-tautology'));

  /* 注释里提到的断言不算 */
  const inComment = wrap('// 不能写 assertEquals(resp1, resp1) 这种', 'page.navigate("/x");');
  check('注释里的 assertEquals(resp1, resp1) → 不报', !hasRule(lintCode('java', inComment, {}), 'assert-tautology'));
}

/* ============================================================
 * 7. empty-body：方法体为空
 * ============================================================ */
{
  const javaEmpty = lines(
    'public class T {',
    '    @Test',
    '    public void testNothing() {',
    '        // 待补充',
    '    }',
    '}'
  );
  const r = lintCode('java', javaEmpty, {});
  check('Java 空方法体（只剩注释）→ 报', hasRule(r, 'empty-body'));
  check('empty-body 的 line 指向方法签名（3）', firstOf(r, 'empty-body').line === 3, firstOf(r, 'empty-body'));
  check('empty-body 的 severity 是 mid', firstOf(r, 'empty-body').severity === 'mid', firstOf(r, 'empty-body'));

  const javaFull = lines('public class T {', '    @Test', '    public void testX() {', '        page.navigate("/x");', '    }', '}');
  check('Java 有代码的方法 → 不报', !hasRule(lintCode('java', javaFull, {}), 'empty-body'));

  /* catch 块里只有注释，不是「空方法」，不许碰瓷 */
  const javaCatch = lines(
    'public class T {',
    '    @Test',
    '    public void testX() {',
    '        try {',
    '            page.navigate("/x");',
    '        } catch (Exception ignored) {',
    '            // 截图失败不能盖住用例本身的失败',
    '        }',
    '    }',
    '}'
  );
  check('catch 块只有注释 → 不报（只查测试方法）', !hasRule(lintCode('java', javaCatch, {}), 'empty-body'));

  const pyEmpty = lines('import requests', '', '', 'def test_nothing():', '    # 待补充', '    pass', '');
  const rp = lintCode('python', pyEmpty, {});
  check('Python 空函数体（只剩注释和 pass）→ 报', hasRule(rp, 'empty-body'));
  check('Python empty-body 的 line 指向 def（4）', firstOf(rp, 'empty-body').line === 4, firstOf(rp, 'empty-body'));

  const pyFull = lines('def test_x():', '    # 1. 调用接口', '    resp = requests.get("http://x")', '');
  check('Python 有代码的函数 → 不报', !hasRule(lintCode('python', pyFull, {}), 'empty-body'));

  const pyTwo = lines('def test_a():', '    resp = requests.get("http://x")', '', 'def test_b():', '    pass', '');
  const rt = lintCode('python', pyTwo, {});
  check('Python 两个函数只报空的那个', ofRule(rt, 'empty-body').length === 1 && firstOf(rt, 'empty-body').line === 4, rt);
}

/* ============================================================
 * 8. sleep-abuse：固定等待滥用
 * ============================================================ */
{
  const wrap = (...body) => lines('public class T {', '    @Test', '    public void t() {', ...body.map((l) => '        ' + l), '    }', '}');

  const rBig = lintCode('java', wrap('Thread.sleep(3000);'), {});
  check('Thread.sleep(3000) → 报', hasRule(rBig, 'sleep-abuse'));
  check('≥3000ms 的 severity 是 mid', firstOf(rBig, 'sleep-abuse').severity === 'mid', firstOf(rBig, 'sleep-abuse'));

  check('page.waitForTimeout(3500) → 报', hasRule(lintCode('java', wrap('page.waitForTimeout(3500);'), {}), 'sleep-abuse'));
  check('Thread.sleep(2000) 只一次 → 不报', !hasRule(lintCode('java', wrap('Thread.sleep(2000);'), {}), 'sleep-abuse'));

  const pyBig = lines('def test_a():', '    time.sleep(3)', '');
  check('Python time.sleep(3)（秒）→ 按 3000ms 报', hasRule(lintCode('python', pyBig, {}), 'sleep-abuse'));
  const pySmall = lines('def test_a():', '    time.sleep(1)', '');
  check('Python time.sleep(1) 只一次 → 不报', !hasRule(lintCode('python', pySmall, {}), 'sleep-abuse'));

  const three = lintCode('java', wrap('Thread.sleep(100);', 'Thread.sleep(100);', 'Thread.sleep(100);'), {});
  check('3 处短等待 → 3 条 sleep-abuse', ofRule(three, 'sleep-abuse').length === 3, three);
  check('3 处短等待的 severity 是 low', ofRule(three, 'sleep-abuse').every((f) => f.severity === 'low'), three);
  const two = lintCode('java', wrap('Thread.sleep(100);', 'Thread.sleep(100);'), {});
  check('2 处短等待 → 不报（阈值就是 >2）', ofRule(two, 'sleep-abuse').length === 0, two);

  /* 注释里写的 sleep 不算 */
  const inComment = wrap('// 这里以前写的是 Thread.sleep(5000)，已经换成条件等待', 'page.waitForSelector("#x");');
  check('注释里的 Thread.sleep(5000) → 不报', !hasRule(lintCode('java', inComment, {}), 'sleep-abuse'));
}

/* ============================================================
 * 9. step-count-mismatch：结构不变量（本模块价值最高的一条）
 * ============================================================ */
{
  const gen = (n) => {
    const body = [];
    for (let i = 1; i <= n; i++) {
      body.push('        // ' + i + '. 动作 ' + i);
      body.push('        page.click("#a' + i + '");');
    }
    return lines('package com.test;', 'import org.testng.annotations.Test;', '', 'public class T {', '    protected Page page;', '', '    @Test', '    public void testX() {', ...body, '    }', '}');
  };
  const steps = (n) => new Array(n).fill(0).map((_, i) => ({ actionId: 'click', params: {} }));

  const miss = lintCode('java', gen(4), { steps: steps(5), pageName: '支付页' });
  const fm = firstOf(miss, 'step-count-mismatch');
  check('勾了 5 步、代码只有 4 步 → 报', !!fm, miss);
  check('step-count-mismatch 的 severity 是 high', fm && fm.severity === 'high', fm);
  check('message 里两个数字都在（5 和 4）', fm && /5 步/.test(fm.message) && /4 步/.test(fm.message), fm && fm.message);
  check('message 带上页面名', fm && fm.message.indexOf('支付页') >= 0, fm && fm.message);
  check('line 指向 @Test 那一行（7）', fm && fm.line === 7, fm && fm.line);

  check('步数与代码一致 → 不报', !hasRule(lintCode('java', gen(3), { steps: steps(3) }), 'step-count-mismatch'));
  check('代码步数比勾选多（前置/后置额外步骤）→ 不报', !hasRule(lintCode('java', gen(5), { steps: steps(3) }), 'step-count-mismatch'));
  check('ctx.steps 缺字段 → 这条规则不跑', !hasRule(lintCode('java', gen(4), {}), 'step-count-mismatch'));
  check('ctx.steps 空数组 → 不报', !hasRule(lintCode('java', gen(4), { steps: [] }), 'step-count-mismatch'));
  check('ctx.steps 里有 null（生成器会过滤，不该算漏步）→ 不报', !hasRule(lintCode('java', gen(3), { steps: [null, { actionId: 'a' }, null, { actionId: 'b' }, { actionId: 'c' }] }), 'step-count-mismatch'));

  /* 手写代码里没有步骤注释 → 不猜（防止对着用户手写文件瞎报） */
  const handwritten = lines('public class T {', '    @Test', '    public void testX() {', '        page.navigate("/a");', '        page.click("#b");', '    }', '}');
  check('代码里没有步骤注释（手写产物）→ 不报', !hasRule(lintCode('java', handwritten, { steps: steps(9) }), 'step-count-mismatch'));

  /* 前置 / 后置的步骤注释也要能数 */
  const withSections = lines(
    'public class T {',
    '    @BeforeMethod',
    '    public void before() {',
    '        // 前置 1. 调用接口：POST /login',
    '        Response resp1 = given().when().post("/login").then().extract().response();',
    '    }',
    '    @Test',
    '    public void testX() {',
    '        // 2. 调用接口：GET /api/x',
    '        Response resp2 = given().when().get("/api/x").then().extract().response();',
    '    }',
    '}'
  );
  check('前置注释（// 前置 1.）能被数到 → 不误报', !hasRule(lintCode('java', withSections, { steps: steps(2) }), 'step-count-mismatch'));

  const pyMiss = lines('def test_x():', '    # 1. 调用接口', '    resp1 = requests.get("http://x")', '');
  const rpy = lintCode('python', pyMiss, { steps: steps(3) });
  check('Python 同样能抓（勾 3 步、代码 1 步）', hasRule(rpy, 'step-count-mismatch'));
  check('Python 版本 line 指向 def（1）', firstOf(rpy, 'step-count-mismatch').line === 1, firstOf(rpy, 'step-count-mismatch'));

  /* 空产物不猜（生成器自己会说「还没有选任何步骤」） */
  check('代码为空串但勾了步骤 → 不报（交给生成器的告警）', !hasRule(lintCode('java', '', { steps: steps(3) }), 'step-count-mismatch'));
}

/* ============================================================
 * 10. dup-var：同作用域重复声明（只查 Java）
 * ============================================================ */
{
  const dup = lines(
    'public class T {',
    '    @Test',
    '    public void t() {',
    '        String token = getToken();',
    '        String token = getToken();',
    '    }',
    '}'
  );
  const r = lintCode('java', dup, {});
  check('同一方法里两次 String token → 报', hasRule(r, 'dup-var'));
  check('dup-var 的 line 指向第二次声明（5）', firstOf(r, 'dup-var').line === 5, firstOf(r, 'dup-var'));
  check('dup-var 的 severity 是 mid', firstOf(r, 'dup-var').severity === 'mid', firstOf(r, 'dup-var'));

  const diffMethods = lines(
    'public class T {',
    '    @BeforeMethod',
    '    public void before() {',
    '        String token = getToken();',
    '    }',
    '    @Test',
    '    public void t() {',
    '        String token = getToken();',
    '    }',
    '}'
  );
  check('两个方法各声明一次同名变量 → 不报（不是同一作用域）', !hasRule(lintCode('java', diffMethods, {}), 'dup-var'));

  const nested = lines(
    'public class T {',
    '    @Test',
    '    public void t() {',
    '        String token = getToken();',
    '        if (token != null) {',
    '            String token2 = token;',
    '        }',
    '        int count = 1;',
    '    }',
    '}'
  );
  check('嵌套块里另声明不同名变量 → 不报', !hasRule(lintCode('java', nested, {}), 'dup-var'));

  const pyDup = lines('def test_a():', '    resp = 1', '    resp = 2', '');
  check('Python 重复赋值是合法的 → 不报', !hasRule(lintCode('python', pyDup, {}), 'dup-var'));

  /* 字段声明不算局部变量 */
  const fieldThenLocal = lines(
    'public class T {',
    '    protected String token = "";',
    '    @Test',
    '    public void t() {',
    '        String token = getToken();',
    '    }',
    '}'
  );
  check('字段 + 方法内局部同名 → 不报（只查方法体内部）', !hasRule(lintCode('java', fieldThenLocal, {}), 'dup-var'));
}

/* ============================================================
 * 11. assert-before-request：顺序不变量
 * ============================================================ */
{
  const before = lines(
    'public class T {',
    '    @Test',
    '    public void t() {',
    '        assertEquals(200, resp1.statusCode());',
    '        page.navigate("/api/x");',
    '    }',
    '}'
  );
  const r = lintCode('java', before, {});
  check('断言排在导航之前 → 报', hasRule(r, 'assert-before-request'));
  check('assert-before-request 的 line 指向断言行（4）', firstOf(r, 'assert-before-request').line === 4, firstOf(r, 'assert-before-request'));
  check('assert-before-request 的 severity 是 mid', firstOf(r, 'assert-before-request').severity === 'mid', firstOf(r, 'assert-before-request'));

  const after = lines('public class T {', '    @Test', '    public void t() {', '        page.navigate("/api/x");', '        assertEquals(200, resp1.statusCode());', '    }', '}');
  check('断言在请求之后 → 不报', !hasRule(lintCode('java', after, {}), 'assert-before-request'));

  const onlyAssert = lines('public class T {', '    @Test', '    public void t() {', '        assertEquals(200, resp1.statusCode());', '    }', '}');
  check('只有断言、没有任何请求 → 不报（不猜）', !hasRule(lintCode('java', onlyAssert, {}), 'assert-before-request'));

  /* import 行里的 assertThat 不许被当成断言 */
  const withImport = lines(
    'package com.test;',
    'import static com.microsoft.playwright.assertions.PlaywrightAssertions.assertThat;',
    'public class T {',
    '    @Test',
    '    public void t() {',
    '        page.navigate("/x");',
    '        assertThat(page.locator("#a")).isVisible();',
    '    }',
    '}'
  );
  check('import static ... assertThat 不被当断言 → 不报', !hasRule(lintCode('java', withImport, {}), 'assert-before-request'));

  const pyBefore = lines('def test_a():', '    assert resp1.status_code == 200', '    resp1 = requests.get("http://x")', '');
  check('Python 断言在 requests 之前 → 报', hasRule(lintCode('python', pyBefore, {}), 'assert-before-request'));
  const pyAfter = lines('def test_a():', '    resp1 = requests.get("http://x")', '    assert resp1.status_code == 200', '');
  check('Python 断言在 requests 之后 → 不报', !hasRule(lintCode('python', pyAfter, {}), 'assert-before-request'));
}

/* ============================================================
 * 12. 排序 / 去重 / 稳定性 / 不改入参
 * ============================================================ */
{
  /* 一个「哪儿都不对」的文件：故意让多条规则在多个行号上命中 */
  const messy = lines(
    'package com.test;',
    'import org.testng.annotations.Test;',
    'public class T {',
    '    protected Page page;',
    '',
    '    @Test',
    '    public void testX() {',
    '        // 1. 打开地址 /pay',
    '        page.navigate("/pay");',
    '        // 2. 切进 iframe：2444',
    '        FrameLocator frame = page.frameLocator("2444");',
    '        // 3. 等一会儿',
    '        Thread.sleep(5000);',
    '        // 4. 断言',
    '        assertEquals(resp1, resp1);',
    '        // 5. 点击',
    '        page.click("#ok");',
    '    }',
    '}'
  );
  const r = lintCode('java', messy, { steps: new Array(6).fill(0).map(() => ({ actionId: 'click' })), pageName: '支付页' });
  check('坏文件同时命中多条规则', r.length >= 4, r);
  check('结果按 line 升序', r.every((f, i) => i === 0 || r[i - 1].line <= f.line), r.map((f) => f.line));
  check(
    '同一 line 上按 ruleId 升序',
    r.every((f, i) => i === 0 || r[i - 1].line !== f.line || r[i - 1].ruleId <= f.ruleId),
    r.map((f) => f.line + ':' + f.ruleId)
  );

  const twice = lintCode('java', messy, { steps: new Array(6).fill(0).map(() => ({ actionId: 'click' })), pageName: '支付页' });
  check('同样输入两次调用，结果完全一致（稳定）', JSON.stringify(r) === JSON.stringify(twice), twice);
  check('line 相同时不会重复报同一条规则', JSON.stringify(r.map((f) => f.ruleId + '|' + f.line)) === JSON.stringify(Array.from(new Set(r.map((f) => f.ruleId + '|' + f.line)))), r.map((f) => f.ruleId + '|' + f.line));

  /* 不改入参 */
  const ctx = { steps: [{ actionId: 'click' }], pomMode: 'none', frameCount: 1, pageName: '登录页' };
  const snapshot = JSON.stringify(ctx);
  lintCode('java', messy, ctx);
  check('不改 ctx（深比较）', JSON.stringify(ctx) === snapshot, ctx);

  /* 同一位置多次命中要去重：三处 sleep + 一条 step-count 混在同一个文件里也只各报一条 */
  const dupLine = lines('public class T {', '    @Test', '    public void t() {', '        Thread.sleep(5000); Thread.sleep(5000);', '    }', '}');
  const rd = lintCode('java', dupLine, {});
  check('同一行里两次 Thread.sleep(5000) → 只留一条', ofRule(rd, 'sleep-abuse').length === 1, rd);
}

/* ============================================================
 * 13. 零依赖契约（shared/ 带 Node 依赖会让前端构建失败）
 * ============================================================ */
{
  const src = fs.readFileSync(LINT, 'utf8');
  check('不 require electron', !/require\(\s*['"]electron['"]\s*\)/.test(src));
  check('不 require fs / path / os', !/require\(\s*['"](fs|path|os|node:fs|node:path)['"]\s*\)/.test(src));
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const reqs = [...code.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
  check('一条 require 都没有（纯函数模块）', reqs.length === 0, reqs);
  check('不碰全局状态（没有 process / window / document）', !/\b(?:process|window|document)\s*\./.test(code));
}

/* ============================================================
 * 14. 真实产物零误报（调生成器真跑，不手搓样本）
 * ============================================================
 * 上面的正例反例都是手写的；手写样本天然贴合规则，所以「零误报」必须在**真产物**上验。
 * 这里直接调 shared/uiStepGen.js 生成完整文件再体检 —— 误报一旦出现，这一组先红。
 * 忘了这一步的后果很具体：改一条规则正则，手写样本全绿，真实产物却满屏标红。
 */
{
  const gen = require('../shared/uiStepGen.js');

  const STEPS = [
    { actionId: 'goto', params: { url: '/login' } },
    { actionId: 'frame-enter', params: { selector: 'iframe#pay' } },
    { actionId: 'fill', params: { el: '#user', text: 'admin' } },
    { actionId: 'frame-exit', params: {} },
    { actionId: 'click', params: { el: '#login' } },
    { actionId: 'assert-visible', params: { el: '.welcome' } }
  ];

  for (const lang of ['java', 'python']) {
    const r = gen.generateSteps({ steps: STEPS, lang, pomMode: 'none', pageName: '登录页' });
    const f = lintCode(lang, r.code, { steps: STEPS, pageName: '登录页', pomMode: 'none' });
    check('真产物（' + lang + '，含 iframe 切进切出）零误报', f.length === 0, f);
  }

  /* POM 两档也跑一遍：POM 产物最容易碰瓷（页面对象调用 + 帧内定位混在一起） */
  for (const pomMode of ['generated', 'existing']) {
    const s = [
      { actionId: 'goto', params: { url: '/login' } },
      { actionId: 'click', params: { el: '#login' } }
    ];
    const r = gen.generateSteps({ steps: s, lang: 'java', pomMode, pageName: 'login' });
    const f = lintCode('java', r.code, { steps: s, pomMode, pageName: 'login' });
    check('真产物（POM ' + pomMode + '）零误报', f.length === 0, f);
  }

  /* 真 bug ①：少写 `#` 的 iframe 选择器 —— 从生成器一路走到体检 */
  const badSteps = [
    { actionId: 'frame-enter', params: { selector: '2444' } },
    { actionId: 'click', params: { el: '#x' } }
  ];
  const bad = gen.generateSteps({ steps: badSteps, lang: 'java', pomMode: 'none', pageName: '支付页' });
  const badFind = lintCode('java', bad.code, { steps: badSteps, pageName: '支付页' });
  check(
    '真 bug ①端到端：selector="2444" → selector-shape/high',
    !!firstOf(badFind, 'selector-shape') && firstOf(badFind, 'selector-shape').severity === 'high',
    badFind
  );

  /* 真 bug ②：切进去又马上退出、中间没有帧内操作 → 空转 */
  const emptyFrame = [
    { actionId: 'frame-enter', params: { selector: 'iframe#pay' } },
    { actionId: 'frame-exit', params: {} }
  ];
  const ef = gen.generateSteps({ steps: emptyFrame, lang: 'java', pomMode: 'none', pageName: '支付页' });
  check('真 bug ②端到端：切进 iframe 后没有帧内操作 → frame-unused', !!firstOf(lintCode('java', ef.code, { steps: emptyFrame }), 'frame-unused'), lintCode('java', ef.code, { steps: emptyFrame }));

  /* 结构不变量：界面勾了 6 步、代码只生成 2 步 → 必须报 */
  const twoSteps = gen.generateSteps({ steps: STEPS.slice(0, 2), lang: 'java', pomMode: 'none', pageName: '支付页' });
  const mismatch = lintCode('java', twoSteps.code, { steps: STEPS, pageName: '支付页' });
  check('真产物：界面步骤数多于代码步数 → step-count-mismatch', !!firstOf(mismatch, 'step-count-mismatch'), mismatch);

  /* 反向：界面步数少于代码步数（前置/后置多出来的注释）不许报 */
  const more = lintCode('java', gen.generateSteps({ steps: STEPS, lang: 'java', pomMode: 'none', pageName: '登录页' }).code, { steps: STEPS.slice(0, 2), pageName: '登录页' });
  check('反向：界面步数少于代码步数时不报 step-count（不误伤前置/后置注释）', !hasRule(more, 'step-count-mismatch'), more);
}

/* ============================================================
 * 汇总
 * ============================================================ */
const failed = results.filter((r) => !r.ok);
console.log('===== 生成代码体检测试 =====');
for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
console.log('\n套件 ' + results.length + ' 项判定：' + (results.length - failed.length) + ' 通过 / ' + failed.length + ' 失败');
console.log((results.length - failed.length) + '/' + results.length + ' passed');
process.exit(failed.length ? 1 : 0);
