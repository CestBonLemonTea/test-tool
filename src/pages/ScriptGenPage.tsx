import React, { useEffect, useMemo, useState } from 'react';
import { Button, Input, InputNumber, Select, Alert, Space, Segmented, Checkbox, Tag, Modal, Popover } from 'antd';
import {
  PlayCircleOutlined,
  SaveOutlined,
  CopyOutlined,
  DatabaseOutlined,
  ReloadOutlined,
  PlusOutlined,
  DeleteOutlined,
  WarningOutlined,
  ReadOutlined,
  ArrowRightOutlined,
  InfoCircleOutlined,
  CloseOutlined
} from '@ant-design/icons';
import api from '../api';
import type { JmxSaveResult } from '../api';
import { toast } from '../msg';
import PageHeader from '../components/PageHeader';
import StateEmpty from '../components/states/StateEmpty';
import ScriptTemplatesDrawer from '../components/ScriptTemplatesDrawer';
import CodeBlock from '../components/CodeBlock';
import type { CodeLintIssue } from '../components/CodeBlock';
import { lintCode } from '../../shared/codeLint.js';
import { takeJmxHandoff } from '../features/jmx/handoff';
import type { JmxHandoff } from '../features/jmx/handoff';
// 「测试数据」→「脚本生成」的 CSV 交接（文件 / 变量名 / 跳过首行）
import { takeCsvHandoff, csvVariableNames, headerHint } from '../features/jmx/csvHandoff';
import type { CsvHandoff } from '../features/jmx/csvHandoff';
// 并发场景预设 + 集合点校验（和生成器用的是同一份判断）
import { SCENARIOS, applyScenario, checkSync } from '../../shared/jmxPresets';
import * as JMX_ELEMENTS from '../../shared/jmxElements';
import { nativeOf } from '../../shared/scriptTemplates';
import { TOOLS } from '../../shared/collections';
import AiReviewPanel from '../components/ai/AiReviewPanel';
import type { OnNavigate } from '../route';

/**
 * 页头文案（U1）：读 shared/collections.js 的 TOOLS —— 侧栏「自动化」组那 5 条就是它，
 * 页头和侧栏从此是同一份文案，不是两份。
 * 找不到时退回写死的兜底文案：宁可文案旧半句，也不要页面顶上出现一个空白标题。
 */
const TOOL = TOOLS.find((t: any) => t.key === 'scriptgen') || {
  name: '脚本生成',
  desc: 'JMeter .jmx + MySQL/SQLite 快照清理 SQL'
};

/**
 * `jmxgen:save` 的回包 + 同名确认字段（M1）。
 *
 * 为什么不在 platform/api.ts 的 JmxSaveResult 里直接加 `needConfirm`：
 * 那份类型是**已冻结**的契约（注释里写明「只新增可选项，老调用照旧」），
 * 一次界面改动去动公共契约，会让另外 3 个副本（preload / mockApi / ipc）一起对不上。
 * 这里用局部类型把主进程真正会回的字段说出来，够了。
 */
type JmxSaveReply = JmxSaveResult & {
  needConfirm?: boolean;
  /** 生成器算出来的提醒（v0.76.3：集合人数凑不满、CSV 不在同目录等） */
  warnings?: string[];
  /** CSV 被复制到脚本目录后的完整路径（空 = 没复制） */
  csvCopiedTo?: string;
};

/** 同名文件三选的结果 */
type OverwriteChoice = 'overwrite' | 'saveas' | 'cancel';

/**
 * 同名 .jmx 已存在时的三选确认（覆盖 / 另存到别的目录 / 取消）。
 *
 * 为什么必须问（M1）：
 *   这个文件用户会用 JMeter GUI 手改（改线程数、加断言），而「保存到文件」很可能被再点一次。
 *   以前主进程 writeFileSync 会无声地把他改的抹掉 —— 界面上还报成功。
 *
 * 为什么用 Modal.confirm 而不是再写一个受控 <Modal>：
 *   仓库里「写文件前确认」的既有写法就是 Modal.confirm（JmxPage:785、SettingsPage:326），
 *   多点一次少一套状态机。antd 的 confirm 默认只给两个按钮，第三个「另存为」放进 footer
 *   （ConfirmDialog 源码里 footer 传 ReactNode 会整块替换默认按钮组）。
 *
 * 为什么自己攒 Promise 而不是用它的 onOk：
 *   onOk 只有「确定」一条路；这里三个按钮地位相同，靠 onOk/onCancel 分不出来。
 */
function askOverwriteChoice(file: string, filename: string): Promise<OverwriteChoice> {
  return new Promise<OverwriteChoice>((resolve) => {
    /** 只认第一次裁决：destroy 与 onCancel 可能先后都到（都到也只是同一个答案） */
    let settled = false;
    const pick = (choice: OverwriteChoice) => {
      if (settled) return;
      settled = true;
      resolve(choice);
    };
    let dlg: { destroy: () => void } | null = null;
    const choose = (choice: OverwriteChoice) => {
      pick(choice);
      if (dlg) dlg.destroy();
    };

    dlg = Modal.confirm({
      title: '这个目录里已经有同名脚本了',
      icon: <WarningOutlined />,
      width: 520,
      content: (
        <div style={{ fontSize: 13, lineHeight: 1.8 }}>
          <div className="mono" style={{ fontSize: 12, wordBreak: 'break-all', marginBottom: 8 }}>
            {file || filename}
          </div>
          <div>
            <b>覆盖</b>：先把它备份成 <span className="mono">{filename}.bak</span> 再写新内容。
            哪天想找回「用 JMeter GUI 手改过的那一版」，只能从 .bak 里拿。
          </div>
          <div style={{ marginTop: 4 }}>
            <b>另存到别的目录</b>：换一个目录写，原文件一个字节都不动。
          </div>
          <div style={{ marginTop: 4 }}>
            <b>取消</b>：什么都不写，你填的表单原样留着。
          </div>
        </div>
      ),
      // 三个按钮地位相同，所以整块换掉默认的「确定 / 取消」组
      footer: (
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Button key="cancel" onClick={() => choose('cancel')}>
            取消
          </Button>
          {/*
            主按钮给「另存到别的目录」，不是「覆盖」：
            主进程那个原生框的默认项也是它（resolveOverwrite 里 defaultId: 1、cancelId: 2）。
            两边默认项一致，才不会「界面里回车一下抹掉手改的稿子，原生框里回车只是换个目录」。
          */}
          <Button key="overwrite" danger onClick={() => choose('overwrite')}>
            覆盖（先留 .bak）
          </Button>
          <Button key="saveas" type="primary" onClick={() => choose('saveas')}>
            另存到别的目录
          </Button>
        </div>
      ),
      // 右上角关闭 / ESC / 点遮罩 = 取消：不写文件、不提示成功
      onCancel: () => pick('cancel')
    });
  });
}

type Tab = 'jmx' | 'sql';

/**
 * 附加 JSR223 代码。
 *
 * 为什么这里要能做（v0.44.0 用户反馈「JMeter 脚本无法编辑断言」）：
 *   之前生成器只会写死「响应断言-状态码200」和「持续时间断言」，
 *   用户想加一条业务断言只能生成完再去 JMeter GUI 里手工拖一个元件。
 *   现在把脚本模板里的 Groovy 直接带进生成流程，生成出来就是能跑的脚本。
 *
 * type 与 shared/jmxgen.js 的 extraElements.type 一一对应：
 *   assertion = JSR223 断言 / pre = JSR223 前置处理器 / post = JSR223 后置处理器
 */
type ExtraType = 'assertion' | 'pre' | 'post';

type ExtraElement = {
  /** 行键：删中间一行时不让后面的输入框错位复用 */
  id: number;
  type: ExtraType;
  code: string;
  /** 来源模板名（写进 jmx 的 testname，JMeter 树里好认；手填的为空） */
  name?: string;
};

/** 附加代码行自增 id（只在前端当 React key） */
let extraSeq = 0;

/**
 * 附加原生元件。
 *
 * 为什么要有这一层（v0.77.0）：
 *   用户反馈「附加代码生成出来效果十分糟糕」—— 把 Groovy 脚本塞进 jmx 之后，
 *   token 提取挂到了每个接口上，第二个接口响应里没有该字段，
 *   就把上一个接口拿到的 token 覆盖掉了，后面全带着坏 token 跑。
 *   而这些事 JMeter 本来就有原生元件能做（JSON 提取器 / JSON 断言 / 状态码断言
 *   / 响应体断言 / 响应时间断言），生成元件比生成代码可靠得多：
 *   元件不会覆盖变量、在 JMeter 树里能直接改、报告里也认得。
 *
 * appliesTo：'' = 每个接口都挂；'0' / '1' = 只挂第 N+1 个接口。
 * 生成器侧（shared/jmxgen.js pickNatives）负责按它过滤。
 */
type NativeElement = {
  id: number;
  /** 元件 key，对应 shared/jmxElements.js 的 ELEMENTS */
  kind: string;
  values: Record<string, any>;
  appliesTo: string;
};

/** 附加元件行自增 id */
let nativeSeq = 0;

const EXTRA_OPTIONS = [
  { value: 'pre', label: '前置处理' },
  { value: 'assertion', label: '断言' },
  { value: 'post', label: '后置处理' }
];

/**
 * 一个可折叠的配置分组（脚本生成页专用）。
 *
 * 为什么要分组：这一页原来把接口、并发、集合点、CSV、附加元件、附加代码
 * 十五个字段平铺成一列，找「保存」要滚三四屏。分组后每组一行标题，
 * 标题右边直接写当前值摘要 —— **收起不等于看不见**，而且一屏就能扫完「现在配的是什么」。
 *
 * 为什么不用 antd 的 Collapse：它自带内边距和固定的箭头位置，
 * 和这里「分组名 + 摘要 + 展开/收起」的一行式排版对不上，还得再覆盖一堆样式；
 * 而且这一页只需要「开/关」一个状态，没必要引入一套受控面板。
 */
function ConfigSection({
  title,
  summary,
  open,
  onToggle,
  children
}: {
  title: React.ReactNode;
  summary?: React.ReactNode;
  open: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  return (
    <section className={'scriptgen-sec' + (open ? ' is-open' : '')}>
      {/* 整行都能点：标题本身就是开关，比只在右边放个小箭头好按中 */}
      <div
        className="scriptgen-sec-head"
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onToggle();
          }
        }}
      >
        <span className="scriptgen-sec-title">{title}</span>
        {summary ? <span className="scriptgen-sec-sum">{summary}</span> : null}
        <span className="scriptgen-sec-caret">{open ? '收起' : '展开'}</span>
      </div>
      {open ? <div className="scriptgen-sec-body">{children}</div> : null}
    </section>
  );
}

/**
 * 附加元件的一行摘要：把「这个元件现在是什么配置」压成一句话。
 *
 * 卡片全摊开时一屏只放得下两个元件，多到五六个就没法扫。
 * 列表里只留「类型 + 关键参数」，点开某一行才出参数表单。
 */
function nativeSummary(n: NativeElement): string {
  const def = JMX_ELEMENTS.getElement(n.kind);
  /*
   * 摘要只认元件自己声明的 summary()，不在界面上再拼一份「字段=值」。
   * 两份摘要就是两个事实源：元件那边改了措辞，界面这里不会跟着变，
   * 而且「变量名=token · JSON 路径=$.data.token」比「从响应里取 $.data.token 存到 ${token}」难读得多。
   * 只有元件没声明 summary（理论上不会有）时才退回键值对，保证不会出现空行。
   */
  let text = '';
  if (def && typeof (def as any).summary === 'function') {
    try {
      text = String((def as any).summary(n.values) || '');
    } catch {
      text = '';
    }
  }
  if (!text) {
    const parts: string[] = [];
    for (const f of (def && def.fields) || []) {
      if (f.type === 'bool') {
        if (n.values[f.key]) parts.push(f.label);
        continue;
      }
      const v = n.values[f.key];
      if (v === '' || v === undefined || v === null) continue;
      parts.push(f.label + '=' + String(v));
    }
    text = parts.join(' · ');
  }
  // 作用范围不是元件参数，是「挂在哪个接口上」，单独接在后面
  if (n.appliesTo !== '') text += ' · 只挂第 ' + (Number(n.appliesTo) + 1) + ' 个接口';
  return text || '点开填参数';
}

/** 附加代码的一行摘要：类型之外，把代码首行（去掉注释符号）当标题用 */
function extraSummary(e: ExtraElement): string {
  const line =
    e.code
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s && !/^(\/\/|#)/.test(s))[0] || '';
  if (!line) return e.name || '还没填代码';
  return line.length > 60 ? line.slice(0, 60) + '…' : line;
}

/** MySQL 表操作 */
type TableOp = {
  name: string;
  mode: 'delete' | 'truncate' | 'drop';
  where: string;
};

type ScriptGenPageProps = {
  /**
   * 路由跳转（App.tsx 的 setRoute）。
   * 只用于「已保存 → 去『压测脚本』页查看」；不传也能正常用（预览/单测）。
   */
  onNavigate?: OnNavigate;
};

/**
 * records:list 的返回形状。
 *
 * 主进程那边已经冻结成 `{ items, total, truncated }`（不再是裸数组），
 * 但主进程 / 渲染层不是同一次改动落地的；两种形状都认，
 * 不然这段读数据会静默变成「一条接口都没有」，压测脚本就生成不出来了。
 */
function rowsOf(res: any): any[] {
  if (Array.isArray(res)) return res;
  if (res && Array.isArray(res.items)) return res.items;
  return [];
}

export default function ScriptGenPage({ onNavigate }: ScriptGenPageProps = {}) {
  const [tab, setTab] = useState<Tab>('jmx');

  /* ============ JMeter 脚本 ============ */
  const [apis, setApis] = useState<any[]>([]);
  const [apiIds, setApiIds] = useState<string[]>([]);
  const [planName, setPlanName] = useState('压测计划');
  const [threads, setThreads] = useState(10);
  const [rampUp, setRampUp] = useState(2);
  const [loops, setLoops] = useState(5);
  const [duration, setDuration] = useState(0);
  const [rtLimit, setRtLimit] = useState(500);
  const [domain, setDomain] = useState('');
  const [port, setPort] = useState('');
  const [onError, setOnError] = useState('continue');
  const [jmxCode, setJmxCode] = useState('');
  const [jmxFile, setJmxFile] = useState('');
  /**
   * 从「压测脚本」页带过来的源脚本信息（只用于提示）。
   *
   * 为什么留一份在 state 里：协议这一项**生成器用不上**（jmxgen 写的是所选接口 URL 的协议），
   * 所以它唯一诚实的用法是「发现源脚本和新脚本协议不一致时明确提醒用户」——
   * 而不是假装填了一个实际上不生效的字段。
   */
  const [handoff, setHandoff] = useState<JmxHandoff | null>(null);
  /** 交接提示条被用户手动关掉了吗（关掉后本次仍可再点「查看」恢复——不做，精简） */
  const [handoffDismissed, setHandoffDismissed] = useState(false);
  /** 最近一次保存成功的完整路径（用于「去『压测脚本』页查看」的入口） */
  const [savedJmx, setSavedJmx] = useState('');
  /** 生成时用的 JMeter 版本（从设置里的 jmeterPath 读） */
  const [jmeterVersion, setJmeterVersion] = useState('');
  /** CSV 参数化 */
  const [csvEnabled, setCsvEnabled] = useState(false);
  const [csvFile, setCsvFile] = useState('data.csv');
  const [csvVars, setCsvVars] = useState('userName,mobile');
  const [csvRecycle, setCsvRecycle] = useState(true);
  const [csvStopThread, setCsvStopThread] = useState(false);
  const [csvIgnoreFirst, setCsvIgnoreFirst] = useState(false);
  /** 从「测试数据」带过来的 CSV 信息（只用于表头提示 + 说明变量名怎么来的） */
  const [csvFrom, setCsvFrom] = useState<CsvHandoff | null>(null);

  /**
   * 并发场景（v0.76.3）：常规加压 / 秒杀冲击 / 稳定性 / 自定义。
   *
   * 为什么要有预设：线程数和 Ramp-Up 的**组合**才决定并发语义。
   * Ramp-Up=10 是「10 秒铺开、逐步上压」，Ramp-Up=0 + 集合点是「凑齐一起打」——
   * 这两个在界面上只是两个数字，用户很难意识到填错了就测的不是同一件事。
   */
  const [scenario, setScenario] = useState('custom');
  /** 集合点（同步定时器）：凑满多少人再一起放行 */
  const [syncEnabled, setSyncEnabled] = useState(false);
  const [syncGroupSize, setSyncGroupSize] = useState(500);
  const [syncTimeout, setSyncTimeout] = useState(0);
  /** 生成/保存时主进程算出来的提醒（集合人数凑不满、CSV 要复制…） */
  const [genWarnings, setGenWarnings] = useState<string[]>([]);

  /** 脚本模板抽屉 */
  const [tplOpen, setTplOpen] = useState(false);
  /** 附加 JSR223 代码（从模板带过来，或自己粘） */
  const [extraElements, setExtraElements] = useState<ExtraElement[]>([]);
  /** 附加原生元件（JSON 提取器 / 各类断言），比附加代码更可靠 */
  const [nativeElements, setNativeElements] = useState<NativeElement[]>([]);

  /**
   * 配置分组的展开状态（键见各 ConfigSection）。
   *
   * 默认只开「接口与计划」「并发与场景」这两组必填项；
   * 集合点 / CSV / 附加元件 / 附加代码 是可选项，默认收起 ——
   * 收起时标题右边照样显示当前值摘要，所以不怕「藏起来就看不见」。
   */
  const [openSec, setOpenSec] = useState<Record<string, boolean>>({
    basic: true,
    load: true,
    sync: false,
    csv: false,
    native: false,
    extra: false
  });
  /** 附加元件 / 附加代码列表里，哪几行摊开了参数表单（键是元素 id） */
  const [openNative, setOpenNative] = useState<Record<number, boolean>>({});
  const [openExtra, setOpenExtra] = useState<Record<number, boolean>>({});
  const toggleSec = (key: string) => setOpenSec((prev) => Object.assign({}, prev, { [key]: !prev[key] }));
  /** 只是「保证打开」：点「添加」时用，已经开着就别关掉用户刚展开的那组 */
  const expandSec = (key: string) => setOpenSec((prev) => (prev[key] ? prev : Object.assign({}, prev, { [key]: true })));
  const toggleRow = (set: React.Dispatch<React.SetStateAction<Record<number, boolean>>>, id: number) =>
    set((prev) => Object.assign({}, prev, { [id]: !prev[id] }));

  /* ============ 数据库 SQL（MySQL / SQLite）============ */
  const [sqlMode, setSqlMode] = useState<'snapshot' | 'cleanup' | 'restore'>('snapshot');
  const [dialect, setDialect] = useState<'mysql' | 'sqlite'>('mysql');
  const [database, setDatabase] = useState('test_db');
  const [snapMode, setSnapMode] = useState<'table' | 'dump'>('table');
  const [snapTables, setSnapTables] = useState('');
  const [tableOps, setTableOps] = useState<TableOp[]>([{ name: '', mode: 'delete', where: '' }]);
  const [confirmClear, setConfirmClear] = useState(false);
  const [restorePairs, setRestorePairs] = useState([{ table: '', backup: '', mode: 'truncate-insert' }]);
  const [sqlCode, setSqlCode] = useState('');

  const [busy, setBusy] = useState(false);

  /* ---------- 初始化：加载接口列表 ---------- */
  useEffect(() => {
    (async () => {
      try {
        const rows = await api.records('apis');
        setApis(rowsOf(rows));
      } catch (e) {
        /* ignore */
      }
    })();
  }, []);

  /**
   * 从「压测脚本」页点「基于这个重新生成」跳过来时，把源脚本的
   * 线程数 / Ramp-Up / 循环 / 域名 / 端口填进表单（交接参数见 features/jmx/handoff.ts）。
   *
   * 为什么端口必须填：生成器里 domain 和 port 是两个独立来源，
   * 只填域名时端口会退回「所选接口 URL 的端口」，重新生成的脚本就打错端口。
   *
   * 只在挂载时取一次：takeJmxHandoff() 取完即清空（且 30 秒后自动过期），
   * 之后用户在本页改的值不会被来回切页面反复覆盖。
   */
  useEffect(() => {
    const h = takeJmxHandoff();
    if (!h) return;
    setHandoff(h);
    if (h.threads) setThreads(h.threads);
    if (h.rampUp !== undefined) setRampUp(h.rampUp);
    if (h.loops) setLoops(h.loops);
    /*
     * 持续时长必须单独带。生成器里它和「循环次数」互斥（duration > 0 时 loops 写死 -1），
     * 所以两项都带过来时以持续时长为准 —— 但必须让用户知道循环次数不生效（见 notes）。
     * 原来漏了这一项：源脚本「30 秒」重新生成后变成按循环跑到天荒地老，
     * 而循环次数反而带过来了，看起来像「参数都对上了」，实际跑的不是同一个压测。
     */
    if (h.duration) setDuration(h.duration);
    if (h.domain) setDomain(h.domain);
    if (h.port) setPort(h.port);
    if (h.onError) setOnError(h.onError);
    if (h.rtLimit) setRtLimit(h.rtLimit);
    if (h.planName) setPlanName(h.planName);

    // CSV 数据源（只带第一条，多条的差异已经写进 notes）
    if (h.csv) {
      setCsvEnabled(true);
      setCsvFile(h.csv.file);
      if (h.csv.vars) setCsvVars(h.csv.vars);
      setCsvIgnoreFirst(h.csv.ignoreFirst);
      setCsvRecycle(h.csv.recycle);
      setCsvStopThread(h.csv.stopThread);
      // 带过来的 CSV 要让人看见：默认折着，用户不知道参数已经被改过
      setOpenSec((s) => ({ ...s, csv: true }));
    }

    // 断言元件：源脚本的 ResponseAssertion / DurationAssertion 能映射的那部分
    if (h.elements && h.elements.length) {
      const added = h.elements.map((d) => {
        nativeSeq += 1;
        return { id: nativeSeq, kind: d.kind, values: d.values, appliesTo: '' };
      });
      setNativeElements((prev) => prev.concat(added));
      setOpenSec((s) => ({ ...s, native: true }));
    }

    setHandoffDismissed(false);
    /*
     * v0.78.0：这里原来还发一条 toast「已带入 … 的 线程数 / Ramp-Up / …」，
     * 和 JmxPage 跳转前那条「已带过 …」几乎一字不差 —— 用户看到的是两条一样的提示叠在顶上。
     * 分工改成：**回执归 JmxPage 的 toast**（点完就跳，一句话够），
     * **待办归页面里那条常驻信息条**（还差什么、哪项带不过来）。
     * 所以这里不再 toast。
     */
  }, []);

  /**
   * 从「测试数据」点「用作压测参数」跳过来：CSV 路径、变量名、跳过首行一次填好。
   *
   * 为什么「跳过首行」直接勾上：我们生成 CSV 时第一行就是表头，
   * 而变量名已经通过 CSV Data Set 的 variableNames 显式给了 ——
   * 首行必须跳过，否则它会被当成第一条数据（真的会压出一条 mobile=手机号）。
   * 顺带把 BOM 一起跳过（shared/faker.js 的 toCsv 为了 Excel 显示加了 \uFEFF）。
   */
  useEffect(() => {
    const h = takeCsvHandoff();
    if (!h) return;
    setCsvFrom(h);
    setCsvEnabled(true);
    setCsvFile(h.file);
    setCsvVars(csvVariableNames(h.headers));
    setCsvIgnoreFirst(true);
    toast('已带入 CSV「' + h.file + '」（' + h.count.toLocaleString() + ' 行），变量名：' + csvVariableNames(h.headers));
  }, []);

  /**
   * 生成器决定协议的只有这一条 URL：selected 接口里的第一个
   * （shared/jmxgen.js 的 splitUrl(apis[0].data.url)）。
   * 拿它和源脚本的协议比一比，不一致就必须说出来 —— 否则用户会以为「重新生成」和源脚本等价。
   */
  const firstApiUrl = useMemo(() => {
    const hit = apis.find((a: any) => a.id === apiIds[0]);
    return String((hit && hit.data && hit.data.url) || '');
  }, [apis, apiIds]);
  const sourceProtocol = handoff && handoff.protocol ? handoff.protocol : '';
  const pickedProtocol = /^https:\/\//i.test(firstApiUrl) ? 'https' : firstApiUrl ? 'http' : '';
  const protocolMismatch = !!sourceProtocol && !!pickedProtocol && sourceProtocol !== pickedProtocol;
  /** 交接来源摘要（给「这些值是哪儿来的」一个出处，避免用户以为是上次残留） */
  const handoffSummary = handoff
    ? [handoff.domain, handoff.port].filter(Boolean).join(':') || '（源脚本没配域名端口）'
    : '';

  /** 跳「压测脚本」页（保存成功后给用户的下一步入口） */
  const goJmxPage = () => {
    if (onNavigate) onNavigate({ type: 'jmx' });
    else toast('当前环境没有路由，没法跳转', 'warning');
  };

  /** 组装 CSV 参数（没启用就返回 undefined，jmxgen 会跳过） */
  const buildCsv = () => {
    if (!csvEnabled) return undefined;
    return {
      fileName: csvFile,
      variableNames: csvVars,
      recycle: csvRecycle,
      stopThread: csvStopThread,
      ignoreFirstLine: csvIgnoreFirst
    };
  };

  /** 组装集合点（没启用就返回 undefined，jmxgen 会跳过） */
  const buildSync = () => (syncEnabled ? { groupSize: syncGroupSize, timeout: syncTimeout } : undefined);

  /**
   * 集合点的即时校验：不用等生成，填错当场说。
   * 和生成器用的是同一个函数（shared/jmxPresets.js 的 checkSync），
   * 不会出现「界面说没事、生成出来卡死」。
   */
  const syncIssues = checkSync({ syncEnabled, syncGroupSize, syncTimeout, threads });

  /**
   * 生成器 warnings 去掉「界面上已经就近说过的那几条」。
   *
   * 集合点凑不满这种事，字段旁边已经红字说了；生成器还会再说一遍同样的字。
   * 两处一模一样地并排出现，用户会以为是两个问题（还都关不掉）。
   * 就近的那条留着（离输入框近、能当场改），这里只补它说不出来的那些：
   * CSV 不在脚本目录、要被复制过去之类。
   */
  const shownWarnings = useMemo(
    () => genWarnings.filter((w) => !syncIssues.some((i) => i.text === w)),
    [genWarnings, syncIssues]
  );

  /** 套用场景预设：线程数 / Ramp-Up / 循环 / 时长 / 集合点一起改 */
  const pickScenario = (key: string) => {
    setScenario(key);
    if (key === 'custom') return;
    const next = applyScenario(key, {
      threads,
      rampUp,
      loops,
      duration,
      syncEnabled,
      syncGroupSize,
      syncTimeout
    });
    setThreads(next.threads);
    setRampUp(next.rampUp);
    setLoops(next.loops);
    setDuration(next.duration);
    setSyncEnabled(next.syncEnabled);
    setSyncGroupSize(next.syncGroupSize);
    setSyncTimeout(next.syncTimeout);
  };

  /** 当前场景的说明文案（选了自定义就不显示） */
  const scenarioHint = (SCENARIOS.find((s: any) => s.key === scenario) || {}).hint || '';

  /**
   * 组装附加代码。
   * 空行（点了「添加」还没粘代码）直接过滤，别在 jmx 里留空脚本元件。
   */
  const buildExtras = () =>
    extraElements
      .filter((e) => e.code.trim())
      .map((e) => ({ type: e.type, code: e.code, name: e.name || '' }));

  /**
   * 附加 JSR223 代码的体检命中行（阶段 1「生成代码体检」）。
   *
   * 为什么不拿 jmx 那段直接跑 lintCode：jmx 是 XML，codeLint 只认 java / python，
   * 拿 XML 去体检只会原样返回空。这一页真正有「javac 一个字不报、一跑就废」风险的是
   * 用户粘进附加代码里的那段（JSR223 里跑 Groovy，这几条规则和 Java 同一套语法）。
   *
   * 行号怎么对上：生成器把附加代码**原样**包进 CDATA（shared/jmxgen.js 的 extraXml），
   * 所以这段文字在 jmx 字符串里是逐字符存在的。在 jmx 里找到它的起点，
   * 数一下起点前有几个换行，就得到「它在预览里的第一行」，再把体检行号平移过去。
   * 找不到（生成完又改了附加代码、或代码里带 ]]> 被拆成多段）就整段跳过 ——
   * 宁可少标，也不能标到别的行上去。
   */
  const jmxLintMarks = useMemo<CodeLintIssue[]>(() => {
    if (!jmxCode) return [];
    const out: CodeLintIssue[] = [];
    let from = 0;
    for (const e of extraElements) {
      const snippet = String((e && e.code) || '');
      if (!snippet.trim()) continue;
      let at = jmxCode.indexOf(snippet, from);
      if (at < 0) at = jmxCode.indexOf(snippet.trim(), from);
      if (at < 0) continue;
      from = at + 1;
      const baseLine = jmxCode.slice(0, at).split('\n').length;
      let found: any[] = [];
      try {
        const res: any = (lintCode as any)('java', snippet, {});
        found = Array.isArray(res) ? res : [];
      } catch (err) {
        found = [];
      }
      for (const it of found) {
        const n = Number(it && it.line) || 0;
        out.push(
          Object.assign({}, it, {
            line: n > 0 ? baseLine + n - 1 : baseLine,
            message: '附加代码：' + String((it && it.message) || '')
          }) as CodeLintIssue
        );
      }
    }
    return out;
  }, [jmxCode, extraElements]);

  /* ---------- 附加代码增删改 ---------- */
  const addExtra = () => {
    const id = ++extraSeq;
    setExtraElements((prev) => prev.concat([{ id, type: 'assertion', code: '' }]));
    // 新加的这一条直接摊开（空文本域不摊开就不知道要填什么），其余行保持原状
    setOpenExtra((prev) => Object.assign({}, prev, { [id]: true }));
    expandSec('extra');
  };
  const removeExtra = (id: number) => setExtraElements((prev) => prev.filter((e) => e.id !== id));
  const setExtra = (id: number, patch: Partial<Omit<ExtraElement, 'id'>>) =>
    setExtraElements((prev) => prev.map((e) => (e.id === id ? Object.assign({}, e, patch) : e)));

  /** 模板抽屉「填入附加代码」：占位符已按模板默认值填好，生成即可跑 */
  const pickTemplate = (item: { type: ExtraType; code: string; name: string }) => {
    const id = ++extraSeq;
    setExtraElements((prev) => prev.concat([{ id, type: item.type, code: item.code, name: item.name }]));
    setOpenExtra((prev) => Object.assign({}, prev, { [id]: true }));
    expandSec('extra');
    toast('已填入附加代码（' + (item.type === 'assertion' ? '断言' : item.type === 'pre' ? '前置处理' : '后置处理') + '），点「生成预览」写进 jmx');
  };

  /* ---------- 附加元件增删改 ---------- */

  /** 参数默认值：用元件自己的 fields 铺底，避免出现「表单空着但生成时有默认值」 */
  const nativeDefaults = (kind: string): Record<string, any> => {
    const def = JMX_ELEMENTS.getElement(kind);
    const out: Record<string, any> = {};
    for (const f of (def && def.fields) || []) out[f.key] = f.default === undefined ? '' : f.default;
    return out;
  };

  const addNative = (kind: string) => {
    const id = ++nativeSeq;
    setNativeElements((prev) => prev.concat([{ id, kind, values: nativeDefaults(kind), appliesTo: '' }]));
    // 新元件直接摊开填参数：否则点一次「添加」还得再点一次才看得见字段
    setOpenNative((prev) => Object.assign({}, prev, { [id]: true }));
    expandSec('native');
  };

  const removeNative = (id: number) => setNativeElements((prev) => prev.filter((n) => n.id !== id));

  const setNativeValue = (id: number, key: string, val: any) =>
    setNativeElements((prev) =>
      prev.map((n) => (n.id === id ? Object.assign({}, n, { values: Object.assign({}, n.values, { [key]: val }) }) : n))
    );

  const setNativeAppliesTo = (id: number, appliesTo: string) =>
    setNativeElements((prev) => prev.map((n) => (n.id === id ? Object.assign({}, n, { appliesTo }) : n)));

  /**
   * 模板抽屉「用元件代替」：按模板的 native 声明直接生成一个预填好的元件。
   * 返回 false = 这条模板没有原生替代（调用方提示「这条只能写脚本」）。
   */
  const pickTemplateAsNative = (id: string): boolean => {
    const r = nativeOf(id);
    if (!r.ok) return false;
    const nid = ++nativeSeq;
    setNativeElements((prev) => prev.concat([{ id: nid, kind: String(r.element), values: r.values || {}, appliesTo: '' }]));
    setOpenNative((prev) => Object.assign({}, prev, { [nid]: true }));
    expandSec('native');
    const def = JMX_ELEMENTS.getElement(String(r.element));
    toast('已添加元件「' + (def ? def.label : r.element) + '」，点「生成预览」写进 jmx');
    return true;
  };

  /** 组装附加元件：参数不合格的交给生成器报 warnings，这里不预先丢 */
  const buildNatives = () =>
    nativeElements.map((n) => ({ kind: n.kind, values: n.values, appliesTo: n.appliesTo }));

  /* ---------- 生成 jmx ---------- */
  const doGenJmx = async () => {
    if (!apiIds.length) {
      toast('至少选一个接口', 'warning');
      return;
    }
    setBusy(true);
    try {
      const res = await api.jmxgenPreview({
        apiIds,
        name: planName,
        threads,
        rampUp,
        loops,
        duration,
        rtLimit,
        domain,
        port,
        onError,
        csv: buildCsv(),
        syncTimer: buildSync(),
        extraElements: buildExtras(),
        nativeElements: buildNatives()
      });
      if (!res.ok) {
        toast(res.message || '生成失败', 'error');
        return;
      }
      setJmxCode(res.xml);
      setJmxFile(res.filename);
      setGenWarnings(Array.isArray(res.warnings) ? res.warnings : []);
      if (res.jmeterVersion) setJmeterVersion(String(res.jmeterVersion));
      toast(`生成成功（JMeter ${res.jmeterVersion || '5.6.3'}）`);
    } catch (e: any) {
      toast('生成失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setBusy(false);
    }
  };

  /* ---------- 保存 jmx ---------- */
  /**
   * 保存 jmx，同名文件走「覆盖 / 另存为 / 取消」三选（M1）。
   *
   * 主进程契约（electron/ipc/ipc-jmx.js 的 resolveOverwrite）：
   *   同名且调用方没带 confirmOverwrite → { ok:false, code:'EXISTS', needConfirm:true, file, filename }
   *      这一支**不是失败**：原文件逐字节没变，它只是在问「要不要覆盖」。
   *      以前这里只判了 canceled，EXISTS 会被当成失败 toast 出来 —— 用户看到「保存失败」但文件其实还在。
   *   带 confirmOverwrite:true 重发 → 主进程先备份成 xxx.jmx.bak 再写。
   *   另存为 = 不带 dir 重发 → 主进程弹目录选择（入参里表示目录的字段是 dir）。
   *   取消 → 什么都不发：不写文件、不提示成功、表单原样留着。
   *
   * 为什么用循环而不是一层 if：另存为之后新目录里**可能还有**同名文件，
   * 那就还得再问一次。每一次循环都由用户点一下才推进，不会自己转起来。
   */
  const doSaveJmx = async () => {
    if (!jmxCode) {
      toast('先生成', 'warning');
      return;
    }
    setBusy(true);
    try {
      // 用户填的参数只读一次：循环里原样重发，保证「问一句」不会顺手改掉他的输入
      const base = {
        apiIds,
        name: planName,
        threads,
        rampUp,
        loops,
        duration,
        rtLimit,
        domain,
        port,
        onError,
        csv: buildCsv(),
        syncTimer: buildSync(),
        extraElements: buildExtras(),
        nativeElements: buildNatives()
      };
      let payload: Record<string, any> = base;
      for (;;) {
        const res = (await api.jmxgenSave(payload)) as JmxSaveReply;
        // 先判 canceled：用户在「选目录」里点了取消，不是错误，界面不该弹红条
        if (res.canceled) return;

        if (res.code === 'EXISTS' && res.needConfirm) {
          const choice = await askOverwriteChoice(String(res.file || ''), String(res.filename || ''));
          if (choice === 'cancel') return; // 一个字节都不写，也不提示成功
          if (choice === 'overwrite') {
            payload = Object.assign({}, base, { confirmOverwrite: true });
            continue;
          }
          /*
           * 另存为：把 dir 去掉再发 —— dir 就是 jmxgen:save 入参里表示目录的那个字段，
           * 不带它主进程会重新弹「选择保存目录」。
           * 为什么显式 delete 而不是直接重发 base：base 现在确实没有 dir，
           * 但哪天上面加了「记住上次目录」，这行不写就会把同一份文件又写回同一个地方，
           * 变成「点了另存为，框又弹一次，选完还是同名」的死循环。
           */
          const saveAsPayload: Record<string, any> = Object.assign({}, base);
          delete saveAsPayload.dir;
          payload = saveAsPayload;
          continue;
        }

        if (!res.ok) {
          toast(res.message || '保存失败', 'error');
          return;
        }
        setSavedJmx(res.file);
        setGenWarnings(Array.isArray(res.warnings) ? res.warnings : []);
        toast('已保存：' + res.file + '，可去「压测脚本」页查看');
        // CSV 被复制过去时必须说出来：用户得知道脚本目录里多了一个文件
        if (res.csvCopiedTo) toast('CSV 已复制到脚本目录：' + res.csvCopiedTo);
        return;
      }
    } catch (e: any) {
      toast('保存失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setBusy(false);
    }
  };

  /* ---------- 生成 SQL ---------- */
  const doGenSql = async () => {
    setBusy(true);
    try {
      let res;
      if (sqlMode === 'snapshot') {
        const tables = snapTables
          .split(/[,，\s]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        res = await api.sqlgenSnapshot({ database, tables, mode: snapMode, dialect });
      } else if (sqlMode === 'cleanup') {
        res = await api.sqlgenCleanup({ database, tables: tableOps, confirm: confirmClear, dialect });
      } else {
        res = await api.sqlgenRestore({ database, pairs: restorePairs, dialect });
      }

      if (!res.ok) {
        toast(res.message || '生成失败', 'error');
        setSqlCode('');
        return;
      }
      setSqlCode(res.sql);
      toast('生成成功');
    } catch (e: any) {
      toast('生成失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setBusy(false);
    }
  };

  const doCopy = async (text: string) => {
    if (!text) {
      toast('先生成', 'warning');
      return;
    }
    await api.copy(text, false);
    toast('已复制');
  };

  /* ---------- 表操作增删 ---------- */
  const addOp = () => setTableOps((prev) => prev.concat([{ name: '', mode: 'delete', where: '' }]));
  const removeOp = (i: number) => setTableOps((prev) => prev.filter((_, idx) => idx !== i));
  const setOp = (i: number, key: keyof TableOp, v: any) => {
    setTableOps((prev) => {
      const next = prev.slice();
      next[i] = Object.assign({}, next[i], { [key]: v });
      return next;
    });
  };

  const addPair = () => setRestorePairs((prev) => prev.concat([{ table: '', backup: '', mode: 'truncate-insert' }]));
  const removePair = (i: number) => setRestorePairs((prev) => prev.filter((_, idx) => idx !== i));
  const setPair = (i: number, key: string, v: any) => {
    setRestorePairs((prev) => {
      const next = prev.slice();
      next[i] = Object.assign({}, next[i], { [key]: v });
      return next;
    });
  };

  /* ---------- 是否用了危险操作 ---------- */
  const hasDanger = useMemo(
    () => tableOps.some((o) => o.name && (o.mode === 'truncate' || o.mode === 'drop')),
    [tableOps]
  );

  /*
   * 交接条那一行到底说什么（只占一行，超出省略号，完整内容在 title / 弹层里）。
   * 优先级：没选接口 > 第一条差异 > 「参数已带过来」。
   */
  const handoffMainText = useMemo(() => {
    if (!handoff) return '';
    if (apiIds.length === 0) return '还差一步：选好要压的接口再点「生成预览」';
    const notes = handoff.notes || [];
    if (notes.length) return notes[0];
    return '「' + (handoff.file || '源脚本') + '」的参数已带过来，可以直接生成';
  }, [handoff, apiIds.length]);

  // 弹层里的条数要和「N 条提醒」对得上：没选接口时弹层会多一条「还差一步」
  const handoffTipCount = (handoff?.notes?.length || 0) + (apiIds.length === 0 ? 1 : 0);

  return (
    <div className="scriptgen-page">
      {/* 页头（U1）：改造前这 5 个页面的根节点直接是工具条，没有任何标题 */}
      <PageHeader title={TOOL.name} desc={TOOL.desc} />

      <div className="scriptgen-bar">
        <Segmented
          value={tab}
          onChange={(v) => setTab(v as Tab)}
          options={[
            { label: 'JMeter 脚本', value: 'jmx' },
            { label: '数据库快照 / 清理', value: 'sql' }
          ]}
        />
        {/*
         * 为什么「压测脚本」和「脚本生成」不合并（用户问过）：
         *   两者的输入不一样——「压测脚本」读的是磁盘上**已有的** .jmx（索引、健康检查、
         *   启动 JMeter），「脚本生成」是从接口记录**产出新的** .jmx（选接口、设线程、
         *   附加断言）。合并后一个页面里既有「扫描文件」又有「生成文件」，
         *   顶部还得再放一层数据源切换，比现在两页更绕。这里用一句说明代替合并。
         */}
        <span className="muted" style={{ fontSize: 12 }}>
          「压测脚本」页看的是你已经有的 .jmx 脚本；这里生成的是新的 jmx 文件。
        </span>
      </div>

      {/*
       * 一眼状态条：不用滚到底就知道「生成了没有、写盘了没有、有几条提醒」。
       * 原来这三件事只有右下角的预览区和底部按钮知道 —— 表单长到三四屏时，
       * 点完「生成预览」界面没有任何可见变化（结果在不在一屏里的地方）。
       */}
      {tab === 'jmx' ? (
        <div className="scriptgen-status">
          <span className={'scriptgen-pill' + (savedJmx ? ' is-saved' : jmxCode ? ' is-ready' : '')}>
            {savedJmx ? '已保存' : jmxCode ? '已生成' : '未生成'}
          </span>
          <span className="scriptgen-status-main" title={savedJmx || jmxFile}>
            {savedJmx
              ? savedJmx
              : jmxCode
                ? jmxFile + ' · ' + jmxCode.split('\n').length + ' 行（还没写盘）'
                : '选好接口和参数，点左下「生成预览」'}
          </span>
          <span className="scriptgen-status-chips">
            <Tag>{threads + ' 线程'}</Tag>
            <Tag>{duration > 0 ? '持续 ' + duration + ' 秒' : '循环 ' + loops + ' 次'}</Tag>
            {syncEnabled ? <Tag>{'集合 ' + syncGroupSize + ' 人'}</Tag> : null}
            {csvEnabled ? <Tag>{'CSV ' + csvVars.split(',').filter(Boolean).length + ' 变量'}</Tag> : null}
            {nativeElements.length ? <Tag>{nativeElements.length + ' 元件'}</Tag> : null}
            {extraElements.length ? <Tag>{extraElements.length + ' 段代码'}</Tag> : null}
            {shownWarnings.length ? <Tag color="orange">{shownWarnings.length + ' 条提醒'}</Tag> : null}
          </span>
        </div>
      ) : null}

      {/* ============ JMeter 脚本 ============ */}
      {tab === 'jmx' ? (
        <div className="scriptgen-body">
          <div className="scriptgen-form">
            {/*
              交接提示改成**常驻**（v0.77.1）。
              原来只发一条 toast：1.8 秒就消失，用户看的时候已经没了 ——
              而这里装的恰恰是「还差什么 / 有什么带不过来」的待办，不是成功回执。
              成功回执仍走 toast（它只需要被看见一眼），待办必须留在页面上直到被处理。
            */}
            {handoff && !handoffDismissed && (apiIds.length === 0 || (handoff.notes && handoff.notes.length)) ? (
              /*
               * v0.78.0：三行蓝块压成一行。
               * 原来是 Alert（标题 + <ul> 若干条），在左列占了 1/4 屏，而真正的信息量
               * 只有「还差选接口」+ 一两条差异。改成：一行摘要 + 「N 条提醒」弹层看全。
               * 参数清单不在这里重复 —— 那是 JmxPage 跳转前那条 toast 的活（回执归 toast，
               * 待办归页面，两边各说各的，不再都讲「已带过…」）。
               */
              <div className="scriptgen-handoff-tip">
                <InfoCircleOutlined className="scriptgen-handoff-ico" />
                <span className="scriptgen-handoff-main" title={handoffMainText}>
                  {handoffMainText}
                </span>
                {(handoff.notes || []).length ? (
                  <Popover
                    placement="bottomLeft"
                    title="带过来了什么 / 还差什么"
                    content={
                      <ul className="scriptgen-handoff-list">
                        {apiIds.length === 0 ? (
                          <li>
                            <b>还差一步</b>：在上面的「接口」里选好要压的接口，点左下「生成预览」才会出脚本。
                          </li>
                        ) : null}
                        {(handoff.notes || []).map((n, i) => (
                          <li key={i}>{n}</li>
                        ))}
                      </ul>
                    }
                  >
                    <Button type="link" size="small" className="scriptgen-handoff-more">
                      {handoffTipCount} 条提醒
                    </Button>
                  </Popover>
                ) : null}
                <Button
                  type="text"
                  size="small"
                  className="scriptgen-handoff-close"
                  icon={<CloseOutlined />}
                  onClick={() => setHandoffDismissed(true)}
                />
              </div>
            ) : null}
            {/*
             * 左列按「一组一个可折叠卡片」重排（原来是十五个字段平铺、要滚三四屏）。
             * 规律：必填的两组（接口 / 并发）默认展开，可选项默认收起但标题右边带当前值摘要，
             * 所以「收起」不等于「看不见自己在配什么」。
             */}
            <ConfigSection
              title="接口与计划"
              summary={apiIds.length ? apiIds.length + ' 个接口 · ' + planName : '还没选接口'}
              open={!!openSec.basic}
              onToggle={() => toggleSec('basic')}
            >
              <div className="scriptgen-field">
                <label>接口</label>
                <Select
                  mode="multiple"
                  size="small"
                  style={{ width: '100%' }}
                  value={apiIds}
                  onChange={setApiIds}
                  placeholder={apis.length ? '选一个或多个接口（按选择顺序执行）' : '还没有接口记录'}
                  showSearch
                  optionFilterProp="label"
                  /*
                   * 下拉不跟随输入框宽度：左列只有 380px 上下，「POST https://test.refund.local/api/v1/refund · 创建退款单」
                   * 在这里会被截成「创…」，而选接口恰恰是最需要看清的一步。让下拉按内容自己撑开。
                   */
                  popupMatchSelectWidth={false}
                  /*
                   * 选中的标签改成「序号 · 方法 · 接口名」。
                   * 一是 URL 在这么窄的标签里必然被截断；二是这个选择是「按选择顺序执行」的，
                   * 序号比 URL 更能说明执行次序，完整 URL 放 title 里鼠标悬停可看。
                   */
                  tagRender={(props) => {
                    const idx = apiIds.indexOf(String(props.value));
                    const a = apis.find((x) => String(x.id) === String(props.value));
                    const text = (idx >= 0 ? idx + 1 + '. ' : '') + (a ? a.data.method + ' ' + a.title : String(props.label || ''));
                    return (
                      <span
                        className="scriptgen-api-tag"
                        title={a ? a.data.method + ' ' + a.data.url : String(props.label || '')}
                        onMouseDown={(e) => e.stopPropagation()}
                      >
                        {text}
                        <span
                          className="scriptgen-api-tag-x"
                          role="button"
                          aria-label={'移除接口 ' + (a ? a.title : '')}
                          onClick={(e) => {
                            e.stopPropagation();
                            setApiIds(apiIds.filter((x) => String(x) !== String(props.value)));
                          }}
                        >
                          ×
                        </span>
                      </span>
                    );
                  }}
                  options={apis.map((a) => ({
                    value: a.id,
                    label: `${a.data.method} ${a.data.url} · ${a.title}`
                  }))}
                />
              </div>

              <div className="scriptgen-row">
                <div className="scriptgen-field">
                  <label>测试计划名</label>
                  <Input size="small" value={planName} onChange={(e) => setPlanName(e.target.value)} />
                </div>
                {/* 版本不用去设置里翻：生成时取「设置 → 开发环境」的 JMeter，这里只说结果 */}
                <div className="scriptgen-field">
                  <label>JMeter 版本</label>
                  <div className="muted" style={{ fontSize: 12, lineHeight: '22px' }}>
                    {jmeterVersion ? (
                      <>
                        <Tag color="green" style={{ marginRight: 6 }}>
                          {jmeterVersion}
                        </Tag>
                        （已写入脚本）
                      </>
                    ) : (
                      '生成时自动读取'
                    )}
                  </div>
                </div>
              </div>

              <div className="scriptgen-row">
                <div className="scriptgen-field">
                  <label>域名（空=从接口取）</label>
                  <Input size="small" value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="自动" />
                </div>
                <div className="scriptgen-field">
                  <label>端口（空=从接口取）</label>
                  <Input size="small" value={port} onChange={(e) => setPort(e.target.value)} placeholder="自动" />
                </div>
              </div>

              {/* 交接来源：说清这两个值是「从哪个脚本抄过来的」，不然看起来像上次残留 */}
              {handoff ? (
                <div className="muted scriptgen-handoff">
                  {'来自「' + (handoff.file || '源脚本') + '」：' + handoffSummary}
                  {sourceProtocol ? '（' + sourceProtocol + '）' : ''}
                </div>
              ) : null}

              {/*
                协议对不上：生成器把 HTTPSampler.protocol 写成**所选接口 URL 的协议**，
                源脚本是 https、接口是 http 时，新脚本会打到另一个协议上（端口对了也白搭）。
                这里不假装能改（改不了），而是把事实说清 + 指出去哪儿改。
              */}
              {protocolMismatch ? (
                <Alert
                  type="warning"
                  showIcon
                  className="scriptgen-handoff-warn"
                  message={'源脚本是 ' + sourceProtocol + '，所选接口地址是 ' + pickedProtocol + '://'}
                  description="生成时协议取自接口记录的地址，改这里不会生效：要改成一致，请到「接口记录」里改这条接口的 URL。"
                />
              ) : null}
            </ConfigSection>

            {/* 并发语义：线程数 + Ramp-Up 的**组合**才决定「铺开」还是「一起打」 */}
            <ConfigSection
              title="并发与场景"
              summary={
                threads +
                ' 线程 · ' +
                rampUp +
                ' 秒铺开 · ' +
                (duration > 0 ? '持续 ' + duration + ' 秒' : '循环 ' + loops + ' 次')
              }
              open={!!openSec.load}
              onToggle={() => toggleSec('load')}
            >
              {/* 并发场景预设：把「线程数 + Ramp-Up + 循环 + 集合点」这一组值一次填对 */}
              <div className="scriptgen-field">
                <label>并发场景</label>
                <Space size={6} wrap>
                  {SCENARIOS.map((s: any) => (
                    <Button
                      key={s.key}
                      size="small"
                      type={scenario === s.key ? 'primary' : 'default'}
                      onClick={() => pickScenario(s.key)}
                    >
                      {s.label}
                    </Button>
                  ))}
                  <Button size="small" type={scenario === 'custom' ? 'primary' : 'default'} onClick={() => pickScenario('custom')}>
                    自定义
                  </Button>
                </Space>
                {scenarioHint ? (
                  <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                    {scenarioHint}
                  </div>
                ) : null}
              </div>

              <div className="scriptgen-row">
                <div className="scriptgen-field">
                  <label>线程数</label>
                  <InputNumber size="small" min={1} max={10000} value={threads} onChange={(v) => setThreads(Number(v) || 1)} style={{ width: '100%' }} />
                </div>
                <div className="scriptgen-field">
                  <label>Ramp-Up（秒）</label>
                  <InputNumber size="small" min={0} max={3600} value={rampUp} onChange={(v) => setRampUp(Number(v) || 0)} style={{ width: '100%' }} />
                </div>
              </div>

              <div className="scriptgen-row">
                <div className="scriptgen-field">
                  <label>循环次数</label>
                  <InputNumber
                    size="small"
                    min={1}
                    max={1000000}
                    value={loops}
                    disabled={duration > 0}
                    onChange={(v) => setLoops(Number(v) || 1)}
                    style={{ width: '100%' }}
                  />
                </div>
                <div className="scriptgen-field">
                  <label>持续时长（秒，0=按循环）</label>
                  <InputNumber size="small" min={0} max={86400} value={duration} onChange={(v) => setDuration(Number(v) || 0)} style={{ width: '100%' }} />
                </div>
              </div>

              <div className="scriptgen-row">
                <div className="scriptgen-field">
                  <label>RT 上限（毫秒）</label>
                  <InputNumber size="small" min={0} max={600000} value={rtLimit} onChange={(v) => setRtLimit(Number(v) || 0)} style={{ width: '100%' }} />
                  {/* 「0=不生成断言」原来挤在标签里，左列只有 170px 宽，会在「断/言」中间断行；挪成下面一行 */}
                  <div className="muted" style={{ fontSize: 11, marginTop: 2 }}>0 = 不生成断言</div>
                </div>
                <div className="scriptgen-field">
                  <label>出错时</label>
                  <Select
                    size="small"
                    value={onError}
                    onChange={setOnError}
                    style={{ width: '100%' }}
                    options={[
                      { value: 'continue', label: '继续' },
                      { value: 'startnextloop', label: '开始下次循环' },
                      { value: 'stopthread', label: '停止线程' }
                    ]}
                  />
                </div>
              </div>
            </ConfigSection>

            {/*
             * 集合点：凑满人数再一起放行。
             * 有校验问题时强制展开（syncIssues 不藏在折叠区里）——
             * 「凑不满人数」这种提示写在收起的分组里等于没提示。
             */}
            <ConfigSection
              title="集合点（同步定时器）"
              summary={syncEnabled ? '凑满 ' + syncGroupSize + ' 人 · 超时 ' + syncTimeout + 'ms' : '未启用'}
              open={!!openSec.sync || syncIssues.length > 0}
              onToggle={() => toggleSec('sync')}
            >
              <div className="scriptgen-field">
                <Checkbox checked={syncEnabled} onChange={(e) => setSyncEnabled(e.target.checked)}>
                  集合点（同步定时器）：凑满人数再一起放行
                </Checkbox>
                {syncEnabled ? (
                  <>
                    <div className="scriptgen-row" style={{ marginTop: 6 }}>
                      <div className="scriptgen-field">
                        <label>集合人数</label>
                        <InputNumber
                          size="small"
                          min={1}
                          max={10000}
                          value={syncGroupSize}
                          onChange={(v) => setSyncGroupSize(Number(v) || 1)}
                          style={{ width: '100%' }}
                        />
                      </div>
                      <div className="scriptgen-field">
                        <label>超时（毫秒，0=无限等）</label>
                        <InputNumber
                          size="small"
                          min={0}
                          max={3600000}
                          value={syncTimeout}
                          onChange={(v) => setSyncTimeout(Number(v) || 0)}
                          style={{ width: '100%' }}
                        />
                      </div>
                    </div>
                    {syncIssues.length
                      ? syncIssues.map((w: any, i: number) => (
                          <Alert
                            key={i}
                            type={w.level === 'error' ? 'error' : 'warning'}
                            showIcon
                            style={{ marginTop: 6 }}
                            message={w.text}
                          />
                        ))
                      : null}
                  </>
                ) : null}
              </div>
            </ConfigSection>

            {/* CSV 参数化（规划要求「参数化配置」）；从「测试数据」交接过来时自动展开 */}
            <ConfigSection
              title="CSV 参数化"
              summary={
                csvEnabled ? csvFile + ' · ' + csvVars.split(',').filter(Boolean).length + ' 个变量' : '未启用'
              }
              open={!!openSec.csv || !!csvFrom}
              onToggle={() => toggleSec('csv')}
            >
              <div className="scriptgen-field">
                <label>
                  <Checkbox checked={csvEnabled} onChange={(e) => setCsvEnabled(e.target.checked)}>
                    启用 CSV 参数化（CSV Data Set Config）
                  </Checkbox>
                </label>
              </div>

              {csvEnabled ? (
                <>
                  <div className="scriptgen-row">
                    <div className="scriptgen-field">
                      <label>CSV 文件（相对 jmx 所在目录）</label>
                      <Input size="small" value={csvFile} onChange={(e) => setCsvFile(e.target.value)} />
                    </div>
                    <div className="scriptgen-field">
                      <label>变量名（逗号分隔）</label>
                      <Input
                        size="small"
                        value={csvVars}
                        placeholder="userName,mobile"
                        onChange={(e) => setCsvVars(e.target.value)}
                      />
                    </div>
                  </div>
                  <div className="scriptgen-field">
                    <Space size={12} wrap>
                      <Checkbox checked={csvRecycle} onChange={(e) => setCsvRecycle(e.target.checked)}>
                        读完循环（recycle）
                      </Checkbox>
                      <Checkbox checked={csvStopThread} onChange={(e) => setCsvStopThread(e.target.checked)}>
                        读完停止线程
                      </Checkbox>
                      <Checkbox checked={csvIgnoreFirst} onChange={(e) => setCsvIgnoreFirst(e.target.checked)}>
                        忽略首行（表头）
                      </Checkbox>
                    </Space>
                  </div>
                  <div className="muted" style={{ fontSize: 12 }}>
                    {/* 用 {'...'} 包起来，否则 esbuild 会把这里当插值 */}
                    {'CSV 里每行一条数据，请求里用 ${变量名} 引用（如 ${userName}）'}
                  </div>
                </>
              ) : null}

              {csvEnabled && csvFrom ? (
                <>
                  <div className="muted scriptgen-handoff" style={{ wordBreak: 'break-all' }}>
                    {'来自「测试数据」：' + csvFrom.count.toLocaleString() + ' 行 · ' + csvFrom.file}
                  </div>
                  {headerHint(csvFrom.headers, csvFrom.mode) ? (
                    <Alert
                      type="info"
                      showIcon
                      style={{ marginTop: 6 }}
                      message={headerHint(csvFrom.headers, csvFrom.mode)}
                    />
                  ) : null}
                </>
              ) : null}
            </ConfigSection>

            {/* 附加元件：优先用 JMeter 原生元件（比塞 Groovy 脚本可靠，也不会互相覆盖变量） */}
            <ConfigSection
              title="附加元件（推荐，JMeter 原生）"
              summary={
                nativeElements.length
                  ? nativeElements.length +
                    ' 个：' +
                    nativeElements
                      .map((n) => {
                        const d = JMX_ELEMENTS.getElement(n.kind);
                        return d ? d.label : n.kind;
                      })
                      .join('、')
                  : '未添加'
              }
              open={!!openSec.native}
              onToggle={() => toggleSec('native')}
            >
              {nativeElements.length ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {nativeElements.map((n) => {
                    const def = JMX_ELEMENTS.getElement(n.kind);
                    if (!def) return null;
                    const rowOpen = !!openNative[n.id];
                    return (
                      <div key={n.id} className="scriptgen-el">
                        {/* 一行一条：类型 + 参数摘要 + 删除；点这一行才摊开参数表单 */}
                        <div
                          className="scriptgen-el-head"
                          role="button"
                          tabIndex={0}
                          aria-expanded={rowOpen}
                          title={nativeSummary(n)}
                          onClick={() => toggleRow(setOpenNative, n.id)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              toggleRow(setOpenNative, n.id);
                            }
                          }}
                        >
                          <Tag color="blue" style={{ margin: 0 }}>
                            {def.label}
                          </Tag>
                          <span className="scriptgen-el-sum">{nativeSummary(n)}</span>
                          <span className="scriptgen-sec-caret">{rowOpen ? '收起' : '展开'}</span>
                          <Button
                            type="text"
                            size="small"
                            danger
                            icon={<DeleteOutlined />}
                            onClick={(ev) => {
                              // 删除不连带展开/收起那一行
                              ev.stopPropagation();
                              removeNative(n.id);
                            }}
                            aria-label={'删除元件 ' + def.label}
                          />
                        </div>
                        {rowOpen ? (
                          <div className="scriptgen-el-body">
                            {/* 参数表单：字段全由元件自己声明，界面不重复定义 */}
                            {def.fields.map((f: any) =>
                              f.type === 'bool' ? (
                                <Checkbox
                                  key={f.key}
                                  checked={!!n.values[f.key]}
                                  onChange={(ev) => setNativeValue(n.id, f.key, ev.target.checked)}
                                >
                                  {f.label}
                                </Checkbox>
                              ) : (
                                <div key={f.key} style={{ flex: '1 1 180px', minWidth: 160 }}>
                                  <div className="muted" style={{ fontSize: 11, marginBottom: 2 }}>
                                    {f.label}
                                    {f.required ? <span style={{ color: 'var(--danger-text)' }}> *</span> : null}
                                  </div>
                                  <Input
                                    size="small"
                                    className={f.type === 'number' ? '' : 'mono'}
                                    value={n.values[f.key] === undefined ? '' : String(n.values[f.key])}
                                    placeholder={f.placeholder || ''}
                                    onChange={(ev) => setNativeValue(n.id, f.key, ev.target.value)}
                                  />
                                </div>
                              )
                            )}
                            {/* 只挂某一个接口：多接口时不选它就等于挂全部，容易覆盖变量 */}
                            <div style={{ flex: '0 0 180px', minWidth: 160 }}>
                              <div className="muted" style={{ fontSize: 11, marginBottom: 2 }}>
                                作用范围
                              </div>
                              <Select
                                size="small"
                                style={{ width: '100%' }}
                                value={n.appliesTo}
                                onChange={(v) => setNativeAppliesTo(n.id, v)}
                                options={[
                                  { value: '', label: '每个接口都挂' },
                                  ...apis.map((a: any, i: number) => ({
                                    value: String(i),
                                    label: '只挂第 ' + (i + 1) + ' 个：' + (a.data && a.data.name ? a.data.name : '接口 ' + (i + 1))
                                  }))
                                ]}
                              />
                            </div>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="muted" style={{ fontSize: 12 }}>
                  还没有附加元件。要提取 token 用「JSON 提取器」，要校验返回用「JSON 断言」/「状态码断言」——
                  这些 JMeter 原生元件比写脚本可靠，也不会互相覆盖变量。
                </div>
              )}
              <Space size={6} wrap>
                <Select
                  size="small"
                  style={{ width: 168 }}
                  placeholder="添加元件…"
                  value={null}
                  onChange={(v) => addNative(String(v))}
                  options={JMX_ELEMENTS.ELEMENT_KEYS.map((k: string) => {
                    const d = JMX_ELEMENTS.getElement(k);
                    return { value: k, label: d ? d.label : k };
                  })}
                />
                <Button size="small" type="link" icon={<ReadOutlined />} onClick={() => setTplOpen(true)}>
                  从模板选
                </Button>
              </Space>
            </ConfigSection>

            {/* 附加代码：把脚本模板里的断言 / 提取代码直接生成进 jmx（不用生成完再去 GUI 里拖元件） */}
            <ConfigSection
              title="附加代码（JSR223，可选）"
              summary={extraElements.length ? extraElements.length + ' 段' : '未添加'}
              open={!!openSec.extra}
              onToggle={() => toggleSec('extra')}
            >
              {extraElements.length ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {extraElements.map((e) => {
                    const rowOpen = !!openExtra[e.id];
                    return (
                      <div key={e.id} className="scriptgen-el">
                        <div
                          className="scriptgen-el-head"
                          role="button"
                          tabIndex={0}
                          aria-expanded={rowOpen}
                          title={extraSummary(e)}
                          onClick={() => toggleRow(setOpenExtra, e.id)}
                          onKeyDown={(ev) => {
                            if (ev.key === 'Enter' || ev.key === ' ') {
                              ev.preventDefault();
                              toggleRow(setOpenExtra, e.id);
                            }
                          }}
                        >
                          <Tag style={{ margin: 0 }}>
                            {e.type === 'pre' ? '前置处理' : e.type === 'post' ? '后置处理' : '断言'}
                          </Tag>
                          {e.name ? (
                            <Tag
                              color="geekblue"
                              style={{ margin: 0, fontSize: 11, maxWidth: 120, overflow: 'hidden', textOverflow: 'ellipsis' }}
                              title={e.name}
                            >
                              {e.name}
                            </Tag>
                          ) : null}
                          <span className="scriptgen-el-sum">{extraSummary(e)}</span>
                          <span className="scriptgen-sec-caret">{rowOpen ? '收起' : '展开'}</span>
                          <Button
                            type="text"
                            size="small"
                            danger
                            icon={<DeleteOutlined />}
                            onClick={(ev) => {
                              ev.stopPropagation();
                              removeExtra(e.id);
                            }}
                            aria-label={'删除附加代码 ' + (e.name || e.type)}
                          />
                        </div>
                        {rowOpen ? (
                          <div className="scriptgen-el-body" style={{ display: 'block' }}>
                            <Space size={6} style={{ marginBottom: 4 }}>
                              {/* 改类型：断言 / 前置 / 后置决定它落在采样器的哪个位置 */}
                              <Select
                                size="small"
                                value={e.type}
                                onChange={(v) => setExtra(e.id, { type: v })}
                                style={{ width: 108 }}
                                options={EXTRA_OPTIONS}
                              />
                            </Space>
                            <Input.TextArea
                              size="small"
                              className="mono"
                              value={e.code}
                              autoSize={{ minRows: 2, maxRows: 8 }}
                              placeholder={'// 从「脚本模板」带过来，或直接粘 Groovy 代码'}
                              onChange={(ev) => setExtra(e.id, { code: ev.target.value, name: '' })}
                            />
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="muted" style={{ fontSize: 12 }}>
                  还没有附加代码。点「脚本模板」挑一条断言/提取模板 → 「填入附加代码」，就会写进生成的 jmx。
                </div>
              )}
              <Space size={6}>
                <Button size="small" type="link" icon={<PlusOutlined />} onClick={addExtra}>
                  添加附加代码
                </Button>
                <Button size="small" type="link" icon={<ReadOutlined />} onClick={() => setTplOpen(true)}>
                  从模板选
                </Button>
              </Space>
            </ConfigSection>

            {/*
             * 动作栏：钉在左列底部（sticky）。
             * 表单再长，「生成预览 / 保存为 .jmx」都在手边，不用滚回最底部。
             *
             * v0.82.6：按钮顺序改成「生成 → 保存 → 复制 → 脚本模板」，模板挪到最后。
             * 起因：左列在 1080px 窗口下只有 340px，原来四个按钮按「模板 / 生成 / 保存 / 复制」
             * 排，一行放不下（合计 358px > 316px），被折行的是「复制」—— 也就是
             * 最重要的三个动作被拆到了两行。现在前三个（92+104+64+间距=272）稳稳一行，
             * 模板入口单独占第二行；它本来就是「去挑一段现成写法」的次要动作，
             * 上面「附加代码」区里还有一个同名入口，不需要挤在第一行抢注意力。
             *
             * 按钮的写法（size="small" + ReadOutlined + setTplOpen）保持原样不动：
             * scripts/test-fields-templates.cjs 用源码正则守着「这个入口存在」，
             * 换成 type="text" 会让那条守卫失效 —— 样式上的小收益不值得动一条回归线。
             */}
            <div className="scriptgen-actions">
              <Button type="primary" size="small" icon={<PlayCircleOutlined />} onClick={doGenJmx} loading={busy}>
                生成预览
              </Button>
              <Button size="small" icon={<SaveOutlined />} onClick={doSaveJmx} disabled={!jmxCode}>
                保存为 .jmx
              </Button>
              <Button size="small" icon={<CopyOutlined />} onClick={() => doCopy(jmxCode)} disabled={!jmxCode}>
                复制
              </Button>
              {/* 脚本模板入口：断言/提取代码的现成写法，选中可一键填进上面的附加代码 */}
              <Button size="small" icon={<ReadOutlined />} onClick={() => setTplOpen(true)}>
                脚本模板
              </Button>
            </div>
          </div>

          <div className="scriptgen-output">
            <div className="scriptgen-output-head">
              <span>{jmxFile || 'jmx 预览'}</span>
              <Space size={8}>
                {jmeterVersion ? (
                  <Tag color="green" style={{ margin: 0 }}>
                    JMeter {jmeterVersion}
                  </Tag>
                ) : null}
                {jmxCode ? (
                  <span className="muted" style={{ fontSize: 12 }}>
                    {jmxCode.split('\n').length} 行
                  </span>
                ) : null}
              </Space>
            </div>
            {/* 栏头固定、代码区自己滚：预览再长也不会把「成功没成功」顶出屏幕 */}
            <div className="scriptgen-output-body">
              {/* 保存成功后给下一步入口：直接去「压测脚本」页看刚生成的脚本 */}
              {savedJmx ? (
                <Alert
                  type="success"
                  showIcon
                  style={{ marginBottom: 8 }}
                  message={
                    <span>
                      已生成 <span className="mono">{savedJmx}</span>
                    </span>
                  }
                  action={
                    <Button size="small" type="link" icon={<ArrowRightOutlined />} onClick={goJmxPage}>
                      去「压测脚本」页查看
                    </Button>
                  }
                />
              ) : null}
              {/* 生成器算出来的提醒：集合人数凑不满、CSV 不在脚本目录… 这类「脚本看着好好的、一跑就出事」 */}
              {shownWarnings.length ? (
                <div style={{ marginBottom: 8 }}>
                  {shownWarnings.map((w: string, i: number) => (
                    <Alert
                      key={i}
                      type="warning"
                      showIcon
                      icon={<WarningOutlined />}
                      style={{ marginBottom: 6 }}
                      message={w}
                    />
                  ))}
                </div>
              ) : null}
              {jmxCode ? (
                // jmx 就是 XML：标签/属性/文本分开染色，行号方便对照 JMeter 树
                // marks：附加 JSR223 代码的体检结果（行号已映射到这份 jmx 的预览行），
                // 只标行 + 底部汇总，一个字符都不动
                <CodeBlock code={jmxCode} lang="xml" copyable={false} maxHeight="none" marks={jmxLintMarks} />
              ) : (
                <StateEmpty
                  kind="no-data"
                  object="JMX 脚本"
                  desc="选好接口和参数，点「生成预览」；生成的脚本可直接用 JMeter 打开"
                  action={{ label: '生成预览', onClick: doGenJmx }}
                />
              )}

              {/*
                只读 AI「JMX 审查」（第一批只读 AI）：拿这份 jmx 预览只读问一次模型。
                只读、不写库、不改脚本；面板自己判可用性、自己报错，这里不碰它的状态。
              */}
              {jmxCode ? <AiReviewPanel variant="jmx" xml={jmxCode} fileName={jmxFile} /> : null}
            </div>
          </div>
        </div>
      ) : null}

      {/* ============ 数据库 SQL（MySQL / SQLite） ============ */}
      {tab === 'sql' ? (
        <div className="scriptgen-body">
          <div className="scriptgen-form">
            <Alert
              type="info"
              showIcon
              style={{ marginBottom: 10 }}
              message="只生成 SQL，不连数据库、不执行"
              description={
                dialect === 'sqlite'
                  ? '复制到你的 SQLite 客户端（DB Browser / DBeaver / 命令行）执行。平台不保存任何连接信息。'
                  : '复制到你的 MySQL 客户端执行。平台不保存数据库密码。'
              }
            />

            <div className="scriptgen-field">
              <label>数据库类型</label>
              <Segmented
                size="small"
                value={dialect}
                onChange={(v) => {
                  setDialect(v as 'mysql' | 'sqlite');
                  setSqlCode('');
                }}
                options={[
                  { label: 'MySQL', value: 'mysql' },
                  { label: 'SQLite', value: 'sqlite' }
                ]}
              />
            </div>

            <div className="scriptgen-field">
              <label>{dialect === 'sqlite' ? '库文件名（用于注释，SQLite 一个文件就是一个库）' : '库名'}</label>
              <Input
                size="small"
                value={database}
                onChange={(e) => setDatabase(e.target.value)}
                placeholder={dialect === 'sqlite' ? 'test_db（会当成 test_db.db）' : 'test_db'}
              />
            </div>

            <div className="scriptgen-field">
              <label>操作</label>
              <Segmented
                size="small"
                value={sqlMode}
                onChange={(v) => {
                  setSqlMode(v as any);
                  setSqlCode('');
                }}
                options={[
                  { label: '快照', value: 'snapshot' },
                  { label: '清理', value: 'cleanup' },
                  { label: '还原', value: 'restore' }
                ]}
              />
            </div>

            {/* 快照 */}
            {sqlMode === 'snapshot' ? (
              <>
                <div className="scriptgen-field">
                  <label>方式</label>
                  <Segmented
                    size="small"
                    value={snapMode}
                    onChange={(v) => setSnapMode(v as any)}
                    options={[
                      { label: '建备份表', value: 'table' },
                      { label: dialect === 'sqlite' ? 'sqlite3 导出命令' : 'mysqldump 命令', value: 'dump' }
                    ]}
                  />
                </div>
                <div className="scriptgen-field">
                  <label>表名（逗号或空格分隔）</label>
                  <Input.TextArea
                    size="small"
                    rows={3}
                    value={snapTables}
                    onChange={(e) => setSnapTables(e.target.value)}
                    placeholder="t_order, t_user, t_product"
                  />
                </div>
              </>
            ) : null}

            {/* 清理 */}
            {sqlMode === 'cleanup' ? (
              <>
                <div className="scriptgen-field">
                  <label>表与操作</label>
                  <table className="jmx-table scriptgen-table">
                    <thead>
                      <tr>
                        <th style={{ width: '28%' }}>表名</th>
                        <th style={{ width: '20%' }}>方式</th>
                        <th>条件（DELETE 用）</th>
                        <th style={{ width: 32 }} />
                      </tr>
                    </thead>
                    <tbody>
                      {tableOps.map((o, i) => (
                        <tr key={i}>
                          <td>
                            <Input size="small" value={o.name} placeholder="t_order" onChange={(e) => setOp(i, 'name', e.target.value)} />
                          </td>
                          <td>
                            <Select
                              size="small"
                              value={o.mode}
                              onChange={(v) => setOp(i, 'mode', v)}
                              style={{ width: '100%' }}
                              options={[
                                { value: 'delete', label: 'DELETE' },
                                { value: 'truncate', label: dialect === 'sqlite' ? '清空(无TRUNCATE)' : 'TRUNCATE' },
                                { value: 'drop', label: 'DROP' }
                              ]}
                            />
                          </td>
                          <td>
                            <Input
                              size="small"
                              value={o.where}
                              disabled={o.mode !== 'delete'}
                              placeholder="create_time < '2026-01-01'"
                              onChange={(e) => setOp(i, 'where', e.target.value)}
                            />
                          </td>
                          <td>
                            <Button
                              type="text"
                              size="small"
                              danger
                              icon={<DeleteOutlined />}
                              aria-label={'删除第 ' + (i + 1) + ' 个目标表'}
                              onClick={() => removeOp(i)}
                            />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <Button size="small" type="link" icon={<PlusOutlined />} onClick={addOp}>
                    添加表
                  </Button>
                </div>

                {hasDanger ? (
                  <Alert
                    type="warning"
                    showIcon
                    icon={<WarningOutlined />}
                    style={{ marginBottom: 8 }}
                    message={dialect === 'sqlite' ? '有清空表 / DROP 操作，会整表清空' : '有 TRUNCATE / DROP 操作，会整表清空'}
                    description={
                      <Checkbox checked={confirmClear} onChange={(e) => setConfirmClear(e.target.checked)}>
                        我确认这是测试库，可以整表清空
                      </Checkbox>
                    }
                  />
                ) : null}
              </>
            ) : null}

            {/* 还原 */}
            {sqlMode === 'restore' ? (
              <div className="scriptgen-field">
                <label>还原对（原表 ← 备份表）</label>
                <table className="jmx-table scriptgen-table">
                  <thead>
                    <tr>
                      <th style={{ width: '26%' }}>原表</th>
                      <th style={{ width: '34%' }}>备份表</th>
                      <th style={{ width: '22%' }}>方式</th>
                      <th style={{ width: 32 }} />
                    </tr>
                  </thead>
                  <tbody>
                    {restorePairs.map((p, i) => (
                      <tr key={i}>
                        <td>
                          <Input size="small" value={p.table} placeholder="t_order" onChange={(e) => setPair(i, 'table', e.target.value)} />
                        </td>
                        <td>
                          <Input size="small" value={p.backup} placeholder="bak_t_order_20261124_113000" onChange={(e) => setPair(i, 'backup', e.target.value)} />
                        </td>
                        <td>
                          <Select
                            size="small"
                            value={p.mode}
                            onChange={(v) => setPair(i, 'mode', v)}
                            style={{ width: '100%' }}
                            options={[
                              { value: 'truncate-insert', label: '先清空再灌' },
                              { value: 'replace', label: 'REPLACE 覆盖' },
                              { value: 'insert', label: 'INSERT 追加' }
                            ]}
                          />
                        </td>
                        <td>
                          <Button
                            type="text"
                            size="small"
                            danger
                            icon={<DeleteOutlined />}
                            aria-label={'删除第 ' + (i + 1) + ' 组替换规则'}
                            onClick={() => removePair(i)}
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <Button size="small" type="link" icon={<PlusOutlined />} onClick={addPair}>
                  添加一组
                </Button>
              </div>
            ) : null}

            {/* 动作栏和 jmx 分支一样钉在左列底部，SQL 表单长的时候不用滚回去找按钮 */}
            <div className="scriptgen-actions">
              <Button type="primary" size="small" icon={<DatabaseOutlined />} onClick={doGenSql} loading={busy}>
                生成 SQL
              </Button>
              <Button size="small" icon={<CopyOutlined />} onClick={() => doCopy(sqlCode)} disabled={!sqlCode}>
                复制
              </Button>
            </div>
          </div>

          <div className="scriptgen-output">
            <div className="scriptgen-output-head">
              <span>SQL 预览</span>
              {sqlCode ? (
                <span className="muted" style={{ fontSize: 12 }}>
                  {sqlCode.split('\n').length} 行
                </span>
              ) : null}
            </div>
            {/* 栏头固定、语句区自己滚（和 jmx 预览同一套壳，长语句不会把栏头顶走） */}
            <div className="scriptgen-output-body">
              {sqlCode ? (
                <CodeBlock code={sqlCode} lang="sql" copyable={false} maxHeight="none" />
              ) : (
                <StateEmpty
                  kind="no-data"
                  object="SQL 脚本"
                  desc="填好库名、表和参数，点「生成 SQL」；只是生成语句，不会连库执行"
                  action={{ label: '生成 SQL', onClick: doGenSql }}
                />
              )}
            </div>
          </div>
        </div>
      ) : null}

      {/*
       * 脚本模板抽屉（和「压测脚本」页共用同一个组件）。
       * 传了 onPick 之后，JMeter 模板上会多一个「填入附加代码」按钮，
       * 这就是「无法编辑断言」那条需求的落地方式：模板 → 附加代码 → 生成进 jmx。
       */}
      <ScriptTemplatesDrawer
        open={tplOpen}
        onClose={() => setTplOpen(false)}
        onPick={pickTemplate}
        onPickNative={pickTemplateAsNative}
      />
    </div>
  );
}
