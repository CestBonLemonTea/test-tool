'use strict';
/**
 * JMeter .jmx 脚本生成器。
 *
 * ============================================================
 * 设计要点
 * ============================================================
 * 1. **纯 XML 模板，不用 JMeter Java API**
 *    Node 里没有 Java API，而且 XML 模板更简单可控。
 *    生成的是标准 jmx，JMeter GUI 能直接打开。
 *
 * 2. **生成的结构必须能被自己的解析器解析**
 *    electron/jmx.js 的 parseJmx 是校验标准。
 *    结构：元素 + 紧跟一个 hashTree，hashTree 里是子元素。
 *
 * 3. **支持多接口组合**
 *    一个线程组下挂多个采样器（按顺序执行）。
 *
 * 4. **域名/端口用 JMeter 属性占位**
 *    `${__P(host,127.0.0.1)}` 可以在命令行用 -Jhost=xxx 覆盖，
 *    这样同一份 jmx 能跑不同环境。
 */

// CSV 绝对路径改写（纯字符串，渲染进程也能跑）
const jmxCsv = require('./jmxCsv');
const jmxElements = require('./jmxElements');
// 场景预设里的「集合点校验」——和 UI 用同一份判断，避免界面说不卡、生成出来卡死
const presets = require('./jmxPresets');

/** XML 转义 */
function esc(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * 把整段脚本包进 CDATA。
 *
 * 为什么不用 esc 直接塞正文：esc 出来的源码里全是 `&quot;` / `&amp;&amp;`，
 * 肉眼读不了，从文件里复制出来的也是实体。CDATA 里放原文，JMeter 与本产品的
 * @xmldom 解析器读回来是同一份文本（实测两种写法解析结果逐字节一致，见
 * scripts/test-jmxgen.cjs 的「CDATA 往返」）。
 *
 * `]]>` 必须切开：CDATA 遇到它会提前闭合，剩下的 `>` 掉到正文里就是坏 XML。
 * 标准拆法是 `]]]]><![CDATA[>`，两段拼起来解析回来仍是 `]]>`。
 *
 * 只给 script 正文用；属性值（testname 等）仍走 esc —— 属性里不能放 CDATA。
 */
function cdata(s) {
  const text = String(s === undefined || s === null ? '' : s);
  return '<![CDATA[' + text.split(']]>').join(']]]]><![CDATA[>') + ']]>';
}

/** 缩进 */
function pad(n) {
  return ' '.repeat(n * 2);
}

/**
 * 解析 URL，拆成 domain / port / path / protocol。
 * @param {string} raw
 */
function splitUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) return { protocol: 'http', domain: '', port: '', path: '/', query: '' };

  // 没有协议时补 http://
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'http://' + s;

  try {
    const u = new URL(s);
    const protocol = u.protocol.replace(':', '') || 'http';
    const domain = u.hostname || '';
    const port = u.port || (protocol === 'https' ? '443' : '80');
    const path = u.pathname || '/';
    const query = u.search ? u.search.slice(1) : '';
    return { protocol, domain, port, path, query };
  } catch (e) {
    // URL 不合法，退回手工拆
    const m = /^(?:([a-z]+):\/\/)?([^/?#]+)(\/[^?#]*)?(?:\?([^#]*))?/i.exec(s);
    return {
      protocol: (m && m[1]) || 'http',
      domain: (m && m[2]) || '',
      port: '',
      path: (m && m[3]) || '/',
      query: (m && m[4]) || ''
    };
  }
}

/**
 * 解析接口记录的 body，转成 JMeter 参数对。
 *
 * 形状见 generateJmx 上方的 JmxApiRecord：库里存的是 { data: {...} }，
 * 这里读的是已经摊平的那层（调用方负责摊）。
 *
 * @param {{bodyType?: string, body?: string}} api
 * @returns {Array<{name: string, value: string, useEquals: boolean, isBody?: boolean}>}
 */
function bodyParams(api) {
  const bodyType = String(api.bodyType || 'none');
  const body = String(api.body || '');
  const out = [];

  if (bodyType === 'x-www-form-urlencoded' || bodyType === 'form-data') {
    for (const seg of body.split('&')) {
      const s = seg.trim();
      if (!s) continue;
      const i = s.indexOf('=');
      if (i <= 0) continue;
      out.push({
        name: decodeURIComponent(s.slice(0, i)),
        value: decodeURIComponent(s.slice(i + 1)),
        // form-data 有文件字段时用 FILE 类型
        useEquals: true
      });
    }
    return out;
  }

  if (bodyType === 'json' && body) {
    // JSON body 整段作为一个参数（JMeter 里叫 body_data）
    out.push({ name: '', value: body, useEquals: false, isBody: true });
    return out;
  }

  // 其他类型：原样作为 body
  if (body) out.push({ name: '', value: body, useEquals: false, isBody: true });
  return out;
}

/**
 * 解析 headers 文本成键值对。
 * @param {string} text
 */
function headerPairs(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    const i = t.indexOf(':');
    if (i <= 0) continue;
    out.push({ name: t.slice(0, i).trim(), value: t.slice(i + 1).trim() });
  }
  return out;
}

/* ============================================================
 * 附加 JSR223 元件（v0.44.0）
 * ============================================================
 * 需求：脚本生成页「无法编辑断言」。
 * 模板抽屉里的断言/提取代码要能直接进 jmx，而不是只能复制。
 *
 * 只支持 3 个位置，正好覆盖 JMeter 里「代码能待的地方」：
 *   assertion → JSR223 断言（校验结果）
 *   pre       → JSR223 前置处理器（改请求前准备数据）
 *   post      → JSR223 后置处理器（拿响应、存变量）
 * 都用 Groovy（JMeter 官方推荐，BeanShell 已停维护）。
 * ============================================================ */

/** 位置 → JMeter 元件定义 */
const EXTRA_ELEMENT_SPECS = {
  assertion: { tag: 'JSR223Assertion', label: '附加断言' },
  pre: { tag: 'JSR223PreProcessor', label: '附加前置处理' },
  post: { tag: 'JSR223PostProcessor', label: '附加后置处理' }
};

/**
 * 从 nativeElements 里挑出要挂在第 index 个采样器下的元件。
 *
 * appliesTo 语义：
 *   ''    → 每个采样器都挂
 *   '0'   → 只挂第 1 个采样器
 *   已经越界的数字（接口少了之后留下的）→ 当 '' 处理，并在 warnings 里说明。
 *   为什么不当成丢弃：用户选了「只给第 3 个接口提取 token」，然后删到 2 个接口，
 *   静默丢掉会让生成的脚本少一个提取器、后面 ${token} 全是字面量，比多挂更危险。
 *
 * @param {Array<{kind: string, values: import('./jmxElements').ElementValues, summary: string, appliesTo: string}>} natives normalizeNative 的产物
 * @param {number} index 当前采样器序号（0 起）
 * @param {number} total 采样器总数
 * @returns {{list: Array<{kind: string, values: import('./jmxElements').ElementValues, summary: string, appliesTo: string}>, notes: string[]}}
 */
function pickNatives(natives, index, total) {
  const list = [];
  const notes = [];
  for (const it of natives || []) {
    const a = String(it.appliesTo == null ? '' : it.appliesTo);
    if (!a) { list.push(it); continue; }
    const n = Number(a);
    if (!Number.isFinite(n) || n < 0) { list.push(it); continue; }
    if (n >= total) {
      notes.push('「' + it.summary + '」原本只挂第 ' + (n + 1) + ' 个接口，但当前只有 ' + total + ' 个接口，已改为对每个接口生效。');
      list.push(it);
      continue;
    }
    if (n === index) list.push(it);
  }
  return { list, notes };
}

/**
 * 清洗 extraElements 入参：类型不认识 / 代码为空的一律丢掉。
 *
 * 为什么要清洗而不是直接拼：这段代码是用户手填/从模板塞进来的，
 * 空行、误点「添加」留下的空项都很常见，直接生成会得到一堆空脚本元件。
 *
 * @param {Array<{type?: string, code?: string, name?: string}>} list
 * @returns {Array<{kind: string, tag: string, label: string, code: string, name: string}>}
 */
function normalizeExtras(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const spec = EXTRA_ELEMENT_SPECS[String(item.type || '')];
    if (!spec) continue;
    const code = String(item.code == null ? '' : item.code);
    if (!code.trim()) continue;
    out.push({
      kind: String(item.type),
      tag: spec.tag,
      label: spec.label,
      code,
      name: String(item.name || '').trim()
    });
  }
  return out;
}

/**
 * 生成一个 JSR223 元件的 XML（含紧跟的 hashTree）。
 *
 * @param {{kind: string, tag: string, label: string, code: string, name: string}} extra normalizeExtras 的产物
 * @param {number} depth 缩进层级
 */
function extraXml(extra, depth) {
  const p = pad(depth);
  // 有来源模板名就用它当 testname（JMeter 树里能认出是哪段代码），没有就用元件类型名
  const testname = extra.name || extra.label;
  return [
    `${p}<${extra.tag} guiclass="TestBeanGUI" testclass="${extra.tag}" testname="${esc(testname)}" enabled="true">`,
    `${p}  <stringProp name="scriptLanguage">groovy</stringProp>`,
    `${p}  <stringProp name="parameters"></stringProp>`,
    `${p}  <stringProp name="filename"></stringProp>`,
    `${p}  <stringProp name="script">${cdata(extra.code)}</stringProp>`,
    // cacheKey=true：没有 filename 时每次迭代都会重新编译，脚本里引用变量才拿得到新值
    `${p}  <boolProp name="cacheKey">true</boolProp>`,
    `${p}</${extra.tag}>`,
    `${p}<hashTree/>`
  ].join('\n');
}

/**
 * 生成 HTTP 采样器的 XML。
 *
 * @param {{method?: string, url?: string, name?: string, headers?: string, body?: string, bodyType?: string}} api 接口记录 data
 * @param {number} depth 缩进层级
 * @param {number} rtLimit RT 上限（毫秒，0 = 不生成持续时间断言）
 * @param {Array<{kind: string, tag: string, label: string, code: string, name: string}>} [extras] 附加 JSR223 元件（normalizeExtras 的产物，已清洗）
 * @param {Array<{kind: string, values: import('./jmxElements').ElementValues, summary: string, appliesTo: string}>} [natives] 附加原生元件（本采样器要挂的那部分，已按 appliesTo 过滤）
 * @returns {string}
 */
function sampleXml(api, depth, rtLimit, extras, natives) {
  const p = pad(depth);
  const parts = splitUrl(api.url);
  const method = String(api.method || 'GET').toUpperCase();
  const name = String(api.name || `${method} ${parts.path}`);
  const headers = headerPairs(api.headers);
  const bps = bodyParams(api);
  const nat = Array.isArray(natives) ? natives : [];
  const natAt = (pos) => nat.filter((it) => jmxElements.positionOf(it.kind) === pos);

  const L = [];
  L.push(`${p}<HTTPSamplerProxy guiclass="HttpTestSampleGui" testclass="HTTPSamplerProxy" testname="${esc(name)}" enabled="true">`);

  // ---- 基本配置 ----
  L.push(`${p}  <elementProp name="HTTPsampler.Arguments" elementType="Arguments" guiclass="HTTPArgumentsPanel" testclass="Arguments" testname="用户定义的变量" enabled="true">`);
  L.push(`${p}    <collectionProp name="Arguments.arguments">`);
  for (const bp of bps) {
    L.push(`${p}      <elementProp name="${esc(bp.name)}" elementType="HTTPArgument">`);
    L.push(`${p}        <boolProp name="HTTPArgument.always_encode">false</boolProp>`);
    L.push(`${p}        <stringProp name="Argument.value">${esc(bp.value)}</stringProp>`);
    L.push(`${p}        <stringProp name="Argument.metadata">=</stringProp>`);
    L.push(`${p}        <boolProp name="HTTPArgument.use_equals">${bp.useEquals ? 'true' : 'false'}</boolProp>`);
    if (bp.name) L.push(`${p}        <stringProp name="Argument.name">${esc(bp.name)}</stringProp>`);
    L.push(`${p}      </elementProp>`);
  }
  L.push(`${p}    </collectionProp>`);
  L.push(`${p}  </elementProp>`);

  // ---- 域名/端口用属性占位（可命令行覆盖）----
  L.push(`${p}  <stringProp name="HTTPSampler.domain">\${__P(host,${esc(parts.domain || '127.0.0.1')})}</stringProp>`);
  L.push(`${p}  <stringProp name="HTTPSampler.port">\${__P(port,${esc(parts.port || '8080')})}</stringProp>`);
  L.push(`${p}  <stringProp name="HTTPSampler.protocol">${esc(parts.protocol)}</stringProp>`);
  L.push(`${p}  <stringProp name="HTTPSampler.path">${esc(parts.path)}</stringProp>`);
  L.push(`${p}  <stringProp name="HTTPSampler.method">${esc(method)}</stringProp>`);
  L.push(`${p}  <boolProp name="HTTPSampler.follow_redirects">true</boolProp>`);
  L.push(`${p}  <boolProp name="HTTPSampler.auto_redirects">false</boolProp>`);
  L.push(`${p}  <boolProp name="HTTPSampler.use_keepalive">true</boolProp>`);
  L.push(`${p}  <boolProp name="HTTPSampler.DO_MULTIPART_POST">false</boolProp>`);
  L.push(`${p}  <stringProp name="HTTPSampler.embedded_url_re"></stringProp>`);
  L.push(`${p}  <stringProp name="HTTPSampler.connect_timeout"></stringProp>`);
  L.push(`${p}  <stringProp name="HTTPSampler.response_timeout"></stringProp>`);
  L.push(`${p}</HTTPSamplerProxy>`);

  // ---- 子元素：HeaderManager + 断言 ----
  L.push(`${p}<hashTree>`);

  // 附加的前置处理器先挂（脚本里常要改请求参数 / 造签名）
  for (const extra of extras || []) {
    if (extra.kind === 'pre') L.push(extraXml(extra, depth + 1));
  }
  for (const it of natAt('pre')) L.push(jmxElements.elementXml(it, depth + 1));

  if (headers.length) {
    L.push(`${p}  <HeaderManager guiclass="HeaderPanel" testclass="HeaderManager" testname="HTTP 信息头管理器" enabled="true">`);
    L.push(`${p}    <collectionProp name="HeaderManager.headers">`);
    for (const h of headers) {
      L.push(`${p}      <elementProp name="" elementType="Header">`);
      L.push(`${p}        <stringProp name="Header.name">${esc(h.name)}</stringProp>`);
      L.push(`${p}        <stringProp name="Header.value">${esc(h.value)}</stringProp>`);
      L.push(`${p}      </elementProp>`);
    }
    L.push(`${p}    </collectionProp>`);
    L.push(`${p}  </HeaderManager>`);
    L.push(`${p}  <hashTree/>`);
  }

  // 响应断言：状态码 200
  L.push(`${p}  <ResponseAssertion guiclass="AssertionGui" testclass="ResponseAssertion" testname="响应断言-状态码200" enabled="true">`);
  L.push(`${p}    <collectionProp name="Asserion.test_strings">`);
  L.push(`${p}      <stringProp name="49586">200</stringProp>`);
  L.push(`${p}    </collectionProp>`);
  L.push(`${p}    <stringProp name="Assertion.custom_message"></stringProp>`);
  L.push(`${p}    <stringProp name="Assertion.test_field">Assertion.response_code</stringProp>`);
  L.push(`${p}    <boolProp name="Assertion.assume_success">false</boolProp>`);
  L.push(`${p}    <intProp name="Assertion.test_type">8</intProp>`);
  L.push(`${p}  </ResponseAssertion>`);
  L.push(`${p}  <hashTree/>`);

  // 持续时间断言（RT 上限）：压测必备，否则跑完不知道性能是否达标
  if (rtLimit > 0) {
    L.push(`${p}  <DurationAssertion guiclass="DurationAssertionGui" testclass="DurationAssertion" testname="持续时间断言-${rtLimit}ms" enabled="true">`);
    L.push(`${p}    <stringProp name="DurationAssertion.duration">${rtLimit}</stringProp>`);
    L.push(`${p}  </DurationAssertion>`);
    L.push(`${p}  <hashTree/>`);
  }

  // 附加的断言 / 后置处理器（从脚本模板带过来的 JSR223 代码）
  for (const extra of extras || []) {
    if (extra.kind === 'assertion' || extra.kind === 'post') L.push(extraXml(extra, depth + 1));
  }
  // 原生元件：断言类挂断言区，提取/读取类挂后置区
  for (const it of natAt('assertion')) L.push(jmxElements.elementXml(it, depth + 1));
  for (const it of natAt('post')) L.push(jmxElements.elementXml(it, depth + 1));

  L.push(`${p}</hashTree>`);

  return L.join('\n');
}

/**
 * 生成完整的 jmx。
 *
 * @typedef {object} JmxApiRecord
 * @property {{method?: string, url?: string, headers?: string, body?: string, bodyType?: string, name?: string}} [data]
 *           接口记录的 data（库里存的形状）
 * @property {string} [method] 兼容：调用方已经摊平的裸字段
 * @property {string} [url]
 * @property {string} [headers]
 * @property {string} [body]
 * @property {string} [bodyType]
 * @property {string} [name]
 */

/**
 * @typedef {object} JmxCsvOpts
 * @property {string} fileName
 * @property {string} [variableNames]
 * @property {string} [delimiter]
 * @property {boolean} [recycle]
 * @property {boolean} [stopThread]
 * @property {boolean} [ignoreFirstLine]
 * @property {string} [encoding]
 */

/**
 * @typedef {object} JmxOpts
 * @property {JmxApiRecord[]} [apis]        接口记录数组 [{data: {method,url,headers,body,bodyType,name}}]
 * @property {string} [name]                测试计划名
 * @property {string|number} [threads]      线程数
 * @property {string|number} [rampUp]       Ramp-Up（秒）
 * @property {string|number} [loops]        循环次数
 * @property {string|number} [duration]     持续时长（秒，0 = 不用调度器）
 * @property {string} [domain]              默认域名（空 = 从第一个接口的 URL 取）
 * @property {string} [port]                默认端口
 * @property {string} [onError]             出错时（continue / startnextloop / stopthread）
 * @property {string|number} [rtLimit]      RT 上限（毫秒，0 = 不生成持续时间断言）
 * @property {string} [jmeterVersion]       JMeter 版本（从设置里的 jmeterPath 读，默认 5.6.3）
 * @property {Array<{type?: string, code?: string, name?: string}>} [extraElements] 附加 JSR223 代码（可选）：
 *          [{ type: 'assertion' | 'pre' | 'post', code: 'Groovy 代码', name: '来源模板名（可选）' }]
 *          每个采样器下都会插入对应元件（脚本生成页的「附加代码」/ 脚本模板）。
 * @property {Array<object>} [nativeElements] 附加原生元件（可选，推荐用它替代 extraElements 的断言/提取场景）：
 *          [{ kind: 'jsonExtractor' | 'jsonAssert' | 'statusAssert' | 'bodyAssert' | 'rtAssert',
 *             values: { ... }, appliesTo: '' | '0' | '1' ... }]
 *          appliesTo 留空 = 每个采样器都挂；填数字 = 只挂第 N+1 个接口。
 *          参数不合格的元件不会静默丢弃，会进 warnings。
 * @property {JmxCsvOpts} [csv]  参数化配置（可选）：
 *          { fileName: 'data.csv', variableNames: 'userName,mobile',
 *            delimiter: ',', recycle: true, stopThread: false, encoding: 'UTF-8' }
 * @property {string} [csvDir]  jmx 将要保存到的目录（可选）。
 *          传了才会把 CVS 的绝对路径改写成相对文件名（JMeter 按脚本目录找 CSV）；
 *          不传（预览时不知道存哪）就原样写绝对路径，并在 warnings 里说明它不可移植。
 * @property {{groupSize?: number, timeout?: number}} [syncTimer]  集合点（同步定时器，可选）：
 *          { groupSize: 500, timeout: 0 }  timeout 单位毫秒，0 = 无限等
 * @returns {{ok: boolean, xml?: string, filename?: string, warnings?: string[], message?: string}}
 */
function generateJmx(opts = {}) {
  const apis = Array.isArray(opts.apis) ? opts.apis : [];
  if (!apis.length) return { ok: false, message: '没有接口（至少选一个）' };

  const planName = String(opts.name || '测试计划').trim() || '测试计划';
  const threads = Math.max(1, Number(opts.threads) || 10);
  const rampUp = Math.max(0, Number(opts.rampUp) || 2);
  const loops = Math.max(1, Number(opts.loops) || 5);
  const duration = Math.max(0, Number(opts.duration) || 0);
  const useDuration = duration > 0;
  const onError = String(opts.onError || 'continue');
  // RT 上限（毫秒）：0 = 不生成持续时间断言
  const rtLimit = Math.max(0, Number(opts.rtLimit) || 0);

  /**
   * JMeter 版本：写进 jmeterTestPlan 的 jmeter 属性。
   *
   * 为什么要跟设置走：
   *   JMeter 打开版本不一致的 jmx 会弹「This file was created with a different
   *   version of JMeter」，用户还得手动确认一次。
   *   从设置的 jmeterPath 读出版本写进去，就不弹了。
   */
  const jmeterVersion = String(opts.jmeterVersion || '').trim() || '5.6.3';

  // 附加 JSR223 代码：先清洗（类型不认识 / 代码为空都丢掉），再统一挂到每个采样器下
  const extras = normalizeExtras(opts.extraElements);

  // 附加原生元件（JSON 提取器 / 断言 / RT 断言…）：参数不合格的丢掉并记原因
  const nativeRes = jmxElements.normalizeNative(opts.nativeElements);
  const natives = nativeRes.items;

  // 默认域名/端口：从第一个接口取
  const first = splitUrl(apis[0].data ? apis[0].data.url : apis[0].url);
  const defaultDomain = String(opts.domain || first.domain || '127.0.0.1');
  const defaultPort = String(opts.port || first.port || '8080');

  const L = [];
  L.push('<?xml version="1.0" encoding="UTF-8"?>');
  L.push(`<jmeterTestPlan version="1.2" properties="5.0" jmeter="${esc(jmeterVersion)}">`);
  L.push(`${pad(1)}<hashTree>`);
  L.push(`${pad(2)}<TestPlan guiclass="TestPlanGui" testclass="TestPlan" testname="${esc(planName)}" enabled="true">`);
  L.push(`${pad(3)}<stringProp name="TestPlan.comments"></stringProp>`);
  L.push(`${pad(3)}<boolProp name="TestPlan.functional_mode">false</boolProp>`);
  L.push(`${pad(3)}<boolProp name="TestPlan.tearDown_on_shutdown">true</boolProp>`);
  L.push(`${pad(3)}<boolProp name="TestPlan.serialize_threadgroups">false</boolProp>`);
  L.push(`${pad(3)}<elementProp name="TestPlan.user_defined_variables" elementType="Arguments" guiclass="ArgumentsPanel" testclass="Arguments" testname="用户定义的变量" enabled="true">`);
  L.push(`${pad(4)}<collectionProp name="Arguments.arguments">`);
  // 预置 host / port 变量（方便命令行覆盖）
  L.push(`${pad(5)}<elementProp name="host" elementType="Argument">`);
  L.push(`${pad(6)}<stringProp name="Argument.name">host</stringProp>`);
  L.push(`${pad(6)}<stringProp name="Argument.value">${esc(defaultDomain)}</stringProp>`);
  L.push(`${pad(6)}<stringProp name="Argument.metadata">=</stringProp>`);
  L.push(`${pad(5)}</elementProp>`);
  L.push(`${pad(5)}<elementProp name="port" elementType="Argument">`);
  L.push(`${pad(6)}<stringProp name="Argument.name">port</stringProp>`);
  L.push(`${pad(6)}<stringProp name="Argument.value">${esc(defaultPort)}</stringProp>`);
  L.push(`${pad(6)}<stringProp name="Argument.metadata">=</stringProp>`);
  L.push(`${pad(5)}</elementProp>`);
  L.push(`${pad(4)}</collectionProp>`);
  L.push(`${pad(3)}</elementProp>`);
  L.push(`${pad(3)}<stringProp name="TestPlan.user_define_classpath"></stringProp>`);
  L.push(`${pad(2)}</TestPlan>`);

  // ---- 线程组 ----
  L.push(`${pad(2)}<hashTree>`);
  L.push(`${pad(3)}<ThreadGroup guiclass="ThreadGroupGui" testclass="ThreadGroup" testname="线程组-${esc(planName)}" enabled="true">`);
  L.push(`${pad(4)}<stringProp name="ThreadGroup.on_sample_error">${esc(onError)}</stringProp>`);
  L.push(`${pad(4)}<elementProp name="ThreadGroup.main_controller" elementType="LoopController" guiclass="LoopControlPanel" testclass="LoopController" testname="循环控制器" enabled="true">`);
  L.push(`${pad(5)}<boolProp name="LoopController.continue_forever">${useDuration ? 'true' : 'false'}</boolProp>`);
  L.push(`${pad(5)}<stringProp name="LoopController.loops">${useDuration ? '-1' : String(loops)}</stringProp>`);
  L.push(`${pad(4)}</elementProp>`);
  L.push(`${pad(4)}<stringProp name="ThreadGroup.num_threads">${threads}</stringProp>`);
  L.push(`${pad(4)}<stringProp name="ThreadGroup.ramp_time">${rampUp}</stringProp>`);
  L.push(`${pad(4)}<boolProp name="ThreadGroup.scheduler">${useDuration ? 'true' : 'false'}</boolProp>`);
  L.push(`${pad(4)}<stringProp name="ThreadGroup.duration">${useDuration ? String(duration) : ''}</stringProp>`);
  L.push(`${pad(4)}<stringProp name="ThreadGroup.delay"></stringProp>`);
  L.push(`${pad(3)}</ThreadGroup>`);

  /**
   * 线程组的子树从这里开始（CSV / 采样器都是它的子元素）。
   *
   * 为什么这个 <hashTree> 必须在 CSV 之前打开（v0.45.0 修的 bug）：
   *   jmx 的约定是「元素后面紧跟它的 hashTree」。之前 CSV 被插在
   *   </ThreadGroup> 和 <hashTree> 中间，于是 jmx 变成
   *     <ThreadGroup>…</ThreadGroup>
   *     <CSVDataSet>…</CSVDataSet><hashTree/>
   *     <hashTree><HTTPSamplerProxy>…</HTTPSamplerProxy></hashTree>
   *   采样器所在的 hashTree 前面没有元素 —— 成了孤儿树，
   *   采样器挂不到线程组上（本仓解析器实测只数出 0 个采样器，
   *   JMeter 也是按「元素 + 紧跟的 hashTree」读层级的）。
   *   test-jmx-detail.cjs 里有回归断言。
   */
  L.push(`${pad(3)}<hashTree>`);

  // ---- CSV 数据文件设置（参数化）----
  // 放在线程组下、采样器之前，对这个线程组里所有请求生效。
  const rawCsv = opts.csv && String(opts.csv.fileName || '').trim() ? opts.csv : null;
  let csv = rawCsv;
  const warnings = [];
  // 附加元件里参数不合格的，不能静默丢掉 —— 用户以为配上了，实际脚本里没有
  for (const d of nativeRes.dropped) warnings.push('附加元件没生成：' + d);
  if (rawCsv) {
    /**
     * 绝对路径要在这里改写：
     *   JMeter 的 <filename> 按 .jmx 所在目录解析，绝对路径换台机器就废。
     *   csvDir 只有「保存」时才知道（预览时不知道存哪），所以保存路径和预览路径
     *   各走一次：预览先按用户填的来 + 给出警告，保存时由 ipc-jmx 把文件复制过去。
     */
    const plan = jmxCsv.planCsvPath(rawCsv.fileName, opts.csvDir || '');
    if (plan.kind === 'same-dir' || plan.kind === 'copy') {
      csv = Object.assign({}, rawCsv, { fileName: plan.fileName });
      if (plan.warning) warnings.push(plan.warning);
    } else if (plan.kind === 'relative' && opts.csvDir) {
      warnings.push('CSV 按相对路径写入（' + plan.fileName + '），JMeter 会去脚本所在目录找它——文件不在那儿就会报 FileNotFoundException。');
    }
  }
  if (csv) {
    const varNames = String(csv.variableNames || '').trim();
    L.push(`${pad(3)}<CSVDataSet guiclass="TestBeanGUI" testclass="CSVDataSet" testname="CSV 数据文件设置" enabled="true">`);
    L.push(`${pad(4)}<stringProp name="filename">${esc(String(csv.fileName).trim())}</stringProp>`);
    L.push(`${pad(4)}<stringProp name="fileEncoding">${esc(String(csv.encoding || 'UTF-8'))}</stringProp>`);
    L.push(`${pad(4)}<stringProp name="delimiter">${esc(String(csv.delimiter || ','))}</stringProp>`);
    L.push(`${pad(4)}<stringProp name="variableNames">${esc(varNames)}</stringProp>`);
    L.push(`${pad(4)}<boolProp name="quotedData">false</boolProp>`);
    L.push(`${pad(4)}<boolProp name="recycle">${csv.recycle === false ? 'false' : 'true'}</boolProp>`);
    L.push(`${pad(4)}<boolProp name="stopThread">${csv.stopThread ? 'true' : 'false'}</boolProp>`);
    L.push(`${pad(4)}<boolProp name="ignoreFirstLine">${csv.ignoreFirstLine ? 'true' : 'false'}</boolProp>`);
    L.push(`${pad(4)}<stringProp name="shareMode">shareMode.all</stringProp>`);
    L.push(`${pad(3)}</CSVDataSet>`);
    L.push(`${pad(3)}<hashTree/>`);
  }

  // ---- 集合点（同步定时器）----
  /**
   * 放在线程组下、采样器之前：SynchronizingTimer 是**作用域元件**，
   * 对同一层里它后面的所有采样器生效。
   *
   * 注意它对线程组里**每个**采样器都生效：选了 5 个接口时，用户会在每个请求前
   * 各被集合一次（全员齐步走）。只压单接口时，这就是「同一毫秒一起发」。
   */
  const sync =
    opts.syncTimer && Number(opts.syncTimer.groupSize) > 0
      ? { groupSize: Math.round(Number(opts.syncTimer.groupSize)), timeout: Math.max(0, Math.round(Number(opts.syncTimer.timeout) || 0)) }
      : null;
  if (sync) {
    L.push(`${pad(3)}<SynchronizingTimer guiclass="TestBeanGUI" testclass="SynchronizingTimer" testname="集合点（同步定时器）" enabled="true">`);
    L.push(`${pad(4)}<stringProp name="groupSize">${sync.groupSize}</stringProp>`);
    L.push(`${pad(4)}<stringProp name="timeoutInMs">${sync.timeout}</stringProp>`);
    L.push(`${pad(3)}</SynchronizingTimer>`);
    L.push(`${pad(3)}<hashTree/>`);
    /**
     * 凑不满人数的集合点会让压测**卡住**（线程全等、一个请求都不发），
     * 这是最需要提前说清的一种失败，所以由生成器直接算进 warnings，
     * 而不是指望每个调用方自己记得校验。
     */
    for (const w of presets.checkSync({
      syncEnabled: true,
      syncGroupSize: sync.groupSize,
      syncTimeout: sync.timeout,
      threads
    })) {
      warnings.push(w.text);
    }
  }


  // ---- 采样器 ----
  const totalSamples = apis.length;
  for (let i = 0; i < apis.length; i++) {
    const api = apis[i];
    const d = api.data ? api.data : api;
    const picked = pickNatives(natives, i, totalSamples);
    for (const n of picked.notes) if (warnings.indexOf(n) < 0) warnings.push(n);
    L.push(sampleXml(d, 4, rtLimit, extras, picked.list));
  }
  L.push(`${pad(3)}</hashTree>`);

  L.push(`${pad(2)}</hashTree>`);
  L.push(`${pad(1)}</hashTree>`);
  L.push('</jmeterTestPlan>');

  // 文件名：去掉不合法字符
  const safeName = planName.replace(/[\\/:*?"<>|]/g, '_');
  return { ok: true, xml: L.join('\n'), filename: `${safeName}.jmx`, warnings };
}

module.exports = { generateJmx, splitUrl, headerPairs, bodyParams, normalizeExtras, pickNatives };