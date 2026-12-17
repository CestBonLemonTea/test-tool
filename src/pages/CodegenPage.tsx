import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { OnNavigate } from '../route';
import { Select, Button, Input, Tag, Space, Segmented, Tooltip, Switch } from 'antd';
import {
  CodeOutlined,
  SaveOutlined,
  CopyOutlined,
  ReloadOutlined,
  FileTextOutlined,
  FolderOpenOutlined,
  UpOutlined,
  DownOutlined,
  ImportOutlined
} from '@ant-design/icons';
import api from '../api';
import ScriptTemplatesDrawer from '../components/ScriptTemplatesDrawer';
import { toast } from '../msg';
import StateEmpty from '../components/states/StateEmpty';
import StateError from '../components/states/StateError';
import LoadingRows from '../components/states/LoadingRows';
import {
  parseElements,
  LOCATOR_MODE_OPTIONS,
  LOCATOR_MODE_PLACEHOLDER,
  LOCATOR_MODE_HELP,
  LOCATOR_MODE_GROUPS,
  normalizeMode,
  looksLikeXPath,
  type LocatorMode,
  type PageElement
} from '../components/PageElementsEditor';
import { previewLocatorCode } from '../../shared/locatorModes';
/**
 * Java 包名规则（M5）：**和生成器 / uiStepGen 同一个模块**。
 * 以前这里是一份手抄副本，靠断言逐项对账防漂；现在规则搬到了零依赖的
 * shared/javaPackage.js（ejs 不在里面，渲染包不会因为 import 它而带上 fs）。
 */
import {
  javaPackageOf,
  JAVA_DEFAULT_PACKAGES
} from '../../shared/javaPackage';
import { takeFlowHandoff } from '../features/flows/handoff';
/** 元素名规则与「页面元素」页共用一份，避免「预览一个样、生成另一个样」 */
import { elementIdentifier, elementNameIssue, isLegalIdentifier } from '../utils/playwrightSnippet';
/** 只借类型：`import type` 编译期就被抹掉，不会在桩环境里多出一条 require */
import type { CodegenHandoff } from '../features/codegen/handoff';

/* ============================================================
 * 页面依赖：一律静态 import（评审 §3.6 A6）
 * ============================================================
 * 以前积木面板 / 代码块 / 页头 / 交接钩子全靠 7 处 `try { require(...) } catch {}` 兜着，
 * 理由是 scripts/test-elements.cjs 白名单 require 桩没登记它们，静态 import 会让那个套件
 * 在**载入阶段**崩掉。等于「为了让测试能加载页面，牺牲正常依赖关系」，代价是：
 *   · 打包后万一模块真缺了，运行时静默吞掉，页面渲染出一块空白，谁也不报错；
 *   · 「模块到底在不在」这件事在运行时变成了薛定谔的，排障只能靠猜。
 * 依赖关系就该照实写：缺了在构建期 / 加载期直接炸，测试那边按需补桩
 * （test-elements.cjs 的桩表已登记这 7 个模块，空桩只保证能加载、不验样子）。
 *
 * 注意 `CodeBlockLazy` / `ElementCountTipLazy` 名字里的 Lazy 是历史遗留（原先确实是
 * 懒加载），现在只是普通静态导入。改名会让别处的源码级断言（test-code-highlight /
 * test-bricks-save 按这两个名字匹配）变红，所以先留名字，语义以这一行说明为准。
 */
import BricksPanel from '../components/ui-bricks/BricksPanel';
import ElementCountTipLazy from '../components/ui-bricks/ElementCountTip';
import ApiBricksPanel from '../components/api-bricks/ApiBricksPanel';
import CodeBlockLazy from '../components/CodeBlock';
import PageHeader from '../components/PageHeader';
import { TOOLS } from '../../shared/collections';
import { useCodegenHandoff } from '../features/codegen/handoff';

/**
 * 渲染代码预览：统一组件（语法高亮 + 行号）；「复制」按钮在工具条上，这里不再出一个。
 *
 * `lint` 是阶段 1 的「生成代码体检」：命中行在左侧标记列标出来（严重 / 警告 / 提醒），
 * 代码块底部再给一条常驻汇总，点汇总里的「第 N 行」会滚过去闪一下。
 * **只提示，不改一个字符** —— 复制、保存、生成都不拦。
 *
 * 注意这里只传语言、不传 ctx：本页这条预览是「按数据源生成」的产物，
 * 手上没有积木步骤（真正有 steps 的是 BricksPanel 那边，它自己传 lintCtx）。
 * 所以依赖步骤结构的规则在这里不跑，纯代码规则（选择器形状 / 空方法体 / sleep 滥用…）照跑。
 * v0.85.0 起本函数允许第三个参数，是为了将来有 ctx 时不必再改源码断言。
 */
function renderCodePreview(text: string, lang: string, ctx?: { steps?: any[]; pageName?: string }) {
  return <CodeBlockLazy code={text} lang={lang} copyable={false} maxHeight="none" lint lintCtx={ctx} />;
}

/* ==========================================================================
 * Java 包名（M5 链路的最后一米）
 * ==========================================================================
 * 生成器（shared/codegen.js）从 v0.72 起真的接受 packageName：页面对象落
 * `<pkg>.pages`、接口类 `.api`、POJO `.model`、基类 `.base`，留空就是四个老默认值。
 * 但界面上得有个地方能填它 —— 否则这个能力等于够不着，M5 的原始症状
 * （页面对象写 com.test.pages、积木产物 import `<你填的包>.pages`，同一个工程编译不过）
 * 只是从「模板里写死」换成了「没人能填」。
 *
 * 以前这里抄了一份「默认包 + Java 关键字 + 落点」的副本，理由是 codegen.js 顶部
 * `require('ejs')` → ejs 又 `require('fs')`，esbuild 带 `--platform=browser` 打包时
 * 直接 `Could not resolve "fs"`，整个渲染包打不出来。
 *
 * 现在规则搬到了**零依赖**的 shared/javaPackage.js（只用内置正则和 Set）：
 * 生成器、uiStepGen 的 pomPackageOf、本页 import 的是同一个模块对象，规则只有一份，
 * 不存在「副本要跟真实现对齐」这回事 —— 谁改了规则，三处一起变。
 * 下面只留一个界面形状的适配函数（留空=默认、把非法文案带出去），规则一律不重写。
 */

/**
 * 界面输入 → { ok, base, message }。
 *
 * 判定规则全部来自 shared/javaPackage.js 的 javaPackageOf（校验与「末尾多一个点算合法」
 * 都在那一层），这里只做两件界面独有的事：
 *   · 留空 = 用该目标的老默认包（ok，base 是空串 → 请求里就不带这个键）；
 *   · 削掉末尾多余的点再当 base（请求里带的是**基包**，子包由生成器叠加）。
 * ok=false 时调用方一律不发请求：非法包名到不了生成器。
 */
/**
 * javaPackageOf 的返回值是「成功带 pkg / 失败带 message」的判别联合。
 * 这里的调用点在两个分支里各取一个字段，而 tsc 在 strict:false 下不会替我们收窄
 * （javaPackage.js 是 JS，checkJs 关着，ok 只能被推成 boolean），
 * 所以显式给一个「两个字段都可能不在」的视图 —— 比在每个调用点写 `as any` 干净，
 * 也顺手把「拿到 undefined 就当空串」这个语义钉在这里。
 */
type JavaPackageResultView = { ok: boolean; pkg?: string; message?: string };

/**
 * 包名输入的界面判定（M5）。
 *
 * 规则**不在这里**：真实现是 shared/javaPackage.js 的 javaPackageOf()，
 * 主进程生成器、积木生成器、这里三处 require 到的是同一个函数对象。
 * 这一层只做两件界面独有的事：
 *   · 留空 = 用该目标的老默认包（ok，base 是空串 → 请求里就不带这个键）；
 *   · 削掉末尾多余的点再当 base（请求里带的是**基包**，子包由生成器叠加）。
 * ok=false 时调用方一律不发请求：非法包名到不了生成器。
 */
export function checkJavaPackageInput(raw: string): { ok: boolean; base: string; message: string } {
  const s = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!s) return { ok: true, base: '', message: '' };
  // 校验这一层与 kind 无关（kind 只决定叠加哪个子包，四个目标的合法性是同一套），
  // 传 'page' 只是为了拿到统一口径的「合法/不合法 + 提示文案」。
  const res = javaPackageOf('page', s) as JavaPackageResultView;
  if (!res.ok) return { ok: false, base: '', message: String(res.message || '') };
  return { ok: true, base: s.replace(/\.+$/, ''), message: '' };
}

/** TOOLS 读不到时的兜底（和 shared/collections.js 里 codegen 那条逐字一致） */
const CODEGEN_TOOL_FALLBACK = {
  name: '代码生成',
  desc: '接口 / JSON / 页面元素 → Java/Python 骨架'
};

/**
 * 页头文案（U1）：读 shared/collections.js 的 TOOLS —— 侧栏「自动化」组那几条就是它。
 *
 * 读不到就用上面那份兜底文案，不会出现空白标题。
 * 这里不再需要「CJS 打包后可能是 { default: { TOOLS } }」那层形状判断了：
 * 静态 import 由 esbuild 做 CJS→ESM 互操作，命名导出拿到的就是 TOOLS 本身。
 */
const CODEGEN_TOOL = (() => {
  const list: any[] = Array.isArray(TOOLS) ? (TOOLS as any[]) : [];
  const hit = list.find((t: any) => t && t.key === 'codegen');
  return hit && hit.name ? { name: hit.name, desc: hit.desc || '' } : CODEGEN_TOOL_FALLBACK;
})();

/**
 * 模块级常量，渲染之间引用不变（hook 顺序才能稳定）。
 *
 * 以前这里是 `useCodegenHandoffLazy || useCodegenHandoffNoop` —— 桩环境里降级成空钩子。
 * 现在 useCodegenHandoff 是静态 import，真实现唯一，不再有「条件调用 hook」的风险。
 */
const useCodegenHandoffSafe = useCodegenHandoff;

/**
 * 接口目标下的两个视图：单个接口（原有「接口测试类骨架」）/ 接口流程（积木）。
 *
 * 只有这两个 REST Assured / pytest 目标有「流程」概念；
 * POJO / Pydantic 模型、Playwright 页面对象各走各的视图。
 */
const API_BRICKS_TARGETS = ['java-restassured', 'python-pytest'];

/**
 * 这条流程记录是不是接口流程。
 *
 * 老记录没有 kind 字段（v0.49 之前只有 UI 积木），一律当 UI 流程 —— 兜底规则
 * 和 src/components/api-bricks/apiBrickHelpers.ts 的 flowKindOf 完全一致。
 */
function flowIsApiKind(rec: any): boolean {
  const d = (rec && rec.data) || {};
  return String(d.kind || '').trim().toLowerCase() === 'api';
}

type Target = {
  key: string;
  label: string;
  desc: string;
  lang: string;
  ext: string;
  kind: 'api' | 'page' | 'model' | 'base';
};

/**
 * records:list 的返回形状。
 *
 * 主进程那边已经冻结成 `{ items, total, truncated }`（不再是裸数组），
 * 但主进程 / 渲染层不是同一次改动落地的，两版同时在树上的时候界面不能因此白屏。
 * 这里两种形状都认，读不到就退化成空数组（下面的空态会说明「没读到」，不会假装没数据）。
 */
function rowsOf(res: any): any[] {
  if (Array.isArray(res)) return res;
  if (res && Array.isArray(res.items)) return res.items;
  return [];
}

/** 生成类型下拉的语言分组顺序（只有这两门语言，其他语言的组排后面） */
const TARGET_LANG_ORDER = ['java', 'python'];
const TARGET_LANG_LABEL: Record<string, string> = { java: 'Java', python: 'Python' };

/**
 * 生成目标 → 按语言分组的下拉选项。
 *
 * 平铺 6 个目标时「Java · REST Assured / Java · Playwright / ...」挤成一长串，
 * 按语言分组后先选语言再选框架，扫起来快得多。target key 一律以 shared/codegen.js 为准。
 */
export function groupTargets(list: Target[]): { label: string; options: { value: string; label: string }[] }[] {
  const byLang = new Map<string, { value: string; label: string }[]>();
  for (const t of list) {
    const lang = String(t.lang || 'other');
    if (!byLang.has(lang)) byLang.set(lang, []);
    byLang.get(lang)!.push({ value: t.key, label: t.label });
  }
  const langs = Array.from(byLang.keys()).sort((a, b) => {
    const ia = TARGET_LANG_ORDER.indexOf(a);
    const ib = TARGET_LANG_ORDER.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  return langs.map((lang) => ({
    label: TARGET_LANG_LABEL[lang] || '其他',
    options: byLang.get(lang)!
  }));
}

/**
 * 可选导航出口。
 *
 * 本页的空态里写着「去接口记录里挑一条」这类下一步，但页面上原本没有任何出口
 * （F7：死胡同）。这里声明 prop 让按钮真能跳；App.tsx 的接线由路由负责人在下一轮补，
 * 所以类型写宽松的 `(route: any) => void`，并且允许不传 —— 不传时按钮给一句提示，
 * 不会变成点了没反应的死按钮。
 */
/**
 * v0.74.5：onNavigate 从 `any` 收紧成 Route。
 *
 * 以前这里是 `(route: any) => void`，于是 v0.74.3 我写的
 * `onNavigate({ kind: "tool", tool: "config" })`（两个字段都错）编译器一个字都没拦，
 * 用户点下去看到「未知页面：undefined」。现在写错会在 tsc 阶段报出来。
 */
export type CodegenPageProps = { onNavigate?: OnNavigate };

export default function CodegenPage({ onNavigate }: CodegenPageProps = {}) {
  /**
   * v0.63：从「流程模板」编辑页点「去生成代码」跳过来的交接（只生效一次）。
   * 在 useState 初始化里取走 —— 早于任何 fetch，页面渲染时就知道该跳哪个视图。
   */
  const [handoffFlow] = useState(() => takeFlowHandoff());

  const [targets, setTargets] = useState<Target[]>([]);
  const [targetKey, setTargetKey] = useState('java-restassured');
  /** 代码模板抽屉（REST Assured / pytest / Playwright 片段，只复制不插入） */
  const [tplOpen, setTplOpen] = useState(false);

  // 数据源
  const [apis, setApis] = useState<any[]>([]);
  /** v0.63：勾选的接口记录（可以多选 → 一个测试类里放多个 @Test 方法） */
  const [apiIds, setApiIds] = useState<string[]>([]);
  /** 单选场景的便捷值（只在恰好选中一条时非空）；多选时用 apiIds */
  const apiId = apiIds.length === 1 ? apiIds[0] : '';
  // 数据源：record = 从接口记录选；file = 直接导入 OpenAPI 文件
  const [apiSource, setApiSource] = useState<'record' | 'file'>('record');
  const [openapiFile, setOpenapiFile] = useState('');
  const [openapiItems, setOpenapiItems] = useState<any[]>([]);
  const [openapiIdx, setOpenapiIdx] = useState<number>(-1);
  const [openapiBusy, setOpenapiBusy] = useState(false);
  const [jsonText, setJsonText] = useState('{\n  "code": 0,\n  "msg": "ok"\n}');
  /** model 模式的数据源：JSON 响应体 / CREATE TABLE 建表语句 */
  const [modelSource, setModelSource] = useState<'json' | 'sql'>('json');
  const [sqlText, setSqlText] = useState(
    'CREATE TABLE t_order (\n  id bigint(20) NOT NULL COMMENT 主键,\n  order_no varchar(64) NOT NULL COMMENT 订单号,\n  amount decimal(10,2) COMMENT 金额,\n  created_at datetime COMMENT 创建时间\n);'
  );
  const [pages, setPages] = useState<any[]>([]);
  const [pageId, setPageId] = useState('');
  const [pageName, setPageName] = useState('login');
  const [pageUrl, setPageUrl] = useState('/login');
  /** 载入提示：「已载入：登录页（4 个元素）」，让用户一眼确认带进来了什么 */
  const [pageHint, setPageHint] = useState('');
  /** 「流程模板」集合里 **UI 流程** 的记录（接口流程走 apiFlows，两边不串台） */
  const [flows, setFlows] = useState<any[]>([]);
  /** 「流程模板」集合里 **接口流程** 的记录（kind === 'api'） */
  const [apiFlows, setApiFlows] = useState<any[]>([]);
  /**
   * 本次会话里已经生成过 POM 类的页面（key 见 pomKeyOf）。
   *
   * 平台不存生成的代码，所以「类在不在」只能靠这个记：
   * 点过「页面对象类」的生成预览 → 认为用户的项目里已经有这个类了。
   */
  const [pomReadyKeys, setPomReadyKeys] = useState<string[]>([]);
  /** 积木区当前拼装状态：切到「页面对象类」再切回来时用它恢复（切换会卸载面板） */
  const bricksStateRef = useRef<any>(null);
  /** 接口积木区的拼装状态（切到「接口测试类骨架」再切回来时用它恢复） */
  const apiBricksStateRef = useRef<any>(null);
  const [elements, setElements] = useState<PageElement[]>([
    { name: 'usernameInput', selector: '#username', desc: '用户名输入框' }
  ]);
  /** 当前聚焦的「定位值」行（-1 = 没聚焦）：只影响下面的代码预览行显不显示 */
  const [focusEl, setFocusEl] = useState<number>(-1);
  const [className, setClassName] = useState('');
  /**
   * 用户手填的 Java **基包名**（com.test.test 这种）。
   *
   * 空串 = 用该目标的老默认值（页面对象 com.test.pages / 接口 com.test.api /
   * POJO com.test.model / 基类 com.test.base），也就是「不填和以前完全一样」。
   * 只存一份：四个 Java 目标共用这一个值 —— 换目标不清空（用户手打的包名不该
   * 被悄悄抹掉），空着就各自落各自的默认包。Python 目标没有包的概念，框不显示、
   * 请求里也不带这个键。
   */
  const [pkgInput, setPkgInput] = useState('');

  /**
   * 「生成的代码是否读取 config.yaml」（v0.74.3）。
   *
   * 为什么要有这个开关：
   *   v0.74.1 把 java-restassured / python-pytest 改成了**强制**读配置 ——
   *   这等于给所有人生成的代码都塞了一个外部依赖（Config / config_loader）。
   *   但很多人只想先拿到一份能跑的骨架，配置那套东西压根还没建。
   *   所以这里做成可选：关（默认）= 硬编码默认值、与配置完全解耦；
   *   开 = 读配置，且可以选择用哪一份。
   *
   * 默认关闭：让「生成代码」这件事的产物和以前逐字一致，不制造意外。
   */
  const [useConfig, setUseConfig] = useState(false);
  /** 选中的配置文件名（开关打开时才有意义）；空 = 让代码自己找 config.yaml */
  const [configFile, setConfigFile] = useState('');
  /** 配置台账（选择「已有配置」的候选来源） */
  const [configOutputs, setConfigOutputs] = useState<any[]>([]);

  // 输出
  const [code, setCode] = useState('');
  const [filename, setFilename] = useState('');
  /**
   * 生成警告（v0.72）：代码出来了，但有你该知道的事。
   *
   * 典型是「页面里有 raw 原生表达式，而当前目标不是 Java」——
   * raw 是整段代码原样直出，切语言不会翻译，产物语法就是错的。
   * 以前这种问题**静默发生**（代码照样生成、照样能保存），
   * 等你打开文件才发现编译不过，还以为是平台整体坏了。
   */
  const [warnings, setWarnings] = useState<string[]>([]);

  const [busy, setBusy] = useState(false);

  const current = useMemo(() => targets.find((t) => t.key === targetKey), [targets, targetKey]);
  const kind = current ? current.kind : 'api';
  /**
   * v0.64：自动化测试基类（Java · Playwright）**不需要任何数据源** ——
   * 它就是「新建一个自动化项目时先生成的第一个文件」。
   * 所以这里只给一句说明，不出现数据源选择框。
   * （注意：必须定义在 kind 之后，否则是 TDZ 报错。）
   */
  const isBaseTarget = kind === 'base';
  /**
   * 积木区只在 Playwright POM 目标下出现：
   * 那两个目标产出的本来就是「测试方法 + 页面对象」，动作拼装才有意义；
   * 接口测试类骨架 / POJO / Pydantic 模型完全不受影响。
   */
  const isBricksTarget = kind === 'page' && String(targetKey).indexOf('playwright-') === 0;
  /**
   * 接口目标（REST Assured / pytest）下也有两块：单个接口（原有骨架）/ 接口流程（积木）。
   * 和 Playwright 的「[页面对象类] [动作拼装（积木）]」是同构的切换。
   */
  const isApiBricksTarget =
    !!current && kind === 'api' && API_BRICKS_TARGETS.indexOf(String(targetKey)) >= 0;
  /** Playwright 目标下的两个视图：动作拼装（积木）/ 页面对象类（原有 POM 生成） */
  const [pageView, setPageView] = useState<'bricks' | 'pom'>('bricks');
  const showBricks = isBricksTarget && pageView === 'bricks';
  /**
   * 接口目标下的两个视图：single = 单个接口（原有「接口测试类骨架」，一行没动）/ bricks = 接口流程。
   * 默认停在 single：这是老用户的主路径，不该因为新增视图被顶掉。
   */
  const [apiView, setApiView] = useState<'single' | 'bricks'>('single');
  const showApiBricks = isApiBricksTarget && apiView === 'bricks';

  /**
   * v0.63：从「流程模板」跳过来时，直接落到对应的积木视图：
   *   UI 流程 → Playwright 目标 + 动作拼装；接口流程 → REST Assured 目标 + 接口流程。
   * 目标切换放在 effect 里是因为它是一个独立 state —— 直接改初始值会让
   * 「用户从菜单正常进来」也落到 Playwright 上。
   */
  useEffect(() => {
    if (!handoffFlow) return;
    if (handoffFlow.kind === 'api') {
      setTargetKey('java-restassured');
      setApiView('bricks');
    } else {
      setTargetKey('playwright-java');
      setPageView('bricks');
    }
  }, [handoffFlow]);
  /** 两个积木视图都会顶掉工具条上的「生成预览 / 保存到文件 / 复制」 */
  const inBricksView = showBricks || showApiBricks;

  /**
   * v0.76.4：「收起设置」。
   *
   * 顶上那几行（生成目标 / 类名 / 包名 / config 开关 / 包名说明 / 目标说明）都是一次性配置：
   * 定下来之后用户大部分时间在拼积木、看生成结果，全展开时它们占掉小半屏。
   *
   * 折叠**只活在这一页的这一趟**：
   *   - 默认展开（用户明确要求「按钮默认展开状态，可手动折叠」）；
   *   - 切到别的 tab 再回来、或者重开程序，一律回到展开。
   *
   * 所以这里**故意不落 localStorage**。v0.76.4 曾经记在本机，结果是「上次收起了，
   * 这次进来还是收起的」，而收起后最容易忘的就是「包名 / 生成目标」这些一次性设置，
   * 用户明确改口要每次默认展开。App.tsx 一次只渲染一个页面（切页 = 卸载旧页面），
   * 所以不加持久化就天然满足「切回来是展开」——不需要额外监听路由。
   */
  const [cfgCollapsed, setCfgCollapsed] = useState(false);
  const toggleCfg = (next?: boolean) => {
    setCfgCollapsed(typeof next === 'boolean' ? next : !cfgCollapsed);
  };
  /**
   * 元素表格里的代码预览按当前生成目标的语言来出。
   * Java 和 Python 的定位 API 风格不同（getByLabel vs get_by_label），预览不能说谎。
   */
  const previewLang = current && current.lang === 'python' ? 'python' : 'java';
  /** 生成类型下拉：按语言分组 */
  const targetOptions = useMemo(() => groupTargets(targets), [targets]);

  /* ---------- Java 包名（M5）：默认值 / 校验 / 该不该显示 ---------- */
  /**
   * kind 是 'page' / 'model' 的 Python 目标也存在，所以**必须看 lang**：
   * 只看 kind 的话 playwright-python 会拿到 com.test.pages，界面上就冒出一个
   * 根本不起作用的「包名」框 —— 比不给更误导人。
   */
  const isJavaTarget = !!current && current.lang === 'java';
  /** 这个目标的默认包（空串 = 这个目标没有包的概念，输入框整块不渲染） */
  const pkgDefault = isJavaTarget ? JAVA_DEFAULT_PACKAGES[kind] || '' : '';
  const supportsPackage = !!pkgDefault;
  /**
   * 这个框在**积木视图里也要显示**（M5 的最后一米）。
   *
   * 以前积木视图藏起来，让用户去面板自己的框里填 —— 结果是两份包名 state：
   * 在上方填了 com.acme，切到积木还得再填一遍，漏填就回到原始症状
   * （积木 `import com.acme.pages.LoginPage`，页面对象 `package com.test.pages`）。
   * 现在反过来：**页面这一份是这个页面上唯一的包名来源**，通过 packageName prop
   * 传给两个积木面板（面板在受控模式下不再渲染自己的框，只在文案里指回上方）。
   */
  const showPkgInput = supportsPackage;
  /** 输入判定（含「留空 = 默认」与「末尾多一个点算合法」），规则来自 shared/javaPackage */
  const pkgCheck = supportsPackage ? checkJavaPackageInput(pkgInput) : { ok: true, base: '', message: '' };
  const pkgError = pkgCheck.message;
  /** 合格时告诉用户「这个包名会落到哪个包」：不填空着说「是默认」，填了说清落点 */
  const pkgEffective =
    supportsPackage && pkgCheck.ok
      ? String((javaPackageOf(kind, pkgCheck.base) as JavaPackageResultView).pkg || '')
      : '';
  /**
   * 喂给两个积木面板的包名（M5：一份 state 喂三处）。
   *
   * 传的是**基包**（com.acme 这种），子包由各自生成器自己叠：
   *   · BricksPanel → uiStepGen 的 pomPackageOf('page', …) → `com.acme.pages`，
   *     和「页面对象类」那份文件里 `package com.acme.pages;` 是同一个函数算的；
   *   · ApiBricksPanel → 接口积木文件的 package 行（字面值）。
   * 空串照传：面板那边就是「不写 package 行 / 用默认包」，和以前不填时逐字一致；
   * 非法时传原样 —— 界面这层已经拦住请求，面板只是照实显示用户打的东西。
   */
  const panelPackage = pkgCheck.ok ? pkgCheck.base : pkgInput;

  /**
   * 接口记录下拉的选项（F9）。
   *
   * 以前是渲染时现算 `apis.map(...)`：每敲一个字、每勾一条都会重建一个千级数组，
   * antd 的 Select 拿到的 options 引用一变就要重新 diff 全部选项。
   * 缓存到 apis 变化为止 —— 勾选是 apiIds 的事，不该影响选项。
   */
  const apiOptions = useMemo(
    () =>
      apis.map((a: any) => ({
        value: a.id,
        label: `${(a.data && a.data.method) || ''} ${(a.data && a.data.url) || ''} · ${a.title || ''}`
      })),
    [apis]
  );

  /**
   * 读「流程模板」并按 kind 分给两块积木。
   *
   * UI 积木只该看到 ui 流程、接口积木只该看到 api 流程 —— 两边共用一个 flows 集合，
   * 靠这个字段分区；老记录没有 kind，兜底成 ui（v0.49 之前只有 UI 积木）。
   */
  const applyFlows = (rows: any[]) => {
    setFlows(rows.filter((f) => !flowIsApiKind(f)));
    setApiFlows(rows.filter((f) => flowIsApiKind(f)));
  };

  const refreshFlows = async () => {
    const rows = rowsOf(await api.records('flows'));
    applyFlows(rows);
  };

  /* ---------- 初始化 ---------- */
  /**
   * 打开页面要读四样东西：生成目标 / 接口记录 / 页面元素 / 流程模板。
   *
   * 改造前是四条串行 await：四个 IPC 排队跑，最后一条回来页面才算活过来；
   * 而且只有「生成目标」失败会 toast，另外三条是 `catch { /* ignore *\/ }` ——
   * 读失败和「本来就没有」在界面上长得一模一样，用户会以为项目里一条接口都没有。
   *
   * 现在两件事一起改：
   *   1. Promise.allSettled 并发，谁慢都不挡别人；
   *   2. 失败分两档：生成目标读不到 → 整页没法工作 → 失败态 + 重试；
   *      三份记录读不到 → 只影响对应数据源 → 顶部压一条错误条，其余功能照用。
   */
  const [initBusy, setInitBusy] = useState(true);
  /** 致命：没有生成目标（页面无从下手） */
  const [initError, setInitError] = useState('');
  const [initDetail, setInitDetail] = useState('');
  /** 非致命：某几份记录没读到（数据源变空，但生成页本身还能用） */
  const [partialError, setPartialError] = useState('');

  const loadInit = async () => {
    setInitBusy(true);
    setInitError('');
    setInitDetail('');
    setPartialError('');
    const [tRes, aRes, pRes, fRes] = await Promise.allSettled([
      api.codegenTargets(),
      api.records('apis'),
      api.records('pages'),
      api.records('flows')
    ]);
    if (tRes.status === 'fulfilled') {
      const list: Target[] = (tRes.value && tRes.value.targets) || [];
      setTargets(list);
      if (!list.length) setInitError('后端没有返回任何生成目标');
    } else {
      const e: any = tRes.reason;
      setInitError('加载生成目标失败：' + (e && e.message ? e.message : e));
      setInitDetail(String((e && (e.stack || e.message)) || e));
    }

    const failed: string[] = [];
    if (aRes.status === 'fulfilled') setApis(rowsOf(aRes.value));
    else failed.push('接口记录');
    if (pRes.status === 'fulfilled') setPages(rowsOf(pRes.value));
    else failed.push('页面元素');
    if (fRes.status === 'fulfilled') applyFlows(rowsOf(fRes.value));
    else failed.push('流程模板');
    if (failed.length) {
      setPartialError(failed.join(' / ') + '没读到：这几类数据源现在是空的，重新载入一次就好');
    }

    setInitBusy(false);
  };

  /**
   * 读配置台账（v0.74.3）—— 开关打开时「选哪份配置」的候选来源。
   *
   * 单独一个函数而不是塞进 loadInit：台账读失败不该让整个页面进错误态
   * （生成目标读不到才是真不能干活；没有配置只是「下拉里空着」）。
   */
  const loadConfigOutputs = async () => {
    try {
      const res: any = await api.configOutputs({});
      setConfigOutputs(Array.isArray(res && res.items) ? res.items : []);
    } catch (e) {
      setConfigOutputs([]);
    }
  };

  useEffect(() => {
    void loadInit();
    void loadConfigOutputs();
  }, []);

  /* ==========================================================================
   * S3：「接口记录 → 代码生成」交接的消费端
   *
   * 写入端在 RecordDetail.useForCodegen：先 setCodegenHandoff({apiId, apiName}) 再切页。
   * 这里接住它，把那条接口**自动勾进**当前选择，省掉「复制 id → 切页 → 几百项里找回来」。
   * ========================================================================== */

  /**
   * 交接值先落 state，等接口列表到位再消费。
   *
   * 为什么不能挂载就在 apis 上找：切页过来时 loadInit 刚开始跑，`apis` 还是空数组，
   * 在空数组上找一遍必然找不到 —— 那就会把一条正常的交接当成「接口被删了」丢掉。
   * 为什么用 state 不用 ref：消费要靠 effect 触发，ref 变了不会让 effect 重跑。
   */
  const [pendingApiHandoff, setPendingApiHandoff] = useState<CodegenHandoff | null>(null);
  /** 只消费一次：之后点「重试」重新加载，不该把用户已经手选的接口覆盖回去 */
  const apiHandoffDone = useRef(false);

  useCodegenHandoffSafe((h) => setPendingApiHandoff(h));

  useEffect(() => {
    if (!pendingApiHandoff || apiHandoffDone.current) return;
    // 首次加载还没结束：这时的 apis 是 []，不代表「没有这条接口」，再等一轮
    if (initBusy) return;
    apiHandoffDone.current = true;
    const want = String(pendingApiHandoff.apiId == null ? '' : pendingApiHandoff.apiId);
    // 两边都 String()：写入端给的是 String(record.id)，真库 id 是整数、mock 里是字符串，
    // 直接用 === 比裸值会出现「明明点了却匹配不到」
    const hit = apis.find((a: any) => String(a && a.id) === want);
    const name = String(pendingApiHandoff.apiName || want);
    setPendingApiHandoff(null);
    if (!hit) {
      // 空态里「找不到就什么都不做」比报错更糟：用户会以为按钮没生效，反复点
      toast('这条接口已经不在了（可能被删了）：' + name, 'warning');
      return;
    }
    // 交接来的一定是「记录」，顺手把数据源切回 record ——
    // 否则上一次停在「OpenAPI 文件」模式时，勾了记录也不参与生成
    setApiSource('record');
    // 用命中的那条记录的原始 id，不用交接里的字符串：下拉的 options 是 a.id，
    // 值对不上就只显示 id、不显示标题
    setApiIds([hit.id]);
    toast('已选中接口：' + String(hit.title || name));
  }, [pendingApiHandoff, initBusy, apis]);

  /** 空态里的出口：有 onNavigate 就真跳，没有就说清去哪儿（别做成死按钮） */
  const goTo = (route: any, hint: string) => {
    if (onNavigate) onNavigate(route);
    else toast(hint, 'warning');
  };

  /* ---------- 选并解析 OpenAPI 文件 ---------- */
  const doPickOpenapi = async () => {
    setOpenapiBusy(true);
    try {
      const picked = await api.openapiPickFile();
      if (picked.canceled) return;
      if (!picked.ok) {
        toast(picked.message || '选择失败', 'error');
        return;
      }
      const res = await api.openapiParseFile(picked.file);
      if (!res.ok) {
        toast(res.message || '解析失败', 'error');
        setOpenapiItems([]);
        return;
      }
      setOpenapiFile(picked.file);
      setOpenapiItems(res.items || []);
      setOpenapiIdx(res.items && res.items.length ? 0 : -1);
      toast(`解析出 ${(res.items || []).length} 个接口`);
    } catch (e: any) {
      toast('导入失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setOpenapiBusy(false);
    }
  };

  /** 当前选中的接口数据（文件模式或记录模式） */
  const currentApiData = () => {
    if (apiSource === 'file') {
      return openapiIdx >= 0 && openapiItems[openapiIdx] ? openapiItems[openapiIdx] : null;
    }
    if (!apiId) return null;
    const hit = apis.find((a) => a.id === apiId);
    return hit ? hit.data : null;
  };

  /**
   * 生成用的页面元素：只认填了名字的行。
   * 空行交给模板会生成 `public Locator () { return page.locator(""); }` 这种坏代码。
   */
  const filledElements = () => elements.filter((el) => String(el.name || '').trim());

  /**
   * 元素名的即时校验（P1，和「页面元素」页同一套规则 —— 都来自 utils/playwrightSnippet）。
   *
   * 生成器已经会给不合法名字兜底（中文 → el1、重名 → login2）并回报 warnings，
   * 但那是「事后通知」：用户在输入列就看见「这个名字会被改掉」，才来得及改。
   * 下标与表格行号一致（1 起），所以 taken 里也按 `elementIdentifier` 的产出累积，
   * 「和第 3 行重名」这种提示才指得准。
   */
  const elementNameIssues = (() => {
    const taken: string[] = [];
    return elements.map((el, i) => {
      const raw = String(el.name || '').trim();
      const issue = raw ? elementNameIssue(raw, i + 1, taken) : '';
      taken.push(elementIdentifier(raw, i + 1));
      return issue;
    });
  })();

  /**
   * 「这个页面」的身份：优先用页面记录 id，没有就用「页面名|路径」。
   * 只用来记住「这套 POM 类本次会话生成过没有」，不进任何持久化数据。
   */
  const pomKeyOf = () =>
    pageId ? 'id:' + pageId : 'text:' + String(pageName || '') + '|' + String(pageUrl || '');

  /* ---------- 生成预览 ---------- */
  /**
   * 「这次请求要不要带包名、带什么」。
   *
   * 两条规矩：
   *   1. 只有 Java 目标才带这个键 —— Python 那三条生成器压根不看包名，发了是脏数据；
   *   2. 非法包名**一个请求都不发**。以前（主进程那层）也拦得住，但界面会先弹一次
   *      「生成失败」，用户以为是模板坏了，实际是自己少打了一段。这种纯输入类的错，
   *      界面本来就能先判。
   */
  const packageForPayload = () => (supportsPackage ? pkgCheck : { ok: true, base: '', message: '' });

  const doPreview = async () => {
    // 包名先判：不合格就地停下（不受 busy/select 影响，纯同步判断）
    const pkg = packageForPayload();
    if (!pkg.ok) {
      toast(pkg.message, 'error');
      return;
    }
    // 生成前就取 key：await 之后 pageId 可能已经被用户改掉了
    const key = pomKeyOf();
    setBusy(true);
    try {
      const payload: any = { targetKey, className, useConfig, configFile };
      // M5：包名跟着请求走（空串 = 用该目标的老默认值，产物与旧版逐字一致）
      if (supportsPackage) payload.packageName = pkg.base;
      if (kind === 'api') {
        if (apiSource === 'file') {
          const d = currentApiData();
          if (!d) {
            toast('请先从文件里选一个接口', 'warning');
            setBusy(false);
            return;
          }
          payload.apiData = d;
        } else {
          if (!apiIds.length) {
            toast('请先选至少一个接口', 'warning');
            setBusy(false);
            return;
          }
          // 勾了多个 → 后端会查库逐条取出，生成「一个类 + 多个 @Test 方法」
          payload.apiIds = apiIds;
        }
      } else if (kind === 'page') {
        const els = filledElements();
        if (!els.length) {
          toast('页面元素是空的：先从「页面元素」载入，或手动填一个元素', 'warning');
          setBusy(false);
          return;
        }
        payload.page = { name: pageName, url: pageUrl, elements: els };
      } else if (isBaseTarget) {
        // v0.65：基类目标不需要数据源。以前会掉进下面的 else 白传一份 jsonText
        // （后端 base 分支不读它，所以没出错，但语义是脏的）。
      } else if (modelSource === 'sql') {
        payload.sql = sqlText;
      } else {
        payload.json = jsonText;
      }
      const res = await api.codegenPreview(payload);
      if (!res.ok) {
        toast(res.message || '生成失败', 'error');
        setCode('');
        setWarnings([]);
        return;
      }
      setCode(res.code);
      setFilename(res.filename);
      // v0.72：把后端给的 warnings 透出来（空数组也要设，否则上一轮的警告会残留）
      setWarnings(Array.isArray(res.warnings) ? res.warnings : []);
      /*
       * 生成成功 = 用户项目里（应该）已经有这个 POM 类了。
       * 积木区据此把「⚠ 需要先生成」换成「✅ 已生成过」——
       * 之前用户选「用本页生成的」只看到 new LoginPage(page)，
       * 完全不知道那个类得先在这里生成。
       */
      if (kind === 'page') {
        setPomReadyKeys((prev) => (prev.indexOf(key) >= 0 ? prev : prev.concat([key])));
      }
    } catch (e: any) {
      toast('生成失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setBusy(false);
    }
  };

  /* ---------- 保存 ---------- */
  const doSave = async () => {
    if (!code) {
      toast('先生成预览', 'warning');
      return;
    }
    // 和 doPreview 同一条规矩：非法包名连保存请求都不发（否则会在磁盘上留一份
    // package 行写错的 .java，编译报错还找不到是谁写进去的）
    const pkg = packageForPayload();
    if (!pkg.ok) {
      toast(pkg.message, 'error');
      return;
    }
    /**
     * 元素名兜底校验（P1，落盘前的最后一道）。
     *
     * 为什么在这一步拦：doSave 是**唯一会把代码写进用户工程**的地方。
     * 名字不合法（中文/空格/数字开头）时生成器会自动改名成 el1/el2 —— 产物能编译，
     * 但方法名和台账里那一行彻底对不上，事后没人查得出来是哪个框。
     * 只拦「不合法」这一类；重名和历史遗留的大写开头不拦，那是会自动加后缀/改驼峰的，
     * 产物能读，拦下来只是白添麻烦（预览那一路更不拦，warnings 会逐条说明改成了什么）。
     */
    if (kind === 'page') {
      const bad = elements
        .map((el, i) => ({ row: i + 1, name: String(el.name || '').trim() }))
        .filter((x) => x.name && !isLegalIdentifier(x.name));
      if (bad.length) {
        const who = bad
          .slice(0, 3)
          .map((x) => `第 ${x.row} 行「${x.name}」`)
          .join('、');
        toast(
          `有 ${bad.length} 个元素名不能当方法名（${who}${bad.length > 3 ? ' 等' : ''}）：` +
            '改成字母/数字/下划线开头的名字再保存。否则生成出来的方法名会是 el1、el2，和台账里的元素对不上',
          'error'
        );
        return;
      }
    }
    setBusy(true);
    try {
      const payload: any = { targetKey, className, useConfig, configFile };
      // M5：重新生成那一路也要带包名，否则「预览是 com.test.test.pages、落盘是
      // com.test.pages」—— 预览与实际文件对不上，比不填更坑
      if (supportsPackage) payload.packageName = pkg.base;
      if (kind === 'api') {
        if (apiSource === 'file') payload.apiData = currentApiData();
        else payload.apiIds = apiIds;
      } else if (kind === 'page') {
        const els = filledElements();
        if (!els.length) {
          toast('页面元素是空的：先从「页面元素」载入，或手动填一个元素', 'warning');
          setBusy(false);
          return;
        }
        payload.page = { name: pageName, url: pageUrl, elements: els };
      } else if (isBaseTarget) {
        // v0.65：基类不需要数据源（见 doPreview 同处注释）
      } else if (modelSource === 'sql') payload.sql = sqlText;
      else payload.json = jsonText;

      const res = await api.codegenSave(payload);
      if (res.canceled) return;
      if (!res.ok) {
        toast(res.message || '保存失败', 'error');
        return;
      }
      toast('已保存：' + res.file);
    } catch (e: any) {
      toast('保存失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setBusy(false);
    }
  };

  /**
   * 积木视图的「保存到文件」（v0.60）。
   *
   * 和上面 `doSave` 的区别：那个是「按输入参数重新生成整份骨架」，
   * 积木的代码是**拼出来的**（还可能被手改过），所以直接把面板里的文本交给
   * `codegen:save` 的 inline code 通道写盘。
   *
   * 文件名按语言定：Java 用 `<页面名>Test.java`，Python 用 `test_<页面名>.py`；
   * 名字里的空白和非法字符先剔掉（后端还有一层守卫，只收单段文件名）。
   */
  const doSaveBricks = async (text: string) => {
    const body = String(text || '');
    if (!body.trim()) {
      toast('还没有代码可保存', 'warning');
      return;
    }
    const lang = previewLang === 'python' ? 'python' : 'java';
    const rawBase = String(pageName || '').trim() || 'flow';
    const clean = rawBase.replace(/[\\/:*?"<>|\s]+/g, '').replace(/\.(java|py)$/i, '') || 'flow';
    const snakeBase = clean
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/-/g, '_')
      .toLowerCase();
    const filename = lang === 'python' ? 'test_' + snakeBase + '.py' : clean + 'Test.java';

    setBusy(true);
    try {
      /**
       * 这里**故意不带 packageName**。
       *
       * 走这条路的文本是积木面板拼出来的「完整文件」，`package` 行已经在文本里了
       * （面板自己的「包名」输入框写进去的，见 BricksPanel/ApiBricksPanel 的 wrapAsFile）。
       * 再按本页的包名去改，等于拿另一份包名覆盖用户眼前已经看到的 package ——
       * 写进磁盘的文件必须和面板里显示的一字不差，所以以文本为准、不发这个键。
       * （主进程那条 inline 分支同样不看 packageName，两边口径一致。）
       */
      const res = await api.codegenSave({ targetKey, code: body, filename });
      if (res && res.canceled) return;
      if (!res || !res.ok) {
        toast((res && res.message) || '保存失败', 'error');
        return;
      }
      toast('已保存：' + res.file);
    } catch (e: any) {
      toast('保存失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setBusy(false);
    }
  };

  const doCopy = async () => {
    if (!code) return;
    await api.copy(code, false);
    toast('代码已复制');
  };

  /** 积木面板的「复制」：连 import 一起复制，粘进 IDEA 少一步手抄 */
  const doCopyBricks = async (text: string) => {
    if (!text) return;
    try {
      await api.copy(text, false);
      toast('动作代码已复制（含 import）');
    } catch (e: any) {
      toast('复制失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  /**
   * 积木区的「保存为流程」：写一条 flows 记录（steps 存 JSON 字符串）。
   *
   * 面板本身不碰 api（否则测试要给它准备一堆桩），这里拿到 data 直接落库，
   * 顺便把 flows 列表刷一遍 —— 保存完立刻能从「载入流程」里看到。
   */
  const doSaveFlow = async (data: any, id?: string) => {
    try {
      /**
       * 记录标题不再单独传 title：`records:save` 的入参已经冻结成
       * `{id?, collection, data, tags?, favorite?, baseUpdatedAt?, allowCreate?}`（见 src/platform/api.ts 的 SaveInput），
       * 标题由主进程按集合的 titleField 从 data 里取（flows 的 titleField = name）。
       * 所以这里把 name 补进 data —— 名字空着就存成「(未命名)」，用户事后找不回来。
       */
      const payload = Object.assign({}, data || {}, {
        name: String((data && data.name) || '').trim() || '未命名流程'
      });
      /**
       * v1.8.0：带上 id = 覆盖已载入的那条流程（不再每次另存一条）。
       * tags / favorite 不在 data 里、但 saveRecord 会整条覆盖它们，
       * 所以从当前列表里取原来的值带上，别顺手把用户的标签清掉。
       */
      const input: any = { collection: 'flows', data: payload, tags: [] };
      if (id) {
        input.id = String(id);
        const rec = flows.concat(apiFlows).find((f: any) => f && String(f.id) === String(id));
        if (rec) {
          input.tags = Array.isArray(rec.tags) ? rec.tags : [];
          input.favorite = !!rec.favorite;
        }
      }
      await api.saveRecord(input);
      try {
        // 列表刷一遍：保存完立刻能从「载入流程」里看到（按 kind 归到对应那块积木）
        await refreshFlows();
      } catch (e) {
        /* 列表没刷新不影响已经存进去的记录 */
      }
      return true;
    } catch (e: any) {
      toast('保存流程失败：' + (e && e.message ? e.message : e), 'error');
      return false;
    }
  };

  /** 积木面板的提示（保存 / 载入结果）：面板自己不做副作用，toast 收在这里 */
  const doNotifyBricks = (message: string, level?: 'success' | 'warning' | 'error') => {
    toast(message, level === 'error' ? 'error' : level === 'warning' ? 'warning' : 'success');
  };

  /**
   * 「去生成页面对象类」：切到「页面对象类」视图并顺手生成。
   *
   * 用户选「用本页生成的」时只看到 `new LoginPage(page)`，不知道类在哪 ——
   * 这个按钮把「先有类、再拼方法体」的顺序直接变成一次点击。
   * 步骤不会丢：积木区的状态由 bricksStateRef 兜着（切换视图会卸载面板）。
   */
  const doGoPom = () => {
    setPageView('pom');
    void doPreview();
  };

  /**
   * 从「页面元素」集合载入一个页面。
   *
   * 这里曾经写的是 `parseElementsShared(...)`，但那个函数从来没定义 / 没导入过 ——
   * 点下拉时直接 ReferenceError，所以「带不出存储的元素」、连 toast 都不弹。
   * 现在直接用 PageElementsEditor 里导出的同一份解析函数（格式完全一致）。
   */
  const doLoadPage = (id: string) => {
    setPageId(id);
    const hit = pages.find((x) => x.id === id);
    if (!hit) return;
    const d = hit.data || {};
    setPageName(String(d.name || ''));
    setPageUrl(String(d.url || '/'));
    const els = parseElements(d.elements || '');
    // 原来只在 els.length 时才覆盖，载入一个空页面会留着上一个页面的元素，容易生成错代码
    setElements(els.length ? els : [{ name: '', selector: '', desc: '' }]);
    setPageHint(`已载入：${d.name || '未命名页面'}（${els.length} 个元素）`);
    toast(`已载入「${d.name || ''}」（${els.length} 个元素）`);
  };

  /* ---------- 元素增删 ---------- */
  const addElement = () =>
    setElements((prev) => prev.concat([{ name: '', selector: '', desc: '' }]));
  const removeElement = (i: number) => {
    setElements((prev) => prev.filter((_, idx) => idx !== i));
    // 删行后下标会错位，聚焦预览直接清掉，免得预览跑到别的行上
    setFocusEl(-1);
  };
  const setElement = (i: number, key: keyof PageElement, v: string) => {
    setElements((prev) => {
      const next = prev.slice();
      next[i] = Object.assign({}, next[i], { [key]: v });
      return next;
    });
  };

  /*
   * 初始化两态在工具条之前拦下：
   *   · loading → 骨架行（不渲染空下拉，否则用户以为「数据没了」）
   *   · 失败   → 失败态 + 重试（空的下拉 + 空预览会让人以为是项目里没数据）
   * 这里在所有 hook 之后，早返回不会破坏 hook 顺序。
   *
   * 页头（U1）三态共用同一个元素：加载中和失败态也要有标题，
   * 否则标题会「数据到了才出现」，比一开始就没有更晃眼。
   */
  const pageHead: React.ReactNode = <PageHeader title={CODEGEN_TOOL.name} desc={CODEGEN_TOOL.desc} />;

  if (initBusy) {
    return (
      <div className="codegen-page">
        {pageHead}
        <LoadingRows rows={8} bordered={false} label="正在加载生成目标与数据源" />
      </div>
    );
  }
  if (initError) {
    return (
      <div className="codegen-page">
        {pageHead}
        <StateEmpty
          size="page"
          kind="failed"
          object="生成目标"
          title="生成目标没读出来，没法生成代码"
          desc={initError + '：没有它就不知道「生成什么」。重试一次；还不行去「设置」看看数据目录是否正常'}
          detail={initDetail || undefined}
          action={{ label: '重试', onClick: () => void loadInit() }}
        />
      </div>
    );
  }

  /**
   * 工具条右侧的三个动作按钮。
   *
   * v0.76.4：从工具条里搬到这里 —— 「收起设置」后工具条整块不渲染，
   * 按钮要是跟着藏起来，「页面对象类」/「接口测试类骨架」两个视图就没法生成。
   * 积木视图下本来就不出这三个按钮（生成动作在积木面板里）。
   */
  const actionButtons = inBricksView ? null : (
    <>
      <Button
        type="primary"
        size="small"
        icon={<CodeOutlined />}
        onClick={doPreview}
        loading={busy}
        // 包名非法时按钮先灰掉：点下去只会再弹一次同样的错，不如直接不可点
        disabled={!!pkgError}
      >
        生成预览
      </Button>
      <Button size="small" icon={<SaveOutlined />} onClick={doSave} disabled={!code || !!pkgError}>
        保存到文件
      </Button>
      <Button size="small" icon={<CopyOutlined />} onClick={doCopy} disabled={!code}>
        复制
      </Button>
      {/*
        v0.77.0：这里才是 RestAssured / pytest / Playwright 模板该待的地方。
        以前它们混在 JMeter 的模板抽屉里（脚本生成 / 压测脚本 / 代码调试三个入口全列），
        一个做压测的人打开模板库，看到的是 `.statusCode(200)` 和 `expect(page...)`。
        抽屉按 scope 分红：这里传 'code'，那三处走默认的 'groovy'。

        v0.78.0：8 条删到 2 条（只留积木覆盖不到的 Schema 校验），
        所以按钮从「模板」改名「代码片段」—— 名字不再暗示这里能拿到全部写法。
      */}
      <Tooltip title="只放积木覆盖不到的片段（Schema 校验）。状态码 / 字段值 / 元素断言在「动作拼装」里加积木">
        <Button size="small" icon={<ImportOutlined />} onClick={() => setTplOpen(true)}>
          代码片段
        </Button>
      </Tooltip>
    </>
  );

  return (
    <div className="codegen-page">
      {/* v0.91.2：主操作按钮挪进页头右侧（用户批注），原来它们压在页头下面一行 */}
      <PageHeader title={CODEGEN_TOOL.name} desc={CODEGEN_TOOL.desc} actions={actionButtons} />
      {/*
        部分数据源没读到：不挡生成（文本模式 / OpenAPI 文件模式照样能用），
        但要明说「刚刚不是没数据，是没读到」，并给一次「重新载入」。
      */}
      {partialError ? (
        <StateError
          message={partialError}
          onRetry={() => void loadInit()}
          retryLabel="重新载入"
          style={{ marginBottom: 8 }}
        />
      ) : null}
      {/*
        顶部：折叠开关 + 摘要 + 动作按钮（v0.76.4）。
        这几样是**任何时候都该能碰到**的：换视图、生成、保存、复制，
        以及知道「我现在到底在生成什么」。所以它们不进可折叠区。
      */}
      <div className="codegen-cfg-head">
        <Button
          size="small"
          type="text"
          className="codegen-cfg-toggle"
          icon={cfgCollapsed ? <DownOutlined /> : <UpOutlined />}
          onClick={() => toggleCfg()}
          title={cfgCollapsed ? '把生成目标 / 类名 / 包名这些设置展开' : '把设置折叠起来，多留点地方拼积木'}
        >
          {cfgCollapsed ? '展开设置' : '收起设置'}
        </Button>
        {cfgCollapsed ? (
          <span className="codegen-cfg-sum">
            <span className="muted">生成</span>
            <b>{current ? String(current.label || current.key) : '—'}</b>
            <span className="codegen-cfg-dot">·</span>
            <span className="muted">类名</span>
            <b>{className.trim() || '自动推断'}</b>
            {showPkgInput ? (
              <>
                <span className="codegen-cfg-dot">·</span>
                <span className="muted">包名</span>
                <b className="mono">{pkgEffective}</b>
              </>
            ) : null}
            {showBricks && pageName ? (
              <>
                <span className="codegen-cfg-dot">·</span>
                <span className="muted">页面</span>
                <b>{pageName}</b>
              </>
            ) : null}
          </span>
        ) : null}
        {/* 主操作按钮已经在页头右侧（v0.91.2），这里不再重复渲染一遍 */}
      </div>

      {/* 以下都是「一次性配置」：收起后只是不占地方，值一样还在 */}
      {cfgCollapsed ? null : (
        <>
      {/* 顶部：生成目标 */}
      <div className="codegen-bar">
        <Space size={8} wrap>
          <span className="muted">生成</span>
          <Select
            size="small"
            value={targetKey}
            onChange={(v) => {
              setTargetKey(v);
              setCode('');
              // 换目标 = 之前的警告不再适用（比如 Java 换 Python 会新出现跨语言警告）
              setWarnings([]);
              // 注意：**不动 pkgInput**。用户手打的包名不该被悄悄清掉 ——
              // 四个 Java 目标共用这一个基包名；切到 Python 只是这个框不显示了，
              // 值还在，切回来照样是原来那串。
            }}
            style={{ width: 240 }}
            placeholder="选一个生成目标"
            options={targetOptions}
            /*
             * v0.74.4：目标增加到 13 个后，antd 默认的 256px 列表高度装不下，
             * 会变成滚动 —— 分组（Java / Python）会被截断在可视区外，
             * 用户看到「只有 8 项」会以为新目标没生成。
             * 调到能一次看完 13 项的高度。
             */
            listHeight={480}
          />
          <span className="muted">类名</span>
          <Input
            size="small"
            style={{ width: 160 }}
            value={className}
            placeholder="自动推断"
            allowClear
            onChange={(e) => setClassName(e.target.value)}
          />
          {/*
            Java 包名（M5）。四个要点：
              · 只在**有包名概念的 Java 目标**下出现（Python 三条不显示 —— 那边生成器
                也不看这个值，摆出来只会让人以为设了有用）；
              · 占位符就是该目标的老默认包，留空 = 不发这个键 = 产物与旧版逐字一致；
              · 非法就地变红并**拦住请求**（doPreview / doSave 里再判一次，空态按钮那条
                路径也走同一道闸）；
              · 积木视图里**也显示**：它是这个页面上唯一的包名来源，值通过 packageName
                prop 传给两个积木面板（面板那边不再出第二个框）。详见 showPkgInput 的注释。
          */}
          {showPkgInput ? (
            <>
              <span className="muted">包名</span>
              <Input
                size="small"
                style={{ width: 180 }}
                className="mono"
                value={pkgInput}
                placeholder={pkgDefault}
                allowClear
                status={pkgError ? 'error' : undefined}
                onChange={(e) => setPkgInput(e.target.value)}
              />
            </>
          ) : null}
          {/*
            v0.76.4：三个动作按钮（生成预览 / 保存到文件 / 复制）搬到了上方的
            `.codegen-cfg-head` 里（见 actionButtons）—— 这一块会随「收起设置」隐藏，
            按钮留在这儿就等于「收起之后没法生成」。
          */}
        </Space>
      </div>

      {/*
        配置开关（v0.74.3）。
        放在工具条**下面单独一行**而不是塞进工具条：
        打开后还要显示「选哪份配置 + 去生成」，工具条已经很挤了。
      */}
      <div className="codegen-configbar">
        <Space size={6} align="center">
          <Switch
            size="small"
            checked={useConfig}
            onChange={(v) => setUseConfig(v)}
            aria-label="生成的代码读取 config.yaml"
          />
          <span className="codegen-configbar-label">读取 config.yaml</span>
        </Space>
        {useConfig ? (
          <>
            <span className="muted">配置</span>
            <Select
              size="small"
              style={{ width: 220 }}
              value={configFile || ''}
              onChange={(v) => setConfigFile(v)}
              placeholder="配置文件名（留空=自动找 config.yaml）"
              allowClear
              showSearch
              optionFilterProp="label"
              options={configOutputs.map((c) => ({
                value: c.filename,
                label: c.filename + (c.envName ? '（' + c.envName + '）' : '')
              }))}
              notFoundContent={
                <span style={{ fontSize: 12 }}>
                  台账里还没有配置
                  {onNavigate ? (
                    <a style={{ marginLeft: 6 }} onClick={() => onNavigate({ type: 'tool', key: 'config' })}>
                      去生成
                    </a>
                  ) : null}
                </span>
              }
            />
            <Button
              size="small"
              type="link"
              onClick={() => onNavigate && onNavigate({ type: 'tool', key: 'config' })}
            >
              ＋ 新建配置
            </Button>
            <span className="muted codegen-configbar-hint">
              代码会依赖 Config / config_loader —— 记得先生成对应读取器
            </span>
          </>
        ) : (
          <span className="muted codegen-configbar-hint">
            关闭：地址等参数走硬编码默认值（System.getProperty / 常量），生成的代码不依赖任何配置文件
          </span>
        )}
      </div>

      {/*
        包名这一行两态：
          · 非法 → 红字说明哪里不对（这一行就是「就地提示」，不用点预览才知道）；
          · 合格 → 灰字说明「留空 = 哪个包 / 填了会落到哪个包」。
        放在工具条下面而不是塞进输入框的 tooltip：包名填错是"要改"的事，藏起来等于没有。
      */}
      {showPkgInput ? (
        <div
          style={{
            margin: '6px 0 0',
            padding: pkgError ? '6px 9px' : 0,
            background: pkgError ? 'var(--warn-bg, #fffbe6)' : 'transparent',
            border: pkgError ? '1px solid var(--warn-line, #ffe58f)' : 'none',
            borderRadius: 6,
            fontSize: 12,
            lineHeight: 1.6,
            color: pkgError ? '#cf1322' : 'var(--text-3)'
          }}
        >
          {pkgError
            ? '⚠ ' + pkgError + '（填好之前不会生成，也不会写文件）'
            : pkgCheck.ok && pkgInput.trim()
              ? '这个包名会生成到 ' + pkgEffective + (pkgEffective === pkgDefault ? '（就是默认值）' : '')
              : '留空 = 该目标的老默认包 ' + pkgDefault + '（和以前生成的文件完全一致）'}
        </div>
      ) : null}

      {current ? <div className="codegen-desc muted">{current.desc}</div> : null}
        </>
      )}

      {/* Playwright POM 目标才有的视图切换：动作拼装（新）/ 页面对象类（原有） */}
      {isBricksTarget ? (
        <Segmented
          size="small"
          value={pageView}
          onChange={(v) => setPageView(v as 'bricks' | 'pom')}
          options={[
            { label: '动作拼装（积木）', value: 'bricks' },
            { label: '页面对象类', value: 'pom' }
          ]}
        />
      ) : null}

      {/* 接口目标才有的视图切换：接口测试类骨架（原有）/ 接口流程（积木，新） */}
      {isApiBricksTarget ? (
        <Segmented
          size="small"
          value={apiView}
          onChange={(v) => setApiView(v as 'single' | 'bricks')}
          options={[
            { label: '接口测试类骨架', value: 'single' },
            { label: '接口流程（积木）', value: 'bricks' }
          ]}
        />
      ) : null}

      {showBricks ? (
        <BricksPanel
          pages={pages}
          pageId={pageId}
          onSelectPage={doLoadPage}
          pageName={pageName}
          pageUrl={pageUrl}
          className={className}
          elements={filledElements()}
          lang={previewLang}
          /* M5：包名只在本页填一次，受控喂给面板（面板不再出自己的框） */
          packageName={panelPackage}
          onCopy={doCopyBricks}
          /* v0.60：积木视图也能存文件（以前只有「复制」） */
          onSave={doSaveBricks}
          /* ---- 流程模板：保存 / 载入 ---- */
          flows={flows}
          openFlowId={handoffFlow && handoffFlow.kind !== 'api' ? handoffFlow.id : ''}
          onSaveFlow={doSaveFlow}
          onNotify={doNotifyBricks}
          /* ---- 「用本页生成的」：这个页面的 POM 类生成了没 ---- */
          pomReady={pomReadyKeys.indexOf(pomKeyOf()) >= 0}
          onGoGeneratePom={doGoPom}
          /* v0.63：「选择已有类」的选文件 —— 面板不碰 api，回调走这里 */
          onPickClass={() => api.codegenPickClass()}
          /* 切换视图会卸载面板：状态回传给页面，回来时原样恢复 */
          initialState={bricksStateRef.current}
          onStateChange={(s: any) => {
            bricksStateRef.current = s;
          }}
          /* v0.76.4：跟着「收起设置」一起藏（页面 / POM / 变量那一行） */
          hideSettings={cfgCollapsed}
        />
      ) : showApiBricks ? (
        <ApiBricksPanel
          /* 接口记录：apiRecord 参数的下拉从这里出（选中即抄快照） */
          apis={apis}
          lang={previewLang}
          /* M5：和 UI 积木/整份骨架共用上方那一个包名（受控模式，面板不出框） */
          packageName={panelPackage}
          /* 只喂接口流程；UI 流程在 flows 里，两块面板不串台 */
          flows={apiFlows}
          openFlowId={handoffFlow && handoffFlow.kind === 'api' ? handoffFlow.id : ''}
          onCopy={doCopyBricks}
          onSave={doSaveBricks}
          onSaveFlow={doSaveFlow}
          onNotify={doNotifyBricks}
          /* 切换视图会卸载面板：状态回传给页面，回来时原样恢复 */
          initialState={apiBricksStateRef.current}
          onStateChange={(s: any) => {
            apiBricksStateRef.current = s;
          }}
          /* v0.76.4：同上（接口流程视图的设置条） */
          hideSettings={cfgCollapsed}
        />
      ) : (
        <div className="codegen-body">
        {/* 左侧：数据源 */}
        <div className="codegen-source">
          {kind === 'api' ? (
            <>
              <div className="codegen-label">数据源</div>
              <Segmented
                size="small"
                value={apiSource}
                onChange={(v) => setApiSource(v as 'record' | 'file')}
                options={[
                  { label: '接口记录', value: 'record' },
                  { label: 'OpenAPI 文件', value: 'file' }
                ]}
              />

              {apiSource === 'record' ? (
                <>
                  {/*
                    v0.63：从单选改成**多选** —— 真实接口测试很少一个接口一个类，
                    勾多条会生成「一个测试类 + 每个接口一个 @Test 方法」，共用 setUp。
                    仍兼容单条：只勾一条就是以前的行为（走同一份老模板，产物字节不变）。

                    placeholder：antd v5 把受控的 `value=""` 当成「已选中空值」，
                    所以这里传 undefined 才会渲染 placeholder。
                  */}
                  <Select
                    size="small"
                    mode="multiple"
                    style={{ width: '100%' }}
                    value={apiIds.length ? apiIds : undefined}
                    onChange={(v) => setApiIds(Array.isArray(v) ? (v as string[]) : [])}
                    placeholder={
                      apis.length
                        ? '勾一个或多个接口记录（多条 → 一个类里多个 @Test 方法）'
                        : '还没有接口记录'
                    }
                    showSearch
                    optionFilterProp="label"
                    maxTagCount="responsive"
                    /*
                      options 必须 memo（F9）：以前每次渲染都新建一个 1000 项的数组，
                      连打字输入类名都会让 antd 重新 diff 整个下拉 —— 接口多的时候肉眼可见地卡。
                      依赖只放 apis：勾选状态（apiIds）变了不影响选项本身。
                    */
                    options={apiOptions}
                  />
                  {apiIds.length ? (
                    <div className="codegen-api-info">
                      {apiIds.length > 1 ? (
                        <div>
                          <Tag color="blue">{'已选 ' + apiIds.length + ' 个接口'}</Tag>
                          <span className="muted" style={{ fontSize: 12 }}>
                            会生成一个测试类，每个接口一个 @Test 方法
                          </span>
                        </div>
                      ) : (
                        (() => {
                          const hit = apis.find((a) => a.id === apiIds[0]);
                          if (!hit) return null;
                          return (
                            <>
                              <div>
                                <Tag color="blue">{hit.data.method}</Tag>
                                <span className="mono">{hit.data.url}</span>
                              </div>
                              <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                                {hit.title}
                                {hit.data.module ? ' · ' + hit.data.module : ''}
                              </div>
                            </>
                          );
                        })()
                      )}
                    </div>
                  ) : null}
                </>
              ) : (
                <>
                  <Button
                    size="small"
                    icon={<FolderOpenOutlined />}
                    onClick={doPickOpenapi}
                    loading={openapiBusy}
                    style={{ width: `100%` }}
                  >
                    {openapiFile ? '重新选择文件' : '选择 OpenAPI 文件（json / yaml）'}
                  </Button>
                  {openapiFile ? (
                    <div className="muted mono" style={{ fontSize: 12, wordBreak: 'break-all' }}>
                      {openapiFile}
                    </div>
                  ) : null}
                  {openapiItems.length ? (
                    <>
                      {/* 文件分支同样要有提示：-1 也是「没选」，用 undefined 才能让 placeholder 出来 */}
                      <Select
                        size="small"
                        style={{ width: '100%' }}
                        value={openapiIdx >= 0 ? openapiIdx : undefined}
                        onChange={setOpenapiIdx}
                        placeholder="选一个文件里的接口（会用它生成测试类）"
                        showSearch
                        optionFilterProp="label"
                        options={openapiItems.map((it, i) => ({
                          value: i,
                          label: `${it.method} ${it.url} · ${it.name}`
                        }))}
                      />
                      <div className="muted" style={{ fontSize: 12 }}>
                        共 {openapiItems.length} 个接口（从文件解析，不影响「接口记录」）
                      </div>
                    </>
                  ) : null}
                </>
              )}
            </>
          ) : null}

          {kind === 'page' ? (
            <>
              <div className="codegen-label">从「页面元素」载入</div>
              <Select
                size="small"
                style={{ width: '100%' }}
                value={pageId || undefined}
                onChange={(v) => {
                  // allowClear 清空时 v 是 undefined，别把 undefined 当 id 去查
                  if (!v) {
                    setPageId('');
                    setPageHint('');
                    return;
                  }
                  doLoadPage(String(v));
                }}
                allowClear
                placeholder={pages.length ? '选一个已保存的页面' : '还没有页面（去「页面元素」新增）'}
                showSearch
                optionFilterProp="label"
                options={pages.map((x) => ({
                  value: x.id,
                  label: `${x.data.name || ''} · ${x.data.url || ''}`
                }))}
              />
              {/* 选中后明确告诉用户「载入了什么、几个元素」，光靠高亮不够醒目 */}
              {pageHint ? (
                <div style={{ marginTop: 6 }}>
                  {/* hover 到「（N 个元素）」上列出是哪几个元素（名称 · 定位方式） */}
                  <ElementCountTipLazy elements={elements}>
                    <Tag color="blue">{pageHint}</Tag>
                  </ElementCountTipLazy>
                </div>
              ) : null}

              <div className="codegen-label" style={{ marginTop: 8 }}>
                页面信息
              </div>
              {/* addonBefore 把「页面名 / 路径」写死在框里，比两个空框靠 placeholder 猜要清楚 */}
              <Space size={8} wrap>
                <Input
                  size="small"
                  addonBefore="页面名"
                  style={{ width: 200 }}
                  value={pageName}
                  placeholder="login"
                  allowClear
                  onChange={(e) => setPageName(e.target.value)}
                />
                <Input
                  size="small"
                  addonBefore="路径"
                  style={{ width: 180 }}
                  value={pageUrl}
                  placeholder="/login"
                  allowClear
                  onChange={(e) => setPageUrl(e.target.value)}
                />
              </Space>

              <div className="codegen-label" style={{ marginTop: 10 }}>
                元素定位器
              </div>
              {/* 左栏只有 380px，多一列「定位方式」后必须横滑，否则「说明」会被挤成几个字 */}
              <div className="codegen-el-scroll" style={{ overflowX: 'auto' }}>
                <table className="jmx-table codegen-el-table" style={{ minWidth: 560 }}>
                  <thead>
                    <tr>
                      <th style={{ width: '20%' }}>名称</th>
                      <th style={{ width: 130 }}>定位方式</th>
                      <th style={{ width: '32%' }}>定位值</th>
                      <th>说明</th>
                      <th style={{ width: 32 }} />
                    </tr>
                  </thead>
                  <tbody>
                    {elements.map((el, i) => {
                      const mode = normalizeMode(el.mode);
                      // 和 PageElementsEditor 用同一个生成函数，只是这里知道目标语言
                      // v0.67：这份预览只出现在 hover 提示里，不再靠 showPreview 控制显隐
                      const preview = previewLocatorCode(mode, el.selector, previewLang);
                      return (
                        <tr key={i}>
                          <td>
                            <Input
                              size="small"
                              value={el.name}
                              placeholder="usernameInput"
                              // 不合法就地标红：和「页面元素」页同一条规则（isLegalIdentifier）
                              status={!isLegalIdentifier(el.name) ? 'error' : undefined}
                              onChange={(e) => setElement(i, 'name', e.target.value)}
                            />
                            {/* 会被自动改名的事必须写在这里，生成完再说就来不及改了 */}
                            {elementNameIssues[i] ? (
                              <div
                                className="pe-el-name-hint"
                                style={{ fontSize: 11, lineHeight: '15px', marginTop: 2, color: 'var(--warning)' }}
                              >
                                ⚠ {elementNameIssues[i]}
                              </div>
                            ) : null}
                          </td>
                          <td>
                            <Select
                              size="small"
                              style={{ width: '100%' }}
                              value={mode}
                              // v0.69：和「页面元素」保持同一套二级分组
                              options={LOCATOR_MODE_GROUPS}
                              showSearch
                              optionFilterProp="label"
                              // 下拉不跟随窄列宽，否则选项文字被截断
                              popupMatchSelectWidth={false}
                              dropdownStyle={{ minWidth: 230 }}
                              placeholder="定位方式"
                              onChange={(v) => setElement(i, 'mode', v as LocatorMode)}
                            />
                          </td>
                          <td>
                            {/* v0.67：生成的代码进 hover 提示，不再占行高（和「页面元素」页一致） */}
                            <Tooltip
                              placement="right"
                              mouseEnterDelay={0.3}
                              overlayStyle={{ maxWidth: 460 }}
                              title={
                                <div style={{ lineHeight: 1.65 }}>
                                  <div
                                    className="mono"
                                    style={{ fontSize: 11.5, wordBreak: 'break-all', whiteSpace: 'pre-wrap' }}
                                  >
                                    {preview || '（等待输入定位值）'}
                                  </div>
                                  {LOCATOR_MODE_HELP[mode] ? (
                                    <div
                                      style={{
                                        marginTop: 6,
                                        paddingTop: 6,
                                        borderTop: '1px solid rgba(255,255,255,0.22)',
                                        fontSize: 11,
                                        opacity: 0.85
                                      }}
                                    >
                                      {LOCATOR_MODE_HELP[mode]}
                                    </div>
                                  ) : null}
                                </div>
                              }
                            >
                              <Input
                                size="small"
                                className="mono"
                                value={el.selector}
                                placeholder={LOCATOR_MODE_PLACEHOLDER[mode]}
                                onChange={(e) => setElement(i, 'selector', e.target.value)}
                                onFocus={() => setFocusEl(i)}
                                onBlur={() => setFocusEl(-1)}
                              />
                            </Tooltip>
                            {mode === 'css' && looksLikeXPath(el.selector) ? (
                              <div
                                className="pe-el-xpath-hint"
                                style={{ fontSize: 11, lineHeight: '15px', marginTop: 2, color: 'var(--warning)' }}
                              >
                                ⚠ 看起来像 XPath，建议把定位方式改成 XPath
                              </div>
                            ) : null}
                          </td>
                          <td>
                            <Input
                              size="small"
                              value={el.desc}
                              placeholder="用户名输入框"
                              onChange={(e) => setElement(i, 'desc', e.target.value)}
                            />
                          </td>
                          <td>
                            <Button
                              type="text"
                              size="small"
                              danger
                              onClick={() => removeElement(i)}
                            >
                              ×
                            </Button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <Button size="small" type="link" onClick={addElement}>
                + 添加元素
              </Button>
            </>
          ) : null}

          {/*
            v0.65：说明区重排成「卡片 + 编号列表」。
            原来是一段 5 行的流水文字，扫一眼抓不到重点；
            现在先把「不需要数据源」这个最重要的事实做成 Tag，再列三件事。
          */}
          {isBaseTarget ? (
            <div
              style={{
                border: '1px solid var(--line-soft, #e8eaf2)',
                borderRadius: 8,
                padding: '12px 14px',
                background: 'var(--bg-subtle, #f8f9fc)'
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 9 }}>
                <Tag color="geekblue" style={{ marginInlineEnd: 0 }}>
                  不需要数据源
                </Tag>
                <span style={{ fontSize: 12.5, fontWeight: 600 }}>
                  生成一个完整的基础类文件
                </span>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
                {[
                  ['起浏览器', 'chromium · headless 与 slowMo 可用 -D 覆盖'],
                  ['每个用例一套 context', '用例之间 cookie / 弹窗互不污染'],
                  ['收尾', 'context → browser → playwright 依次关闭']
                ].map(function (row, i) {
                  return (
                    // 左栏窄（约 380px），所以标签与说明**纵向排**：
                    // 横向排的话说明文字会被挤成两三行、右边一片锯齿。
                    <div key={row[0]} style={{ fontSize: 12, lineHeight: 1.6 }}>
                      <div style={{ fontWeight: 600, color: 'var(--text-1)' }}>
                        <span style={{ color: 'var(--text-3)', marginRight: 6 }}>{i + 1}</span>
                        {row[0]}
                      </div>
                      <div style={{ color: 'var(--text-2)', paddingLeft: 16 }}>{row[1]}</div>
                    </div>
                  );
                })}
              </div>

              <div
                style={{
                  marginTop: 10,
                  paddingTop: 8,
                  borderTop: '1px dashed var(--line-soft, #e8eaf2)',
                  fontSize: 11.5,
                  lineHeight: 1.7,
                  color: 'var(--text-3)'
                }}
              >
                「类名」填什么，文件就叫什么（默认 <span className="mono">BaseTest</span>）；
                只能字母或下划线开头，不能有空格。
              </div>
            </div>
          ) : null}

          {kind === 'model' ? (
            <>
              <div className="codegen-label">数据来源</div>
              <Segmented
                size="small"
                value={modelSource}
                onChange={(v) => setModelSource(v as 'json' | 'sql')}
                options={[
                  { label: 'JSON 响应体', value: 'json' },
                  { label: 'CREATE TABLE', value: 'sql' }
                ]}
              />

              {modelSource === 'json' ? (
                <>
                  <div className="codegen-label" style={{ marginTop: 6 }}>
                    JSON 示例
                  </div>
                  <Input.TextArea
                    className="mono"
                    rows={12}
                    value={jsonText}
                    onChange={(e) => setJsonText(e.target.value)}
                    spellCheck={false}
                    placeholder='{"code": 0, "data": {...}}'
                  />
                </>
              ) : (
                <>
                  <div className="codegen-label" style={{ marginTop: 6 }}>
                    建表语句（MySQL / SQLite 都认）
                  </div>
                  <Input.TextArea
                    className="mono"
                    rows={12}
                    value={sqlText}
                    onChange={(e) => setSqlText(e.target.value)}
                    spellCheck={false}
                  />
                  <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                    从建表语句推断字段和类型（不连数据库）。类名默认按表名取（t_order → Order）。
                  </div>
                </>
              )}
            </>
          ) : null}
        </div>

        {/* 右侧：代码预览 */}
        <div className="codegen-output">
          <div className="codegen-output-head">
            <span>
              {filename ? (
                <>
                  <FileTextOutlined /> {filename}
                </>
              ) : (
                '代码预览'
              )}
            </span>
            {code ? (
              <span className="muted" style={{ fontSize: 12 }}>
                {code.split('\n').length} 行
              </span>
            ) : null}
          </div>
          {/*
            v0.72：生成警告放在代码**上面**（不是下面）。
            代码可能几百行，警告放在下面等于让人滚动到底才知道有问题。
          */}
          {warnings.length ? (
            <div
              style={{
                marginBottom: 8,
                padding: '8px 10px',
                background: 'var(--warn-bg, #fffbe6)',
                border: '1px solid var(--warn-line, #ffe58f)',
                borderRadius: 6,
                fontSize: 12,
                lineHeight: 1.7,
                color: 'var(--text-2)'
              }}
            >
              {warnings.map((w, i) => (
                <div key={i} style={{ display: 'flex', gap: 6 }}>
                  <span style={{ flex: 'none' }}>⚠</span>
                  <span style={{ flex: 1, minWidth: 0 }}>{w.replace(/\*\*/g, '')}</span>
                </div>
              ))}
            </div>
          ) : null}
          {code ? (
            renderCodePreview(code, previewLang)
          ) : (
            /*
              空态要给出路（U10）：原来是 antd <Empty> + 一句描述，用户看完不知道该点哪儿。
              现在是 StateEmpty：主按钮永远是能真点的下一步（生成预览），
              数据源为空时再补一个「去补数据」的跳转出口。
            */
            <div className="codegen-empty">
              <StateEmpty
                kind="no-data"
                object="代码预览"
                title={isBaseTarget ? '还没生成：点「生成预览」就能拿到完整文件' : '还没生成：选好数据源，点「生成预览」'}
                desc={
                  isBaseTarget
                    ? '自动化测试基类不需要数据源，生成的就是那一份基类文件'
                    : kind === 'api'
                      ? apiSource === 'file'
                        ? '先「导入 OpenAPI 文件」，勾一个接口，再点「生成预览」'
                        : '从「接口记录」勾一条（或几条）接口，再点「生成预览」'
                      : kind === 'page'
                        ? '从「页面元素」载入一页（或手填元素），再点「生成预览」'
                        : '填一段 JSON 响应体或 CREATE TABLE 语句，再点「生成预览」'
                }
                action={{ label: '生成预览', onClick: () => void doPreview() }}
                secondary={
                  kind === 'api' && apiSource === 'record' && !apis.length
                    ? {
                        label: '去接口记录里挑一条',
                        onClick: () => goTo({ type: 'collection', key: 'apis' }, '从左侧「接口记录」里新增一条')
                      }
                    : kind === 'page' && !pages.length
                      ? {
                          label: '去页面元素里挑一页',
                          onClick: () => goTo({ type: 'collection', key: 'pages' }, '从左侧「页面元素」里新增一页')
                        }
                      : kind === 'api' && apiSource === 'record'
                        ? { label: '换成连 OpenAPI 文件', onClick: () => setApiSource('file') }
                        : undefined
                }
              />
            </div>
          )}
        </div>
      </div>
      )}

      {/* 代码模板抽屉：只给「复制」，因为没有光标可插 —— 这里是生成器不是编辑器 */}
      <ScriptTemplatesDrawer open={tplOpen} onClose={() => setTplOpen(false)} scope="code" />
    </div>
  );
}
