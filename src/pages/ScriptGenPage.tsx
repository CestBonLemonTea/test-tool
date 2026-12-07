import React, { useEffect, useMemo, useState } from 'react';
import { Button, Input, InputNumber, Select, Alert, Space, Segmented, Checkbox, Tag, Modal } from 'antd';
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
  ArrowRightOutlined
} from '@ant-design/icons';
import api from '../api';
import type { JmxSaveResult } from '../api';
import { toast } from '../msg';
import PageHeader from '../components/PageHeader';
import StateEmpty from '../components/states/StateEmpty';
import ScriptTemplatesDrawer from '../components/ScriptTemplatesDrawer';
import CodeBlock from '../components/CodeBlock';
import { takeJmxHandoff } from '../features/jmx/handoff';
import type { JmxHandoff } from '../features/jmx/handoff';
// 「测试数据」→「脚本生成」的 CSV 交接（文件 / 变量名 / 跳过首行）
import { takeCsvHandoff, csvVariableNames, headerHint } from '../features/jmx/csvHandoff';
import type { CsvHandoff } from '../features/jmx/csvHandoff';
// 并发场景预设 + 集合点校验（和生成器用的是同一份判断）
import { SCENARIOS, applyScenario, checkSync } from '../../shared/jmxPresets';
import { TOOLS } from '../../shared/collections';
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

const EXTRA_OPTIONS = [
  { value: 'pre', label: '前置处理' },
  { value: 'assertion', label: '断言' },
  { value: 'post', label: '后置处理' }
];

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
    if (h.domain) setDomain(h.domain);
    if (h.port) setPort(h.port);
    toast('已带入「' + (h.file || '源脚本') + '」的线程数 / Ramp-Up / 循环 / 域名 / 端口，选好接口就能重新生成');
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

  /* ---------- 附加代码增删改 ---------- */
  const addExtra = () => setExtraElements((prev) => prev.concat([{ id: ++extraSeq, type: 'assertion', code: '' }]));
  const removeExtra = (id: number) => setExtraElements((prev) => prev.filter((e) => e.id !== id));
  const setExtra = (id: number, patch: Partial<Omit<ExtraElement, 'id'>>) =>
    setExtraElements((prev) => prev.map((e) => (e.id === id ? Object.assign({}, e, patch) : e)));

  /** 模板抽屉「填入附加代码」：占位符已按模板默认值填好，生成即可跑 */
  const pickTemplate = (item: { type: ExtraType; code: string; name: string }) => {
    setExtraElements((prev) => prev.concat([{ id: ++extraSeq, type: item.type, code: item.code, name: item.name }]));
    toast('已填入附加代码（' + (item.type === 'assertion' ? '断言' : item.type === 'pre' ? '前置处理' : '后置处理') + '），点「生成预览」写进 jmx');
  };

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
        extraElements: buildExtras()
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
        extraElements: buildExtras()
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

      {/* ============ JMeter 脚本 ============ */}
      {tab === 'jmx' ? (
        <div className="scriptgen-body">
          <div className="scriptgen-form">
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
                options={apis.map((a) => ({
                  value: a.id,
                  label: `${a.data.method} ${a.data.url} · ${a.title}`
                }))}
              />
            </div>

            <div className="scriptgen-field">
              <label>测试计划名</label>
              <Input size="small" value={planName} onChange={(e) => setPlanName(e.target.value)} />
            </div>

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

            {/* 集合点（同步定时器）：秒杀那类「同一毫秒一起打」的场景 */}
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

            <div className="scriptgen-row">
              <div className="scriptgen-field">
                <label>RT 上限（毫秒，0=不生成断言）</label>
                <InputNumber size="small" min={0} max={600000} value={rtLimit} onChange={(v) => setRtLimit(Number(v) || 0)} style={{ width: '100%' }} />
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

            {/* CSV 参数化（规划要求「参数化配置」） */}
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

            {/* 附加代码：把脚本模板里的断言 / 提取代码直接生成进 jmx（不用生成完再去 GUI 里拖元件） */}
            <div className="scriptgen-field">
              <label>附加代码（JSR223，可选）</label>
              {extraElements.length ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {extraElements.map((e) => (
                    <div
                      key={e.id}
                      style={{
                        border: '1px solid var(--line-soft)',
                        borderRadius: 6,
                        padding: 6,
                        background: 'var(--surface)'
                      }}
                    >
                      <Space size={6} style={{ width: '100%', justifyContent: 'space-between' }}>
                        <Space size={6}>
                          <Select
                            size="small"
                            value={e.type}
                            onChange={(v) => setExtra(e.id, { type: v })}
                            style={{ width: 108 }}
                            options={EXTRA_OPTIONS}
                          />
                          {e.name ? (
                            <Tag style={{ fontSize: 11, maxWidth: 150, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                              {e.name}
                            </Tag>
                          ) : null}
                        </Space>
                        <Button
                          type="text"
                          size="small"
                          danger
                          icon={<DeleteOutlined />}
                          onClick={() => removeExtra(e.id)}
                          aria-label={'删除附加代码 ' + (e.name || e.type)}
                        />
                      </Space>
                      <Input.TextArea
                        size="small"
                        className="mono"
                        value={e.code}
                        autoSize={{ minRows: 2, maxRows: 8 }}
                        placeholder={'// 从「脚本模板」带过来，或直接粘 Groovy 代码'}
                        onChange={(ev) => setExtra(e.id, { code: ev.target.value, name: '' })}
                        style={{ marginTop: 6 }}
                      />
                    </div>
                  ))}
                </div>
              ) : (
                <div className="muted" style={{ fontSize: 12 }}>
                  还没有附加代码。点「脚本模板」挑一条断言/提取模板 → 「填入附加代码」，就会写进生成的 jmx。
                </div>
              )}
              <Space size={6} style={{ marginTop: 2 }}>
                <Button size="small" type="link" icon={<PlusOutlined />} onClick={addExtra}>
                  添加附加代码
                </Button>
                <Button size="small" type="link" icon={<ReadOutlined />} onClick={() => setTplOpen(true)}>
                  从模板选
                </Button>
              </Space>
            </div>

            <div className="scriptgen-field">
              <label>JMeter 版本</label>
              <div className="muted" style={{ fontSize: 12 }}>
                {jmeterVersion ? (
                  <>
                    <Tag color="green" style={{ marginRight: 6 }}>
                      {jmeterVersion}
                    </Tag>
                    （已写入脚本，打开不会提示版本不一致）
                  </>
                ) : (
                  '生成时自动从「设置 → 压测」的 JMeter 路径读取'
                )}
              </div>
            </div>

            <Space size={6} wrap style={{ marginTop: 8 }}>
              {/* 脚本模板入口：断言/提取代码的现成写法，选中可一键填进上面的附加代码 */}
              <Button size="small" icon={<ReadOutlined />} onClick={() => setTplOpen(true)}>
                脚本模板
              </Button>
              <Button type="primary" size="small" icon={<PlayCircleOutlined />} onClick={doGenJmx} loading={busy}>
                生成预览
              </Button>
              <Button size="small" icon={<SaveOutlined />} onClick={doSaveJmx} disabled={!jmxCode}>
                保存为 .jmx
              </Button>
              <Button size="small" icon={<CopyOutlined />} onClick={() => doCopy(jmxCode)} disabled={!jmxCode}>
                复制
              </Button>
            </Space>
          </div>

          <div className="scriptgen-output">
            <div className="scriptgen-output-head">
              <span>{jmxFile || 'jmx 预览'}</span>
              {jmxCode ? (
                <span className="muted" style={{ fontSize: 12 }}>
                  {jmxCode.split('\n').length} 行
                </span>
              ) : null}
            </div>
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
              <CodeBlock code={jmxCode} lang="xml" copyable={false} maxHeight="none" />
            ) : (
              <StateEmpty
                kind="no-data"
                object="JMX 脚本"
                desc="选好接口和参数，点「生成预览」；生成的脚本可直接用 JMeter 打开"
                action={{ label: '生成预览', onClick: doGenJmx }}
              />
            )}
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

            <Space size={6} wrap style={{ marginTop: 8 }}>
              <Button type="primary" size="small" icon={<DatabaseOutlined />} onClick={doGenSql} loading={busy}>
                生成 SQL
              </Button>
              <Button size="small" icon={<CopyOutlined />} onClick={() => doCopy(sqlCode)} disabled={!sqlCode}>
                复制
              </Button>
            </Space>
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
      />
    </div>
  );
}