import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Select, Tag, Alert, Space, Tooltip, Segmented, Modal, Pagination } from 'antd';
import {
  FolderOpenOutlined,
  ReloadOutlined,
  WarningOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  MinusCircleOutlined,
  ThunderboltOutlined,
  BugOutlined,
  AimOutlined,
  CopyOutlined,
  RightOutlined,
  DownOutlined,
  FileTextOutlined
} from '@ant-design/icons';
import api from '../api';
import { toast } from '../msg';
import PageHeader from '../components/PageHeader';
import StateEmpty from '../components/states/StateEmpty';
import StateError from '../components/states/StateError';
import LoadingRows from '../components/states/LoadingRows';
import StepsList, { AllureStep, StepSummary } from '../components/StepsList';
import AllureArchive from '../components/AllureArchive';
import CodeBlock from '../components/CodeBlock';
import JmxReportSummary from '../components/JmxReportSummary';
import AiClusterNotesPanel, {
  ClusterNoteLine,
  type ClusterNoteInput,
  type ClusterNotesHandoff
} from '../components/ai/AiClusterNotesPanel';
import { useAllureHandoff } from '../features/allure/handoff';
import { TOOLS } from '../../shared/collections';
import { DIALOG_W } from '../dialogWidth';
import type { OnNavigate } from '../route';

/**
 * 页头文案（U1）：读 shared/collections.js 的 TOOLS —— 侧栏「自动化」组那 5 条就是它，
 * 页头和侧栏从此是同一份文案，不是两份。
 * 找不到时退回写死的兜底文案：宁可文案旧半句，也不要页面顶上出现一个空白标题。
 */
const TOOL = TOOLS.find((t: any) => t.key === 'report') || {
  name: '报告分析',
  desc: 'Allure / JMeter 报告：失败聚类、压测指标、Flaky 追踪'
};

/**
 * 从 [{ dir, at }] 里挑「最近的 2 个」目录，at = 该目录报告里最后一个用例的结束时间。
 *
 * 抽成模块级纯函数是为了能被直接测（scripts/test-report-page.cjs 抠源码跑）：
 * 「取最近两个」这件事一旦退回成「取前两个」，用户的 flaky 结论就悄悄变成拿两个
 * 不相干的跑批在比 —— 这种错在界面上完全看不出来，只能靠测试钉住排序。
 * 排序用 b.at - a.at（降序）；at 相同靠原顺序保持稳定，至少不会乱跳。
 */
function pickRecentDirs(entries: { dir: string; at: number }[]): string[] {
  return entries
    .slice()
    .sort((a, b) => b.at - a.at)
    .slice(0, 2)
    .map((e) => e.dir);
}

type Test = {
  id: string;
  name: string;
  fullName: string;
  status: string;
  message: string;
  trace: string;
  suite: string;
  testClass: string;
  testMethod: string;
  feature: string;
  severity: string;
  duration: number;
  attachments: { name: string; source: string; type: string }[];
  /** 测试步骤（递归解析好的树，可能为空数组） */
  steps?: AllureStep[];
  /** 步骤统计（后端算好，含嵌套） */
  stepSummary?: StepSummary;
  /** 第一个失败/异常步骤的名字（没有就是空串） */
  firstFailedStep?: string;
  /** 步骤树是否被截断（单用例上限 200 个节点） */
  stepsTruncated?: boolean;
  stepsTruncatedReason?: string;
};

type Cluster = {
  key: string;
  pattern: string;
  count: number;
  tests: any[];
  sample: string;
};

type FlakyItem = {
  fullName: string;
  name: string;
  history: string[];
  flaky: boolean;
};

/** 回归对比里的一条用例摘要（shared/reportDiff.js 的 item，不带 trace/steps 等大字段） */
type DiffItem = {
  key: string;
  name: string;
  /** 本次的原始状态；disappeared 为 '' */
  status: string;
  /** 基准的原始状态；基准里没有时为 '' */
  oldStatus: string;
  /** Allure 的 suite 标签（可能为空串） */
  suite?: string;
};

type DiffStats = { total: number; passed: number; failed: number; broken: number; skipped: number; unknown: number };

/** shared/reportDiff.js 的返回 + allure:flaky handler 附带的报告身份（oldDir/newDir…） */
type DiffResult = {
  ok: boolean;
  summary: { newFail: number; fixed: number; stillFail: number; newPass: number; disappeared: number };
  newFail: DiffItem[];
  fixed: DiffItem[];
  stillFail: DiffItem[];
  newPass: DiffItem[];
  disappeared: DiffItem[];
  oldStats: DiffStats;
  newStats: DiffStats;
  oldDir?: string;
  newDir?: string;
  oldAt?: number;
  newAt?: number;
};

/** 路径 → 最后一段目录名（回归对比卡片标题；Windows / POSIX 分隔符都认） */
function reportBaseName(dir: string): string {
  const parts = String(dir || '').split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : String(dir || '');
}

/** 对比里的原始状态 → 人话（卡片和行内小字用） */
function diffStatusLabel(s: string): string {
  if (s === 'passed') return '通过';
  if (s === 'failed') return '失败';
  if (s === 'broken') return '异常';
  if (s === 'skipped') return '跳过';
  if (s === 'unknown') return '未知';
  return s || '—';
}

const EMPTY_DIFF_STATS: DiffStats = { total: 0, passed: 0, failed: 0, broken: 0, skipped: 0, unknown: 0 };

/**
 * 回归对比顶部的一张报告卡：基准 / 本次。
 * 报告名取目录最后一段（完整路径挂在 Tooltip 上），数字来自 shared/reportDiff 的 oldStats/newStats。
 * 「失败」= failed + broken —— 与对比口径一致（broken 也算挂）。
 */
function DiffReportCard(props: { tag: string; hint: string; dir: string; stats?: DiffStats }) {
  const st = props.stats || EMPTY_DIFF_STATS;
  const fail = (st.failed || 0) + (st.broken || 0);
  return (
    <div className="rdiff-card">
      <div className="rdiff-card-head">
        <span className="rdiff-card-tag">{props.tag}</span>
        <span className="rdiff-card-hint">{props.hint}</span>
      </div>
      <Tooltip title={props.dir || '（未知目录）'}>
        <div className="rdiff-card-name">{reportBaseName(props.dir) || '（未知目录）'}</div>
      </Tooltip>
      <div className="rdiff-card-stats">
        <span>
          总数 <b>{st.total}</b>
        </span>
        <span className="rdiff-pass">
          通过 <b>{st.passed}</b>
        </span>
        <span className="rdiff-fail">
          失败 <b>{fail}</b>
        </span>
        {st.skipped ? (
          <span className="rdiff-skip">
            跳过 <b>{st.skipped}</b>
          </span>
        ) : null}
      </div>
    </div>
  );
}

/**
 * 失败聚类 → 交给主进程的**聚合摘要**（`docs/AI功能说明.md` §4 压测报告解读）。
 *
 * 只挑三样：每个类的 key、命中用例数、几条错误样本。
 * **整份报告不进这个结构**：没用例列表、没附件、没 jtl —— 阶段 5 的原话是
 * 「已有失败聚类结果 + 每类 3~5 条错误样本（forDigest，只发样本不发整份报告）」。
 * 真主进程那一侧还会再过一遍 forDigest 的字段白名单，这里是第一道「不传」。
 *
 * 样本取每类下用例的 message **首行**（后面的堆栈对「这是什么错」没增量，
 * 却会把 prompt 撑到几万字），去重、最多 5 条；一条都没有时退回聚类自己的 sample。
 * errorRate 是「这一类占全部失败用例的百分比」，失败总数为 0 时干脆不给
 * （写 0% 会被读成真实值）。
 */
/**
 * v1.0.4：把**压测报告的失败采样器**映射成 AI 通道能吃的 clusters 结构。
 *
 * 背景：报告页两种模式 —— allure（有失败聚类）和 jmeter（压测批跑，只有采样器统计表）。
 * `clusterFailures` 只存在于 electron/allure.js，压测报告不产聚类，所以「让模型加注脚」
 * 在压测模式下**从来没有入口**。用户 mock 了带失败的压测报告也找不到按钮。
 *
 * 这不是新开一个 AI 通道 —— `ai:clusterNotes` 的语义本来就是「给若干分组补解读」，
 * 压测里「一个采样器」就是一个分组，错误率是它的关键指标。复用即可。
 *
 * 只挑 errRate > 0 的：全通过的采样器没什么可解读的，发过去只会让模型凑数。
 */
function jmxClusterInputs(labels: any[]): ClusterNoteInput[] {
  if (!Array.isArray(labels) || !labels.length) return [];
  return labels
    .filter((r) => (Number(r && r.errRate) || 0) > 0)
    .map((r) => {
      const name = String((r && r.name) || (r && r.label) || '');
      const rate = Number(r && r.errRate) || 0;
      const fails = Number(r && r.fails) || 0;
      const samples = Number(r && r.samples) || 0;
      /* 采样器名 + 关键指标拼成一句，模型据此判断"这是哪类失败" */
      const head =
        '采样器 ' + name +
        '：' + samples + ' 个样本，失败 ' + fails + ' 个，错误率 ' + rate.toFixed(2) + '%' +
        (Number(r && r.p95) ? '，P95 ' + r.p95 + 'ms' : '');
      return { key: name, count: fails || Math.round((samples * rate) / 100), samples: [head] };
    })
    .filter((c) => !!c.key);
}

function clusterNoteInputs(clusters: Cluster[], summary: any): ClusterNoteInput[] {
  if (!Array.isArray(clusters) || !clusters.length) return [];
  const failTotal =
    summary && typeof summary.failed === 'number' && typeof summary.broken === 'number' ? summary.failed + summary.broken : 0;

  return clusters
    .map((c) => {
      const seen = new Set<string>();
      const samples: string[] = [];
      for (const t of Array.isArray(c.tests) ? c.tests : []) {
        const first = String((t && t.message) || '').split('\n')[0].trim();
        if (!first || seen.has(first)) continue;
        seen.add(first);
        samples.push(first);
        if (samples.length >= 5) break;
      }
      if (!samples.length && c.sample) samples.push(String(c.sample));

      const count = Number(c.count) || 0;
      const one: ClusterNoteInput = { key: String(c.key || c.pattern || ''), count, samples };
      if (failTotal > 0) one.errorRate = Math.round((count / failTotal) * 1000) / 10;
      return one;
    })
    .filter((c) => !!c.key);
}

/**
 * 状态 → 图标 + 颜色
 *
 * 颜色走 :root 令牌：原来写死的 #f5a623 白底只有 2.03:1、#8a90a2 3.19:1，
 * 图标挂在这两色上，弱视用户基本看不见状态。换 --warning / --muted 后是 5.8 / 5.6:1。
 */
const statusMeta = (s: string) => {
  if (s === 'passed') return { icon: <CheckCircleOutlined />, color: 'var(--success)', label: '通过' };
  if (s === 'failed') return { icon: <CloseCircleOutlined />, color: 'var(--danger)', label: '失败' };
  if (s === 'broken') return { icon: <WarningOutlined />, color: 'var(--warning)', label: '异常' };
  if (s === 'skipped') return { icon: <MinusCircleOutlined />, color: 'var(--muted)', label: '跳过' };
  return { icon: <MinusCircleOutlined />, color: 'var(--muted)', label: s };
};

/** 毫秒 → 人类可读 */
const fmtMs = (n: number) => {
  if (!n) return '0ms';
  if (n < 1000) return `${n}ms`;
  if (n < 60000) return `${(n / 1000).toFixed(1)}s`;
  return `${Math.floor(n / 60000)}m${Math.round((n % 60000) / 1000)}s`;
};

/* ==================================================================== *
 * 在项目中定位（失败用例 → 源码文件）
 *
 * 能做到什么、不能做到什么（别把它做成假绿）：
 *   能：让主进程扫「代码项目目录」，把 Allure 的 testClass 映射到源文件，
 *       再在系统文件管理器里选中它（离线、不装任何东西）。
 *   不能：Electron 没有「选中第 N 行」的能力，平台也不装编辑器插件。
 *       所以行号从 Allure 的**失败堆栈**里取（真实信息，不猜），
 *       复制成「文件:行」交给用户粘到 IDE 里；界面上明写「只到文件」。
 * ==================================================================== */

/** 每页多少条：原来全量渲染，几千条用例一进来就卡 */
const PAGE_SIZE = 50;

/** 只有「没通过」的用例才需要定位源码 */
const isFailedLike = (s: string) => s === 'failed' || s === 'broken';

/** 路径太长只显示末尾两段（完整路径放 title） */
function shortFile(p: string): string {
  const s = String(p || '');
  if (!s) return '';
  const parts = s.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) return s;
  return '…/' + parts.slice(-2).join('/');
}

/**
 * 从失败堆栈里取行号。
 *
 * 支持两种真实格式：
 *   Java  ：at com.demo.LoginApiTest.testEmpty(LoginApiTest.java:42)
 *   Python：File "D:/proj/tests/test_login.py", line 42, in test_ok
 *
 * 优先取「和这条用例同类/同文件」的那一帧；一帧都对不上就退回第一帧
 * （Java）/ 最后一帧（Python，traceback 的最内层才是真正失败处）。
 * 完全取不到返回 0 —— 界面照实说「只到文件」，不编一个行号。
 */
function lineFromTrace(trace: string, testClass: string, fileName: string): number {
  const text = String(trace || '');
  if (!text) return 0;
  const simple = String(testClass || '').split('.').filter(Boolean).pop() || '';
  const stem = String(fileName || '').replace(/\.[a-z]+$/i, '');

  // ---- Java ----
  const javaRe = /at\s+([\w.$]+)\s*\(([\w$]+\.java):(\d+)\)/g;
  let m: RegExpExecArray | null = null;
  let javaFirst = 0;
  while ((m = javaRe.exec(text)) !== null) {
    const line = Number(m[3]) || 0;
    if (!line) continue;
    if (!javaFirst) javaFirst = line;
    const cls = String(m[1] || '').split('.').pop() || '';
    if (simple && cls === simple) return line;
    if (stem && String(m[2] || '').replace(/\.java$/i, '') === stem) return line;
  }

  // ---- Python：取最后一个 .py 帧 ----
  const pyRe = /File\s+"([^"]+\.py)",\s+line\s+(\d+)/g;
  let pyLine = 0;
  while ((m = pyRe.exec(text)) !== null) {
    const line = Number(m[2]) || 0;
    if (line) pyLine = line;
  }
  if (pyLine) return pyLine;

  return javaFirst;
}

/** 定位结果里的一个候选文件 */
type LocateMatch = {
  className: string;
  fqcn: string;
  package: string;
  lang: string;
  file: string;
  /** 从堆栈里取到的行号，0 = 没有 */
  line?: number;
};

/* ============================================================
 * 解析结果槽位：失败不清屏 + 旧结果不许冒充本次结果
 *
 * 改造前是三个独立 state（tests / summary / clusters）：
 *   `if (!res.ok) { toast(...); return; }` —— 只弹一句就返回，
 *   上一次成功的结果原样留在屏幕上，而目录下拉已经换成了新目录。
 *   用户看到的是「新目录解析出来的报告」，实际上每个数字都属于旧目录。
 *   这是「界面上写的是不是真的」那类 bug：界面不报错，只是骗人。
 *
 * 所以改成一个槽：
 *   · 成功 → data / dir / at 一起写，顺手清 error
 *   · 失败 → 只写 error / detail，data 一格不动
 *     （失败不清屏：一次失败不该把用户已经看到的报告全丢掉 —— 见 CodeScanPage 同款注释）
 *   · 渲染 → 只有 data.dir === 当前选中的目录时，data 才被当成「本次结果」展示；
 *           同目录重试失败 → 压一条 StateError 说明「下面还是 12:03 的结果」；
 *           换了目录又失败 → 走失败态，旧结果不冒充新目录的结果。
 * ============================================================ */
type ParseData = { tests: Test[]; summary: any; clusters: Cluster[] };

type ParseSlot = {
  /** 最近一次成功解析的结果；失败时**原样保留**（不清屏） */
  data: ParseData | null;
  /** 这份结果是从哪个目录解析出来的（'' = 还没成功过） */
  dir: string;
  /** 最近一次成功的时间戳（0 = 从没成功过） */
  at: number;
  /** 最近一次失败的一句话原因；成功后清空 */
  error: string;
  /** 最近一次失败的详情（后端 message / 异常栈），给「详情」折叠用 */
  detail: string;
};

const emptyParseSlot = (): ParseSlot => ({ data: null, dir: '', at: 0, error: '', detail: '' });

/**
 * 这份 summary 能不能拿来做汇总卡片。
 *
 * 后端正常会给 {total, passed, failed, broken, skipped, duration}，
 * 但 summary.json 缺失 / 被改坏 / 旧版本字段名不同时可能是 null 或半截对象 ——
 * 那样下面直接读 summary.total 会整块炸掉（页面只剩兜底错误），
 * 而且用户完全不知道原因。这种时候必须走「解析失败」态，不能装作算出来了。
 */
function summaryOk(s: any): boolean {
  if (!s || typeof s !== 'object') return false;
  return ['total', 'passed', 'failed', 'broken', 'duration'].every(
    (k) => typeof s[k] === 'number' && isFinite(s[k])
  );
}

/** 时间戳 → HH:mm（错误条上的「上次 12:03」） */
const fmtClock = (ts: number) => {
  if (!ts) return '';
  const d = new Date(ts);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
};

/** 目录路径只显示末尾两段（错误条 / 空态文案里别塞整条长路径） */
function shortDir(p: string): string {
  const parts = String(p || '').split(/[\\/]+/).filter(Boolean);
  if (!parts.length) return '';
  return parts.length <= 2 ? parts.join('/') : '…/' + parts.slice(-2).join('/');
}

export default function ReportPage({ onNavigate }: { onNavigate?: OnNavigate } = {}) {
  const [dirs, setDirs] = useState<string[]>([]);
  const [dir, setDir] = useState('');
  /**
   * 扫描 / 解析各一个 busy 态。
   *
   * 原来共用一个 loading：交接进来时（测试执行点「关联报告」）doParse 立刻发起，
   * 同时 useEffect 里的 doScan 也在跑，两个请求并发、按钮 loading 互相盖掉，
   * 而且谁后回来谁生效 —— 旧结果能盖掉新结果。现在拆开 + 加请求序号（见下）。
   */
  const [scanning, setScanning] = useState(false);
  const [parsing, setParsing] = useState(false);
  /** 请求序号：响应回来时只认最新那一次，过期响应直接丢 */
  const scanSeq = useRef(0);
  const parseSeq = useRef(0);

  /**
   * 压测报告模式（v0.80.1）。
   *
   * 背景：压测脚本页跑完，点「查看测试报告」跳的就是这一页 —— 但这一页原本只认
   * allure-results，压测目录（result.jtl / statistics.json）会被判解析失败。
   * 现在两种报告共用一个页面：mode 决定渲染哪一套，解析路径各走各的 IPC。
   *
   * 为什么不新开一个页面：侧栏「自动化」组里已经有「报告分析」这一格，
   * 再加一个「压测报告」等于让用户自己记住「哪份报告该去哪儿看」——
   * 而这件事平台是能从目录内容判断出来的。
   */
  const [mode, setMode] = useState<'allure' | 'jmeter'>('allure');
  /** 压测跑批清单（报告根目录下扫出来的目录） */
  const [jmxReports, setJmxReports] = useState<any[]>([]);
  /** 当前压测报告：dir + 解析结果 + 失败说明（失败不清屏，同 allure 那套） */
  const [jmx, setJmx] = useState<{ dir: string; data: any; error: string }>({ dir: '', data: null, error: '' });
/** v1.0.4：压测报告的 AI 注脚（和 allure 的 aiNotes 分开存，互不串味） */
const [jmxAiNotes, setJmxAiNotes] = useState<Record<string, any>>({});

  /**
   * 解析结果（三态 + 失败不清屏）：见文件上方 ParseSlot 的注释。
   * tests / summary / clusters 都从这一个槽派生，避免出现「tests 换了、summary 没换」的半更新。
   */
  const [slot, setSlot] = useState<ParseSlot>(emptyParseSlot);
  const data = slot.data;
  const tests: Test[] = data ? data.tests : [];
  const summary = data ? data.summary : null;
  const clusters: Cluster[] = data ? data.clusters : [];

  /**
   * 失败聚类注脚（`docs/AI功能说明.md` §4 压测报告解读）。
   *
   * 分工：`AiClusterNotesPanel` 负责「问模型 + 错误分层 + 复制」，注脚通过 onNotes
   * 交回这里；这里只负责把每条注脚按 key 贴到**对应那张聚类卡下面**。
   * 为什么不让面板自己排版：注脚必须长在卡片里（紧挨着那一类），而聚类卡是页面
   * 自己渲染的 —— 面板要改卡片结构，就得把整块聚类搬进面板，那是另一种耦合。
   *
   * 关掉开关时：面板返回 null、这里也没数据，页面上一个节点都不多出来
   * （阶段 5 验收：「关掉开关后报告页与现在逐像素一致」）。
   */
  const [aiNotes, setAiNotes] = useState<ClusterNotesHandoff | null>(null);
  /**
 * v1.0.4：压测模式下的「可解读分组」。
 * 压测报告没有聚类，用「错误率 > 0 的采样器」代替 —— 语义上是同一件事：
 * 「这里有一组失败，帮我看看为什么」。
 */
const jmxNoteInputs = useMemo(
  () => (mode === 'jmeter' && jmx.data ? jmxClusterInputs(jmx.data.labels || []) : []),
  [mode, jmx.data]
);

/** v1.0.4：压测注脚按采样器名索引（同一个 key 只认第一条，与 allure 那份同口径） */
const jmxNoteByKey = useMemo(() => {
  const map: Record<string, ClusterNotesHandoff['notes'][number]> = {};
  ((jmxAiNotes as any) && (jmxAiNotes as any).notes ? (jmxAiNotes as any).notes : []).forEach((n: any) => {
    if (n && n.key && !map[n.key]) map[n.key] = n;
  });
  return map;
}, [jmxAiNotes]);

/** 只挑 key / 命中数 / 几条样本 —— 整份报告不进这个结构（见 clusterNoteInputs 的注释） */
  const noteInputs = useMemo(() => clusterNoteInputs(clusters, summary), [clusters, summary]);
  /** key → 注脚（同一个 key 只认第一条：主进程那份清洗也是这个口径） */
  const noteByKey = useMemo(() => {
    const map: Record<string, ClusterNotesHandoff['notes'][number]> = {};
    (aiNotes ? aiNotes.notes : []).forEach((n) => {
      if (!map[n.key]) map[n.key] = n;
    });
    return map;
  }, [aiNotes]);

  // Flaky
  const [flakyDirs, setFlakyDirs] = useState<string[]>([]);
  const [flaky, setFlaky] = useState<FlakyItem[]>([]);
  const [flakyBusy, setFlakyBusy] = useState(false);
  // 回归对比（v1.16.0）：最近两份报告的新增失败 / 已修复 / 仍失败 / 新增通过
  const [diff, setDiff] = useState<DiffResult | null>(null);
  /** 正在建缺陷的那一条 key（同一条按钮 loading，同时也是全局防连点锁） */
  const [bugBusy, setBugBusy] = useState('');
  /** 已经建过缺陷的 key → 按钮置灰，避免手滑重复建 */
  const [bugDone, setBugDone] = useState<Record<string, boolean>>({});
  /** 对比分组的折叠状态：组名 → 是否收起（默认全展开） */
  const [diffFold, setDiffFold] = useState<Record<string, boolean>>({});

  // 视图
  const [view, setView] = useState<'tests' | 'clusters' | 'flaky'>('clusters');
  const [statusFilter, setStatusFilter] = useState('');
  // 展开的用例详情（同一时间只展开一个，避免一屏全是细节）
  const [openId, setOpenId] = useState('');

  // 列表分页（50 条/页）
  const [page, setPage] = useState(1);

  // 在项目中定位：正在定位哪条用例、已经定位到的源码、多候选时的选择弹窗
  const [locating, setLocating] = useState('');
  const [located, setLocated] = useState<Record<string, { file: string; line: number }>>({});
  const [picker, setPicker] = useState<{ testId: string; testClass: string; matches: LocateMatch[] } | null>(null);

  /* ---------- 扫描 ---------- */
  const doScan = async () => {
    const seq = scanSeq.current + 1;
    scanSeq.current = seq;
    setScanning(true);
    try {
      /**
       * 两路一起扫：allure-results 目录 + 压测跑批目录（v0.80.1）。
       * 压测那路单独 catch 掉：报告目录没配 / 没权限是常态，
       * 不该让「Allure 报告还看得好好的」这个页面整片报错。
       */
      const [res, jm] = await Promise.all([
        api.allureScan(),
        api.reportScan().catch(() => null as any)
      ]);
      // 期间又点了一次扫描：这份结果作废，别去覆盖新的一次
      if (seq !== scanSeq.current) return;
      const runs = (jm && jm.reports) || [];
      setJmxReports(runs);
      if (!res.ok) {
        toast(res.message || '扫描失败', 'warning');
        setDirs([]);
        return;
      }
      setDirs(res.dirs || []);
      if (res.dirs && res.dirs.length) setDir((cur: string) => cur || res.dirs[0]);
      toast(`找到 ${(res.dirs || []).length} 个 allure-results、${runs.length} 个压测跑批`);
    } catch (e: any) {
      if (seq !== scanSeq.current) return;
      toast('扫描失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      if (seq === scanSeq.current) setScanning(false);
    }
  };

  /* ---------- 从「测试执行」跳过来时，自动填目录并解析 ---------- */
  /**
   * 交接槽：测试执行页点「关联报告」时，把 reportDir 放进来。
   * 这里挂载时取一次（取完即清空），自动设目录 + 解析。
   */
  useAllureHandoff((d: string, _from?: string, kind?: 'allure' | 'jmeter') => {
    setDir(d);
    setDirs((prev: string[]) => (prev.includes(d) ? prev : prev.concat([d])));
    doParse(d, kind || 'allure');
  });

  /**
   * 压测报告解析（v0.80.1）：走 electron/jtl.js 的 parseReportDir。
   * 失败不清屏（和 allure 一样）：一次解析失败不该把用户正在看的那份报告丢掉。
   */
  const doParseJmx = async (target: string) => {
    if (!target) {
      toast('先选一个压测报告目录', 'warning');
      return;
    }
    const seq = parseSeq.current + 1;
    parseSeq.current = seq;
    setParsing(true);
    setMode('jmeter');
    try {
      /**
       * 先扫一次再解析：`report:parse` 只认白名单目录，而白名单是 `report:scan` 顺手登记的。
       * 「压测脚本页跑完直接跳过来」这条路上没人扫过，不补这一步会稳定报「目录不在允许范围内」。
       * 扫描结果顺手刷新下拉列表 —— 刚跑完的那批正好能出现在这里。
       */
      const scanned = await api.reportScan().catch(() => null as any);
      if (seq !== parseSeq.current) return;
      if (scanned && scanned.reports) setJmxReports(scanned.reports);
      const res = await api.reportParse(target);
      if (seq !== parseSeq.current) return;
      if (!res || !res.ok) {
        const msg = (res && res.message) || '解析失败';
        toast(msg, 'error');
        setJmx((prev) => ({ dir: target, data: prev.dir === target ? prev.data : null, error: msg }));
        return;
      }
      setJmx({ dir: target, data: res.report, error: '' });
    } catch (e: any) {
      if (seq !== parseSeq.current) return;
      const msg = '解析失败：' + (e && e.message ? e.message : e);
      toast(msg, 'error');
      setJmx((prev) => ({ dir: target, data: prev.dir === target ? prev.data : null, error: msg }));
    } finally {
      if (seq === parseSeq.current) setParsing(false);
    }
  };

  /* ---------- 解析 ---------- */
  const doParse = async (d?: string, kind?: 'allure' | 'jmeter') => {
    const target = d || dir;
    if (!target) {
      toast('先选一个报告目录', 'warning');
      return;
    }
    /**
     * 报告类型：调用方说了算（交接过来的 kind）→ 其次看它是不是扫描出来的压测跑批 → 兜底 allure。
     * 不靠「先试压测、失败再试 allure」来探测：那是两次 IPC + 一条假报错，
     * 而目录来源本来就是已知的。
     */
    const k = kind || (jmxReports.some((r: any) => r.dir === target) ? 'jmeter' : 'allure');
    if (k === 'jmeter') {
      await doParseJmx(target);
      return;
    }
    setMode('allure');
    const seq = parseSeq.current + 1;
    parseSeq.current = seq;
    setParsing(true);
    try {
      const res = await api.allureParse(target);
      /**
       * 连续点「解析」/ 快速切换目录时，先发的请求可能后回来。
       * 只认最后发出去那一次的结果，旧的直接丢 —— 否则界面会被旧报告盖掉，
       * 用户以为「解析出来的是这个目录」，实际看到的是上一个。
       */
      if (seq !== parseSeq.current) return;
      if (!res.ok) {
        const msg = res.message || '解析失败';
        toast(msg, 'error');
        // 只写 error：上一次的结果和时间戳都留着（失败不清屏），渲染层负责别把它当本次结果
        setSlot((prev) => ({ ...prev, error: msg, detail: res.message || '' }));
        return;
      }
      /**
       * 后端说 ok 但 summary 不完整（缺 summary.json / 字段被改坏）：
       * 这时候 tests 可能是有的，但汇总卡片和「通过率」全算不出来。
       * 与其把 0 当真结果摆上去，不如按解析失败处理 —— 用户至少知道该重试或换目录。
       */
      if (!summaryOk(res.summary)) {
        const msg = '报告里没有可用的汇总（summary.json 缺失或被改坏）';
        toast(msg, 'error');
        setSlot((prev) => ({
          ...prev,
          error: msg,
          detail:
            'analyze 返回的 summary 字段不完整：' +
            JSON.stringify(res.summary === undefined ? null : res.summary)
        }));
        return;
      }
      setSlot({
        data: { tests: res.tests || [], summary: res.summary, clusters: res.clusters || [] },
        // 记住这份结果属于哪个目录：渲染层用它判断「能不能当成本次结果展示」
        dir: target,
        at: Date.now(),
        error: '',
        detail: ''
      });
      // 换目录后旧的展开项已经不在了，顺手收掉
      setOpenId('');
      setView('clusters');
      setPage(1);
      setLocated({});
      toast(`解析完成：${res.summary ? res.summary.total : 0} 个用例`);
    } catch (e: any) {
      if (seq !== parseSeq.current) return;
      const msg = '解析失败：' + (e && e.message ? e.message : e);
      toast(msg, 'error');
      setSlot((prev) => ({ ...prev, error: msg, detail: String((e && (e.stack || e.message)) || e) }));
    } finally {
      if (seq === parseSeq.current) setParsing(false);
    }
  };

  /* ---------- 在项目中定位（失败用例 → 源码文件） ---------- */
  /** 在文件管理器里选中文件 + 把「文件:行」复制到剪贴板 */
  const revealFound = async (testId: string, hit: LocateMatch) => {
    const line = Number(hit.line) || 0;
    let revealed = false;
    try {
      const res = await api.projectsReveal(hit.file);
      if (res && res.ok) revealed = true;
      else toast((res && res.message) || '打开文件位置失败', 'error');
    } catch (e: any) {
      toast('打开文件位置失败：' + (e && e.message ? e.message : e), 'error');
    }
    if (!revealed) return;
    try {
      await api.copy(line ? hit.file + ':' + line : hit.file, false);
    } catch (e) {
      /* 复制失败不影响「已经定位到文件」这件事，下面照样告诉用户 */
    }
    setLocated((prev) => Object.assign({}, prev, { [testId]: { file: hit.file, line } }));
    setPicker(null);
    toast(
      line
        ? '已在文件管理器选中源文件，并复制「文件:行」（平台只到文件，行号拿去 IDE 里跳）'
        : '已在文件管理器选中源文件（只到文件：堆栈里没有行号）'
    );
  };

  const copyLocated = async (testId: string) => {
    const hit = located[testId];
    if (!hit) return;
    try {
      await api.copy(hit.line ? hit.file + ':' + hit.line : hit.file, false);
      toast(hit.line ? '已复制「文件:行」' : '已复制文件路径（这条用例堆栈里没有行号）');
    } catch (e: any) {
      toast('复制失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  /**
   * 点「在项目中定位」：主进程扫代码项目目录，把 testClass 映射到源文件。
   * 多个同名类（不同包）时弹窗让用户选，不替他猜。
   */
  const doLocate = async (t: Test) => {
    const cls = String(t.testClass || '').trim();
    if (!cls) {
      toast('这条用例没有 testClass 标签，定位不了源码', 'warning');
      return;
    }
    setLocating(t.id);
    try {
      const res = await api.projectsLocateTest({ testClass: cls });
      if (!res || !res.ok) {
        toast((res && res.message) || '定位失败', 'error');
        return;
      }
      const matches: LocateMatch[] = (res.matches || []).map((m: any) =>
        Object.assign({}, m, { line: lineFromTrace(t.trace, cls, m.className) })
      );
      if (!matches.length) {
        const scanned = (res.scanned || []).length;
        toast(
          '项目里没找到 ' + cls + '（扫了 ' + scanned + ' 个工程；只认 Maven 的 src/test/java 和 pytest 的 test_*.py）',
          'warning'
        );
        return;
      }
      if (matches.length > 1) {
        setPicker({ testId: t.id, testClass: cls, matches });
        return;
      }
      await revealFound(t.id, matches[0]);
    } catch (e: any) {
      toast('定位失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setLocating('');
    }
  };

  /* ---------- 选目录 ---------- */
  const doPick = async () => {
    try {
      const res = await api.allurePickDir();
      if (res.canceled) return;
      if (!res.ok) {
        toast(res.message || '选择失败', 'error');
        return;
      }
      setDir(res.dir);
      setDirs((prev) => (prev.includes(res.dir) ? prev : prev.concat([res.dir])));
      await doParse(res.dir);
    } catch (e: any) {
      toast('选择失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  /* ---------- Flaky 追踪 ---------- */
  /**
   * 比对多次执行里同一用例的通过/失败。
   *
   * useDirs：空状态里的「自动挑两次结果比对」用它 —— 那种情况下 flakyDirs 还没选，
   * 不能只靠 state（setState 之后本函数读到的是旧值）。
   */
  const doFlaky = async (useDirs?: string[], note?: string) => {
    const picked = useDirs && useDirs.length ? useDirs : flakyDirs;
    if (picked.length < 2) {
      toast('至少选 2 次执行记录才能比对', 'warning');
      return;
    }
    setFlakyBusy(true);
    try {
      const res = await api.allureFlaky(picked);
      if (!res.ok) {
        toast(res.message || '比对失败', 'error');
        return;
      }
      setFlaky(res.flaky || []);
      setDiff(res.diff || null);
      setBugDone({});
      setDiffFold({});
      setView('flaky');
      // note：自动比对时把这俩目录名带上，用户得能核对「你说的最近是哪两个」
      const dd = res.diff;
      toast(
        `比对 ${res.runs} 次执行${note ? '（' + note + '）' : ''}，发现 ${(res.flaky || []).length} 个不稳定用例` +
          (dd && dd.summary ? `；回归对比：新增失败 ${dd.summary.newFail}、已修复 ${dd.summary.fixed}` : '')
      );
    } catch (e: any) {
      toast('比对失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setFlakyBusy(false);
    }
  };

  /**
   * 「新增失败」行右侧的「建缺陷」：往 bugs 集合写一条记录。
   *
   * 字段契约（与缺陷集合那边约定死的，别改名）：
   *   name 标题 / severity 严重级（致命/严重/一般/轻微/建议）/ status 状态（待处理/…）/ caseRef 关联用例 / note 备注。
   * 建缺陷失败不是致命错：toast 报错就完事，对比结果照常看、按钮还能再点。
   * 防连点：同时只允许一条在跑（bugBusy），建成后该条按钮置灰（bugDone）。
   */
  const createBugFromDiff = async (it: DiffItem) => {
    if (bugBusy) return;
    if (bugDone[it.key]) return;
    setBugBusy(it.key);
    try {
      const saved: any = await api.saveRecord({
        collection: 'bugs',
        data: {
          name: it.name || it.key,
          severity: '一般',
          status: '待处理',
          caseRef: it.key,
          note:
            '来自「报告分析 → Flaky 追踪 → 回归对比」：本次新增失败' +
            (it.oldStatus ? `（基准状态：${it.oldStatus}）` : '（基准里没有这条用例）') +
            (diff && diff.newDir ? `；本次报告：${diff.newDir}` : '')
        }
      });
      if (!saved || saved.conflict) {
        toast(saved ? '建缺陷失败：记录冲突，请重试' : '建缺陷失败：主进程没有返回记录', 'error');
        return;
      }
      setBugDone((prev) => ({ ...prev, [it.key]: true }));
      // 主进程偶尔只写进内存没落盘（persisted:false）：仍算建成，但得如实提醒一句
      const soft = saved && saved.persisted === false;
      toast('已建缺陷：' + (it.name || it.key) + (soft ? '（仅存内存，尚未落盘）' : ''), soft ? 'warning' : 'success');
    } catch (e: any) {
      toast('建缺陷失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setBugBusy('');
    }
  };

  /** 对比分组折叠/展开 */
  const toggleDiffGroup = (g: string) => {
    setDiffFold((prev) => ({ ...prev, [g]: !prev[g] }));
  };

  /**
   * 空态里的下一步：挑**最近两个**目录直接比对（不用先去下拉里一个个点）。
   *
   * 为什么不能像老代码那样 dirs.slice(0, 2)：dirs 是扫描顺序（主进程 walk 目录的顺序），
   * 跟「同一场景的前后两轮」没任何关系 —— 扫到的前两个完全可能是两个不相干的跑批，
   * 比出来的 flaky 是拿苹果比橘子。
   *
   * 这里按报告里最后一个用例的结束时间（tests[].stop 的最大值）挑最近两个：
   * 比目录 mtime 更贴题（mtime 会被拷贝/解压/同步重置，"最近写入"不等于"最近执行"）。
   * 代价：得先解析每个候选目录才拿得到时间（allure:scan 只回目录名，不带 mtime），
   * 所以这条路径放在用户点击之后跑，并给按钮挂 loading。
   */
  const doFlakyAuto = async () => {
    if (dirs.length < 2) {
      toast('只找到 ' + dirs.length + ' 个 allure-results：先「扫描」项目或手动选目录', 'warning');
      return;
    }
    setFlakyBusy(true);
    try {
      const entries: { dir: string; at: number }[] = [];
      let bad = 0;
      // 串行解析：并发打满主进程会同时读几十个 result 目录，机械盘上反而更慢，也让"取消"没法收场
      for (const d of dirs) {
        try {
          const r: any = await api.allureParse(d);
          if (!r || !r.ok) {
            bad++;
            continue;
          }
          const at = (r.tests || []).reduce((m: number, t: any) => Math.max(m, Number(t.stop) || 0), 0);
          entries.push({ dir: d, at });
        } catch (e) {
          bad++;
        }
      }
      const picked = pickRecentDirs(entries);
      if (picked.length < 2) {
        toast(`只有 ${picked.length} 个目录能解析出结果${bad ? `（${bad} 个解析失败）` : ''}，凑不齐 2 次执行`, 'warning');
        return;
      }
      setFlakyDirs(picked);
      await doFlaky(picked, '最近扫描的 2 个目录：' + picked.join('、'));
    } finally {
      setFlakyBusy(false);
    }
  };

  /* ---------- 过滤后的用例 ---------- */
  const filteredTests = useMemo(() => {
    if (!statusFilter) return tests;
    return tests.filter((t) => t.status === statusFilter);
  }, [tests, statusFilter]);

  /* ---------- 分页（50 条/页） ---------- */
  const pageCount = Math.max(1, Math.ceil(filteredTests.length / PAGE_SIZE));
  const pagedTests = useMemo(() => {
    const start = (Math.max(1, page) - 1) * PAGE_SIZE;
    return filteredTests.slice(start, start + PAGE_SIZE);
  }, [filteredTests, page]);

  // 过滤条件变了 / 总数变少，页码越界就把它拉回最后一页（否则会白屏一页）
  useEffect(() => {
    if (page > pageCount) setPage(pageCount);
  }, [page, pageCount]);

  /**
   * 屏幕上的结果属于当前选中的目录吗。
   *
   * 只有 true 才允许把它当「本次结果」渲染（汇总卡片 + 用例列表 + 聚类）。
   * 换目录解析失败时 slot.dir 还是旧目录 → false → 走失败态，
   * 而不是让旧目录的报告顶着新目录的标题继续显示（老 bug 就是这一条）。
   */
  const resultIsCurrent = !!data && (!slot.dir || !dir || slot.dir === dir);
  /** 解析中：还没有可展示的本次结果时给骨架行，别让人对着旧界面等 */
  const showSkeleton = parsing && !resultIsCurrent;

  /* ---------- 首次自动扫描 ---------- */
  useEffect(() => {
    doScan();
  }, []);

  /**
   * 「报告目录 + 扫描 / 选目录 / 解析 / 归档」（v0.91.2 用户批注：
   * 从页头下面搬进页头右侧，归档排在最后 = 该行最右）。
   * 这一行是这一页的全部入口参数与主操作，和标题是同一层意思，
   * 压在下面单独占一行只会把报告正文往下推。
   */
  const reportActions = (
    <>
{/*
        这一整行现在住在页头右侧（v0.91.2）。两点跟页头有关：
          ① `wrap` 会让 antd 自己折行，而折行后的那一行是**左对齐**的 ——
             归档按钮会被甩到第二行最左边（用户截图指出的位置错误）。
             所以补 justifyContent: flex-end，折行时也贴着右边。
          ② 报告目录下拉从 420 收到 300：420 加四个按钮在 1264 窗口一行放不下。
      */}
      <Space size={8} wrap style={{ width: '100%', justifyContent: 'flex-end' }}>
          <span className="muted">报告目录</span>
          <Select
            size="small"
            style={{ width: 240 }}
            /*
             * 别直接传 value={dir}：dir 初值是空串，antd 会把「''」当成「已经选了一个空值」，
             * 于是 placeholder 永远不显示，首屏看着像坏了（踩坑 #6，同 JmxPage.tsx:220）。
             * 传 undefined 才是「真的没选」。
             */
            value={dir || undefined}
            onChange={(v) => {
              setDir(v);
              doParse(v);
            }}
            placeholder={dirs.length || jmxReports.length ? '选一个目录' : '点「扫描」或「选目录」'}
            showSearch
            optionFilterProp="label"
            /*
             * 分组是必要的：两边的目录长得都像路径，混在一列里用户分不清哪个是压测跑批。
             * 组名里保留「allure-results」字样 —— 老用户是靠这个词认位置的。
             */
            options={[
              ...(jmxReports.length
                ? [
                    {
                      label: '压测跑批（JMeter）',
                      options: jmxReports.map((r: any) => ({
                        value: r.dir,
                        label: `${r.name || r.dir}${r.samples ? ` · ${r.samples} 样本` : ''}`
                      }))
                    }
                  ]
                : []),
              ...(dirs.length
                ? [{ label: 'allure-results', options: dirs.map((d) => ({ value: d, label: d })) }]
                : [])
            ]}
          />
          <Button size="small" icon={<ReloadOutlined />} onClick={doScan} loading={scanning}>
            扫描
          </Button>
          <Button size="small" icon={<FolderOpenOutlined />} onClick={doPick}>
            选目录
          </Button>
          <Button
            size="small"
            type="primary"
            icon={<ThunderboltOutlined />}
            onClick={() => doParse()}
            loading={parsing}
            disabled={!dir}
          >
            解析
          </Button>
          {/*
            归档到「测试执行」——对齐压测那个 ImportReportModal（只对 Allure 报告有意义）。
            ready 传 resultIsCurrent：summary 永远是「最近一次成功解析」的，而 dir 是下拉里当前选中的，
            两者可能对不上（换到解析失败的目录）。不门禁的话点下去 = 新目录名 + 旧统计，
            而主进程优先采用前端传的 passCount → 脏数据直接落库（P0）。
          */}
        </Space>
    </>
  );

  return (
    <div className="report-page">
      <PageHeader title={TOOL.name} desc={TOOL.desc} actions={reportActions} />
      {/*
        归档按钮（v0.91.3 用户批注）：不再挤在页头工具行里，放到内容区右上角；
        而且**没有解析结果时整块不渲染** —— 一颗永远灰着的按钮只会让人以为坏了。
        `summary` 为空 = 还没有任何成功解析；`ready` 为空 = 解析过但当前目录换了，
        那种情况仍要显示（灰掉），因为它提示的是「先点解析」，不是「没内容」。
      */}
      {mode === 'allure' && summary ? (
        <div className="report-archive-row">
          <AllureArchive dir={dir} summary={summary} ready={resultIsCurrent} onNavigate={onNavigate} />
        </div>
      ) : null}


      {/*
        压测报告（v0.80.1）：压测脚本页跑完点「查看测试报告」就落在这里。
        指标 + 按接口统计表和「导入压测报告」弹窗里的那份是同一个组件（JmxReportSummary）。
      */}
      {mode === 'jmeter' ? (
        <div className="report-jmx">
          {jmx.data ? (
            <>
              <div className="report-jmx-head">
                <div>
                  <div className="report-jmx-title">{jmx.data.name || '压测跑批'}</div>
                  <div className="muted" style={{ fontSize: 12 }}>
                    {jmx.dir}
                  </div>
                </div>
                <Space size={8}>
                  {/*
                    主次（P1）：这三个按钮里「打开 HTML 报告」才是最权威的出口 ——
                    时间序列、错误分类、APDEX 这些本页没有的视图都在里面，
                    所以它当主按钮；原文件目录是给熟手查 JSON 的后门，普通按钮；
                    「重新解析」是重试动作，不是出口，降成文字链，不跟出口抢注意力。
                  */}
                  {jmx.data.files && jmx.data.files.htmlIndex ? (
                    <Button
                      size="small"
                      type="primary"
                      icon={<FileTextOutlined />}
                      onClick={() => api.jmxOpenFile(jmx.data.files.htmlIndex)}
                    >
                      打开 HTML 报告
                    </Button>
                  ) : null}
                  <Button size="small" icon={<FolderOpenOutlined />} onClick={() => api.jmxReveal(jmx.dir)}>
                    打开原文件目录
                  </Button>
                  <Button size="small" type="link" onClick={() => doParseJmx(jmx.dir)} loading={parsing}>
                    重新解析
                  </Button>
                </Space>
              </div>
              <JmxReportSummary report={jmx.data} />

            {/*
             * v1.0.4：压测报告的 AI 解读入口。
             *
             * 之前**只在 allure 模式**下才有「让模型加注脚」—— 压测报告（jmeter 模式）
             * 走的是采样器统计表，从来没有 AI 入口。用户 mock 了带失败的压测报告也找不到。
             *
             * 现在把「错误率 > 0 的采样器」当作可解读分组，复用同一个面板与同一个通道。
             * 放在统计表**下面**：先让人看清哪些接口在错，再问模型为什么。
             */}
            {jmxNoteInputs.length ? (
              <AiClusterNotesPanel
                clusters={jmxNoteInputs}
                reportName={jmx.data.name || shortDir(jmx.dir)}
                onNotes={setJmxAiNotes}
              />
            ) : jmx.data ? (
              <div className="ai-cluster-no-note">
                <span className="ai-cluster-no-note-tag">AI 解读</span>
                这份压测报告没有失败的采样器（错误率全是 0），所以没有可解读的地方。
                出现失败采样器后这里会给出「让模型加注脚」。
              </div>
            ) : null}

            {/*
             * v1.0.4：注脚按采样器名渲染在统计表下面。
             * 不复用 allure「贴进聚类卡」的写法 —— 压测这边没有卡片，
             * 而改 JmxReportSummary 会连带影响「导入压测报告」弹窗（它也用那个组件）。
             */}
            {Object.keys(jmxNoteByKey).length ? (
              <div className="report-jmx-notes">
                {Object.keys(jmxNoteByKey).map((k) => (
                  <div className="report-jmx-note-item" key={k}>
                    <div className="report-jmx-note-key mono">{k}</div>
                    <ClusterNoteLine
                      note={jmxNoteByKey[k]}
                      model={(jmxAiNotes as any).model}
                      at={(jmxAiNotes as any).at}
                      ms={(jmxAiNotes as any).ms}
                      refLabel="采样器"
                      refId={k}
                    />
                  </div>
                ))}
              </div>
            ) : null}
              <Alert
                type="info"
                showIcon
                style={{ marginTop: 12 }}
                message="这是 JMeter 自己跑出来的结果"
                description={
                  <div>
                    <div>指标来自 result.jtl / statistics.json（和「导入压测报告」同一套解析，不是另算一份）。</div>
                    <div style={{ marginTop: 4 }}>
                      分位数按 JMeter 的取整规则计算，与 JMeter 自带的 HTML 报告同口径 ——
                      同一份 jtl，两边数字应该对得上；对不上就是解析有问题，请反馈。
                    </div>
                  </div>
                }
              />
            </>
          ) : (
            /* 失败不清屏：上一次解析成功的报告还在就继续显示，上面多一条错误说明 */
            <StateEmpty
              title={jmx.error ? '这份压测报告没解析出来' : '正在解析压测报告'}
              desc={
                jmx.error ||
                '目录里要有 result.jtl 或 html-report/statistics.json —— JMeter 跑完默认就在跑批目录里'
              }
              action={
                jmx.error ? (
                  <Button size="small" onClick={() => doParseJmx(jmx.dir)}>
                    再试一次
                  </Button>
                ) : undefined
              }
            />
          )}
          {jmx.error && jmx.data ? (
            <Alert
              type="error"
              showIcon
              style={{ marginTop: 10 }}
              message="重新解析失败，下面是上一次成功的结果"
              description={jmx.error}
            />
          ) : null}
        </div>
      ) : null}

      {/*
        三态顺序：解析中（骨架） → 失败态（带重试 + 详情） → 空态（带下一步） → 结果。
        判据是「有没有属于当前目录的本次结果」，不是「tests 数组空不空」——
        空数组 + 一次失败以前会被渲染成「还没有解析结果」，那是在替后端撒谎（其实是没读到）。
      */}
      {mode === 'jmeter' ? null : showSkeleton ? (
        <div className="report-empty">
          <LoadingRows rows={8} bordered={false} label="正在解析 allure-results" />
        </div>
      ) : !resultIsCurrent ? (
        <div className="report-empty">
          <StateEmpty
            size="page"
            kind={slot.error ? 'failed' : 'no-data'}
            object="解析结果"
            desc={
              slot.error
                ? slot.data && slot.dir && slot.dir !== dir
                  ? // 换目录又失败：旧的还在 state 里，但要明说它是别的目录的，别说成「这次的」
                    '这次没解析出来（' +
                    slot.error +
                    '）。上次成功的还是「' +
                    shortDir(slot.dir) +
                    '」的结果 —— 换回那个目录再解析就能看到，数据没丢'
                  : slot.error + '：目录选错、不是 allure-results、或 summary 文件损坏都可能，换个目录或再试一次'
                : '点「扫描」找项目里的 allure-results 或压测结果目录，也可以「选目录」手动指定'
            }
            detail={slot.error ? slot.detail || undefined : undefined}
            action={{ label: slot.error ? '重试' : '扫描项目', onClick: slot.error ? () => doParse() : doScan }}
            secondary={{ label: '选目录', onClick: doPick }}
          />
        </div>
      ) : tests.length === 0 ? (
        /* 解析成功但这个目录里 0 个用例：这是真的「空」，和读失败要分开 */
        <div className="report-empty">
          <StateEmpty
            size="page"
            kind="no-data"
            object="用例"
            desc="目录解析成功了，但里面一个用例都没有：确认这个目录是本次执行产出的 allure-results（不是空目录、也没被清空）"
            action={{ label: '重读这个目录', onClick: () => doParse() }}
            secondary={{ label: '选目录', onClick: doPick }}
          />
        </div>
      ) : (
        <>
          {/*
            失败时：本次结果还在（同一目录），只压一条错误条并写清「下面是上次的」。
            失败不清屏 —— 一次解析失败不该把用户正在看的报告全丢掉，但也绝不能
            让旧数据冒充本次结果，所以 staleLabel 必须给。
          */}
          {slot.error ? (
            <StateError
              message={slot.error}
              detail={slot.detail || undefined}
              staleLabel={slot.at ? '下面还是 ' + fmtClock(slot.at) + ' 的结果' : ''}
              onRetry={() => doParse()}
              style={{ marginBottom: 8 }}
            />
          ) : null}
          {/* 汇总 */}
          <div className="report-summary">
            <div className="report-stat">
              <div className="report-stat-value">{summary.total}</div>
              <div className="report-stat-label">总数</div>
            </div>
            <div className="report-stat">
              <div className="report-stat-value" style={{ color: 'var(--success)' }}>
                {summary.passed}
              </div>
              <div className="report-stat-label">通过</div>
            </div>
            <div className="report-stat">
              <div className="report-stat-value" style={{ color: 'var(--danger)' }}>
                {summary.failed}
              </div>
              <div className="report-stat-label">失败</div>
            </div>
            <div className="report-stat">
              <div className="report-stat-value" style={{ color: 'var(--warning)' }}>
                {summary.broken}
              </div>
              <div className="report-stat-label">异常</div>
            </div>
            <div className="report-stat">
              <div className="report-stat-value">{fmtMs(summary.duration)}</div>
              <div className="report-stat-label">总耗时</div>
            </div>
            <div className="report-stat">
              <div className="report-stat-value">
                {summary.total ? Math.round((summary.passed / summary.total) * 100) : 0}%
              </div>
              <div className="report-stat-label">通过率</div>
            </div>
          </div>

          {/* 视图切换 */}
          <div className="report-view-bar">
            <Segmented
              size="small"
              value={view}
              onChange={(v) => setView(v as any)}
              options={[
                { label: `失败聚类 (${clusters.length})`, value: 'clusters' },
                { label: `用例 (${tests.length})`, value: 'tests' },
                { label: `Flaky (${flaky.length})`, value: 'flaky' }
              ]}
            />
            {view === 'tests' ? (
              <Select
                size="small"
                style={{ width: 120 }}
                value={statusFilter}
                onChange={(v) => {
                  setStatusFilter(v);
                  setPage(1);
                }}
                options={[
                  { value: '', label: '全部状态' },
                  { value: 'passed', label: '通过' },
                  { value: 'failed', label: '失败' },
                  { value: 'broken', label: '异常' },
                  { value: 'skipped', label: '跳过' }
                ]}
              />
            ) : null}
          </div>

          {/* 失败聚类 */}
          {view === 'clusters' ? (
            <div className="report-clusters">
              {!clusters.length ? (
                <>{/* 好消息：报告没有失败，用绿框 */}
                <Alert type="success" showIcon message="没有失败用例" />
                {/*
                 * v1.0.3：AI 那条**单独说**，不塞进绿框。
                 *
                 * 原来把「所以没有可加注脚的地方」写进 success Alert 的 description，
                 * 语义混在同一个框里：绿框在报好消息，附言却在讲某个功能用不了。
                 * 参照 AllureArchive 的做法（不能归档时单独 toast 说清原因，
                 * 注释原话「只给一个灰按钮，用户会以为是软件坏了」）——
                 * 不可用说明应当独立成句，用中性样式。
                 */}
                <div className="ai-cluster-no-note">
                  <span className="ai-cluster-no-note-tag">AI 加注脚</span>
                  没有失败聚类，所以这里没有「让模型加注脚」。跑出失败用例后重新导入报告即可。
                </div>
              </>
              ) : (
                clusters.map((c, i) => (
                  <div className="cluster-card" key={i}>
                    <div className="cluster-head">
                      <Tag color="red">{c.count} 个用例</Tag>
                      <span className="cluster-pattern mono">{c.pattern}</span>
                    </div>
                    <div className="cluster-sample muted">{c.sample}</div>
                    {/*
                      模型注脚（阶段 5）：**只加不改** —— 上面那行模式、命中数、
                      样本、下面的用例列表全是既有聚类的原样输出，这里只多一行批注。
                      没有注脚（没点、没配、这一类模型没写）时整行不渲染，卡片和现在一模一样。
                    */}
                    {aiNotes && noteByKey[c.key] ? (
                      <ClusterNoteLine
                        note={noteByKey[c.key]}
                        model={aiNotes.model}
                        at={aiNotes.at}
                        ms={aiNotes.ms}
                        refLabel="失败聚类"
                        refId={'第 ' + (i + 1) + ' 类'}
                      />
                    ) : null}
                    <details className="cluster-details">
                      <summary>展开 {c.count} 个用例</summary>
                      <ul>
                        {c.tests.map((t: any) => (
                          <li key={t.id}>
                            <Tag color={t.status === 'broken' ? 'orange' : 'red'} style={{ marginRight: 6 }}>
                              {t.status === 'broken' ? '异常' : '失败'}
                            </Tag>
                            {t.name}
                          </li>
                        ))}
                      </ul>
                    </details>
                  </div>
                ))
              )}

              {/*
                阶段 5「压测报告解读」的入口：**紧挨在最后一张聚类卡下面**，放在同一个滚动列里。
                为什么不放在 .report-clusters 外面：那个容器是 flex:1（撑满整页高度），
                放外面会被顶到页面最底下，离聚类卡隔着半屏空白 —— 那不叫「紧挨着」。
                · 没配 / 关着 → 面板自己返回 null，这里一个节点都不多（关掉时逐像素一致靠的就是这条）；
                · 不给外层加 margin：版式由面板自己的 padding 撑。
              */}
              {noteInputs.length ? (
                <AiClusterNotesPanel clusters={noteInputs} reportName={shortDir(dir)} onNotes={setAiNotes} />
              ) : null}
            </div>
          ) : null}

          {/* 用例列表（50 条/页，分页见列表下方） */}
          {view === 'tests' ? (
            <div className="report-tests">
              {pagedTests.map((t) => {
                const m = statusMeta(t.status);
                const open = openId === t.id;
                return (
                  // 用 Fragment 而不是再包一层 div：.report-test-row 的
                  // border-bottom / :last-child 分隔线规则要维持原样
                  <React.Fragment key={t.id}>
                    {/* 整行可点：展开「用例详情」，失败用例点开就能看到挂在哪一步 */}
                    <div
                      className={'report-test-row' + (open ? ' is-open' : '')}
                      role="button"
                      tabIndex={0}
                      aria-expanded={open}
                      title={open ? '收起用例详情' : '展开用例详情（步骤 / 失败信息）'}
                      style={{ cursor: 'pointer' }}
                      onClick={() => setOpenId(open ? '' : t.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setOpenId(open ? '' : t.id);
                        }
                      }}
                    >
                      {/* 展开箭头原来 10px + #9aa0b4（2.61:1）：字太小、色太浅，
                          归到 --fs-xs / --muted 这一档 */}
                      <span className="report-test-toggle" style={{ flex: '0 0 auto', fontSize: 11, color: 'var(--muted)' }}>
                        {open ? <DownOutlined /> : <RightOutlined />}
                      </span>
                      <span className="report-test-icon" style={{ color: m.color }}>
                        {m.icon}
                      </span>
                      <span className="report-test-name">{t.name}</span>
                      {/* 「挂在哪一步」列：扫一眼就知道问题位置，不用点进去 */}
                      {t.firstFailedStep ? (
                        <Tooltip title={'挂在这一步：' + t.firstFailedStep}>
                          <span
                            className="report-test-step"
                            style={{
                              flex: '0 1 auto',
                              minWidth: 0,
                              maxWidth: 200,
                              fontSize: 12,
                              color: 'var(--danger)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap'
                            }}
                          >
                            挂在：{t.firstFailedStep}
                          </span>
                        </Tooltip>
                      ) : null}
                      <span className="report-test-class muted mono">{t.testClass}</span>
                      <span className="report-test-dur muted">{fmtMs(t.duration)}</span>
                      {/*
                        失败 / 异常用例行内直接给「定位」：不用先展开就能跳源码。
                        行本身可点（展开详情），所以这里必须 stopPropagation。
                      */}
                      {isFailedLike(t.status) ? (
                        <Tooltip title="在项目中定位这条用例的源文件">
                          <span
                            role="button"
                            tabIndex={0}
                            aria-label="在项目中定位源文件"
                            className="report-test-locate"
                            style={{
                              flex: '0 0 auto',
                              display: 'inline-flex',
                              alignItems: 'center',
                              fontSize: 12,
                              color: 'var(--primary-text)',
                              cursor: 'pointer'
                            }}
                            onClick={(e) => {
                              e.stopPropagation();
                              void doLocate(t);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                e.stopPropagation();
                                void doLocate(t);
                              }
                            }}
                          >
                            {locating === t.id ? '定位中…' : <AimOutlined />}
                          </span>
                        </Tooltip>
                      ) : null}
                      {t.message ? (
                        <Tooltip title={t.message}>
                          <span className="report-test-msg muted">{t.message.split('\n')[0]}</span>
                        </Tooltip>
                      ) : null}
                    </div>

                    {/* 用例详情：步骤 → 失败信息 → trace */}
                    {open ? (
                      <div
                        className="report-test-detail"
                        style={{
                          padding: '4px 14px 12px 34px',
                          background: 'var(--bg-subtle)',
                          borderBottom: '1px solid var(--line-faint)'
                        }}
                      >
                        <div className="report-detail-head" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <span className="report-detail-label" style={{ fontSize: 12, color: 'var(--muted)' }}>
                            用例详情
                          </span>
                          <span className="report-detail-name" style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-body)' }}>
                            {t.name}
                          </span>
                          <Tag
                            color={
                              t.status === 'passed'
                                ? 'green'
                                : t.status === 'failed'
                                  ? 'red'
                                  : t.status === 'broken'
                                    ? 'orange'
                                    : 'default'
                            }
                          >
                            {m.label}
                          </Tag>
                          {/* 失败用例的「在项目中定位」：定位后按钮留在原地，方便再复制一次 */}
                          {isFailedLike(t.status) ? (
                            <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 6 }}>
                              <Button
                                size="small"
                                icon={<AimOutlined />}
                                loading={locating === t.id}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void doLocate(t);
                                }}
                              >
                                在项目中定位
                              </Button>
                              {located[t.id] ? (
                                <Button
                                  size="small"
                                  icon={<CopyOutlined />}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void copyLocated(t.id);
                                  }}
                                >
                                  复制文件:行
                                </Button>
                              ) : null}
                            </span>
                          ) : null}
                        </div>
                        <div className="report-detail-meta muted" style={{ fontSize: 12, marginTop: 2 }}>
                          {[t.suite, t.feature, fmtMs(t.duration)].filter(Boolean).join(' · ')}
                        </div>

                        {/* 定位结果：路径 + 行号（行号来自失败堆栈，不猜） */}
                        {located[t.id] ? (
                          <div
                            className="report-detail-src muted"
                            style={{ fontSize: 12, marginTop: 4 }}
                            title={located[t.id].file}
                          >
                            源码：<span className="mono">{shortFile(located[t.id].file)}</span>
                            {located[t.id].line ? <span className="mono">:{located[t.id].line}</span> : null}
                            <span style={{ marginLeft: 6 }}>
                              {located[t.id].line
                                ? '（只到文件：已在文件管理器选中，「文件:行」已复制，粘到 IDE 里能跳）'
                                : '（只到文件：这条用例的堆栈里没有行号）'}
                            </span>
                          </div>
                        ) : null}

                        <StepsList
                          steps={t.steps}
                          summary={t.stepSummary}
                          firstFailedStep={t.firstFailedStep}
                          truncated={t.stepsTruncated}
                          truncatedReason={t.stepsTruncatedReason}
                        />

                        {t.message || t.trace ? (
                          <div className="report-detail-fail" style={{ marginTop: 6 }}>
                            <div className="report-detail-fail-title" style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-body)' }}>
                              失败信息
                            </div>
                            {t.message ? (
                              <div
                                className="report-detail-msg"
                                style={{
                                  fontSize: 13,
                                  color: 'var(--danger)',
                                  whiteSpace: 'pre-wrap',
                                  wordBreak: 'break-all',
                                  margin: '4px 0'
                                }}
                              >
                                {t.message}
                              </div>
                            ) : null}
                            {t.trace ? (
                              <details className="report-detail-trace">
                                <summary style={{ fontSize: 12, color: 'var(--primary)', cursor: 'pointer' }}>
                                  展开 trace
                                </summary>
                                {/*
                                  堆栈：统一代码块（行号 + 语法高亮）。语言自动识别 ——
                                  Java 堆栈会被认成 java，其它语言的堆栈退化成纯文本，不会染色出错。
                                */}
                                <div style={{ marginTop: 6 }}>
                                  <CodeBlock code={t.trace} copyable={false} maxHeight={220} />
                                </div>
                              </details>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </React.Fragment>
                );
              })}
              {/*
                分页：原来全量渲染，几千条用例一次性进 DOM，点开/展开都卡。
                只在超过一页时出现，避免小报告多一条没用的控件。
              */}
              {filteredTests.length > PAGE_SIZE ? (
                <div
                  className="report-pager"
                  style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', padding: '8px 2px' }}
                >
                  <Pagination
                    size="small"
                    current={page}
                    pageSize={PAGE_SIZE}
                    total={filteredTests.length}
                    showSizeChanger={false}
                    onChange={setPage}
                    showTotal={(total) => '共 ' + total + ' 条 / ' + PAGE_SIZE + ' 条每页'}
                  />
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Flaky */}
          {view === 'flaky' ? (
            <div className="report-flaky">
              <Alert
                type="info"
                showIcon
                style={{ marginBottom: 10 }}
                message="Flaky 追踪需要多次执行记录"
                description={
                  <div>
                    <div style={{ marginBottom: 6 }}>
                      选 2 个以上 allure-results 目录（不同时间的执行），比对同一用例的通过/失败。
                    </div>
                    <Space size={6} wrap>
                      <Select
                        size="small"
                        mode="multiple"
                        style={{ minWidth: 400 }}
                        value={flakyDirs}
                        onChange={setFlakyDirs}
                        placeholder="选多个 allure-results 目录"
                        options={dirs.map((d) => ({ value: d, label: d }))}
                      />
                      <Button
                        size="small"
                        type="primary"
                        icon={<BugOutlined />}
                        /* 包一层：doFlaky 的第一个参数是「用哪些目录」，直接传会被 antd 塞进一个 MouseEvent */
                        onClick={() => doFlaky()}
                        loading={flakyBusy}
                        disabled={flakyDirs.length < 2}
                      >
                        比对
                      </Button>
                    </Space>
                  </div>
                }
              />

              {/*
                回归对比（v1.16.0）：原来只比「过/挂交替」的 flaky，现在把最近两份报告
                完整比一遍 —— 新增失败 / 已修复 / 仍失败 / 新增通过，新增失败可一键建缺陷。
                数据来自 allure:flaky 返回的 diff 字段（shared/reportDiff.js 算的），不另开入口。
              */}
              {diff ? (
                <div className="rdiff">
                  <div className="rdiff-cards">
                    <DiffReportCard
                      tag="基准"
                      hint="较早的一份 · 当参照"
                      dir={diff.oldDir || flakyDirs[0] || ''}
                      stats={diff.oldStats}
                    />
                    <div className="rdiff-vs">→</div>
                    <DiffReportCard
                      tag="本次"
                      hint="较新的一份 · 看变化"
                      dir={diff.newDir || flakyDirs[flakyDirs.length - 1] || ''}
                      stats={diff.newStats}
                    />
                  </div>

                  <div className="rdiff-summary">
                    <span className="rdiff-chip rdiff-chip-newfail">
                      <b>+{diff.summary.newFail}</b> 新增失败
                    </span>
                    <span className="rdiff-chip rdiff-chip-fixed">
                      <b>{diff.summary.fixed}</b> 已修复
                    </span>
                    <span className="rdiff-chip rdiff-chip-stillfail">
                      <b>{diff.summary.stillFail}</b> 仍失败
                    </span>
                    <span className="rdiff-chip rdiff-chip-newpass">
                      <b>+{diff.summary.newPass}</b> 新增通过
                    </span>
                  </div>

                  {/* 1) 新增失败：逐条列，右侧「建缺陷」 */}
                  <div className="rdiff-group">
                    <button type="button" className="rdiff-group-head" onClick={() => toggleDiffGroup('newFail')}>
                      {diffFold.newFail ? <RightOutlined /> : <DownOutlined />}
                      <span className="rdiff-group-title rdiff-tone-newfail">新增失败</span>
                      <span className="rdiff-group-count">{diff.summary.newFail}</span>
                    </button>
                    {!diffFold.newFail ? (
                      (diff.newFail || []).length ? (
                        <div className="rdiff-list">
                          {(diff.newFail || []).map((it) => (
                            <div className="rdiff-row rdiff-row-newfail" key={it.key}>
                              <div className="rdiff-row-main">
                                <span className="rdiff-row-name">{it.name}</span>
                                <span className="rdiff-row-sub">
                                  {[it.key !== it.name ? it.key : '', it.suite].filter(Boolean).join(' · ') ||
                                    (it.oldStatus
                                      ? diffStatusLabel(it.oldStatus) + ' → ' + diffStatusLabel(it.status)
                                      : '基准里没有这条用例')}
                                </span>
                              </div>
                              <Button
                                size="small"
                                danger
                                icon={<BugOutlined />}
                                loading={bugBusy === it.key}
                                disabled={!!bugBusy || !!bugDone[it.key]}
                                onClick={() => createBugFromDiff(it)}
                              >
                                {bugDone[it.key] ? '已建缺陷' : '建缺陷'}
                              </Button>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="rdiff-empty">这次没有新增失败，稳</div>
                      )
                    ) : null}
                  </div>

                  {/* 2) 仍失败 / 已修复 / 新增通过：同样的折叠头，空组也留一行小字 */}
                  {(
                    [
                      { id: 'stillFail', title: '仍失败', tone: 'stillfail', empty: '这次没有一直挂着的用例' },
                      { id: 'fixed', title: '已修复', tone: 'fixed', empty: '这次没有修好的用例' },
                      { id: 'newPass', title: '新增通过', tone: 'newpass', empty: '这次没有新增通过的用例' }
                    ] as const
                  ).map((g) => {
                    const items = diff[g.id] || [];
                    const folded = !!diffFold[g.id];
                    return (
                      <div className="rdiff-group" key={g.id}>
                        <button type="button" className="rdiff-group-head" onClick={() => toggleDiffGroup(g.id)}>
                          {folded ? <RightOutlined /> : <DownOutlined />}
                          <span className={'rdiff-group-title rdiff-tone-' + g.tone}>{g.title}</span>
                          <span className="rdiff-group-count">{diff.summary[g.id]}</span>
                        </button>
                        {!folded ? (
                          items.length ? (
                            <div className="rdiff-list">
                              {items.map((it) => (
                                <div className={'rdiff-row rdiff-row-' + g.id} key={it.key}>
                                  <div className="rdiff-row-main">
                                    <span className="rdiff-row-name">{it.name}</span>
                                    {[it.key !== it.name ? it.key : '', it.suite].filter(Boolean).length ? (
                                      <span className="rdiff-row-sub">
                                        {[it.key !== it.name ? it.key : '', it.suite].filter(Boolean).join(' · ')}
                                      </span>
                                    ) : null}
                                  </div>
                                  <span className="rdiff-status">
                                    {diffStatusLabel(it.oldStatus)} → {diffStatusLabel(it.status)}
                                  </span>
                                </div>
                              ))}
                            </div>
                          ) : (
                            <div className="rdiff-empty">{g.empty}</div>
                          )
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : flaky.length ? (
                <div className="rdiff-empty rdiff-empty-top">
                  回归对比：至少要有 2 份解析成功的报告才能比出新增失败 / 已修复（当前只解析成功 1 份）
                </div>
              ) : null}

              {flaky.length ? (
                flaky.map((f, i) => (
                  <div className="flaky-row" key={i}>
                    <div className="flaky-name">{f.name}</div>
                    <div className="flaky-history">
                      {f.history.map((s, j) => {
                        const m = statusMeta(s);
                        return (
                          <Tooltip key={j} title={m.label}>
                            <span className="flaky-dot" style={{ background: m.color }} />
                          </Tooltip>
                        );
                      })}
                    </div>
                    <Tag color="orange">不稳定</Tag>
                  </div>
                ))
              ) : diff ? (
                <div className="rdiff-empty rdiff-noflaky">这次没有发现过/挂交替的不稳定用例</div>
              ) : (
                /*
                  空态必须给出路：自动挑**最近两个**目录比一次（按报告里的执行时间，不是扫描顺序），
                  按钮文案写明"最近扫描的 2 个"，跟 doFlakyAuto 里实际取的口径一致 —— 别让
                  用户以为比对的是列表里排最前面的两个。
                */
                <StateEmpty
                  kind="no-data"
                  object="比对结果"
                  desc="还没比对过：要 2 次以上不同时间的执行记录，才能看出同一条用例是不是时好时坏"
                  action={{ label: '用最近扫描的 2 个目录比对', onClick: doFlakyAuto }}
                  secondary={{ label: '选目录', onClick: doPick }}
                />
              )}
            </div>
          ) : null}
        </>
      )}

      {/*
        多个同名测试类（不同包）时让用户自己选。
        不替他挑「第一个」：挑错了定位到另一个包的同名类，比不定位更浪费排查时间。
      */}
      <Modal
        open={!!picker}
        title="选一个源文件"
        onCancel={() => setPicker(null)}
        footer={
          <Button onClick={() => setPicker(null)}>取消</Button>
        }
        width={DIALOG_W.md}
      >
        {picker ? (
          <div>
            <div className="muted" style={{ marginBottom: 10, fontSize: 12 }}>
              「{picker.testClass}」在项目里对上 {picker.matches.length} 个文件，选一个定位（只在文件管理器里选中，不会改文件）：
            </div>
            {picker.matches.map((mm, i) => (
              <div
                key={i}
                style={{
                  border: '1px solid var(--line)',
                  borderRadius: 6,
                  padding: '8px 10px',
                  marginBottom: 8,
                  cursor: 'pointer'
                }}
                role="button"
                tabIndex={0}
                onClick={() => {
                  void revealFound(picker.testId, mm);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    void revealFound(picker.testId, mm);
                  }
                }}
              >
                <div className="mono" style={{ fontSize: 13, color: 'var(--text-body)' }}>
                  {mm.fqcn || mm.className}
                  {mm.line ? <span className="muted"> : {mm.line}</span> : null}
                </div>
                <div className="muted mono" style={{ fontSize: 12, marginTop: 2, wordBreak: 'break-all' }}>
                  {mm.file}
                </div>
              </div>
            ))}
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
