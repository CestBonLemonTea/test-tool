import React, { useEffect, useMemo, useRef, useState } from 'react';
import { capabilitiesOf } from '../features/collections/capabilities';
import { Drawer, Modal, Button, Tag, Space, Popconfirm, Select, Tooltip } from 'antd';
import {
  CopyOutlined,
  EditOutlined,
  DeleteOutlined,
  ExportOutlined,
  EyeOutlined,
  EyeInvisibleOutlined,
  StarFilled,
  LinkOutlined,
  FileTextOutlined,
  CloseOutlined,
  CaretRightOutlined,
  CodeOutlined
} from '@ant-design/icons';
import api from '../api';
import { dialogWidthOf } from '../dialogWidth';
import { toast } from '../msg';
import { clipboardHint } from '../utils/clipboardHint';
import { buildCurl, fmtTime, recordToText } from '../utils';
import JsonTableToggle from './JsonTableToggle';
import CodeBlock from './CodeBlock';
import Markdown from './Markdown';
import VarsEditor from './VarsEditor';
import { EnvVarsView, ENV_VARS_FIELD } from '../features/env/siteFields';
import { envUrlOf, useEnv, currentSiteOf, toSiteEnv } from '../features/env/store';
import MetricsTable from './MetricsTable';
import ScenePicker from './ScenePicker';
import AccountsEditor from './AccountsEditor';
import SniffPanel, { type SniffBrowser, type SniffPhase, type SniffTarget } from './SniffPanel';
import { caseKey, knownCaseKeys, loadCaseIndex } from '../caseIndex';
import { matchOnlyFor, recentForApi, resultTone, runLine } from '../../shared/runs';
/*
 * 根地址的「自动派生」口径只认 shared/envResolve.js 这一份：
 * 手填优先、留空取 url 的 origin。详情页只负责显示，不自己拼 origin ——
 * 两套实现必然分叉（合成物 / 配置 / 列表页都得用同一个）。
 */
import { siteBaseUrlOf, siteBaseUrlSourceOf, joinUrl } from '../../shared/envResolve';
import { usePixelScroll, attachNearestScroller } from '../scrollSnap';
import { RUN_KIND_OPTIONS } from '../../shared/collections';
/*
 * 上线结论的三态（可上线 / 有条件上线 / 不能上线）只认 shared/verdict.js 一份口径：
 * 详情页只负责画那颗带色的 Tag，判定和「要不要写条件」都在那边。
 */
import { verdictOf } from '../../shared/verdict';
import VarFillModal from './VarFillModal';
import CaseLinkModal from './CaseLinkModal';
import ErrorBoundary from './feedback/ErrorBoundary';
import StateEmpty from './states/StateEmpty';
import { asArray, fieldOptions, getOptionsSync, loadOptions, OptionsMap } from '../options';
import {
  parseElements,
  normalizeMode,
  settleSniff,
  readSniffBrowser,
  writeSniffBrowser,
  reopenWithBrowser,
  type PageElement
} from './PageElementsEditor';
import { previewLocatorCode } from '../../shared/locatorModes';
// 「接口记录 → 代码生成」的一次性交接槽（S3）：这里只负责**写**，取走是 CodegenPage 的事
import { setCodegenHandoff } from '../features/codegen/handoff';
import AiExplainPanel from './ai/AiExplainPanel';
// 断言建议（阶段 3）：贴着「响应示例」那一行挂，只在接口记录里出现
import AiAssertionPanel from './ai/AiAssertionPanel';
// 「发一次」（v1.16.0，批 A）：结果面板 + 请求构造助手。只有点头部的「发一次」才走 api.sendApi → 主进程 api:send
import ApiSendPanel, {
  buildApiSendPayload,
  normalizeSendResult,
  type ApiSendResultView,
  type RunLedgerDraft
} from './ApiSendPanel';
import type { OnNavigate } from '../route';

/**
 * 详情里 markdown 字段的渲染块（F12）。
 *
 * 为什么单独拆出来 + 组件内部 useMemo：
 *   抽屉是常驻挂载的，任何一次父级 setState（展开密码、切复制格式、读回关联、
 *   校验会话每 2.5s 轮询发 state）都会把整个详情体重渲染一遍，
 *   而解析一段几千字的 markdown 是同步的重活 —— 正文每次都被完整重解析一次，
 *   滚动和其它操作就跟着掉帧。拆成子组件后，解析只在 text 变化时跑一次
 *   （memo 在 src/components/Markdown.tsx 里，那边是三个页面共用的一套）。
 *
 * 这里保留这个壳而不是直接写 <Markdown className="markdown-body" />：
 * 详情抽屉的容器类名是 `.markdown-body`（知识库/笔记是 `.kb-md`），
 * 抽屉里的调用点有五处，类名只在这一处出现，改样式口径只改这一行。
 */
function MarkdownBlock({ text }: { text: string }) {
  return <Markdown className="markdown-body" text={String(text)} />;
}

/**
 * `records:list` 的回包归一化。
 *
 * 契约已经改成 `{ items, total, truncated }`（total = 同过滤条件的全量条数）。
 * 这里只要行，外加兜一层裸数组：预览模式的 mock / 尚未升级的主进程还会回数组。
 */
function listItems(res: any): any[] {
  if (Array.isArray(res)) return res;
  return res && Array.isArray(res.items) ? res.items : [];
}

/**
 * 「定位方式」的短标签。
 *
 * css 是老记录的缺省值（serialize 时根本不写进 JSON），用户看定位值就能认出来，
 * 所以不显示标签；其余 8 种是 Playwright 的语义化定位（getByRole / getByTestId …），
 * 必须给个标签，否则 `button:登录` 这种值在表格里看起来像写错的 CSS。
 */
const MODE_SHORT_LABEL: Record<string, string> = {
  xpath: 'XPath',
  role: 'Role',
  label: 'Label',
  placeholder: 'Placeholder',
  text: 'Text',
  alttext: 'AltText',
  title: 'Title',
  testid: 'TestId'
};

/**
 * 详情里代码块 / JSON 视图先折叠到多少行（v1.3.4）。
 *
 * 为什么不是 CodeBlock 的默认 400：详情页为了「右侧只留一条滚动条」把 maxHeight 关了，
 * 400 行这个阈值等于「几十行的 JSON 全铺开」——用户实测 95 行整段展开，问折叠去哪了。
 * 20 行 ≈ 一屏的三分之一，正好能看出这是什么内容，又不至于把页面撑长。
 */
const DETAIL_COLLAPSE_AT = 20;

/**
 * 一行的定位方式标签：css → 空串（不显示），其余 → Role / TestId 这种短名。
 * 认不出的脏 mode 走 normalizeMode 兜底成 css，也就是不显示标签。
 */
export function elementModeTag(mode: any): string {
  const m = normalizeMode(mode);
  return m === 'css' ? '' : MODE_SHORT_LABEL[m] || m;
}

/** 定位值 + 方式标签（复制成文本时写成 `[Role] button:登录`，不然方式丢了就认不出是语义化定位） */
export function elementLocatorText(el: PageElement): string {
  const tag = elementModeTag(el.mode);
  const sel = String(el.selector || '').trim() || '-';
  return tag ? `[${tag}] ${sel}` : sel;
}

/**
 * 元素定位器 → 可粘贴的纯文本。
 *
 * 用制表符分隔（不是 markdown 表格）：用户要的是能直接粘进用例文档 / Excel / 聊天窗口的文本，
 * 粘到哪里都不会变形，也不是给程序解析的 JSON。
 */
export function elementsToText(raw: any): string {
  const rows = parseElements(raw);
  if (!rows.length) return '';
  return [['名称', '定位值', '说明'].join('\t')]
    .concat(
      rows.map((el) =>
        [
          String(el.name || '').trim() || '-',
          elementLocatorText(el),
          String(el.desc || '').trim() || '-'
        ].join('\t')
      )
    )
    .join('\n');
}

/** 「步骤」字段的一行（缺陷台账等用）：Array<{ step, expect }> */
export type StepRow = { step: string; expect: string };

/**
 * 「步骤」字段的容错解析（v1.16.0，给缺陷台账的只读展示用）。
 *
 * 值约定是 Array<{ step: string, expect: string }>；这里额外兼容 JSON 字符串（老数据/粘贴进来的）。
 *   · 空行过滤：step 与 expect 都为空（或只有空白）的行直接丢掉，不占序号；
 *   · 单元格无值 → 调用方显示「—」；
 *   · 不是数组 / 解析不了 → 空数组（界面显示「—」，不抛错）。
 * 只读：不改记录、不写回。
 */
export function normalizeSteps(raw: any): StepRow[] {
  let arr: any = raw;
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (!t) return [];
    try {
      arr = JSON.parse(t);
    } catch (e) {
      return [];
    }
  }
  if (!Array.isArray(arr)) return [];
  const out: StepRow[] = [];
  for (const item of arr) {
    let step = '';
    let expect = '';
    if (item && typeof item === 'object') {
      step = item.step === undefined || item.step === null ? '' : String(item.step).trim();
      expect = item.expect === undefined || item.expect === null ? '' : String(item.expect).trim();
    } else if (typeof item === 'string') {
      // 老数据 / 手填可能只有一串步骤文字：按「有步骤、无预期」展示（与编辑端 StepsTableEditor 的读法一致）
      step = item.trim();
    }
    if (!step && !expect) continue;
    out.push({ step, expect });
  }
  return out;
}

/** 定位方式 → 校验面板里显示的名字（css 在详情里没有标签，这里补全称） */
function elementModeLabel(mode: any): string {
  const m = normalizeMode(mode);
  return m === 'css' ? 'CSS 选择器' : MODE_SHORT_LABEL[m] || m;
}

/**
 * 详情页的单行「实时校验」（v0.55 / v0.56 修 bugB）。
 *
 * 和编辑器里用的是同一个 SniffPanel，但**启动权只在用户手上**：
 *   · 挂载本身不发 sniff:start —— 旧实现「挂载即启动」的后果是：关抽屉再打开同一条
 *     详情就等于自动跑了一次校验（浏览器自己弹出来，用户莫名其妙）；
 *   · 只有父组件判定「这一次点击的 nonce 还没启动过」（autoStart）时才发；
 *   · 面板关闭 / 抽屉关闭 / 换一条记录 都由父组件统一 stop 一次并清掉 target。
 *
 * 详情是只读的：没有顺序走查、不写回 elements、不调 saveRecord。
 */
export function DetailElementSniff({
  url,
  target,
  browser,
  autoStart,
  onStarted,
  onBrowserChange,
  onClose
}: {
  url: string;
  target: SniffTarget;
  /** 用哪个浏览器（auto / edge / chrome），每次 start / highlight / reopen 都带上 */
  browser: SniffBrowser;
  /** 一次性闸门：父组件算好的「这一次点击还没启动过」 */
  autoStart: boolean;
  /** 真的发起了启动：父组件记下这个 nonce，重挂载不会再自动跑 */
  onStarted: () => void;
  onBrowserChange: (b: SniffBrowser) => void;
  onClose: () => void;
}) {
  const [phase, setPhase] = useState<SniffPhase>(autoStart ? 'starting' : 'idle');
  const [busy, setBusy] = useState(!!autoStart);
  const [resp, setResp] = useState<any>(null);
  const [error, setError] = useState('');
  /** 「浏览器已切换，重新点校验生效」这类一次性提示 */
  const [notice, setNotice] = useState('');
  const phaseRef = useRef<SniffPhase>(autoStart ? 'starting' : 'idle');
  const aliveRef = useRef(true);
  /** 连点闸门（bugD）：busy 是异步 state，点两下会真起两个会话 */
  const gateRef = useRef(false);
  /** 每一轮请求的序号：过期回包直接丢掉 */
  const roundRef = useRef(0);
  /** 浏览器选择（切换后只影响下一次启动） */
  const browserRef = useRef<SniffBrowser>(browser);

  /** 统一调用入口：后端永远 resolve 一个统一返回体，这里再兜一层，面板不会白屏 */
  const request = async (method: string, payload?: any): Promise<any> => {
    try {
      const fn = (api as any)[method];
      if (typeof fn !== 'function') {
        return { ok: false, message: '当前环境没有 ' + method + '（浏览器预览不支持实时校验）' };
      }
      const raw = await fn(payload);
      return raw && typeof raw === 'object' ? raw : {};
    } catch (e: any) {
      return { ok: false, message: (e && e.message) || String(e) };
    }
  };

  /** 落状态：序号过期（用户又点了别的 / 面板已关）就整包丢掉 */
  const finish = (round: number, res: any) => {
    if (round !== roundRef.current) return;
    gateRef.current = false;
    if (!aliveRef.current) return;
    const next = settleSniff(res, phaseRef.current);
    phaseRef.current = next.phase;
    setPhase(next.phase);
    setResp(next.resp);
    setError(next.error);
    setBusy(false);
  };

  const start = async () => {
    if (gateRef.current) return;
    gateRef.current = true;
    roundRef.current += 1;
    const round = roundRef.current;
    setBusy(true);
    setError('');
    setNotice('');
    if (!url) {
      // 没有页面地址：走同一条落状态路径，错误文案由面板照原文显示
      finish(round, { ok: false, running: false, message: '这条记录还没有页面地址（url），先填上再校验' });
      return;
    }
    const res = await request('sniffStart', {
      url,
      name: target.name,
      mode: target.mode,
      selector: target.selector,
      browser: browserRef.current
    });
    finish(round, res);
  };

  useEffect(() => {
    aliveRef.current = true;
    if (autoStart) {
      // 先告诉父组件「这个 nonce 已经启动过」，再发请求：重挂载时 autoStart 会是 false
      onStarted();
      start();
    }
    // autoStart 为 false（重挂载 / 只是把面板显示出来）就什么都不发 —— 这就是 bugB 的闸门
    // 面板开着时定期问一次：用户把浏览器窗口关了 → 切到「会话已结束」
    const timer = setInterval(() => {
      if (phaseRef.current !== 'ready') return;
      request('sniffStatus').then((res) => {
        if (!aliveRef.current) return;
        if (res && res.ok !== false && res.running === false) {
          phaseRef.current = 'ended';
          setPhase('ended');
          setBusy(false);
        }
      });
    }, 2500);
    return () => {
      aliveRef.current = false;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const rehighlight = async () => {
    if (gateRef.current) return;
    gateRef.current = true;
    roundRef.current += 1;
    const round = roundRef.current;
    setBusy(true);
    setError('');
    const res = await request('sniffHighlight', {
      name: target.name,
      mode: target.mode,
      selector: target.selector,
      browser: browserRef.current
    });
    finish(round, res);
  };

  const reopen = async () => {
    if (gateRef.current) return;
    gateRef.current = true;
    roundRef.current += 1;
    const round = roundRef.current;
    setBusy(true);
    setError('');
    const res = await reopenWithBrowser(request, url, browserRef.current);
    finish(round, res);
  };

  /**
   * 切换浏览器：只影响下一次启动（不打断正在跑的会话），存由父组件写 localStorage。
   * 会话已经存在时给一句「已切换，重新点校验生效」。
   */
  const changeBrowser = (b: SniffBrowser) => {
    browserRef.current = b;
    onBrowserChange(b);
    if (phaseRef.current === 'ready' || phaseRef.current === 'starting') {
      setNotice('已切换，重新点校验生效');
    }
  };

  /** 「结束校验」和右上角 X 一样：收起面板（stop 由父组件统一调一次，见 stopVerify） */
  const stopAndClose = () => onClose();

  return (
    <SniffPanel
      phase={phase}
      busy={busy}
      resp={resp}
      error={error}
      sequential={false}
      index={0}
      total={0}
      currentName={target.name}
      currentModeLabel={elementModeLabel(target.mode)}
      currentSelector={target.selector}
      skipped={[]}
      url={url}
      browser={browser}
      browserNotice={notice}
      onBrowserChange={changeBrowser}
      onClose={stopAndClose}
      onHighlight={rehighlight}
      onReopen={reopen}
      onStopBrowser={stopAndClose}
      onNext={() => {}}
      onRepeat={rehighlight}
      onSkip={() => {}}
      onStopSeq={() => {}}
      onRestart={start}
    />
  );
}

type Props = {
  record: any;
  conf: any;
  linkMap: Record<string, string>;
  onClose: () => void;
  onEdit: () => void;
  onDeleted: () => void;
  onLogRun?: (record: any) => void;
  /**
   * v1.16.0：详情里保存了这条记录之后的通知（目前是「发一次」的「回填为响应示例」）。
   * CollectionPage 把它写回 detail 并刷新列表 —— 不通知的话窗口里还是旧示例，用户以为没保存。
   */
  onRecordUpdated?: (saved: any) => void;
  /**
   * v0.63：抽屉头部 `extra` 里、编辑按钮**前面**的自定义动作。
   * 目前只有「流程模板」用（去生成代码并自动载入）；其余集合不传就不渲染。
   */
  extraActions?: React.ReactNode;
  /**
   * 点「关联用例」里的一条 → 打开那条用例（S2 / 评审 §4.6）。
   *
   * 为什么做成可选回调而不是在这里自己跳路由：
   *   RecordDetail 是**受控**的展示组件（record 由父页给、关也是回调），
   *   它不该知道路由长什么样。跳转由 App 的 openCaseRecord(filePath, caseTitle) 负责，
   *   中间 CollectionPage 只做透传。
   * 不传就退化成不可点的纯文本 —— 老调用方（以及只在只读场景里用它的地方）
   * 不用改一行代码，也不会看到一个点了没反应的入口。
   */
  onOpenCase?: (filePath: string, caseTitle: string) => void;
  /**
   * 跳到别的页面（S3：接口记录 →「用这条接口生成代码」）。
   *
   * 同样可选：不传就不渲染那个按钮。交接载荷（哪条接口）走
   * features/codegen/handoff 的一次性槽位，路由只管「去哪一页」。
   */
  onNavigate?: OnNavigate;
  /**
   * v0.80：详情常驻在列表右边（分栏布局）时传 true。
   *
   * 为什么不干脆让父页自己画一个面板：详情里那堆东西（关联用例、单行校验、
   * 抽屉头部的编辑/删除、「更新于」）都是同一份实现，抄一份就是两份真相。
   * 这里只是把外框从抽屉换成普通容器，内容一行没变。
   */
  inline?: boolean;
  /**
   * 窗口模式（v1.1.0）：把「查看列表详情」从侧边栏换成居中的窗口（Modal），
   * 复用新建/编辑窗口（RecordForm 的 Modal）同一套外壳语言。
   *
   * 和 drawer / inline 三选一（优先级 window > inline > drawer），
   * 内容仍是同一份字段渲染，只是外面那层壳、以及字段的**分区排版**不同。
   * 为什么不是干脆删掉侧栏、让 split 集合也走抽屉：抽屉 560px 太窄，
   * 压测指标表 / 报告摘要放不下；窗口可以到 lg/xl 宽，分区后信息层级更清楚。
   */
  window?: boolean;
  /**
   * 插在字段区下面的自定义内容（分栏时「测试执行」用它塞报告摘要）。
   * 做成插槽而不是在详情里认 runs：详情组件不该知道哪个集合长什么样。
   */
  extraBody?: React.ReactNode;
};

export default function RecordDetail({
  record,
  conf,
  linkMap,
  onClose,
  onEdit,
  onDeleted,
  onLogRun,
  onRecordUpdated,
  extraActions,
  onOpenCase,
  onNavigate,
  inline,
  window: windowMode,
  extraBody
}: Props) {
  const [showSecret, setShowSecret] = useState<Record<string, boolean>>({});
  /** 复制整条的格式：详情（人话）/ JSON / cURL（只有接口记录有） */
  const [copyFormat, setCopyFormat] = useState<'text' | 'json' | 'curl'>('text');
  /**
   * 元素表格里「复制定位语句」按哪种语言出（v0.71）。
   *
   * 为什么详情页要给这个切换：详情页没有「当前生成目标」的上下文，
   * 但用户很可能正在维护 Python 项目 —— 固定出 Java 语句对他没用。
   * 表级的切换（不是每行一个）是因为：一次浏览里语言不会变，
   * 而且每行再塞一个下拉会把 520px 的表格挤爆。
   */
  const [copyLang, setCopyLang] = useState<'java' | 'python'>('java');
  const [varOpen, setVarOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [linkRows, setLinkRows] = useState<any[]>([]);
  const [staleIds, setStaleIds] = useState<number[]>([]);
  const [linkOpen, setLinkOpen] = useState(false);
  /**
   * 鼠标停在哪一行关联用例上（只用于给可点行一个悬停底色）。
   * 为什么不靠 CSS：.link-item 没有 hover 规则，而 styles.css 这一轮不归本文件改，
   * 用 --primary-soft（皮肤层注入的变量）内联，深浅主题都跟得上。
   */
  const [hoverLinkId, setHoverLinkId] = useState<any>(null);
  // 这个接口最近跑过的几次（接口测试 / 压测都算一个「执行」）
  const [runs, setRuns] = useState<any[]>([]);
  /** 「记入执行账本」成功后自增：让「最近执行」立刻重读，新记的那笔马上出现 */
  const [runTick, setRunTick] = useState(0);
  /**
   * 「发一次」（v1.16.0，批 A）：只活在本次详情打开期间。
   *   · idle → 面板不渲染；sending → 面板显示加载行；settled → 显示状态行/响应/对比/按钮；
   *   · 切换记录、关闭详情（recordId 变空）由下面的 effect 清空；不落任何磁盘日志、不自动重发。
   */
  const [sendPhase, setSendPhase] = useState<'idle' | 'sending' | 'settled'>('idle');
  const [sendResult, setSendResult] = useState<ApiSendResultView | null>(null);
  /** 按钮 loading（防连点） */
  const [sendBusy, setSendBusy] = useState(false);
  /**
   * 解析好的发送目标：ready=false 时 reason 就是按钮置灰的原因（悬停 Tip 显示）。
   * 只读解析（可能读一次绑定的站点记录），不发任何请求。
   */
  const [sendTarget, setSendTarget] = useState<{ ready: boolean; url: string; reason: string }>({
    ready: false,
    url: '',
    reason: '正在解析请求地址…'
  });
  /** 连点闸门：busy 是异步 state，点两下会真发两次 —— 这个 ref 同步拦住 */
  const sendGateRef = useRef(false);
  /** 轮次号：切换记录 / 关闭详情 / 新的一次发送都会自增，过期回包直接丢掉 */
  const sendRoundRef = useRef(0);
  const [opts, setOpts] = useState<OptionsMap>(getOptionsSync());
  /**
   * 详情页的单行实时校验：目标行 + 递增 nonce（每次点 ▶ 自增一次）。
   *
   * **只有用户刚点了 ▶ 才启动**（bugB）：nonce 是「这一次点击」的身份，
   * 父组件用 startedNonce 记住已经启动过哪个 nonce —— 抽屉重开、面板重挂载
   * 都只是把面板显示出来，不会再一次 sniffStart。
   */
  const [verify, setVerify] = useState<{ target: SniffTarget; nonce: number } | null>(null);
  /** 已经真正启动过的 nonce（父组件持有：子组件重挂载也不会忘） */
  const startedNonce = useRef(0);
  /** nonce 发号器（只增不减） */
  const verifySeq = useRef(0);
  /** 当前会话是否还在（卸载 / 抽屉关闭时据此决定要不要 stop） */
  const verifyRef = useRef<{ target: SniffTarget; nonce: number } | null>(null);
  /** 校验用哪个浏览器（bugC）：初始化读 localStorage，切换时写回 */
  const [sniffBrowser, setSniffBrowser] = useState<SniffBrowser>(() => readSniffBrowser());
  /** 上一条记录 id：换了记录就是上一轮校验结束 */
  const lastRecordId = useRef(record ? record.id : '');

  /**
   * 关掉详情页的校验会话：清掉 target（重开抽屉 / 切到另一行都不会自动再启动）
   * 并调一次 sniffStop（幂等；浏览器不会留在后台没人管）。
   */
  const stopVerify = () => {
    const had = !!verifyRef.current;
    verifyRef.current = null;
    setVerify(null);
    if (!had) return;
    const fn = (api as any).sniffStop;
    if (typeof fn === 'function') Promise.resolve(fn()).catch(() => {});
  };

  const caps = capabilitiesOf(conf);
  const isApis = caps.respExamplePreview;
  /** 站点详情：根地址有「自动派生」这层语义（见 renderValue 里的 baseUrl 分支） */
  const isSite = caps.envUrlHint;

  /**
   * 当前环境（只给「绑定环境」留空时的那句提示用）。
   *
   * 以前留空只显示「留空 = 跟随当前环境」—— 用户还得抬头去右上角确认切到哪套环境了。
   * 这里订阅全局 store（页头切换器写的也是这份状态），把**此刻解析到的站点名**说出来；
   * 走 store 的官方入口（useEnv / currentSiteOf / toSiteEnv），不自己读 localStorage ——
   * 环境快照只该有一个事实源，否则切了环境这里还念旧名字。
   */
  const envState = useEnv();
  const envSite = currentSiteOf(envState);
  /** 当前站点名；没选环境时是空串 */
  const currentSiteName = envSite ? toSiteEnv(envSite).name : '';

  /**
   * 「绑定环境」留空时的说明：说出此刻解析到谁，而不是干巴巴一句「跟随当前环境」。
   *
   * 只认 siteId 这一个字段：其它关联字段留空就是真的没填，没有「跟随」语义，
   * 照旧用各自字段自带的 placeholder（见 renderValue 的空值分支）。
   */
  const envFollowHint = (f: any): string =>
    f && f.key === 'siteId' ? '跟随当前环境（' + (currentSiteName || '还没选环境') + '）' : '';

  /** 单行灰字 + 悬停看全文（站点名太长时按 .ellipsis 截断，不把整行撑开） */
  const mutedEllipsis = (text: string) => (
    <span className="muted ellipsis" title={text}>
      {text}
    </span>
  );

  /**
   * 「用这条接口生成代码」→ 代码生成页（S3 / 评审 §4.6）。
   *
   * 两步顺序不能反：先写交接槽、再切页。目标页是「挂载时 take」，
   * 反过来的话它挂载那一刻槽还是空的，用户看到的就是「跳过去了但什么都没选中」。
   * 交接槽自带 60s TTL（features/codegen/handoff.ts）：用户中途放弃、几分钟后再进
   * 代码生成页时，不会突然被一条早就不相关的接口改掉选择。
   *
   * apiId 统一 String()：库里 records.id 是整数、mock 里是字符串，而代码生成页的下拉
   * 值是字符串 —— 不统一就会出现「明明点了却匹配不到那条接口」。
   */
  const useForCodegen = () => {
    if (!record || !onNavigate) return;
    setCodegenHandoff({ apiId: String(record.id), apiName: String(record.title || '') });
    onNavigate({ type: 'tool', key: 'codegen' });
  };

  /**
   * 按当前格式复制整条。
   *
   * 三种格式的用途不同（用户反馈原来只有一种，粘出来是 JSON，不好读）：
   *   text → 给人看的（账号按「账号：xxx 密码：yyy」展开）
   *   json → 给程序/接口调试用（完整原始数据）
   *   curl → 只有接口记录有，直接粘终端能跑
   */
  const copyAsFormat = async () => {
    const d = record.data || {};
    if (copyFormat === 'json') {
      // P2-2：JSON 是完整原始数据（含密码明文）—— 复制出去同样走 secret=true 定时清空
      await copy(JSON.stringify(d, null, 2), true, 'JSON 已复制');
      return;
    }
    if (copyFormat === 'curl') {
      // 和列表页同一个口径：按当前环境拼完整地址再复制（拼不出来退回记录里的 url）
      // P2-2：cURL 含鉴权头 / 密钥，和 json / text 一样走 secret=true（剪贴板定时清空）
      await copy(buildCurl(record, envUrlOf(record)), true, 'cURL 已复制');
      return;
    }
    // P2-2：文本里账号密码 / 密钥已打码（recordToText 默认脱敏），
    // 剪贴板照样走 secret=true 定时清空 —— 和 json / curl 同一口径
    await copy(recordToText(record, conf, links), true, '整条已复制');
  };
  const recordId = record ? record.id : '';

  /*
   * v1.3.2：详情内容区的滚动位置对齐整像素。
   * 行高是「字号 × 倍数」算出来的（13 × 1.6 = 20.8），逐格滚时 scrollTop 会长期停在
   * 小数上、重绘时被四舍五入 —— 肉眼看到的就是偶尔「蹦一下」。见 src/scrollSnap.ts。
   */
  const scrollRef = usePixelScroll<HTMLDivElement>();
  const drawerBodyRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => attachNearestScroller(drawerBodyRef.current), [recordId]);

  /** 换成另一条记录（点别的行）＝ 上一轮校验结束：清目标 + 关浏览器，绝不自动开始下一条 */
  useEffect(() => {
    if (lastRecordId.current === recordId) return;
    lastRecordId.current = recordId;
    stopVerify();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recordId]);

  /**
   * 换记录 / 关闭详情：上一轮的发送结果与在途回包一并作废（重开同一条也是全新开始）。
   * recordId 变空（record 为 null → 详情关闭）同样触发这里 —— 关掉详情就清。
   */
  useEffect(() => {
    sendRoundRef.current += 1;
    sendGateRef.current = false;
    setSendBusy(false);
    setSendPhase('idle');
    setSendResult(null);
  }, [recordId]);

  /** 记录被清空（点空白处关抽屉 / 删除后 onDeleted）同样收尾 */
  useEffect(() => {
    if (record) return;
    stopVerify();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [record]);

  /** 详情整个卸载（切页面 / 关窗口）也把浏览器收掉 */
  useEffect(
    () => () => {
      if (!verifyRef.current) return;
      verifyRef.current = null;
      const fn = (api as any).sniffStop;
      if (typeof fn === 'function') Promise.resolve(fn()).catch(() => {});
    },
    []
  );

  /**
   * 打开详情时把浏览器选择与 localStorage 对齐。
   *
   * 这个组件在集合页里是常驻挂载的（record 为 null 时 early return），
   * useState 只跑一次 —— 用户可能刚在编辑表单里改过选择，这里要重新读一遍，
   * 否则详情页会拿旧选择去拉起浏览器。
   */
  const detailOpen = !!record;
  useEffect(() => {
    if (!detailOpen) return;
    setSniffBrowser(readSniffBrowser());
  }, [detailOpen, recordId]);

  useEffect(() => {
    loadOptions().then(setOpts).catch(() => {});
  }, []);

  /** 读这个接口挂的用例；顺带标出目录里已经找不到的（用例改名/删除），只做灰字，不报警 */
  const reloadLinks = async () => {
    if (!isApis || !recordId) return;
    try {
      const rows = (await api.linksForApi(recordId)) || [];
      setLinkRows(rows);
      try {
        const known = knownCaseKeys(await loadCaseIndex());
        setStaleIds(
          known ? rows.filter((r: any) => !known.has(caseKey(r.file_path, r.case_title))).map((r: any) => r.id) : []
        );
      } catch (e) {
        setStaleIds([]);
      }
    } catch (e) {
      /* 关联读不到不影响详情本体 */
    }
  };

  useEffect(() => {
    if (isApis && recordId) reloadLinks();
  }, [isApis, recordId]);

  /** 读最近执行：读不到就当没有，不影响详情本体 */
  useEffect(() => {
    let alive = true;
    if (!isApis || !recordId) {
      setRuns([]);
      return () => {
        alive = false;
      };
    }
    api
      .records('runs')
      .then((res: any) => {
        // records:list 回的是 { items, total, truncated }，recentForApi 要的是数组
        if (alive) setRuns(recentForApi(listItems(res), recordId, 3));
      })
      .catch(() => {
        if (alive) setRuns([]);
      });
    return () => {
      alive = false;
    };
    // runTick：在「发一次」里记入执行账本后自增，立刻重读最近执行
  }, [isApis, recordId, runTick]);

  const removeLink = async (row: any) => {
    try {
      await api.linkRemove(row.id);
      setLinkRows((prev) => prev.filter((r) => r.id !== row.id));
      setStaleIds((prev) => prev.filter((id) => id !== row.id));
    } catch (e: any) {
      toast('取消关联失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  const cleanStale = async () => {
    const ids = staleIds.slice();
    if (!ids.length) return;
    try {
      for (const id of ids) await api.linkRemove(id);
      setLinkRows((prev) => prev.filter((r) => ids.indexOf(r.id) < 0));
      setStaleIds([]);
      toast(`已清理 ${ids.length} 条失效关联`);
    } catch (e: any) {
      toast('清理失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

    /*
   * v1.1.1：挪到提前 return 之前。
   *
   * 原来这两个 useMemo 在 `if (!record) return null;` 之后，导致：
   *   record 为空 → 27 个 hook；record 有值 → 29 个 hook。
   * React 检测到 hooks 数量变化，直接抛 #310（所有资产的详情全炸）。
   *
   * 规则：**所有 hook 必须在任何提前 return 之前**。
   * 它们依赖的 data 也跟着上移 —— 空记录时 data = {}，过滤出来是空数组，安全。
   */
  const data = (record && record.data) || {};

  /** 「发一次」目标解析依赖的两个原始字段（基本类型，作 effect 依赖不会因对象换引用而空转） */
  const sendUrlRaw = String(data.url || '').trim();
  const sendSiteId = String(data.siteId || '').trim();

  /**
   * 解析「发一次」发往哪里（只读，不发请求）：
   *   1. data.url 已是 http(s)://… → 直接用；
   *   2. 否则用**绑定的站点环境**（data.siteId → api.record 取站点记录）的根地址
   *      `data.baseUrl || data.url` 拼相对路径（joinUrl 处理首尾斜杠）；
   *   3. 拼不出合法 http(s) 地址（没填 url / 没绑站点 / 站点没有根地址 / 不是 http）→
   *      ready:false + 一句人话原因（按钮置灰，悬停显示这句）。
   *
   * 只认记录自己绑定的站点（siteId）：没绑就是没绑，不偷偷拿右上角「当前环境」顶上 ——
   * 发错环境的代价比按钮灰着大得多。
   */
  useEffect(() => {
    let alive = true;
    const done = (next: { ready: boolean; url: string; reason: string }) => {
      if (alive) setSendTarget(next);
    };
    if (!isApis || !recordId) {
      done({ ready: false, url: '', reason: '只有接口记录才能发一次' });
      return () => {
        alive = false;
      };
    }
    if (!sendUrlRaw) {
      done({ ready: false, url: '', reason: '这条接口没有填 url，先点「编辑」补上再发' });
      return () => {
        alive = false;
      };
    }
    // 已经是完整 http(s) 地址：直接用（和绑没绑站点无关）
    if (/^https?:\/\//i.test(sendUrlRaw)) {
      try {
        const parsed = new URL(sendUrlRaw);
        if (parsed.hostname) done({ ready: true, url: sendUrlRaw, reason: '' });
        else done({ ready: false, url: '', reason: 'url 不是合法的 http(s) 地址（缺少主机名）：' + sendUrlRaw });
      } catch (e) {
        done({ ready: false, url: '', reason: 'url 不是合法的 http(s) 地址：' + sendUrlRaw });
      }
      return () => {
        alive = false;
      };
    }
    // 其它带协议头的地址（ftp:// / file:// / ws:// …）：不支持，也不拿站点去拼
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(sendUrlRaw)) {
      done({
        ready: false,
        url: '',
        reason: '只支持 http/https 地址，当前 url 是 ' + sendUrlRaw.split('://')[0] + ':// 开头'
      });
      return () => {
        alive = false;
      };
    }
    // 相对路径：必须绑定了站点环境
    if (!sendSiteId) {
      done({
        ready: false,
        url: '',
        reason: '这条接口没有绑定站点环境，拼不出完整地址 —— 先点「编辑」选绑定环境，或把 url 写成 http(s):// 开头的完整地址'
      });
      return () => {
        alive = false;
      };
    }
    done({ ready: false, url: '', reason: '正在读取绑定站点的根地址…' });
    const readSite = (api as any).record;
    if (typeof readSite !== 'function') {
      done({ ready: false, url: '', reason: '当前环境读不到站点记录，拼不出完整地址' });
      return () => {
        alive = false;
      };
    }
    Promise.resolve(readSite(sendSiteId))
      .then((site: any) => {
        if (!alive) return;
        if (!site || !site.data) {
          done({ ready: false, url: '', reason: '绑定的站点记录已经找不到了，拼不出完整地址 —— 重新选一个绑定环境' });
          return;
        }
        // 根地址口径：站点记录里手填的 baseUrl 优先，其次站点自己的 url
        const base = String(site.data.baseUrl || '').trim() || String(site.data.url || '').trim();
        if (!base) {
          done({
            ready: false,
            url: '',
            reason: '绑定的站点「' + String(site.title || site.data.name || '') + '」没有填根地址（baseUrl / url 都为空）'
          });
          return;
        }
        if (!/^https?:\/\//i.test(base)) {
          done({ ready: false, url: '', reason: '绑定的站点根地址不是 http(s) 地址：' + base });
          return;
        }
        const full = joinUrl(base, sendUrlRaw);
        let okUrl = '';
        try {
          const u = new URL(full);
          if ((u.protocol === 'http:' || u.protocol === 'https:') && u.hostname) okUrl = full;
        } catch (e) {
          okUrl = '';
        }
        if (!okUrl) {
          done({ ready: false, url: '', reason: '站点根地址 + 接口路径拼不出合法的 http(s) 地址：' + full });
          return;
        }
        done({ ready: true, url: okUrl, reason: '' });
      })
      .catch((e: any) => {
        done({ ready: false, url: '', reason: '读取绑定的站点失败：' + (e && e.message ? e.message : e) });
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isApis, recordId, sendUrlRaw, sendSiteId]);

/**
   * 详情里真正要显示的那批字段（三过滤：hideInDetail / onlyFor / hideEmpty）。
   * 平铺模式和分区模式共用这一份过滤口径，避免两处各判一次。
   */
  const visibleDetailFields = useMemo(
    () =>
      conf.fields
        .filter((f: any) => !f.hideInDetail)
        .filter((f: any) => matchOnlyFor(f, data.kind))
        .filter((f: any) => {
          if (f.type === 'metrics') return true;
          return !(f.hideEmpty && (data[f.key] === undefined || data[f.key] === null || data[f.key] === ''));
        }),
    [conf, data]
  );

  /**
   * 窗口模式的分区定义。
   *
   * 优先读集合配置 `conf.detailSections`（形如 [{ title, keys }]）——
   * 分区是「这个集合长什么样」的一部分，跟字段定义放一起最合适。
   * 没配就用一个兜底：单分区、标题为空（退化成原来的平铺观感，只是带一层容器）。
   *
   * 没被任何分区点名、又确实要显示的字段，归进最后一个「其它」分区，保证不丢字段。
   */
  const detailSections = useMemo(() => {
    const configured: { title: string; keys: string[] }[] = Array.isArray(conf.detailSections)
      ? conf.detailSections
      : [];
    if (!configured.length) return [{ title: '', keys: visibleDetailFields.map((f: any) => f.key) }];

    const assigned = new Set<string>();
    const sections = configured.map((s: any) => {
      const keys: string[] = Array.isArray(s.keys) ? s.keys.filter((k: any) => typeof k === 'string') : [];
      keys.forEach((k) => assigned.add(k));
      return { title: String(s.title || ''), keys };
    });
    // 兜底：还有没被分区的可见字段（未来集合加了字段、忘了写进分区）也照常显示
    const rest = visibleDetailFields.map((f: any) => f.key).filter((k) => !assigned.has(k));
    if (rest.length) sections.push({ title: '其它', keys: rest });
    return sections.filter((s) => s.keys.length);
  }, [conf, visibleDetailFields]);

  if (!record) return null;
  
  // 关联字段：把 id 换成「名称 · 环境」；目标记录被删了就给个明确提示，别露 id
  const links: Record<string, string> = { ...linkMap };
  for (const f of conf.fields) {
    if (f.type !== 'link') continue;
    const id = data[f.key];
    if (id && !links[id]) links[id] = '（关联记录已删除）';
  }

  const copy = async (text: string, secret = false, label = '已复制') => {
    if (!text) {
      toast('没有内容可复制', 'warning');
      return;
    }
    // 走 IPC，preload 缺失 / 剪贴板被占用时会 reject：裸 await 会变成 unhandled rejection，
    // 而后面那句 toast 照样报「已复制」—— 剪贴板空着，提示说复制好了
    try {
      const receipt = await api.copy(String(text), secret);
      toast(secret ? clipboardHint(label, receipt) : label);
    } catch (e: any) {
      toast('复制失败：' + (e && e.message ? e.message : e), 'error');
      return;
    }
  };

  /**
   * 点「发一次」：手动、一次一条。不自动重发、不批量；只有这一处会调 api.sendApi。
   * 发出去的是已经解析好的 { method, url, headers, body }（见 buildApiSendPayload）。
   * 结果只放在内存 state 里；成功/失败都不写记录、不落任何磁盘日志。
   */
  const sendOnce = async () => {
    if (sendGateRef.current) return;
    if (!sendTarget.ready || !sendTarget.url) {
      toast(sendTarget.reason || '拼不出可发送的地址', 'warning');
      return;
    }
    sendGateRef.current = true;
    sendRoundRef.current += 1;
    const round = sendRoundRef.current;
    setSendBusy(true);
    setSendPhase('sending');
    setSendResult(null);
    const spec = buildApiSendPayload(data, sendTarget.url);
    try {
      const fn = (api as any).sendApi;
      if (typeof fn !== 'function') throw new Error('当前环境没有 api.sendApi（主进程不支持发请求）');
      const raw = await fn(spec);
      if (round !== sendRoundRef.current) return; // 过期回包：已切记录 / 关详情 / 又发了新的一次
      const view = normalizeSendResult(raw);
      // 预览桩可能不回 method / url：用本次实际发出去的补上，请求行才完整
      if (!view.method) view.method = spec.method;
      if (!view.url) view.url = spec.url;
      setSendResult(view);
      setSendPhase('settled');
    } catch (e: any) {
      if (round !== sendRoundRef.current) return;
      const view = normalizeSendResult({
        ok: false,
        code: 'NETWORK',
        message: '发送失败：' + (e && e.message ? e.message : e)
      });
      view.method = spec.method;
      view.url = spec.url;
      setSendResult(view);
      setSendPhase('settled');
    } finally {
      if (round === sendRoundRef.current) {
        sendGateRef.current = false;
        setSendBusy(false);
      }
    }
  };

  /**
   * 回填为响应示例：只有面板里点了 Popconfirm 的「确认回填」才走到这里。
   *   · data 用 record 当前最新数据整包展开（不丢字段），旧示例原文先存进 respExamplePrev；
   *   · tags / favorite 一并带上 —— records:save 更新时缺省会按空数组 / false 处理，不带就把它们清掉了；
   *   · 保存成功 → onRecordUpdated?.(saved)（父页写回 detail 并刷新列表）+ toast；失败 toast 错误。
   */
  const backfillResponseExample = async (pretty: string): Promise<boolean> => {
    if (!record || !recordId || !isApis) return false;
    const curData = record.data || {};
    const prevRaw = curData.respExample === undefined || curData.respExample === null ? '' : String(curData.respExample);
    if (prevRaw === pretty) {
      toast('记录里的响应示例已经是这份内容了');
      return false;
    }
    try {
      const saved: any = await api.saveRecord({
        collection: 'apis',
        id: recordId,
        data: { ...curData, respExample: pretty, respExamplePrev: prevRaw },
        tags: Array.isArray(record.tags) ? record.tags : [],
        favorite: !!record.favorite
      });
      if (!saved || !saved.id) throw new Error('保存没有返回记录');
      onRecordUpdated?.(saved);
      toast('已回填为响应示例（旧示例原文存进 respExamplePrev）');
      return true;
    } catch (e: any) {
      toast('回填为响应示例失败：' + (e && e.message ? e.message : e), 'error');
      return false;
    }
  };

  /**
   * 记入执行账本：只有面板里的小 Modal 点了「记入」才调（不自动记账）。
   * 新增一条 runs 记录：kind 固定 api、apiRef 指向当前接口；结果/标题/场景由用户在 Modal 里确认或改。
   */
  const logRunFromSend = async (draft: RunLedgerDraft) => {
    if (!recordId) throw new Error('当前没有接口记录可关联');
    const runData: any = {
      name: draft.name,
      kind: 'api',
      result: draft.result,
      apiRef: recordId,
      scene: draft.scene,
      ranAt: Date.now()
    };
    if (draft.conditions) runData.conditions = draft.conditions;
    if (draft.conclusion) runData.conclusion = draft.conclusion;
    const saved: any = await api.saveRecord({ collection: 'runs', data: runData });
    if (!saved || !saved.id) throw new Error('保存没有返回记录');
    // 「最近执行」立刻重读：新记的这一笔马上出现在详情里
    setRunTick((n) => n + 1);
    return saved;
  };

  /**
   * 打开站点；浏览器不允许程序填表，那就顺手把密码放剪贴板。
   *
   * 关键：**先看 api.openUrl 的返回值再决定要不要碰剪贴板**。
   * 主进程 shell:open 只放行 http/https，其它（file:// / javascript:）直接回 false，
   * 浏览器根本没起来。旧实现丢了回包，于是「已用浏览器打开，密码已复制」是双重谎报：
   * 页面没开、密码却被写进了剪贴板（下一条复制就把它顶掉，用户还不知道密码去哪了）。
   *
   * 判定用 `=== false`（不是 `!res`）：mock / 旧主进程回 undefined，那是没回话，不是拒绝。
   */
  const openInBrowser = async () => {
    const url = String(data.url || '').trim();
    if (!url) {
      toast('这条记录没有填地址', 'warning');
      return;
    }
    try {
      const res = await api.openUrl(url);
      if (res === false) {
        const shown = url.length > 60 ? url.slice(0, 60) + '…' : url;
        toast(`没打开：「${shown}」不是 http/https 网页地址 —— 程序只允许用浏览器打开网页`, 'warning');
        return;
      }
    } catch (e: any) {
      toast('打开失败：' + (e && e.message ? e.message : e), 'error');
      return;
    }

    try {
      const s = await api.settings();
      if (data.password && (!s || s.openCopyPassword !== false)) {
        try {
          const receipt = await api.copy(String(data.password), true);
          toast(clipboardHint('已用浏览器打开，密码已复制', receipt) + ' —— 切过去 Ctrl+V');
        } catch (e: any) {
          // 页面开了、密码没写上：说清是哪一半失败，别让人以为密码已经在剪贴板里
          toast('已用浏览器打开，但密码没复制成功：' + (e && e.message ? e.message : e), 'warning');
          return;
        }
        return;
      }
    } catch (e) {
      /* 忽略设置读取失败 */
    }
    toast('已用浏览器打开');
  };

  /**
   * 只打开、不碰剪贴板的外部入口（url 字段的链接、执行记录里的报告图标）。
   *
   * 为什么单独一个：这两处以前写的是 `onClick={() => api.openUrl(x)}` —— 直接把 promise
   * 丢给 React，catch 都没有。主进程拒绝（非 http/https）会回 false，没人看；
   * IPC 抛错就是一条 unhandled rejection，界面上什么都不说。
   */
  const openExternal = async (target: any) => {
    const u = String(target || '').trim();
    if (!u) {
      toast('这个地址是空的', 'warning');
      return;
    }
    try {
      const res = await api.openUrl(u);
      if (res === false) {
        const shown = u.length > 60 ? u.slice(0, 60) + '…' : u;
        toast(`没打开：「${shown}」不是 http/https 网页地址 —— 程序只允许用浏览器打开网页`, 'warning');
      }
    } catch (e: any) {
      toast('打开失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  /**
   * 点元素行末的 ▶：只读地拉起实时校验（本机浏览器高亮这一行）。
   *
   * 每点一次 nonce +1：这是**用户刚刚点了**的唯一凭据，
   * 子组件只在「这个 nonce 还没启动过」时才发 sniff:start（bugB）。
   * 详情页不进入编辑：不写回 elements、不保存记录，换个位置只看事实。
   */
  const startVerify = (el: PageElement) => {
    const name = String(el.name || '').trim();
    const selector = String(el.selector || '').trim();
    if (!name || !selector) {
      toast('这一行还没填元素名称或定位值，先补上再校验', 'warning');
      return;
    }
    const url = String(data.url || '').trim();
    if (!url) {
      toast('这条记录还没有页面地址（url），先填上再校验', 'warning');
      return;
    }
    verifySeq.current += 1;
    const next = { target: { name, mode: normalizeMode(el.mode), selector }, nonce: verifySeq.current };
    verifyRef.current = next;
    setVerify(next);
  };

  /** 切换浏览器：写 localStorage + 更新面板受控值；下一次 start / highlight / reopen 生效 */
  const changeSniffBrowser = (b: SniffBrowser) => {
    writeSniffBrowser(b);
    setSniffBrowser(b);
  };

  /** 删除 = 移入回收站（软删除）：说清楚「还能找回」，别让人以为数据没了 */
  const remove = async () => {
    setDeleting(true);
    try {
      await api.removeRecord(record.id);
      toast('已移入回收站');
      onDeleted();
    } catch (e: any) {
      toast('移入回收站失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setDeleting(false);
    }
  };

  /**
   * 「步骤」字段的只读小表（# | 步骤 | 预期结果）—— 给缺陷台账这类集合用（v1.16.0）。
   * 只读展示：不改数据、不保存；空行已在 normalizeSteps 里过滤；单元格无值显示「—」。
   * 用原生 table + .jmx-table 样式（和元素定位器那张表同一套），不引 antd Table。
   */
  const renderStepsTable = (rows: StepRow[]) => (
    <table className="jmx-table elements-table steps-table" style={{ tableLayout: 'fixed' }}>
      <thead>
        <tr>
          <th className="steps-col-no">#</th>
          <th className="steps-col-step">步骤</th>
          <th className="steps-col-expect">预期结果</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i}>
            <td className="muted steps-no">{i + 1}</td>
            <td style={{ wordBreak: 'break-word' }}>{r.step || <span className="muted">—</span>}</td>
            <td style={{ wordBreak: 'break-word' }}>{r.expect || <span className="muted">—</span>}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  /** 行内版本（字段值区域里用）：没有可展示的步骤就给一个「—」 */
  const renderSteps = (raw: any) => {
    const rows = normalizeSteps(raw);
    if (!rows.length) return <span className="muted">—</span>;
    return renderStepsTable(rows);
  };

  /** 整行版本：标签 + 步数 + 表格撑满整行（小表塞进 74px 标签右侧会挤成一条） */
  const renderStepsField = (f: any, raw: any) => {
    const rows = normalizeSteps(raw);
    return (
      <div className="field-row" key={f.key} style={{ display: 'block' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: rows.length ? 6 : 0 }}>
          <span className="field-label" style={{ flex: 'none', paddingTop: 0 }}>
            {f.label}
            {rows.length ? `（${rows.length} 步）` : ''}
          </span>
        </div>
        {rows.length ? renderStepsTable(rows) : <span className="muted">—</span>}
      </div>
    );
  };

  const renderValue = (f: any) => {
    const raw = data[f.key];

    /*
     * 根地址（v0.81.x）：`baseUrl` 留空**不再是「没填」**，而是「从 url 的域名自动派生」。
     *
     * 新契约在 shared/envResolve.js：手填的 baseUrl 优先，留空就取 url 的 origin，
     * `siteBaseUrlSourceOf` 告诉我们这个值是人填的还是派生出来的。
     * 所以这里必须**走在下面那条空值判断之前** —— 走后面的话 raw 为空会先被打成
     * 破折号，派生逻辑永远轮不到。
     *
     * 派生只读不写：不改 data.baseUrl，否则「自动」就变成「自定义」，
     * 用户之后改地址时根地址不会跟着变。
     */
    if (isSite && f.key === 'baseUrl') {
      const source = siteBaseUrlSourceOf(record);
      if (source === 'none') return <span className="muted">—</span>;
      const shown = siteBaseUrlOf(record);
      return (
        <Space size={4}>
          <a onClick={() => openExternal(shown)}>{shown}</a>
          {/* 「自动」是醒目的灰标而不是普通文字：用户得知道这不是他填的值 */}
          {source === 'auto' ? (
            <Tooltip title="没填根地址，这是从「地址」的域名自动带出来的；填了根地址就以你填的为准">
              <Tag bordered={false} className="muted" style={{ marginInlineEnd: 0 }}>
                自动
              </Tag>
            </Tooltip>
          ) : null}
        </Space>
      );
    }

    if (raw === undefined || raw === null || raw === '') {
      // 「我的备注」是整个镜像模块最值钱的字段，空着就给一句灰字指路（不是警告）
      if (f.key === 'myNote') {
        return <span className="muted">还没写 —— 点「编辑」在「我的备注」里填，同步永不覆盖</span>;
      }
      /*
       * 关联类字段空着不是「缺数据」，而是「留空有含义」（v0.81.2）。
       * 「绑定环境」留空 = 跟随当前环境，显示一个破折号等于让人去猜；
       * 所以有 placeholder 就用它当说明 —— 那句本来就是写给用户看的。
       *
       * v0.81.x：「跟随当前环境」还不够具体，用户还得抬头看页头切到哪套了 ——
       * 这里换成「跟随当前环境（生产站）」，把此刻解析到的站点名直接说出来。
       * 只有「绑定环境」(siteId) 有这个语义，别的关联字段照旧用它自己的 placeholder。
       */
      if (f.type === 'link' && f.placeholder) {
        const follow = envFollowHint(f);
        if (follow) return mutedEllipsis(follow);
        return <span className="muted">{String(f.placeholder)}</span>;
      }
      return <span className="muted">—</span>;
    }

    switch (f.type) {
      case 'secret':
        return (
          <Space size={2}>
            <span className="mono">{showSecret[f.key] ? raw : '••••••••'}</span>
            {/*
              图标按钮没有文字子节点，读屏只会念「按钮」。名字要说清**点下去发生什么**，
              而且眼睛图标是二态的：不带上当前状态，用户不知道点完是显示还是隐藏。
              字段名也带上 —— 详情里可能有好几个密码类字段，光「显示明文」分不清是哪个。
            */}
            <Button
              type="text"
              size="small"
              icon={showSecret[f.key] ? <EyeInvisibleOutlined /> : <EyeOutlined />}
              aria-label={(showSecret[f.key] ? '隐藏' : '显示') + '「' + (f.label || '该字段') + '」明文'}
              onClick={() => setShowSecret((prev) => ({ ...prev, [f.key]: !prev[f.key] }))}
            />
            {/* 复制的是敏感值：读屏名字说明到期规则由设置决定，具体秒数看主进程回执的提示 */}
            <Button
              type="text"
              size="small"
              icon={<CopyOutlined />}
              aria-label={'复制「' + (f.label || '该字段') + '」到剪贴板（敏感内容，自动清空按设置）'}
              onClick={() => copy(raw, true, '已复制')}
            />
          </Space>
        );
      case 'select': {
        // 旧多选数据兜底（如 sites.env）：只认第一个非空值，空数组显示破折号
        const val = Array.isArray(raw)
          ? raw.find((x: any) => x !== undefined && x !== null && String(x).trim() !== '')
          : raw;
        if (val === undefined || val === null || val === '') return <span className="muted">—</span>;
        const opt = fieldOptions(f, opts).find((o: any) => o.value === val);
        return <Tag color={opt ? opt.color : 'default'}>{opt ? opt.label : String(val)}</Tag>;
      }
      case 'multiselect': {
        const arr = asArray(raw);
        if (!arr.length) return <span className="muted">—</span>;
        return (
          <span className="multi-cell">
            {arr.map((v) => {
              const opt = fieldOptions(f, opts).find((o: any) => o.value === v);
              return (
                <Tag key={v} color={opt && opt.color ? opt.color : 'default'}>
                  {opt ? opt.label || v : v}
                </Tag>
              );
            })}
          </span>
        );
      }
      case 'link': {
        /*
         * 空值先判（v0.81.2）：以前 raw 为空会掉进下面的「已删除」分支，
         * 可「没绑环境」跟「绑的那个环境被删了」是两件完全不同的事 ——
         * 前者是常态（跟随当前环境），后者才该报警。
         * 有 placeholder 就当说明用（「留空 = 跟随当前环境」），没有就退回破折号。
         */
        const id = raw === undefined || raw === null ? '' : String(raw).trim();
        if (!id) {
          // 空白串（只剩空格）也按「没填」处理；提示跟上面那条空值分支保持同一句
          const follow = envFollowHint(f);
          if (follow) return mutedEllipsis(follow);
          return <span className="muted">{f.placeholder ? String(f.placeholder) : '—'}</span>;
        }
        return links[id] ? <span>{links[id]}</span> : <span className="muted">（关联记录已删除）</span>;
      }
      case 'url':
        return (
          <Space size={2}>
            {/* 打开失败要有反馈：非 http/https 地址主进程会拒，别再吃掉返回值 */}
            <a onClick={() => openExternal(raw)}>{raw}</a>
            {/* 旁边就是个链接，图标按钮读成「按钮」的话根本不知道复制的是什么，名字里点明是地址 */}
            <Button
              type="text"
              size="small"
              icon={<CopyOutlined />}
              aria-label="复制这个地址"
              onClick={() => copy(raw, false, '地址已复制')}
            />
          </Space>
        );
      case 'markdown':
        // 解析在 MarkdownBlock 内部按 text 记忆一次就够（原来每次渲染重解析，见 F12）
        return <MarkdownBlock text={String(raw)} />;
      case 'datetime':
        return <span className="muted">{fmtTime(Number(raw), true)}</span>;
      case 'change': {
        // 上次同步的结构变化（参数 / 请求体 / 响应体），描述文案改了不算
        let parsed: any = null;
        try {
          parsed = JSON.parse(String(raw));
        } catch (e) {
          parsed = null;
        }
        if (!parsed || !Array.isArray(parsed.changes) || !parsed.changes.length) return <span className="muted">—</span>;
        return (
          <div className="change-block">
            <div className="change-tags">
              {parsed.changes.map((c: any) => (
                <Tag key={c.kind + (c.detail || '')} bordered={false} className="change-tag" title={c.detail || ''}>
                  {c.label}
                </Tag>
              ))}
            </div>
            {parsed.at ? <span className="muted change-at">{fmtTime(Number(parsed.at), true)}</span> : null}
          </div>
        );
      }
      case 'code':
        // headers / body / paramTable / respExample 提供「表格 / JSON」切换
        if (['headers', 'body', 'paramTable', 'respExample'].includes(f.key)) {
          /*
           * maxHeight='none'：详情外层已经有一个滚动条，内部再截一刀就是「右侧两条滚动条」。
           * collapseAt：关掉限高之后，几十行的 JSON 会整段铺开（2026-12-14 用户反馈
           * 「95 行 JSON 全展开了」），所以把「折叠」从按高度截换成按行折 ——
           * 只渲染前 DETAIL_COLLAPSE_AT 行 + 「展开全部」，仍然只有一条滚动条。
           */
          return (
            <JsonTableToggle
              fieldKey={f.key}
              raw={String(raw)}
              maxHeight="none"
              collapseAt={DETAIL_COLLAPSE_AT}
            />
          );
        }
        /*
         * 请求 / 响应 Schema 这类纯代码字段：同样不内部滚动，交给详情外层。
         * 用 CodeBlock 而不是裸 <pre>，是为了顺带拿到「复制 + 语言徽标 + 400 行折叠」——
         * 但 400 行对详情页太宽松（整段不到 400 行的 schema 等于全铺开），
         * 所以这里也按 DETAIL_COLLAPSE_AT 折。
         */
        return <CodeBlock code={String(raw)} maxHeight="none" collapseAt={DETAIL_COLLAPSE_AT} />;
      case 'accounts':
        /**
         * v0.73.4 修 bug：详情页的账号列表永远显示「—」。
         *
         * `data.accounts` 在库里是**数组**（迁移 v5 写进去的形态），而
         * `AccountsEditor` 只认 JSON 字符串。原来这里直接 `String(raw)`，
         * 数组会变成 `"[object Object],[object Object]"` → parseAccounts 解析失败
         * → 返回空数组 → 界面显示「—」。
         *
         * 编辑页（RecordForm）早就做了这层转换（见它 init 里的 accounts 分支），
         * 详情页漏了 —— 典型的「同一类问题只修一处」。
         */
        return (
          <AccountsEditor
            value={typeof raw === 'string' ? raw : JSON.stringify(Array.isArray(raw) ? raw : [])}
            onChange={() => {}}
            readOnly
          />
        );
      case 'scene':
        return <ScenePicker value={String(raw)} onChange={() => {}} readOnly />;
      case 'metrics':
        return <MetricsTable data={data} />;
      // 步骤字段（缺陷台账）：只读小表；无值 / 全是空行 → 「—」
      case 'steps':
        return renderSteps(raw);
      case 'vars':
        return <VarsEditor value={String(raw)} onChange={() => {}} readOnly />;
      /*
        环境变量（v0.81.0）：和 vars 分开渲染 —— 密钥要打码，
        值可以留空，硬塞进 SQL 变量表会让人以为那是占位符说明。
      */
      case ENV_VARS_FIELD:
        return <EnvVarsView value={raw} />;
      case 'textarea':
        return <div className="multiline">{String(raw)}</div>;
      default:
        // 标了 copyable 的普通字段（如「账号」）给个和密码同款的复制按钮
        return f.copyable ? (
          <Space size={2}>
            <span>{String(raw)}</span>
            {/* 名字取字段名，跟复制成功后的提示语（`${f.label}已复制`）对齐，听到的和看到的是一回事 */}
            <Button
              type="text"
              size="small"
              icon={<CopyOutlined />}
              aria-label={'复制「' + (f.label || '这个字段') + '」'}
              onClick={() => copy(String(raw), false, `${f.label}已复制`)}
            />
          </Space>
        ) : (
          <span>{String(raw)}</span>
        );
    }
  };

  /**
   * 「元素定位器」字段：只读的 3 列表格（名称 / 定位值 / 说明）。
   *
   * 原来走 default 分支的 `String(raw)`，把整个 JSON 数组甩成一行：
   * `[{"name":"usernameInput","selector":"#username","desc":"用户名输入框"},…]`
   * 名字和定位值挤在一起，对不上号。现在按元素一行渲染。
   *
   * 用原生 table + 已有的 .jmx-table 样式，不上 antd Table：
   *   抽屉只有 560px，antd Table 自带的边框 / 分页 / 空态插图在这里纯属占地方；
   *   而且 .field-value 是 pre-wrap（会把单元格的空白撑开），原生 table 更好控。
   */
  const renderElements = (f: any, raw: any) => {
    // 复用 PageElementsEditor 的 parseElements：JSON 数组 / 老的「name = selector」多行文本都认
    const rows = parseElements(raw);

    /**
     * 一个元素 → 它对应的定位语句（v0.71）。
     *
     * 复用 shared/locatorModes 的 previewLocatorCode —— 和编辑页的悬停预览、
     * 以及代码生成器**同一个函数**，三处不会漂移。
     * 语言按表级开关（copyLang），只出定位器本身、不带变量名：
     * 用户明确说过带变量名容易和代码里已有的冲突，贴过去还得手改。
     */
    const locatorCodeOf = (el: any): string => {
      const sel = String((el && el.selector) || '').trim();
      if (!sel) return '';
      try {
        return previewLocatorCode(String((el && el.mode) || 'css'), sel, copyLang) || '';
      } catch (e) {
        return '';
      }
    };

    const head = (
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: rows.length ? 6 : 0 }}>
        <span className="field-label" style={{ flex: 'none', paddingTop: 0 }}>
          {f.label}
          {rows.length ? `（${rows.length} 个）` : ''}
        </span>
        <span style={{ flex: 1 }} />
        {/*
          v0.71：单个元素定位语句的「复制语言」。
          一次浏览里语言不会变，所以放在表级（每行再塞下拉会把 520px 的表格挤爆）。
          标题写清楚它影响的是「行末那个复制图标」。

          注意底色用的是 `--primary-soft`（U3）：`--primary-bg` 这个变量全项目
          根本没人注入（App.tsx 的 useSkin 只设 --primary / --primary-text / --primary-soft），
          原来那两处 `var(--primary-bg, #efedff)` 一直在吃写死的紫色 fallback ——
          切到蓝 / 绿 / 红主题时，这个切换钮永远还是紫的。
        */}
        {rows.length ? (
          <span
            style={{ display: 'inline-flex', alignItems: 'center', gap: 2, fontSize: 11, color: 'var(--text-3)' }}
            title="行末复制图标输出哪种语言的定位语句"
          >
            <button
              type="button"
              aria-pressed={copyLang === 'java'}
              onClick={() => setCopyLang('java')}
              style={{
                border: 'none',
                background: copyLang === 'java' ? 'var(--primary-soft)' : 'transparent',
                color: copyLang === 'java' ? 'var(--primary-text, #5b4dd6)' : 'var(--text-3)',
                borderRadius: 4,
                padding: '1px 6px',
                fontSize: 11,
                cursor: 'pointer'
              }}
            >
              Java
            </button>
            <button
              type="button"
              aria-pressed={copyLang === 'python'}
              onClick={() => setCopyLang('python')}
              style={{
                border: 'none',
                background: copyLang === 'python' ? 'var(--primary-soft)' : 'transparent',
                color: copyLang === 'python' ? 'var(--primary-text, #5b4dd6)' : 'var(--text-3)',
                borderRadius: 4,
                padding: '1px 6px',
                fontSize: 11,
                cursor: 'pointer'
              }}
            >
              Python
            </button>
          </span>
        ) : null}
        {/* 表格上方的复制：复制的是可粘贴的纯文本（制表符分隔），不是 markdown 表格 */}
        {rows.length ? (
          <Button
            type="text"
            size="small"
            icon={<CopyOutlined />}
            title="复制成可直接粘贴的文本（制表符分隔）"
            onClick={() => copy(elementsToText(raw), false, '元素定位器已复制')}
          >
            复制
          </Button>
        ) : null}
      </div>
    );

    // 没有元素时只给一个「无」，不渲染空表格（用户明确要求）
    if (!rows.length) {
      return (
        <div className="field-row" key={f.key} style={{ display: 'block' }}>
          {head}
          <span className="muted">无</span>
        </div>
      );
    }

    return (
      <div className="field-row" key={f.key} style={{ display: 'block' }}>
        {head}
        <table className="jmx-table elements-table" style={{ tableLayout: 'fixed' }}>
          <thead>
            <tr>
              <th style={{ width: '32%' }}>名称</th>
              <th style={{ width: '40%' }}>定位值</th>
              <th>说明</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((el, i) => {
              const tag = elementModeTag(el.mode);
              return (
                <tr key={i}>
                  <td className="mono" style={{ wordBreak: 'break-all' }}>
                    {String(el.name || '').trim() || <span className="muted">-</span>}
                  </td>
                  <td className="mono" style={{ wordBreak: 'break-all' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                      <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-all' }}>
                        {/* 语义化定位（mode ≠ css）给个小标签，一眼看出不是 CSS 选择器 */}
                        {tag ? (
                          <Tag bordered={false} color="blue" style={{ marginInlineEnd: 4, fontSize: 11 }} title="语义化定位（不是 CSS 选择器）">
                            {tag}
                          </Tag>
                        ) : null}
                        {String(el.selector || '').trim() || <span className="muted">-</span>}
                      </span>
                      {/*
                        v0.71：复制这一行的**定位语句**（不是原始选择器）。
                        用户反馈：以前要复制单个元素的定位语句，得先进编辑页 hover 预览再划选，
                        多一步且 tooltip 会消失 —— 这里给一键复制。
                        图标本身 hover 时用 tooltip 显示「将复制什么」，省掉一个独立的预览区。
                      */}
                      {String(el.selector || '').trim() ? (
                        <Tooltip
                          placement="left"
                          mouseEnterDelay={0.25}
                          overlayStyle={{ maxWidth: 420 }}
                          title={
                            <div style={{ lineHeight: 1.6 }}>
                              <div style={{ fontSize: 11, opacity: 0.8, marginBottom: 2 }}>将复制这一段：</div>
                              <code className="mono" style={{ fontSize: 11.5, wordBreak: 'break-all', whiteSpace: 'pre-wrap' }}>
                                {locatorCodeOf(el) || '（这条定位值生成不出代码）'}
                              </code>
                            </div>
                          }
                        >
                          <Button
                            type="text"
                            size="small"
                            icon={<CopyOutlined />}
                            aria-label="复制定位语句"
                            disabled={!locatorCodeOf(el)}
                            onClick={(e) => {
                              e.stopPropagation();
                              const code = locatorCodeOf(el);
                              if (code) copy(code, false, '定位语句已复制');
                            }}
                            style={{ flex: 'none', paddingInline: 2 }}
                          />
                        </Tooltip>
                      ) : null}
                    </div>
                  </td>
                  <td style={{ wordBreak: 'break-all' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                      <span style={{ flex: 1 }}>{String(el.desc || '').trim() || <span className="muted">-</span>}</span>
                      {/*
                        行末的 ▶：只读的实时校验入口（浏览器高亮这一行）。
                        动作不进编辑表单，也不改 elements —— 详情页只负责「点验」。
                      */}
                      <Button
                        type="text"
                        size="small"
                        icon={<CaretRightOutlined />}
                        aria-label="实时校验这一行"
                        title="实时校验：用本机浏览器高亮这一行的元素（只读，不改数据）"
                        disabled={!String(el.selector || '').trim()}
                        onClick={(e) => {
                          e.stopPropagation();
                          startVerify(el);
                        }}
                        style={{ flex: 'none', paddingInline: 2 }}
                      />
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  };

  /*
    上线结论（v0.83）：runs 上多一个三态判断，和 result（这次跑得怎么样）是两件事。
    未判定 → null，详情里这一行整个不画 —— 画个灰 Tag「未判定」会让人以为「有人判过了」。
  */
  const verdict = verdictOf(data);

  /**
   * 渲染一个字段的整行（左标签右值 / 元素表 / 指标表）。
   *
   * 从原来的 `.map` 回调里原样抽出来 —— 窗口模式要按**分区**重排字段，
   * 抽屉 / 分栏模式要按原顺序平铺，两份都调这一个函数，不会出现「改了一处漏一处」。
   * 特殊分支（断言建议挂 respExample 下面、上线结论 Tag 挂 conclusion 上面）也一起带上。
   */
  const renderFieldRow = (f: any): React.ReactNode => {
    // 元素定位器自己撑满整行（3 列表格塞进 74px 标签右边会挤成一条），其余的照常左标签右值
    const row =
      f.type === 'elements' ? (
        renderElements(f, data[f.key])
      ) : f.type === 'steps' ? (
        renderStepsField(f, data[f.key])
      ) : (
        <div className="field-row" key={f.key}>
          <div className="field-label">{f.label}</div>
          <div className="field-value">{renderValue(f)}</div>
        </div>
      );
    /*
      断言建议（阶段 3）挂在「响应示例」这一行**正下面**（v0.86.0）。
      面板自己判「AI 配没配」（canCall 为假整块消失），这里不重复判一次。
    */
    if (f.key === 'respExample' && isApis) {
      return (
        <React.Fragment key={'assert-after-' + f.key}>
          {row}
          <AiAssertionPanel collection="apis" recordId={recordId} recordTitle={record.title} onNavigate={onNavigate} />
        </React.Fragment>
      );
    }
    /*
      三态 Tag 挂在「结论」这一行**上面**：结论是散记，能不能发是硬判断，挨着读才顺。
      verdict 为 null（未判定）时原样返回，不插空行。
    */
    if (f.key !== 'conclusion' || !verdict) return row;
    return (
      <React.Fragment key={'verdict-before-' + f.key}>
        <div className="field-row" key="verdict">
          <div className="field-label">上线结论</div>
          <div className="field-value">
            <Tag color={verdict.tone}>{verdict.label}</Tag>
          </div>
        </div>
        {row}
      </React.Fragment>
    );
  };

  
  /** 一个分区里的字段行（按该分区声明的 key 顺序，保留集合里原有的字段顺序） */
  const renderSection = (section: { title: string; keys: string[] }) => {
    const fieldByKey = new Map(visibleDetailFields.map((f: any) => [f.key, f] as [string, any]));
    const rows = section.keys
      .map((k) => fieldByKey.get(k))
      .filter((f): f is any => !!f)
      .map((f) => renderFieldRow(f));
    if (!rows.length) return null;
    return (
      <section className="detail-section" key={section.title || '__default'}>
        {section.title ? <div className="detail-section-title">{section.title}</div> : null}
        {rows}
      </section>
    );
  };

  /*
    头部标题：标题 + 徽标 + 标签，和右边那排动作挤在同一行里。
    之所以给标题 minWidth:0 + 省略号：动作多的时候（流程模板还带一句灰字说明），
    标题会被压成两行小字「接口流 / 程-1125」，比截断更难认。
  */
  const headTitle = (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
      <span
        style={{ fontWeight: 600, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
        title={record.title}
      >
        {record.title}
      </span>
      {isApis && data.source === 'openapi' ? (
        <Tag color="blue" style={{ fontSize: 11 }} title="从 Apifox 导出文件同步来的">
          Apifox
        </Tag>
      ) : null}
      {!conf.noFavorite && record.favorite ? <StarFilled style={{ color: '#f5b301', fontSize: 12 }} /> : null}
      {(record.tags || []).map((t: string) => (
        <Tag key={t} style={{ fontSize: 11 }}>
          {t}
        </Tag>
      ))}
    </div>
  );

  const headExtra = (
    <Space size={4}>
      {/* v0.63：集合页可以往抽屉头部塞自己的动作（例如流程模板的「去生成代码」） */}
      {extraActions || null}
      {/*
        v1.16.0「发一次」：只在接口记录（isApis）出现，放在「编辑」左边。
        这是全应用唯一的手动发请求入口：只有点击才发、一次一条、不批量、不自动重发。
        拼不出合法 http(s) 地址时置灰，原因常显在按钮旁（可聚焦、可被读屏读到），Tooltip 保留；
        busy 时 loading 防连点（另有 sendGateRef 同步兜底）。只认绑定站点的规则不变。
      */}
      {isApis ? (
        <span className="api-send-action">
          {!sendTarget.ready ? (
            <span
              className="api-send-reason"
              id="api-send-reason"
              role="status"
              tabIndex={0}
              aria-live="polite"
            >
              {sendTarget.reason}
            </span>
          ) : null}
          <Tooltip
            title={
              sendTarget.ready
                ? '发送一次：' + String(data.method || 'GET').trim().toUpperCase() + ' ' + sendTarget.url
                : sendTarget.reason
            }
          >
            {/* disabled 的 antd Button 不触发鼠标事件：外面包一层 span，悬停才能出 Tooltip */}
            <span className="api-send-trigger-wrap">
              <Button
                size="small"
                type="primary"
                loading={sendBusy}
                disabled={!sendTarget.ready}
                onClick={sendOnce}
                aria-label="发一次：向绑定的站点发送这条接口请求（手动，只发一条）"
                aria-describedby={!sendTarget.ready ? 'api-send-reason' : undefined}
              >
                发一次
              </Button>
            </span>
          </Tooltip>
        </span>
      ) : null}
      <Button size="small" icon={<EditOutlined />} onClick={onEdit}>
        编辑
      </Button>
      <Popconfirm
        title="移入回收站？"
        description="之后可以在回收站里恢复"
        okText="移入回收站"
        cancelText="取消"
        onConfirm={remove}
      >
        {/* title 只在悬停时出现，键盘用户 tab 到这里没有名字，所以再给一条 aria-label */}
        <Button size="small" danger icon={<DeleteOutlined />} aria-label="移入回收站" title="移入回收站" loading={deleting} />
      </Popconfirm>
    </Space>
  );

  /**
   * 外框：默认还是抽屉（其它集合的老样子，一行都没动）；
   * inline = 分栏布局右侧的常驻面板；window = 居中的窗口（Modal）。
   *
   * 订正（v0.80）：这里原来写着「Esc / 点空白那套行为自然不存在」，是错的 ——
   * 分栏下面板自己虽然不监听键盘，但页面级 keydown 仍然把 Esc 接走了，
   * 只是语义变成了「清空右栏」（不是关抽屉）。别的地方读这段注释时不要再以为
   * 分栏里按 Esc 没反应。
   * 内容只写一份，三种壳共用 —— 否则窗口那份迟早跟抽屉/分栏那份漂移。
   */
  const shell = (children: React.ReactNode) =>
    windowMode ? (
      /*
       * 窗口模式（v1.1.0）：复用 RecordForm 的 Modal 外壳语言（同款 title / 无 footer）。
       * 关闭走 onClose 一样要收掉校验会话（bugB 的同一份 stopVerify）。
       * 不用 footer：动作（编辑 / 删除 / 复制 / 打开）已经在头部和内容区排好了，
       * 底部再放一排按钮等于「关闭」这一件事出现两处，反而让人不知道该点哪个。
       */
      <Modal
        open={!!record}
        onCancel={() => {
          stopVerify();
          onClose();
        }}
        footer={null}
        /* v1.2.0：与编辑窗同宽（都走 dialogWidthOf，缺省 xl=860）。
           原来这里是写死的 840，编辑那边是 DIALOG_W.md(640) —— 用户批注「一大一小」。 */
        width={dialogWidthOf(conf)}
        className="record-detail-modal"
        title={headTitle}
        destroyOnClose
      >
        <div className="record-detail-window">
          <div className="record-detail-window-toolbar">{headExtra}</div>
          <div className="record-detail-window-body" ref={scrollRef}>{children}</div>
        </div>
      </Modal>
    ) : inline ? (
      <div className="detail-inline">
        <div className="detail-inline-head">
          {headTitle}
          <span className="spacer" />
          {headExtra}
        </div>
        <div className="detail-inline-body" ref={scrollRef}>{children}</div>
      </div>
    ) : (
      <Drawer
        open={!!record}
        // 点空白处 / Esc 关抽屉也当「这一轮校验结束」：清目标 + 关浏览器（bugB）
        onClose={() => {
          stopVerify();
          onClose();
        }}
        width={560}
        title={headTitle}
        extra={headExtra}
      >
        {/* 抽屉的滚动容器是 antd 自己的 body，拿不到 ref —— 用一个包层往上找最近的滚动祖先 */}
        {/* record-detail-drawer：给「详情里别再出第二条滚动条」的样式规则一个作用域 */}
        <div className="record-detail-drawer" ref={drawerBodyRef}>{children}</div>
      </Drawer>
    );

  return shell(
    <>
      {/*
        详情体单独包一层错误边界：一条脏数据（比如某字段是意料之外的结构）
        不该把整个集合页顶掉 —— React 18 里没人接的 render 异常会卸载整棵树，
        用户看到的是整窗白屏。这里兜住之后，抽屉里给一句人话 + 重试/关闭，
        列表和其它功能照常用。key 用记录 id：换一条记录会自动重建边界。
      */}
      <ErrorBoundary
        key={recordId || 'none'}
        scope={'record-detail:' + (conf && conf.key ? conf.key : '')}
        fallback={(err: Error, reset: () => void) => (
          <div className="detail-broken">
            <StateEmpty
              kind="failed"
              object="这条记录"
              title="这条记录渲染失败了"
              desc="数据没丢，只是某个字段的格式不对。其他记录不受影响：换一条看，或者先去编辑里把那个字段清掉。"
              detail={String((err && err.message) || err)}
              action={{ label: '重试', onClick: reset }}
              secondary={{ label: '关闭详情', onClick: onClose }}
            />
          </div>
        )}
      >
        <div className="detail-actions">
        {conf.actions && conf.actions.includes('open') && data.url ? (
          <Button size="small" icon={<ExportOutlined />} onClick={openInBrowser}>
            打开地址
          </Button>
        ) : null}
        {/* 原来这里有独立的「复制 cURL」按钮，已经并进下面的格式下拉了 */}
        {/*
          S3：接口记录 →「代码生成」的唯一入口。
          以前用户要手工三步：复制接口 id → 切到代码生成页 → 在几百项的下拉里找回它。
          只有拿到 onNavigate 时才渲染 —— 否则就是一个点了没反应的按钮。
        */}
        {isApis && onNavigate ? (
          <Button size="small" icon={<CodeOutlined />} onClick={useForCodegen} title="跳到「代码生成」并自动选中这条接口">
            用这条接口生成代码
          </Button>
        ) : null}
        {caps.sqlEditorField ? (
          <Button size="small" icon={<CopyOutlined />} onClick={() => setVarOpen(true)}>
            填充变量并复制
          </Button>
        ) : null}
        {/* 复制整条：先选格式再复制（用户要求加下拉） */}
        <Space.Compact size="small">
          <Select
            size="small"
            value={copyFormat}
            onChange={(v) => setCopyFormat(v as any)}
            style={{ width: 120 }}
            options={[
              { value: 'text', label: '整条详情' },
              { value: 'json', label: 'JSON' },
              ...(isApis ? [{ value: 'curl', label: 'cURL' }] : [])
            ]}
          />
          <Button icon={<CopyOutlined />} onClick={copyAsFormat}>
            复制
          </Button>
        </Space.Compact>
      </div>

      {/*
        v1.16.0「发一次」结果面板：渲染在详情正文最上方（字段区 / 分区之前），三种壳共用 children 这一条路
        （windowMode 只是外层换成 Modal 壳，面板位置不变）。只在接口记录、且点过「发一次」之后才出现；
        切换记录 / 关闭详情时上面的 effect 会清空状态，面板随之卸载 —— 不另开窗口、不弹抽屉、不落盘。
      */}
      {isApis && sendPhase !== 'idle' ? (
        <ApiSendPanel
          pending={sendPhase === 'sending'}
          result={sendResult || normalizeSendResult({ ok: false, code: 'NETWORK', message: '没有拿到发送结果' })}
          recordId={String(recordId || '')}
          recordTitle={String(record.title || '')}
          oldExample={data.respExample === undefined || data.respExample === null ? '' : String(data.respExample)}
          onBackfill={backfillResponseExample}
          onCopy={(text) => copy(text, false, '已复制')}
          onLogRun={logRunFromSend}
        />
      ) : null}

      {windowMode ? (
        /*
          窗口模式：字段按分区重排，信息层级更清楚（基本信息 / 执行指标 / 结论…）。
          分区定义见上面 detailSections；「更新于」单独收进一个元信息区，
          不跟业务字段混在一起。
        */
        <>
          {detailSections.map(renderSection)}
          <div className="detail-section detail-section--meta">
            <div className="field-row">
              <div className="field-label">更新于</div>
              <div className="field-value muted" style={{ fontSize: 12.5 }}>
                {fmtTime(record.updated_at, true)}
              </div>
            </div>
          </div>
        </>
      ) : (
        <>
          {visibleDetailFields.map((f: any) => renderFieldRow(f))}
          <div className="field-row">
            <div className="field-label">更新于</div>
            <div className="field-value muted" style={{ fontSize: 12.5 }}>
              {fmtTime(record.updated_at, true)}
            </div>
          </div>
        </>
      )}

      {/* 集合页自带的东西（测试执行 = 报告摘要）插在字段后面，字段区的通用逻辑不动 */}
      {extraBody || null}

      {/*
        失败原因解释（阶段 2）：只在「执行记录 / 接口记录」详情里出现。
        位置贴着失败信息 —— 执行记录在报告摘要（通过 / 失败那几行）下面，
        接口记录在「最近执行」下面。用户是看着报错点它的，不能放到页头右上角去。
        没配 AI 时组件自己返回 null（整块消失，不是灰按钮），这里不重复判一次。
      */}
      {caps.runSummary ? (
        <AiExplainPanel collection="runs" recordId={recordId} recordTitle={record.title} kindLabel="执行记录" />
      ) : null}

      {isApis ? (
        <div className="run-panel">
          <div className="run-panel-head">
            <span className="run-panel-title">最近执行{runs.length ? ` · ${runs.length} 次` : ''}</span>
            <span className="spacer" />
            {onLogRun ? (
              <Button type="link" size="small" onClick={() => onLogRun(record)}>
                记一笔
              </Button>
            ) : null}
          </div>
          {runs.length ? (
            <div className="run-list">
              {runs.map((r: any) => {
                // 类型标签统一从 RUN_KIND_OPTIONS 取：加了 ui 之后不能再按
                // 「perf / 其它」二分（否则 UI 测试的执行会被标成接口测试）
                const kindOpt = RUN_KIND_OPTIONS.find((o: any) => o.value === r.data.kind);
                const kind = kindOpt ? kindOpt.label : '接口测试';
                const line = runLine(r.data);
                const at = r.data.ranAt || r.updated_at;
                return (
                  <div className="run-item" key={r.id}>
                    <span className={'run-dot tone-' + resultTone(r.data.result)} />
                    <span className="run-kind">{kind}</span>
                    <span className="run-line" title={line || r.title}>
                      {line || r.title}
                    </span>
                    {r.data.report ? (
                      <Button
                        type="text"
                        size="small"
                        icon={<LinkOutlined />}
                        aria-label="打开这次执行的报告"
                        title="打开报告"
                        onClick={() => openExternal(r.data.report)}
                      />
                    ) : null}
                    <span className="run-at muted">{fmtTime(Number(at), true)}</span>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="run-empty muted">还没跑过 —— 在 Apifox 跑完记一笔，以后就能在这看到它挂没挂</div>
          )}
        </div>
      ) : null}

      {isApis ? (
        <AiExplainPanel collection="apis" recordId={recordId} recordTitle={record.title} kindLabel="接口记录" />
      ) : null}

      {isApis ? (
        <div className="link-panel">
          <div className="link-panel-head">
            <Button size="small" icon={<LinkOutlined />} onClick={() => setLinkOpen(true)}>
              关联用例{linkRows.length ? ` [${linkRows.length}]` : ''}
            </Button>
            <span className="spacer" />
            {staleIds.length ? (
              <Button type="link" size="small" onClick={cleanStale}>
                清理 {staleIds.length} 条失效
              </Button>
            ) : null}
          </div>
          {linkRows.length ? (
            <div className="link-list">
              {linkRows.map((row: any) => {
                const stale = staleIds.indexOf(row.id) >= 0;
                /**
                 * S2（评审 §2 C2 / §4.6）：这里原来只是「渲染了用例名的一段死文本」——
                 * 数据层、IPC、消费端（CasePage 的 openCase）全都在，唯独差这一次点击，
                 * 用户只能自己记住用例名再去「测试用例」里翻。
                 *
                 * 可点条件：父级给了 onOpenCase，且这条用例在用例目录里还找得到。
                 * 失效行（stale）**故意不给点**：跳过去也只会看到「找不到这条用例」，
                 * 比不可点更让人困惑；它的出口是同一行右边的「取消关联」。
                 */
                const openable = !!onOpenCase && !stale;
                const openCase = () => {
                  if (!openable) return;
                  // 空文件名 / 空标题的脏行不跳：目标页按「文件 + 标题」定位，缺一个都打不开
                  const filePath = String(row.file_path || '');
                  const caseTitle = String(row.case_title || '');
                  if (!filePath || !caseTitle) return;
                  onOpenCase!(filePath, caseTitle);
                };
                return (
                  <div
                    className="link-item"
                    key={row.id}
                    /* 可点击的 div 必须有键盘通道（报告 U2 的同类缺陷）：
                       role + tabIndex 让读屏和 Tab 能到达，Enter / Space 等价于点击。
                       CSS 里没有 .link-item 的 hover / focus 规则（styles.css 不归我改），
                       所以悬停底色用主题变量内联给，焦点框用浏览器默认的那圈。
                       ⚠ 已知不完美：行里还有一个真按钮（取消关联），
                       「role=button 里嵌 button」在 ARIA 上不算标准写法。
                       不把 DOM 拆成「可点子容器 + 独立按钮」是为了不破坏
                       styles.css 里 .link-item 的 flex 布局（.link-title 的 flex:1 依赖直接子元素）。
                       CasePage 的 .api-link-row 也是同一套做法，这里保持一致。 */
                    role={openable ? 'button' : undefined}
                    tabIndex={openable ? 0 : undefined}
                    aria-label={openable ? '打开用例：' + String(row.case_title || '') : undefined}
                    title={
                      openable
                        ? '点开跳到这条用例'
                        : '这条用例在用例目录里已经找不到了（可能改名或被删），右边的 × 可以清掉这条关联'
                    }
                    onClick={openable ? openCase : undefined}
                    onKeyDown={
                      openable
                        ? (e) => {
                            if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
                              // Space 默认会滚页面，按住别让它滚
                              e.preventDefault();
                              openCase();
                            }
                          }
                        : undefined
                    }
                    onMouseEnter={openable ? () => setHoverLinkId(row.id) : undefined}
                    onMouseLeave={openable ? () => setHoverLinkId(null) : undefined}
                    style={
                      openable
                        ? {
                            cursor: 'pointer',
                            background: hoverLinkId === row.id ? 'var(--primary-soft)' : undefined
                          }
                        : undefined
                    }
                  >
                    <FileTextOutlined className="link-item-icon" />
                    <span className={'link-title' + (stale ? ' is-stale' : '')} title={row.case_title}>
                      {row.case_title}
                    </span>
                    <span className="link-file muted" title={row.file_path}>
                      {stale ? '已失效 · ' : ''}
                      {row.file_path}
                    </span>
                    <Button
                      type="text"
                      size="small"
                      icon={<CloseOutlined />}
                      aria-label={'取消与「' + String(row.case_title || '这条用例') + '」的关联'}
                      title="取消关联"
                      onClick={(e) => {
                        // 这一行整体可点，× 必须拦住冒泡，否则「删关联」会顺带跳走一次
                        e.stopPropagation();
                        removeLink(row);
                      }}
                    />
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="link-empty muted">还没关联 —— 只挂会反复测、又容易变的接口就行</div>
          )}
        </div>
      ) : null}

      <CaseLinkModal open={linkOpen} record={record} onClose={() => setLinkOpen(false)} onSaved={() => reloadLinks()} />

      <VarFillModal open={varOpen} text={String(data.sql || '')} title="填充变量并复制 SQL" onClose={() => setVarOpen(false)} />

      {/*
        详情页的单行实时校验：**只有点过 ▶ 才会启动**。
        key 带 nonce → 每点一次换一个实例；autoStart 由父组件的 startedNonce 决定，
        重开抽屉 / 面板重挂载都不会再自动跑一次（bugB）。
        关面板 / 关抽屉 / 换记录都由 stopVerify 统一 stop 一次并清掉目标。
      */}
      {verify ? (
        <DetailElementSniff
          key={(recordId || 'none') + ':' + String(verify.nonce)}
          url={String(data.url || '').trim()}
          target={verify.target}
          browser={sniffBrowser}
          autoStart={verify.nonce !== startedNonce.current}
          onStarted={() => {
            startedNonce.current = verify.nonce;
          }}
          onBrowserChange={changeSniffBrowser}
          onClose={stopVerify}
        />
      ) : null}
      </ErrorBoundary>
    </>
  );
}
