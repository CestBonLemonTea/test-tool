'use strict';

/**
 * JMeter 原生元件注册表。
 *
 * 为什么需要这个文件
 * ------------------
 * 「附加代码」原本只能往 jmx 里塞 JSR223 脚本。但绝大多数需求（提取 token、
 * 断言状态码、断言 JSON 字段、响应时间上限）在 JMeter 里**本来就有原生元件**，
 * 塞脚本是错的：
 *
 *   - 脚本挂在每个采样器下，提取类脚本会互相覆盖（第二个接口把第一个提取的值
 *     写成 TOKEN_NOT_FOUND）；
 *   - 用户打开 jmx 看到一大坨 Groovy，改不动、看不懂；
 *   - 脚本比元件慢（每次迭代都要编译），压测时白白吃掉线程 CPU。
 *
 * 所以这里按「元件优先」来做：能用元件表达的，绝不生成脚本。只有真的只能用
 * 代码实现的（签名、写文件、复杂分支）才走 JSR223 兜底。
 *
 * 属性名来源
 * ----------
 * 全部用 `javap -constants` 从本机 JMeter 5.4.3 的 class 里读出来的，不是猜的：
 *
 *   JSONPostProcessor : referenceNames / jsonPathExprs / defaultValues /
 *                       match_numbers / compute_concat
 *   JSONPathAssertion : JSON_PATH / EXPECTED_VALUE / JSONVALIDATION /
 *                       EXPECT_NULL / INVERT / ISREGEX
 *   ResponseAssertion : Assertion.test_field / Asserion.test_strings（JMeter
 *                       自己拼错了 Asserion）/ Assertion.test_type
 *                       MATCH=1 CONTAINS=2 NOT=4 EQUALS=8 SUBSTRING=16 OR=32
 *   DurationAssertion : DurationAssertion.duration
 *   IfController      : IfController.condition / evaluateAll / useExpression
 */

/** XML 转义（只转 & < >，" 和 ' 在文本节点里不必须，转了反而让脚本难读） */
function xmlEscape(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * 属性值转义。
 *
 * 为什么和 xmlEscape 分开：`testname="..."` 是**属性**，里面的双引号会直接把
 * 属性截断（用户填的断言文字里带引号就中招）。文本节点则相反——引号不需要转，
 * 转了会让 `vars.put("a","b")` 这种脚本变得难读。
 */
function xmlAttr(s) {
  return xmlEscape(s).replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function pad(n) {
  return ' '.repeat(n * 2);
}

/** 把各种写法收敛成**真正的布尔值**（不是字符串 'false'，那在 JS 里是真值） */
function toBool(v, dflt) {
  if (v === undefined || v === null || v === '') return !!dflt;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  const s = String(v).trim().toLowerCase();
  if (s === 'false' || s === '0' || s === 'no' || s === 'n' || s === 'off') return false;
  if (s === 'true' || s === '1' || s === 'yes' || s === 'y' || s === 'on') return true;
  return !!dflt;
}

/** 把布尔渲染成 JMeter 认识的 true/false 字面量 */
function bool(v, dflt) {
  return toBool(v, dflt) ? 'true' : 'false';
}

/** 断言类型 → test_type 数值（见文件头的常量表） */
const ASSERT_TYPE = {
  /** 包含：响应里出现这段文字就算过 */
  contains: 2,
  /** 匹配：整段响应必须匹配正则 */
  match: 1,
  /** 相等：整段响应必须逐字相等 */
  equals: 8,
  /** 子串：任意子串匹配 */
  substring: 16
};

/**
 * 元件定义。
 *
 * fields 是给界面渲染表单用的：
 *   { key, label, type, required, default, placeholder, help, options }
 *   type: text | number | bool | select
 */

/**
 * 已校验的参数值：键是 fields 里声明的 key，值一律按「字符串或布尔」看待
 * （用户填的就是文本，xml() 里再自己转）。
 *
 * 为什么值类型写 `string|number|boolean` 而不是 any：这几类就是界面能产出的全部，
 * 写清楚之后 xml() 里 `String(v.x)` / `toBool(v.x)` 的用法才有据可依。
 *
 * @typedef {Record<string, string|number|boolean|undefined|null>} ElementValues
 */
const ELEMENTS = {
  jsonExtractor: {
    key: 'jsonExtractor',
    tag: 'JSONPostProcessor',
    guiclass: 'JSONPostProcessorGui',
    testclass: 'JSONPostProcessor',
    label: 'JSON 提取器',
    /** 挂在采样器之后才能读到这次响应 */
    position: 'post',
    desc: '从响应 JSON 里取一个值存进变量（压测最常用来提取 token）',
    fields: [
      { key: 'varName', label: '变量名', type: 'text', required: true, default: 'token', placeholder: 'token', help: '取到的值存成这个变量，后面用 ${变量名} 引用' },
      { key: 'jsonPath', label: 'JSON 路径', type: 'text', required: true, default: '$.data.token', placeholder: '$.data.token', help: '以 $ 开头。$.data.token 取 data 对象里的 token' },
      { key: 'defaultValue', label: '取不到时的默认值', type: 'text', required: false, default: '', placeholder: 'TOKEN_NOT_FOUND', help: '留空则不写默认值（JMeter 里记为 null）' },
      { key: 'matchNo', label: '取第几个匹配', type: 'text', required: false, default: '1', placeholder: '1', help: '1=第一个，0=随机一个，-1=全部' }
    ],
    /**
     * 生成 XML 片段。
     * @param {ElementValues} v 已校验的参数值
     * @param {number} depth 缩进层级
     */
    xml(v, depth) {
      const p = pad(depth);
      const lines = [
        `${p}<${this.tag} guiclass="${this.guiclass}" testclass="${this.testclass}" testname="${xmlAttr(String(v.varName) + ' ← ' + String(v.jsonPath))}" enabled="true">`,
        `${p}  <stringProp name="JSONPostProcessor.referenceNames">${xmlEscape(v.varName)}</stringProp>`,
        `${p}  <stringProp name="JSONPostProcessor.jsonPathExprs">${xmlEscape(v.jsonPath)}</stringProp>`,
        `${p}  <stringProp name="JSONPostProcessor.defaultValues">${xmlEscape(v.defaultValue || '')}</stringProp>`,
        `${p}  <stringProp name="JSONPostProcessor.match_numbers">${xmlEscape(v.matchNo === undefined || v.matchNo === '' ? '1' : v.matchNo)}</stringProp>`,
        `${p}  <boolProp name="JSONPostProcessor.compute_concat">false</boolProp>`,
        `${p}</${this.tag}>`,
        `${p}<hashTree/>`
      ];
      return lines.join('\n');
    },
    /** 卡片上显示的一句话摘要 */
    summary(v) {
      const dflt = v.defaultValue ? '，取不到记 ' + v.defaultValue : '';
      return '从响应里取 ' + v.jsonPath + ' 存到 ${' + v.varName + '}' + dflt;
    }
  },

  jsonAssert: {
    key: 'jsonAssert',
    tag: 'JSONPathAssertion',
    guiclass: 'JSONPathAssertionGui',
    testclass: 'JSONPathAssertion',
    label: 'JSON 断言',
    position: 'assertion',
    desc: '校验响应里有某个字段、且值符合预期（替代「用脚本断言 JSON 字段」）',
    fields: [
      { key: 'jsonPath', label: 'JSON 路径', type: 'text', required: true, default: '$.code', placeholder: '$.code', help: '以 $ 开头，支持 $.data.id 这种嵌套' },
      { key: 'expected', label: '期望值', type: 'text', required: false, default: '0', placeholder: '0', help: '留空 + 勾选「只校验字段存在」= 只要这个字段在就算过' },
      { key: 'expectNull', label: '要求是 null', type: 'bool', required: false, default: false, help: '勾上则要求该字段的值是 null' },
      { key: 'invert', label: '反向（不满足才算过）', type: 'bool', required: false, default: false, help: '断言失败的场景用' }
    ],
    xml(v, depth) {
      const p = pad(depth);
      const hasExpected = String(v.expected === undefined || v.expected === null ? '' : v.expected).length > 0;
      const lines = [
        `${p}<${this.tag} guiclass="${this.guiclass}" testclass="${this.testclass}" testname="${xmlAttr('JSON 断言 ' + String(v.jsonPath))}" enabled="true">`,
        `${p}  <stringProp name="JSON_PATH">${xmlEscape(v.jsonPath)}</stringProp>`,
        `${p}  <stringProp name="EXPECTED_VALUE">${xmlEscape(hasExpected ? v.expected : '')}</stringProp>`,
        // JSONVALIDATION=true 表示「要校验 EXPECTED_VALUE」，false 只校验路径存在
        `${p}  <boolProp name="JSONVALIDATION">${bool(hasExpected && !toBool(v.expectNull, false), true)}</boolProp>`,
        `${p}  <boolProp name="EXPECT_NULL">${bool(v.expectNull, false)}</boolProp>`,
        `${p}  <boolProp name="INVERT">${bool(v.invert, false)}</boolProp>`,
        `${p}  <boolProp name="ISREGEX">false</boolProp>`,
        `${p}</${this.tag}>`,
        `${p}<hashTree/>`
      ];
      return lines.join('\n');
    },
    summary(v) {
      if (toBool(v.expectNull, false)) return '断言 ' + v.jsonPath + ' 是 null';
      if (String(v.expected || '').length) return '断言 ' + v.jsonPath + ' 等于「' + v.expected + '」' + (toBool(v.invert, false) ? '（反向）' : '');
      return '断言 ' + v.jsonPath + ' 存在' + (toBool(v.invert, false) ? '（反向）' : '');
    }
  },

  statusAssert: {
    key: 'statusAssert',
    tag: 'ResponseAssertion',
    guiclass: 'AssertionGui',
    testclass: 'ResponseAssertion',
    label: '状态码断言',
    position: 'assertion',
    desc: '校验 HTTP 状态码（替代「用脚本断言状态码」）',
    fields: [
      { key: 'expected', label: '期望状态码', type: 'text', required: true, default: '200', placeholder: '200', help: '多个用英文逗号分隔，如 200,201' },
      { key: 'invert', label: '反向（不等于才算过）', type: 'bool', required: false, default: false }
    ],
    xml(v, depth) {
      const p = pad(depth);
      const codes = String(v.expected || '200').split(',').map((s) => s.trim()).filter(Boolean);
      const lines = [
        `${p}<${this.tag} guiclass="${this.guiclass}" testclass="${this.testclass}" testname="${xmlAttr('状态码断言 ' + codes.join('/'))}" enabled="true">`,
        `${p}  <collectionProp name="Asserion.test_strings">`
      ];
      for (const c of codes) {
        // JMeter 的 hash 是 key 的字符串 hash，写什么都行；照它自己的习惯用 hashCode
        const h = jmeterStringHash(c);
        lines.push(`${p}    <stringProp name="${h}">${xmlEscape(c)}</stringProp>`);
      }
      lines.push(`${p}  </collectionProp>`);
      // 状态码是字符串比较，用 EQUALS(8) + 可选 NOT(4)
      const t = ASSERT_TYPE.equals | (toBool(v.invert, false) ? 4 : 0);
      lines.push(`${p}  <stringProp name="Assertion.custom_message"></stringProp>`);
      lines.push(`${p}  <stringProp name="Assertion.test_field">Assertion.response_code</stringProp>`);
      lines.push(`${p}  <boolProp name="Assertion.assume_success">false</boolProp>`);
      lines.push(`${p}  <intProp name="Assertion.test_type">${t}</intProp>`);
      lines.push(`${p}</${this.tag}>`);
      lines.push(`${p}<hashTree/>`);
      return lines.join('\n');
    },
    summary(v) {
      return '响应状态码' + (toBool(v.invert, false) ? '不等于 ' : '等于 ') + v.expected;
    }
  },

  bodyAssert: {
    key: 'bodyAssert',
    tag: 'ResponseAssertion',
    guiclass: 'AssertionGui',
    testclass: 'ResponseAssertion',
    label: '响应体包含',
    position: 'assertion',
    desc: '校验响应体里出现某段文字（替代「用脚本查 body.contains」）',
    fields: [
      { key: 'keyword', label: '要包含的文字', type: 'text', required: true, default: '', placeholder: '"code":0', help: '原样填即可，不用管引号转义（写进 XML 时自动处理）' },
      { key: 'invert', label: '反向（不包含才算过）', type: 'bool', required: false, default: false }
    ],
    xml(v, depth) {
      const p = pad(depth);
      const lines = [
        `${p}<${this.tag} guiclass="${this.guiclass}" testclass="${this.testclass}" testname="${xmlAttr('响应体包含 ' + v.keyword)}" enabled="true">`,
        `${p}  <collectionProp name="Asserion.test_strings">`,
        `${p}    <stringProp name="${jmeterStringHash(String(v.keyword))}">${xmlEscape(v.keyword)}</stringProp>`,
        `${p}  </collectionProp>`,
        `${p}  <stringProp name="Assertion.custom_message"></stringProp>`,
        `${p}  <stringProp name="Assertion.test_field">Assertion.response_data</stringProp>`,
        `${p}  <boolProp name="Assertion.assume_success">false</boolProp>`,
        `${p}  <intProp name="Assertion.test_type">${ASSERT_TYPE.contains | (toBool(v.invert, false) ? 4 : 0)}</intProp>`,
        `${p}</${this.tag}>`,
        `${p}<hashTree/>`
      ];
      return lines.join('\n');
    },
    summary(v) {
      return '响应体' + (toBool(v.invert, false) ? '不包含 「' : '包含 「') + v.keyword + '」';
    }
  },

  rtAssert: {
    key: 'rtAssert',
    tag: 'DurationAssertion',
    guiclass: 'DurationAssertionGui',
    testclass: 'DurationAssertion',
    label: '响应时间断言',
    position: 'assertion',
    desc: '校验单次请求耗时上限（替代「用脚本算 RT」）',
    fields: [
      { key: 'limit', label: '上限（毫秒）', type: 'number', required: true, default: '800', placeholder: '800', help: '超过这个毫秒数就算失败' }
    ],
    xml(v, depth) {
      const p = pad(depth);
      const ms = Math.max(1, Math.round(Number(v.limit) || 800));
      const lines = [
        `${p}<${this.tag} guiclass="${this.guiclass}" testclass="${this.testclass}" testname="${xmlAttr('响应时间断言 ' + ms + 'ms')}" enabled="true">`,
        `${p}  <stringProp name="DurationAssertion.duration">${ms}</stringProp>`,
        `${p}</${this.tag}>`,
        `${p}<hashTree/>`
      ];
      return lines.join('\n');
    },
    summary(v) {
      return '单次请求不超过 ' + (Number(v.limit) || 800) + ' ms';
    }
  }
};

/**
 * JMeter 里 stringProp 的 name 用 key 的 String.hashCode()。
 * JMeter 自己存 test_strings 时就是这个规则，照着写能让生成的 jmx
 * 和「JMeter 手配后保存」的字节风格一致。
 */
function jmeterStringHash(s) {
  let h = 0;
  const str = String(s);
  for (let i = 0; i < str.length; i++) {
    h = (Math.imul(31, h) + str.charCodeAt(i)) | 0;
  }
  return h;
}

/** 所有元件 key */
const ELEMENT_KEYS = Object.keys(ELEMENTS);

/**
 * 按 key 取元件定义。
 * @param {string} key
 */
function getElement(key) {
  return ELEMENTS[String(key || '')] || null;
}

/**
 * 参数校验 + 补默认值。
 *
 * 为什么要单独校验：JSON 路径少写个 $ 在 JMeter 里是**静默失效**（提取到什么
 * 都不报错，下游拿到空值），比报错难查得多。所以这里提前拦。
 *
 * @param {string} key 元件 key
 * @param {object} raw 用户填的原始值
 * @returns {{ok: boolean, message?: string, values?: ElementValues}}
 */
function normalizeValues(key, raw) {
  const def = getElement(key);
  if (!def) return { ok: false, message: '不认识的元件类型：' + key };
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const f of def.fields) {
    const v = src[f.key];
    if (f.type === 'bool') {
      // 注意用 toBool 而不是 !!bool(...)：bool() 返回的是字符串 'false'，
      // 对它取反会得到 true —— 布尔参数会被无声地当成勾上。
      out[f.key] = toBool(v, f.default);
      continue;
    }
    const s = v === undefined || v === null ? String(f.default === undefined ? '' : f.default) : String(v);
    out[f.key] = s.trim();
    if (f.required && !out[f.key]) return { ok: false, message: def.label + '：「' + f.label + '」不能为空' };
  }
  // 元件特有的前置校验
  if (def.key === 'jsonExtractor' || def.key === 'jsonAssert') {
    const p = out.jsonPath;
    if (p && p.charAt(0) !== '$' && p.charAt(0) !== '@') {
      return { ok: false, message: def.label + '：JSON 路径要以 $ 开头（现在是「' + p + '」），否则 JMeter 里会静默取不到值' };
    }
  }
  if (def.key === 'rtAssert') {
    const n = Number(out.limit);
    if (!Number.isFinite(n) || n <= 0) return { ok: false, message: '响应时间断言：上限必须是大于 0 的毫秒数' };
    out.limit = String(Math.round(n));
  }
  return { ok: true, values: out };
}

/**
 * 清洗 nativeElements 入参：类型不认识 / 参数不合格的一律丢掉并记 reasons。
 *
 * 为什么要保留 appliesTo：
 *   多接口时把「提取 token」挂到每个采样器下会出事 —— 第二个接口的响应里没有
 *   $.data.token，提取器会把刚才拿到的 token 覆盖成默认值（或 null），
 *   后面所有请求都带着坏 token 跑。所以要不要只挂某一个接口，得由调用方决定，
 *   这里只负责把选择原样带出去。
 *
 * @param {Array} list
 * @returns {{items: Array<{kind: string, values: ElementValues, summary: string, appliesTo: string}>, dropped: string[]}}
 */
function normalizeNative(list) {
  const items = [];
  const dropped = [];
  if (!Array.isArray(list)) return { items, dropped };
  for (const it of list) {
    if (!it || typeof it !== 'object') continue;
    const nv = normalizeValues(it.kind || it.type, it.values || it);
    if (!nv.ok) {
      dropped.push(nv.message);
      continue;
    }
    const def = getElement(it.kind || it.type);
    items.push({
      kind: def.key,
      values: nv.values,
      summary: def.summary(nv.values),
      // '' = 挂在每个采样器下；数字字符串 = 只挂第 N 个接口（0 起）
      appliesTo: it.appliesTo === undefined || it.appliesTo === null ? '' : String(it.appliesTo).trim()
    });
  }
  return { items, dropped };
}

/**
 * 生成一个原生元件的 XML 片段。
 * @param {{kind: string, values: ElementValues}} item
 * @param {number} depth
 */
function elementXml(item, depth) {
  const def = getElement(item && item.kind);
  if (!def) return '';
  const nv = normalizeValues(def.key, (item && item.values) || {});
  if (!nv.ok) return '';
  return def.xml(nv.values, depth);
}

/** 元件所在位置：断言类 = assertion，提取/前置类 = pre，读取类 = post */
function positionOf(key) {
  const def = getElement(key);
  return def ? def.position : 'assertion';
}

module.exports = {
  ELEMENTS,
  ELEMENT_KEYS,
  ASSERT_TYPE,
  getElement,
  normalizeValues,
  normalizeNative,
  elementXml,
  positionOf,
  jmeterStringHash,
  xmlEscape
};
