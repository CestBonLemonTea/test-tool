import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { Table, Input, Button, Tag, Drawer, Empty, Tooltip, Alert, Checkbox } from 'antd';
import {
  ReloadOutlined,
  SearchOutlined,
  FolderOpenOutlined,
  FileTextOutlined,
  CopyOutlined,
  FolderOutlined,
  CloseOutlined,
  ArrowRightOutlined,
  RightOutlined,
  WarningOutlined
} from '@ant-design/icons';
import api from '../api';
import { toast } from '../msg';
import { loadCaseIndex } from '../caseIndex';
import { buildCaseTree, inScope } from '../../shared/caseTree';
import { methodOf, riskTone } from '../utils';
import StateEmpty from '../components/states/StateEmpty';
import FilterPopover from '../components/FilterPopover';
import StateError from '../components/states/StateError';
import LoadingRows, { SKELETON_DELAY_MS } from '../components/states/LoadingRows';
import { caseHay, matchHay, normalizeKeyword } from '../utils/searchIndex';
import CasePassTag from '../components/CasePassTag';
import {
  caseFingerprint,
  caseIdentity,
  normRelPath,
  resolveCaseState,
  toggleWholeState,
  toggleExpectState
} from '../../shared/caseStatus';

/** 每页条数（分页受控，页码收敛时也用这个数） */
const PAGE_SIZE = 50;

/**
 * 一行的搜索索引载体。
 *
 * 为什么不把 `_hay` 挂在 item / file 上：
 *   这两个对象来自 loadCaseIndex 的缓存（已知用例集合、关联软键都读它），
 *   往里塞派生字段会被别的调用方当成数据。包装对象是一次性的，
 *   只喂给 Table 的 dataSource，天然进不了任何 payload / 导出。
 */
type CaseRow = { item: CaseItem; file: CaseFile; _hay: string };

/** 三态 + 「失败不清屏」的槽位（和 CodeScanPage 的 Slot 同一个模式） */
type CaseSlot = { data: any; error: string; detail: string; at: number };

type CaseItem = {
  kind: string;
  id: string;
  index: number;
  module: string;
  branch: string;
  title: string;
  risk: string;
  type: string;
  corePath: boolean;
  tags: string[];
  pre: { depth: number; text: string; label?: string }[];
  steps: { depth: number; text: string; no?: number }[];
  expects: { depth: number; text: string; resultNo?: number }[];
  notes: { depth: number; text: string }[];
  checklist: { depth: number; text: string; done?: boolean }[];
  chainMeta: string[];
  assertions: { dim: string; text: string }[];
  covers: string[];
  line: number;
  tpId?: string;
  tpIds?: string[];
  statusKey?: string;
  fingerprint?: string;
};

type CaseFile = {
  relPath: string;
  name: string;
  dir: string;
  fullPath: string;
  title: string;
  meta: string[];
  kind: string;
  cases: CaseItem[];
  mtime: number;
  size: number;
};

/** 主进程给新扫描结果打好了身份；mock / 旧扫描结果在这里按同一规则补算。 */
const statusKeyOf = (file: CaseFile, item: CaseItem) =>
  item.statusKey || normRelPath(file.relPath) + '\u001f' + caseIdentity(item);
const fingerprintOf = (item: CaseItem) => item.fingerprint || caseFingerprint(item);

const fmtTime = (ms: number) => {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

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
 * 可点击容器的键盘通道（Enter / Space 等同点击），和 Sidebar 的 nav-item 同一套最小配方。
 *
 * 为什么不直接换 `<button>`：左侧目录树用的是 `.tag-item`，它的样式只按 div 写过
 * （没有按钮复位），而 styles.css 不归本文件改 —— 换成 button 会多出浏览器默认的
 * 灰底 + 2px 边框；用行内样式复位又会盖掉 `.tag-item:hover` 的背景（行内永远赢过类）。
 * 另外目录行里还嵌着展开箭头，button 套 button 是非法结构。所以先补键盘通道。
 */
function activateOnEnterSpace(e: React.KeyboardEvent, run: () => void) {
  if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
    e.preventDefault();
    run();
  }
}

type Props = {
  onOpenApi?: (apiId: string) => void;
  /** 从「变更影响面」跳过来：按软键（文件 + 标题）直接打开这条用例 */
  openCase?: { filePath: string; caseTitle: string } | null;
  onOpenedCase?: () => void;
};

export default function CasePage({ onOpenApi, openCase, onOpenedCase }: Props) {
  /**
   * 索引结果放在槽位里：data 是「上一次成功的结果」，error 是「这一次没成功」。
   * 失败时只记错误、**不清 data** —— 一次目录抖动不该把用户正在看的用例列表清空
   * （CodeScanPage 的「失败不清屏」slot 模式）。
   */
  const [slot, setSlot] = useState<CaseSlot>({ data: null, error: '', detail: '', at: 0 });
  // 立刻解构出来：下面 effect 的依赖数组在渲染期求值，晚声明会撞上 TDZ
  const data = slot.data;
  const [loading, setLoading] = useState(false);
  /**
   * v0.73.3：骨架屏延迟显示（同 CollectionPage 的做法）。
   *
   * 本地扫描常常几十毫秒就返回，骨架出现→立刻被数据顶掉，屏幕闪一下；
   * 对快加载，显示加载态反而是负收益。所以 loading 照常置 true（拦并发/置灰），
   * 但只有它持续超过 180ms 才允许骨架上屏。
   */
  const [showSkeleton, setShowSkeleton] = useState(false);
  const skeletonTimer = useRef<any>(null);
  const [keyword, setKeyword] = useState('');
  const [dirFilter, setDirFilter] = useState('');
  // 二级目录 = 单个用例文件（值存 relPath，唯一）；点了文件就只看这个文件
  const [fileFilter, setFileFilter] = useState('');
  const [expanded, setExpanded] = useState<string[]>([]);
  // v1.3.0：两维都改多选（同维取或、跨维取与），空数组 = 这一维不筛
  const [riskFilters, setRiskFilters] = useState<string[]>([]);
  const [kindFilters, setKindFilters] = useState<string[]>([]);
  const [resultFilters, setResultFilters] = useState<string[]>([]);
  // 本地通过状态：key = 文件相对路径 + TP 编号（旧用例退回文件 + 标题）。
  const [caseStates, setCaseStates] = useState<Record<string, any>>({});
  const [statusReady, setStatusReady] = useState(false);
  const [busyKeys, setBusyKeys] = useState<Record<string, boolean>>({});
  const busyKeyRef = useRef<Set<string>>(new Set());
  const [detail, setDetail] = useState<{ file: CaseFile; item: CaseItem } | null>(null);
  const [caseLinks, setCaseLinks] = useState<any[]>([]);
  const [apiMap, setApiMap] = useState<Record<string, any>>({});
  const [apiReady, setApiReady] = useState(false);
  /**
   * 接口记录的渲染进程缓存（F5）。
   *
   * 原来这里只有一句 `if (!apiReady) { api.records('apis') … }`，而 effect 的依赖
   * 只有 detailKey、`alive` 又是这一轮的局部变量，于是：
   *   点行 → 请求发出 → 还没回来就点了另一行 → 清理函数把 alive 置 false
   *   → 回包被丢弃、apiReady 永远是 false → 下一次点行再拉一遍全量接口记录。
   * 接口记录几千条时，每点一行就重拉一次全量，主进程和界面一起卡。
   *
   * 两个 ref 兜住：
   *   apiMapRef     已经拿到的结果 —— 有就直接用，一个请求都不发
   *   apiLoadingRef 正在飞 —— 在飞就不再发第二个（连点也不会并行查两次全量）
   * 缓存是组件级的：切走页面就没了，不跨会话，也不会留别的集合的脏数据。
   */
  const apiMapRef = useRef<Record<string, any> | null>(null);
  const apiLoadingRef = useRef(false);
  // 分页受控：换目录/改筛选要回到第 1 页，否则「需求 A 翻到第 2 页 → 切需求 B」会停在空白或错位的页
  const [page, setPage] = useState(1);

  /** 首次进详情时才拉接口记录（进页就拉等于给不点行的人也付一次全量查询） */
  const ensureApiMap = () => {
    if (apiMapRef.current || apiLoadingRef.current) return;
    apiLoadingRef.current = true;
    api
      .records('apis')
      .then((res: any) => {
        const map: Record<string, any> = {};
        for (const r of listItems(res)) map[r.id] = r;
        apiMapRef.current = map;
        setApiMap(map);
        setApiReady(true);
      })
      .catch(() => {
        /* 接口记录读不到不影响用例列表：关联行照样显示标题，只是点不过去 */
      })
      .finally(() => {
        apiLoadingRef.current = false;
      });
  };

  const load = async (force = false) => {
    setLoading(true);
    if (skeletonTimer.current) clearTimeout(skeletonTimer.current);
    skeletonTimer.current = setTimeout(() => setShowSkeleton(true), SKELETON_DELAY_MS);
    try {
      const res = await loadCaseIndex(force);
      if (res && res.error) {
        // 目录没配 / 不存在：保留上一次的索引，只压一条错误说明（重新扫描会把缓存清掉）
        setSlot((prev) => ({ data: prev.data, error: String(res.error), detail: '', at: Date.now() }));
        toast(res.error, 'warning');
      } else {
        setSlot({ data: res, error: '', detail: '', at: Date.now() });
      }
    } catch (e: any) {
      const msg = e && e.message ? e.message : e;
      setSlot((prev) => ({
        data: prev.data,
        error: '扫描失败：' + msg,
        detail: e && e.stack ? String(e.stack) : String(msg),
        at: Date.now()
      }));
      toast('扫描失败：' + msg, 'error');
    } finally {
      setLoading(false);
      if (skeletonTimer.current) {
        clearTimeout(skeletonTimer.current);
        skeletonTimer.current = null;
      }
      setShowSkeleton(false);
    }
  };

  const statusOfItem = (file: CaseFile, item: CaseItem) =>
    resolveCaseState(caseStates[statusKeyOf(file, item)], fingerprintOf(item), item.expects.length);

  useEffect(() => {
    load();
    let alive = true;
    const read = (api as any).caseStatusAll;
    if (typeof read === 'function') {
      Promise.resolve(read())
        .then((res: any) => {
          if (!alive) return;
          if (res && res.ok && res.items && typeof res.items === 'object') {
            setCaseStates(res.items);
            setStatusReady(true);
          } else {
            toast((res && res.message) || '读取用例通过状态失败，本次先不能标记', 'error');
          }
        })
        .catch((e: any) => {
          if (alive) toast('读取用例通过状态失败：' + (e && e.message ? e.message : e), 'error');
        });
    }
    return () => {
      alive = false;
    };
  }, []);

  /**
   * 保存一条用例的状态。只走 cases:statusSet（主进程写本地 meta），md 一个字节都不碰。
   * 写成功后才更新界面；失败保留原状态并提示，避免「界面勾了、实际没存」。
   */
  const saveCaseState = async (file: CaseFile, item: CaseItem, next: { passed: boolean; manual: boolean; checked: number[] }) => {
    const key = statusKeyOf(file, item);
    const fp = fingerprintOf(item);
    if (!statusReady || !item.expects.length || busyKeyRef.current.has(key)) return;
    busyKeyRef.current.add(key);
    setBusyKeys((prev) => ({ ...prev, [key]: true }));
    try {
      const res = await (api as any).caseStatusSet({ key, fingerprint: fp, state: next });
      if (!res || !res.ok) {
        toast((res && res.message) || '用例状态没有保存，请再试一次', 'error');
        return;
      }
      const saved = res.state || { passed: false, manual: false, checked: [] };
      setCaseStates((prev) => {
        const cp = { ...prev };
        if (!saved.passed && !(saved.checked || []).length) delete cp[key];
        else cp[key] = { fingerprint: fp, passed: !!saved.passed, manual: !!saved.manual, checked: saved.checked || [] };
        return cp;
      });
    } catch (e: any) {
      toast('保存用例状态失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      busyKeyRef.current.delete(key);
      setBusyKeys((prev) => {
        const cp = { ...prev };
        delete cp[key];
        return cp;
      });
    }
  };

  const flipWhole = (file: CaseFile, item: CaseItem) => {
    const cur = statusOfItem(file, item);
    return saveCaseState(file, item, toggleWholeState(cur, item.expects.length));
  };

  const flipExpect = (file: CaseFile, item: CaseItem, index: number) => {
    const cur = statusOfItem(file, item);
    return saveCaseState(file, item, toggleExpectState(cur, index, item.expects.length));
  };

  // 换目录 / 改筛选 / 重新扫描 → 回第 1 页（分页受控，不靠 antd 自己记）
  useEffect(() => {
    setPage(1);
  }, [dirFilter, fileFilter, riskFilters, kindFilters, resultFilters, keyword, data]);

  // 选中的目录自动展开（不然点了目录看不到它下面的文件）
  useEffect(() => {
    if (!dirFilter) return;
    setExpanded((prev) => (prev.indexOf(dirFilter) >= 0 ? prev : prev.concat([dirFilter])));
  }, [dirFilter]);

  // 从变更影响面跳过来：索引到齐后按软键打开那条用例（找不到就给一句灰字，不当错误报）
  useEffect(() => {
    if (!openCase || !data) return;
    const file = (data.files || []).find((f: CaseFile) => f.relPath === openCase.filePath);
    const item = file ? (file.cases || []).find((c: CaseItem) => c.title === openCase.caseTitle) : null;
    if (file && item) setDetail({ file, item });
    else toast('这条用例已经不在了（可能被改名或删除）', 'warning');
    if (onOpenedCase) onOpenedCase();
  }, [openCase, data]);

  // 打开详情时读这条用例挂的接口（关联是按 文件+标题 回找的软键）
  const detailKey = detail ? detail.file.relPath + '\u0001' + detail.item.title : '';
  useEffect(() => {
    if (!detail) {
      setCaseLinks([]);
      return;
    }
    let alive = true;
    api
      .linksForCase(detail.file.relPath, detail.item.title)
      .then((rows: any[]) => {
        if (alive) setCaseLinks(rows || []);
      })
      .catch(() => {});
    // 接口记录走缓存闸门：只有真没缓存过才发请求（见 ensureApiMap 的注释）
    ensureApiMap();
    return () => {
      alive = false;
    };
  }, [detailKey]);

  const removeCaseLink = async (row: any) => {
    try {
      await api.linkRemove(row.id);
      setCaseLinks((prev) => prev.filter((r) => r.id !== row.id));
    } catch (e: any) {
      toast('取消关联失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  // 必须 memo：写成 `data && data.files ? data.files : []` 时每次渲染都是新数组，
  // 下面算 _hay 的 useMemo 就会每次按键都重算一遍（等于没优化）
  const files: CaseFile[] = useMemo(() => (data && data.files ? data.files : []), [data]);

  /**
   * 平铺 + **扫描时算一次 hay**。
   *
   * 这几千条用例的 hay 只在索引换掉时重算（一次 load），按键时只做 indexOf。
   */
  const flat = useMemo(() => {
    const out: CaseRow[] = [];
    for (const f of files) {
      for (const c of f.cases) out.push({ item: c, file: f, _hay: caseHay(c, f) });
    }
    return out;
  }, [files]);

  const dirs = useMemo(() => buildCaseTree(files), [files]);

  /**
   * 搜索关键词走 deferred：输入框的值（keyword）立刻更新，筛选用的值慢一拍。
   * 大列表里这样输入框不会因为同步过滤而卡顿（React 18 的并发渲染）。
   */
  const deferredKeyword = useDeferredValue(keyword);
  const kw = normalizeKeyword(deferredKeyword);
  /** 输入框已经变了、筛选还没跟上：给用户一个「正在筛」的即时反馈 */
  const searching = keyword !== deferredKeyword;

  /**
   * 筛选谓词（v1.2.0 从 filtered 里抽出来）。
   *
   * 为什么要抽：筛选卡每一行右边要挂计数胶囊，那个数字必须和「点下去能筛出几条」
   * 用同一条规则算。以前只有 filtered 一处用，随手再写一份也行；现在列表和胶囊
   * 都要用，两份规则迟早对不上（点进去 3 条、胶囊上写 4 条，这种 bug 最难查）。
   */
  const passes = useMemo(
    () => (row: any, risks: string[], kinds: string[], outcomes: string[] = []) => {
      const { item, file, _hay } = row;
      if (!inScope(file, dirFilter, fileFilter)) return false;
      if (kinds.length && kinds.indexOf(item.kind) < 0) return false;
      /*
       * 风险是同维多选：选了「冒烟 + 高风险」= 满足任一就算命中。
       * 三种值的判定各自独立（标签 / 核心路径标记 / 风险等级），
       * 所以这里逐个判、用 some 合并，而不是把三个条件串成一条 if。
       */
      if (risks.length) {
        const hit = risks.some((risk: string) =>
          risk === 'smoke'
            ? item.tags.indexOf('冒烟') >= 0
            : risk === 'core'
              ? !!item.corePath
              : risk === 'high'
                ? riskTone(item.risk) === 'red'
                : false
        );
        if (!hit) return false;
      }
      // 结果维：通过 = 整条标签是绿的（手动确认也算），未标记 = 不是绿的；两项同维多选取或。
      if (outcomes.length) {
        const passed = statusOfItem(row.file, row.item).passed;
        const hit = outcomes.some((o: string) => (o === 'passed' ? passed : o === 'untested' ? !passed : false));
        if (!hit) return false;
      }
      return matchHay(_hay, kw);
    },
    [dirFilter, fileFilter, kw, caseStates, statusReady]
  );

  const filtered = useMemo(
    () => flat.filter((row) => passes(row, riskFilters, kindFilters, resultFilters)),
    [flat, passes, riskFilters, kindFilters, resultFilters]
  );

  /** 按「风险 × 格式」两个自由参数数条数：筛选卡的胶囊和「全部」行都靠它 */
  const countCases = useMemo(
    () => (risks: string[], kinds: string[], outcomes: string[] = []) => {
      let n = 0;
      for (const row of flat) if (passes(row, risks, kinds, outcomes)) n++;
      return n;
    },
    [flat, passes]
  );

  /**
   * 筛选浮层的两维（v1.3.0）。
   *
   * 每行右边的胶囊口径不变：**单项计数**，且不叠加本维其它已选项 ——
   * 「冒烟 12、高风险 3」说的是各自有多少条，不是「一起选还剩几条」。
   * 空数组 = 这一维不筛（原来的 'all'）。
   */
  const filterDims = useMemo(
    () => [
      {
        key: 'risk',
        title: '风险',
        values: riskFilters,
        rows: [
          { value: 'smoke', label: '冒烟', count: countCases(['smoke'], kindFilters, resultFilters) },
          { value: 'core', label: '核心路径', count: countCases(['core'], kindFilters, resultFilters) },
          { value: 'high', label: '高风险', count: countCases(['high'], kindFilters, resultFilters) }
        ]
      },
      {
        key: 'kind',
        title: '格式',
        values: kindFilters,
        rows: [
          { value: 'standard', label: '标准 TC', count: countCases(riskFilters, ['standard'], resultFilters) },
          { value: 'chain', label: '回归链路', count: countCases(riskFilters, ['chain'], resultFilters) }
        ]
      },
      {
        key: 'result',
        title: '结果',
        values: resultFilters,
        rows: [
          { value: 'passed', label: '通过', count: countCases(riskFilters, kindFilters, ['passed']) },
          { value: 'untested', label: '未标记', count: countCases(riskFilters, kindFilters, ['untested']) }
        ]
      }
    ],
    [riskFilters, kindFilters, resultFilters, countCases]
  );

  const activeDimCount = (riskFilters.length ? 1 : 0) + (kindFilters.length ? 1 : 0) + (resultFilters.length ? 1 : 0);

  const pickDim = (key: string, value: string) => {
    // 点一项 = 切换它（不再替换整维）：和集合页同一套多选语义
    const toggle = (prev: string[], v: string) =>
      prev.indexOf(v) >= 0 ? prev.filter((x) => x !== v) : prev.concat(v);
    if (key === 'risk') setRiskFilters((prev) => toggle(prev, value));
    else if (key === 'kind') setKindFilters((prev) => toggle(prev, value));
    else if (key === 'result') setResultFilters((prev) => toggle(prev, value));
  };

  /** 「全部」行 = 清掉这一维 */
  const clearDim = (key: string) => {
    if (key === 'risk') setRiskFilters([]);
    else if (key === 'kind') setKindFilters([]);
    else if (key === 'result') setResultFilters([]);
  };

  const columns: any[] = [
    {
      title: '用例',
      dataIndex: 'title',
      width: '44%',
      render: (_: any, row: any) => {
        const c: CaseItem = row.item;
        // 一行装不下就靠 hover 补：标题 + 覆盖规则都在 title 里，不再靠换行撑高行
        const hover = [c.title]
          .concat(c.covers.length ? ['覆盖规则：' + c.covers.join('、')] : [])
          .join('\n');
        return (
          <div className="case-title-cell" title={hover}>
            {c.expects.length ? (
              <CasePassTag
                passed={statusOfItem(row.file, c).passed}
                busy={!!busyKeys[statusKeyOf(row.file, c)]}
                onToggle={() => flipWhole(row.file, c)}
              />
            ) : null}
            {c.corePath ? (
              <Tooltip title="核心路径">
                <span className="case-core">🛤️</span>
              </Tooltip>
            ) : null}
            <span className="case-title">{c.title}</span>
            <span className="case-title-tags">
              {c.kind === 'chain' ? <Tag color="purple">{c.id}</Tag> : null}
              {c.risk ? <Tag color={riskTone(c.risk)}>{c.risk}</Tag> : null}
              {c.type ? <Tag>{c.type}</Tag> : null}
              {c.tags.indexOf('冒烟') >= 0 && c.type !== '冒烟' ? <Tag color="blue">冒烟</Tag> : null}
              {c.covers.slice(0, 4).map((r) => (
                <Tag key={r} className="case-cover-tag">
                  {r}
                </Tag>
              ))}
              {c.covers.length > 4 ? <span className="case-more">+{c.covers.length - 4}</span> : null}
            </span>
          </div>
        );
      }
    },
    {
      title: '模块 / 分支',
      dataIndex: 'module',
      width: '22%',
      render: (_: any, row: any) => {
        const c: CaseItem = row.item;
        if (c.kind === 'chain') return <span className="muted">回归链路</span>;
        return (
          <div className="case-module-cell" title={[c.module || '—'].concat(c.branch ? [c.branch] : []).join(' / ')}>
            <span className="case-module">{c.module || '—'}</span>
            {c.branch ? <span className="case-branch">{c.branch}</span> : null}
          </div>
        );
      }
    },
    {
      title: '断言迹',
      dataIndex: 'assertions',
      width: '18%',
      render: (_: any, row: any) => {
        const c: CaseItem = row.item;
        if (!c.assertions.length) return <span className="muted">—</span>;
        return (
          <div className="case-assert-cell">
            {c.assertions.map((a, i) => (
              <Tag key={i} color={a.dim === 'API' ? 'geekblue' : a.dim === 'DB' ? 'cyan' : 'default'}>
                {a.dim || '断言'}
              </Tag>
            ))}
          </div>
        );
      }
    },
    {
      title: '文件',
      dataIndex: 'file',
      width: '16%',
      render: (_: any, row: any) => (
        /*
         * 时间戳不进列表：它是「几乎不变的次要信息」，常显会让每一行都变成两行高
         * （74px 行高就是这么来的）。改成 hover 看，抽屉里也给了一份完整路径 + 修改时间。
         */
        <span className="case-file-name" title={row.file.relPath + '\n修改于 ' + fmtTime(row.file.mtime)}>
          {String(row.file.name || '').replace(/\.md$/i, '')}
        </span>
      )
    }
  ];

  const openFile = async (path: string) => {
    const res = await api.caseOpen(path);
    if (res && res.ok === false && res.message) toast(res.message, 'warning');
  };

  const openDir = () => {
    if (!data || !data.root) return;
    api.caseReveal(data.root).catch(() => {});
  };

  const copyCase = async (file: CaseFile, c: CaseItem) => {
    const lines: string[] = [];
    lines.push(`### ${c.title}`);
    if (c.module) lines.push(`模块：${c.module}${c.branch ? ' / ' + c.branch : ''}`);
    if (c.pre.length) lines.push('前置：\n' + c.pre.map((x) => '- ' + (x.label ? x.label + '：' : '') + x.text).join('\n'));
    if (c.steps.length) lines.push('操作：\n' + c.steps.map((x, i) => `${i + 1}. ${x.text}`).join('\n'));
    if (c.expects.length)
      lines.push('预期：\n' + c.expects.map((x) => '- ' + (x.resultNo ? '结果' + x.resultNo + '：' : '') + x.text).join('\n'));
    if (c.assertions.length)
      lines.push('断言迹：' + c.assertions.map((a) => `${a.dim}:${a.text}`).join(' ｜ '));
    lines.push(`来源：${file.relPath}`);
    await api.copy(lines.join('\n\n'));
    toast('用例已复制');
  };

  /** 任何筛选生效中（空状态据此区分「没数据」和「筛不出来」） */
  const hasAnyFilter = !!(keyword || dirFilter || fileFilter || riskFilters.length || kindFilters.length || resultFilters.length);

  /** 空状态里的下一步：清空筛选（数据其实在，别引导用户去重新扫描） */
  const clearFilters = () => {
    setKeyword('');
    setDirFilter('');
    setFileFilter('');
    setRiskFilters([]);
    setKindFilters([]);
    setResultFilters([]);
  };

  /**
   * 「全部」行的计数：去掉本维、另一维照旧。
   *
   * 别写 `k === 'risk' ? … : …`（上一版就是）：那是个二维假设的 else 分支，
   * 加第三维时它不会报错，会安安静静去数一个错的组合 —— 数字看着挺合理，最难查。
   * 这里按 dimKey 组参数，新维度只要在 filterDims 里登记就能接上。
   */
  const totalOf = (dimKey: string) =>
    countCases(
      dimKey === 'risk' ? [] : riskFilters,
      dimKey === 'kind' ? [] : kindFilters,
      dimKey === 'result' ? [] : resultFilters
    );

  /**
   * 筛选浮层（v1.3.0）：坐在工具行右端，点开盖在列表上，不占页面高度。
   * 计数口径：胶囊是单项计数；「全部」行按维度算（放开这一维、其它照旧）。
   */
  const filterTrigger = (
    <FilterPopover
      dims={filterDims}
      total={countCases([], [], [])}
      totalOf={totalOf}
      activeCount={activeDimCount}
      note={'按当前 ' + flat.length + ' 条统计（只统计已索引的用例，不是磁盘全部）'}
      onToggleValue={(k, v) => pickDim(k, v)}
      onClearDim={(k) => clearDim(k)}
      onClear={clearFilters}
      showClear={hasAnyFilter}
      idPrefix="case"
    />
  );

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">测试用例</h1>
          <div className="page-desc">
            只读索引 markdown 用例（{data && data.root ? data.root : '未配置目录'}），不写回文件；通过状态只存本地
          </div>
        </div>
        <div className="page-head-right">
          <Button icon={<FolderOpenOutlined />} onClick={openDir}>
            打开目录
          </Button>
          <Button icon={<ReloadOutlined />} onClick={() => load(true)} loading={loading}>
            重新扫描
          </Button>
        </div>
      </div>

      <div className="page-with-aside">
        <aside className="tag-panel dir-tree">
          <div className="tag-panel-head">
            <span>
              <FolderOutlined /> 目录
            </span>
            <span className="tag-panel-count">{dirs.length}</span>
          </div>
          {/*
            目录树原来全是 `<div onClick>`：纯键盘用户连目录都展开不了（报告 U2 点名的两处）。
            下面三处都补了 role + tabIndex + Enter/Space 激活（焦点环由 styles.css 的全局 :focus-visible 给）：
              1) 「全部」
              2) 目录行（点行 = 只看这个目录；行内的箭头单独可聚焦 = 展开/收起）
              3) 目录下的用例文件行
            为什么不用 `<button>`：见 activateOnEnterSpace 的注释（样式没做按钮复位 + 目录行里嵌着箭头）。
          */}
          <div
            className={'tag-item' + (dirFilter === '' && !fileFilter ? ' active' : '')}
            role="button"
            tabIndex={0}
            aria-pressed={dirFilter === '' && !fileFilter}
            onClick={() => {
              setDirFilter('');
              setFileFilter('');
            }}
            onKeyDown={(e) =>
              activateOnEnterSpace(e, () => {
                setDirFilter('');
                setFileFilter('');
              })
            }
          >
            <span className="tag-dot" />
            <span className="tag-name">全部</span>
            <span className="tag-count">{data ? data.totalCases : 0}</span>
          </div>
          <div className="tag-divider" />
          {dirs.map((d) => {
            const open = expanded.indexOf(d.name) >= 0;
            const pickDir = () => {
              setDirFilter(dirFilter === d.name && !fileFilter ? '' : d.name);
              setFileFilter('');
              setExpanded((prev) => (prev.indexOf(d.name) >= 0 ? prev : prev.concat([d.name])));
            };
            const toggleOpen = () =>
              setExpanded((prev) => (prev.indexOf(d.name) >= 0 ? prev.filter((x) => x !== d.name) : prev.concat([d.name])));
            return (
              <div key={d.name}>
                <div
                  className={'tag-item' + (dirFilter === d.name && !fileFilter ? ' active' : '')}
                  role="button"
                  tabIndex={0}
                  aria-pressed={dirFilter === d.name && !fileFilter}
                  aria-expanded={open}
                  title={d.name}
                  onClick={pickDir}
                  onKeyDown={(e) => activateOnEnterSpace(e, pickDir)}
                >
                  {/* 箭头自己也是个可聚焦的开关：不然键盘用户没地方「只展开不筛选」 */}
                  <span
                    className={'tag-caret' + (open ? ' open' : '')}
                    role="button"
                    tabIndex={0}
                    aria-label={open ? '收起目录 ' + d.name : '展开目录 ' + d.name}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleOpen();
                    }}
                    onKeyDown={(e) => {
                      // 阻止冒泡：不然空格会同时触发行本身的筛选
                      e.stopPropagation();
                      activateOnEnterSpace(e, toggleOpen);
                    }}
                  >
                    <RightOutlined />
                  </span>
                  <span className="tag-name">{d.name}</span>
                  <span className="tag-count">{d.count}</span>
                </div>
                {open
                  ? d.files.map((f) => {
                      const pickFile = () => {
                        setDirFilter(d.name);
                        setFileFilter(fileFilter === f.relPath ? '' : f.relPath);
                      };
                      return (
                        <div
                          key={f.relPath}
                          className={'tag-item sub' + (fileFilter === f.relPath ? ' active' : '')}
                          role="button"
                          tabIndex={0}
                          aria-pressed={fileFilter === f.relPath}
                          title={f.relPath}
                          onClick={pickFile}
                          onKeyDown={(e) => activateOnEnterSpace(e, pickFile)}
                        >
                          <span className="tag-name sub-name">{f.name}</span>
                          <span className="tag-count">{f.count}</span>
                        </div>
                      );
                    })
                  : null}
              </div>
            );
          })}
          {!dirs.length && !loading ? <div className="tag-empty">没有找到用例</div> : null}
        </aside>

        <div className="page-main">
          <div className="panel">
            <div className="panel-head panel-head-wrap">
              <Input
                allowClear
                style={{ width: 300 }}
                prefix={<SearchOutlined style={{ color: 'var(--text-3)' }} />}
                placeholder="搜标题、步骤、预期、规则号"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
              />
              <span className="spacer" />
              {/* 输入框已变、筛选还没跟上时给个即时反馈（useDeferredValue 的代价要可见） */}
              {searching ? <span className="panel-searching">筛选中…</span> : null}
              {/* white-space:nowrap：窄窗口下别把「123 / 4567 条」折成两行把工具条撑高 */}
              <span className="muted panel-count">
                {filtered.length} / {data ? data.totalCases : 0} 条
              </span>
              {/*
                v1.3.0：筛选从「通栏折叠卡」变成工具行右端的浮层触发器。
                用户要的是「点开不挤走列表」—— 原来的卡展开时会把表格整体下推，
                现在浮层盖在上面，页面高度不变。
              */}
              {filterTrigger}
            </div>
            {/* 筛选浮层本体挂在工具行右端（filterTrigger），这里不再占一行 */}
            {/*
              截断必须如实说（和集合页「显示 X / 共 N 条，没搜到不代表库里没有」一个语气）：
              扫描有深度 / 文件数 / 单文件大小上限，没读进来的文件里可能还有用例 ——
              不说清，用户会以为「用例就这么些」，然后再手写一份已经有的 TC。
            */}
            {data && data.truncated ? (
              /* 和上面那条就地错误条用同一个留白类（panel 本身没内边距，裸放会贴边框） */
              <div className="panel-slot-error">
                <Alert
                  type="warning"
                  showIcon
                  icon={<WarningOutlined />}
                  message={`只索引了前 ${data.totalFiles || 0} 份文件（${data.totalCases || 0} 条用例），结果可能不全`}
                  description={
                    <div style={{ fontSize: 12.5 }}>
                      {(data.reasons || []).join('；') || '达到扫描上限'}。
                      要看全：把用例目录拆小一点，或把用不上的历史文件挪进 _archive 再点「重新扫描」。
                    </div>
                  }
                />
              </div>
            ) : null}
            {/*
              失败不清屏：data 还在（上一次成功的结果）就只压一条错误条，
              告诉用户「下面这堆是上次的」；没有旧结果才走 failed 空状态。
            */}
            {slot.error && data ? (
              <div className="panel-slot-error">
                <StateError
                  message={slot.error}
                  detail={slot.detail || undefined}
                  staleLabel={slot.at ? '下面还是上次扫描的结果' : ''}
                  onRetry={() => load(true)}
                  retryLabel="重新扫描"
                />
              </div>
            ) : null}
            <Table
              className="case-table"
              dataSource={filtered}
              columns={columns}
              rowKey={(row: any) => row.file.relPath + '#' + row.item.index}
              size="small"
              tableLayout="fixed"
              /*
                行高从 74px 降到 38px 量级：
                  size="small"（单元格上下 8px）+ 四个列都改成单行（标题和标签同一行、模块和分支同一行、
                  文件名不再挂时间戳）+ scroll.x 给表格一个保底宽度，窄窗口横向滚而不是把列压成两行。
                触发重扫/失败时只在「已有数据」上盖一层 loading，没数据时用骨架行（不闪、不跳）。
              */
              scroll={{ x: 720 }}
              loading={loading && filtered.length > 0}
              showSorterTooltip={false}
              pagination={{
                pageSize: PAGE_SIZE,
                current: Math.min(page, Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))),
                onChange: setPage,
                hideOnSinglePage: true,
                showSizeChanger: false,
                size: 'small'
              }}
              locale={{
                emptyText: showSkeleton ? (
                  <LoadingRows rows={6} bordered={false} label="正在扫描用例目录" />
                ) : slot.error ? (
                  <StateEmpty
                    size="page"
                    kind="failed"
                    object="用例索引"
                    desc="目录没配、路径写错或没有读权限都可能读不到：到「设置 → 用例目录」改一下，或者先换个目录"
                    detail={slot.detail || slot.error}
                    action={{ label: '重新扫描', onClick: () => load(true) }}
                    secondary={{ label: '打开目录', onClick: openDir }}
                  />
                ) : hasAnyFilter ? (
                  <StateEmpty
                    size="page"
                    kind="no-match"
                    keyword={keyword.trim()}
                    desc="数据还在，只是被关键词 / 目录 / 风险 / 格式筛掉了"
                    action={{ label: '清空筛选', onClick: clearFilters }}
                  />
                ) : (
                  <StateEmpty
                    size="page"
                    kind="no-data"
                    object="用例文件"
                    desc="把 markdown 用例放到这个目录下，点「重新扫描」就能建索引（只读，不写回任何文件）"
                    action={{ label: '重新扫描', onClick: () => load(true) }}
                    secondary={{ label: '打开目录', onClick: openDir }}
                  />
                )
              }}
              onRow={(row: any) => ({
                onClick: () => setDetail({ file: row.file, item: row.item }),
                style: { cursor: 'pointer' }
              })}
            />
          </div>
        </div>
      </div>

      <Drawer
        open={!!detail}
        onClose={() => setDetail(null)}
        width={720}
        title={
          detail ? (
            <div className="case-drawer-title">
              {detail.item.expects.length ? (
                <CasePassTag
                  passed={statusOfItem(detail.file, detail.item).passed}
                  busy={!!busyKeys[statusKeyOf(detail.file, detail.item)]}
                  onToggle={() => flipWhole(detail.file, detail.item)}
                />
              ) : null}
              {/* 抽屉标题占 h2 这一层：页头 h1 → 抽屉 h2 → 正文小节 h3，不跳级。
                  字号/字重靠 styles.css 的 .case-drawer-title h2 从容器继承，视觉不变。 */}
              <h2>{detail.item.title}</h2>
              <span className="case-drawer-tags">
                {detail.item.risk ? <Tag color={riskTone(detail.item.risk)}>{detail.item.risk}</Tag> : null}
                {detail.item.type ? <Tag>{detail.item.type}</Tag> : null}
                {detail.item.corePath ? <Tag color="purple">核心路径</Tag> : null}
              </span>
            </div>
          ) : (
            ''
          )
        }
        extra={
          detail ? (
            <div className="drawer-extra">
              <Button size="small" icon={<CopyOutlined />} onClick={() => copyCase(detail.file, detail.item)}>
                复制用例
              </Button>
              <Button size="small" icon={<FileTextOutlined />} onClick={() => openFile(detail.file.fullPath)}>
                打开源文件
              </Button>
            </div>
          ) : null
        }
      >
        {detail ? (
          <div className="case-detail">
            <div className="case-detail-meta">
              <div>
                <span className="muted">模块</span>
                <span>
                  {detail.item.kind === 'chain' ? '回归链路' : detail.item.module || '—'}
                  {detail.item.branch ? ' / ' + detail.item.branch : ''}
                </span>
              </div>
              <div>
                <span className="muted">文件</span>
                <a onClick={() => openFile(detail.file.fullPath)}>{detail.file.relPath}</a>
                <span className="muted">
                  {' · 第 ' + detail.item.line + ' 行 · 修改于 ' + fmtTime(detail.file.mtime)}
                </span>
              </div>
              {detail.item.covers.length ? (
                <div>
                  <span className="muted">覆盖规则</span>
                  <span>{detail.item.covers.join('、')}</span>
                </div>
              ) : null}
              {detail.item.chainMeta.length ? (
                <div>
                  <span className="muted">链路说明</span>
                  <span>{detail.item.chainMeta.join(' ')}</span>
                </div>
              ) : null}
            </div>

            {detail.item.pre.length ? (
              <section className="case-section">
                <h3>前置</h3>
                <ul className="case-list">
                  {detail.item.pre.map((x, i) => (
                    <li key={i} style={{ marginLeft: (x.depth - 1) * 14 }}>
                      {x.label ? <span className="case-pre-label">{x.label}：</span> : null}
                      {x.text}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            {detail.item.steps.length ? (
              <section className="case-section">
                <h3>操作</h3>
                <ol className="case-list">
                  {detail.item.steps.map((x, i) => (
                    <li key={i}>{x.text}</li>
                  ))}
                </ol>
              </section>
            ) : null}

            {detail.item.expects.length ? (
              <section className="case-section">
                <h3>
                  预期结果
                  <span className="case-expect-count muted">
                    已确认 {statusOfItem(detail.file, detail.item).checked.length} / {detail.item.expects.length}
                  </span>
                </h3>
                <ul className="case-expect-list">
                  {detail.item.expects.map((x, i) => {
                    const checked = statusOfItem(detail.file, detail.item).checked.indexOf(i) >= 0;
                    const busy = !!busyKeys[statusKeyOf(detail.file, detail.item)];
                    const text = (x.resultNo ? '结果' + x.resultNo + '：' : '') + x.text;
                    return (
                      <li
                        key={i}
                        className={'case-expect-item' + (checked ? ' is-checked' : '')}
                        style={{ marginLeft: Math.max(0, (x.depth - 1) * 14) }}
                      >
                        <Checkbox
                          className="case-expect-check"
                          checked={checked}
                          disabled={!statusReady || busy}
                          aria-label={(checked ? '取消确认：' : '确认已通过：') + text}
                          onChange={() => flipExpect(detail.file, detail.item, i)}
                        >
                          {text}
                        </Checkbox>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ) : null}

            {detail.item.assertions.length ? (
              <section className="case-section">
                <h3>三维断言迹</h3>
                <div className="assert-list">
                  {detail.item.assertions.map((a, i) => (
                    <div className="assert-row" key={i}>
                      <Tag color={a.dim === 'API' ? 'geekblue' : a.dim === 'DB' ? 'cyan' : 'purple'}>
                        {a.dim || '断言'}
                      </Tag>
                      <span>{a.text}</span>
                    </div>
                  ))}
                </div>
              </section>
            ) : null}

            {detail.item.notes.length ? (
              <section className="case-section">
                <h3>备注</h3>
                <ul className="case-list">
                  {detail.item.notes.map((x, i) => (
                    <li key={i}>{x.text}</li>
                  ))}
                </ul>
              </section>
            ) : null}

            {detail.item.checklist.length ? (
              <section className="case-section">
                <h3>检查项</h3>
                <ul className="case-list">
                  {detail.item.checklist.map((x, i) => (
                    <li key={i}>
                      <span className="case-check">{x.done ? '☑' : '☐'}</span>
                      {x.text}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            <section className="case-section">
              <h3>关联接口{caseLinks.length ? ` (${caseLinks.length})` : ''}</h3>
              {caseLinks.length ? (
                <div className="api-link-list">
                  {caseLinks.map((l: any) => {
                    const rec = apiReady ? apiMap[l.api_id] : null;
                    if (apiReady && !rec) {
                      return (
                        <div className="api-link-row" key={l.id}>
                          <span className="api-link-stale">已失效（接口记录已删除）</span>
                          <Button
                            type="text"
                            size="small"
                            icon={<CloseOutlined />}
                            title="清理"
                            aria-label="清理这条已失效的接口关联"
                            onClick={() => removeCaseLink(l)}
                          />
                        </div>
                      );
                    }
                    const m = methodOf(rec && rec.data ? String(rec.data.method || '') : '');
                    return (
                      <div
                        className="api-link-row"
                        key={l.id}
                        title="点开跳到这条接口记录"
                        onClick={() => rec && onOpenApi && onOpenApi(rec.id)}
                        /*
                          v0.73（评审报告 §3.5 U2）：这一行是可点击的 div，但没有键盘通道 ——
                          纯键盘用户看得到「关联接口」却点不进去。补 role/tabIndex/Enter/Space。
                          Space 要 preventDefault，否则会顺带把详情区滚一屏。
                        */
                        role={rec && onOpenApi ? 'button' : undefined}
                        tabIndex={rec && onOpenApi ? 0 : undefined}
                        aria-label={rec ? '打开接口记录：' + rec.title : undefined}
                        onKeyDown={(e) => {
                          if (!rec || !onOpenApi) return;
                          if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
                            e.preventDefault();
                            onOpenApi(rec.id);
                          }
                        }}
                      >
                        <Tag color={m ? m.color : 'default'} className="api-method-tag">
                          {m ? m.label : 'API'}
                        </Tag>
                        <span className="api-link-name">{rec ? rec.title : '…'}</span>
                        <span className="api-link-url muted mono">{rec ? String((rec.data || {}).url || '') : ''}</span>
                        <Button
                          type="text"
                          size="small"
                          icon={<CloseOutlined />}
                          title="取消关联"
                          aria-label={'取消与「' + (rec ? rec.title : '这条接口') + '」的关联'}
                          onClick={(e) => {
                            e.stopPropagation();
                            removeCaseLink(l);
                          }}
                        />
                        <ArrowRightOutlined className="api-link-go" />
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="link-empty muted">— 在接口记录详情里点「关联用例」就能挂上，没挂也不影响</div>
              )}
            </section>

            {!detail.item.pre.length &&
            !detail.item.steps.length &&
            !detail.item.expects.length &&
            !detail.item.assertions.length ? (
              <Empty description="这条用例没解析出结构化内容，点右上角打开源文件看原文" />
            ) : null}
          </div>
        ) : null}
      </Drawer>
    </div>
  );
}
