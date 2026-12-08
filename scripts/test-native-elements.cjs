'use strict';
/**
 * 附加原生元件（v0.77.0）
 *
 * 背景：把 Groovy 脚本当附加代码塞进 jmx 有三个真问题：
 *   1. JSON 提取器挂到每个采样器上，第二个接口响应里没这个字段就把好值覆盖成默认值；
 *   2. 脚本会拖慢压测机，而且报告里看不出是什么元件；
 *   3. JMeter 本来就有对应元件（JSON 提取器 / JSON 断言 / 状态码断言 / 响应体断言 / RT 断言）。
 * 所以新增 shared/jmxElements.js 和 jmxgen 的 nativeElements 通道，这个套件锁契约。
 *
 * 覆盖：
 *   1) 元件注册表与参数校验的边界；
 *   2) 生成 XML 的属性名、test_type 数值（这两个是最容易抄错的地方）；
 *   3) 转义：属性值必须转义引号，文本节点不转义（否则 Groovy 代码变得不可读）；
 *   4) appliesTo 作用范围：只挂某个接口 / 越界降级 + 警告；
 *   5) 模板 → 元件映射（nativeOf）与「没有原生替代」的明确区分；
 *   6) IPC 与 mock 两边都透传 nativeElements（否则「预览有、保存丢」）。
 */
const fs = require('fs');
const path = require('path');

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const el = require('../shared/jmxElements.js');
const gen = require('../shared/jmxgen.js');
const st = require('../shared/scriptTemplates.js');

const api = (n) => ({ data: { name: n, method: 'GET', url: 'http://127.0.0.1:8080/' + n, headers: '', body: '', bodyType: 'none' } });

/* ============================================================
 * 1. 注册表
 * ============================================================ */
check('有 5 个原生元件', el.ELEMENT_KEYS.length === 5, el.ELEMENT_KEYS);
for (const key of el.ELEMENT_KEYS) {
  const d = el.getElement(key);
  check('元件 ' + key + ' 有 tag/label/fields', !!(d && d.tag && d.label && Array.isArray(d.fields)));
  check('元件 ' + key + ' 有位置声明', !!(d && (d.position === 'assertion' || d.position === 'post' || d.position === 'pre')));
}
check('不存在的元件返回 null', el.getElement('nope') === null);

/* ============================================================
 * 2. 参数校验
 * ============================================================ */
{
  const bad = el.normalizeValues('jsonExtractor', { varName: '', jsonPath: '$.a' });
  check('变量名为空 → 报错', bad.ok === false && /变量名/.test(bad.message), bad);
  const noDollar = el.normalizeValues('jsonExtractor', { varName: 't', jsonPath: 'data.token' });
  check('JSON 路径不以 $ 开头 → 报错', noDollar.ok === false && /要以 \$ 开头/.test(noDollar.message), noDollar);
  const okPath = el.normalizeValues('jsonExtractor', { varName: 't', jsonPath: '$.data.token' });
  check('合法参数通过', okPath.ok === true, okPath);
  check('未填的可选项用元件默认值', okPath.values && okPath.values.matchNo === '1', okPath.values);

  const z = el.normalizeValues('rtAssert', { limit: '0' });
  check('RT 上限 0 → 报错', z.ok === false && /大于 0/.test(z.message), z);
  const nan = el.normalizeValues('rtAssert', { limit: 'abc' });
  check('RT 上限非数字 → 报错', nan.ok === false, nan);
  const goodRt = el.normalizeValues('rtAssert', { limit: '800.6' });
  check('RT 上限四舍五入', goodRt.ok && goodRt.values.limit === '801', goodRt.values);

  const unknown = el.normalizeValues('nope', {});
  check('不认识的元件类型 → 报错', unknown.ok === false, unknown);
}

/* ============================================================
 * 3. 生成的 XML：属性名与数值
 *     这两个抄错了 JMeter 不会报错，只会「断言不生效」，属于最难自查的错
 * ============================================================ */
{
  const xml = el.elementXml({ kind: 'statusAssert', values: { expected: '200' } }, 1);
  check('状态码断言用 Asserion.test_strings（JMeter 自己的拼写错）', xml.indexOf('name="Asserion.test_strings"') > 0);
  check('状态码断言 test_field = Assertion.response_code', xml.indexOf('>Assertion.response_code<') > 0);
  // EQUALS = 8
  check('状态码断言用 EQUALS(8)', xml.indexOf('name="Assertion.test_type">8<') > 0);

  const inv = el.elementXml({ kind: 'statusAssert', values: { expected: '200', invert: true } }, 1);
  // EQUALS | NOT = 12
  check('反向 = EQUALS|NOT = 12', inv.indexOf('name="Assertion.test_type">12<') > 0);

  const body = el.elementXml({ kind: 'bodyAssert', values: { keyword: 'x' } }, 1);
  // CONTAINS = 2
  check('响应体包含用 CONTAINS(2)', body.indexOf('name="Assertion.test_type">2<') > 0);
  check('响应体断言 test_field = Assertion.response_data', body.indexOf('>Assertion.response_data<') > 0);

  const ext = el.elementXml({ kind: 'jsonExtractor', values: { varName: 't', jsonPath: '$.a' } }, 1);
  check('JSON 提取器含 4 个属性', ['referenceNames', 'jsonPathExprs', 'defaultValues', 'match_numbers'].every((k) => ext.indexOf('JSONPostProcessor.' + k) > 0), ext);

  const ja = el.elementXml({ kind: 'jsonAssert', values: { jsonPath: '$.code', expected: '0' } }, 1);
  check('JSON 断言有 EXPECTED_VALUE 时 JSONVALIDATION=true', ja.indexOf('name="JSONVALIDATION">true<') > 0, ja);
  const ja2 = el.elementXml({ kind: 'jsonAssert', values: { jsonPath: '$.code', expected: '' } }, 1);
  check('只校验存在时 JSONVALIDATION=false', ja2.indexOf('name="JSONVALIDATION">false<') > 0, ja2);

  const rt = el.elementXml({ kind: 'rtAssert', values: { limit: '500' } }, 1);
  check('RT 断言写 DurationAssertion.duration', rt.indexOf('DurationAssertion.duration">500<') > 0);
}

/* ============================================================
 * 4. 转义：属性 vs 文本节点
 *     属性里的 " 不转义会把属性截断；文本节点转义了 Groovy 代码就没法读
 * ============================================================ */
{
  const xml = el.elementXml({ kind: 'bodyAssert', values: { keyword: '<a & b> "q"' } }, 1);
  check('& 被转义', xml.indexOf('&amp;') > 0);
  check('< 被转义', xml.indexOf('&lt;') > 0);
  const testnameLine = xml.split('\n').find((l) => l.indexOf('testname=') >= 0) || '';
  check('testname 属性里的引号被转义', testnameLine.indexOf('&quot;') > 0, testnameLine.trim());
  const textLine = xml.split('\n').find((l) => l.indexOf('stringProp name=') >= 0) || '';
  check('文本节点里的引号保持原样', textLine.indexOf('&quot;') < 0, textLine.trim());
}

/* ============================================================
 * 5. jmxgen 接线：位置、作用范围、警告
 * ============================================================ */
{
  const one = gen.generateJmx({
    apis: [api('a')],
    nativeElements: [{ kind: 'jsonExtractor', values: { varName: 'token', jsonPath: '$.data.token' } }]
  });
  check('单个接口生成 JSONPostProcessor', one.xml.indexOf('<JSONPostProcessor') > 0);
  check('提取器挂在采样器的 hashTree 里（不是孤儿）', /<\/HTTPSamplerProxy>\s*<hashTree>[\s\S]*<JSONPostProcessor/.test(one.xml));

  const two = gen.generateJmx({
    apis: [api('a'), api('b')],
    nativeElements: [{ kind: 'jsonExtractor', values: { varName: 'token', jsonPath: '$.data.token' }, appliesTo: '1' }]
  });
  check('appliesTo=1 只生成 1 个提取器', (two.xml.match(/<JSONPostProcessor/g) || []).length === 1);
  const idxB = two.xml.indexOf('testname="b"');
  check('提取器挂在第 2 个接口之后', idxB > 0 && two.xml.indexOf('<JSONPostProcessor') > idxB);

  const over = gen.generateJmx({
    apis: [api('a')],
    nativeElements: [{ kind: 'jsonExtractor', values: { varName: 'token', jsonPath: '$.data.token' }, appliesTo: '5' }]
  });
  check('越界的 appliesTo 不静默丢', over.xml.indexOf('<JSONPostProcessor') > 0);
  check('越界时给出警告', (over.warnings || []).some((w) => /只有 1 个接口/.test(w)), over.warnings);

  const bad = gen.generateJmx({ apis: [api('a')], nativeElements: [{ kind: 'jsonAssert', values: { jsonPath: 'code' } }] });
  check('参数不合格 → 不生成元件', bad.xml.indexOf('JSONPathAssertion') < 0);
  check('参数不合格 → 警告说明原因', (bad.warnings || []).some((w) => /附加元件没生成/.test(w)), bad.warnings);

  const none = gen.generateJmx({ apis: [api('a')] });
  check('不传 nativeElements 时行为不变（只有内置状态码断言）', (none.xml.match(/<ResponseAssertion/g) || []).length === 1);
  check('不传 nativeElements 时没有警告', (none.warnings || []).length === 0, none.warnings);

  // pre 位置：目前 5 个元件都没有 pre，这里锁住「位置分流」不会把它们误放
  const positions = el.ELEMENT_KEYS.map((k) => el.positionOf(k));
  check('提取类在 post 位置', el.positionOf('jsonExtractor') === 'post');
  check('断言类在 assertion 位置', el.positionOf('jsonAssert') === 'assertion' && el.positionOf('rtAssert') === 'assertion');
  check('位置只有合法取值', positions.every((p) => p === 'assertion' || p === 'post' || p === 'pre'), positions);
}

/* ============================================================
 * 6. 模板 → 元件映射
 * ============================================================ */
{
  const five = ['assert-code', 'assert-body-contains', 'assert-json-field', 'assert-response-time', 'extract-token'];
  for (const id of five) {
    const n = st.nativeOf(id);
    check('模板 ' + id + ' 有原生元件', n.ok === true && !!n.element, n);
    if (n.ok) {
      const v = el.normalizeValues(n.element, n.values);
      check('模板 ' + id + ' 的参数元件能接受', v.ok === true, v);
    }
  }

  const et = st.nativeOf('extract-token');
  check('extract-token → jsonExtractor', et.element === 'jsonExtractor');
  check('extract-token 的 jsonPath 补了 $. 前缀', et.values && et.values.jsonPath === '$.data.token', et.values);
  check('extract-token 的变量名用元件默认值', et.values && et.values.varName === 'token', et.values);

  const bd = st.nativeOf('assert-body-contains');
  check('bodyAssert 的引号被还原成真实字符', bd.values && bd.values.keyword === '"code":0', bd.values);

  // 没有原生替代的模板必须和「不存在的模板」区分开
  for (const id of ['sign-md5', 'random-data', 'conditional-skip', 'read-file-to-var', 'extract-write-file']) {
    const n = st.nativeOf(id);
    check('模板 ' + id + ' 明确「没有原生替代」', n.ok === false && n.message === '', n);
  }
  const missing = st.nativeOf('no-such-template');
  check('不存在的模板 id 要报错（不是当成没有原生）', missing.ok === false && missing.message.length > 0, missing);
}

/* ============================================================
 * 7. 接线：IPC / mock / 界面 / 抽屉 都透传 nativeElements
 *     「预览有、保存丢」是这类功能最常见的回归
 * ============================================================ */
{
  const ipc = read('electron/ipc/ipc-jmx.js');
  const previewPart = ipc.slice(ipc.indexOf("handle('jmxgen:preview'"), ipc.indexOf("handle('jmxgen:save'"));
  const savePart = ipc.slice(ipc.indexOf("handle('jmxgen:save'"));
  check('预览透传 nativeElements', previewPart.indexOf('nativeElements: payload.nativeElements') > 0);
  check('保存透传 nativeElements', savePart.indexOf('nativeElements: payload.nativeElements') > 0);

  const page = read('src/pages/ScriptGenPage.tsx');
  check('页面有附加元件状态', page.indexOf('useState<NativeElement[]>') > 0);
  /*
   * payload 是在调 api.jmxgenPreview / jmxgenSave 之前就拼好的，
   * 所以不能从调用点往后找 —— 那永远找得到 0 次（第一版测试就是这么错的）。
   * 这里只认「整个文件里刚好两处 payload 带 nativeElements」。
   */
  const nativeCalls = (page.match(/nativeElements: buildNatives\(\)/g) || []).length;
  check('预览与保存两处 payload 都带 nativeElements', nativeCalls === 2, nativeCalls);
  check('生成预览用 jmxgenPreview', page.indexOf('api.jmxgenPreview(') > 0);
  check('保存用 jmxgenSave', page.indexOf('api.jmxgenSave(') > 0);
  check('页面渲染「附加元件」区', page.indexOf('附加元件（推荐，JMeter 原生）') > 0);
  check('页面把 onPickNative 交给抽屉', page.indexOf('onPickNative={pickTemplateAsNative}') > 0);

  const drawer = read('src/components/ScriptTemplatesDrawer.tsx');
  check('抽屉接受 onPickNative', drawer.indexOf('onPickNative?:') > 0);
  check('抽屉按模板的 native 声明决定是否显示按钮', drawer.indexOf('!!(active && active.native)') > 0);

  const mock = read('src/mockApi.ts');
  check('mock 预览用真实生成器', mock.indexOf('generateJmx({') > 0 && mock.indexOf("require('../shared/jmxgen')") < 0);
}

/* ============================================================
 * 输出
 * ============================================================ */
const pass = results.filter((r) => r.ok).length;
const fail = results.length - pass;
for (const r of results) {
  if (!r.ok) console.log('  FAIL  ' + r.name + (r.extra ? '  → ' + r.extra : ''));
}
/*
 * 汇总行必须是 `X/Y passed` —— run-unit.cjs 靠这个正则统计，
 * 写成中文「78/78 通过」会被判成「零断言」直接 FAIL（第一版就是这么挂的）。
 */
console.log(`\n附加原生元件：${pass}/${results.length} passed` + (fail ? `，${fail} failed` : ''));
module.exports = { results, pass, fail };
