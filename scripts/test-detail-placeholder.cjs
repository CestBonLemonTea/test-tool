'use strict';
/**
 * 「页面元素-记录详情」元素定位器表格 + 「代码生成」接口下拉 placeholder 的单元测试。
 *
 * 覆盖两大块：
 *   1. RecordDetail 的 elements 字段：只读 3 列表格（名称 / 定位值 / 说明）、
 *      定位值等宽字体、空值「-」、空元素「无」、mode 标签（Role / TestId …）、
 *      表格上方的「复制」按钮（复制可粘贴的纯文本，不是 markdown 表格）。
 *      这里不只做源码正则：用 esbuild + 迷你 hooks 运行时**真渲染**组件，检查虚拟节点树。
 *   2. CodegenPage 的每一个 Select 都有 placeholder；接口记录下拉的 placeholder
 *      在 antd v5 里真能显示（value="" 会把它吞掉，这是用户反馈的根因）。
 *
 * 纯 unit 档：只读仓库源码 + 在 node 里渲染，不碰任何本机真实资产，不设环境变量也能跑。
 */
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const results = [];
const check = (name, cond, extra) => results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });

const ROOT = path.join(__dirname, '..');
const DETAIL = path.join(ROOT, 'src', 'components', 'RecordDetail.tsx');
const CODEGEN = path.join(ROOT, 'src', 'pages', 'CodegenPage.tsx');
const UTILS = path.join(ROOT, 'src', 'utils.ts');

/** 去掉注释再做源码守卫：注释里会写到旧写法（String(raw) / placeholder 说明），别把自己的说明文字当违规代码 */
function stripComments(src) {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/* ============================================================
 * 0. 迷你 hooks 运行时（让组件函数真的能被调用，不需要 React / DOM）
 * ============================================================ */

const hookSlots = [];
let hookIndex = 0;
let pendingEffects = [];
let dirty = false;
let componentFn = null;

function depsChanged(prev, deps) {
  if (!prev || !('deps' in prev)) return true;
  if (!deps || !prev.deps) return true;
  if (prev.deps.length !== deps.length) return true;
  for (let i = 0; i < deps.length; i++) {
    if (!Object.is(prev.deps[i], deps[i])) return true;
  }
  return false;
}

const hooks = {
  useState(init) {
    const i = hookIndex++;
    if (!(i in hookSlots)) hookSlots[i] = { value: typeof init === 'function' ? init() : init };
    const slot = hookSlots[i];
    if (!slot.set) {
      slot.set = (next) => {
        const v = typeof next === 'function' ? next(slot.value) : next;
        if (Object.is(v, slot.value)) return;
        slot.value = v;
        dirty = true;
      };
    }
    return [slot.value, slot.set];
  },
  useRef(init) {
    const i = hookIndex++;
    if (!(i in hookSlots)) hookSlots[i] = { current: init };
    return hookSlots[i];
  },
  useEffect(fn, deps) {
    pendingEffects.push({ i: hookIndex++, fn, deps });
  },
  useMemo(fn, deps) {
    const i = hookIndex++;
    const prev = hookSlots[i];
    if (prev && !depsChanged(prev, deps)) return prev.value;
    const value = fn();
    hookSlots[i] = { deps, value };
    return value;
  }
};
hooks.default = hooks;
hooks.__esModule = true;

function flushEffects() {
  for (const e of pendingEffects) {
    const prev = hookSlots[e.i];
    if (!depsChanged(prev, e.deps)) continue;
    if (prev && typeof prev.cleanup === 'function') prev.cleanup();
    hookSlots[e.i] = { deps: e.deps, cleanup: e.fn() };
  }
}

function runRenderLoop(props) {
  let tree;
  let guard = 0;
  for (;;) {
    dirty = false;
    hookIndex = 0;
    pendingEffects = [];
    tree = componentFn(props);
    flushEffects();
    guard += 1;
    if (!dirty || guard > 30) break;
  }
  return tree;
}

/* ============================================================
 * 1. 虚拟节点 + 依赖桩
 * ============================================================ */

const jsx = (type, props, key) => ({ type, props: props || {}, key });
const jsxRuntime = { jsx, jsxs: jsx, Fragment: 'Fragment' };

function makeComp(name) {
  const C = (props) => ({ __comp: name, props: props || {} });
  C.__name = name;
  return C;
}
function makeProxy() {
  const cache = new Map();
  return new Proxy(
    {},
    {
      get(_t, prop) {
        if (typeof prop !== 'string') return undefined;
        if (!cache.has(prop)) cache.set(prop, makeComp(prop));
        return cache.get(prop);
      }
    }
  );
}
const antdProxy = makeProxy();
const iconsProxy = makeProxy();

function collect(node, out) {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (Array.isArray(node)) {
    for (const n of node) collect(n, out);
    return out;
  }
  if (typeof node !== 'object') return out;
  out.push(node);
  const ch = node.props ? node.props.children : undefined;
  if (ch !== undefined) collect(ch, out);
  return out;
}

/** v0.62：生成结果默认是 CodeBlock（高亮 + 行号），点「编辑」才是 textarea。
 *  两种都读得到，测试不用关心当前是哪种形态。 */
function codeAreaOf(tree) {
  const nodes = collect(tree);
  const cb = nodes.find((n) => n.props && typeof n.props.code === 'string' && 'showLineNumbers' in n.props);
  if (cb) return { props: { value: String(cb.props.code) } };
  const ta = nodes.find((n) => n.type === 'textarea');
  if (ta) return ta;
  return { props: { value: '' } };
}

/** 节点里的纯文本（递归拼叶子字符串） */
function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string') return node;
  if (typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object') return textOf(node.props ? node.props.children : '');
  return '';
}

/* ============================================================
 * 1.5 桩表基础设施（2026-11-29）
 *
 * 评审 §4.6 S3 / S6 动了两个依赖落点：
 *   · S6：PageElementsEditor 的纯函数搬进 src/features/elements/logic.ts（组件只 re-export）；
 *   · S3：RecordDetail 多了「用这条接口生成代码」，交接走 src/features/codegen/handoff.ts。
 * 桩表没登记它们，整个套件在 module load 阶段就崩，一条断言都跑不到
 * （看着像「代码坏了」，其实只是「套件没跟上 src」）。所以：
 *   · 依赖的 specifier 按**发起加载的文件所在目录**解析成绝对路径；
 *   · 纯逻辑模块用 realModule() 登记**真实现**，绝不返回 {}
 *     （空壳会让下面几十条解析 / 复制文案断言假绿）；
 *   · 真缺桩时的报错文案直说要补什么，并在调用处打一行 SKIP 退出（退出码 2）。
 * ============================================================ */

/** Windows 路径不区分大小写：登记和查找用同一把 key */
const pathKey = (p) => (process.platform === 'win32' ? String(p).toLowerCase() : String(p));
/** 绝对路径 → 加载器（懒加载 + 缓存，同一依赖只加载一次） */
const REAL_MODULES = {};

/** 把某个源文件登记成「真模块」（.ts/.tsx 走同一个加载器，.js 直接 require） */
function realModule(absFile) {
  const abs = path.resolve(absFile);
  const k = pathKey(abs);
  if (!REAL_MODULES[k]) {
    let cached = null;
    REAL_MODULES[k] = () => {
      if (cached) return cached;
      cached = /\.(ts|tsx)$/.test(abs) ? loadTsxModule(abs) : require(abs);
      return cached;
    };
  }
  return REAL_MODULES[k];
}

/** 相对 specifier → 绝对路径（补 .ts/.tsx/.js 和 /index.*），找不到返回 '' */
function resolveSpecifier(fromFile, id) {
  const base = path.resolve(path.dirname(fromFile), id);
  const cands = [base, base + '.ts', base + '.tsx', base + '.js', path.join(base, 'index.ts'), path.join(base, 'index.tsx')];
  for (const c of cands) {
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch (e) {
      /* 下一个候选 */
    }
  }
  return '';
}

/** 缺桩的报错文案：一眼能分清「套件没跟上 src」和「代码坏了」 */
function missingStubError(file, id, abs) {
  return new Error(
    '测试桩表没跟上 src/ 的重构：' +
      path.relative(ROOT, file) +
      ' 依赖 "' +
      id +
      '"' +
      (abs ? '（解析为 ' + path.relative(ROOT, abs) + '）' : '（文件不存在）') +
      '，但桩表里没登记。\n' +
      '  —— 这不是代码坏了，是这个套件没跟上 src 的改动。\n' +
      '  补法：在对应的 loadTsxModule 桩表里加一条；纯逻辑模块请用 realModule() 登记真实现，' +
      '不要返回 {}（空壳会让行为断言假绿）。'
  );
}

function loadTsxModule(file, stubs) {
  // 按绝对路径加载「真模块」时不带桩表（依赖靠 REAL_MODULES / .js 真 require / 裸包 prefer 真 require）
  stubs = stubs || {};
  const src = fs.readFileSync(file, 'utf8');
  const { code } = esbuild.transformSync(src, {
    loader: 'tsx',
    format: 'cjs',
    jsx: 'automatic',
    target: 'node18',
    charset: 'utf8'
  });
  const mod = { exports: {} };
  const requireStub = (id) => {
    // 1) 精确登记的桩优先  2) 按绝对路径登记的真模块  3) shared/* 之类 .js 真 require
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id]();
    const abs = id.charAt(0) === '.' ? resolveSpecifier(file, id) : '';
    if (abs && REAL_MODULES[pathKey(abs)]) return REAL_MODULES[pathKey(abs)]();
    if (abs && /\.js$/.test(abs)) return require(abs);
    if (id.charAt(0) !== '.') {
      try {
        return require(id);
      } catch (e) {
        /* 落到下面 */
      }
    }
    throw missingStubError(file, id, abs);
  };
  new Function('require', 'module', 'exports', code)(requireStub, mod, mod.exports);
  return mod.exports;
}

/**
 * S6：纯函数现在住在 features/elements/logic.ts（编辑器只 re-export），
 * 编辑器里的 elementsToText 也靠它解析 —— 登记成**真模块**（空壳会让解析断言假绿）。
 * S3：RecordDetail 的「生成代码」交接槽；它依赖 createSlot（唯一的交接原语）。
 */
realModule(path.join(ROOT, 'src', 'features', 'elements', 'logic.ts'));
const loadHandoff = realModule(path.join(ROOT, 'src', 'features', 'codegen', 'handoff.ts'));
// createSlot 必须先登记再实例化 handoff —— handoff.ts 自己会 require 它
realModule(path.join(ROOT, 'src', 'features', 'handoff', 'createSlot.ts'));
const codegenHandoff = loadHandoff();

/**
 * v0.81.0：详情页多了「环境变量」只读视图（type=envvars），渲染走 features/env/siteFields。
 * 登记真模块 —— 那里是 parseEnvVars / serializeEnvVars 的纯逻辑（含 KEY=VALUE 文本、
 * {name,value} 老形状、数组三种形态），桩成空壳的话「密钥打码 / 空值显示 —」这类断言就没意义了。
 */
const envSiteFields = realModule(path.join(ROOT, 'src', 'features', 'env', 'siteFields.tsx'));

/*
 * v0.64：RecordDetail 的窗口宽度不再写死 840，改成 dialogWidthOf(conf)（src/dialogWidth.ts）。
 * 纯常量 + 纯函数，登记真模块；它同时服务 PageElementsEditor 的 '../dialogWidth'。
 */
const dialogWidthMod = realModule(path.join(ROOT, 'src', 'dialogWidth.ts'));

// v1.15.2：详情页复制密码/在浏览器打开的提示走剪贴板真实回执（copy 文案不再写死 30 秒）
realModule(path.join(ROOT, 'src', 'utils', 'clipboardHint.ts'));

/*
 * v0.90.0：siteFields 增加了两条提示（「这段里没认出变量」/「导入 N 个变量」），走 src/msg.ts。
 * 本套件只验字段占位符，不需要真的弹提示；登记一个空壳，别把真的 tip store 拖进来
 * （真 store 会挂定时器，跑起来还会在别处留下未清理的 timer）。
 * 纯逻辑模块才用 realModule()，这里刻意用桩。
 */
REAL_MODULES[pathKey(path.join(ROOT, 'src', 'msg.ts'))] = () => ({ __esModule: true, toast: () => {} });

/*
 * v0.92.3：RecordDetail 现在通过 capabilitiesOf(conf) 读能力开关，
 * 桩表要跟上（这里给一个"全默认"的实现：所有能力关，等价于老行为里的非 sites/apis/sqls/runs）。
 */
REAL_MODULES[pathKey(path.join(ROOT, 'src', 'features', 'collections', 'capabilities.ts'))] = () => ({
  __esModule: true,
  /* 忠实代理：配置声明什么就给什么（一律 false 会让 apis 的按钮凭空消失） */
  capabilitiesOf: (conf) => ({
    open: null,
    copyKinds: [],
    sync: null,
    showRunLog: false,
    favorite: false,
    headerActions: [],
    titleWidthPct: 50,
    linkedReport: null,
    formPrefillAsEnv: false,
    envRefreshOnSave: false,
    envUrlHint: false,
    flowDetail: false,
    respExamplePreview: false,
    sqlEditorField: null,
    runSummary: false,
    ...((conf && conf.capabilities) || {})
  }),
  hasHeaderAction: () => false
});

/** PageElementsEditor：要它真的 parseElements / normalizeMode，不自己再写一份解析 */
let editor;
try {
  editor = loadTsxModule(path.join(ROOT, 'src', 'components', 'PageElementsEditor.tsx'), {
    react: () => hooks,
    'react/jsx-runtime': () => jsxRuntime,
    antd: () => antdProxy,
    '@ant-design/icons': () => iconsProxy,
    '../../shared/locatorModes': () => require('../shared/locatorModes.js'),
    /**
     * v0.54：编辑器多了「实时校验」入口（走 api.sniff* + SniffPanel）。
     * 本套件只验解析与占位符，用不到真校验，给最小桩即可；
     * 不补这两行会直接抛「测试没有为这个依赖准备桩」。
     */
    '../api': () => ({
      __esModule: true,
      default: {
        sniffStatus: async () => ({ ok: true, running: false }),
        sniffStart: async () => ({ ok: false }),
        sniffHighlight: async () => ({ ok: false }),
        sniffReopen: async () => ({ ok: false }),
        sniffStop: async () => ({ ok: true })
      }
    }),
    './SniffPanel': () => ({
      __esModule: true,
      default: () => null,
      describeResult: () => ({ lines: [], tone: 'muted' }),
      phaseLabel: () => '',
      browserLabel: () => ''
    }),
    // v0.87.0：编辑器多了「AI 定位建议」入口（模型通道 + 校验会话都不在本套件范围）
    './ai/AiLocatorPanel': () => ({ __esModule: true, default: () => null }),
    // v1.5.1：编辑器多引了能力变更事件（订阅/广播），本套件不验它，给最小桩即可
    './ai/aiCapabilityEvents': () => ({
      __esModule: true,
      AI_CONFIG_CHANGED_EVENT: 'ai-config:changed',
      aiConfigVersion: () => 0,
      broadcastAiConfigChanged: () => {},
      subscribeAiConfigChanged: () => () => {}
    }),
    // v0.54.1：编辑器多了「codegen 录制」入口，用不到解析器，给最小桩即可
    '../utils/playwrightSnippet': () => ({
      __esModule: true,
      parsePlaywrightSnippet: () => ({ rows: [], skipped: 0, duplicates: 0 }),
      toIdentifier: () => 'el1'
    })
  });
} catch (e) {
  /* 桩表没跟上 src 时别红成一段看不懂的栈：SKIP 行 + 汇总，退出码 2（1 = 断言失败） */
  console.log('===== 记录详情元素表格 + 代码生成 placeholder 测试 =====');
  console.log('  SKIP  整套未执行：' + String((e && e.message) || e).split('\n').join('\n         '));
  console.log('\n0 passed, 0 failed, 1 skipped');
  process.exit(2);
}

const noopComp = () => null;

/* ============================================================
 * v0.56：详情页实时校验的 api 桩
 *
 * bugB 要验「挂载不自动 start、重挂载也不再 start」，所以每次 sniff:start
 * 的入参都得记下来；bugC 要验 browser 有没有带上；bugD 要验连点只发一次。
 * ============================================================ */
const sniffStartCalls = [];
const detailApi = {
  copy: async () => {},
  openUrl: async () => {},
  settings: async () => ({}),
  records: async () => [],
  linksForApi: async () => [],
  removeRecord: async () => {},
  linkRemove: async () => {},
  sniffStart: async (p) => {
    sniffStartCalls.push(p || {});
    return {
      ok: true,
      running: true,
      browser: 'chrome',
      browserChosen: 'auto',
      url: String((p && p.url) || ''),
      name: String((p && p.name) || ''),
      mode: String((p && p.mode) || 'css'),
      selector: String((p && p.selector) || ''),
      found: 1,
      total: 1,
      visible: true,
      inIframe: false,
      reason: '',
      message: ''
    };
  },
  sniffHighlight: async () => ({ ok: true, running: true, browser: 'chrome', browserChosen: 'auto', found: 1, total: 1, visible: true, reason: '' }),
  sniffReopen: async () => ({ ok: true, running: true, browser: 'chrome', browserChosen: 'auto', found: 1, total: 1, visible: true, reason: '' }),
  sniffStatus: async () => ({ ok: true, running: true }),
  sniffStop: async () => ({ ok: true, running: false, message: '浏览器已关闭' })
};

/**
 * v0.81.x：「绑定环境」留空时不再只念「跟随当前环境」，而是「跟随当前环境（站点名）」。
 * 所以 store 桩除了 envUrlOf 还要给 useEnv / currentSiteOf / toSiteEnv；
 * currentSiteOf 读这个可变槽，测试就能分别演「有当前环境」和「还没选环境」两种状态。
 */
const envNow = { current: null };

const detail = loadTsxModule(DETAIL, {
  react: () => hooks,
  'react/jsx-runtime': () => jsxRuntime,
  antd: () => antdProxy,
  '@ant-design/icons': () => iconsProxy,
  marked: () => ({ __esModule: true, marked: { setOptions: () => {}, parse: (s) => String(s) }, default: { setOptions: () => {}, parse: (s) => String(s) } }),
  dompurify: () => ({ sanitize: (s) => s }),
  '../api': () => ({ __esModule: true, default: detailApi }),
  '../msg': () => ({ __esModule: true, toast: () => {} }),
  '../utils': () => ({
    __esModule: true,
    fmtTime: () => '2026-01-01 00:00',
    recordToText: () => '',
    buildCurl: () => ''
  }),
  /*
   * v0.85.x：详情里的 markdown 字段不再走 marked + DOMPurify，
   * 改成 src/components/Markdown.tsx（自研解析器 + 纯 React 渲染）。
   * 那个组件内部用真 React hooks，在假 hooks 环境里跑不了；本套件断言的是字段占位符，
   * 给它一个「只回 props」的桩即可（真实渲染行为由 scripts/test-md-render.cjs 覆盖）。
   * 不补这一行，本套件在 module load 阶段就会按桩表缺失 SKIP —— 129 项断言全都不再执行。
   */
  './Markdown': () => ({ __esModule: true, default: (props) => ({ __comp: 'Markdown', props: props || {} }) }),
  './JsonTableToggle': () => ({ __esModule: true, default: noopComp }),
  /* v1.3.3：详情里的代码字段改用 CodeBlock（maxHeight='none'），本套件只需要它不报错 */
  './CodeBlock': () => ({ __esModule: true, default: noopComp }),
  './VarsEditor': () => ({ __esModule: true, default: noopComp }),
  './MetricsTable': () => ({ __esModule: true, default: noopComp }),
  './ScenePicker': () => ({ __esModule: true, default: noopComp }),
  './AccountsEditor': () => ({ __esModule: true, default: noopComp }),
  './VarFillModal': () => ({ __esModule: true, default: noopComp }),
  './CaseLinkModal': () => ({ __esModule: true, default: noopComp }),
  /*
   * 阶段 2：详情页多了「让模型解释一下」那块（src/components/ai/AiExplainPanel）。
   * 本套件验的是字段占位符，这块给最小桩即可；不登记的话会在 module load 阶段抛，
   * 整套直接 SKIP —— 那就成了「测试没了却没人发现」。
   */
  './ai/AiExplainPanel': () => ({ __esModule: true, default: noopComp }),
  /*
   * 阶段 3：详情页「响应示例」下面多了断言建议那块（src/components/ai/AiAssertionPanel）。
   * 同上给最小桩；它自己的逻辑由 scripts/test-ai-assert-ui.cjs 单独验，不在这里验。
   */
  './ai/AiAssertionPanel': () => ({ __esModule: true, default: noopComp }),
/*
 * v1.16.0：详情顶部多了「发一次」的结果面板（ApiSendPanel）。
 * 本套件验的是字段占位符；面板只在点击后用到那两个导出函数，渲染期不调用。
 * 不登记的话 module load 阶段会按桩表缺失直接 SKIP —— 整套就悄悄没了。
 */
'./ApiSendPanel': () => ({ __esModule: true, default: noopComp, buildApiSendPayload: () => ({}), normalizeSendResult: (x) => x }),
  /*
   * RecordDetail 现在自带一层错误边界（一条脏数据不该顶掉整页）和 failed 空状态。
   * 桩：错误边界直接透传 children —— 本套件要断言的是「正常渲染出来的结构」，
   * 真实边界在没有异常时也确实只返回 children。
   */
  './feedback/ErrorBoundary': () => ({ __esModule: true, default: (props) => (props ? props.children : null) }),
  './states/StateEmpty': () => ({ __esModule: true, default: noopComp }),
  /* 执行类型标签改从 shared/collections 的 RUN_KIND_OPTIONS 取（加了 ui 之后不能再二分），
     直接要真模块 —— 标签文案变了这条断言才跟着变。 */
  '../../shared/collections': () => require('../shared/collections.js'),
  /*
   * v0.71：详情页的元素行末加了「复制定位语句」，用的是 shared 的 previewLocatorCode
   * （和编辑页悬停预览、代码生成器同一个函数）。这里要**真模块**：
   * 断言的是「按 Java / Python 分别生成什么」，桩掉就失去意义了。
   */
  '../../shared/locatorModes': () => require('../shared/locatorModes.js'),
  '../caseIndex': () => ({ __esModule: true, caseKey: () => '', knownCaseKeys: () => new Set(), loadCaseIndex: async () => [] }),
  /*
   * v1.3.2：详情内容区滚动对齐整像素（src/scrollSnap.ts）。
   * 这里桩掉即可 —— 它只调 useRef/useEffect 与真实浏览器 API，行为由
   * scripts/test-scroll-snap.cjs 真跑验证；本套件关心的是字段渲染，不是滚动。
   */
  '../scrollSnap': () => ({
    __esModule: true,
    usePixelScroll: () => ({ current: null }),
    attachNearestScroller: () => () => {}
  }),
  '../../shared/runs': () => ({ __esModule: true, matchOnlyFor: () => true, recentForApi: () => [], resultTone: () => '', runLine: () => '' }),
  '../options': () => ({
    __esModule: true,
    asArray: (v) => (Array.isArray(v) ? v : []),
    fieldOptions: () => [],
    getOptionsSync: () => ({}),
    loadOptions: async () => ({})
  }),
  './PageElementsEditor': () => editor,
  /*
   * v0.55：详情页元素行末多了「▶ 实时校验」，拉起的是同一个 SniffPanel。
   * v0.56：桩改成「把 props 原样留在树上」——bugB 的闸门断言要读面板/按钮的 props
   * （不点校验时它不会出现在树里，正常渲染的断言不受影响）。
   */
  './SniffPanel': () => ({
    __esModule: true,
    default: (props) => ({ __comp: 'SniffPanel', props: props || {} }),
    describeResult: () => ({ lines: [], tone: 'muted' }),
    phaseLabel: () => '',
    browserLabel: () => ''
  }),
  /*
   * 评审 §4.6 S3：详情页「用这条接口生成代码」→ 代码生成页，交接走这个槽。
   * 登记**真模块**而不是 {}：槽是真状态（写入 → 目标页 take 一次就清空），
   * 桩成空对象的话，「点了按钮到底有没有写交接」就再也验不出来。
   */
  '../features/codegen/handoff': () => codegenHandoff,
  /*
   * v0.81.0：详情页复制 cURL 时按当前环境拼地址（envUrlOf），视图里是环境变量那一块。
   * v0.81.x：还要 useEnv / currentSiteOf / toSiteEnv —— 「绑定环境」留空时的提示要说出
   * 此刻解析到哪个站点。三个函数都读 envNow 这一个槽：
   *   · currentSiteOf 返回当前站点记录（null = 还没选环境）；
   *   · toSiteEnv 只把标题当名字 —— 断言关心的是「念出来的名字对不对」，
   *     真实实现里 name 还带域名等回退，那一层由 test-site-env*.cjs 覆盖。
   */
  '../features/env/store': () => ({
    __esModule: true,
    envUrlOf: () => '',
    useEnv: () => ({ sites: [], currentId: '', loading: false, error: '', loaded: true }),
    currentSiteOf: () => envNow.current,
    toSiteEnv: (rec) => ({ name: rec && rec.title ? String(rec.title) : '未命名' })
  }),
  '../features/env/siteFields': () => envSiteFields
});

/* ============================================================
 * 2. 纯函数：elementsToText / elementModeTag / elementLocatorText
 * ============================================================ */

const { elementsToText, elementModeTag, elementLocatorText } = detail;

const ELEMENTS = [
  { name: 'usernameInput', selector: '#username', desc: '用户名输入框' },
  { name: 'passwordInput', selector: '#password', desc: '密码输入框' },
  { name: 'submitBtn', selector: 'button[type=submit]', desc: '登录按钮' }
];
const ELEMENTS_JSON = JSON.stringify(ELEMENTS);

check('模块导出 elementsToText', typeof elementsToText === 'function', typeof elementsToText);
check('模块导出 elementModeTag', typeof elementModeTag === 'function', typeof elementModeTag);

check('elementsToText：3 个元素出 4 行（含表头）', elementsToText(ELEMENTS_JSON).split('\n').length === 4, elementsToText(ELEMENTS_JSON));
check('elementsToText：表头是 名称/定位值/说明（制表符分隔，不是 markdown）', elementsToText(ELEMENTS_JSON).split('\n')[0] === '名称\t定位值\t说明', elementsToText(ELEMENTS_JSON).split('\n')[0]);
check('elementsToText：单行是 name<TAB>selector<TAB>desc', elementsToText(ELEMENTS_JSON).split('\n')[1] === 'usernameInput\t#username\t用户名输入框', elementsToText(ELEMENTS_JSON).split('\n')[1]);
check('elementsToText：不是 markdown 表格（不含 |）', !elementsToText(ELEMENTS_JSON).includes('|'), elementsToText(ELEMENTS_JSON));
check('elementsToText：空 name / desc 补「-」', elementsToText('[{"name":"a","selector":"#a"}]').split('\n')[1] === 'a\t#a\t-', elementsToText('[{"name":"a","selector":"#a"}]').split('\n')[1]);
check('elementsToText：空数组回空串', elementsToText('[]') === '' && elementsToText('') === '', [elementsToText('[]'), elementsToText('')]);
check('elementsToText：老的多行文本格式也认（parseElements 复用）', elementsToText('a = #a\nb = #b').split('\n').length === 3, elementsToText('a = #a\nb = #b'));

check('mode=role 复制成 [Role] button:登录', elementsToText(JSON.stringify([{ name: 'loginBtn', mode: 'role', selector: 'button:登录', desc: '登录按钮' }])).split('\n')[1] === 'loginBtn\t[Role] button:登录\t登录按钮', elementsToText(JSON.stringify([{ name: 'loginBtn', mode: 'role', selector: 'button:登录', desc: '登录按钮' }])).split('\n')[1]);
check('mode=testid 复制成 [TestId] submit', elementLocatorText({ name: 'x', mode: 'testid', selector: 'submit', desc: '' }) === '[TestId] submit', elementLocatorText({ name: 'x', mode: 'testid', selector: 'submit', desc: '' }));
check('mode=css / 缺 mode 不带标签', elementLocatorText({ name: 'x', mode: 'css', selector: '#x', desc: '' }) === '#x' && elementLocatorText({ name: 'x', selector: '#x', desc: '' }) === '#x', elementLocatorText({ name: 'x', selector: '#x', desc: '' }));
check('elementModeTag：css / 缺省 → 空串', elementModeTag('css') === '' && elementModeTag(undefined) === '', [elementModeTag('css'), elementModeTag(undefined)]);
check('elementModeTag：大小写不敏感', elementModeTag('Role') === 'Role', elementModeTag('Role'));
check('elementModeTag：脏值兜底成 css（不显示标签）', elementModeTag('garbage') === '', elementModeTag('garbage'));
check('定位值为空时仍给「-」（不会留空）', elementLocatorText({ name: 'x', mode: 'role', selector: '', desc: '' }) === '[Role] -', elementLocatorText({ name: 'x', mode: 'role', selector: '', desc: '' }));

/* ============================================================
 * 3. 真渲染 RecordDetail：表格结构 / 空态 / 标签 / 复制按钮
 * ============================================================ */

const CONF = {
  key: 'pages',
  name: '页面元素',
  titleField: 'name',
  fields: [
    { key: 'name', label: '页面名', type: 'text' },
    { key: 'url', label: '页面路径', type: 'text' },
    { key: 'elements', label: '元素定位器', type: 'elements' }
  ]
};

function makeRecord(elementsValue) {
  return {
    id: 'p1',
    title: '登录页',
    favorite: 0,
    tags: [],
    updated_at: 1700000000000,
    data: { name: '登录页', url: '/login', elements: elementsValue }
  };
}

function mountDetail(record) {
  hookSlots.length = 0;
  hookIndex = 0;
  pendingEffects = [];
  dirty = false;
  componentFn = detail.default;
  const props = { record, conf: CONF, linkMap: {}, onClose: () => {}, onEdit: () => {}, onDeleted: () => {} };
  const tree = runRenderLoop(props);
  return { tree, nodes: collect(tree, []) };
}

/** 虚拟节点是组件（antd 假组件）时取它的名字 */
const compName = (n) => (n && typeof n.type === 'function' && n.type.__name) || '';

/*
 * v1.1.1：**hooks 数量必须与渲染分支无关**。
 *
 * React #310 的定义就是两次渲染之间 hooks 数量变了，典型成因是某个 hook
 * 写在提前 return 之后。v1.1.0 的窗口重构就踩了这个：
 * `visibleDetailFields` / `detailSections` 两个 useMemo 放在 `if (!record) return null;` 之后，
 * record 为空时少执行 2 个 → 所有资产的详情全炸（用户报的就是这个）。
 *
 * 用现成的迷你运行时分别按两种 record 走一遍，比较 hookIndex 终值。
 */
{
  const countHooks = (record) => {
    hookSlots.length = 0;
    hookIndex = 0;
    pendingEffects = [];
    dirty = false;
    componentFn = detail.default;
    const props = { record, conf: CONF, linkMap: {}, onClose: () => {}, onEdit: () => {}, onDeleted: () => {} };
    try {
      runRenderLoop(props);
    } catch (e) {
      /* 渲染可能因为假组件缺能力而抛，没关系 —— hook 计数在抛之前已经积累 */
    }
    return hookIndex;
  };

  const withRecord = countHooks(makeRecord(ELEMENTS_JSON));
  const withoutRecord = countHooks(null);

  check('hooks 数量与渲染分支无关（record 为空/有值执行同样多的 hook —— React #310 的根因）',
    withRecord === withoutRecord,
    { withRecord, withoutRecord });
  check('至少执行了 10 个 hook（防止上面那条因为两个都是 0 而假绿）',
    withRecord >= 10,
    withRecord);
}

const mounted = mountDetail(makeRecord(ELEMENTS_JSON));
const allNodes = mounted.nodes;
const table = allNodes.find((n) => n.type === 'table');

check('详情里 elements 渲染成了 table（不再是 JSON 字符串）', !!table, allNodes.filter((n) => n.type === 'table').length);
check('表格是只读的（没有任何输入框 / 编辑控件）', !!table && !collect(table, []).some((n) => n.type === 'input' || n.type === 'textarea' || compName(n) === 'Input'), 'found input in table');

{
  const ths = table ? collect(table, []).filter((n) => n.type === 'th').map(textOf) : [];
  check('表格 3 列：名称 / 定位值 / 说明', ths.join('|') === '名称|定位值|说明', ths);
}

{
  // v0.55：行末的「▶ 实时校验」是图标按钮，不占表格列（说明列里靠右），也不进编辑
  const trs = table
    ? collect(table, [])
        .filter((n) => n.type === 'tr')
        .filter((tr) => Array.isArray(tr.props.children) && tr.props.children[0] && tr.props.children[0].type === 'td')
    : [];
  const verifyBtns = trs.map((tr) => collect(tr, []).filter((n) => compName(n) === 'Button' && n.props && n.props['aria-label'] === '实时校验这一行'));
  check(
    '每个元素行末都有一个「▶ 实时校验」按钮（只读入口）',
    trs.length === 3 && verifyBtns.every((list) => list.length === 1),
    verifyBtns.map((l) => l.length)
  );
  check(
    '「▶ 实时校验」是图标按钮（无文字、无输入控件）',
    verifyBtns.every((list) => list.every((b) => !b.props.children && !!b.props.icon)),
    verifyBtns.map((l) => l.map((b) => Object.keys(b.props)))
  );
}

{
  const dataRows = table
    ? collect(table, [])
        .filter((n) => n.type === 'tr')
        .filter((tr) => Array.isArray(tr.props.children) && tr.props.children[0] && tr.props.children[0].type === 'td')
    : [];
  check('3 个元素渲染 3 行数据', dataRows.length === 3, dataRows.length);
  const cells = dataRows.map((tr) => tr.props.children);
  check('第一行：名称 / 定位值 / 说明都对上号', textOf(cells[0][0]) === 'usernameInput' && textOf(cells[0][1]) === '#username' && textOf(cells[0][2]) === '用户名输入框', cells[0].map(textOf));
  check('第三行定位值是 button[type=submit]', textOf(cells[2][1]) === 'button[type=submit]', textOf(cells[2][1]));
  check('定位值单元格用等宽字体（className 含 mono）', /mono/.test(String(cells[0][1].props.className || '')), cells[0][1].props.className);
  check('css 定位值不加 mode 标签', !collect(cells[0][1], []).some((n) => compName(n) === 'Tag'), 'unexpected Tag');
}

{
  // 语义化定位：定位值列前面要有小标签
  const withMode = JSON.stringify([
    { name: 'loginBtn', mode: 'role', selector: 'button:登录', desc: '登录按钮' },
    { name: 'submitBtn', mode: 'testid', selector: 'submit', desc: '提交' },
    { name: 'grid', mode: 'xpath', selector: '//div[@id="x"]', desc: '表格' }
  ]);
  const m = mountDetail(makeRecord(withMode));
  const t = m.nodes.find((n) => n.type === 'table');
  const dataRows = collect(t, [])
    .filter((n) => n.type === 'tr')
    .filter((tr) => Array.isArray(tr.props.children) && tr.props.children[0].type === 'td');
  const tagsOf = (tr) => collect(tr.props.children[1], []).filter((n) => compName(n) === 'Tag').map(textOf);
  check('mode=role 的定位值前面有 [Role] 标签', tagsOf(dataRows[0]).join('') === 'Role', tagsOf(dataRows[0]));
  check('mode=testid 的标签是 TestId', tagsOf(dataRows[1]).join('') === 'TestId', tagsOf(dataRows[1]));
  check('mode=xpath 也有标签（非 css 一律标）', tagsOf(dataRows[2]).join('') === 'XPath', tagsOf(dataRows[2]));
  check('标签和定位值在同一格且定位值仍完整', textOf(dataRows[0].props.children[1]) === 'Rolebutton:登录', textOf(dataRows[0].props.children[1]));
}

{
  const m = mountDetail(makeRecord(ELEMENTS_JSON));
  const texts = m.nodes.map(textOf);
  check('表格上方有数量标题「元素定位器（3 个）」', texts.some((s) => s.includes('元素定位器') && s.includes('（3 个）')), texts.filter((s) => s.includes('元素定位器')));
  const copyBtns = m.nodes.filter((n) => compName(n) === 'Button' && textOf(n).trim() === '复制');
  check('表格上方保留了「复制」按钮', copyBtns.length >= 2, copyBtns.length);
  const elCopyBtn = copyBtns.find((n) => /elementsToText/.test(String(n.props.onClick || '')));
  check('元素表格的复制按钮复制可粘贴文本（elementsToText）', !!elCopyBtn, copyBtns.map((n) => String(n.props.onClick || '')));
}

{
  const m = mountDetail(makeRecord(''));
  const texts = m.nodes.map(textOf);
  check('元素为空时显示「无」', texts.some((s) => s.trim() === '无'), texts.filter((s) => s.includes('无')));
  check('元素为空时不渲染空表格', !m.nodes.some((n) => n.type === 'table'), m.nodes.filter((n) => n.type === 'table').length);
  check('元素为空时不显示数量标题', !texts.some((s) => s.includes('（0 个）')), texts.filter((s) => s.includes('个')));
}

{
  const m = mountDetail(makeRecord('[{"name":"a","selector":"#a","desc":""}]'));
  const texts = m.nodes.map(textOf);
  check('说明为空时补「-」', texts.some((s) => s === '-'), texts);
}

/* ============================================================
 * 3.5 单个元素定位语句的复制（v0.71）
 *
 * 用户需求：以前要复制单个元素的定位语句，得先进编辑页、hover 预览、再划选文字；
 * tooltip 一移开就消失，很容易失手。现在详情页每行给一个复制图标，
 * 图标 hover 时用 tooltip 显示「将复制什么」——一个控件同时解决「看」和「复制」。
 *
 * 用户明确要求：**只出定位器，不带变量名**（带了容易和代码里已有的冲突，贴过去还得手改）。
 * ============================================================ */

{
  const m = mountDetail(makeRecord(ELEMENTS_JSON));
  const t = m.nodes.find((n) => n.type === 'table');
  const dataRows = collect(t, [])
    .filter((n) => n.type === 'tr')
    .filter((tr) => Array.isArray(tr.props.children) && tr.props.children[0] && tr.props.children[0].type === 'td');

  const copyOf = (tr) =>
    collect(tr, []).filter((n) => compName(n) === 'Button' && n.props && n.props['aria-label'] === '复制定位语句');
  const copyBtns = dataRows.map(copyOf);
  check(
    '每个元素行都有一个「复制定位语句」按钮',
    dataRows.length === 3 && copyBtns.every((l) => l.length === 1),
    copyBtns.map((l) => l.length)
  );
  check(
    '复制按钮是图标按钮（不占文字宽度，表格才挤得下）',
    copyBtns.every((l) => l.every((b) => !!b.props.icon && !b.props.children)),
    copyBtns.map((l) => l.map((b) => Object.keys(b.props)))
  );

  // tooltip 预览：里面应该是生成好的定位语句
  const tips = collect(t, []).filter((n) => compName(n) === 'Tooltip' && n.props && n.props.title);
  const tipTexts = tips.map((tp) => textOf(tp.props.title));
  check('复制按钮带 tooltip 预览（不用点开就知道复制什么）', tipTexts.length >= 3, tipTexts.length);
  check(
    'tooltip 里是 Java 定位语句（默认语言）',
    tipTexts.some((x) => x.indexOf('page.locator("#username")') >= 0),
    tipTexts.slice(0, 3)
  );
  check(
    '只出定位器、不带变量名（用户明确要求）',
    !tipTexts.some((x) => /usernameInput\s*=/.test(x)),
    tipTexts.filter((x) => /usernameInput\s*=/.test(x))
  );

  // 表级语言切换
  const langBtns = m.nodes.filter(
    (n) => n.type === 'button' && (textOf(n).trim() === 'Java' || textOf(n).trim() === 'Python')
  );
  check('表级有 Java / Python 切换按钮（一次切换影响整张表）', langBtns.length === 2, langBtns.map(textOf));

  // 空定位值那一行不给复制按钮（没东西可复制）
  const onlyEmpty = mountDetail(makeRecord('[{"name":"a","selector":"","desc":""}]'));
  const emptyCopies = onlyEmpty.nodes.filter((n) => compName(n) === 'Button' && n.props && n.props['aria-label'] === '复制定位语句');
  check('定位值为空的行不出复制按钮', emptyCopies.length === 0, emptyCopies.length);
}

/* ============================================================
 * 4. 源码守卫：实现方式不被改回去
 * ============================================================ */

const detailSrc = stripComments(fs.readFileSync(DETAIL, 'utf8'));

check('RecordDetail 从 PageElementsEditor 导入 parseElements（复用纯函数）', /import\s*\{[^}]*\bparseElements\b[^}]*\}\s*from\s*'\.\/PageElementsEditor'/.test(detailSrc), 'no parseElements import');
check(
  '详情页复用 SniffPanel 做实时校验（不另造一套面板）',
  /import\s+SniffPanel[^;]*from\s*'\.\/SniffPanel'/.test(detailSrc) && /<SniffPanel/.test(detailSrc),
  'no SniffPanel import/render'
);
check(
  '校验会话由详情页自己管（挂载 sniffStart / 关闭 sniffStop）',
  /sniffStart/.test(detailSrc) && /sniffStop/.test(detailSrc) && /const stopAndClose/.test(detailSrc),
  'session lifecycle missing'
);
check('elements 分支用 parseElements(raw) 解析，不自己再解析一遍', /const rows = parseElements\(raw\)/.test(detailSrc), 'not using parseElements');
check('elements 走独立渲染分支（f.type === elements）', /f\.type === 'elements' \?/.test(detailSrc) || /case 'elements'/.test(detailSrc), 'no elements branch');
check('复制按钮调用 elementsToText（不是 JSON.stringify / markdown）', /copy\(elementsToText\(raw\)/.test(detailSrc), 'copy not using elementsToText');
{
  const fnAt = detailSrc.indexOf('export function elementsToText');
  // 只截这个函数体：再往后就是组件（里面有 'text' | 'json' 这种联合类型，会误伤「不含 |」的判断）
  const fnEnd = detailSrc.indexOf('type Props', fnAt);
  const fnBody = fnAt >= 0 ? detailSrc.slice(fnAt, fnEnd > 0 ? fnEnd : fnAt + 600) : '';
  check('elementsToText 用制表符拼接（可粘贴，不是 markdown）', /\.join\('\\t'\)/.test(fnBody) && !/'\s*\|\s*'/.test(fnBody), fnBody.slice(0, 200));
}
{
  // 从 renderElements 开始找「空元素」分支，别抓到 elementsToText 里同名的 if (!rows.length)
  const startAt = detailSrc.indexOf('const renderElements');
  const emptyAt = startAt >= 0 ? detailSrc.indexOf('if (!rows.length)', startAt) : -1;
  // 截到同级缩进的 if 收尾（再往后就是带 table 的正常分支）
  const emptyEnd = emptyAt >= 0 ? detailSrc.indexOf('\n    }', emptyAt) : -1;
  const emptyBody = emptyAt >= 0 ? detailSrc.slice(emptyAt, emptyEnd > 0 ? emptyEnd : emptyAt + 400) : '';
  check('空元素分支里只给「无」，没有 table', /无/.test(emptyBody) && !/<table/.test(emptyBody), emptyBody.slice(0, 240));
}
check('定位值单元格带 className="mono"', /<td className="mono"/.test(detailSrc), 'no mono cell');
check('mode 标签只在非 css 时渲染（tag ? 条件）', /const tag = elementModeTag\(el\.mode\)/.test(detailSrc) && /\{tag \?/.test(detailSrc), 'tag not conditional');

/* ---------- 4.1 v0.73.4：详情页的账号列表不能永远显示「—」 ---------- */
/**
 * 病历：`data.accounts` 在库里是**数组**，而 AccountsEditor 只认 JSON 字符串。
 * 原实现 `String(raw)` 把数组变成 `"[object Object],[object Object]"`，
 * parseAccounts 解析失败 → 返回空数组 → 界面永远「—」（用户截图里就是这样）。
 * 编辑页（RecordForm）早就做了数组→字符串的转换，详情页漏了。
 */
{
  const at = detailSrc.indexOf("case 'accounts'");
  // 只截「accounts 这一个 case」：到下一个 case 为止（否则会把相邻 scene/vars 的 String(raw) 也算进来）
  const nextAt = at >= 0 ? detailSrc.indexOf("case '", at + 10) : -1;
  const body = at >= 0 ? detailSrc.slice(at, nextAt > 0 ? nextAt : at + 700) : '';
  check(
    'v0.73.4：详情页 accounts 分支做了「数组 → JSON 字符串」转换',
    /Array\.isArray\(raw\)/.test(body) && /JSON\.stringify/.test(body),
    body ? body.slice(0, 200) : 'accounts 分支没找到'
  );
  check(
    'v0.73.4：详情页 accounts 分支不再直接 String(raw)（那会把数组变成 [object Object]）',
    !!body && !/value=\{String\(raw\)\}/.test(body),
    body ? body.slice(0, 200) : 'accounts 分支没找到'
  );
}

/* ---------- 4.2 v0.73.4：骨架屏不该有呼吸动画 ---------- */
/**
 * 用户原话：「切换页面有一闪而过的拖影」。
 * 根因之一就是 `.loading-bar` 的 `skeleton-breathe` 无限动画 + alt 延迟 0.2s，
 * 同一行里几个 bar 的透明度不同步，看起来像残影。
 */
{
  const css = fs.readFileSync(path.join(ROOT, 'src', 'styles.css'), 'utf8');
  const barAt = css.indexOf('.loading-bar {');
  const barBody = barAt >= 0 ? css.slice(barAt, barAt + 260) : '';
  check(
    'v0.73.4：.loading-bar 没有无限呼吸动画（拖影的来源）',
    !!barBody && !/animation\s*:\s*skeleton-breathe/.test(barBody) && !/@keyframes\s+skeleton-breathe/.test(css),
    barBody ? barBody.slice(0, 160) : '.loading-bar 规则没找到'
  );
  check(
    'v0.73.4：骨架延迟阈值收在一个常量里（三个页面共用，不各写死数字）',
    /export const SKELETON_DELAY_MS\s*=\s*\d+/.test(
      fs.readFileSync(path.join(ROOT, 'src', 'components', 'states', 'LoadingRows.tsx'), 'utf8')
    ),
    'SKELETON_DELAY_MS 没导出'
  );
}

/* ============================================================
 * 5. CodegenPage：每个 Select 都有 placeholder
 * ============================================================ */

const codegenSrc = stripComments(fs.readFileSync(CODEGEN, 'utf8'));

/** 取出每个 <Select ... /> 的完整标签文本（CodegenPage 里都是自闭合） */
function selectTags(src) {
  const out = [];
  const re = /<Select(\s|$)/g;
  let m;
  while ((m = re.exec(src))) {
    const start = m.index;
    const selfClose = src.indexOf('/>', start);
    const closing = src.indexOf('</Select>', start);
    let stop;
    if (selfClose >= 0 && (closing < 0 || selfClose < closing)) stop = selfClose + 2;
    else if (closing >= 0) stop = closing + '</Select>'.length;
    else stop = src.length;
    out.push(src.slice(start, stop));
    re.lastIndex = stop;
  }
  return out;
}

const selects = selectTags(codegenSrc);
/*
 * 数量是故意钉死的「绊线」：新增一个 Select 却没配 placeholder 时，
 * 下面那条「每个都有 placeholder」的断言不会自己发现「少了一个」——
 * 只有数量对上，才能保证扫到的就是全部。
 *
 * 6 个 = 生成目标 / 配置文件（v0.74.3 的「读配置」开关打开时才出现）/
 *        接口记录 / 文件接口 / 页面 / 定位方式
 */
check(
  'CodegenPage 里扫到 6 个 Select（生成目标 / 配置文件 / 接口记录 / 文件接口 / 页面 / 定位方式）',
  selects.length === 6,
  selects.length
);

const missing = selects.filter((s) => !/placeholder=/.test(s));
check('每个 Select 都有 placeholder（逐个检查，不是只查第一个）', missing.length === 0, missing.map((s) => s.split('\n')[0] + ' ...' + s.slice(-60)));

// v0.63：接口记录改成多选，文案是「勾一个或多个接口记录…」，仍然必须含「接口」字样
const apiSelect = selects.find((s) => s.includes('勾一个或多个接口记录')) || '';
check('接口记录下拉的 placeholder 含「接口」字样', /placeholder=\{[^}]*勾一个或多个接口记录/.test(apiSelect), apiSelect.slice(0, 200));
check(
  '接口记录下拉的 value 用 undefined 兜底（antd 的 "" 会吞 placeholder）',
  /value=\{apiIds\.length \? apiIds : undefined\}/.test(apiSelect),
  apiSelect.slice(0, 200)
);

const fileSelect = selects.find((s) => s.includes('openapiItems.map')) || '';
check('OpenAPI 文件分支的接口下拉也有 placeholder', /placeholder="[^"]*接口[^"]*"/.test(fileSelect), fileSelect.slice(0, 200));
check('文件分支的 value 也兜底成 undefined（初值 -1）', /value=\{openapiIdx >= 0 \? openapiIdx : undefined\}/.test(fileSelect), fileSelect.slice(0, 200));

const pageSelect = selects.find((s) => s.includes('pages.map')) || '';
check('页面元素下拉的 placeholder 仍在（v0.44 的不能丢）', /选一个已保存的页面/.test(pageSelect), pageSelect.slice(0, 160));

/* ============================================================
 * 6. antd 实测：value="" 会吞掉 placeholder（根因证据）
 * ============================================================ */

{
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const { Select } = require('antd');
  const PH = '选一个接口记录（会用它生成测试类）';

  const htmlEmpty = renderToStaticMarkup(React.createElement(Select, { value: '', placeholder: PH, options: [] }));
  check('antd v5：受控 value="" 时 placeholder 不渲染（这就是「接口下拉缺提示」的根因）', !htmlEmpty.includes(PH), htmlEmpty.slice(0, 160));

  const htmlUndef = renderToStaticMarkup(React.createElement(Select, { value: undefined, placeholder: PH, options: [] }));
  check('antd v5：value=undefined 时 placeholder 正常渲染', htmlUndef.includes(PH), htmlUndef.slice(0, 160));

  const htmlNum = renderToStaticMarkup(React.createElement(Select, { value: -1, placeholder: PH, options: [] }));
  check('antd v5：value=-1（文件分支初值）同样吞 placeholder', !htmlNum.includes(PH), htmlNum.slice(0, 160));
}

/* ============================================================
 * 7. recordToText 的 elements 现状（不在本任务可改范围，记进 notes）
 * ============================================================ */

{
  const utilsSrc = fs.readFileSync(UTILS, 'utf8');
  check(
    'recordToText 仍未特殊处理 elements（utils.ts 不在本任务可改范围，已写进 notes 建议）',
    !/elements/.test(utilsSrc),
    utilsSrc.split('\n').filter((l) => /elements/.test(l))
  );
}

/* ============================================================
 * 8. v0.56 bugB：详情页的校验只能由「刚点了 ▶」启动
 *
 * 这里不只看源码：把 DetailElementSniff 真跑一遍（迷你 hooks 运行时），
 * 数 sniff:start 的调用次数 —— 挂载不该发、重挂载不该发、点 ▶ 才发、连点只发一次。
 * ============================================================ */

const TARGET = { name: 'usernameInput', mode: 'css', selector: '#username' };

function mountDetailSniff(props) {
  hookSlots.length = 0;
  hookIndex = 0;
  pendingEffects = [];
  dirty = false;
  componentFn = detail.DetailElementSniff;
  return runRenderLoop(props);
}

function sniffProps(patch) {
  return Object.assign(
    {
      url: 'http://127.0.0.1:8080/login',
      target: TARGET,
      browser: 'auto',
      autoStart: false,
      onStarted: () => {},
      onBrowserChange: () => {},
      onClose: () => {}
    },
    patch || {}
  );
}

/** 面板节点（桩组件 props 里有 onRestart/browserNotice） */
function findPanelNode(tree) {
  return collect(tree, []).find((n) => n.props && typeof n.props.onRestart === 'function' && 'browserNotice' in n.props) || null;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

(async () => {
  check('DetailElementSniff 被导出（测试/排查可直接跑它）', typeof detail.DetailElementSniff === 'function', typeof detail.DetailElementSniff);

  /* 8.1 挂载不启动（bugB 的核心） */
  sniffStartCalls.length = 0;
  let startedCount = 0;
  const picked = [];
  const propsIdle = sniffProps({
    onStarted: () => (startedCount += 1),
    onBrowserChange: (b) => picked.push(b)
  });
  let tree = mountDetailSniff(propsIdle);
  check('bugB：autoStart=false 时挂载不发 sniff:start', sniffStartCalls.length === 0, sniffStartCalls.length);
  check('bugB：挂载时 onStarted 也没被调用（没启动就不算启动过）', startedCount === 0, startedCount);
  let panel = findPanelNode(tree);
  check('面板仍然渲染出来（phase=idle，未启动）', !!panel && panel.props.phase === 'idle' && panel.props.busy === false, panel && [panel.props.phase, panel.props.busy]);
  check('未启动时面板也拿到「结束校验」（bugA 在详情页同样成立）', !!panel && typeof panel.props.onStopBrowser === 'function');

  /* 8.2 点「重新开始」才启动，且带上 browser / 目标 */
  panel.props.onRestart();
  check('bugB：点下去才发 sniff:start', sniffStartCalls.length === 1, sniffStartCalls.length);
  check('bugC：详情页启动入参带 browser=auto', sniffStartCalls[0].browser === 'auto', sniffStartCalls[0]);
  check('启动入参带 url / 元素名 / 定位值', sniffStartCalls[0].url === 'http://127.0.0.1:8080/login' && sniffStartCalls[0].name === 'usernameInput' && sniffStartCalls[0].selector === '#username', sniffStartCalls[0]);

  /* 8.3 bugD：连点只发一次 */
  panel.props.onRestart();
  panel.props.onRestart();
  check('bugD：详情页连点也只发一次 sniff:start', sniffStartCalls.length === 1, sniffStartCalls.length);

  /* 8.4 回包后进入 ready */
  await settle();
  tree = runRenderLoop(propsIdle);
  panel = findPanelNode(tree);
  check('回包后 phase=ready（面板报事实）', !!panel && panel.props.phase === 'ready' && panel.props.resp && panel.props.resp.ok === true, panel && panel.props.phase);

  /* 8.5 bugC：切换浏览器不打断会话，下一次启动生效 */
  const beforeSwitch = sniffStartCalls.length;
  panel.props.onBrowserChange('chrome');
  tree = runRenderLoop(propsIdle);
  panel = findPanelNode(tree);
  check('bugC：切换回调把选择交回父组件（父组件写 localStorage）', picked.join(',') === 'chrome', picked);
  check('bugC：会话存在时提示「已切换，重新点校验生效」', !!panel && panel.props.browserNotice === '已切换，重新点校验生效', panel && panel.props.browserNotice);
  check('bugC：切换本身不重启会话', sniffStartCalls.length === beforeSwitch, [beforeSwitch, sniffStartCalls.length]);
  panel.props.onRestart();
  check('bugC：下一次启动用切换后的浏览器（chrome）', sniffStartCalls[sniffStartCalls.length - 1].browser === 'chrome', sniffStartCalls.map((p) => p.browser));

  /* 8.6 autoStart=true（父组件判定「刚点过 ▶」）+ 重挂载不再启动 */
  sniffStartCalls.length = 0;
  let startedOnce = 0;
  const propsFresh = sniffProps({ autoStart: true, onStarted: () => (startedOnce += 1) });
  mountDetailSniff(propsFresh);
  check('autoStart=true 时启动一次，并回报「已启动」', sniffStartCalls.length === 1 && startedOnce === 1, [sniffStartCalls.length, startedOnce]);

  // 同一个 nonce 已经启动过 → 抽屉重开时父组件算出 autoStart=false
  const treeRemount = mountDetailSniff(sniffProps({ autoStart: false }));
  check('bugB：重挂载（这个 nonce 已启动过）绝不再自动 start', sniffStartCalls.length === 1, sniffStartCalls.length);
  check('bugB：重挂载后面板是未启动状态，不假装在跑', (findPanelNode(treeRemount) || { props: {} }).props.phase === 'idle');

  /* 8.7 源码守卫：闸门、stop、换记录收尾都不能被改回去 */
  const detailSrc2 = stripComments(fs.readFileSync(DETAIL, 'utf8'));
  check('bugB：父组件用 startedNonce 记住已启动过的 nonce', /const startedNonce = useRef\(0\)/.test(detailSrc2), 'no startedNonce');
  check('bugB：渲染时 autoStart 由 nonce 与 startedNonce 比较得出', /autoStart=\{verify\.nonce !== startedNonce\.current\}/.test(detailSrc2), 'autoStart not gated');
  check('bugB：子组件只在 autoStart 时才 onStarted + start', /if \(autoStart\) \{[\s\S]{0,160}onStarted\(\);[\s\S]{0,80}start\(\)/.test(detailSrc2), 'mount still auto-starts');
  check('bugB：verify 里存的是 { target, nonce }（不再是 seq）', /target: SniffTarget; nonce: number/.test(detailSrc2) && !/verify\.seq/.test(detailSrc2), 'still verify.seq');
  check('bugB：stopVerify 清 target 并调一次 sniffStop', /const stopVerify = \(\) =>/.test(detailSrc2) && /sniffStop/.test(detailSrc2), 'no stopVerify');
  check('bugB：抽屉 onClose 先 stopVerify 再关', /onClose=\{\(\) => \{[\s\S]{0,80}stopVerify\(\);[\s\S]{0,40}onClose\(\);/.test(detailSrc2), 'drawer close not stopping');
  check('bugB：换一条记录（recordId 变）也收尾', /lastRecordId/.test(detailSrc2), 'no record switch guard');
  check('bugC：详情页的浏览器选择从 localStorage 初始化', /useState<SniffBrowser>\(\(\) => readSniffBrowser\(\)\)/.test(detailSrc2), 'no browser state');
  check('bugC：详情页重新打开页面带上浏览器', /reopenWithBrowser\(request, url, browserRef\.current\)/.test(detailSrc2), 'reopen without browser');
  check('bugC/D：详情页也传 browser / onBrowserChange 给面板', /browser=\{sniffBrowser\}/.test(detailSrc2) && /onBrowserChange=\{changeSniffBrowser\}/.test(detailSrc2), 'panel props missing');

  /* ============================================================
   * 8.8 S3：接口记录 →「代码生成」的交接（评审 §4.6 S3）
   *
   * RecordDetail 这一轮多了两个**可选** prop：onNavigate / onOpenCase。
   * 这里只验 onNavigate 那条链路，因为它有可观测的行为：
   *   点「用这条接口生成代码」→ 先往 features/codegen/handoff 写一条交接 → 再切页。
   * 顺序不能反（目标页是「挂载时 take」，反了就是「跳过去但什么都没选中」）。
   * 交接槽本身登记的是**真模块**，所以下面这几条断言验的是真状态，
   * 不是「函数被调用过」这种被桩糊出来的假绿。
   * ============================================================ */
  {
    const APIS_CONF = {
      key: 'apis',
      name: '接口记录',
      titleField: 'title',
      fields: [
        { key: 'name', label: '接口名', type: 'text' },
        { key: 'url', label: '地址', type: 'text' }
      ],
      /* v0.92.3：真实配置里 apis 声明了 respExamplePreview；假 conf 要一致 */
      capabilities: { respExamplePreview: true, headerActions: [], copyKinds: [] }
    };
    const apiRecord = { id: 7, title: '创建订单', favorite: 0, tags: [], updated_at: 1700000000000, data: { name: '创建订单', url: 'http://x/order' } };
    const mountApis = (extra) => {
      hookSlots.length = 0;
      hookIndex = 0;
      pendingEffects = [];
      dirty = false;
      componentFn = detail.default;
      const props = Object.assign(
        { record: apiRecord, conf: APIS_CONF, linkMap: {}, onClose: () => {}, onEdit: () => {}, onDeleted: () => {} },
        extra || {}
      );
      return { props, tree: runRenderLoop(props) };
    };
    const findGenBtn = (tree) =>
      collect(tree, []).find((n) => compName(n) === 'Button' && textOf(n).indexOf('用这条接口生成代码') >= 0) || null;

    check('S3：没有 onNavigate 时不渲染「生成代码」按钮（不留点了没反应的死入口）', !findGenBtn(mountApis({}).tree), 'button rendered without onNavigate');

    const nav = [];
    let slotWhenNavigating = null;
    const mounted2 = mountApis({
      onNavigate: (r) => {
        nav.push(r);
        // 切页那一刻目标页会做什么，这里就做什么 —— 用来验「先写槽、再切页」的顺序
        slotWhenNavigating = codegenHandoff.takeCodegenHandoff();
      }
    });
    const genBtn = findGenBtn(mounted2.tree);
    check('S3：给了 onNavigate 才出现「用这条接口生成代码」', !!genBtn, collect(mounted2.tree, []).filter((n) => compName(n) === 'Button').map(textOf));
    if (genBtn) genBtn.props.onClick();
    check(
      'S3：切页之前交接槽里已经有这条接口（顺序不能反；apiId 统一成字符串）',
      !!(slotWhenNavigating && slotWhenNavigating.apiId === '7' && slotWhenNavigating.apiName === '创建订单'),
      slotWhenNavigating
    );
    check('S3：切到的是 codegen 工具页（route 判别联合的 tool 分支）', nav.length === 1 && nav[0] && nav[0].type === 'tool' && nav[0].key === 'codegen', nav);

    // 再点一次，这次用「不消费槽位」的 onNavigate，好把「只生效一次」验干净
    const mounted3 = mountApis({ onNavigate: () => {} });
    const genBtn3 = findGenBtn(mounted3.tree);
    if (genBtn3) genBtn3.props.onClick();
    const takenOnce = codegenHandoff.takeCodegenHandoff();
    check(
      'S3：交接槽只生效一次（写入后 take 一次拿到值，第二次 take 为空）',
      !!(takenOnce && takenOnce.apiId === '7') && codegenHandoff.takeCodegenHandoff() === null,
      takenOnce
    );
  }

  /* ============================================================
   * 8.9 v0.81.2 / v0.81.x：关联字段空着要说「留空是什么意思」
   *
   * 病：接口记录的「绑定环境」没填时，详情里只有一个破折号，
   * 而那个空位其实有含义（跟随右上角「当前环境」）。用户原话是
   * 「添加类似 placeholder 的提示」。所以：有 placeholder 就显示它，
   * 空值和「关联对象被删」必须走两个分支，不能都显示「已删除」。
   *
   * v0.81.x 再进一步：「留空 = 跟随当前环境」等于让用户自己抬头去页头看
   * 切到哪套环境了，所以这句要**把此刻解析到的站点名念出来**；没选环境就说
   * 「还没选环境」。四条边界一起钉死：
   *   ① 只有「绑定环境」(siteId) 走这句 —— 别的关联字段哪怕带 placeholder 也照旧；
   *   ② 单行省略 + title 全文（站点名再长也不撑破那一行）；
   *   ③ 空值和「关联对象被删」仍是两个分支；
   *   ④ 站点名来自 store 快照（currentSiteOf），不自己读 localStorage。
   * ============================================================ */
  {
    const LINK_CONF = {
      key: 'apis',
      name: '接口记录',
      titleField: 'name',
      fields: [
        { key: 'name', label: '接口名', type: 'text' },
        { key: 'siteId', label: '绑定环境', type: 'link', linkTo: 'sites', placeholder: '留空 = 跟随当前环境' },
        // 同样有 placeholder、但不是「跟随」语义的关联字段：提示必须是它自己那句
        { key: 'caseId', label: '关联用例', type: 'link', linkTo: 'cases', placeholder: '留空 = 不关联用例' },
        // 没有 placeholder 的关联字段：空着时仍该给破折号，不能冒出一句莫名其妙的说明
        { key: 'ownerId', label: '负责人', type: 'link', linkTo: 'accounts' }
      ]
    };
    const mountLink = (data, linkMap) => {
      hookSlots.length = 0;
      hookIndex = 0;
      pendingEffects = [];
      dirty = false;
      componentFn = detail.default;
      const record = { id: 9, title: '查库存', favorite: 0, tags: [], updated_at: 1700000000000, data };
      return runRenderLoop({ record, conf: LINK_CONF, linkMap: linkMap || {}, onClose: () => {}, onEdit: () => {}, onDeleted: () => {} });
    };
    const rowOf = (tree, label) =>
      collect(tree, []).find(
        (n) => n.type === 'div' && n.props && String(n.props.className || '') === 'field-row' && textOf(n).startsWith(label)
      ) || null;
    const rowText = (tree, label) => {
      const row = rowOf(tree, label);
      return row ? textOf(row).slice(label.length) : null;
    };

    /* ① 有当前环境：念出站点名（这是本轮用户要的「具体」） */
    envNow.current = { id: 's1', title: '资产管理系统-测试' };
    check(
      'v0.81.x：绑定环境留空 + 有当前环境 → 「跟随当前环境（站点名）」',
      rowText(mountLink({ name: '查库存', siteId: '' }), '绑定环境') === '跟随当前环境（资产管理系统-测试）',
      rowText(mountLink({ name: '查库存', siteId: '' }), '绑定环境')
    );

    /* ② 没选环境：不能空着，也不能谎称跟随了谁 */
    envNow.current = null;
    check(
      'v0.81.x：绑定环境留空 + 还没选环境 → 「跟随当前环境（还没选环境）」',
      rowText(mountLink({ name: '查库存', siteId: '' }), '绑定环境') === '跟随当前环境（还没选环境）',
      rowText(mountLink({ name: '查库存', siteId: '' }), '绑定环境')
    );

    /* ③ 单行省略 + title 全文：长站点名不撑破那一行，悬停仍能看到全句 */
    envNow.current = { id: 's2', title: '一个特别特别特别长的站点名字用来验证省略号不会把这一行撑开' };
    {
      const tree = mountLink({ name: '查库存', siteId: '' });
      const row = rowOf(tree, '绑定环境');
      const span = row ? collect(row, []).find((n) => /ellipsis/.test(String(n.props && n.props.className || ''))) : null;
      check(
        'v0.81.x：跟随提示是单行省略（.ellipsis）+ title 给全句',
        !!span &&
          /muted/.test(String(span.props.className)) &&
          span.props.title === '跟随当前环境（一个特别特别特别长的站点名字用来验证省略号不会把这一行撑开）' &&
          textOf(span) === String(span.props.title),
        span ? { cls: span.props.className, title: span.props.title, text: textOf(span) } : 'no ellipsis span'
      );
    }

    /* ④ 只有「绑定环境」这么干：别的关联字段照旧用自己那句（不能一律替换成「跟随」） */
    envNow.current = { id: 's1', title: '资产管理系统-测试' };
    check(
      'v0.81.x：其它关联字段留空仍用自己的 placeholder（不套「跟随当前环境」）',
      rowText(mountLink({ name: '查库存', caseId: '' }), '关联用例') === '留空 = 不关联用例',
      rowText(mountLink({ name: '查库存', caseId: '' }), '关联用例')
    );

    check(
      'v0.81.2：留空不再显示「关联记录已删除」（两个分支不能混）',
      String(rowText(mountLink({ name: '查库存', siteId: '' }), '绑定环境') || '').indexOf('已删除') < 0,
      rowText(mountLink({ name: '查库存', siteId: '' }), '绑定环境')
    );
    check(
      'v0.81.2：绑了存在的环境 → 显示环境名（不是 placeholder）',
      rowText(mountLink({ name: '查库存', siteId: 's1' }, { s1: '资产管理系统-测试' }), '绑定环境') === '资产管理系统-测试',
      rowText(mountLink({ name: '查库存', siteId: 's1' }, { s1: '资产管理系统-测试' }), '绑定环境')
    );
    check(
      'v0.81.2：绑了不存在的环境 → 仍是「关联记录已删除」',
      String(rowText(mountLink({ name: '查库存', siteId: 'gone' }), '绑定环境') || '').indexOf('关联记录已删除') >= 0,
      rowText(mountLink({ name: '查库存', siteId: 'gone' }), '绑定环境')
    );
    check(
      'v0.81.2：没有 placeholder 的关联字段空着仍是破折号（说明不能凭空造）',
      String(rowText(mountLink({ name: '查库存', ownerId: '' }), '负责人') || '').trim() === '—',
      rowText(mountLink({ name: '查库存', ownerId: '' }), '负责人')
    );
    envNow.current = null;
  }

  /*
   * 8.10 v0.82.1：站点表单「环境变量」保存时清掉没填名字的空行。
   *
   * 病根：账号列表早就做了 dropEmptyAccounts，变量表一直没有 —— 点一下「添加变量」
   * 不填就保存，空行原样落库，列表里「变量」计数虚高，详情里也多一行空表格。
   * 清得早也不行：输入时清会把用户正在敲的那一行删掉，所以只能在保存路径上清。
   */
  {
    const sf = envSiteFields();
    const rowsOf = (raw) => {
      const out = sf.dropEmptyEnvVars(raw);
      try {
        return JSON.parse(out || '[]');
      } catch (e) {
        return null; // 纯文本老记录：不是 JSON，按「原样返回」判
      }
    };

    check('v0.82.1：siteFields 导出 dropEmptyEnvVars', typeof sf.dropEmptyEnvVars === 'function', typeof sf.dropEmptyEnvVars);
    check(
      'v0.82.1：变量名空的行被丢掉',
      (rowsOf(JSON.stringify([{ name: '', value: '' }, { name: 'token', value: '1' }])) || []).length === 1,
      sf.dropEmptyEnvVars(JSON.stringify([{ name: '', value: '' }, { name: 'token', value: 'this-is-a-test-token' }]))
    );
    check(
      'v0.82.1：只有空白字符的名字也算空',
      (rowsOf(JSON.stringify([{ name: '   ', value: 'x' }])) || []).length === 0,
      sf.dropEmptyEnvVars(JSON.stringify([{ name: '   ', value: 'x' }]))
    );
    check(
      'v0.82.1：名字有值、值空的行保留（那是「先占位后填值」）',
      (rowsOf(JSON.stringify([{ name: 'region', value: '' }])) || []).length === 1,
      sf.dropEmptyEnvVars(JSON.stringify([{ name: 'region', value: '' }]))
    );
    check(
      'v0.82.1：全空 → 空字符串，不落 []',
      sf.dropEmptyEnvVars(JSON.stringify([{ name: '', value: '' }])) === '',
      sf.dropEmptyEnvVars(JSON.stringify([{ name: '', value: '' }]))
    );
    check(
      'v0.82.1：标了 secret 但没名字的也丢（只剩个密钥标记没有意义）',
      (rowsOf(JSON.stringify([{ name: '', value: 'x', secret: true }])) || []).length === 0,
      sf.dropEmptyEnvVars(JSON.stringify([{ name: '', value: 'x', secret: true }]))
    );
    check(
      'v0.82.2：KEY=VALUE 文本现在读得出来了（v0.82.1 之前那个分支是死的）',
      JSON.stringify(rowsOf('a=1\nb=2')) === JSON.stringify([{ key: 'a', value: '1' }, { key: 'b', value: '2' }]),
      sf.dropEmptyEnvVars('a=1\nb=2')
    );
    check(
      'v0.82.2：文本保存时归一成 JSON（形状统一，不再把文本原样回写）',
      sf.dropEmptyEnvVars('a=1\nb=2') === JSON.stringify([{ key: 'a', value: '1' }, { key: 'b', value: '2' }]),
      sf.dropEmptyEnvVars('a=1\nb=2')
    );
    check(
      'v0.82.2：一段根本不含 = 的字符串仍然原样保留（谁也认不出，不能替人清空）',
      sf.dropEmptyEnvVars('这是一段谁也看不懂的备注') === '这是一段谁也看不懂的备注',
      sf.dropEmptyEnvVars('这是一段谁也看不懂的备注')
    );
    check('v0.82.1：传 undefined / null 不抛', (() => {
      try {
        sf.dropEmptyEnvVars(undefined);
        sf.dropEmptyEnvVars(null);
        return true;
      } catch (e) {
        return false;
      }
    })(), 'throws on empty');

    /* v0.82.2 探针：文本形状的边界（规则在 shared/envResolve.parseKeyValueText，这里验界面读出来的样子） */
    const rowsOfRaw = (raw) => sf.parseEnvVars(raw).rows;
    check(
      'v0.82.2：# 注释行与空行跳过，值里再有 = 保留',
      JSON.stringify(rowsOfRaw('# 说明\n\ntoken=a=b\n\n')) === JSON.stringify([{ key: 'token', value: 'a=b', secret: false }]),
      JSON.stringify(rowsOfRaw('# 说明\n\ntoken=a=b\n\n'))
    );
    check(
      'v0.82.2：= 在行首（名字为空）的行丢掉',
      rowsOfRaw('=v\nk=1').length === 1,
      JSON.stringify(rowsOfRaw('=v\nk=1'))
    );
    check(
      'v0.82.2：文本形状 asString=true —— 存回去还是字符串，不会突然变成数组',
      sf.parseEnvVars('k=1').asString === true,
      String(sf.parseEnvVars('k=1').asString)
    );
    check(
      'v0.82.2：JSON 数组文本仍走结构化分支（secret 标记不能丢）',
      JSON.stringify(rowsOfRaw('[{"key":"t","value":"1","secret":true}]')) ===
        JSON.stringify([{ key: 't', value: '1', secret: true }]),
      JSON.stringify(rowsOfRaw('[{"key":"t","value":"1","secret":true}]'))
    );

    const sfSrc = fs.readFileSync(path.join(ROOT, 'src', 'features', 'env', 'siteFields.tsx'), 'utf8');
    check(
      'v0.82.2：编辑器有「粘贴导入」入口，且解析用的是 shared 那一份（不自己再写一遍）',
      /粘贴导入/.test(sfSrc) && /import\s*\{[^}]*parseKeyValueText[^}]*\}\s*from\s*'\.\.\/\.\.\/\.\.\/shared\/envResolve'/.test(sfSrc),
      'paste entry or shared parser missing'
    );
    check(
      'v0.82.2：导入重名跳过、不静默覆盖已有值',
      /taken\.has\(p\.key\)/.test(sfSrc) && /跳过/.test(sfSrc),
      'no duplicate skip'
    );
    /*
     * P3-2：标了「密钥」的环境变量在表单里不许明文显示 ——
     * 默认 type=password 掩码，点眼睛按钮才切明文（和详情页 RecordDetail 的 secret 字段同一个口径）。
     */
    check(
      'P3-2：密钥变量值默认掩码（type 随 reveal 状态切 password / text）',
      /type=\{r\.secret && !revealed\[rKey\] \? 'password' : 'text'\}/.test(sfSrc),
      'secret value still plain'
    );
    check(
      'P3-2：密钥行有显示 / 隐藏按钮且写明当前状态与变量名',
      /aria-label=\{[\s\S]{0,160}(revealed\[rKey\] \? '隐藏' : '显示')[\s\S]{0,200}明文/.test(sfSrc),
      'reveal button missing'
    );
    check(
      'P3-2：非密钥行不显示眼睛按钮（只在 r.secret 行出现）',
      /\{r\.secret \? \([\s\S]{0,400}EyeOutlined/.test(sfSrc),
      'eye button not gated by secret'
    );

    const formSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'RecordForm.tsx'), 'utf8');
    check('v0.82.1：保存路径确实套用了 dropEmptyEnvVars', /dropEmptyEnvVars\(/.test(formSrc), 'not wired into save');
    check(
      'v0.82.1：不可读的密钥字段不参与清理（否则会把没动的密钥一并清掉）',
      /dropEmptyEnvVars[\s\S]{0,200}!isSecretUnreadable|!isSecretUnreadable[\s\S]{0,200}dropEmptyEnvVars/.test(formSrc),
      'guard missing'
    );
    check(
      'v0.82.1：绑定环境下拉用 shared 的 siteIsEnv 判非环境（不自己写 asEnv !== false）',
      /siteIsEnv/.test(formSrc),
      'no siteIsEnv'
    );
    check(
      'v0.82.1：非环境站点在选项里写明「非环境 ·」（否则用户不知道它为什么不参与环境切换）',
      /非环境/.test(formSrc),
      'no non-env label'
    );
  }

  report();
})().catch((e) => {
  console.error('异步段炸了：', (e && e.stack) || e);
  process.exit(2);
});

/* ---------- 汇总 ---------- */
function report() {
  const failed = results.filter((r) => !r.ok);
  console.log('===== 记录详情元素表格 + 代码生成 placeholder 测试 =====');
  for (const r of results) console.log((r.ok ? '  PASS  ' : '  FAIL  ') + r.name + (r.extra ? '  -> ' + r.extra : ''));
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
  process.exit(failed.length ? 1 : 0);
}
