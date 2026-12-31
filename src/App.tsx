import React, { useEffect, useMemo, useRef, useState } from 'react';
import { App as AntApp, ConfigProvider } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import api from './api';
import Sidebar from './components/Sidebar';
import LockScreen, { type UnlockResult } from './components/LockScreen';
import ErrorBoundary from './components/feedback/ErrorBoundary';
import WeatherLayer from './components/WeatherLayer';
import TipBarHost from './components/TipBar';
import QuickPalette from './components/QuickPalette';
import { setTipPrefs } from './tip';
import CollectionPage from './components/CollectionPage';
import StateEmpty from './components/states/StateEmpty';
import BootLoading from './components/states/BootLoading';
import JsonTool from './pages/JsonTool';
import DataTool from './pages/DataTool';
import Toolbox from './pages/Toolbox';
import CodeRunnerPage from './pages/CodeRunnerPage';

import ReportPage from './pages/ReportPage';
import ConfigPage from './pages/ConfigPage';



import { getTheme } from '../shared/themes';
import { buildThemeConfig } from './theme';
import CasePage from './pages/CasePage';

import KnowledgePage from './pages/KnowledgePage';
import NotesPage from './pages/NotesPage';
import TrashPage from './pages/TrashPage';
import TodoBoardPage from './pages/TodoBoardPage';
import { COLLECTIONS, TOOLS } from '../shared/collections';

/* ============================================================================
 * 路由模型（评审报告 §3.6 A7 / §4.6 S4 / S1）
 *
 * 改造前：route 是 any，渲染是一串 `{route.type === 'x' ? <Page/> : null}`，
 * 于是有三个后遗症：
 *   1) 键名写错（type 拼错、tool key 拼错）→ 所有分支都不命中 → 主内容区纯空白，
 *      用户看着一个空壳，控制台里也什么都没有；
 *   2) 互跳参数直接挂在 route 上（openId / openCase / logFor），每个字段还得自带一个
 *      onOpenedRecord / onOpenedCase / onLoggedRun 回调去手工清理 —— 三段重复逻辑；
 *   3) 新增页面只能靠人记得「侧栏加了，App 分支别忘」，忘了就是 (1) 的空白。
 *
 * 现在：Route 是判别联合（type 是字面量）+ 一处 switch + 兜底 <PageMissing>；
 * 互跳参数收进 route.focus，清空只在 consumeFocus 一处发生。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 加东西的时候该往哪加（照着三步走，别再长出第四份实现）：
 *
 *   1) 加一个页面
 *      a. 往 Route 联合里加一个 type 成员；
 *      b. 在 renderPage 的 switch 里加 case —— 漏了会编译报错（default 分支的
 *         `const unreachable: never = route` 就是干这个的）；
 *      c. 如果它是「工具页」：还要往 TOOL_KEYS 和 toolPages 各加一条
 *         （Record<ToolKey, ...> 少一条 tsc 直接报错），并在
 *         shared/collections.js 的 TOOLS 里加一项（侧栏才会出现）；
 *         两者不同步会被下面的 ROUTE_GAPS 抓到，界面上直接告诉你。
 *      d. 如果它是「集合页」：只改 shared/collections.js，CollectionPage 是通用的，
 *         这里不用动（collection 分支按 key 查 conf，查不到会走 PageMissing）。
 *
 *   2) 加一个「页面互跳，且目标页要打开某条数据」
 *      a. 往下面的 Focus 联合里加一个 kind（带唯一定位信息）；
 *      b. 在 AppBody 里把它映射成目标页**现有的** props（目标页签名不动）；
 *      c. 消费成功的回调统一调 consumeFocus(kind) —— 别自己 setRoute 去删字段。
 *
 *   3) 加一个「一次性交接」，但不需要出现在路由历史里（比如带一组表单预填值）
 *      用 src/features/handoff/createSlot.ts 造槽位：跳转前 set，目标页挂载时 take。
 *      别再手写一份「模块级变量 + 自己判断过期」。
 * ========================================================================== */

/**
 * 一次性交接载荷：跟着 route 走，被消费后立刻清空。
 *
 * 为什么带上 collection：CollectionPage 是**通用**的（哪个集合都渲染同一个组件），
 * 光有 record id 的话，用户从「接口记录」跳到「网站管理」时，
 * 那份 focus 会被另一个集合的页面拿去用（找不到就当没有，但白跑一次 effect）。
 * 带上目标集合，App 只在 route.key 对得上时才把它交给页面。
 */
/* Route / Focus 的唯一事实源在 ./route（页面也要 import，放在这里会循环依赖） */
import type { Route, Focus } from './route';

/*
 * v0.98.0：5 个重页面改成按需加载（React.lazy + 动态 import）。
 *
 * 挑这几个的依据是构建产物的真实体积：JmxPage 45KB / SettingsPage 38 / ScriptGenPage 34 /
 * CodegenPage 26 / CodeScanPage 24。它们都不是首屏落点，拆出去首屏少解析上百 KB。
 *
 * 为什么不拆 CollectionPage（38KB）：它是默认落点（资产组第一个），拆了只是多一次往返。
 *
 * 能这么做的前提是 v0.97.0 把页面从 file:// 换到了 app:// —— file:// 下 import() 会被 CORS 挡。
 */
const CodegenPage = React.lazy(() => import('./pages/CodegenPage'));
const CodeScanPage = React.lazy(() => import('./pages/CodeScanPage'));
const ScriptGenPage = React.lazy(() => import('./pages/ScriptGenPage'));
const SettingsPage = React.lazy(() => import('./pages/SettingsPage'));
const JmxPage = React.lazy(() => import('./pages/JmxPage'));
export type { Route, Focus };

/** 首页 = 侧栏第一个集合（不写死 'sites'：集合顺序是 COLLECTIONS 说了算） */
const HOME_KEY = (COLLECTIONS[0] && COLLECTIONS[0].key) || 'sites';

/**
 * 工具页 key 的封闭清单 —— 必须与 shared/collections.js 的 TOOLS 一一对应。
 *
 * 为什么不直接从 TOOLS 推导：那份是 .js，导出的 key 类型是 string，
 * 类型系统推不出「有哪些工具」，也就挡不住「加了一个工具页却忘了写分支」。
 * 所以这里手写一份字面量联合，再用下面的 ROUTE_GAPS 在运行期和 TOOLS 双向对账：
 *   漏写 TOOL_KEYS  → ROUTE_GAPS 报「侧栏有、App 没有落点」；
 *   漏写 toolPages  → Record<ToolKey, ...> 编译报错。
 */
const TOOL_KEYS = [
  'codegen',
  'runner',
  'codescan',
  'scriptgen',
  'report',
  'config',
  'data',
  'json',
  'toolbox'
] as const;

type ToolKey = (typeof TOOL_KEYS)[number];

/**
 * 路由落点对账（S4 要求的「能真的挡住」那条断言）。
 *
 * 跑在模块加载时，只做数组比对（十几个 key），成本可以忽略，所以不设 DEV 开关：
 * 打包脚本把 NODE_ENV 固定成 production，用 DEV 判断等于让这条断言永远不执行。
 * 结果同时做两件事：console.error 留痕 + 顶部红条给用户/开发者看见（见 AppBody）。
 */
const ROUTE_GAPS: string[] = (() => {
  const gaps: string[] = [];
  const declaredTools: string[] = ((TOOLS as any[]) || []).map((t: any) => String((t && t.key) || ''));
  const appTools: string[] = TOOL_KEYS.slice();

  for (const k of declaredTools) {
    if (!k) gaps.push('shared/collections.js 的 TOOLS 里有一条没有 key（侧栏会渲染出一个点不动的项）');
    else if (appTools.indexOf(k) < 0) gaps.push('工具「' + k + '」在侧栏里有，但 App.tsx 的 toolPages 没有落点');
  }
  for (const k of appTools) {
    if (declaredTools.indexOf(k) < 0) gaps.push('App.tsx 的 TOOL_KEYS 里的「' + k + '」在 shared/collections.js 的 TOOLS 里不存在');
  }

  const seen: Record<string, boolean> = {};
  for (const c of (COLLECTIONS as any[]) || []) {
    const k = String((c && c.key) || '');
    if (!k) {
      gaps.push('shared/collections.js 的 COLLECTIONS 里有一条没有 key（侧栏点了会空白）');
      continue;
    }
    if (seen[k]) gaps.push('集合 key 重复：' + k);
    seen[k] = true;
  }
  return gaps;
})();

if (ROUTE_GAPS.length && typeof console !== 'undefined' && console.error) {
  console.error('[route] 路由落点缺失，请补 App.tsx 的分支：\n  ' + ROUTE_GAPS.join('\n  '));
}

/**
 * 未知页面兜底（A7：键名写错 = 主内容区空白）。
 *
 * 用 StateEmpty 的 failed 形态而不是自己画一个空盒子：
 * 目的是让用户**看得懂发生了什么、并且有下一步**，跟前几轮修「空态必须给出口」是同一套语言。
 */
function PageMissing({ what, onHome }: { what: string; onHome: () => void }) {
  return (
    <StateEmpty
      size="page"
      kind="failed"
      title={'未知页面：' + what}
      desc="这个入口可能已经改名或删掉了。从侧栏重新进一次就好；如果侧栏里点了也还是这一页，说明路由表少了一条分支（见 src/App.tsx 顶部的三步说明）。"
      action={{ label: '回到首页', onClick: onHome }}
    />
  );
}

/**
 * 应用皮肤：注入主题色 CSS 变量，并返回当前主题色给 antd token 用。
 *
 * 全部走 CSS 变量，不改 CSS 文件：
 *   --primary       填充色（按钮底、色块，固定配白字）
 *   --primary-text  文字色（链接、选中的导航项、强调文字）
 *   --primary-soft  浅底色（选中项背景、标签底）
 *
 * 返回值是「同一个数据源」：CSS 变量和 antd token（见 buildThemeConfig）
 * 必须用同一份颜色，否则自己写的 div 和 antd 组件会各变各的。
 *
 * 背景图 / 背景蒙版 / 面板透明度 / 文字深浅三档已经下线：
 * 页面回到纯色底，文字对比度靠 token 保证，不再需要在运行时
 * 打阴影、改 --text、改 --muted 去补救。
 */
function useSkin(settings: any) {
  const theme = getTheme(settings && settings.themeColor);
  React.useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty('--primary', theme.primary);
    root.style.setProperty('--primary-text', theme.primaryText);
    root.style.setProperty('--primary-soft', theme.soft);
  }, [theme.primary, theme.primaryText, theme.soft]);
  // 切主题时 getTheme 返回的是 THEMES 里的同一个对象，引用稳定；
  // useMemo 依赖放三档颜色，等于「主题变了才算」。
  return theme;
}

/**
 * 应用根节点：只负责「主题色 → antd 主题」这一层。
 *
 * ConfigProvider / AntApp 为什么放在这里而不在 main.tsx：
 *   主题色只有本组件拿得到（boot.settings.themeColor）。放入口就只能读一份
 *   静态常量，切主题后 antd 组件永远停在紫色（本次修的 bug 就是这么来的）。
 *   挪进来之后 CSS 变量和 antd token 用的是同一份颜色，单一数据源。
 *   页面主体交给 AppBody，它的状态和渲染逻辑完全不用知道主题层的存在。
 *
 * v0.90.0 起这里不再有 MessageBridge：全局 toast 已经改走右下角的 TipBar
 * （src/msg.ts → src/tip.ts），antd 的 message 实例没有调用方了，
 * 留着那条接线只会让人以为「toast 还是 antd 弹的」。
 */
export default function App() {
  const [boot, setBoot] = useState<any>(null);
  // 应用皮肤（只主题色）：CSS 变量 + antd token 都从这一个返回值取色
  const skin = useSkin(boot && boot.settings);
  /**
   * 提示偏好（设置 → 外观 → 提示）：停留时长（秒）→ 毫秒，以及倒计时条开关。
   *
   * 为什么要在这里喂一次，而不是让 TipBar 自己去读设置：
   *   tip.ts 是模块级纯数据 store，拿不到组件树里的 boot；页面调的 showTip()
   *   在「没指定时长」时要用用户设置的值，只能在启动/变更时推给它。
   * 为什么放在 App 而不是 SettingsPage：设置页卸载之后提示还在弹，
   *   偏好得跟着这个进程活着 —— 跟皮肤注入 --primary 是同一类活。
   * boot.settings 会在设置保存后由 onChanged 重新拉一遍（api.init），所以这里也就是「变更后同步」。
   */
  const tipSeconds = boot && boot.settings ? Number(boot.settings.tipDurationSeconds) : 0;
  const tipShowBar = !(boot && boot.settings && boot.settings.tipShowBar === false);
  useEffect(() => {
    // 0 / NaN 交给 normalizeTipPrefs 回落默认 8 秒，这里不重复判一遍
    setTipPrefs({ durationMs: tipSeconds > 0 ? tipSeconds * 1000 : 0, showBar: tipShowBar });
  }, [tipSeconds, tipShowBar]);
  /**
   * antd 主题：跟着主题色现算。
   *
   * 依赖只有主题色两档 —— 主题没变时 ConfigProvider 拿到的是同一个对象，
   * antd 不会重复生成样式；切换时才重算，Button / Select / DatePicker /
   * Table 选中行会一起变色。
   */
  const antdTheme = useMemo(
    () => buildThemeConfig(skin.primary, skin.primaryText),
    [skin.primary, skin.primaryText]
  );

  return (
    <ConfigProvider locale={zhCN} theme={antdTheme}>
      <AntApp>
        <AppBody boot={boot} setBoot={setBoot} skin={skin} />
      </AntApp>
    </ConfigProvider>
  );
}

/** 页面主体：加载中 / 启动失败 / 锁屏 / 正常四态 + 路由、计数、闲置锁定 */
function AppBody({
  boot,
  setBoot,
  skin
}: {
  boot: any;
  setBoot: (v: any) => void;
  /** 当前皮肤（useSkin 的返回值）。天气特效的樱花瓣要掺主题色，所以得往下传一层 */
  skin: { primary: string };
}) {
  const [locked, setLocked] = useState(true);
  /** 启动失败的原始错误（给 StateEmpty 的 detail 用；boot.error 同时也会置上） */
  const [bootError, setBootError] = useState('');
  const [route, setRoute] = useState<Route>({ type: 'collection', key: HOME_KEY });
  const [counts, setCounts] = useState<Record<string, number>>({});
  /** 回收站角标：单独取，不进 counts（counts 的 key 就是集合 key） */
  const [trashCount, setTrashCount] = useState(0);
  const lastActive = useRef(Date.now());
  /** .main 的滚动容器（切页要归零，见下面的 useEffect） */
  const mainRef = useRef<HTMLElement | null>(null);

  /**
   * 切页把 .main 的滚动位置归零（v0.81.1）。
   *
   * 起因是用户截图：在压测脚本页滚到中间 → 切到「网站管理」，
   * 顶部那条环境胶囊被整个推出可视区，页头按钮也被切掉一截。
   *
   * 根因：`.main` 对非集合页是滚动容器（overflow-y:auto），对集合页是 overflow:hidden
   * 而由内层 .pg-body 滚 —— 两种页面共用一个 .main 元素，切页时 React 换了内容
   * 却没人去动 scrollTop，于是旧页的滚动量沿用到了新页。
   * overflow:hidden 也不阻止 scrollTop 生效（脚本设的值照样跳），所以集合页会整块上移。
   */
  useEffect(() => {
    const el = mainRef.current;
    if (el) el.scrollTop = 0;
  }, [route]);

  useEffect(() => {
    loadBoot();
  }, []);

  /**
   * 读一次启动信息（锁没锁、设置、版本号）。
   *
   * v0.82.6：从 useEffect 里提出来，是为了让「启动失败」那一屏能重试 ——
   * 改造前失败只有一个红字「启动失败：xxx」，没有按钮、没有排查线索，
   * 用户唯一能做的是关掉重开。现在至少给一次「重试」，失败原因也可以展开看。
   */
  function loadBoot() {
    setBootError('');
    api
      .init()
      .then((info: any) => {
        setBoot(info);
        setLocked(!!info.locked);
      })
      .catch((e: any) => {
        // 两个都写：boot 供「启动失败」那一屏渲染，bootError 供 StateEmpty 的 detail 用
        const msg = (e && e.message) || String(e);
        setBoot({ error: msg });
        setBootError(msg);
      });
  }

  const refreshCounts = () => {
    api
      .counts()
      .then(setCounts)
      .catch(() => {});
    // 回收站条数单独取：counts 的每个 key 都对应一个集合，混进去会把
    // 「清除数据后所有集合都为空」这类判断搞乱
    const trashCountFn = (api as any).trashCount;
    if (typeof trashCountFn === 'function') {
      trashCountFn()
        .then((n: number) => setTrashCount(Number(n) || 0))
        .catch(() => {});
    }
  };

  useEffect(() => {
    if (boot && !locked) refreshCounts();
  }, [boot, locked, route]);

  /**
   * v1.23.0：待办到期提醒 —— 主进程的系统通知被点击后发 'todos:open'，这里跳到需求待办看板。
   * 锁定状态下也保持订阅：路由先记下，解锁后直接落在待办看板（通知里只有条数，不含待办内容）。
   */
  useEffect(() => {
    const subscribe = (api as any).onOpenTodos;
    if (typeof subscribe !== 'function') return;
    const off = subscribe(() => setRoute({ type: 'todos' }));
    return typeof off === 'function' ? off : undefined;
  }, []);

  // 表单控件（input / textarea）会吞掉滚轮事件，指针停在输入框上时整页滚不动。
// 控件自己没有滚动余量时，把滚轮转给主滚动区。
  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t) return;
      const tag = t.tagName;
      if (tag !== 'INPUT' && tag !== 'TEXTAREA') return;
      const el = t as HTMLInputElement;
      if (el.scrollHeight > el.clientHeight + 1) return; // 控件自己能滚就不抢
      const main = document.querySelector('.main') as HTMLElement | null;
      if (!main || main.scrollHeight <= main.clientHeight) return;
      main.scrollTop += e.deltaY;
      e.preventDefault();
    };
    document.addEventListener('wheel', onWheel, { passive: false });
    return () => document.removeEventListener('wheel', onWheel);
  }, []);

  // 闲置自动锁定
  useEffect(() => {
    if (!boot || !boot.settings) return;
    const minutes = Number(boot.settings.autoLockMinutes || 0);
    if (!minutes) return;
    const bump = () => {
      lastActive.current = Date.now();
    };
    const events = ['mousemove', 'mousedown', 'keydown', 'wheel'];
    events.forEach((name) => window.addEventListener(name, bump, { passive: true }));
    const timer = setInterval(() => {
      if (!boot.settings.hasPin) return;
      if (Date.now() - lastActive.current > minutes * 60000) {
        api.lock().then(() => setLocked(true));
      }
    }, 15000);
    return () => {
      events.forEach((name) => window.removeEventListener(name, bump));
      clearInterval(timer);
    };
  }, [boot]);

  /**
   * 解锁：**把后端回包原样透传**给锁屏页。
   *
   * 为什么不再压成 boolean：主进程已经分好了
   *   PIN_WRONG  → { remaining }        还能试几次
   *   PIN_LOCKED → { retryAfterMs }     还要等多少毫秒
   * 压成 true/false 之后，锁屏页只能一律说「密码不对」，
   * 用户看不到剩余次数、也看不到倒计时，只能瞎试到越锁越久。
   * IPC 抛错也在这里收口（不往外抛未处理拒绝），换成同样形状的失败回包。
   */
  const onUnlock = async (pin: string): Promise<UnlockResult> => {
    try {
      const res = await api.unlock(pin);
      if (res && res.ok) {
        setLocked(false);
        lastActive.current = Date.now();
      }
      return res || { ok: false, code: 'NO_RESULT', message: '主进程没有回包，重开一次程序试试' };
    } catch (e: any) {
      return { ok: false, code: 'IPC_FAIL', message: '解锁失败：' + (e && e.message ? e.message : e) };
    }
  };

  const doLock = async () => {
    await api.lock();
    setLocked(true);
  };

  const goHome = () => setRoute({ type: 'collection', key: HOME_KEY });

  /* ---------------- 互跳：写入 focus ---------------- */

  /**
   * 用例抽屉里点接口 → 跳到「接口记录」并把那条记录打开。
   *
   * 为什么目标集合写死 'apis' / 'runs'：跳转的语义就是「去看接口」「去记一次执行」，
   * 目标集合是这两个动作的一部分，不是可配置项。集合页本身是通用的，
   * 这里写死只是说明「这次跳转去哪」，不会绑死 CollectionPage 的行为。
   */
  const openApiRecord = (apiId: string) => {
    if (!apiId) return;
    setRoute({ type: 'collection', key: 'apis', focus: { kind: 'record', collection: 'apis', id: apiId } });
  };

  /** 变更影响面里点用例 → 跳到「测试用例」并把那条用例打开（软键：文件 + 标题） */
  const openCaseRecord = (filePath: string, caseTitle: string) => {
    if (!filePath || !caseTitle) return;
    setRoute({ type: 'cases', focus: { kind: 'case', filePath, caseTitle } });
  };

  /** 接口详情里点「记一笔」→ 跳到「测试执行」并预填好接口和环境 */
  const logRunForApi = (record: any) => {
    if (!record || !record.id) return;
    setRoute({
      type: 'collection',
      key: 'runs',
      focus: {
        kind: 'logRun',
        collection: 'runs',
        payload: {
          apiRef: record.id,
          name: record.title ? record.title + ' · ' : '',
          env: (record.data && record.data.env) || 'test',
          ranAt: Date.now()
        }
      }
    });
  };

  /**
   * 消费 route.focus —— **全仓唯一的清空点**（S1 要求：别再让每个字段自带清理回调）。
   *
   * CollectionPage / CasePage 的 props 名保持不变（它们是别人的文件、调用方也多），
   * 这里做适配层：把 focus 拆成它们现在吃的 openRecordId / openCase / logFor，
   * 它们消费成功后回调到这一个函数 —— focus 被摘掉，effect 依赖变化，不会二次触发。
   *
   * 为什么只清 kind 对得上的：万一两次跳转的 focus 叠在一起（A 页写下、目标页还没挂载
   * 用户又点了一次），清的必须是「刚被消费的那一种」，不能把另一种顺手删掉。
   */
  const consumeFocus = (kind: Focus['kind']) => {
    setRoute((r) =>
      r.focus && r.focus.kind === kind ? ({ ...r, focus: undefined } as Route) : r
    );
  };

  if (!boot) {
    /*
      冷启动加载态（v0.82.6）：不再是一个裸 <Spin />。
      与 index.html 的启动骨架屏同一套视觉，让「骨架屏淡出 → React 接手」看不出接缝
      （改造前是「有品牌的骨架屏 → 白底一个转圈」，中间那一跳像程序重开了一遍）。
    */
    return <BootLoading />;
  }

  if (boot.error) {
    /*
      启动失败态（v0.82.6）：从「一行红字」改成与全站一致的三态组件 ——
      说明发生了什么、给一次重试、把原始错误收进可展开的「详情」。
      用 StateEmpty 的 failed 形态而不是自己画，是因为这一屏在语言上要和
      各页的「读失败」保持同一套（标题说原因、按钮给出路、详情给排查线索）。
    */
    return (
      <div className="boot-failed">
        <StateEmpty
          size="page"
          kind="failed"
          title="启动失败"
          desc="没读到本地数据目录。可能是数据目录被占用、权限不足，或者上一次退出时文件没写完。点「重试」再看一次；仍然不行的话，检查「设置 → 数据与备份」里的目录是否还存在。"
          detail={bootError || boot.error}
          action={{ label: '重试', onClick: loadBoot }}
        />
      </div>
    );
  }

  if (locked) {
    return <LockScreen hasPin={!!boot.settings.hasPin} onUnlock={onUnlock} />;
  }

  const conf = route.type === 'collection' ? COLLECTIONS.find((c: any) => c.key === route.key) || null : null;

  /**
   * 路由标识，给 ErrorBoundary 当 key 用。
   * collection / tool 必须带上具体 key：否则在「接口记录」崩了之后切到「SQL 片段」，
   * key 没变化，兜底状态不会重置，用户会以为整个工具都坏了。
   */
  const routeKey =
    route.type === 'collection' || route.type === 'tool' ? route.type + ':' + route.key : route.type;

  /* ---------------- focus → 目标页现有 props 的适配层 ---------------- */

  const focus = route.focus || null;
  /**
   * 只有「目标集合 == 当前渲染的集合」时才把 id / logFor 交给 CollectionPage。
   * 否则用户切到别的集合页时，上一个集合留下的 focus 会让它白跑一次 effect。
   */
  const focusRecordId =
    conf && focus && focus.kind === 'record' && focus.collection === conf.key ? focus.id : undefined;
  const focusCase = route.type === 'cases' && focus && focus.kind === 'case' ? focus : null;
  const focusLogRun =
    conf && focus && focus.kind === 'logRun' && focus.collection === conf.key ? focus.payload : undefined;

  /**
   * 工具页落点表：Record<ToolKey, ...> 是**编译期**护栏 ——
   * TOOL_KEYS 里加了 key 却忘了在这里加页面，tsc 直接报「缺少属性」。
   * 运行期再兜一层：TOOLS 里出现表外的 key（比如别人只改了 collections.js），
   * 会走到 PageMissing，而不是一片空白。
   */
  const toolPages: Record<ToolKey, () => React.ReactNode> = {
    // F7：这些页面要么本来就有 onNavigate，要么本轮由页面自己声明 onNavigate?: (route:any)=>void，
    // App 只负责把 setRoute 递进去 —— 页面之间不再需要「自己拼一份跳转逻辑」。
    codegen: () => <CodegenPage onNavigate={setRoute} />,
    runner: () => <CodeRunnerPage />,
    codescan: () => <CodeScanPage onNavigate={setRoute} />,
    scriptgen: () => <ScriptGenPage onNavigate={setRoute} />,
    report: () => <ReportPage onNavigate={setRoute} />,
    // version 一路从 app:init 递下来：生成物文件头里的「由 X 生成」就是 package.json 那个号，
    // 不让页面自己写死（以前 ConfigPage 写死 '0.74.0'，漂了六个版本没人发现）
    config: () => <ConfigPage version={boot && boot.version} />,
    data: () => <DataTool onNavigate={setRoute} />,
    json: () => <JsonTool />,
    toolbox: () => <Toolbox onNavigate={setRoute} />
  };

  /**
   * 主内容区的唯一渲染入口：一处 switch + 全覆盖分支 + default 兜底。
   *
   * ⚠ F11 已知现状（本轮**未做**）：
   *   这里一次只渲染一个页面，切页 = 卸载旧页面，回来时它的 useEffect 会重跑、
   *   数据全部重取（JmxPage 会重扫整个目录，CollectionPage 会重拉列表）。
   *   想根治得做 keep-alive，至少两条路：
   *     a. 渲染进程缓存：把 records:list / jmx:scan 的结果按 key 存进一个模块级
   *        cache（带 at 时间戳 + 失效入口），页面挂载时先用缓存渲染再后台刷新；
   *     b. 真 keep-alive：把访问过的页面都保留在树上，用 display:none 隐藏，
   *        路由只切可见性。
   *   两条路都要动 CollectionPage / JmxPage 的加载逻辑（判断「这次是刷新还是首屏」），
   *   而这两份文件这一轮属于别人，所以只把现状和做法记在这里，不在这轮改。
   */
  /**
 * lazy 页面的加载占位。
 *
 * 故意做得极简：一个标题条 + 三行内容块，和真实页面骨架同色系。
 * 不用 spinner、不用文案 —— 加载只要几十毫秒，动画反而制造"卡住了"的错觉。
 */
function PageSkeleton() {
  return (
    <div className="page-skeleton" aria-busy="true" aria-live="polite">
      <div className="page-skeleton-bar" style={{ width: '38%' }} />
      <div className="page-skeleton-bar" style={{ width: '82%' }} />
      <div className="page-skeleton-bar" style={{ width: '74%' }} />
      <div className="page-skeleton-bar" style={{ width: '60%' }} />
    </div>
  );
}

const renderPage = (): React.ReactNode => {
    switch (route.type) {
      case 'collection': {
        // 需求待办（v1.21.0）：集合 todos 不走通用表格，统一落到看板页（快捷窗 / 旧跳转按 collection 来也一样）
        if (route.key === 'todos') return <TodoBoardPage onCounts={refreshCounts} settings={boot && boot.settings} />;
        if (!conf) return <PageMissing what={'集合「' + route.key + '」'} onHome={goHome} />;
        return (
          <CollectionPage
            key={conf.key}
            conf={conf}
            onCounts={refreshCounts}
            /* 适配层：目标页签名不动，focus 在这里拆成它原有的 props */
            openRecordId={focusRecordId}
            onOpenedRecord={() => consumeFocus('record')}
            onOpenCase={openCaseRecord}
            onLogRun={logRunForApi}
            logFor={focusLogRun}
            onLoggedRun={() => consumeFocus('logRun')}
            /* 互跳：测试执行列表的「关联报告」→ 报告分析（目录走 features/allure/handoff） */
            onNavigate={setRoute}
            /*
             * ⚠ 这里有两个**必须由 CollectionPage 继续往下透传到 RecordDetail** 的 props
             *   （S2 / S3，评审 §2 C2、§4.6）：
             *     onOpenCase={onOpenCase}   接口详情里「关联用例」的那几行要能点开（→ CasePage）
             *     onNavigate={onNavigate}   接口详情里的「用这条接口生成代码」要能切页（→ codegen）
             *   这两个入口的**行为**全在 RecordDetail 里（它自己写 features/codegen/handoff
             *   的交接槽），App 这边只提供「往哪跳」。
             *   两个 prop 都是可选的：CollectionPage 不传，RecordDetail 就退化成
             *   「不可点的纯文本 / 不渲染按钮」——不会出现点了没反应的死入口。
             */
          />
        );
      }

      case 'cases':
        return (
          <CasePage
            onOpenApi={openApiRecord}
            /* 适配层：CasePage 只认 {filePath, caseTitle}，多余的 kind 字段它不看 */
            openCase={focusCase}
            onOpenedCase={() => consumeFocus('case')}
          />
        );

      /* 互跳：压测脚本页「基于这个重新生成」→ 脚本生成页（交接参数走 features/jmx/handoff） */
      case 'jmx':
        return <JmxPage onNavigate={setRoute} />;

      case 'kb':
        return <KnowledgePage />;

      case 'notes':
        return <NotesPage />;

      /* 需求待办看板（v1.21.0）：四列看板，数据落集合 todos */
      case 'todos':
        return <TodoBoardPage onCounts={refreshCounts} settings={boot && boot.settings} />;

      /* 回收站：常规列表看不到的已删除记录在这里恢复 / 彻底删除 */
      case 'trash':
        return <TrashPage onChanged={refreshCounts} />;

      case 'tool': {
        const page = toolPages[route.key as ToolKey];
        // 侧栏新加了工具但这里没落点：给明确的提示，而不是空白
        if (!page) return <PageMissing what={'工具「' + route.key + '」'} onHome={goHome} />;
        return page();
      }

      case 'settings':
        return (
          <SettingsPage
            boot={boot}
            onChanged={() =>
              api.init().then((info: any) => {
                setBoot(info);
                setCounts({});
                refreshCounts();
              })
            }
          />
        );

      default: {
        /**
         * 编译期断言（S4）：Route 联合被上面全部 case 覆盖时，这里的 route 是 never。
         * 以后往 Route 里加了成员却忘了加 case，这行赋值会先报错 ——
         * 而不是等到用户点进去看见一片空白。
         */
        const unreachable: never = route;
        void unreachable;
        return <PageMissing what={String((route as any) && (route as any).type)} onHome={goHome} />;
      }
    }
  };

  return (
    <div className="app">
      {/*
        背景天气特效（v0.79.0）：挂载在最外层，压在所有页面之上、antd 弹窗之下。
        跟着 settings.weatherFx 走（设置 → 外观 → 背景特效），默认关闭 ——
        装完软件不该突然满屏飘雪，得用户自己点开。
      */}
      <WeatherLayer
        kind={boot && boot.settings ? boot.settings.weatherFx : 'none'}
        /* 密度（v0.88.0）：设置 → 外观里的滑杆，30~200，缺省 100 = 老观感 */
        density={boot && boot.settings ? (boot.settings as any).weatherFxDensity : 100}
        primary={skin.primary}
      />
      {/*
        通用提示条（src/tip.ts + src/components/TipBar.tsx）：全应用挂一次。
        position: fixed + z-index 1050（压过 Modal / Drawer / antd message），位于右下角、
        并让开底部 26px 的状态栏（见 styles.css 的 .tip-stack）。
        v0.90.0 起全局 toast 也走这里，所以它是**全站唯一的提示出口**。
        挂在 .app 里的理由是「跟页面同一棵 React 树」—— 主题变量、错误边界都在，
        但它自己不吃布局（fixed 脱离文档流），所以放这儿不会挤动侧栏。
      */}
      <TipBarHost />
      {/*
        全局快捷窗（v1.16.0）：托盘「快速搜索」/ Ctrl+Alt+K → 主进程发 palette:open → 这里弹浮层。
        只挂在这个 return 里：上面的 !boot / boot.error / locked 三个分支都不会渲染它，
        所以锁屏页期间浮层根本不存在（主进程 locked 时也不会发事件，两边各一道保险）。
      */}
      <QuickPalette onNavigate={setRoute} onLock={doLock} />
      <Sidebar
        route={route}
        onNavigate={setRoute}
        counts={counts}
        onLock={doLock}
        trashCount={trashCount}
        /* 版本号：app:init 的 boot.version（= package.json 的 version），侧栏品牌块第二行用它 */
        version={boot && boot.version}
      />
      {/*
        shell 接线：只有集合页走 PageShell（.main 不再滚动，.pg-body 是唯一滚动区）。
        其他页面继续用 .main 自身滚动，CSS 里按 .main--collection 作用域区分。
      */}
      <main ref={mainRef} className={'main' + (conf ? ' main--collection' : '')}>
        {/*
          全局「当前环境」切换器 v0.91.0 已经搬进侧栏底部（Sidebar 里的 EnvSwitcher），
          这个位置原来渲染的就是那个组件，现在整组删掉。
          删掉页头这一份是本次改版的重点之一：
          环境是全局动作，跟「当前是哪一页」无关，挂在页面上方既吃高度又误导；
          更要紧的是**不许两处真源** —— 两处都写着 currentSiteId 时，
          总有一处会在某次刷新后显示旧值，用户会开始不信这个控件。
        */}
        {/*
          路由表对账失败时给一条可见的提示：console.error 只有开发者看得到，
          而「加了个工具页没加分支」恰恰是使用者会先撞上的（点开一片空白）。
        */}
        {ROUTE_GAPS.length ? (
          <div
            style={{
              /* 必须压掉 min-height：styles.css 有 `.main > div { min-height: 100% }`
                 （为了列表页的表格 sticky 表头），照默认写这条横幅会撑满整屏 */
              minHeight: 0,
              margin: '8px 12px',
              padding: '8px 12px',
              border: '1px solid #e5534b',
              borderRadius: 8,
              background: '#fdeceb',
              color: '#a52820',
              fontSize: 12,
              lineHeight: 1.7
            }}
            role="alert"
          >
            <b>路由表对不上（{ROUTE_GAPS.length} 处）</b>
            <div>{ROUTE_GAPS.join('；')}</div>
          </div>
        ) : null}
        {/*
          路由级兜底：只包主内容区，侧栏留在外面 —— 一个页面 render 抛错只换掉这一块，
          导航还能用。key 用 routeKey，切换路由时边界整体重建、兜底状态清空，
          用户切走再切回来自动恢复，不必重启。
        */}
        {/*
       * v0.98.0：lazy 页面挂起时要有 fallback，否则整块内容消失。
       * 用**骨架块**而不是 spinner：chunk 只有几十 KB，加载通常在 100ms 内，
       * 转圈闪一下比静态块更烦人。
       *
       * 顺序很重要：Suspense 在 ErrorBoundary **里面** ——
       * chunk 加载失败（404 / 网络）要能被错误边界接住并显示，而不是静默白屏。
       */}
      <ErrorBoundary key={routeKey} scope={routeKey}>
        <React.Suspense fallback={<PageSkeleton />}>{renderPage()}</React.Suspense>
      </ErrorBoundary>
      </main>
    </div>
  );
}
