import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { Table, Input, Button, Tag, Popconfirm, Select, Dropdown, Modal, Tooltip, Space } from 'antd';
import type { InputRef } from 'antd';
import {
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
  CopyOutlined,
  EditOutlined,
  DeleteOutlined,
  StarFilled,
  GlobalOutlined,
  DownloadOutlined,
  UploadOutlined,
  CloudDownloadOutlined,
  BarChartOutlined,
  MoreOutlined,
  ImportOutlined,
  FileTextOutlined,
  SettingOutlined,
  CodeOutlined,
} from '@ant-design/icons';
import api from '../api';
import { toast } from '../msg';
import { clipboardHint } from '../utils/clipboardHint';
// 列宽分配（v0.81.1）：下限抬升 + 亏空再分配，纯函数，单独放在 shared/ 便于单测
import { allocateWidths } from '../../shared/columnWidths';
// P2-1：搜索要排除的敏感字段和主进程同一个事实源（store.js 的 searchableDataExpr 也读它）
import { SECRET_KEYS } from '../../shared/collections';
import { buildCurl, fmtTime, recordToText } from '../utils';
import RecordForm from './RecordForm';
import FilterPopover from './FilterPopover';
import RecordDetail from './RecordDetail';
import AiFlowDraftPanel from './ai/AiFlowDraftPanel';
import OptionEditor from './OptionEditor';
import VarFillModal from './VarFillModal';
import SyncResultModal from './SyncResultModal';
// OpenAPI servers → 环境（v0.81.1）：自包含组件，不往上提 state
import { ServerImportButton } from '../features/env/ServerImport';
import ChangeImpactModal from './ChangeImpactModal';
import ImportReportModal from './ImportReportModal';
import CurlImportModal from './CurlImportModal';
// v1.16.0（批 C）：缺陷记录专属的「导出清单」弹窗（Markdown / 通用 CSV / Jira CSV）
import BugExportModal from './BugExportModal';
import { BugDetailModal, BugFormModal } from './BugLedger';
import PageShell from './shell/PageShell';
import { parseAccounts, accountTagsOf, AccountRow } from './AccountsEditor';
import { OverflowTip } from './OverflowTip';
import { parseElements } from './PageElementsEditor';
import { rowTipOf } from './rowTips';
import { asArray, fieldOptions, getOptionsSync, loadOptions, OptionsMap } from '../options';
import { capabilitiesOf, hasHeaderAction, HeaderAction } from '../features/collections/capabilities';
import { listFieldsWithEnv } from '../features/env/siteFields';
import { useEnvColumns } from '../features/env/listColumns';
import { refreshEnv, envUrlOf } from '../features/env/store';
import { applySiteEnvToggle } from '../features/env/siteEnvToggle';
import { apiCellMeta } from '../features/env/apiCell';
import { menuDescOf, manageDescOf } from './headerActionText';
import IoIntroModal, { IoIntroKind } from './IoIntroModal';
import { setAllureHandoff } from '../features/allure/handoff';
import { setFlowHandoff } from '../features/flows/handoff';
import StateEmpty from './states/StateEmpty';
import StateError from './states/StateError';
import LoadingRows, { SKELETON_DELAY_MS } from './states/LoadingRows';
import RunReportSummary from './RunReportSummary';
// v1.18.0：详情字段区下面的「被谁引用」（接口 / 页面 / 站点 / 执行的其它引用关系）
import BackRefsPanel from './BackRefsPanel';
import EnvCompareButton from './EnvCompareButton';
import { aggregateRuns } from '../../shared/runSummary';
import { buildHayIndex, matchHay, normalizeKeyword, readHay, recordHay } from '../utils/searchIndex';
import { DIALOG_W } from '../dialogWidth';
import type { OnNavigate } from '../route';

/** 每页条数（分页受控 + 页码收敛共用，别再写裸数字 50） */
const PAGE_SIZE = 50;

/**
 * 「窄窗口」的分界（v0.82.6）。
 *
 * 取 1180 与 styles.css 里 `.tool-grid / .reg-grid / .scriptgen-body / .config-body`
 * 那一批「两栏 → 单栏」的断点同一档，也正好是侧栏开始收窄的那一档 ——
 * 全站只有一个「窄」的定义，不在每个文件里各挑一个数字。
 *
 * 用到两处：标签栏是否默认收起、列表要不要砍掉「更新时间」列。
 *
 * 比较一律用 `>`（不是 `>=`）：CSS 那边写的是 `@media (max-width: 1180px)`，
 * 1180 本身已经算窄（侧栏收窄、两栏塌单栏），JS 这边就得跟它同一侧，
 * 否则正好 1180px 时会出现「侧栏已经变窄、列却没砍」这种半套状态。
 */
const NARROW_W = 1180;

/**
 * 分栏的最小窗口宽度（v0.92.1）。
 *
 * 低于它就退回抽屉模式。算式：正文 = 窗口 − 侧栏(226/200) − .main 内边距 40；
 * 分栏要再扣右栏 340 + gap 12，而表格自身 min-width 是 760。
 * 1240 时正文约 1014 − 352 = 662 → 仍要横向滚，但至少首列 + 关键列还在；
 * 再窄就真的只剩两列半，不如回抽屉（老路径一行没改）。
 */
const SPLIT_MIN_W = 1240;

/**
 * 「分栏 + 窄窗口砍列」的两档阈值（v0.91.0 跟着右栏宽度重算）。
 *
 * 这两个数管的不是窗口宽度，是**表格能拿到多少像素**。实测（1440 窗口、右栏 340）：
 *   表格宽 = 窗口宽 − 653（侧栏 226 + main 内边距 40 + 右栏 340 + 两处 gap/内边距）
 * 而各列下限加起来（含勾选/操作/更新这些定额列）：
 *   · 全 7 列（标题/关联接口/类型/状态/执行时间/结果/更新）≈ 970px → 窗口要 ≥ 1640
 *   · 去掉关联接口/执行时间后 5 列 ≈ 636px              → 窗口要 ≥ 1289
 *
 * 所以：
 *   WIDE_SPLIT_W  = 1640  低于它就砍「关联接口 + 执行时间」（这两条右边详情第一屏就有）
 *   NARROW_SPLIT_W = 1360 低于它再砍「更新时间」（列表本来就按最近修改排序）
 * v0.90 及以前右栏是 420，同样的表宽出现在窗口大 80px 处（1440），现在整体下移 80px。
 *
 * 为什么非得算这么细：这两个数写大了，宽屏上也白砍两列；写小了，1440 的笔记本上
 * 7 列塞进 787px —— 最后一列「更新」会被切在屏幕边上（实测截图），比砍列更难懂。
 * scripts/test-exec-panel.cjs 把这两档和右栏宽度钉在一起。
 */
const NARROW_SPLIT_W = 1360;
const WIDE_SPLIT_W = 1640;

/**
 * 列表上方工具行的高度（v1.3.0.1）。
 *
 * 它和表头 sticky 是一对：工具行贴在 `.pg-body` 顶部，表头要停在它下面，
 * 所以 `sticky={{ offsetHeader: COLLECTION_TOOLS_H }}` 必须等于 CSS 里
 * `.collection-tools` 的 `height`（02-shell.css，同一段注释里写着这个数）。
 * 只改一处就会出现「表头钻到工具行底下」或者「工具行下面空一截」。
 */
const COLLECTION_TOOLS_H = 48;

/**
 * 三态槽位（抄 CasePage / CodeScanPage 那套 `{data, error, detail, at}`）。
 *
 *   data  = **上一次成功**读到的记录；读取失败时坚决不清（见 loadAll 的 catch）
 *   error = 这一次没读成功的原因
 *   total / truncated = 主进程 `records:list` 新回包里带的「同过滤条件下的全量条数」
 *                       和「这次是不是只给了前 N 条」
 *
 * 为什么 total / truncated 也塞进槽位，而不是各自一个 state：
 *   它们和 items 是**同一次请求**的产物。拆开就会出现「行数已经是新集合的、
 *   总数还是上一次的」这种半新半旧画面 —— 那正是本次要消灭的「界面自相矛盾」。
 */
type CollSlot = {
  data: any[];
  error: string;
  detail: string;
  at: number;
  total: number;
  truncated: boolean;
};

/** 空槽位（换集合时用它重置；别在渲染路径里造新对象，免得依赖数组每次都变） */
const EMPTY_SLOT: CollSlot = { data: [], error: '', detail: '', at: 0, total: 0, truncated: false };

/**
 * `records:list` 的回包归一化。
 *
 * 契约已经改成 `{ items, total, truncated }`（total 是同过滤条件的全量条数，
 * truncated = 展示数 < total）。这里再兜一层裸数组：
 * 预览模式的 mock / 尚未升级的主进程还会回数组，过渡期少炸一次比多写三行值。
 */
function listPayload(res: any): { items: any[]; total: number; truncated: boolean } {
  if (Array.isArray(res)) return { items: res, total: res.length, truncated: false };
  const items = res && Array.isArray(res.items) ? res.items : [];
  const total = res && typeof res.total === 'number' ? res.total : items.length;
  // truncated 以主进程为准；拿不到就按「总数比列表多」自己判，别静默当全集
  return { items, total, truncated: !!(res && res.truncated) || total > items.length };
}

/**
 * F11（评审报告 §3.4）：切页即卸载重取 —— 渲染进程侧的 records 快照缓存。
 *
 * 为什么需要：App 是按 route 条件渲染，没有 keep-alive，切走再切回来组件整个重建，
 * 每次都要等一次 IPC + 一次整表渲染，看着像「页面在重新加载」。
 *
 * 为什么做成「先画缓存 + 无条件重新验证」而不是「N 秒内直接用缓存」：
 *   后者会让界面显示和库里不一致，正是本轮在修的那类 bug。
 *   这里缓存只负责「第一帧别空着」，真结果永远以本次请求为准。
 *
 * 缓存只活在渲染进程内存里：不过 IPC、不落盘，退出即失效。
 */
const RECORDS_CACHE = new Map<string, { at: number; items: any[]; total: number; truncated: boolean }>();
/** 超过这个年龄的快照连「先画一帧」都不值当（避免画出去年的一张表） */
const RECORDS_CACHE_MAX_AGE = 10 * 60 * 1000;

function readRecordsCache(key: string) {
  const hit = RECORDS_CACHE.get(key);
  if (!hit) return null;
  if (!(Date.now() - hit.at <= RECORDS_CACHE_MAX_AGE)) {
    RECORDS_CACHE.delete(key);
    return null;
  }
  return hit;
}

function writeRecordsCache(key: string, page: { items: any[]; total: number; truncated: boolean }) {
  RECORDS_CACHE.set(key, { at: Date.now(), items: page.items, total: page.total, truncated: page.truncated });
}

/**
 * 可点击容器的键盘通道（Enter / Space 等同点击，和 Sidebar 的 nav-item 同一个最小配方）。
 *
 * 为什么用 `role="button" + tabIndex` 而不是 `<button>`：
 *   `.tag-item` / `.account-picker-item` 这些类只给 div 写过样式（没有 `border:none;
 *   background:transparent` 这类按钮复位），而 styles.css 不归本文件改。
 *   直接换成 `<button>` 会立刻多出浏览器默认的灰底 + 2px 边框；
 *   而用行内样式复位又会把 `.tag-item:hover` 的背景色一起盖掉（行内永远赢过类）。
 *   所以先补「能聚焦 + 能用键盘激活」，语义与视觉都不动，样式侧后续可无痛换成 <button>。
 */
function activateOnEnterSpace(e: React.KeyboardEvent, run: () => void) {
  if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
    e.preventDefault();
    run();
  }
}

type Props = {
  conf: any;
  onCounts: () => void;
  /** 从用例抽屉跳过来时带上要打开的记录 id */
  openRecordId?: string;
  onOpenedRecord?: () => void;
  /** 变更影响面里点用例 → 跳到用例详情 */
  onOpenCase?: (filePath: string, caseTitle: string) => void;
  /** 接口详情里「记一笔」→ 跳到这里，表单预填好这次要记的执行 */
  logFor?: any;
  onLoggedRun?: () => void;
  onLogRun?: (record: any) => void;
  /**
   * 页面互跳（和 v0.45 的 JmxPage / ScriptGenPage 同一个模式）：
   * 「关联报告」点一下要切到「报告分析」页，路由只有 App 拿得到。
   */
  onNavigate?: OnNavigate;
};


/**
 * 把 data 转成可搜索文本，**排除敏感字段**。
 *
 * 为什么需要：前端有一层本地过滤（filtered），
 * 直接 JSON.stringify(data) 会把密码拼进去 → 搜密码明文能命中。
 *
 * P2-1：排除规则不再自己写一份，**直接从 shared/collections 的 SECRET_KEYS 派生**
 * （和 store.js 的 searchableDataExpr 读的是同一张表）：
 *   - 顶层密钥字段（'password' 这种不带 [] 的路径）→ 整个键排除
 *   - 嵌套路径（'accounts[].password' / 'variables[].value'）→ 数组里对应的叶子排除，
 *     父字段其它列（账号名、变量名）照常能搜
 * 另外保留老的顶层 password / secret / token 兜底：不传 secretPaths 的旧调用方也搜不到密码。
 */
function searchableText(data: any, secretPaths: string[] = []): string {
  // 顶层整条排除的键
  const topSkip = new Set<string>(['password', 'secret', 'token']);
  // 数组字段里要排除的叶子：accounts → {password}、variables → {value}
  const arraySkip: Record<string, Set<string>> = { accounts: new Set(['password']) };
  for (const p of secretPaths || []) {
    const m = /^(\w+)\[\]\.(\w+)$/.exec(String(p));
    if (m) {
      if (!arraySkip[m[1]]) arraySkip[m[1]] = new Set();
      arraySkip[m[1]].add(m[2]);
      continue;
    }
    topSkip.add(String(p));
  }

  /**
   * 递归清掉命中规则的叶子。
   *
   * @param node     当前节点
   * @param fieldKey 所属顶层字段名（用 arraySkip 查这一列要排除哪些叶子）
   * @param mode     'element' = 数组元素 {key,value,secret}：按叶子名跳过
   *                 'map'     = 字段值是「字典」形状 {KEY: 值} / {KEY: {value,secret}}：
   *                             键名保留（能按变量名搜），值一律当敏感丢掉
   */
  const scrub = (node: any, fieldKey: string | null, mode: 'element' | 'map' = 'element'): any => {
    if (node === null || node === undefined) return node;
    if (Array.isArray(node)) return node.map((item: any) => scrub(item, fieldKey, 'element'));
    if (typeof node !== 'object') return node;
    const skip = fieldKey ? arraySkip[fieldKey] : null;
    const copy: any = {};
    for (const k of Object.keys(node)) {
      if (mode === 'element') {
        if (skip && skip.has(k)) continue;
        copy[k] = scrub(node[k], fieldKey, 'element');
        continue;
      }
      /*
       * map 形状：
       *   {KEY: {value, secret}} → 这一项本身就是元素，按 element 规则递归（value 被跳过）
       *   {KEY: '值'}           → 值没有归属列可认，按「值敏感」丢掉；只留最后的键名
       */
      const v = node[k];
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        copy[k] = scrub(v, fieldKey, 'element');
      } else if (skip && skip.has('value')) {
        // 值丢掉、键名留着（变量名能搜，值搜不到）
        copy[k] = '';
      } else {
        copy[k] = scrub(v, fieldKey, 'element');
      }
    }
    return copy;
  };

  const out: any = {};
  for (const k of Object.keys(data || {})) {
    if (topSkip.has(k)) continue;
    let v: any = data[k];

    // 关键：accounts / variables 存的是 **JSON 字符串**（不是数组），
    // 要先 parse 再处理，否则整个字符串（含密码）会被拼进搜索文本。
    if (typeof v === 'string' && /^[[{]/.test(v.trim())) {
      try {
        const parsed = JSON.parse(v);
        if (parsed && typeof parsed === 'object') v = parsed;
      } catch (e) {
        /* 不是 JSON，保持原样 */
      }
    }

    /*
     * 纯文本 KEY=VALUE 形态（siteFields.parseEnvVars 认的第三种形状）：
     * 不是 JSON，走不到上面的 parse 分支，值会原样进搜索文本。
     * 这个字段的 secretPaths 声明了「值敏感」→ 只留 `=` 前的键名（变量名照常能搜）。
     */
    const skipLeaf = arraySkip[k];
    if (skipLeaf && skipLeaf.has('value') && typeof v === 'string' && !/^[[{]/.test(v.trim())) {
      out[k] = v
        .split(/\r?\n/)
        .map((line: string) => {
          const eq = line.indexOf('=');
          return eq >= 0 ? line.slice(0, eq).trim() : line.trim();
        })
        .filter(Boolean);
      continue;
    }
    /*
     * 字典形状（siteFields.parseEnvVars 的 `{KEY: 值}` / `{KEY: {value, secret}}`）：
     * 平铺那种 `{TOKEN: 'abc'}` 没有 secret 位，按 secretPaths 声明「值敏感」整个丢掉值。
     */
    if (skipLeaf && skipLeaf.has('value') && v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = scrub(v, k, 'map');
      continue;
    }

    out[k] = scrub(v, k);
  }
  return JSON.stringify(out);
}

/**
 * 页头「⋯」菜单的动作元数据。
 *
 * 注意：这里只有「怎么显示」，没有「哪个集合支持」——
 * 后者在 shared/collections.js 的 capabilities.headerActions 里。
 */
const HEADER_ACTION_META: Record<HeaderAction, { label: string; icon: React.ReactNode }> = {
  importData: { label: '导入 JSON', icon: <UploadOutlined /> },
  importTemplate: { label: '下载模板', icon: <FileTextOutlined /> },
  exportData: { label: '导出', icon: <DownloadOutlined /> },
  refresh: { label: '刷新', icon: <ReloadOutlined /> },
  importReport: { label: '导入压测报告', icon: <BarChartOutlined /> },
  importCurl: { label: '粘贴 cURL 导入', icon: <ImportOutlined /> },
  syncOpenApi: { label: '从 Apifox 同步', icon: <CloudDownloadOutlined /> },
  impact: { label: '上次同步变更', icon: <CloudDownloadOutlined /> }
};

const pad2 = (n: number) => String(n).padStart(2, '0');

/** 「⋯」里的两套选项集管理入口（接口记录 → 模块，页面元素 → 项目） */
const OPTION_MANAGE_LABEL: Record<'module' | 'project', string> = {
  module: '管理模块…',
  project: '管理项目…'
};

/** 时间戳 → HH:mm（状态栏「上次同步 12:03」） */
function clockText(ts: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

export default function CollectionPage({
  conf,
  onCounts,
  openRecordId,
  onOpenedRecord,
  onOpenCase,
  logFor,
  onLoggedRun,
  onLogRun,
  onNavigate
}: Props) {
  /**
   * 列表数据的唯一事实源（三态槽位）。
   *
   * 原来这里是 `const [all, setAll] = useState<any[]>([])`，全文件没有一个 error 状态：
   * 读库失败 → catch 里只弹一条 toast → 列表还是空的 → 界面走「还没有记录 + 新增」，
   * 用户以为数据没了，开始重复录入（报告 C1：唯一会诱发数据事故的一条）。
   * 现在 failure 有独立位置，渲染优先级 loading → error → no-match → no-data。
   */
  const [slot, setSlot] = useState<CollSlot>(EMPTY_SLOT);
  // 下面几十处 memo / 筛选都读 all，这里解构出来保持字面不变（data 引用变了才算新数据）
  const all = slot.data;
  const [loading, setLoading] = useState(false);
  /**
   * v0.73.3：骨架屏要「慢 180ms 才出现」。
   *
   * 用户反馈：切侧栏目录时有一闪而过的灰条（截图里是 5 行骨架）。
   * 根因不是渲染错了，而是**加载太快**——数据在本地 sql.js 里，
   * 一次 records 查询常常 10ms 内返回，于是：
   *   骨架出现 → 立刻被数据/空态顶掉 → 屏幕闪一下
   * 对毫秒级加载，显示加载态反而是负收益。
   *
   * 做法：loading 先置 true（拦并发、置灰按钮都用它），
   * 但**只有它持续超过 180ms 才允许骨架上屏**。快的时候什么都不显示，
   * 慢的时候（比如库被占用、首次冷启动）仍然有骨架。
   */
  const [showSkeleton, setShowSkeleton] = useState(false);

  const [keyword, setKeyword] = useState('');
  const [detail, setDetail] = useState<any>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [formRecord, setFormRecord] = useState<any>(null);
  // 每次打开表单 +1，配合 key 强制重挂载（清掉上次的残留状态）
  const [formSeq, setFormSeq] = useState(0);
  // cURL 导入：解析结果作为表单预填值
  const [curlOpen, setCurlOpen] = useState(false);
  // 一键启动时选账号（多个账号且没设默认）
  const [accountPicker, setAccountPicker] = useState<{
    accounts: AccountRow[];
    resolve: (a: AccountRow | null) => void;
  } | null>(null);
  const [formPrefill, setFormPrefill] = useState<any>(null);
  const [formWarnings, setFormWarnings] = useState<any[]>([]);
  /*
   * v1.16.0（批 C）缺陷台账：
   *   bugExportOpen —— 「导出清单」弹窗（只对 bugs 集合出现）
   *   bugQuick*     —— 快速新建：只问标题 + 严重级，回车即存；其余字段存完在详情里点「编辑」补
   */
  const [bugExportOpen, setBugExportOpen] = useState(false);
  const [bugQuickOpen, setBugQuickOpen] = useState(false);
  const [bugQuickName, setBugQuickName] = useState('');
  const [bugQuickSeverity, setBugQuickSeverity] = useState('一般');
  const [bugQuickBusy, setBugQuickBusy] = useState(false);
  /** 快速新建的标题输入框：弹窗打开动画结束后把焦点放进来（回车即存才顺手） */
  const bugQuickInputRef = useRef<any>(null);
  const [varTarget, setVarTarget] = useState<any>(null);
  const [linkMap, setLinkMap] = useState<Record<string, string>>({});
  /**
   * 筛选状态（v0.91.0）：从「工具条上一排 chip」改成「右栏筛选卡里的四组维度」。
   *
   * 一个 Record 装所有维度，key 是维度标识、value 是选中值（'' = 全部）：
   *   'kind' / 'result' / 'env'  → 对应记录 data 上的同名字段
   *   '__fav'                    → 只看收藏
   *   '__tag'                    → 标签
   * 为什么不再一个维度一个 useState：五个维度就有五份「重置 / 判空 / 记依赖」，
   * 漏一处就是「切了集合筛选还留着」那种界面撒谎（v0.86 就踩过 tagFilter 漏重置）。
   * 现在清空、判空、记依赖全走这一个对象。
   */
  const [dimFilters, setDimFilters] = useState<Record<string, string[]>>({});
  const [openCopy, setOpenCopy] = useState(true);
  const [sortKey, setSortKey] = useState('updated_desc');
  const [busyIO, setBusyIO] = useState(false);
  /** 「设为环境」正在写哪一条（按 id 禁用那一行的按钮，别整表转圈） */
  const [busyEnvId, setBusyEnvId] = useState('');
  /**
   * 「导入备份 / 下载模板 / 导出」的说明弹窗（v0.81.3）。
   *
   * 这三件事的实现细节（只认 .json、会合并不会重复、档名带集合名和日期、
   * 不含密码明文…）原来全塞在「⋯」菜单项下面，把菜单撑得比屏幕还宽。
   * 现在菜单只留一句话，细节挪到**点完之后**的这一屏 —— 用户已经在动手了，
   * 这时候讲才有人看，也才有地方讲清楚。
   */
  const [ioIntro, setIoIntro] = useState<IoIntroKind>('');
  // 分页受控：换标签 / 搜索 / 换集合要回第 1 页，别停在上一个列表的第 n 页
  const [page, setPage] = useState(1);
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<any>(null);
  // 上次同步的变更清单（关掉卡片后还能从页头重新打开）
  const [impact, setImpact] = useState<any>(null);
  const [opts, setOpts] = useState<OptionsMap>(getOptionsSync());
  const [reportOpen, setReportOpen] = useState(false);
  const [impactOpen, setImpactOpen] = useState(false);
  /**
   * 左侧标签栏已经在 v0.91.0 下线（标签改成右栏筛选卡里的一维），
   * 这里的 asideOpen / asideUserSet 两个状态随之删除 —— 留着就是两个没人读的
   * useState，下一个人会以为还在控制什么。
   *
   * 记一笔历史原因，免得以后有人想把左栅加回来时又踩一遍：
   * v0.82.6 之所以让标签栏「窄窗口自动收起」，是因为窗口最小宽 1080、
   * 扣掉侧栏与内边距只剩 840，标签栏 176 之后表格只剩 ~650，
   * 而各列下限加起来 704 —— 「可切换 / 操作」两列被推到视口外。
   * 现在那 176px 直接不存在了，表格拿到的就是它该拿的宽度。
   */
  /** 「⋯ → 管理模块… / 管理项目…」弹窗（只嵌 OptionEditor 的单套件模式） */
  const [manageKind, setManageKind] = useState<'module' | 'project' | ''>('');
  const searchRef = useRef<InputRef>(null);
  /** 「AI 草拟流程」入口的展开状态（只对流程模板集合生效；面板是页内只读草稿，不写库） */
  const [flowDraftOpen, setFlowDraftOpen] = useState(false);

  const caps = useMemo(() => capabilitiesOf(conf), [conf]);

  /**
   * 列表列：sites / apis 的环境列由 features/env/listColumns 出，
   * 已经在 putFields 里配过的同名字段要剔掉，否则两列说同一件事。
   */
  const envListFields = useMemo(() => listFieldsWithEnv(conf), [conf]);

  /**
   * 本页有没有「模块 / 项目」这一套选项集？
   *
   * 只看字段声明，不写 `conf.key === 'apis'`：接口记录挂 module、页面元素挂 project，
   * 以后别的集合也要用同一套管理入口时，这里不用改。
   */
  const optionManageKind = useMemo<'module' | 'project' | ''>(() => {
    const hit = (conf.fields || []).find(
      (f: any) => f && f.type === 'selectOrCreate' && (f.optionsKey === 'module' || f.optionsKey === 'project')
    );
    return hit ? (hit.optionsKey as 'module' | 'project') : '';
  }, [conf]);

  /**
   * 关联报告：字段名 + 「什么条件下才显示」都由 capabilities.linkedReport 决定。
   *
   * 为什么不按集合名写死判断：
   *   v0.46 刚把「某个集合支持什么」收口到 shared/collections.js 的 capabilities，
   *   页面再按 key 写 if/else 就等于把刚拆掉的耦合装回去。
   *   没有这个能力的集合（其余 4 个）自然什么都不渲染，代码路径完全不变。
   */
  const linkedReportDir = (r: any): string => {
    const cap = caps.linkedReport;
    if (!cap) return '';
    const d = (r && r.data) || {};
    // 例：压测（kind=perf）的 reportDir 是 JMeter 报告，报告分析页解析不了，不挂入口
    //     Allure 归档现在有 api / ui 两档，两档都能回报告（equals 归一化成数组）
    if (cap.when) {
      const raw = d[cap.when.field];
      const cur = String(raw === undefined || raw === null ? '' : raw);
      const allow = Array.isArray(cap.when.equals) ? cap.when.equals : [cap.when.equals];
      if (allow.indexOf(cur) < 0) return '';
    }
    return String(d[cap.field] || '').trim();
  };

  /** 点「关联报告」→ 带着报告目录跳到「报告分析」，到那边自动解析 */
  const openLinkedReport = (r: any) => {
    const dir = linkedReportDir(r);
    if (!dir) {
      toast('这条记录没有关联报告', 'warning');
      return;
    }
    if (!onNavigate) {
      toast('打不开报告分析页', 'warning');
      return;
    }
    // 交接槽只生效一次：报告页挂载时 take，拿完即清空
    setAllureHandoff({ dir, from: r && r.title ? String(r.title) : '' });
    onNavigate({ type: 'tool', key: 'report' });
  };

  /**
   * 请求序号（F4 / 和 ReportPage:202-222 同一套写法）。
   *
   * 本页的 loadAll 会被 7 个地方调：进页、刷新、导入、OpenAPI 同步、删除、
   * 详情里删完、表单保存完。连点两下「刷新」或「同步完刚好又点了刷新」时，
   * 先发的请求可能后回来 —— 旧回包直接盖掉新结果，用户看到的是上一次的库。
   * 只认最后发出去那一次，过期的整包丢掉。
   */
  const loadSeq = useRef(0);
  /** v0.73.3：骨架屏的延迟定时器（只有加载超过 180ms 才露，避免快速加载时闪一下） */
  const skeletonTimer = useRef<any>(null);

  // 卸载时清掉待触发的骨架定时器（组件已经没了，别让它再 setState）
  useEffect(() => {
    return () => {
      if (skeletonTimer.current) {
        clearTimeout(skeletonTimer.current);
        skeletonTimer.current = null;
      }
    };
  }, []);

  /*
   * 载入完成后清空多选（v0.74.9）。
   *
   * 数据换了一批，之前选的 id 可能已经不存在了 —— 留着会让「已选 3 条」
   * 变成谎话（实际只找得到 1 条）。
   */
  const loadAll = async () => {
    const seq = loadSeq.current + 1;
    loadSeq.current = seq;
    setLoading(true);
    /**
     * 只在「慢」的时候露骨架（v0.73.3，见 showSkeleton 的注释）。
     * 定时器跟着这一次加载走：快就读秒失败、什么都不显示；
     * 组件卸载或更新的一次加载开始时清掉，避免旧定时器把骨架又点亮。
     */
    if (skeletonTimer.current) clearTimeout(skeletonTimer.current);
    skeletonTimer.current = setTimeout(() => {
      if (seq === loadSeq.current) setShowSkeleton(true);
    }, SKELETON_DELAY_MS);
    try {
      const res = await api.records(conf.key);
      // 期间又发了一次：这份结果作废，别去覆盖新的一次
      if (seq !== loadSeq.current) return;
      const page = listPayload(res);
      /*
       * 数据换了一批，之前选中的 id 可能已经不在列表里 —— 留着会让
       * 「已选 3 条」变成谎话（实际只找得到 1 条）。所以按当前列表过一遍，
       * 只保留仍然存在的（v0.74.9）。
       */
      const alive = new Set(page.items.map((r: any) => String(r.id)));
      setPicked((prev) => prev.filter((id) => alive.has(id)));
      setSlot({ data: page.items, error: '', detail: '', at: Date.now(), total: page.total, truncated: page.truncated });
      // 只缓存成功的结果：失败时缓存里留着的是上一次的完整数据，比空表诚实
      writeRecordsCache(conf.key, page);
    } catch (e: any) {
      if (seq !== loadSeq.current) return;
      const msg = e && e.message ? e.message : e;
      /**
       * **只记错误，不清 data**（P5 / v0.41.2 的病历）。
       *
       * 一次读库失败不等于库里没有东西：目录只读、库文件被杀软占用、数据目录
       * 被挪走都会让这次查询抛错，而数据一条都没少。旧实现在这条路径上清屏，
       * 于是「读不到」被渲染成「还没有记录」，用户转头就开始重复录入。
       */
      setSlot((prev) => ({
        ...prev,
        error: '读取「' + conf.name + '」失败：' + msg,
        detail: e && e.stack ? String(e.stack) : String(msg),
        at: Date.now()
      }));
      toast('加载失败：' + msg, 'error');
    } finally {
      if (seq === loadSeq.current) {
        setLoading(false);
        // 慢加载已经露过骨架，收尾时一并撤掉；快加载没露过，这里也是空操作
        if (skeletonTimer.current) {
          clearTimeout(skeletonTimer.current);
          skeletonTimer.current = null;
        }
        setShowSkeleton(false);
      }
    }
  };

  /**
   * 清空所有筛选（空状态里的「清空筛选」按钮用）。
   *
   * 原来空状态只有一句「换个关键词，或点左侧「全部」清空筛选」——
   * 让用户自己去找，而且「全部」在左侧标签栏第一项，不好找。
   * 空状态必须自带下一步按钮（三态组件的设计原则）。
   *
   * v0.91.0：维度收进一个对象，所以这里就一行 —— 不必再逐个 setXxx('')。
   */
  const clearAllFilters = () => {
    setKeyword('');
    setDimFilters({});
  };

  /** 当前是否有任何筛选条件生效 */
  const hasAnyFilter = !!(keyword || Object.keys(dimFilters).some((k) => dimFilters[k]));

  useEffect(() => {
    setKeyword('');
    setDimFilters({});
    setSortKey('updated_desc');
    setDetail(null);
    /**
     * 换集合 = 换语境：上一套记录不能挂在新页头下面
     * （行、标签栏、筛选项全都对不上，那同样是「界面在撒谎」）。
     * 所以这里重置一次槽位。
     *
     * 注意它**不等于**「读失败就清屏」：重置发生在发起请求之前，
     * loadAll 的 catch 只写 error、绝不动 data —— 失败不清屏是另一条路径。
     */
    setSlot(EMPTY_SLOT);
    /**
     * F11（评审报告 §3.4）：切页即卸载重取。
     *
     * 没有 keep-alive，App 里是按 route 条件渲染，切走再切回来组件整个重建、
     * 槽位回到 EMPTY_SLOT，于是每次切页都要等一次 IPC + 一次整表渲染。
     *
     * 这里的做法是「先画缓存、同时无条件重新验证」（stale-while-revalidate）：
     *   · 有缓存就**立即**把上一份结果画出来，切页不再白一下；
     *   · 但仍然照常发一次请求，回来就地替换 —— 所以不存在「缓存放着过期数据
     *     不更新、界面上显示的和库里不一样」。这一点很重要：本轮要修的正是
     *     「界面在骗人」，加缓存绝不能变成新的谎言来源。
     *   · 缓存是进程内的、按集合 key 分开，TTL 只用来决定「久到没参考价值的快照
     *     还要不要先画一帧」，不参与正确性判断。
     */
    const cached = readRecordsCache(conf.key);
    if (cached) {
      setSlot({ data: cached.items, error: '', detail: '', at: cached.at, total: cached.total, truncated: cached.truncated });
    }
    loadAll();
    /**
     * 环境列表也顺手刷一次（v0.81.0）：页头的「当前环境」和接口记录的完整地址都读它。
     * 挂在进集合这条路径上是因为「网站管理」里刚改完根地址、切到接口页就该看到新地址 ——
     * 只靠页头自己 mount 时读一次，改完不刷新会显示旧地址，那种「刚改完没生效」最容易被当成 bug。
     * refreshEnv 内部有并发合并，多个页面同时打进来只发一次请求。
     */
    refreshEnv();
    api
      .settings()
      .then((s: any) => setOpenCopy(!s || s.openCopyPassword !== false))
      .catch(() => {});
    const linkFields = conf.fields.filter((f: any) => f.type === 'link' && f.linkTo);
    if (linkFields.length) {
      // 环境已经是账号自己的字段了，这里只解析成名称，别重复显示
      Promise.all(
        linkFields.map(async (f: any) => {
          // records:list 回的是 { items, total, truncated }，这里只要行
          const rows = listPayload(await api.records(f.linkTo).catch(() => [])).items;
          return rows.map((r: any) => [r.id, r.title] as [string, string]);
        })
      )
        .then((groups: any[][]) => setLinkMap(Object.fromEntries(groups.flat())))
        .catch(() => {});
    }
  }, [conf.key]);

  // 选项配置（环境 / 角色）随时可能在设置页被改过，进集合就取一次
  useEffect(() => {
    loadOptions().then(setOpts).catch(() => {});
  }, [conf.key]);

  // 从接口详情点「记一笔」进来：直接开一张预填好的新表单（还没 id，保存就是新增）
  useEffect(() => {
    if (!logFor) return;
    setFormRecord({ collection: conf.key, data: logFor, tags: [], favorite: false });
    setFormSeq((n) => n + 1);
    setFormOpen(true);
    if (onLoggedRun) onLoggedRun();
  }, [logFor]);

  // 接口记录页：读上次同步的变更，页头给个入口（有变更才有，没变更不占地方）
  useEffect(() => {
    if (caps.sync !== 'openapi') return;
    api
      .lastSyncChanges()
      .then((v: any) => setImpact(v && v.changed && v.changed.length ? v : null))
      .catch(() => {});
  }, [conf.key, caps.sync]);

  // 从用例抽屉点接口跳过来：列表到齐后直接把那条记录打开
  useEffect(() => {
    if (!openRecordId) return;
    const hit = all.find((r: any) => r.id === openRecordId);
    if (hit) {
      setDetail(hit);
      if (onOpenedRecord) onOpenedRecord();
    }
  }, [openRecordId, all]);

  const weekCount = useMemo(() => all.filter((r) => Date.now() - r.created_at < 7 * 86400000).length, [all]);
  /**
   * 上次同步时间：同步结果里的 at 优先；没有就看记录上的 syncedAt。
   * 只用来显示，不参与任何同步判断。
   */
  const lastSyncAt = useMemo(() => {
    const list: number[] = [];
    if (impact && impact.at) list.push(Number(impact.at));
    for (const r of all) {
      const v = Number((r.data || {}).syncedAt || 0);
      if (v) list.push(v);
    }
    return list.length ? Math.max.apply(null, list) : 0;
  }, [all, impact]);
  // 全部能力都从 capabilities 读：页面里不再按集合 key 写分支
  const noFav = !caps.favorite;
  const opensInBrowser = !!caps.open;

  const tagList = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of all) for (const t of r.tags || []) map.set(t, (map.get(t) || 0) + 1);
    return Array.from(map.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-Hans-CN'));
  }, [all]);

  /* ---------------- 筛选维度（v0.91.0：右栏筛选卡的四组） ---------------- */

  /** 取某个维度的当前选中值（空数组 = 全部） */
  const dimVals = (key: string) => (dimFilters[key] || []) as string[];

  /**
   * 点一行 = 切换这一项的选中状态（v1.3.0 改多选）。
   *
   * 单选时代点第二项会替换第一项；现在同一维可以同时选「冒烟」和「高风险」，
   * 命中逻辑变成「同维取或、跨维取与」。选空之后把这个键整个删掉，
   * 免得留下一堆空数组让 activeDimCount 和依赖数组反复变引用。
   */
  const pickDim = (key: string, value: string) =>
    setDimFilters((prev) => {
      const next = { ...prev };
      const cur = next[key] || [];
      const at = cur.indexOf(value);
      const after = at >= 0 ? cur.filter((v) => v !== value) : cur.concat(value);
      if (after.length) next[key] = after;
      else delete next[key];
      return next;
    });

  /** 清掉整维（浮层里的「全部」行） */
  const clearDim = (key: string) =>
    setDimFilters((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });

  /**
   * 一条记录在某维度上是否命中。
   *
   * `env` / `kind` 这类字段可能是多选（数组），命中任意一个就算 ——
   * 这条口径原来只写在 filterField 那条分支里，现在所有字段维度共用一份，
   * 免得「类型支持多选、结果不支持」这种只在某个集合上复现的怪事。
   */
  const matchDim = (r: any, key: string, val: string) => {
    if (key === '__fav') return !!r.favorite;
    if (key === '__tag') return (r.tags || []).indexOf(val) >= 0;
    const v = (r.data || {})[key];
    return Array.isArray(v) ? v.indexOf(val) >= 0 : String(v === undefined || v === null ? '' : v) === val;
  };

  /**
   * 搜索索引：**每批数据（loadAll）算一次**，不是每次按键算一次。
   *
   * 为什么用 Map<id, hay> 而不是往 record 上挂 `_hay`：
   *   record 会被 RecordDetail / RecordForm 当 payload / exportData 复用，
   *   多一个字段就有混进导出文件的风险 —— 索引是派生数据，不该跟着数据走。
   *   data 段的脱敏仍然走 searchableText（排除密码），这里只负责拼装 + 小写一次。
   */
  const hayIndex = useMemo(
    () =>
      buildHayIndex(
        all,
        (r: any) => String(r && r.id ? r.id : ''),
        (r: any) => (r ? recordHay(r, searchableText(r.data || {}, (SECRET_KEYS as any)[conf.key] || [])) : '')
      ),
    [all, conf.key]
  );

  /**
   * 关键词走 deferred：输入框立刻响应，列表晚一帧跟上。
   * 几千条记录时同步过滤会让每次按键掉帧（useDeferredValue 把重活降级成低优先级渲染）。
   *
   * 位置放在计数之前：浮层里的计数也要吃关键词，先有索引和 kw 才谈得上「底表」。
   */
  const deferredKeyword = useDeferredValue(keyword);
  const kw = normalizeKeyword(deferredKeyword);
  const searching = keyword !== deferredKeyword;

  /**
   * 每个选项旁边那个计数（v0.91.0）。
   *
   * 口径（v1.3.1 改）：底表 = 「当前已载入的记录」再叠加**除本维之外的其它维度 + 关键词**，
   * 本维自身不参与。也就是说这个数字回答的是「我接着点这一项，列表能剩几条」。
   *
   * 为什么改成这样：旧口径是纯 `all` 统计，实测搜「退款」列表 0 行、浮层还写着
   * 「测试 2 / 预发 1」——用户一眼就认定计数是假的，比数字偏大更难解释。
   * 而「本维不算」保证同一维里两项不互相抵消：勾了「测试」之后「预发」仍显示
   * 只按预发算的条数，而不是被压成 0。
   * 这套口径和案例索引页的 `countCases` 一致 —— 同一个浮层不能两个页面两套数。
   *
   * 底表仍然只覆盖**已载入**的行：`records:list` 有 LIMIT，载入数可能小于库里总数，
   * 所以浮层底部要把这件事和「已叠加其它筛选」一起写明（U5：静默截断不许含糊）。
   */
  const countBases = useMemo(() => {
    const cache = new Map<string, any[]>();
    return (key: string) => {
      const hit = cache.get(key);
      if (hit) return hit;
      let rows = all;
      for (const k of Object.keys(dimFilters)) {
        if (k === key) continue;
        const vals = dimFilters[k] || [];
        if (!vals.length) continue;
        rows = rows.filter((r: any) => vals.some((v) => matchDim(r, k, v)));
      }
      if (kw) rows = rows.filter((r: any) => matchHay(readHay(hayIndex, r.id), kw));
      cache.set(key, rows);
      return rows;
    };
  }, [all, dimFilters, kw, hayIndex]);

  const countOf = (key: string, val: string) => {
    // matchDim 已经认得 __tag / __fav 这两个虚拟维度，这里不用再各写一条分支
    return countBases(key).filter((r: any) => matchDim(r, key, val)).length;
  };

  /** 「全部」行：放开这一维、其它条件照旧时的条数（和上面同一张底表） */
  const totalOf = (key: string) => countBases(key).length;

  /**
   * 维度表：按**集合自己的字段声明**长出来，不写死集合名。
   *
   *   · filterField 那一维（站点/接口是「环境」，测试执行是「类型」）—— 原来那排
   *     chip 唯一表达得清楚的维度，现在给上「全部 + 各选项 + 计数」；
   *   · result —— 有「结果」字段的集合才有（测试执行：正常/异常/未判定）；
   *   · env —— 有环境字段且不是 filterField 的集合才有（测试执行）；
   *   · 收藏 / 标签 —— 由记录本身的 favorite / tags 算。
   *
   * 0 计数的选项**照样渲染**：「异常 0」本身是信息（说明这一批里没有异常），
   * 把它滤掉会让人以为这个维度不存在。
   */
  const filterDims = useMemo(() => {
    const dims: { key: string; title: string; rows: { value: string; label: string; count: number }[] }[] = [];
    const pushFieldDim = (key: string, title: string) => {
      const f = conf.fields.find((x: any) => x.key === key);
      if (!f) return;
      const list = fieldOptions(f, opts);
      if (!list.length) return;
      dims.push({
        key,
        title,
        rows: list.map((o: any) => ({
          value: String(o.value),
          label: String(o.label),
          count: countOf(key, String(o.value))
        }))
      });
    };

    if (conf.filterField) {
      const f = conf.fields.find((x: any) => x.key === conf.filterField);
      pushFieldDim(conf.filterField, String((f && f.label) || conf.filterField));
    }
    // 结果维度：字段名就叫 result（RUN_RESULT_OPTIONS：正常 / 异常 / 未判定）
    if (conf.filterField !== 'result' && conf.fields.some((x: any) => x.key === 'result')) {
      pushFieldDim('result', '结果');
    }
    // 环境维度：字段声明了 optionsKey='env' 且它不是 filterField（否则就是上面第一维）
    const envField = conf.fields.find((x: any) => x.key === 'env' || x.optionsKey === 'env');
    if (envField && envField.key !== conf.filterField) {
      pushFieldDim(envField.key, '环境');
    }
    if (!noFav) {
      dims.push({
        key: '__fav',
        title: '收藏',
        rows: [{ value: '1', label: '仅看收藏', count: countOf('__fav', '1') }]
      });
    }
    if (tagList.length) {
      dims.push({
        key: '__tag',
        title: '标签',
        // 标签名从 tagList 来（全量出现过哪些标签），数字走 countOf —— 和别的维度同一张底表
        rows: tagList.map((t) => ({ value: t.name, label: t.name, count: countOf('__tag', t.name) }))
      });
    }
    return dims;
  }, [conf, opts, noFav, tagList, countBases]);

  /** 有几维正在生效（触发器上的角标；一维选 3 个仍算 1 维） */
  const activeDimCount = Object.keys(dimFilters).filter((k) => (dimFilters[k] || []).length).length;

  const filtered = useMemo(() => {
    let rows = all;
    /*
     * 维度筛选（v0.91.0）：一个循环管所有维度，不再每个维度一条 if。
     *
     * 旧写法是「收藏 / 标签 / filterField」三条并列分支，加第四个维度就得回来改这里，
     * 而且总有人忘了把新维度写进下面那个「回第 1 页」的依赖数组。
     */
    for (const key of Object.keys(dimFilters)) {
      const vals = dimFilters[key] || [];
      if (!vals.length) continue;
      // 同维多选取「或」：选了冒烟 + 高风险，两类都留下
      rows = rows.filter((r) => vals.some((v) => matchDim(r, key, v)));
    }
    if (kw) {
      // 搜索范围：标题 + 标签 + data（**排除密码字段**，脱敏在 searchableText 里做完）
      // 匹配只做 indexOf —— 拼装和 toLowerCase 已经在 hayIndex 里一次性做掉了
      rows = rows.filter((r) => matchHay(readHay(hayIndex, r.id), kw));
    }
    const sorted = rows.slice();
    if (sortKey === 'updated_asc') sorted.sort((a, b) => a.updated_at - b.updated_at);
    else if (sortKey === 'title_asc') sorted.sort((a, b) => String(a.title).localeCompare(String(b.title), 'zh-Hans-CN'));
    else if (sortKey === 'title_desc') sorted.sort((a, b) => String(b.title).localeCompare(String(a.title), 'zh-Hans-CN'));
    else sorted.sort((a, b) => b.updated_at - a.updated_at);
    return sorted;
  }, [all, kw, dimFilters, sortKey, hayIndex]);

  /**
   * 换集合 / 改筛选 / 改排序 → 回第 1 页。
   *
   * **依赖里没有 `all`**：保存或删除一条记录后 loadAll() 会换掉 all，
   * 旧实现把它当筛选条件，于是「在第 2 页改一条 → 保存 → 被踹回第 1 页」。
   * 数据变少的越界情况由下面单独的收敛效应处理（只夹紧，不归零）。
   */
  useEffect(() => {
    setPage(1);
  }, [conf.key, kw, dimFilters, sortKey]);

  useEffect(() => {
    const max = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    setPage((p) => (p > max ? max : p));
  }, [filtered.length]);

  /**
   * 站点列表的「设为环境 / 取消环境」（v0.81.3）。
   *
   * 为什么单独一个 handler 而不是走 store：这只是改**一个**布尔值，
   * 但必须走 `api.saveRecord`（带 baseUpdatedAt 做冲突检测），不能整表重存。
   * 只传 `{data:{asEnv}}` 是**不行**的 —— store/主进程对已知字段是覆盖语义，
   * 没带的字段会被清空。所以拼装 payload 的逻辑收在 features/env/siteEnvToggle.ts，
   * 那里负责把原 data 原样带上、只翻 asEnv 这一位。
   */
  const onToggleEnv = (site: any, next: boolean) => {
    const id = String((site && site.id) || '');
    if (!id || busyEnvId) return;
    setBusyEnvId(id);
    applySiteEnvToggle(site, next)
      .then(async (res: any) => {
        if (res && res.ok) {
          toast(next ? '已设为环境' : '已取消环境');
          await loadAll();
          refreshEnv();
        } else if (res && res.conflict) {
          toast(res.message || '这条站点刚被别处改过，已刷新', 'warning');
          await loadAll();
        } else {
          toast((res && res.message) || '改失败', 'error');
        }
      })
      .catch((e: any) => toast('改失败：' + (e && e.message ? e.message : e), 'error'))
      .finally(() => setBusyEnvId(''));
  };

  const doExport = async () => {
    setBusyIO(true);
    try {
      /**
       * 集合页导出默认**不含密码明文**。
       *
       * 为什么要改（原来传的是 true）：
       *   导出后用户很可能直接发给别人 / 传网盘，
       *   里面带着 DPAPI 解出来的原始密码——静默泄露。
       *   需要密码时去「设置 → 数据与备份 → 导出含密码」，
       *   那里有明确的二次确认。
       */
      const res = await api.exportData(false, conf.key);
      if (res && res.ok) {
        const masked = Number(res.maskedFields) || 0;
        const maskedNote = masked > 0 ? `，其中 ${masked} 个字段已脱敏` : '（未命中需脱敏字段）';
        toast(`已导出 ${res.count} 条${maskedNote}${res.file ? '：' + res.file : ''}`);
      } else if (res && res.message) toast(res.message, 'warning');
    } catch (e: any) {
      toast('导出失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setBusyIO(false);
    }
  };

  /**
   * 下载「导入模板」：这个集合的一条字段齐全的示例记录。
   *
   * 为什么放在导入按钮旁边：用户点导入前最常问的就是
   * 「文件长什么样、字段叫什么」。给一条能直接导入的样例，
   * 比让他去翻文档快得多（模板由主进程按 shared/collections.js 生成，
   * 集合加字段模板会自动跟着变）。
   */
  const doTemplate = async () => {
    setBusyIO(true);
    try {
      const res = await api.importTemplate(conf.key);
      if (res && res.ok) {
        const name = res.file ? String(res.file).split(/[\\/]/).pop() : '';
        toast(name ? `模板已保存：${name}` : '模板已保存');
      } else if (res && res.canceled) {
        /* 用户自己在保存框点了取消，不用打扰 */
      } else if (res && res.message) {
        toast(res.message, 'warning');
      }
    } catch (e: any) {
      toast('下载模板失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setBusyIO(false);
    }
  };

  const doImport = async () => {
    setBusyIO(true);
    try {
      const res = await api.importData(conf.key);
      if (res && res.ok) {
        toast(`已导入 ${res.imported} 条${res.skipped ? `（跳过 ${res.skipped} 条）` : ''}`);
        await loadAll();
        onCounts();
      } else if (res && res.message) {
        toast(res.message, 'warning');
      }
    } catch (e: any) {
      toast('导入失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setBusyIO(false);
    }
  };

  /** 从 Apifox 导出的 openapi.json 同步接口镜像（幂等，重复点不会造重复记录） */
  const doSync = async () => {
    setSyncing(true);
    try {
      const res = await api.syncOpenApi();
      if (!res || res.canceled) return;
      if (!res.ok) {
        toast(res.message || '同步失败', 'error');
        return;
      }
      setSyncResult(res);
      const st = (res && res.stats) || {};
      setImpact(st.changed ? { at: st.at, changed: st.changedList || [], affectedCases: st.affectedCases || 0 } : null);
      await loadAll();
      onCounts();
    } catch (e: any) {
      toast('同步失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setSyncing(false);
    }
  };

  /* ------------------------------------------------------------------ *
   * v1.16.0（批 C）：缺陷记录的两处专属交互（其它集合一行不走）
   *
   *   快速新建 —— 只问标题 + 严重级（默认取字段 default「一般」）；状态默认「待处理」。
   *             回车即存；「保存并继续补充」存完直接进完整编辑表单。
   *   导出清单 —— 页头按钮打开 BugExportModal；范围 / 格式 / 预览 / 复制 / 保存都在那个组件里，
   *             本页只负责把整批记录和 linkMap（id → 可读名字）递进去。
   *
   * 为什么用 conf.key === 'bugs' 而不是往 capabilities 加字段：
   *   capabilities 的类型在 features/collections/capabilities.ts 里是封闭清单（本批不改那个文件），
   *   同页的 flows（AI 草拟流程按钮）也是按 key 判的；两处都是「只给一个集合的专属入口」。
   * ------------------------------------------------------------------ */
  const bugFields = conf.key === 'bugs' ? conf.fields || [] : [];
  const bugSeverityField = bugFields.find((f: any) => f.key === 'severity');
  const bugStatusField = bugFields.find((f: any) => f.key === 'status');
  const bugSeverityOptions = bugSeverityField ? fieldOptions(bugSeverityField, opts) : [];
  const bugDefaultSeverity = String((bugSeverityField && bugSeverityField.default) || '一般');
  /** 默认状态读字段 default（唯一事实源在 shared/collections.js），别在这儿另抄一份 */
  const bugDefaultStatus = String((bugStatusField && bugStatusField.default) || '待处理');

  const openCreate = () => {
    /*
     * 缺陷记录走「快速新建」：标题 + 严重级就能存（核心理念），不把一长串表单拍在脸上。
     * 其余字段（环境 / 接口 / 关联执行 / 用例 / 复现步骤…）存完点详情里的「编辑」随时补。
     */
    if (conf.key === 'bugs') {
      setBugQuickName('');
      setBugQuickSeverity(bugDefaultSeverity);
      setBugQuickBusy(false);
      setBugQuickOpen(true);
      return;
    }
    setFormRecord(null);
    /*
     * v0.81.3：新建站点显式写 `asEnv: false`。
     *
     * 不写的话这条记录就没有 asEnv 字段，而 siteIsEnv 的**兼容口径**是「缺字段=环境」——
     * 于是每新建一条站点就自动混进环境下拉，越建越脏。要的是「新记录默认不算环境，
     * 要用就在列表里点一下『设为环境』」，老记录继续靠兼容口径算环境。
     * 只有 sites 需要；别的集合传 null，保持原行为。
     */
    setFormPrefill(capabilitiesOf(conf).formPrefillAsEnv ? { asEnv: false } : null);
    setFormWarnings([]);
    setFormSeq((n) => n + 1);
    setFormOpen(true);
  };

  /**
   * 快速新建缺陷 → 落库。
   *
   * 载荷字段名就是 shared/collections.js 的契约（name / severity / status），
   * 和批 B「回归对比一键建缺陷」调的是同一个 api.saveRecord。
   *   thenEdit=false：存完打开这条的详情窗口（确认记下了，要补字段点「编辑」）
   *   thenEdit=true ：存完直接打开完整编辑表单（RecordForm），保存后仍是同一条记录
   */
  const saveBugQuick = async (thenEdit: boolean) => {
    const name = String(bugQuickName || '').trim();
    if (!name) {
      toast('请填写缺陷标题', 'error');
      return;
    }
    if (bugQuickBusy) return;
    setBugQuickBusy(true);
    try {
      // 发现日期默认今天（和 RecordForm 的 defaultToday 同一口径）：快速新建只问标题 + 严重级，
      // 日期不该逼用户填，但落库就带着——列表「发现日期」列当场有值，导出也不会空着。
      const now = new Date();
      const today = now.getFullYear() + '-' + pad2(now.getMonth() + 1) + '-' + pad2(now.getDate());
      const saved: any = await api.saveRecord({
        collection: 'bugs',
        data: {
          name,
          severity: bugQuickSeverity || bugDefaultSeverity,
          status: bugDefaultStatus,
          foundAt: today
        },
        tags: [],
        favorite: false
      });
      setBugQuickBusy(false);
      setBugQuickOpen(false);
      toast('已记下缺陷');
      await loadAll();
      onCounts();
      if (saved && saved.id) {
        if (thenEdit) {
          setFormRecord(saved);
          setFormPrefill(null);
          setFormWarnings([]);
          setFormSeq((n) => n + 1);
          setFormOpen(true);
        } else {
          setDetail(saved);
        }
      }
    } catch (e: any) {
      setBugQuickBusy(false);
      toast('保存失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  /**
   * 快捷键（状态栏有提示，所以必须真的能用）：
   *   Ctrl/⌘ + N 新增
   *   /          聚焦搜索（输入框里按 / 不抢）
   *   Esc        关闭详情抽屉
   */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const typing =
        !!el &&
        (el.tagName === 'INPUT' ||
          el.tagName === 'TEXTAREA' ||
          el.tagName === 'SELECT' ||
          el.isContentEditable);

      /*
        Ctrl/⌘+N 的两个豁免（静默数据丢失）：
          1) 正在输入框里打字 —— 和下面 `/` 分支同一套 typing 判据，不能只对 `/` 生效；
          2) 表单已经打开 —— openCreate() 会 setFormSeq(n+1)，配合 RecordForm 的
             key={...formSeq} 触发强制重挂载，等于把用户填了一半（含编辑中的记录）
             直接换成一张空白新增表单：无确认、无提示、不可撤销。
        表单是单例，已打开就什么都不做，别"再开一个新增"。
        preventDefault 仍然先做：输入框里按 Ctrl+N 也不该让 Electron 新开窗口。
      */
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        // v1.16.0：缺陷的快速新建弹窗开着时同样不重开（否则会把已敲的标题清空）
        if (typing || formOpen || bugQuickOpen) return;
        openCreate();
        return;
      }
      if (e.key === '/' && !typing) {
        e.preventDefault();
        searchRef.current?.focus();
        return;
      }
      if (e.key === 'Escape' && detail) {
        setDetail(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // formOpen / bugQuickOpen 进依赖：Ctrl+N 的「表单已打开就跳过」判断要读到最新的值
  }, [detail, formOpen, bugQuickOpen]);

  /** cURL 解析完成 → 关弹窗，用解析结果预填表单 */
  const onCurlImport = (parsed: any) => {
    setFormRecord(null);
    setFormPrefill({
      name: parsed.name || '',
      method: parsed.method || 'GET',
      url: parsed.url || '',
      headers: parsed.headers || '',
      body: parsed.body || '',
      source: 'cURL 导入'
    });
    setFormWarnings(parsed.warnings || []);
    setFormSeq((n) => n + 1);
    setFormOpen(true);
  };

  /**
   * cURL 批量导入（v0.74.9）：直接落库，不逐条填表。
   *
   * 三种动作（由弹窗里每条冲突单独选好带过来）：
   *   new       库里没有 → 新增
   *   overwrite 有冲突且用户选「覆盖」→ 用 `existingId` 走更新
   *   duplicate 有冲突且用户选「都留」→ 新增，名称加后缀避免同名看混
   *   （skip 在弹窗里就被过滤掉了，不会传进来）
   *
   * 为什么逐条调 saveRecord 而不是做一个批量通道：
   *   每条要做的动作不同（新增/更新），而且导入条数是个位数到几十条，
   *   逐条走的是同一个 IPC，出问题也只看得到明确的一条。
   */
  const onCurlImportMany = async (plan: any[]) => {
    let created = 0;
    let updated = 0;
    const failed: string[] = [];

    for (const p of plan) {
      const d = p.parsed || {};
      const data: any = {
        name: d.name || '',
        method: d.method || 'GET',
        url: d.url || '',
        headers: d.headers || '',
        body: d.body || '',
        source: 'cURL 导入'
      };

      try {
        if (p.action === 'overwrite' && p.existingId) {
          await api.saveRecord({ collection: conf.key, id: p.existingId, data });
          updated += 1;
        } else {
          // 都留：名称加后缀，否则两条同名在列表里根本分不出来
          if (p.action === 'duplicate') data.name = (data.name || '未命名') + '-2';
          await api.saveRecord({ collection: conf.key, data });
          created += 1;
        }
      } catch (e: any) {
        failed.push((d.name || d.url || '？') + '：' + (e && e.message ? e.message : e));
      }
    }

    if (failed.length) {
      toast(`导入完成：新增 ${created}、更新 ${updated}，失败 ${failed.length} 条`, 'warning');
      // 失败明细给到警告弹窗，别让用户只知道「有几条失败」却不知道是哪几条
      setFormWarnings(failed.map((f) => ({ field: 'url', text: f })));
    } else {
      toast(`导入完成：新增 ${created} 条` + (updated ? `，更新 ${updated} 条` : ''));
    }

    await loadAll();
    onCounts();
  };

  /**
   * 导入压测报告 → 预填一张 runs 表单（还没 id，保存就是新增）。
   * 只填能自动算的指标，结论留空让用户写。
   */
  const importReport = (report: any) => {
    const name = (report.name || '压测').replace(/[\\/]/g, '');
    const durationText = report.durationS ? `${Math.round(report.durationS)}s` : '';
    const data: any = {
      name: `${name} · ${report.samples} 样本`,
      kind: 'perf',
      result: report.fails > 0 ? 'bad' : 'ok',
      ranAt: report.mtime || Date.now(),
      scene: name,
      concurrency: report.concurrency || '',
      duration: durationText,
      tps: report.tps ? Math.round(report.tps * 100) / 100 : '',
      p90: report.p90 === null || report.p90 === undefined ? '' : Math.round(report.p90),
      p95: report.p95 === null || report.p95 === undefined ? '' : Math.round(report.p95),
      p99: report.p99 === null || report.p99 === undefined ? '' : Math.round(report.p99),
      errRate: Math.round((report.errRate || 0) * 100) / 100,
      samples: report.samples || '',
      reportDir: report.dir || '',
      report: report.files && report.files.htmlIndex ? report.files.htmlIndex : '',
      conclusion: ''
    };
    setFormRecord({ collection: conf.key, data, tags: [], favorite: false });
    setReportOpen(false);
    setFormSeq((n) => n + 1);
    setFormOpen(true);
  };

  /**
   * 页头「⋯」菜单：动作集合与顺序完全由 capabilities.headerActions 决定。
   * 处理函数按动作 key 分发，不判断集合 key。
   */
  const runHeaderAction = (key: string) => {
    // 三个 I/O 动作先过一屏说明（细节在那儿讲），确认后才真的动手
    if (key === 'importData') setIoIntro('import');
    else if (key === 'importTemplate') setIoIntro('template');
    else if (key === 'exportData') setIoIntro('export');
    else if (key === 'refresh') loadAll();
    else if (key === 'importReport') setReportOpen(true);
    else if (key === 'importCurl') setCurlOpen(true);
    else if (key === 'syncOpenApi') doSync();
    else if (key === 'impact') setImpactOpen(true);
  };

  /** 说明弹窗点「确定」：关掉它，再执行真正那个动作 */
  const confirmIoIntro = () => {
    const kind = ioIntro;
    setIoIntro('');
    if (kind === 'import') doImport();
    else if (kind === 'template') doTemplate();
    else if (kind === 'export') doExport();
  };

  /** 「⋯」统一分发：管理入口 / 录制语言不混进集合动作 */
  const runHeaderMenuClick = ({ key }: { key: string }) => {
    if (key.indexOf('manage:') === 0) {
      setManageKind(key.slice('manage:'.length) as 'module' | 'project');
      return;
    }
    runHeaderAction(key);
  };

  /** 关掉管理弹窗后刷新本页的选项缓存（筛选条 / 下拉可能刚被改过） */
  const closeManage = () => {
    setManageKind('');
    loadOptions(true).then(setOpts).catch(() => {});
  };

  /**
   * 菜单项说明：**一句话，只讲做什么**（v0.81.3）。
   *
   * 原来这里给「导入备份 / 下载模板 / 导出」各写了 3–4 行小作文（只认 .json、
   * 文件名带集合名和日期、不含密码明文…），结果菜单被撑得比屏幕还宽，用户反而
   * 一个字都不看。现在实现细节全部搬到**点击之后的弹窗第一屏**（见 ioIntro 那段），
   * 用户已经在动手了，那时候讲才有人看。文案和 12 字上限的判断在 headerActionText.ts，
   * 那边也是测试断言的地方 —— 别再在这里写长句。
   */
  const headerActionDesc = (action: HeaderAction): React.ReactNode => <div>{menuDescOf(action)}</div>;

  /**
   * 「⋯」菜单 = 原有集合动作 + 管理模块/项目 + 录制语言。
   *
   * 为什么都塞进同一个「⋯」：新增按钮旁只放得下一个菜单按钮（两个一样的 ⋯ 按钮
   * 用户分不清点哪个）；管理入口和录制语言都属于「不常用但要知道在哪」的动作。
   */
  const headerMenuItems: any[] = caps.headerActions
    .filter((action) => action !== 'impact' || !!(impact && impact.changed && impact.changed.length))
    .map((action) => {
      const meta = HEADER_ACTION_META[action];
      const ioBusy = action === 'importData' || action === 'importTemplate' || action === 'exportData';
      return {
        key: action,
        icon: meta.icon,
        disabled: (ioBusy && busyIO) || (action === 'syncOpenApi' && syncing),
        label: (
          <div className="pg-menu-item">
            <div className="pg-menu-title">
              {meta.label}
              {action === 'impact' && impact ? ` · ${impact.changed.length}` : ''}
              {action === 'syncOpenApi' && syncing ? '（同步中…）' : ''}
            </div>
            <div className="pg-menu-help">{headerActionDesc(action)}</div>
          </div>
        )
      };
    })
    .concat(
      optionManageKind
        ? ([
            { type: 'divider' },
            {
              key: 'manage:' + optionManageKind,
              icon: <SettingOutlined />,
              label: (
                <div className="pg-menu-item">
                  <div className="pg-menu-title">{OPTION_MANAGE_LABEL[optionManageKind]}</div>
                  <div className="pg-menu-help">{manageDescOf(optionManageKind)}</div>
                </div>
              )
            }
          ] as any[])
        : []
    );

  /**
   * v0.59：原来的「⋯ → 录制 / 解析语言」整组删掉了。
   *
   * 原因：Playwright Inspector 右上角的 **Target 下拉本来就能切输出语言**，
   * 而粘贴解析一直是「Python / Java / JS 三种语法都认」的。
   * 所以「语言」既不该是启动器的属性，也不需要用户先选一遍。
   * 现在主进程会自己挑一个能用的录制器（Python → 本机 jar → 你的项目 → Node）。
   */

  const copy = async (text: string, secret = false, label = '已复制') => {
    if (!text) {
      toast('没有内容可复制', 'warning');
      return;
    }
    /*
      复制也必须 catch：api.copy 走 IPC，preload 缺失、剪贴板被别的进程占住时会 reject。
      原来裸 await → unhandled rejection，而且下面那句 toast 照样报"已复制"：
      剪贴板是空的，提示说复制好了。
    */
    try {
      const receipt = await api.copy(String(text), secret);
      toast(secret ? clipboardHint(label, receipt) : label);
    } catch (e: any) {
      toast('复制失败：' + (e && e.message ? e.message : e), 'error');
      return;
    }
  };

  /**
   * 列表行内「复制」：行为由 capabilities.copyKinds[0] 决定。
   *
   * accounts → 优先默认账号密码（按设置秒数自动清空，提示以主进程回执为准）
   * sql      → 打开变量填充弹窗
   * curl     → 生成 cURL
   * text     → 整条记录转人话文本
   *
   * 加新格式只需要在 shared/collections.js 里写明，页面不用改。
   */
  const quickCopy = async (r: any) => {
    const d = r.data || {};
    const kind = caps.copyKinds[0] || 'text';

    if (kind === 'accounts') {
      // 账号在 accounts 数组里：优先默认账号，其次第一个
      const list = parseAccounts(String(d.accounts || ''));
      if (!list.length) {
        toast('这个站点还没记账号', 'warning');
        return;
      }
      const target = list.find((a) => a.isDefault) || list[0];
      if (target.password) return copy(target.password, true, '密码已复制');
      /*
       * P2-2：账号也是登录凭据的一半 —— AccountsEditor 里点账号复制一直走 secret=true
       * （用户明确要求「账号与密码共用同一套定时清空机制」），这里以前漏了，传的是 false。
       * 对齐后两处提示文案也一致。
       */
      if (target.account) return copy(target.account, true, '账号已复制');
      toast('这个账号没填账号或密码', 'warning');
      return;
    }
    if (kind === 'sql') {
      setVarTarget(r);
      return;
    }
    if (kind === 'curl') {
      /**
       * 复制 cURL 要拼上当前环境（v0.81.0）：接口记录只存 /api/refund，
       * 直接复制出去的是半截地址，粘到终端必然 404。envUrlOf 拿不到地址时返回空串，
       * 这时退回记录里原有的 url —— 也就是老记录存整条地址的情况，行为不变。
       *
       * P2-2：cURL 里可能带着鉴权头 / 密码 / 密钥 —— 和详情页 copyAsFormat 同一个口径，
       * 一律走 secret=true（主进程 30 秒后内容没变就清空剪贴板）。
       */
      return copy(buildCurl(r, envUrlOf(r)), true, 'cURL 已复制');
    }
    // P2-2：整条文本里有账号密码 / 变量值 —— 和详情页 copyAsFormat 对齐，走 secret=true
    return copy(recordToText(r, conf, linkMap), true, '整条已复制');
  };

  /**
   * 调主进程打开外部地址，**把返回值当结论**。
   *
   * 为什么不能丢返回值：主进程 shell:open 对非 http/https 的地址（file:// / javascript: 等）
   * 直接 `return false` —— 浏览器根本没起来。旧代码把回包丢了，于是地址填
   * `file:///C:/Windows/` 时界面弹「已用浏览器打开」，紧接着还把密码写进剪贴板说
   * 「已打开，密码已复制」：用户手里攥着密码，屏幕上却没有那个页面。
   *
   * 判定写 `=== false` 而不是 `!res`：mock / 尚未升级的主进程回 undefined，
   * 那叫「没回话」，不叫「被拒绝」，不能反过来报假失败。
   */
  const openExternal = async (url: string): Promise<{ ok: boolean; reason: string }> => {
    try {
      const res = await api.openUrl(url);
      if (res === false) {
        // 地址太长就截断，别让 toast 被一条 file:// 长路径撑爆
        const shown = url.length > 60 ? url.slice(0, 60) + '…' : url;
        return {
          ok: false,
          reason: `没打开：「${shown}」不是 http/https 网页地址 —— 程序只允许用浏览器打开网页`
        };
      }
      return { ok: true, reason: '' };
    } catch (e: any) {
      return { ok: false, reason: '打开失败：' + (e && e.message ? e.message : e) };
    }
  };

  /**
   * 用系统默认浏览器打开。
   * 浏览器不允许外部程序往页面里打字，所以这里退一步：
   * 打开的同时把密码复制到剪贴板，切过去 Ctrl+V 就行。
   *
   * 账号选择逻辑：
   *   1. 有 isDefault 的账号 → 用它
   *   2. 只有一个账号 → 自动用
   *   3. 多个且没默认 → 弹窗选
   *   4. 没有账号 → 只打开 URL
   */
  const openSite = async (r: any) => {
    const url = String((r.data || {})[caps.open || 'url'] || '').trim();
    if (!url) {
      toast('这条记录没有填地址', 'warning');
      return;
    }

    const accounts = parseAccounts(String((r.data || {}).accounts || ''));

    // 没有账号：只打开
    if (!accounts.length) {
      const opened = await openExternal(url);
      if (!opened.ok) toast(opened.reason, 'warning');
      else toast('已用浏览器打开（这个站点还没记账号）');
      return;
    }

    // 选账号：默认 → 唯一 → 弹窗
    let target = accounts.find((a) => a.isDefault);
    if (!target && accounts.length === 1) target = accounts[0];

    if (!target) {
      // 多个且没默认 → 弹窗选
      target = await pickAccount(accounts);
      if (!target) return; // 用户取消
    }

    const opened = await openExternal(url);
    if (!opened.ok) {
      /*
        没打开就到此为止：**绝对不要**接着复制密码。
        「已打开，密码已复制」这句里最坏的是前半句 —— 它让人以为站点开好了，
        于是去别处找那个标签页；而剪贴板里躺着的密码已经被下一条复制覆盖掉。
      */
      toast(opened.reason, 'warning');
      return;
    }

    if (target.password && openCopy) {
      try {
        const receipt = await api.copy(target.password, true);
        const who = target.label || target.account || '账号';
        toast(clipboardHint(`已打开，${who} 的密码已复制`, receipt) + ' —— 切过去 Ctrl+V');
      } catch (e: any) {
        // 页面确实开了，只是剪贴板没写上：说清是哪一半失败，别让人以为密码在里面
        toast('已用浏览器打开，但密码没复制成功：' + (e && e.message ? e.message : e), 'warning');
        return;
      }
    } else {
      toast('已用浏览器打开');
    }
  };

  /** 弹窗选账号（多个账号且没设默认时） */
  const pickAccount = (accounts: AccountRow[]): Promise<AccountRow | null> =>
    new Promise((resolve) => {
      setAccountPicker({ accounts, resolve });
    });

  /**
   * 多选（v0.74.9）：只存 id。
   *
   * 为什么不存整行对象：删除、刷新之后行对象会换新引用，存 id 才能和最新数据对上；
   * 而且「选中 3 条、其中 1 条被别处删了」时，按 id 过滤一下就不会误操作。
   */
  const [picked, setPicked] = useState<string[]>([]);
  /** 批量删除进行中（按钮转圈，防连点） */
  const [bulkBusy, setBulkBusy] = useState(false);

  /** 删除 = 移入回收站（软删除），之后还能在「回收站」里恢复 */
  const remove = async (r: any) => {
    try {
      await api.removeRecord(r.id);
      toast('已移入回收站');
      if (detail && detail.id === r.id) setDetail(null);
      await loadAll();
      onCounts();
    } catch (e: any) {
      toast('移入回收站失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  /**
   * 批量移入回收站（v0.74.9）。
   *
   * 走一个专门的批量通道而不是循环调 remove：
   *   选 100 条 = 100 次 IPC 往返 + 100 次写盘，界面会卡住好几秒；
   *   主进程那边是一个事务，中途失败整体回滚，不会出现「删了一半」。
   */
  const removePicked = async () => {
    const ids = picked.slice();
    if (!ids.length) return;
    setBulkBusy(true);
    try {
      const res: any = await api.removeRecords(ids);
      const n = (res && res.removed) || 0;
      // 如实说改了几条：选的里面可能有的已经被删过了
      toast(n === ids.length ? `已移入回收站 ${n} 条` : `已移入回收站 ${n} 条（${ids.length - n} 条之前就删过了）`);
      setPicked([]);
      if (detail && ids.indexOf(detail.id) >= 0) setDetail(null);
      await loadAll();
      onCounts();
    } catch (e: any) {
      toast('批量移入回收站失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setBulkBusy(false);
    }
  };

  const renderListField = (f: any, value: any) => {

  // 账号列表：列表页只显示默认账号 + 「+N」提示（完整列表在详情里看）
  if (f.type === 'accounts') {
    const list = parseAccounts(String(value || ''));
    if (!list.length) return <span className="muted">—</span>;
    const def = list.find((a) => a.isDefault) || list[0];
    const more = list.length - 1;
    // 完整信息放 Tooltip，列表里单行省略（内容长时不换行撑高行）
    const tip = [
      def.label ? `用途：${def.label}` : '',
      `账号：${def.account || '—'}`,
      /* v0.81.3：角色并入标签了，这里跟着读标签（accountTagsOf），别再读已废弃的 role */
      accountTagsOf(def).length ? `标签：${accountTagsOf(def).join('、')}` : '',
      more > 0 ? `另有 ${more} 个账号，点开详情查看` : ''
    ]
      .filter(Boolean)
      .join('\n');
    return (
      <Tooltip title={<span style={{ whiteSpace: 'pre-line' }}>{tip}</span>}>
        <span className="account-cell">
          <span className="account-cell-main">
            {def.label ? <span className="account-cell-label">{def.label}</span> : null}
            <span className="mono account-cell-account">{def.account || '—'}</span>
          </span>
          {more > 0 ? <span className="account-cell-more">+{more}</span> : null}
        </span>
      </Tooltip>
    );
  }
    if (value === undefined || value === null || value === '') return <span className="muted">—</span>;
    if (Array.isArray(value) || f.type === 'multiselect') {
      const arr = asArray(value);
      if (!arr.length) return <span className="muted">—</span>;
      return (
        <span className="multi-cell">
          {arr.map((v) => {
            const hit = fieldOptions(f, opts).find((o: any) => o.value === v);
            return (
              <Tag key={v} color={hit && hit.color ? hit.color : 'default'} style={{ marginInlineEnd: 4 }}>
                {hit ? hit.label || v : v}
              </Tag>
            );
          })}
        </span>
      );
    }
    if (f.type === 'select') {
      const opt = fieldOptions(f, opts).find((o: any) => o.value === value);
      return <Tag color={opt ? opt.color : 'default'}>{opt ? opt.label || value : value}</Tag>;
    }
    // v0.76.4：长文本一律走 OverflowTip —— 截断了才弹气泡，看得见全文（原来只有原生 title）
    if (f.type === 'url') return <OverflowTip className="ellipsis mono muted" text={String(value)} />;
    if (f.type === 'secret') return <span className="mono muted">••••••</span>;
    /*
      时间单独一类：`cell-time` 是 nowrap 的。
      「12-09 12:48」里有空格，列宽差几像素浏览器就折成两行（实测 94px 时就是这样），
      折行后行高翻倍、整张表看着像错位。宁可让它省略，也不要折。
    */
    if (f.type === 'datetime') return <span className="muted cell-time">{fmtTime(Number(value), true)}</span>;
    if (f.type === 'link') return <OverflowTip className="ellipsis" text={linkMap[String(value)] || '（已删除）'} />;
    return <OverflowTip className="ellipsis" text={String(value)} />;
  };

  const titleLabel = (conf.fields.find((f: any) => f.key === conf.titleField) || {}).label || '名称';

  // 列宽：首列固定 50%，剩余 50% 按权重分给 listFields + 更新时间 + 操作
  const FIELD_WEIGHT: Record<string, number> = {
    method: 1.1,
    env: 1,
    accounts: 2.2,   // 账号列内容长（用途 + 账号 + 角色），给更多空间
    account: 1.1,
    role: 1.05,
    db: 1.4,
    url: 2,
    apiRef: 1.5,
    kind: 0.9,
    result: 0.8,
    ranAt: 1.3
  };
  /**
   * 列宽下限（v0.81.1）。
   *
   * 光有权重不够：权重只决定「谁多谁少」，不保证任何一列放得下自己的内容。
   * 这些数字是按真实内容量出来的 —— 例如 method 列装的是 GET/POST/DELETE 标签，
   * DELETE 要 62px + 单元格左右内边距（约 24px），莫约 88px；
   * url 列至少要露出域名；accounts 列是「用途 账号 角色」三段拼接。
   * 分配算法见 shared/columnWidths.js（低于下限的列抬到下限，亏空由其余列按权重让）。
   */
  const FIELD_MIN_PX: Record<string, number> = {
    method: 88,
    env: 64,
    accounts: 140,   // 「用途 + 账号 + +N」三段并排，再窄账号就被省略成「…」
    account: 110,
    role: 90,
    db: 110,
    url: 130,
    apiRef: 140,
    kind: 88,
    result: 76,
    project: 96,     // 「所属项目」表头 4 个字 + 内边距，64px 会被截成「所属项…」
    pageUrl: 120,
    ranAt: 152
  };
  const DEFAULT_MIN_PX = 64;
  /** 标题列下限：至少要能露出一句话（「退款接口 · 改动后回归」那种长度的前半段） */
  const TITLE_MIN_PX = 152;
  /**
   * 分栏模式（左账本 + 右常驻详情）下左栏只有整宽的三分之二。
   * 这里集中算一次，下面所有列宽都要用它：同一件事别在几处各判一次，
   * 否则「哪些集合分栏」就有了多个事实源。
   */
  const isSplitLayout = conf.layout === 'split';
  /*
    分栏时左栏宽度跟着窗口走，列再多也装不下所有字段 → 需要知道窗口宽度来决定砍哪列。
    v0.82.6：不再「只在分栏模式监听」—— 窄窗口下整宽布局也要靠它砍「更新时间」列
    （见 showUpdatedCol），监听本身是一次 setState + 一个 resize 回调，成本可以忽略；
    少监听反而会让「拖窄窗口 → 列没跟着砍」变成一个只在真机上复现的 bug。
  */
  const [winW, setWinW] = useState<number>(() => (typeof window === 'undefined' ? 1920 : window.innerWidth));
  useEffect(() => {
    /*
   * v0.92.1（P1-9）：rAF 合帧 + 80ms 去抖。
   * winW 直接决定「砍哪几列」（columns 每帧重建），拖动时每帧 setState 会看到列闪；
   * 去抖只合并拖动过程中的中间态，**松手 80ms 后一定落一次准确值** ——
   * 最后一次不能省，否则拖完列不跟着变（那才是真 bug）。
   */
  let raf = 0;
  let timer: any = null;
  const apply = () => setWinW(window.innerWidth);
  const onResize = () => {
    if (raf) return;
    raf = window.requestAnimationFrame(() => {
      raf = 0;
    });
    if (timer) clearTimeout(timer);
    timer = setTimeout(apply, 80);
  };
  apply();
  window.addEventListener('resize', onResize);
  return () => {
    window.removeEventListener('resize', onResize);
    if (timer) clearTimeout(timer);
    if (raf) window.cancelAnimationFrame(raf);
  };
}, []);

  /**
   * v1.3.0：原来那套「mousedown + contains 判外部」的手写监听删掉了。
   *
   * 筛选已经变成浮层（FilterPopover），点外部关闭由 antd Popover 负责 ——
   * 它要处理的细节（滚动容器坐标、iframe、触摸设备、z-index）比我们那版多得多，
   * 自己再挂一份只会出现「两套逻辑抢着关」。
   */
/**
   * 表格实际宽度（像素）。分栏时必须量出来才能算像素列宽 —— 见下面 shareWidth 的注释。
   * 用 ResizeObserver 而不是只靠 window.resize：右栏筛选卡展开/折叠也会改变表格宽度，
   * 窗口尺寸不变而表格变宽的情况真实存在。
   */
  // antd v5 的 Table ref 不是 DOM 节点，是 { nativeElement, scrollTo } 这种对象 ——
  // 直接 observe(ref.current) 会抛「parameter 1 is not of type 'Element'」，整页白掉
  const tableRef = useRef<any>(null);
  const [tableW, setTableW] = useState(0);
  useEffect(() => {
    const holder: any = tableRef.current;
    const el = holder && (holder.nativeElement || holder);
    if (!el || !(el instanceof Element)) return undefined;
    /* v0.92.1（P1-9）：ResizeObserver 拖动时每帧回调，合并成 60ms 一次 */
    let measureTimer: any = null;
    const measureNow = () => setTableW(el.clientWidth);
    const measure = () => {
      if (measureTimer) clearTimeout(measureTimer);
      measureTimer = setTimeout(measureNow, 60);
    };
    measureNow();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => {
        window.removeEventListener('resize', measure);
        if (measureTimer) clearTimeout(measureTimer);
      };
    }
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => {
        ro.disconnect();
        if (measureTimer) clearTimeout(measureTimer);
      };
  }, [isSplitLayout]);
  /**
   * 列权重。分栏时两处要改：
   *   · ranAt（执行时间）改吃固定像素 → 权重必须是 0，否则它既占权重又拿固定 px，
   *     百分比之和又不够 100%，浏览器照旧摊空隙（就是这次要修的那个 bug）；
   *   · result（结果）只有一个 Tag，但表头「本次结果」要占 4 个字 → 稍微多给一点。
   */
  const weightOf = (key: string) => {
    // 执行时间在两种布局里都是定额列（吃 FIXED_TIME_W），必须 0 权重 ——
    // 给了权重它就会既占权重又拿固定像素，百分比之和又不到 100%
    if (key === 'ranAt') return 0;
    if (!isSplitLayout) return FIELD_WEIGHT[key] || 1;
    if (key === 'result') return 1;
    // 类型列装的是一个 Tag（「接口测试」4 个字 + Tag 内边距 ≈ 80px），权重 1 时只有 73px，
    // Tag 会被切掉一个字的边。窄栏下补到 1.2，代价从标题列出（它本来就有省略号和 tooltip）
    if (key === 'kind') return 1.2;
    return FIELD_WEIGHT[key] || 1;
  };
  /**
   * 列表表头文案（v0.82.0）。
   *
   * 站点列表上「环境」这个字段（测试/预发/生产）紧挨着「可切换」（算不算当前环境），
   * 两个表头都带「环境」两个字，扫一眼分不清谁是谁，所以这里把字段列表头改叫
   * 「环境类型」并挂一句 Tooltip。
   *
   * 只改**列表表头**：shared/collections.js 里字段的 label 不动 ——
   * 表单、详情、导入导出的提示都还叫「环境」，改一处会把整套文案拖下水。
   */
  /*
    列表表头文案（v0.82.0）。
    站点列表里「环境」字段（测试/预发/生产）和「可切换」（算不算当前环境）曾经都带
    「环境」两个字，扫一眼分不清 —— 已把开关那列改叫「可切换」（见 features/env/listColumns.tsx）。
    这里**不再**把字段列表头改成「环境类型」：1000px 窗口下那列只有约 60px，
    四字表头会被截成「环境...」，比原来的问题更难看。字段表头保持「环境」，
    语义靠「可切换 + Tooltip」区分。
  */
  const listMeta = envListFields
    .map((key: string) => ({
      key,
      f: conf.fields.find((x: any) => x.key === key),
      // 分栏时「执行时间」要多一点：整宽排在两栏里只剩 106px，
      // 而「2026-12-09 11:27」要 130px —— 不给够就变成「2026-12-09…」，日期都对不上号
      weight: weightOf(key)
    }))
    .filter((x: any) => x.f)
    /*
      分栏 + 窄窗口时去掉「关联接口」和「执行时间」：左栏在 1366 屏上只剩 ~630px，
      扣掉勾选列/更新/操作 三个固定列（228px）后，四列内容根本分不开 ——
      实测「通过 11 失败 2」被压成「» 11 失 2」，「退款接口·改动后回归」压成「退款接…」。
      这两条右边详情第一屏就有，不算丢；留 标题/类型/状态/结果/更新 五列刚好。
      阈值见 WIDE_SPLIT_W（v0.91.0 按实测列宽重算过，不再是写死的 1440）。
    */
    .filter((x: any) => !(isSplitLayout && winW < WIDE_SPLIT_W && (x.key === 'apiRef' || x.key === 'ranAt')));
  /**
   * 环境相关的列（v0.81.0）。
   *
   * 这三列（网站管理的 根地址 / 变量数 / 引用接口数，接口记录的 完整地址）的值都是
   * **算出来的**：引用接口数要跨集合现数，完整地址要跟右上角当前环境联动 ——
   * 塞不进上面 listFields → 字段定义那套映射里，所以走独立的一列描述，
   * 这里只把权重并进 totalWeight、把列拼进 columns。
   *
   * 权重必须计入 totalWeight：列宽是按权重重新分配百分比算的，
   * 少算一份就会出现「百分比总和 < 100%、浏览器摊空隙」那个老 bug。
   */
  const envColsAll = useEnvColumns(conf.key, all, { onToggleEnv, busyEnvId });
  /**
   * 窄窗口剔掉次要列（v0.81.1）。
   * 判据是**表格实际宽度**而不是窗口宽度：分栏时左栏宽度跟窗口不成比例，
   * 用窗口宽度判会在「窗口很大但左栏很窄」时误留列。
   * tableW 还没量到时先全留，量到后的下一帧再按真实宽度收敛。
   */
  const envCols = envColsAll.filter((c: any) => !c.minTableW || !tableW || tableW >= c.minTableW);
  /**
   * 环境列按「排哪儿」拆两段（v0.82.1）。
   *
   * 用户要求把站点列表的「可切换」从「账号列表」之后挪到「更新时间」之后、「操作」之前
   * （见 features/env/listColumns.tsx 里 envAsEnv 的 tail 注释）。
   * 这里只拆**排列顺序**，不拆权重与宽度：
   *   · envColsMid  —— 紧跟名称列之后（身份类信息：根地址 / 变量 / 引用）
   *   · envColsTail —— 插到更新时间之后、操作列之前（操作类：可切换）
   * 下面 envWeight / othersMinPx / totalWeight / allocateWidths 用的仍然是完整的
   * envCols —— 少算一份就会「百分比总和 < 100%、浏览器摊空隙」（见下方 totalWeight 注释）。
   */
  const envColsMid = envCols.filter((c: any) => !c.tail);
  const envColsTail = envCols.filter((c: any) => c.tail);
  const envWeight = envCols.reduce((s: number, c: any) => s + c.weight, 0);
  const hasList = listMeta.length > 0 || envCols.length > 0;
  // 名称列宽度来自 capabilities.titleWidthPct。
  // 迁移注脚：旧实现写的是 conf.key === 'sites' ? 32 : 50；
  // 现在站点（账号列内容长）在 shared/collections.js 里配 32，组件不再认识集合名。
  /**
   * 标题列别占太多：这些记录的标题都不长（「退款接口 · 改动后回归」），
   * 「结果 / 执行时间 / 本次结果」才是要一眼读全的。分栏时把标题压到 28%，
   * 腾出来的空间按权重分给别的列；28% 是实测值 —— 36% 时「结果」表头已经变成
   * 「结…」、「类型」的标签被截成「压…」。
   */
  const titlePct = !hasList
    ? 64
    : isSplitLayout
      ? Math.min(caps.titleWidthPct, 28)
      : caps.titleWidthPct;
  const restPct = hasList ? 100 - titlePct : 36;
  /**
   * 行内指标（v0.80）：把「通过 39 / 失败 3」这种一眼能判断的东西压进列表行。
   *
   * 取哪些字段由集合配置的 rowMetrics 决定（shared/collections.js），这里只负责画：
   * 别的集合想要同样的行内数字，加一段配置就行，不用回来改组件。
   */
  /**
   * 指标列权重给得比别的列宽（2.0）：一格里要塞「通过 39 / 失败 3」两个数字。
   * 但也别给太宽 —— 列宽是按权重**重新分配百分比**的，这里多要一分，
   * 「结果」「更新时间」就跟着缩一分（实测 2.4 时「结果」表头已经变成「结…」）。
   */
  /*
    分栏窄栏时把权重抬到 2.6：「TPS 320 错误率 0.2%」这类两个字段的结果
    比「通过 11 失败 2」长三成，2.0 时会被压成「T… 320 错… 0.2%」——
    标签被省略就等于只有数字没有含义。标题列本来就有 tooltip 兜底，让一点给它更划算。
  */
  const metricsWeight = conf.rowMetrics && conf.rowMetrics.length ? (isSplitLayout && winW < NARROW_SPLIT_W ? 2.6 : 2.0) : 0;

  /**
   * 固定像素列：更新时间 104 / 执行时间 152 / 操作 112 / 勾选 40。
   *
   * 旧实现把更新时间、操作这两列仍按 1.1 权重算进 totalWeight，宽度却写成
   * 固定 px —— 百分比只覆盖了约 76% 的 restPct，剩下的空隙被浏览器摊回各列，
   * 「96/84 不随容器缩」的意图反而没生效，1366 宽时整表还溢出约 80px。
   *
   * 现在的算法：先把固定列的像素从可分配宽度里扣掉，剩下的才按权重切成百分比。
   * CSS 的百分比只能按整表宽算，所以分栏时每列写成
   *   calc(P% - (P/100) * fixedPx)
   * 把固定列的像素按比例从每一列身上扣回来；P 之和正好是 100%，
   * 于是 Σ列宽 = 整表宽，浏览器没有空隙可摊，固定列也真正固定住了。
   *
   * 勾选列 40px 也计入 fixedPx：它是 antd 在 columns 之外额外插的一列，
   * 不算进来同样会制造「百分比 < 100%」的空隙。
   */
  // 104 而不是 96：「12-08 13:02」11 个字符 + 单元格左右内边距，96 会截成「12-08 13:…」
  const FIXED_UPDATED_W = 104;
  /*
    执行时间也是固定列。它的权重在分栏里被压成 0（见上面 listMeta 的 weightOf），
    0 权重换算出来是 0px，落到 shareWidth 的 56px 下限 —— 表头「执…」、内容「20…」。
    这一列写的是完整时间「2026-12-09 12:17:31」（19 个字符，约 132px）+ 左右内边距，
    96px 截成「2026-12-…」（年份留着、时分没了，比不显示更糟），132px 还差一点，
    实测 152px 才完整放得下。
  */
  const FIXED_TIME_W = 152;
  /*
   * v0.81.1：操作列从 84 抬到 112。
   *
   * 用户截图：默认窗口下四个图标（浏览器/复制/编辑/删除）挤在一起，容易点错。
   * 84px ÷ 4 = 21px 一格，而 antd small Button 的实际可点区域约 24px ——
   * 图标是挨着了，可点击区域互相压着，误触是必然的。
   * 112 = 4×24 + 左右内边距，四个按钮各占一格互不重叠。
   */
  const FIXED_OP_W = 112;
  /*
    v0.81.1：更新时间/操作两列的权重常量（UPDATED_WEIGHT / OP_WEIGHT）已删除。
    它们现在两种布局都吃固定像素、不再参与百分比分配，
    留着「已经没人读的常量」只会让下一个人以为改数字有用。
  */
  const FIXED_CHECK_W = 40;
  /*
    1366 + 分栏时左栏只有 ~630px：勾选/更新/操作三列固定 228px，
    剩下的分给 标题/类型/状态/结果 —— 结果列只剩 ~110px，
    「通过 11 失败 2」被压成「通… 11 失… 2」，「错误率 0.2%」被压成「错… 0.2%」。
    这一列是这个页面的主要信息，不能被压。所以窄分栏下把「更新」整列去掉：
    列表本来就默认按最近修改排序，具体时间右边详情里有。1920 全宽仍保留。

    v0.82.6：把「窄」的口径扩到整宽布局 —— 窗口 < 1180 时同样去掉。
    实测 1080（应用允许的最小宽度）下站点列表：扣掉标签栏 176 之后表格只剩 ~603px，
    而各列下限加起来是 808px，「可切换 / 操作」两列直接被推到视口外。
    去掉「更新时间」104px 后是 704px，配合标签栏默认收起（176px 让出来）正好装得下，
    不需要横向滚动 —— 这一列是整张表里唯一「去掉不损失信息」的（详情里有全量时间）。

    v0.91.0：标签栏那 176px 已经不存在（左栅下线），分栏阈值也统一到
    NARROW_SPLIT_W（右栏 420 → 340 之后跟着重算）。
  */
  const showUpdatedCol = !(isSplitLayout && winW < NARROW_SPLIT_W) && winW > NARROW_W;
  /**
   * 执行时间列是不是真的在渲染（v0.81.1）。
   * 不能再用 showRanAtCol 判：那个变量只描述「分栏窄栏砍不砍」，
   * 非分栏时它恒为 true，而 listMeta 里到底有没有 ranAt 是集合自己的事
   * （只有测试执行有几条记录才有执行时间）。固定像素列必须跟实际渲染的列对得上，
   * 否则 fixedPx 多扣一份 → 其它列被白白压窄。
   */
  const hasRanAtCol = listMeta.some((x: any) => x.key === 'ranAt');
  /**
   * 固定像素列（v0.81.1：从「只在分栏时算」改成两种布局都算）。
   *
   * 起因：用户反馈默认窗口下「引用」「变量」表头被截成「引用…」「变…」、
   * 四个图标挤成一团。量下来发现根子不是权重给少了，而是非分栏时这几列也按
   * 百分比分配 —— 窄窗口下百分比换算出来的宽度根本不够「时间 + 4 个图标」，
   * 而它们的内容长度是固定的，本来就不该跟着窗口比例缩。
   * 现在的做法和分栏时同一套：先把这几列的像素从可分配宽度里扣掉，
   * 剩下的才按权重切百分比，于是 Σ列宽 = 表宽，没有空隙可摊。
   */
  const fixedPx =
    (showUpdatedCol ? FIXED_UPDATED_W : 0) +
    (hasRanAtCol ? FIXED_TIME_W : 0) +
    FIXED_OP_W +
    (filtered.length ? FIXED_CHECK_W : 0);
  // 固定列一律不进权重池（进了就会「既占权重又拿固定 px」→ 百分比之和不足 100%）
  const totalWeight = listMeta.reduce((s: number, x: any) => s + x.weight, 0) + envWeight + metricsWeight;
  /**
   * 列宽分配（v0.81.1，三次返工之后的最终口径）。
   *
   * 前两版的问题：
   *   ① 整表按百分比分 → 窗口一窄，标题和「账号列表」一起被压死；
   *   ② 改成「先扣固定列，剩下按权重切」→ 仍然没有下限，
   *      「变量/引用」白占几十像素、「方法」的 DELETE 标签被切一半。
   *
   * 现在三层：
   *   1. 定额列（更新时间 104 / 执行时间 152 / 操作 112 / 勾选 40）先扣掉；
   *   2. 标题列拿 titlePct，但要给其余列留出各自下限之和的空间（否则标题吃掉一切）；
   *   3. 其余列交给 shared/columnWidths.js：按权重分，低于下限的抬到下限，
   *      亏空由有余量的列按权重让出来。
   *
   * 全是像素：antd 表头/表体是两张 table，表头那张的 colgroup 是它自己量完写回的
   * 数字（实测 127.25px ×4），表体才是我们给的宽度 —— 只有同一组数字，两张表才对得上。
   * 首帧量不到 tableW 时退回百分比（按老比例先画一版，ResizeObserver 下一帧纠正）。
   */
  const minOf = (key: string) => FIELD_MIN_PX[key] || DEFAULT_MIN_PX;
  const othersMinPx =
    listMeta.reduce((s: number, x: any) => s + (x.key === 'ranAt' ? 0 : minOf(x.key)), 0) +
    envCols.reduce((s: number, c: any) => s + (c.min || 120), 0) +
    (metricsWeight ? 120 : 0);
  const titleWantPx = tableW ? Math.round((tableW * titlePct) / 100) : 0;
  const titlePx = tableW
    ? Math.max(
        TITLE_MIN_PX,
        Math.min(titleWantPx, Math.max(120, tableW - fixedPx - othersMinPx))
      )
    : 0;
  const availPx = tableW ? Math.max(0, tableW - fixedPx - titlePx) : 0;
  const widths: Record<string, number> = tableW
    ? allocateWidths(
        availPx,
        [
          ...listMeta
            .filter((x: any) => x.key !== 'ranAt')
            .map((x: any) => ({ key: x.key, weight: x.weight, min: minOf(x.key) })),
          ...envCols.map((c: any) => ({ key: c.key, weight: c.weight, min: c.min || 120 })),
          ...(metricsWeight ? [{ key: '__metrics', weight: metricsWeight, min: 120 }] : [])
        ],
        DEFAULT_MIN_PX
      )
    : {};
  /** 权重列的最终宽度：量到 tableW 就用分配结果，否则先按老比例画一版 */
  const pct = (key: string, w: number) => {
    if (!tableW) return `${((w / totalWeight) * restPct).toFixed(2)}%`;
    return `${Math.max(56, widths[key] || 56)}px`;
  };
  const titleWidth = tableW ? `${titlePx}px` : `${titlePct}%`;

  /**
   * 取这一行该显示哪组指标。
   * 配置里每组都带 when（按 kind 分流），取第一条命中的；
   * 一个能显示的值都没有就返回 null，让单元格退化成「—」，而不是画个空壳。
   */
  const rowMetricsOf = (rowData: any) => {
    const groups = (conf.rowMetrics || []) as any[];
    if (!groups.length) return null;
    const data = rowData || {};
    const group = groups.find((g: any) => {
      const when = g && g.when;
      if (!when || !when.field) return true;
      const allow = Array.isArray(when.equals) ? when.equals : [when.equals];
      return allow.indexOf(data[when.field]) >= 0;
    });
    if (!group) return null;
    const items = ((group.items || []) as any[])
      .map((it: any) => {
        const raw = data[it.field];
        if (raw === undefined || raw === null || raw === '') return null;
        const n = Number(raw);
        const text = isFinite(n)
          ? (typeof it.digits === 'number' ? n.toFixed(it.digits).replace(/\.0+$/, '') : String(n))
          : String(raw);
        // 0 个失败不该标红：红色是「去看一眼」的信号，0 看了也是白跑一趟
        const tone = it.tone === 'bad' ? (isFinite(n) && n > 0 ? 'bad' : '') : it.tone || '';
        return { label: String(it.label || ''), text: text + String(it.suffix || ''), tone };
      })
      .filter(Boolean) as { label: string; text: string; tone: string }[];
    return items.length ? items : null;
  };

  /*
   * 「这条记录有没有方法字段」＝「这是接口记录」。
   *
   * 不写 `conf.key === 'apis'`：本文件的既有约定是按字段声明判断能力（见上面
   * optionManageKind 那段注释），写死集合 key 会在下一个有 method 的集合上再翻一次车；
   * scripts/test-module-field.cjs 也把这条钉成了守卫。
   */
  const hasApiMethod = (conf.fields || []).some((f: any) => f.key === 'method');

  /**
   * 网站管理的环境标签（单选改版）：不再单独占一列，改成首列名称前的徽标，
   * 和接口记录的「方法标签 + 接口名称」同一个样式。筛选仍走 filterField='env'。
   */
  const titleEnvField = conf.key === 'sites' ? (conf.fields || []).find((f: any) => f.key === 'env') : null;

  /**
   * 环境列 → antd 列。两段（envColsMid / envColsTail）共用同一份渲染：
   * 复制两份写法迟早分叉（改了一处忘了另一处，症状是同一列在两段里长得不一样）。
   * 宽度仍走 pct(c.key, c.weight)，与 allocateWidths 里用的是同一套权重。
   */
  const envColToAntd = (c: any) => ({
    title: c.title,
    key: c.key,
    width: pct(c.key, c.weight),
    ellipsis: true,
    render: (_: any, r: any) => c.render(r)
  });

  const columns: any[] = [
    {
      title: titleLabel,
      dataIndex: 'title',
      key: 'title',
      width: titleWidth,
      /**
       * 接口列是两行（方法+名称 / 路径+计数），antd 的列级 ellipsis 会给 td 加
       * `white-space:nowrap`，把第二行压扁成一行还被切掉 → 只对没有第二行的集合开。
       * 名称本身的截断由单元格里的 OverflowTip 负责，不依赖列级 ellipsis。
       */
      ellipsis: !hasApiMethod,
      render: (text: string, r: any) => {
        /**
         * 接口记录的「一眼看完」单元格（v0.81.3）：抄 jmx 列表的成熟做法。
         *
         * 第一行 = 方法徽标 + 名称；第二行灰字 = 路径 · N 参数 · N 头 · body 类型。
         * 第二行全是**现算**的（apiCellMeta 读记录里的 params / headers / bodyType / body），
         * 不落任何冗余字段 —— 记录一改，这里立刻跟着变。
         * 方法色复用 METHOD_OPTIONS 那一套（跟详情/表单一致），别另起一套配色。
         */
        const meta = hasApiMethod ? apiCellMeta(r) : null;
        const rawEnv = titleEnvField ? (r.data || {}).env : '';
        const envVal = Array.isArray(rawEnv)
          ? rawEnv.find((x: any) => x !== undefined && x !== null && String(x).trim() !== '')
          : rawEnv;
        const envOpt = titleEnvField && envVal ? fieldOptions(titleEnvField, opts).find((o: any) => o.value === envVal) : null;
        return (
        /*
          两列网格（v1.2.0）：
            左列 = 「方法徽标 + 名称」一行，下面可能再挂一行灰字 meta（.title-meta）；
            右列 = 标签（.title-tags），**跨两行垂直居中**。
          原来这两块在同一个 flex-wrap 容器里，标签被排进第一行，
          于是它跟名称持平、对整格不居中（用户截图里 [123] 就是那个样子）。
          flex-wrap 的行内居中改不了这件事 —— 只能改成网格，让标签跨行居中。
        */
        <div className="title-cell title-cell-block">
          <span className="title-stack">
            <span className="title-line">
              {meta ? (
                <Tag className="api-method-tag" color={meta.color}>
                  {meta.method}
                </Tag>
              ) : null}
              {titleEnvField && envVal ? (
                        <Tag className="api-method-tag site-env-badge" color={envOpt && envOpt.color ? envOpt.color : 'default'}>
                  {envOpt ? envOpt.label : String(envVal)}
                </Tag>
              ) : null}
              {!noFav && r.favorite ? <StarFilled style={{ color: '#f5b301', fontSize: 12, flex: '0 0 auto' }} /> : null}
          {/*
            v0.76.4：名称格悬停。
            集合在 src/components/rowTips.ts 里有摘要 → 弹摘要（正文不在列表里的那些集合）；
            没有 → OverflowTip（名称真的被截断了才弹）。两种情况都不会挡住点击。
          */}
              {(() => {
                const tip = rowTipOf(conf.key, r.data);
                if (tip) {
                  return (
                    <Tooltip
                      title={<span style={{ whiteSpace: 'pre-line', wordBreak: 'break-word' }}>{tip}</span>}
                      overlayStyle={{ maxWidth: 460 }}
                      mouseEnterDelay={0.2}
                    >
                      <span className="t">{text}</span>
                    </Tooltip>
                  );
                }
                return (
                  <OverflowTip className="t" text={text}>
                    {text}
                  </OverflowTip>
                );
              })()}
          {/*
            关联报告：只有能力里配了字段、且这条记录真的存了目录才显示。
            点它不进详情（行本身可点），所以必须 stopPropagation。
          */}
              {linkedReportDir(r) ? (
                <Tooltip title="有关联报告，点击查看">
                  <span
                    className="title-report-link"
                    role="button"
                    aria-label="查看关联报告"
                    /*
                      光有 role="button" 没有 tabIndex 是**虚假语义**：屏幕阅读器会说
                      「这是个按钮」，键盘却永远停不到它上面（行本身可点，所以它只剩鼠标一条路）。
                      补 tabIndex + Enter/Space 才配得上这个 role。
                    */
                    tabIndex={0}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      flex: '0 0 auto',
                      marginInlineStart: 4,
                      fontSize: 12,
                      color: 'var(--primary-text)',
                      cursor: 'pointer'
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      openLinkedReport(r);
                    }}
                    onKeyDown={(e) => {
                      /*
                        只吞 Enter/Space：它们要开报告，冒泡到行的 onKeyDown 会顺手把详情也打开。
                        其余键（尤其 Esc）照常冒泡，别挡住全局「Esc 关详情」。
                      */
                      if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') e.stopPropagation();
                      activateOnEnterSpace(e, () => openLinkedReport(r));
                    }}
                  >
                    <FileTextOutlined />
                  </span>
                </Tooltip>
              ) : null}
            </span>
            {meta ? <span className="title-meta muted">{meta.meta}</span> : null}
          </span>
          {r.tags && r.tags.length ? (
            <span className="title-tags">
          {(r.tags || []).map((t: string) => (
            /*
              标签必须有宽度上限：父级 .title-cell 是 flex + min-width:0，overflow:hidden 只写在
              `.t` 那一层 —— Tag 自身不限宽，长标签 / 多标签会顶出名称列、压到相邻列上。
              行内样式而不是新类名：styles.css 不归本文件改（同 activateOnEnterSpace 的理由）。
            */
            <Tag
              key={t}
              title={t}
              style={{
                fontSize: 11,
                marginInlineEnd: 0,
                maxWidth: 120,
                /*
                  不收缩（v0.82.0）：这里原来是 0 1 auto，名称一长标签就被压成「支…」——
                  一个只剩首字的标签既读不出内容，也不比直接省略信息量多。
                  现在标签保住完整宽度（最长 120px，超出自己省略），让名称 `.t` 去让位。
                */
                flex: '0 0 auto',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap'
              }}
            >
              {t}
            </Tag>
          ))}
            </span>
          ) : null}
        </div>
        );
      },
    },
    ...listMeta.map(({ key, f, weight }: any) => ({
      /*
        分栏时把「结果」（正常/异常这个状态）改叫「状态」：
        下面的指标列在分栏里短写成「结果」，两列同名会让人分不清谁是状态、谁是跑批数字。
        只在这一种布局里改名，宽屏仍是「结果 / 本次结果」，与表单里的字段名保持一致。
      */
      title: isSplitLayout && key === 'result' ? '状态' : f.label,
      dataIndex: ['data', key],
      key,
      /*
       * 执行时间是固定像素列（v0.81.1）：内容是「2026-12-09 12:17:31」这种定长文本，
       * 跟着窗口比例缩只会把时分切掉（比不显示更糟）。所以它的权重在 weightOf 里是 0，
       * 宽度直接吃 FIXED_TIME_W，并已计入 fixedPx。
       */
      width: key === 'ranAt' ? FIXED_TIME_W : pct(key, weight),
      ellipsis: true,
      render: (value: any) => renderListField(f, value)
    })),
    // 环境列（根地址 / 变量数 / 引用接口数，或接口的完整地址）—— 只对 sites / apis 有内容
    ...envColsMid.map(envColToAntd),
    // 指标列：只在集合配了 rowMetrics 时出现，其余集合的列结构一字不变
    ...(conf.rowMetrics && conf.rowMetrics.length
      ? [
          {
            // 窄栏里「本次结果」四个字会把表头挤成「结…」，分栏时用短标题，语义没变
            title: isSplitLayout ? '结果' : '本次结果',
            key: 'row-metrics',
            width: pct('__metrics', metricsWeight),
            // 不开 ellipsis：这列的字数固定（两个「标签+数字」），被截断就丢结论
            ellipsis: false,
            render: (_: any, r: any) => {
              const items = rowMetricsOf(r.data);
              if (!items) return <span className="muted">—</span>;
              return (
                <span className="row-metrics">
                  {items.map((it) => (
                    <span className={'row-metric' + (it.tone ? ' is-' + it.tone : '')} key={it.label}>
                      <span className="row-metric-label">{it.label}</span>
                      <b>{it.text}</b>
                    </span>
                  ))}
                </span>
              );
            }
          }
        ]
      : []),
    ...(showUpdatedCol
      ? [
          {
            title: isSplitLayout ? '更新' : '更新时间',
            dataIndex: 'updated_at',
            key: 'updated_at',
            // 固定像素（v0.81.1）：时间是定长文本，跟着窗口比例缩只会切掉时分
            width: FIXED_UPDATED_W,
            // 宽度是死的，窗口再小就会切字 → 宁可省略号，也不要半个时间
            ellipsis: true,
            // cell-time：nowrap。整宽时「12-09 12:48」的空格是断行点，差几像素就折两行（见 styles.css）
            render: (v: number) => <span className="muted cell-time">{fmtTime(v)}</span>
          }
        ]
      : []),
    /*
      尾部环境列（v0.82.1）：被 tail 标记的列（现在的「可切换」）不跟名称列后面那组走，
      而是插在「更新时间」之后、「操作」之前 —— 读表顺序变成
      「它是什么 → 什么时候改的 → 能对它做什么」，开关紧挨操作。
      「更新时间」列在窄分栏下会被整列去掉（showUpdatedCol=false），那时这列自然
      接在指标列后面，仍在操作列之前，不会夹到身份列中间去。
    */
    ...envColsTail.map(envColToAntd),
    {
      title: '',
      key: 'op',
      // 固定像素（v0.81.1）：一排图标按钮的可点区域是定长的，按比例缩就会互相压
      width: FIXED_OP_W,
      render: (_: any, r: any) => (
        <div className="row-actions" onClick={(e) => e.stopPropagation()}>
          {/*
            这一排全是纯图标按钮：title 只在鼠标悬停时才出现，触屏和键盘用户拿不到，
            所以每个都要有自己的中文 aria-label（title 保留，两回事不冲突）。
            名字里点明「这条记录」——表格里每一行都是同一套按钮，读屏连读时要能听出作用对象。
          */}
          {opensInBrowser ? (
            <Button
              type="text"
              size="small"
              icon={<GlobalOutlined />}
              aria-label="用默认浏览器打开这条记录"
              title="用默认浏览器打开"
              onClick={() => openSite(r)}
            />
          ) : null}
          <Button
            type="text"
            size="small"
            icon={<CopyOutlined />}
            aria-label="复制这条记录"
            title="复制"
            onClick={() => quickCopy(r)}
          />
          <Button
            type="text"
            size="small"
            icon={<EditOutlined />}
            aria-label="编辑这条记录"
            title="编辑"
            onClick={() => {
              setFormRecord(r);
              setFormSeq((n) => n + 1);
    setFormOpen(true);
            }}
          />
          <Popconfirm
            title="移入回收站？"
            description="之后可以在回收站里恢复"
            okText="移入回收站"
            cancelText="取消"
            onConfirm={() => remove(r)}
          >
            <Button type="text" size="small" danger icon={<DeleteOutlined />} aria-label="移入回收站" title="移入回收站" />
          </Popconfirm>
        </div>
      )
    }
  ];

  /**
   * 分栏布局（v0.80）：左列表 / 右常驻详情。
   *
   * 开关来自集合配置（conf.layout === 'split'）—— 框架不认识「测试执行」这个名字。
   * 用户原话「抽屉切换记录要点 2 次」：点行弹抽屉、看完再关掉，同一件事做两遍；
   * 分栏之后点一行只换右边内容。没开这个开关的集合走老路径，一行都不用改。
   */
  /* v0.92.1：分栏不仅看配置，还看窗口宽度 —— 太窄时右栏会把表格挤到没法用 */
  const split = conf.layout === 'split' && winW >= SPLIT_MIN_W;

  /**
   * 顶部聚合条：近 7 天次数 / 通过率 / 失败最多的接口 / 最慢 P95。
   *
   * 全部从**已经加载的列表**算：这只是换个排列，为它再开一条 IPC 去读库不值。
   * labelOf 交给页面做：apiRef 存的是 id，名字只有这一层解析得出来。
   */
  const runStats = useMemo(() => {
    if (conf.statsBar !== 'runs') return null;
    return aggregateRuns(all, {
      days: 7,
      labelOf: (it: any) => {
        const d = (it && it.data) || {};
        const apiName = d.apiRef ? linkMap[String(d.apiRef)] : '';
        return String(apiName || d.scene || (it && it.title) || '未命名');
      }
    });
  }, [conf.statsBar, all, linkMap]);

  /**
   * 聚合条两组的分子分母：hover 就能看到，不用去猜「98% 是什么的 98%」。
   * 功能组 = 通过条数 / 判定条数；压测组 = 失败采样 / 总采样。
   */
  const statTip = (group: 'functional' | 'perf', s: any) => {
    if (!s) return '';
    if (group === 'functional') {
      return `功能执行 ${s.functional.runs} 次：通过 ${s.functional.passed} 条 / 判定 ${s.functional.passed + s.functional.failed} 条`;
    }
    return `压测 ${s.perf.runs} 次：失败采样 ${s.perf.fails} / 总采样 ${s.perf.samples}`;
  };

  /**
   * 详情的全部 props：抽屉和分栏共用同一份。
   * 两处各写一遍的话，改一个回调就会有一边漏改——「同一逻辑两份实现」的老坑。
   */
  const detailProps: any = {
    record: detail,
    conf,
    linkMap,
    onClose: () => setDetail(null),
    onEdit: () => {
      setFormRecord(detail);
      setFormSeq((n) => n + 1);
      setFormOpen(true);
    },
    onDeleted: () => {
      setDetail(null);
      loadAll();
      onCounts();
    },
    onLogRun: (rec: any) => onLogRun && onLogRun(rec),
  /*
   * v1.16.0：详情里保存了记录（接口记录「发一次」回填响应示例）后，
   * 把最新记录写回 detail 并刷新列表 —— 否则窗口里还是旧示例，用户以为没保存。
   */
  onRecordUpdated: (saved: any) => {
    if (saved && saved.id) setDetail(saved);
    loadAll();
  },
    onOpenCase,
    onNavigate,
    /**
     * 报告摘要插槽：详情（窗口/抽屉）字段区后面内嵌「过几挂几 / 挂在哪」。
     * 原来只在分栏右栏挂（inline 路径），现在详情进了窗口，就跟着 detailProps 一起走，
     * 两条路径（split 的窗口、其它集合的抽屉）共用同一份插槽。
     * compact 只在「窄栏」时传 —— 窗口是宽版，报告摘要按完整表渲染，不传 compact。
     */
    /*
     * v1.18.0：extraBody 里除了原有的报告摘要，还挂上「被谁引用」面板。
     * 面板自己判断集合支不支持（不支持的直接 return null，不请求），这里不做 if；
     * 报告摘要的条件原样保留 —— 没有 detail 时整个插槽仍是 null。
     */
    extraBody: detail ? (
      <>
        {conf.reportSummary ? (
          <RunReportSummary
            record={detail}
            conf={conf}
            onArchive={() => setReportOpen(true)}
            onGoReport={onNavigate ? () => onNavigate({ type: 'tool', key: 'report' }) : undefined}
          />
        ) : null}
        <BackRefsPanel record={detail} onNavigate={onNavigate} onOpenCase={onOpenCase} />
      </>
    ) : null,
    extraActions:
      capabilitiesOf(conf).flowDetail && detail ? (
        <Space size={4} align="center">
          <Button
            size="small"
            icon={<CodeOutlined />}
            // 说明从「灰字」挪进 title：详情头部本来就是一行挤三样（标题 + 动作 + 关闭），
            // 一句 180px 的灰字会把标题压成两个字，反而看不出这是哪条流程
            title="跳到「代码生成」并自动载入这条流程，改完可直接保存"
            onClick={() => {
              const d = (detail && detail.data) || {};
              const kind = String(d.kind || '').toLowerCase() === 'api' ? 'api' : 'ui';
              if (!onNavigate) {
                toast('打不开代码生成页', 'warning');
                return;
              }
              // 交接槽只生效一次：代码生成页挂载时 take 并清空
              setFlowHandoff({
                id: String(detail.id),
                kind: kind as 'ui' | 'api',
                name: String(detail.title || d.name || '')
              });
              setDetail(null);
              onNavigate({ type: 'tool', key: 'codegen' });
            }}
          >
            去生成代码
          </Button>
        </Space>
      ) : null
  };

  /**
   * v1.1.0：详情从「右侧常驻侧栏」换成「居中窗口」。
   *
   * 原来 split 集合在右栏常驻一块 inline 详情（点一行只换右边内容），
   * 340px 的窄栏装不下压测指标表、报告摘要这类宽内容，字段也只能一条条平铺。
   * 现在详情走窗口模式（RecordDetail 的 window 壳，复用 RecordForm 的 Modal 语言），
   * 右栏只剩筛选卡一张 —— 详情这个「查看动作」的承载从侧栏移到了窗口，
   * 列表和筛选的既有行为一行不改。
   */
  /**
   * 分栏右侧：只剩筛选卡（详情已移到窗口，不再常驻这里）。
   * 保留「筛选在右栏、通栏筛选条二选一」的布局开关，与详情形态解耦。
   */

  /**
   * 筛选触发器（v1.3.0）：从「页面流里的折叠卡」搬进工具行右端。
   *
   * 搬家的理由：折叠卡不管是放右栏还是通栏，展开时都会改变页面高度 ——
   * 右栏那版把表格挤窄（1264 窗口下只剩 611px），通栏那版把表格往下推。
   * 换成浮层后两者都不发生：工具行高度固定，浮层盖在列表上方。
   * 右栏随之取消（`split` 只剩「详情开在窗口还是抽屉」的语义，不再是布局开关）。
   */
  const filterTrigger = (
    <FilterPopover
      dims={filterDims.map((d) => ({ ...d, values: dimVals(d.key) }))}
      total={all.length}
      totalOf={totalOf}
      activeCount={activeDimCount}
      note={'已载入 ' + all.length + ' 条，叠加其它筛选与关键词（非全库）'}
      onToggleValue={(k, v) => pickDim(k, v)}
      onClearDim={(k) => clearDim(k)}
      onClear={clearAllFilters}
      showClear={!!(activeDimCount || keyword)}
      idPrefix="collection"
    />
  );

  /*
    页头计数用 `total`（同过滤条件下的全量条数），不是 `all.length`（本次载入的行数）：
    库里 6300 条而接口只给了 200 条时，写 200 就是在静默截断（U5 / 报告 C4）。
    读取失败且一条旧数据都没有时给 undefined（不渲染角标）——否则页头「0 条」
    会和侧栏角标「N 条」同屏打架，那是另一种撒谎。
  */
  return (
    <>
      <PageShell
      title={conf.name}
      desc={conf.desc}
      count={!slot.data.length && slot.error ? undefined : slot.total}
      fill
      actions={
        <>
          <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
            {conf.key === 'bugs' ? '新建缺陷' : '新增'}
          </Button>
          {conf.key === 'flows' ? (
            <Button
              onClick={() => setFlowDraftOpen((v) => !v)}
              aria-expanded={flowDraftOpen}
              title={flowDraftOpen ? '收起 AI 草拟流程' : '展开 AI 草拟流程'}
            >
              AI 草拟流程
            </Button>
          ) : null}
          {/*
            v1.16.0（批 C）：缺陷记录专属的「导出清单」。
            只对 bugs 集合出现；导出范围 / 格式 / 预览都在 BugExportModal 里（纯本地生成，不改库）。
            全量 JSON 备份仍走右侧「⋯ → 导出」。
          */}
          {conf.key === 'bugs' ? (
            <Button
              icon={<DownloadOutlined />}
              onClick={() => setBugExportOpen(true)}
              title="导出缺陷清单：未关闭 / 全部；Markdown / 通用 CSV / Jira CSV"
            >
              导出清单
            </Button>
          ) : null}
          {/* v1.18.0：网站管理专属的「环境对比 / 体检」入口（按钮自包含弹窗；对比只看字段差异，连通检测只在手动点击时发一次 GET） */}
          {conf.key === 'sites' ? <EnvCompareButton /> : null}
          <Dropdown
            trigger={['click']}
            placement="bottomRight"
            menu={{ items: headerMenuItems, onClick: runHeaderMenuClick }}
          >
            <Button icon={<MoreOutlined />} aria-label="更多操作" title="更多操作" />
          </Dropdown>
        </>
      }
      status={
        <>
          {/*
            截断必须如实说（U5）。主进程 `records:list` 有 LIMIT，超出部分根本不会发过来，
            而下面前端筛选只作用在这批已载入的行上 —— 不说清，用户会以为
            「库里就 200 条」或者「搜不到就是没有」。
            常态（未截断）不占位；截断时给「显示 X / 共 N 条」+ hover 说明。
          */}
          {slot.truncated ? (
            <>
              <span
                className="pg-status-warn"
                /*
                  颜色走语义令牌 `--warning`（styles.css :root 里有），不走新类名：
                  截断这件事今天就得看得见，不能等样式侧补规则。
                  className 留着，样式侧以后想加背景/边框还能接上。
                */
                style={{ color: 'var(--warning)', fontWeight: 600 }}
                title={
                  '库里共有 ' +
                  slot.total +
                  ' 条，为免界面卡死只载入前 ' +
                  slot.data.length +
                  ' 条。关键词 / 标签 / 收藏 / 环境只在这 ' +
                  slot.data.length +
                  ' 条里筛，没搜到不代表库里没有。'
                }
              >
                显示 {slot.data.length} / 共 {slot.total} 条
              </span>
              <span className="pg-status-sep">·</span>
            </>
          ) : null}
          {/* 总数只在页头（PageShell 的 count）出现一次；这里只在筛选生效时报「当前 N 条」，
              分隔符跟着一起条件渲染，否则没筛选时状态栏会以「·」开头 */}
          {filtered.length !== all.length ? (
            <>
              <span>当前 {filtered.length} 条</span>
              <span className="pg-status-sep">·</span>
            </>
          ) : null}
          <span>本周新增 {weekCount}</span>
          <span className="pg-status-sep">·</span>
          <span>上次同步 {lastSyncAt ? clockText(lastSyncAt) : '—'}</span>
          <span className="pg-status-spacer" />
          <span className="pg-status-keys">
            Ctrl+N 新增 · / 搜索 · Esc 关闭详情
          </span>
        </>
      }
    >
      {conf.key === 'flows' && flowDraftOpen ? (
        <AiFlowDraftPanel
          kind="ui"
          pageName=""
          onCreated={async () => {
            await loadAll();
            onCounts();
          }}
        />
      ) : null}
      {/*
        单栏（v1.3.0）：右栏没了 —— 详情早在 v1.1.0 就搬进居中窗口，右栏最后只剩
        一张筛选卡，现在它也变成工具行右端的浮层触发器。表格因此拿回整幅宽度。
      */}
      {/*
        工具行（v1.3.0.1 用户批注）：搜索 / 排序 / 筛选从页头搬回列表上方一行。
        页头恢复「标题 + 计数 + 动作按钮」的原样，不再被一排控件撑成两层带子。
        这里 sticky 在 .pg-body 顶部 —— 滚长表时搜索框和筛选始终在手边；
        表头 sticky 的 offsetHeader 让出 COLLECTION_TOOLS_H，两者不叠在一起。
      */}
      <div className="collection-tools">
        <Input
          ref={searchRef}
          allowClear
          className="pg-search"
          prefix={<SearchOutlined style={{ color: 'var(--text-3)' }} />}
          placeholder="搜索标题、内容、标签"
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
        />
        {/* 输入框已变、筛选还没跟上时给个即时反馈（useDeferredValue 的代价要可见） */}
        {searching ? <span className="pg-searching">筛选中…</span> : null}
        <span className="pg-bar-spacer" />
        <Select
          size="small"
          className="pg-sort"
          value={sortKey}
          onChange={setSortKey}
          options={[
            { value: 'updated_desc', label: '最近修改' },
            { value: 'updated_asc', label: '最早修改' },
            { value: 'title_asc', label: '名称 A→Z' },
            { value: 'title_desc', label: '名称 Z→A' }
          ]}
        />
        {filterTrigger}
      </div>
      {/*
        批量操作条：只在有选中时出现，跟在工具行下面单独一行。
        不塞进工具行 —— 一排按钮挤进去会把搜索框压到 140px 以下（窄窗口会折行）。
      */}
      {picked.length ? (
        <div className="collection-bulk">
          <Space size={6} className="pg-bulk-bar">
            <span className="pg-bulk-count">已选 {picked.length} 条</span>
            {hasHeaderAction(caps, 'exportData') ? (
              <Button size="small" icon={<DownloadOutlined />} loading={busyIO} onClick={doExport}>
                导出选中
              </Button>
            ) : null}
            <Button
              size="small"
              danger
              icon={<DeleteOutlined />}
              loading={bulkBusy}
              onClick={removePicked}
            >
              移入回收站
            </Button>
            <Button size="small" type="text" onClick={() => setPicked([])} disabled={bulkBusy}>
              取消选择
            </Button>
          </Space>
        </div>
      ) : null}
      <div className="collection-body">
        <div className="collection-main">
          {/*
            顶部聚合条（只对配了 statsBar 的集合出现）。
            用户要的是「一眼看出这几天怎么样」，所以四条都压在表头上方，
            不占列、不弹窗；数字全是现算的，不新增 IPC。
          */}
          {runStats ? (
            <div className="runs-stats">
              <div className="runs-stat">
                <span className="runs-stat-label">近 {runStats.days} 天</span>
                <b>{runStats.total} 次</b>
              </div>
              {/*
                两组数字分开摆（v0.80 修）：功能执行的单位是「条用例」，
                压测的单位是「个采样」。旧实现把两组相加得一个「通过率」，
                400 个采样能把 3 条失败用例稀释成 0.7%——那个百分数谁也不认识。
                现在功能只说「通过率」，压测只说「采样错误率」，不许跨组相加；
                没样本 / 没用例的那组显示「—」。
              */}
              <div className="runs-stat" title={statTip('functional', runStats)}>
                <span className="runs-stat-label">功能通过率</span>
                <b>{runStats.functional.passRate === null ? '—' : runStats.functional.passRate + '%'}</b>
              </div>
              <div className="runs-stat" title={statTip('perf', runStats)}>
                <span className="runs-stat-label">采样错误率</span>
                <b className={runStats.perf.errRate ? 'tone-bad' : undefined}>
                  {runStats.perf.errRate === null ? '—' : runStats.perf.errRate + '%'}
                </b>
              </div>
              <div className="runs-stat">
                <span className="runs-stat-label">功能失败最多</span>
                <b className={runStats.functional.worst ? 'tone-bad' : undefined}>
                  {runStats.functional.worst
                    ? `${runStats.functional.worst.label} · ${runStats.functional.worst.count}`
                    : '—'}
                </b>
              </div>
              {/*
                压测的「失败最多」以前永远不出现（旧实现只在 api/ui 分支里统计），
                而压测恰恰是最该看这项的。单位是采样条数，按场景（scene）归组。
              */}
              <div className="runs-stat">
                <span className="runs-stat-label">压测错误最多</span>
                <b className={runStats.perf.worst ? 'tone-bad' : undefined}>
                  {runStats.perf.worst ? `${runStats.perf.worst.label} · ${runStats.perf.worst.count}` : '—'}
                </b>
              </div>
              <div className="runs-stat">
                <span className="runs-stat-label">最慢 P95</span>
                <b>{runStats.slowest ? Math.round(runStats.slowest.p95) + ' ms' : '—'}</b>
              </div>
              {/*
                聚合只算「已载入的这一批」：库里 6300 条而前端只拿到 200 条时，
                不写清楚，用户会把「最近 200 条算出来的 98%」当成全库结论（U5 的同款坑）。
              */}
              {slot.total > all.length || runStats.undated ? (
                <div className="runs-stat-notes">
                  {slot.total > all.length ? (
                    <span
                      className="runs-stat-note muted"
                      title={`库里共 ${slot.total} 条，聚合只用到已载入的 ${all.length} 条`}
                    >
                      统计基于最近 {all.length} 条
                    </span>
                  ) : null}
                  {runStats.undated ? (
                    <span className="runs-stat-note muted" title="这些记录没填执行时间，没算进上面几条">
                      {runStats.undated} 条没填执行时间
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
          {/*
            失败不清屏（F1）：这次没读成功、但手上有上一次的结果时，压一条错误条，
            明确写「下面还是上次读到的」，用户可以就地重试，列表和上下文都不丢。
            这条和下面 emptyText 里的 failed 空状态是互斥的两条路：
              有旧结果 → 错误条 + 旧结果（这条）
              一条都没有 → failed 空状态（emptyText 的第二个分支）
          */}
          {slot.error && all.length ? (
            <div className="panel-slot-error">
              <StateError
                message={slot.error}
                detail={slot.detail || undefined}
                staleLabel={slot.at ? '下面还是上次读到的结果' : ''}
                onRetry={() => loadAll()}
                retryLabel="重试"
              />
            </div>
          ) : null}
          {/*
            固定表头的实测结论（v1.3.0.1 更新）：
              `.pg-body` 是唯一滚动容器。antd 的 sticky 不是纯 CSS —— 它会把表头
              抽进 `.ant-table-sticky-holder`（position: sticky，top 由内联 style 写死），
              所以 `offsetHeader` 必须由这里传，光改 CSS 的 th top 是无效的：
              传 0 时实测滚到 48px 表头就整个盖住工具行。
              传 COLLECTION_TOOLS_H 后表头停在工具行下沿，CSS 里那条
              `.pg-body:has(.collection-tools) .ant-table-thead > tr > th { top: 48px }`
              只是给 th 兜底（背景 / 分隔线），两者数字必须一致。
              不用 `scroll={{ y }}`：那会给表格再套一层内部滚动，
              工具行 / 状态栏就被拆进第二个滚动上下文了。
          */}
          {/* v1.3.0：这里原来压着一条筛选条 / 右栏筛选卡，两者都已搬进工具行的浮层触发器 */}
          <Table
            ref={tableRef}
            className="collection-table"
            dataSource={filtered}
            columns={columns}
            rowKey="id"
            /* 分栏时高亮「正开着的那一条」：右边详情和左边行要对得上号，
               否则滚两屏回来就分不清看的是哪一行（抽屉模式没有这个问题，抽屉本身就是锚点） */
            rowClassName={(r) => (detail && r.id === detail.id ? 'ant-table-row-active' : '')}
            size="middle"
            tableLayout="fixed"
            /* 有数据时用遮罩（不闪、不清屏）；没数据时用骨架行，避免「转圈 → 空白 → 行突然出现」 */
            loading={loading && filtered.length > 0}
            sticky={{ offsetHeader: COLLECTION_TOOLS_H }}
            /*
             * 多选（v0.74.9）。
             *
             * 只在「有数据」时给 rowSelection —— 空列表还摆着一排复选框，
             * 看起来像「有什么可选但没显示出来」。
             *
             * 分栏时**保留**勾选列（没有为了省 40px 砍掉）：
             *   它是列表里唯一能批量移入回收站的入口，砍掉不是省宽度，是删能力；
             *   而 40px 已经计入上面的 fixedPx，不会再制造「百分比之外的空隙」。
             *   点复选框（批量删）和点行（看详情）由 antd 各自拦冒泡，
             *   两种心智可以共存，不需要二选一。
             */
            rowSelection={
              filtered.length
                ? {
                    selectedRowKeys: picked as any,
                    onChange: (keys) => setPicked(keys as string[]),
                    /* 勾选列别太宽：这一页的信息密度已经很高了（宽度常量见 FIXED_CHECK_W） */
                    columnWidth: FIXED_CHECK_W,
                    getCheckboxProps: (r: any) => ({
                      /* 正在批量删的时候禁止再勾，避免改到一半的集合 */
                      disabled: bulkBusy,
                      'aria-label': '选择 ' + (r.title || r.id)
                    })
                  }
                : undefined
            }
            showSorterTooltip={false}
            pagination={{
              pageSize: PAGE_SIZE,
              // 数据变少（删掉最后一页的最后一条）时只是夹紧显示页码，state 由上面的收敛效应收拾
              current: Math.min(page, Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))),
              onChange: setPage,
              hideOnSinglePage: true,
              showSizeChanger: false,
              size: 'small'
            }}
            locale={{
              /*
                三态收口的**顺序**就是判据：loading → error → no-match → no-data。
                error 必须排在 no-match / no-data 前面 —— 读失败时既不能说
                「筛不出东西」（筛选根本没跑在数据上），更不能说「还没有记录」
                （那是 C1：用户会开始重复录入）。
              */
              emptyText: showSkeleton ? (
                <LoadingRows rows={6} bordered={false} label={'正在加载' + conf.name} />
              ) : slot.error ? (
                <StateEmpty
                  size="page"
                  kind="failed"
                  // object 只传 conf.name：它自己就带「记录」二字（接口记录 / 页面元素），
                  // 再拼一个 '记录' 会渲染成「没读到接口记录记录」
                  object={conf.name}
                  desc={
                    '数据可能一条都没少，只是这次没读到：库文件被杀软占用、数据目录只读或被挪走都会这样。' +
                    '先点「重试」；还不行就去「设置 → 数据与备份」看一眼数据目录还在不在。'
                  }
                  detail={slot.detail || slot.error}
                  action={{ label: '重试', onClick: () => loadAll() }}
                />
              ) : hasAnyFilter ? (
                <StateEmpty
                  size="page"
                  kind="no-match"
                  keyword={keyword.trim()}
                  desc={'「' + conf.name + '」里其实有记录，只是被关键词 / 收藏 / 标签 / 环境筛掉了'}
                  action={{ label: '清空筛选', onClick: clearAllFilters }}
                />
              ) : (
                <StateEmpty
                  size="page"
                  kind="no-data"
                  object={conf.name}
                  desc={
                    conf.key === 'bugs'
                      ? '记录测试中发现的问题；标题 + 严重级就能存，其余随时补'
                      : '录入第一条之后，就能在这里一键复制 / 打开 / 关联报告'
                  }
                  action={{ label: conf.key === 'bugs' ? '新建缺陷' : '新增', onClick: openCreate }}
                />
              )
            }}
            onRow={(r) => ({
              onClick: () => setDetail(r),
              /*
                键盘用户也得进得去详情（F 类）：详情抽屉是全页信息量最大的视图
                （只读字段、关联用例、报告入口、复制定位语句都在里面），
                而操作列只有「编辑」没有「详情」——原来纯键盘用户能改数据、
                却永远看不到数据。
                配方和 .tag-item / 选账号项一致：tabIndex + Enter/Space 激活，
                直接复用 activateOnEnterSpace，不新造焦点管理。
                Esc 不用在这里处理：全局那段 keydown 已经负责关详情。
              */
              tabIndex: 0,
              onKeyDown: (e: React.KeyboardEvent) => activateOnEnterSpace(e, () => setDetail(r)),
              style: { cursor: 'pointer' }
            })}
          />
        </div>
      </div>
      </PageShell>

      {/*
        v1.1.0：所有集合的「点行查看详情」统一为**居中窗口**（window 模式），
        抽屉（Drawer）外壳代码仍保留但不再触发。
        两条路径都走同一个 RecordDetail，detailProps 里那份 extraBody（报告摘要）也跟着窗口走。
      */}
      {/*
        v1.16.1：缺陷台账的详情 / 编辑用专属弹窗（BugLedger.tsx）。
        通用 RecordDetail / RecordForm 是「label 一行、值一行」的版式，和缺陷原型差太多；
        只有 bugs 走这套，其它集合继续走原来的通用那两个。
      */}
      {conf.key === 'bugs' ? (
        detail ? (
          <BugDetailModal
            record={detail}
            linkMap={linkMap}
            onClose={() => setDetail(null)}
            onEdit={detailProps.onEdit}
            onDeleted={detailProps.onDeleted}
            onRecordUpdated={detailProps.onRecordUpdated}
          />
        ) : null
      ) : (
        <RecordDetail {...detailProps} window />
      )}

      {conf.key === 'bugs' ? (
        <BugFormModal
          key={`bugform-${formRecord && formRecord.id ? formRecord.id : 'new'}-${formSeq}`}
          open={formOpen}
          conf={conf}
          record={formRecord}
          tagOptions={Array.isArray((opts as any).tags) ? ((opts as any).tags as string[]) : []}
          onClose={() => setFormOpen(false)}
          onSaved={(saved: any) => {
            loadAll();
            onCounts();
            if (detail && saved && detail.id === saved.id) setDetail(saved);
          }}
          onDeleted={detailProps.onDeleted}
        />
      ) : (
  <RecordForm
          // key 用「记录 id + 打开次数」：每次打开都强制重挂载，
          // 避免上次编辑残留（比如加了账号没保存，下次打开还在）
          key={`${formRecord && formRecord.id ? formRecord.id : 'new'}-${formSeq}`}
          open={formOpen}
          conf={conf}
          record={formRecord}
          prefill={formPrefill}
          warnings={formWarnings}
          onClose={() => setFormOpen(false)}
          onSaved={(saved: any) => {
            loadAll();
            onCounts();
            // 网站信息改了（根地址 / 环境标签）→ 页头的当前环境胶囊也要跟着变
            if (capabilitiesOf(conf).envRefreshOnSave) refreshEnv();
            if (detail && saved && detail.id === saved.id) setDetail(saved);
          }}
        />

      )}

      {/*
        v1.16.0（批 C）：缺陷清单导出（只对 bugs 集合挂）。
        records 传整批已载入的记录（范围过滤在 shared/bugExport.js 的 builder 里做，和预览同一份入参）；
        linkMap 是进集合时解析好的「关联记录 id → 标题」，导出里显示可读名字而不是 id。
      */}
      {conf.key === 'bugs' ? (
        <BugExportModal
          open={bugExportOpen}
          records={all}
          linkMap={linkMap}
          onClose={() => setBugExportOpen(false)}
        />
      ) : null}

      {/*
        v1.16.0（批 C）：缺陷「快速新建」—— 只问标题 + 严重级，回车即存。
        严重级选项 / 默认值都来自 shared/collections.js 的字段定义，不在页面里另写一份枚举。
      */}
      {/*
        focusTriggerAfterClose={false}：关掉「关闭后把焦点还给触发按钮」。
        回车保存时，焦点若被恢复到页头的「新建缺陷」，同一次回车的 keyup / keypress
        会把那个按钮又点一遍 —— 看起来就像弹窗没关、标题还被清空了。
        焦点改由 afterOpenChange 主动放进标题框（autoFocus 会被弹窗自己的聚焦盖掉）。
      */}
      <Modal
        open={bugQuickOpen}
        title="新建缺陷"
        width={DIALOG_W.sm}
        destroyOnClose
        focusTriggerAfterClose={false}
        afterOpenChange={(opened: boolean) => {
          if (!opened) return;
          const el: any = bugQuickInputRef.current;
          if (el && typeof el.focus === 'function') el.focus();
        }}
        onCancel={() => {
          if (!bugQuickBusy) setBugQuickOpen(false);
        }}
        footer={
          <div className="bug-quick-foot">
            <Button onClick={() => setBugQuickOpen(false)} disabled={bugQuickBusy}>
              取消
            </Button>
            <Button loading={bugQuickBusy} onClick={() => saveBugQuick(true)}>
              保存并继续补充
            </Button>
            <Button type="primary" loading={bugQuickBusy} onClick={() => saveBugQuick(false)}>
              保存（Enter）
            </Button>
          </div>
        }
      >
        <div className="bug-quick">
          <div className="bug-quick-label">
            标题 <span className="bug-quick-req">*</span>
          </div>
          <Input
            ref={bugQuickInputRef}
            autoFocus
            value={bugQuickName}
            placeholder="一句话说清现象，如：订单详情接口 amount 从数字变字符串"
            maxLength={200}
            onChange={(e) => setBugQuickName(e.target.value)}
            onPressEnter={(e: any) => {
              // 中文输入法组字时按回车是在上屏，不当作提交
              if (e && e.nativeEvent && e.nativeEvent.isComposing) return;
              saveBugQuick(false);
            }}
            style={{ marginBottom: 14 }}
          />
          <div className="bug-quick-label">严重级</div>
          <div className="bug-quick-sev" role="group" aria-label="严重级">
            {bugSeverityOptions.map((o: any) => {
              const val = String(o.value);
              return (
                <button
                  key={val}
                  type="button"
                  className={'bug-quick-pill' + (bugQuickSeverity === val ? ' is-on' : '')}
                  aria-pressed={bugQuickSeverity === val}
                  onClick={() => setBugQuickSeverity(val)}
                  onKeyDown={(e: any) => {
                    // 原型口径「保存（Enter）」：选完严重级直接按回车就存，不用再点回标题框
                    if (e && e.key === 'Enter') {
                      e.preventDefault();
                      saveBugQuick(false);
                    }
                  }}
                >
                  {o.label}
                </button>
              );
            })}
          </div>
          <div className="bug-quick-more">更多字段（环境 / 接口 / 用例 / 复现步骤 …）可选，保存后点「编辑」随时补。</div>
        </div>
      </Modal>

      <VarFillModal
        open={!!varTarget}
        text={varTarget && varTarget.data ? String(varTarget.data.sql || '') : ''}
        title="填充变量并复制 SQL"
        varsRaw={varTarget && varTarget.data ? String(varTarget.data.vars || '') : ''}
        onClose={() => setVarTarget(null)}
      />

      <SyncResultModal
        result={syncResult}
        onClose={() => setSyncResult(null)}
        onShowImpact={
          impact && impact.changed && impact.changed.length
            ? () => {
                setSyncResult(null);
                setImpactOpen(true);
              }
            : undefined
        }
      />

      {/*
        用 OpenAPI 文档里声明的 servers 一键建环境（v0.81.1）。
        只在导入接口记录后、且文档里确实声明了 servers 时才出现在这里
        （组件内部 servers 为空直接 return null）；建完刷新列表，当前环境由主进程挑。
      */}
      <ServerImportButton
        servers={syncResult && Array.isArray(syncResult.servers) ? syncResult.servers : []}
        onDone={() => {
          setSyncResult(null);
          loadAll();
        }}
      />

      <ChangeImpactModal data={impact} open={impactOpen} onClose={() => setImpactOpen(false)} onOpenCase={onOpenCase} />

      {hasHeaderAction(caps, 'importReport') ? (
        <ImportReportModal open={reportOpen} onClose={() => setReportOpen(false)} onImport={importReport} />
      ) : null}

      <CurlImportModal
        open={curlOpen}
        onClose={() => setCurlOpen(false)}
        onImport={onCurlImport}
        onImportMany={onCurlImportMany}
      />

      {/*
        「导入备份 / 下载模板 / 导出」的说明弹窗（v0.81.3）。
        菜单里每个动作现在只有一句话，细节全搬到这一屏 —— 用户已经点进来了，
        这时候讲格式、讲合并语义、讲档名和密码策略才有用。
      */}
      <IoIntroModal kind={ioIntro} busy={busyIO} onConfirm={confirmIoIntro} onCancel={() => setIoIntro('')}>
        {ioIntro === 'import' ? (
          <div>
            <div>
              从 JSON 备份文件<b>合并</b>记录到「{conf.name}」：已有的 id 会更新，不会重复。
            </div>
            <ul className="io-intro-list">
              <li>只认 .json —— 集合级导入不支持整库 .db</li>
              <li>标签和选项一起带过来</li>
              <li>选完文件会先报「将导入多少条」，确认后才写库</li>
            </ul>
          </div>
        ) : ioIntro === 'template' ? (
          <div>
            <div>
              下载「{conf.name}」的<b>导入模板</b>：一条字段齐全的示例记录。
            </div>
            <ul className="io-intro-list">
              <li>格式和「导出」完全一致，能直接导入</li>
              <li>照着把示例值改成你自己的，再点「导入备份」</li>
              <li>集合加字段后模板会自动跟着变</li>
            </ul>
          </div>
        ) : ioIntro === 'export' ? (
          <div>
            <div>
              把「{conf.name}」的 <b>{slot.total} 条</b>记录导出成 JSON 文件 —— 只读，不改任何记录。
            </div>
            <ul className="io-intro-list">
              <li>含数据、标签、收藏状态；走主进程全量导出，和界面只载入了多少无关</li>
              <li>
                <b>不含密码明文</b>；要带密码请去「设置 → 数据与备份 → 导出含密码」（那里有二次确认）
              </li>
              <li>存到桌面，文件名带集合名和日期</li>
            </ul>
          </div>
        ) : null}
      </IoIntroModal>

      {/* 「⋯ → 管理模块… / 管理项目…」：只嵌那一套选项集，保存也只保存那一套 */}
      <Modal
        open={!!manageKind}
        title={manageKind === 'module' ? '管理接口模块' : '管理页面项目'}
        footer={null}
        width={DIALOG_W.md}
        destroyOnClose
        onCancel={closeManage}
      >
        <div className="muted" style={{ fontSize: 12, marginBottom: 10, lineHeight: 1.8 }}>
          {manageKind === 'module'
            ? '这里维护接口记录「模块 / 目录」的候选：保存后新增 / 编辑接口时立即可选。删除或改名只改候选，不会改已有记录里的值。'
            : '这里维护页面元素「所属项目」的候选：保存后新增 / 编辑页面时立即可选。删除或改名只改候选，不会改已有记录里的值。'}
        </div>
        {manageKind ? <OptionEditor only={manageKind} /> : null}
      </Modal>

      {/* 一键启动：多个账号且没设默认时，选一个 */}
      <Modal
        open={!!accountPicker}
        title="用哪个账号登录？"
        footer={null}
        onCancel={() => {
          if (accountPicker) accountPicker.resolve(null);
          setAccountPicker(null);
        }}
        width={DIALOG_W.sm}
      >
        <div className="account-picker">
          {(accountPicker ? accountPicker.accounts : []).map((a, i) => {
            const pick = () => {
              if (accountPicker) accountPicker.resolve(a);
              setAccountPicker(null);
            };
            return (
              /*
                选账号项同样只有 onClick（报告 U2 点名的第 2 处）：键盘用户进得来弹窗、选不了号。
                补 role + tabIndex + Enter/Space；不加 `<button>` 是因为里面是块级子元素
                （button 的内容模型只允许短语内容），而且样式没做按钮复位。
              */
              <div
                key={i}
                className="account-picker-item"
                role="button"
                tabIndex={0}
                onClick={pick}
                onKeyDown={(e) => activateOnEnterSpace(e, pick)}
              >
                <div className="account-picker-main">
                  <span className="account-picker-label">{a.label || a.account || '未命名'}</span>
                  {/*
                    v0.81.3：「角色」已经并入标签，`AccountRow.role` 只剩 @deprecated 占位。
                    原来这里读的是 a.role → 对任何新数据都永远渲染不出东西（静默变空）。
                    改成读 accountTagsOf（AccountsEditor 导出的那一个口径），
                    颜色也不再用 ROLE_OPTIONS 反查 —— AccountsEditor 自己的标签就是朴素 Tag，
                    两处长相保持一致才不显得像两套系统。
                  */}
                  {accountTagsOf(a).length ? (
                    <span className="role-tags" style={{ marginLeft: 8 }}>
                      {accountTagsOf(a).map((t) => (
                        <Tag key={t} style={{ margin: '0 4px 0 0' }}>
                          {t}
                        </Tag>
                      ))}
                    </span>
                  ) : null}
                </div>
                <div className="muted mono" style={{ fontSize: 12 }}>
                  {a.account || '—'}
                </div>
              </div>
            );
          })}
        </div>
      </Modal>
    </>
  );
}
