import React, { useEffect, useRef, useState } from 'react';
import { Button, Input, Modal, Select, Space, Tag, Tooltip } from 'antd';
import { PlusOutlined, DeleteOutlined } from '@ant-design/icons';
import { LOCATOR_MODES, previewLocatorCode } from '../../shared/locatorModes';
import api from '../api';
import SniffPanel, { type SniffBrowser, type SniffPhase, type SniffTarget } from './SniffPanel';
import AiLocatorPanel from './ai/AiLocatorPanel';
import { aiConfigVersion, subscribeAiConfigChanged } from './ai/aiCapabilityEvents';
import { elementNameIssue, elementIdentifier, isLegalIdentifier, parsePlaywrightSnippet } from '../utils/playwrightSnippet';
import { DIALOG_W } from '../dialogWidth';
import type { ChainItem } from '../utils/playwrightSnippet';

import {
  blankRow,
  initialRows,
  looksLikeXPath,
  normalizeMode,
  parseElements,
  reopenWithBrowser,
  serializeElements,
  settleSniff,
  shouldAdoptIncoming,
  type LocatorMode,
  type PageElement
} from '../features/elements/logic';

/* ============================================================================
 * 纯函数已经搬到 src/features/elements/logic.ts（评审报告 §3.6 A8 / §4.6 S6）。
 *
 * 搬走的是「不依赖 React 状态、不碰 DOM」的那一层：elements 的解析 / 序列化、
 * 实时校验的状态机、reopen 的重试判据，以及它们要用的两个类型。
 * 留在这里的是：组件本身、JSX、内联样式、定位方式的文案表，
 * 还有三个读写 localStorage 的函数（有副作用，搬走会让 logic.ts 不再好 require）。
 *
 * 下面这个 re-export 是刻意的：**对外路径不变**。
 * CodegenPage / RecordDetail / RecordForm 和 scripts/ 里的用例都按
 * `from '../components/PageElementsEditor'` 取这些符号，换路径等于一次没有收益的连锁改动。
 * 新代码请直接 import features/elements/logic.ts，别再从这里转一道。
 * ========================================================================== */
export {
  blankRow,
  dropEmptyElements,
  initialRows,
  looksLikeXPath,
  normalizeMode,
  parseElements,
  reopenWithBrowser,
  serializeElements,
  settleSniff,
  shouldAdoptIncoming
} from '../features/elements/logic';
export type { LocatorMode, PageElement } from '../features/elements/logic';

/**
 * 定位方式的显示名。
 *
 * 为什么这张表留在组件里而不是跟着纯函数搬进 logic.ts：
 * 它是**界面文案**（下拉里显示的那几个字），而 scripts/test-locator-mode.cjs
 * 有一批源码守卫直接盯着本文件里的 GROUPS 定义（顺序 CSS → getBy → 其他、十项齐全）。
 * 文案跟着逻辑一起搬走，那些守卫就失去落点了 —— 这一轮不值得为「更整齐」去动别人的测试。
 */
const MODE_LABEL: Record<string, string> = {
  css: 'CSS 选择器',
  xpath: 'XPath',
  role: 'Role（角色）',
  label: 'Label（表单标签）',
  placeholder: 'Placeholder（占位文字）',
  text: 'Text（可见文本）',
  alttext: 'AltText（图片描述）',
  title: 'Title（title 属性）',
  testid: 'TestId（data-testid）',
  raw: '原生表达式（整段代码）'
};

/**
 * 「定位方式」下拉选项（扁平版）。
 *
 * 顺序是产品硬要求：CSS 第一（老数据默认值），TestId 最后
 * （实战里前端页面写 data-testid 的太少）。
 * 这里不自己排顺序，直接跟着 LOCATOR_MODES 走，避免两处漂移。
 *
 * v0.69：界面改用下面的 LOCATOR_MODE_GROUPS（二级分组），
 * 这个扁平版保留给「按顺序遍历 / 测试断言 / 找不到分组时兜底」用。
 */
export const LOCATOR_MODE_OPTIONS: { value: LocatorMode; label: string }[] = LOCATOR_MODES.map((m) => ({
  value: m as LocatorMode,
  label: MODE_LABEL[m] || m
}));

/**
 * 「能识什么 / 不能识什么」的说明内容（v0.69）。
 *
 * 为什么放在弹窗里而不是只写 README（用户提的点子）：
 *   识别不了的时候人就卡在这个弹窗上，跑去翻文档的路径太长。
 *   做成标题旁的 ❓ 悬停提示，撞坑的当场就能看到。
 * README 里另有一份（给不打开界面也想查的人），两处内容要一起更新。
 */
const PARSE_RULES: { ok: boolean; text: string }[] = [
  { ok: true, text: '三种语言的 getBy*：getByRole / getByLabel / getByText / getByTestId …（Python 的 get_by_role 同）' },
  { ok: true, text: 'page.locator("选择器")：CSS、XPath（xpath= 前缀可省）、Playwright 的 :has-text() 伪类' },
  { ok: true, text: '链式过滤：.filter(has_text=…) / .nth(n) / .first / .last 会变成 |has-text= / |nth= / |first / |last' },
  { ok: true, text: 'Java 的 options：setName / setExact / setDisabled / setChecked / setDescription' },
  { ok: true, text: '跨行书写：括号没闭合、或下一行以 . 开头，会自动拼成一条再解析' },
  { ok: false, text: '定位值是变量：page.locator(mySelector) —— 认得出 locator，但拿不到值' },
  { ok: false, text: 'frameLocator 里的内层定位器：只认外层，内层会被当成普通行丢掉' },
  { ok: false, text: '纯动作行：page.keyboard.press() / page.waitForTimeout() / page.goto()，本来就没有定位器' },
  { ok: false, text: 'locator.all() / .count() 这类「遍历集合」的写法：只取第一个字面量选择器' },
  { ok: false, text: '拼接出来的选择器："#row-" + id、模板字符串、String.format(…) —— 静态解析看不到运行时的值' }
];

function ParseRulesTip() {
  return (
    <Tooltip
      placement="bottomLeft"
      mouseEnterDelay={0.2}
      overlayStyle={{ maxWidth: 560 }}
      title={
        <div style={{ lineHeight: 1.7, fontSize: 12 }}>
          <div style={{ marginBottom: 4, opacity: 0.9 }}>能认出来的：</div>
          {PARSE_RULES.filter((r) => r.ok).map((r, i) => (
            <div key={'ok' + i} style={{ marginBottom: 2 }}>
              ✓ {r.text}
            </div>
          ))}
          <div style={{ marginTop: 8, marginBottom: 4, opacity: 0.9 }}>认不出来的（会被列在下面让你看到）：</div>
          {PARSE_RULES.filter((r) => !r.ok).map((r, i) => (
            <div key={'no' + i} style={{ marginBottom: 2, opacity: 0.85 }}>
              ✗ {r.text}
            </div>
          ))}
          <div style={{ marginTop: 8, paddingTop: 6, borderTop: '1px solid rgba(255,255,255,0.22)', opacity: 0.85 }}>
            转换思路：遇到认不出的，把那行改写成「字面量 + 链式」就能认；
            实在复杂就把定位方式选「原生表达式」，直接存整段代码。
          </div>
        </div>
      }
    >
      <span
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: 16,
          height: 16,
          borderRadius: '50%',
          border: '1px solid var(--line-soft, #d9dced)',
          color: 'var(--text-3)',
          fontSize: 11,
          cursor: 'help',
          marginInlineStart: 6,
          verticalAlign: 'middle',
          lineHeight: 1
        }}
      >
        ?
      </span>
    </Tooltip>
  );
}

/**
 * 「定位方式」下拉的**二级分组**（v0.69）。
 *
 * 用户反馈：10 项平铺太长，滚着找很累。按「怎么定位的」分三组：
 *   1. CSS / XPath —— 写选择器
 *   2. getBy 语法 —— 按语义（角色 / 标签 / 文本…）找，Playwright 推荐的路子
 *   3. 原生表达式 —— 逃生口，整段代码直出
 *
 * 顺序也是产品要求：CSS 第一、逃生口最后。以后新增定位方式要归到某一组里，
 * 别再加第 4 个组（组越多越难扫）。
 */
export const LOCATOR_MODE_GROUPS: { label: string; options: { value: LocatorMode; label: string }[] }[] = [
  {
    label: 'CSS / XPath（写选择器）',
    options: [
      { value: 'css', label: MODE_LABEL.css },
      { value: 'xpath', label: MODE_LABEL.xpath }
    ]
  },
  {
    label: 'getBy 语法（按语义定位）',
    options: [
      { value: 'role', label: MODE_LABEL.role },
      { value: 'label', label: MODE_LABEL.label },
      { value: 'placeholder', label: MODE_LABEL.placeholder },
      { value: 'text', label: MODE_LABEL.text },
      { value: 'alttext', label: MODE_LABEL.alttext },
      { value: 'title', label: MODE_LABEL.title },
      { value: 'testid', label: MODE_LABEL.testid }
    ]
  },
  {
    label: '其他',
    options: [{ value: 'raw', label: MODE_LABEL.raw }]
  }
];

/** 每种定位方式的「定位值」填法（placeholder） */
export const LOCATOR_MODE_PLACEHOLDER: Record<LocatorMode, string> = {
  css: '#username 或 .studyList a|has-text=面向对象',
  // 提示用户别写 xpath=，生成时会自动补
  xpath: '//div[@id="x"]',
  // v0.66：把「精确匹配」的路子直接写进提示 ——
  // 「登录」vs「登录中」是最常踩的坑，光给 button:登录 会命中两个
  role: 'button:登录（角色:名称）· 加 |exact 精确匹配 · |nth=0 取第一个',
  label: '用户名（可加 |exact）',
  placeholder: '请输入密码',
  text: '提交（可加 |exact 避免「提交」「提交中」混淆）',
  alttext: 'logo',
  title: '提示文字',
  testid: 'submit',
  // v0.66 逃生口：复杂定位器（options 组合 / and / or / frameLocator）直接写代码
  raw: 'page.getByRole(AriaRole.BUTTON, new Page.GetByRoleOptions().setName("登录").setExact(true))'
};

/**
 * 定位方式的「补充说明」（显示在定位值输入框下面，只在选中时出现）。
 *
 * v0.66 新增：过滤后缀是一个「看得见才知道有」的能力，
 * 光靠 placeholder 一行放不下，这里给完整写法。
 */
export const LOCATOR_MODE_HELP: Partial<Record<LocatorMode, string>> = {
  role: '可用后缀：|exact 精确匹配 · |disabled / |checked 状态 · |description=文本 · |has-text=文本 · |nth=0 取第几个 · |first / |last',
  css: '可用后缀：|has-text=文本 · |has-not-text=文本 · |nth=0 · |first · |last（也可以直接写 :has-text("...") 伪类）',
  label: '可用后缀：|exact',
  text: '可用后缀：|exact · |nth=0 · |first · |last',
  placeholder: '可用后缀：|exact',
  alttext: '可用后缀：|exact',
  title: '可用后缀：|exact',
  raw: '整段原样生成，平台不解释也不校验。⚠ 不跨语言：Java 的 getByRole(AriaRole.BUTTON,…) 与 Python 的 get_by_role("button",…) 写法不同，切语言时要自己改。'
};

/* ============================================================
 * codegen 录制 / 解析语言（v0.55，v0.58 改口径）
 *
 * 事实前提（别误解）：
 *   · `python -m playwright codegen` 的**命令行**没有目标语言参数；
 *   · 但 Inspector 右上角的 **Target 下拉能切输出语言**（Node/Python/Java…），
 *     所以「Python 录制器只能出 Python」只在参数层面成立；
 *   · 要原生录 Java，平台优先直跑本机 Maven 缓存里的 Playwright jar
 *     （`java -cp ... com.microsoft.playwright.CLI codegen`），不依赖用户项目。
 * 这里记住用户选的语言，拉起录制器时原样告诉主进程；
 * 解析端不按语言分流 —— Java / Python / JS 的语法形态各认各的。
 *
 * 存 localStorage：不引入新依赖，也不给测试的手工 require 桩加负担。
 * ============================================================ */
/**
 * v0.59：**录制语言选择已经删掉**。
 *
 * 事实：Playwright Inspector 右上角的 Target 下拉本身就能切输出语言，
 * 而粘贴解析是「Python / Java / JS 三种写法都认」的——所以「语言」既不该由用户先选，
 * 也不该是启动器的属性。主进程会自己挑一个能用的录制器
 * （Python 录制器 → 本机 Maven 缓存里的 jar → 你的项目 → Node 版）。
 *
 * 这里只保留一个可选的**旧值读取函数**：老版本存在 localStorage 里的
 * `test-tool.codegen.lang` 不再影响任何行为，留着是给需要排查的人看的。
 */
const RECORD_LANG_KEY = 'test-tool.codegen.lang';

/** localStorage 在浏览器预览 / 单测里都可能不存在，读写一律兜底 */
function langStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch (e) {
    return null;
  }
}

/** 只读：返回老版本留下的语言偏好（可能为 ''），当前逻辑不再使用它 */
export function readLegacyRecordLang(): string {
  const s = langStorage();
  try {
    return s ? String(s.getItem(RECORD_LANG_KEY) || '') : '';
  } catch (e) {
    return '';
  }
}

/* ============================================================
 * 校验用哪个浏览器（v0.56，bugC）
 *
 * 用户的默认浏览器是 Chrome，平台却总拉 Edge —— 所以面板上加了这个选择：
 *   auto（跟随系统）/ edge / chrome，存 localStorage，下次打开还记着。
 * 后端入参是 `{ browser: 'auto'|'edge'|'chrome' }`，默认 auto；回包里
 * `browser` 是实际拉起的、`browserChosen` 是这次按哪个选择起的（auto 就写 auto）。
 *
 * 存 localStorage 而不是进设置：这个选择只影响「实时校验」，不属于全局设置，
 * 也不给测试的手工 require 桩加负担（和 codegen 语言同一个做法）。
 * ============================================================ */

/** localStorage 键（写死，别改 —— 用户升级后选择要还在） */
export const SNIFF_BROWSER_KEY = 'test-tool.sniff.browser';

/** 读用户选的浏览器；没存过 / 存了脏值一律 auto（跟随系统） */
export function readSniffBrowser(): SniffBrowser {
  const s = langStorage();
  const v = s ? String(s.getItem(SNIFF_BROWSER_KEY) || '') : '';
  return v === 'edge' || v === 'chrome' ? (v as SniffBrowser) : 'auto';
}

/** 记住用户的选择（存不进去不影响这一次校验） */
export function writeSniffBrowser(browser: SniffBrowser) {
  const s = langStorage();
  if (!s) return;
  try {
    s.setItem(SNIFF_BROWSER_KEY, browser);
  } catch (e) {
    /* ignore */
  }
}

/**
 * 定位值下方「真警告」的样式（v0.67 之后这里只剩 XPath 误判这一种）。
 *
 * 生成的代码预览和过滤后缀说明都搬进了 hover 提示 —— 它们是「想确认时才看」的信息，
 * 常驻会把表格撑高一倍。但 XPath 写错定位方式这种事必须一眼看见，所以留在这里。
 */
const XPATH_HINT_STYLE: React.CSSProperties = {
  fontSize: 11,
  lineHeight: '15px',
  marginTop: 2,
  /*
   * 走项目令牌 --warning（styles.css :root 里是 #a15c00），不用硬编码色值。
   * 之前写死的是 antd orange-7 #d46b08，注释还夸它「白底 4.6:1」——实测只有 3.56:1，
   * 小字号正文低于 WCAG AA 的 4.5:1，属于「注释写得挺好、指标其实不达标」的典型。
   * --warning 在**警告底 --warning-soft(#fffbe6) 上**是 4.99:1、纯白底是 5.19:1，两边都过。
   */
  color: 'var(--warning)'
};

/**
 * 元素名下方那行校验提示的样式（P1 修复）。
 *
 * 和 XPath 那条同样走 --warning：改名**不阻断**（生成器会自动兜底成 el1/login2，
 * 产物是能编译的），所以用警告色而不是报错红 —— 只有「根本不合法」才在输入框上标红。
 */
const NAME_HINT_STYLE: React.CSSProperties = {
  fontSize: 11,
  lineHeight: '15px',
  marginTop: 2,
  color: 'var(--warning)'
};

/** 顶部工具条（「按顺序校验」）的排版；样式内联，不动 styles.css */
const SNIFF_BAR_STYLE: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  flexWrap: 'wrap',
  marginBottom: 6
};

/**
 * 实时校验的会话状态。
 *
 * **只活在组件内存里**：不写回 elements、不 saveRecord、不改台账。
 * 关掉面板或者组件卸载（关表单）这一轮就结束 —— 这是产品口径，
 * 不要「顺手」把它持久化，否则下一轮会看到上次的残留进度。
 */
type SniffSession = {
  open: boolean;
  phase: SniffPhase;
  busy: boolean;
  /** 后端最近一次的统一返回体（面板只照它说事实） */
  resp: any;
  /** ok:false 时的 message 原文 */
  error: string;
  /** true = 「按顺序校验」这一轮 */
  seq: boolean;
  /** 当前盯着的元素 */
  target: SniffTarget | null;
  /** 顺序模式下的第几个（1 起） */
  index: number;
  total: number;
  /** 这一轮跳过的元素名（内存里，用于结束时给个交代） */
  skipped: string[];
  /** 「浏览器已切换，重新点校验生效」这类一次性提示（不落库） */
  browserNotice: string;
};

const SNIFF_IDLE: SniffSession = {
  open: false,
  phase: 'idle',
  busy: false,
  resp: null,
  error: '',
  seq: false,
  target: null,
  index: 0,
  total: 0,
  skipped: [],
  browserNotice: ''
};

type Props = {
  value: any;
  onChange: (next: string) => void;
  placeholder?: string;
  /**
   * 当前记录的页面地址（页面记录里的 url 字段）。
   * 实时校验要用它起浏览器；没传就说明调用方没接进来，面板会明说「还没有页面地址」。
   */
  pageUrl?: string;
};

/**
 * 页面元素编辑器：表格形式维护「名称 + 定位方式 + 定位值 + 说明」。
 *
 * 规划要求「在平台里**可视化**维护页面元素名称和定位器」，
 * 所以不能用 textarea 让用户手写，得是表格。
 */
export default function PageElementsEditor({ value, onChange, placeholder, pageUrl }: Props) {
  /**
   * 内部维护草稿，避免「边输边序列化」导致光标跳动。
   * 每次改动：更新草稿 + 通知上层（序列化后的字符串）。
   *
   * 坑（Bug A，会丢数据）：
   *   编辑已有记录时，elements 字段是**异步**加载的 —— 组件首次挂载时 value 还是空串。
   *   旧实现用 `useMemo(() => parseElements(value), [])` + `useState(initial)` 只取一次，
   *   于是外部值到达后表格仍是那一行空行；用户一保存，serializeElements 过滤空行 → 空串 → 库里被清空。
   *
   * 现在：惰性初始化（首帧 value 已有值就直接用）+ useEffect 在外部值变化时回填，
   * 并用 lastEmitted 忽略「自己刚发出去的那个值」的回声。
   */
  const [rows, setRows] = useState<PageElement[]>(() => initialRows(value));

  /** 当前聚焦的「定位值」行（-1 = 没聚焦）。只影响预览行显不显示 */
  const [focusRow, setFocusRow] = useState<number>(-1);

  /** 最近一次自己 commit 出去的字符串，用来识别父组件的回声 */
  const lastEmitted = useRef<string>('');

  /* ============================================================
   * 实时校验（sniff:start / sniff:highlight / sniff:reopen / sniff:stop）
   *
   * 五个通道的统一返回体：
   *   { ok, running, browser:'edge'|'chrome', url, name, mode, selector,
   *     found, total, visible, inIframe, reason:'not-found'|'in-iframe'|'shadow-dom'|'', message }
   *
   * 面板只报事实（「已在页面上高亮：xxx」「当前没找到这个元素」…），
   * 不说成功/失败 —— 判断权在人的眼睛上。
   * ============================================================ */
  const [sniff, setSniff] = useState<SniffSession>(() => SNIFF_IDLE);

  /** 校验用哪个浏览器（bugC）：初始化时读 localStorage，切换时写回 */
  const [sniffBrowser, setSniffBrowser] = useState<SniffBrowser>(() => readSniffBrowser());

  /* ============================================================
   * AI 定位建议（规划 §4 阶段 4）
   *
   * 入口「AI 定位建议」只在**能调模型**时出现：
   *   · aiConfig 回的 canCall 为 true 才渲染这个按钮，否则整块不存在
   *     （规划 §5：没配好就整个消失，不是灰按钮 —— 灰按钮只会让人反复点）；
   *   · 这一步只读配置（ai:config），不联网；关着 AI 时平台仍然一行请求都不发。
   * 候选的「命中几个」由 AiLocatorPanel 自己走 sniff:start / sniff:highlight 真跑，
   * 这个组件只负责把采纳的那一行插进草稿（不保存）。
   * ============================================================ */
  const [aiLocatorReady, setAiLocatorReady] = useState(false);
  const [aiLocatorOpen, setAiLocatorOpen] = useState(false);

  /* v1.5.1：设置页改完 AI 配置后会广播一次；这里跟着重判，
     能力被关掉时入口立刻消失、已打开的面板也一起关掉 */
  const [aiCfgVer, setAiCfgVer] = useState(0);
  useEffect(() => {
    const off = subscribeAiConfigChanged(() => setAiCfgVer(aiConfigVersion()));
    return off;
  }, []);

  useEffect(() => {
    let alive = true;
    const fn = (api as any).aiConfig;
    if (typeof fn !== 'function') return undefined;
    Promise.resolve(fn())
      .then((res: any) => {
        if (!alive) return;
        /* v1.5.0 起「元素定位建议」有自己的开关：总闸开了、这条能力也开着，入口才出现 */
        const ok = res && res.canCall === true && (() => {
          const cap = res.perCapability && res.perCapability.locators;
          return !cap || cap.enabled !== false;
        })();
        if (ok) {
          setAiLocatorReady(true);
        } else {
          /* 关了 / 没配：入口收起来，已经打开的面板也一起关掉 */
          setAiLocatorReady(false);
          setAiLocatorOpen(false);
        }
      })
      .catch(() => {
        /* 读不到配置就当没配好：不渲染入口，不报错 */
      });
    return () => {
      alive = false;
    };
  }, [aiCfgVer]);

  /**
   * 采纳一条 AI 候选：往草稿里**插一行**，其余行一个字节不动。
   *
   * 末尾如果正好是一行全新的空行（新增记录时那行占位），就地替换它，
   * 免得点一次采纳就在表格里多出一行空的；否则追加到末尾。
   * `commit` 只更新草稿 + 通知上层，**不写库** —— 保存仍走编辑器原来的「保存」。
   */
  const adoptAiLocator = (row: { name: string; mode: string; selector: string; desc: string }) => {
    const one: PageElement = {
      name: String(row.name || '').trim() || 'el1',
      mode: normalizeMode(row.mode),
      selector: String(row.selector || '').trim(),
      desc: String(row.desc || '').trim()
    };
    const next = rows.slice();
    const last = next.length - 1;
    const isBlankLast =
      last >= 0 && !String(next[last].name || '').trim() && !String(next[last].selector || '').trim() && !String(next[last].desc || '').trim();
    if (isBlankLast) next[last] = one;
    else next.push(one);
    commit(next);
  };

  /** codegen 录制小窗的状态（文本/提示都在里面，关掉即清） */
  const [codegen, setCodegen] = useState<{
    open: boolean;
    busy: boolean;
    text: string;
    msg: string;
    err: string;
    /** 后端给的可直接运行的命令（一条路都不通时用来「复制命令」） */
    command: string;
    /** 实际走通的录制器来源：python / m2-jar / maven / node（界面回显，省得用户猜） */
    route: string;
    /**
     * v0.69：这次识别里被忽略的行（原文 + 原因）。
     * 以前只说「忽略动作 1 行」，用户不知道忽略了**哪一行** ——
     * 图里那段跨行链式调用就吃过这个亏：以为全认了，其实 `.filter` 被丢了。
     */
    ignored: { text: string; reason: string }[];
    /**
     * v0.75.0：识别到但**没导入**的链式定位。
     *
     * 为什么单独一块而不是塞进 ignored：ignored 是「这行没认出来」，
     * 而链式是「认出来了但不能这么导」—— 后者需要用户做决定（raw / CSS 改写），
     * 混在忽略列表里会被当成噪音划过去。
     */
    chains: ChainItem[];
  }>({
    open: false,
    busy: false,
    text: '',
    msg: '',
    err: '',
    command: '',
    route: '',
    ignored: [],
    chains: []
  });

  /** 卸载时要不要顺手关浏览器：面板开着就说明这一轮还没收尾 */
  const sniffOpen = useRef<boolean>(false);

  /**
   * 连点闸门（bugD）：busy 是异步 state，用户点两下时两次点击可能都读到旧值，
   * 于是真的发两次 sniff:start —— 那是两个浏览器会话。ref 是同步的，先挡一次。
   */
  const sniffGate = useRef<boolean>(false);

  /** 每一轮请求的序号：过期回包（用户又点了别的 / 面板已关）直接丢掉 */
  const sniffRound = useRef<number>(0);

  useEffect(() => {
    sniffOpen.current = sniff.open;
  }, [sniff.open]);

  /** 开始一轮：占住闸门 + 拿一个序号 */
  const beginRound = (): number => {
    sniffGate.current = true;
    sniffRound.current += 1;
    return sniffRound.current;
  };

  /** 结束一轮：序号已经过期（有更新的一轮）就返回 false，调用方别再落状态 */
  const endRound = (round: number): boolean => {
    if (round !== sniffRound.current) return false;
    sniffGate.current = false;
    return true;
  };

  const patchSniff = (patch: Partial<SniffSession>) => {
    setSniff((prev) => Object.assign({}, prev, patch));
  };

  /**
   * 统一调用入口：后端契约是「永远 resolve 一个统一返回体」。
   * 万一通道不存在 / 主进程抛错，这里也折成同形状的 { ok:false, message }，
   * 面板就不会因为一个 TypeError 白屏。
   */
  const request = async (method: string, payload?: any): Promise<any> => {
    try {
      const fn = (api as any)[method];
      if (typeof fn !== 'function') return { ok: false, message: '当前环境没有 ' + method + '（浏览器预览不支持实时校验）' };
      const raw = await fn(payload);
      return raw && typeof raw === 'object' ? raw : {};
    } catch (e: any) {
      return { ok: false, message: (e && e.message) || String(e) };
    }
  };

  /** 拿回包后统一落状态（用函数式更新，免得 await 期间面板已经切到别的阶段） */
  const applyResponse = (res: any, extra?: Partial<SniffSession>) => {
    setSniff((prev) => Object.assign({}, prev, { busy: false }, extra || {}, settleSniff(res, prev.phase)));
  };

  /**
   * 「这一页的元素行」= 有名字的行（和保存口径一致：serializeElements 也是按名字过滤）。
   * 每次点击都重新算：用户可能正在改名字/加行，进度不该跟错位。
   */
  const sniffQueue = (): SniffTarget[] =>
    rows
      .map((r) => ({
        name: String(r.name || '').trim(),
        mode: normalizeMode(r.mode) as string,
        selector: String(r.selector || '').trim()
      }))
      .filter((x) => x.name);

  /**
   * 起一次校验（单行「▶ 校验」和顺序模式的每一行都走这里）。
   *
   * 连点保护（bugD）：闸门在第一行同步占住，后面的点击一律吞掉；
   * 回包回来才放开 —— 期间按钮是 loading + disabled，用户不会以为没点上。
   */
  const startAt = async (target: SniffTarget, next: Partial<SniffSession>) => {
    if (sniffGate.current) return;
    const round = beginRound();
    const url = String(pageUrl || '').trim();
    patchSniff(Object.assign({ open: true, target, busy: true, resp: null, error: '', browserNotice: '' }, next));
    if (!url) {
      sniffGate.current = false;
      patchSniff({ phase: 'idle', busy: false, error: '这条记录还没有页面地址（url），先填上再校验' });
      return;
    }
    if (!target.name) {
      sniffGate.current = false;
      patchSniff({ phase: 'idle', busy: false, error: '这一行还没有元素名称，先补上再校验' });
      return;
    }
    if (!target.selector) {
      sniffGate.current = false;
      patchSniff({ phase: 'idle', busy: false, error: '这一行还没有定位值，先补上再校验' });
      return;
    }
    patchSniff({ phase: 'starting', busy: true });
    // browser：每次启动都带上用户的选择（auto = 跟随系统），默认 auto
    const res = await request('sniffStart', {
      url,
      name: target.name,
      mode: target.mode,
      selector: target.selector,
      browser: sniffBrowser
    });
    if (!endRound(round)) return;
    applyResponse(res);
  };

  /** 单行「▶ 校验」：只校验这一行，不进入顺序模式 */
  const verifyRow = (i: number) => {
    const r = rows[i];
    if (!r) return;
    const name = String(r.name || '').trim();
    const selector = String(r.selector || '').trim();
    const q = sniffQueue();
    const at = q.findIndex((x) => x.name === name && x.selector === selector);
    startAt({ name, mode: normalizeMode(r.mode) as string, selector }, {
      seq: false,
      index: at >= 0 ? at + 1 : 1,
      total: q.length,
      skipped: []
    });
  };

  /** 顶部工具条：「按顺序校验」——从第一行开始逐行高亮 */
  const startSequence = () => {
    const q = sniffQueue();
    if (!q.length) {
      patchSniff(Object.assign({}, SNIFF_IDLE, { open: true, error: '这一页还没有填名称的元素行，没法按顺序校验' }));
      return;
    }
    startAt(q[0], { seq: true, index: 1, total: q.length, skipped: [] });
  };

  /** 下一个：高亮下一行（index 是 1 起，正好等于下一行的 0 起下标） */
  const seqNext = () => {
    const q = sniffQueue();
    if (sniff.index >= q.length) return;
    startAt(q[sniff.index], { seq: true, index: sniff.index + 1, total: q.length });
  };

  /** 重复当前：对当前这一行再发一次 highlight（不重新导航，只看它还在不在） */
  const seqRepeat = () => {
    const t = sniff.target;
    if (!t || sniffGate.current) return;
    const round = beginRound();
    patchSniff({ busy: true, error: '' });
    request('sniffHighlight', {
      name: t.name,
      mode: t.mode,
      selector: t.selector,
      browser: sniffBrowser
    }).then((res) => {
      if (!endRound(round)) return;
      applyResponse(res);
    });
  };

  /** 跳过：这一行不看，记进「已跳过」并直接高亮下一行 */
  const seqSkip = () => {
    const q = sniffQueue();
    const name = sniff.target ? sniff.target.name : '';
    const skipped = name ? sniff.skipped.concat([name]) : sniff.skipped;
    if (sniff.index >= q.length) {
      patchSniff({ skipped });
      return;
    }
    startAt(q[sniff.index], { seq: true, index: sniff.index + 1, total: q.length, skipped });
  };

  /** 停止：结束「按顺序」这一轮，浏览器不关（还留着「重新高亮 / 关闭浏览器」） */
  const seqStop = () => patchSniff({ seq: false });

  const reopenPage = async () => {
    const url = String(pageUrl || '').trim();
    if (!url) {
      patchSniff({ error: '这条记录还没有页面地址（url），没法重新打开' });
      return;
    }
    if (sniffGate.current) return;
    const round = beginRound();
    patchSniff({ busy: true, error: '' });
    // 带上浏览器选择（老 preload 的兼容在 reopenWithBrowser 里）
    const res = await reopenWithBrowser(request, url, sniffBrowser);
    if (!endRound(round)) return;
    applyResponse(res);
  };

  /**
   * 切换校验用浏览器（bugC）。
   *
   * 写 localStorage 后只影响**下一次** sniff:start / highlight / reopen ——
   * 已经起来的会话不打断（换浏览器等于换一个进程，硬切会把用户正在看的窗口关了）。
   * 会话存在时给一句「已切换，重新点校验生效」；没启动时切换不报错、不弹任何东西。
   */
  const changeSniffBrowser = (b: SniffBrowser) => {
    writeSniffBrowser(b);
    setSniffBrowser(b);
    setSniff((prev) => {
      if (!prev.open || (prev.phase !== 'ready' && prev.phase !== 'starting')) return prev;
      return Object.assign({}, prev, { browserNotice: '已切换，重新点校验生效' });
    });
  };

  /**
   * 「结束校验」按钮：**手动关掉浏览器和进程，并收起面板**。
   *
   * 和右上角 X 的区别只是明不明显（X 太小，用户找不到"怎么关掉那个浏览器"）。
   * 面板在**任何阶段**都渲染这个按钮（bugA）：未启动 / 出错 / 会话已结束时，
   * 浏览器可能还在后台跑，这是唯一的关闭入口 —— 所以这里点了就先 sniffStop 再收面板。
   * 关不掉时（stillRunning）保留面板并显示原因，别把错误一起收走。
   */
  const stopBrowser = async () => {
    // 先让正在飞的回包作废：启动中被按下时，后续 phase 不能再把面板翻回来
    sniffRound.current += 1;
    sniffGate.current = false;
    patchSniff({ busy: true, error: '' });
    const res = await request('sniffStop');
    const stillRunning = !!(res && res.ok !== false && res.running);
    if (stillRunning) {
      patchSniff({
        busy: false,
        phase: 'idle',
        seq: false,
        resp: res,
        error: String(res.message || '浏览器没有关掉，可到任务管理器结束 msedge/chrome 进程')
      });
      return;
    }
    sniffOpen.current = false;
    sniffGate.current = false;
    patchSniff(Object.assign({}, SNIFF_IDLE));
  };

  /* -------------------- Playwright codegen 录制 -------------------- */

  /** 打开录制小窗（不自动拉起，用户先看清要做什么） */
  const openCodegen = () => {
    /*
     * 这里是**整体替换**（不是 Object.assign），所以每个字段都得列出来 ——
     * v0.75.0 加 chains 时漏了这一处，导致打开弹窗后 codegen.chains 是 undefined，
     * 渲染时 `codegen.chains.length` 直接抛 TypeError，整个编辑器白屏。
     * 以后再加字段，记得这里也要加。
     */
    setCodegen({ open: true, busy: false, text: '', msg: '', err: '', command: '', route: '', ignored: [], chains: [] });
  };

  /** 拉起录制器：Python 系用配置的 Python；Java 用本机 Node 版 Playwright（主进程先探测） */
  const launchCodegen = async () => {
    const url = String(pageUrl || '').trim();
    if (!url) {
      setCodegen((s) => Object.assign({}, s, { err: '这条记录还没有页面地址（url），先填上再录制' }));
      return;
    }
    setCodegen((s) => Object.assign({}, s, { busy: true, err: '', msg: '', command: '' }));
    try {
      const fn = (api as any).sniffCodegen;
      if (typeof fn !== 'function') throw new Error('当前版本没有 sniffCodegen，请用安装版');
      // 不传 lang：主进程按「Python → 本机 jar → 你的项目 → Node」自己挑；
      // 带上 browser 偏好，让录制器也用你选的那个浏览器（--channel=chrome|msedge）
      const res = await fn({ url, browser: readSniffBrowser() });
      setCodegen((s) =>
        Object.assign({}, s, {
          busy: false,
          msg: res && res.ok ? String(res.message || '录制器已启动') : '',
          err: res && res.ok ? '' : String((res && res.message) || '拉起失败'),
          // 失败时后端可能给一条可直接跑的命令（例如 Java 录制一条路都不通）
          command: res && res.ok ? '' : String((res && res.command) || ''),
          route: res && res.ok ? String(res.via || (res.python ? 'python' : '')) : ''
        })
      );
    } catch (e: any) {
      setCodegen((s) => Object.assign({}, s, { busy: false, err: String((e && e.message) || e), command: '' }));
    }
  };

  /**
   * 把贴回来的 codegen 代码解析成元素行，追加到现有行后面。
   * 去重按「定位方式 + 定位值」：同一行重复粘贴不会翻倍。
   */
  const importSnippet = () => {
    const parsed = parsePlaywrightSnippet(codegen.text);

    /**
     * v0.75.0：链式定位单独处理 —— 不静默导入，也不静默丢弃。
     *
     * 三种情况：
     *   ① 只有链式、没有单段 → 不导入任何东西，把链式清单交给用户决定
     *   ② 单段 + 链式混合 → 单段照常导入，链式清单一起回传（批量粘贴不中断）
     *   ③ 只有单段 → 老行为不变
     */
    const chains = parsed.chains || [];

    if (!parsed.rows.length) {
      if (chains.length) {
        // 只有链式：不报错，把清单摆出来让用户选
        setCodegen((s) =>
          Object.assign({}, s, {
            err: '',
            ignored: parsed.ignored || [],
            chains,
            msg: ''
          })
        );
        return;
      }
      setCodegen((s) =>
        Object.assign({}, s, {
          err: '没从这段代码里认出定位器。录完请点录制器里的「Copy」复制完整代码再贴',
          chains: []
        })
      );
      return;
    }

    const existing = new Set(rows.filter((r) => r.name.trim()).map((r) => r.mode + '\u0000' + r.selector));
    const added = parsed.rows.filter((r) => !existing.has(r.mode + '\u0000' + r.selector));
    const next = rows
      .filter((r) => r.name.trim() || r.selector.trim())
      .concat(added.map((r) => ({ name: r.name, mode: r.mode as any, selector: r.selector, desc: r.desc })));
    commit(next.length ? next : [blankRow()]);
    /**
     * 结果反馈就写在小窗里（不新增 toast 依赖，也不自动关闭）：
     * 用户想接着贴第二段代码时不用重新打开窗口。
     */
    setCodegen((s) =>
      Object.assign({}, s, {
        text: '',
        err: '',
        // v0.69：把被忽略的行**原文**一起回传，用户才知道丢了什么
        ignored: parsed.ignored || [],
        // v0.75.0：链式清单一起回传（批量粘贴时单段照常导入，链式单独提示）
        chains,
        msg:
          '已添加 ' + added.length + ' 个元素' +
          (parsed.duplicates ? '，跳过重复 ' + parsed.duplicates + ' 个' : '') +
          (parsed.skipped ? '，忽略 ' + parsed.skipped + ' 行' : '') +
          (chains.length ? '，另有 ' + chains.length + ' 条链式定位待处理' : '') +
          '。可以继续贴，或直接关掉这个窗口。'
      })
    );
  };

  /**
   * 把一条链式定位按「原生表达式」导入（v0.75.0）。
   *
   * 为什么给这个出口：链式能生成代码、能跑，只是**不能实时校验**。
   * 用户可能就想要这份代码，不该因为校验不了就完全不给。
   */
  const importChainAsRaw = (item: ChainItem) => {
    const next = rows
      .filter((r) => r.name.trim() || r.selector.trim())
      .concat([
        {
          name: elementIdentifier(item.text, rows.length + 1),
          mode: 'raw' as any,
          selector: item.text,
          desc: 'codegen（链式，不跨语言）'
        }
      ]);
    commit(next);
    setCodegen((s) =>
      Object.assign({}, s, {
        chains: s.chains.filter((c) => c.text !== item.text),
        msg: '已按「原生表达式」导入 1 条（能生成代码，不能实时校验）'
      })
    );
  };

  /** 采纳 CSS 改写建议（v0.75.0）：这条能生成 + 能校验 */
  const importChainAsCss = (item: ChainItem) => {
    if (!item.suggestion) return;
    const next = rows
      .filter((r) => r.name.trim() || r.selector.trim())
      .concat([
        {
          name: elementIdentifier(item.suggestion.selector, rows.length + 1),
          mode: 'css' as any,
          selector: item.suggestion.selector,
          desc: 'codegen（链式改写为 CSS）'
        }
      ]);
    commit(next);
    setCodegen((s) =>
      Object.assign({}, s, {
        chains: s.chains.filter((c) => c.text !== item.text),
        msg: '已按 CSS 写法导入 1 条（能生成 + 能校验）'
      })
    );
  };

  /** 浏览器被关掉 / 应用重启后再来一次 */
  const sniffRestart = () => {
    if (!sniff.target) {
      startSequence();
      return;
    }
    startAt(sniff.target, {
      seq: sniff.seq,
      index: sniff.index || 1,
      total: sniff.total || 1,
      skipped: sniff.skipped
    });
  };

  /** 关面板 = 结束这一轮；面板没了就没有控制入口，浏览器一并关掉 */
  const closeSniff = () => {
    sniffRound.current += 1; // 正在飞的回包作废
    sniffGate.current = false;
    sniffOpen.current = false;
    patchSniff(Object.assign({}, SNIFF_IDLE));
    request('sniffStop');
  };

  // 面板开着且已就绪时定期问一次：用户把浏览器窗口关了 / 重启了应用会回 running:false，
  // 面板要切到「会话已结束，可重新开始」。
  useEffect(() => {
    if (!sniff.open || sniff.phase !== 'ready') return undefined;
    let alive = true;
    const timer = setInterval(() => {
      request('sniffStatus').then((res) => {
        if (!alive) return;
        if (res && res.ok !== false && res.running === false) {
          setSniff((prev) => (prev.phase === 'ready' ? Object.assign({}, prev, { phase: 'ended', busy: false }) : prev));
        }
      });
    }, 2500);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [sniff.open, sniff.phase]);

  // 卸载（关表单 / 关详情）也算这一轮结束，别把浏览器窗口留在那儿没人管
  useEffect(
    () => () => {
      if (!sniffOpen.current) return;
      sniffOpen.current = false;
      try {
        const fn = (api as any).sniffStop;
        if (typeof fn === 'function') Promise.resolve(fn()).catch(() => {});
      } catch (e) {
        /* 预览/测试桩里没有这个方法，忽略 */
      }
    },
    []
  );

  // 外部 value 变了（且不是自己刚发出去的那个值）才回填
  useEffect(() => {
    const incoming = String(value === undefined || value === null ? '' : value);
    if (!shouldAdoptIncoming(incoming, lastEmitted.current)) return; // 自己发的，忽略
    setRows(initialRows(incoming));
  }, [value]);

  const commit = (next: PageElement[]) => {
    setRows(next);
    const s = serializeElements(next);
    lastEmitted.current = s; // 关键：记下自己发出去的值，上面的 effect 才不会把刚输入的内容冲掉
    onChange(s);
  };

  const setRow = (i: number, key: keyof PageElement, v: any) => {
    const next = rows.slice();
    next[i] = Object.assign({}, next[i], { [key]: v });
    commit(next);
  };

  const addRow = () => commit(rows.concat([blankRow()]));

  const removeRow = (i: number) => {
    const next = rows.filter((_, idx) => idx !== i);
    commit(next.length ? next : [blankRow()]);
    // 删行后下标会错位，聚焦预览直接清掉，免得预览跑到别的行上
    setFocusRow(-1);
  };

  const filled = rows.filter((r) => r.name.trim()).length;

  /**
   * 元素名的即时校验（P1）。
   *
   * 为什么要在**输入列**就提示，而不是等生成/保存时再说：用户填「用户名输入框」时
   * 完全看不出问题，等到生成的代码里出现 `public Locator el1()` 甚至两个同名方法，
   * 已经离开这个界面了，回头也猜不到是哪一行的锅。
   *
   * 这里只提示、不改数据：名字由用户自己定，生成器负责兜底改名并回报 warnings。
   * `taken` 按行序累积，用来指出「和第几行重名」——只拿生成器那份名单的话，
   * 用户看不到行号，仍然对不上。
   */
  const nameIssues: string[] = [];
  const takenIdents: string[] = [];
  rows.forEach((r, i) => {
    nameIssues.push(elementNameIssue(r.name, i + 1, takenIdents));
    takenIdents.push(elementIdentifier(r.name, i + 1));
  });
  /** 有几个名字会走到「自动改名」这条路（输入框标红 + 底部汇总都用它） */
  const renamedCount = rows.filter((r) => {
    const s = String(r.name || '').trim();
    return !!s && !isLegalIdentifier(s);
  }).length;

  return (
    <div className="page-elements-editor">
      {/* 顶部工具条：按顺序逐行高亮（进度只在内存里） */}
      <div className="pe-sniff-bar" style={SNIFF_BAR_STYLE}>
        {/* loading + disabled：点下去就锁住，连点不会再拉起第二个浏览器（bugD） */}
        <Button className="pe-tool-btn pe-tool-btn-verify" size="small" onClick={startSequence} loading={sniff.busy} disabled={sniff.busy}>
          ▶ 按顺序校验
        </Button>
        {/*
          v0.69：按钮改名「快速识别」。
          原来叫「用 codegen 录制」，但实际用法里绝大多数是**把代码贴进去识别**，
          启动录制器反而是少数（很多人用 IDEA/PyCharm 插件或浏览器扩展录）。
          名字跟着主要用途走，否则用户会以为必须先点它拉起录制器才能用。
        */}
        <Button className="pe-tool-btn pe-tool-btn-grab" size="small" onClick={openCodegen} disabled={sniff.busy}>
          ⚡ 快速识别
        </Button>
        {/* AI 定位建议：粘一段 HTML → 2~3 条候选 → 每条都跑实时校验（canCall 为假时整块不渲染） */}
        {aiLocatorReady ? (
          <Button className="pe-tool-btn pe-tool-btn-ai" size="small" onClick={() => setAiLocatorOpen(true)}>
            AI 定位建议
          </Button>
        ) : null}
        <span style={{ fontSize: 12, color: 'var(--text-3)' }}>
          {/*
           * v0.100.3：关键词同色加粗（用户在截图里提的）。
           * 原来一整行都是同一种灰，读完还不知道哪个词对应哪个按钮；
           * 现在「校验」「识别」「AI 定位建议」各自跟按钮同色，扫一眼能对上。
           */}
          <span className="pe-hint-key pe-hint-key-verify">校验</span>：从第一行开始逐行高亮；
          <span className="pe-hint-key pe-hint-key-grab">识别</span>：粘一段定位器代码（或拉起录制器）自动入库；
          <span className="pe-hint-key pe-hint-key-ai">AI 定位建议</span>：粘一段 HTML，候选逐个校验后才给采纳
        </span>
        {String(pageUrl || '').trim() ? null : (
          <Tag color="orange" style={{ fontSize: 11 }}>
            这条记录还没填页面地址（url）
          </Tag>
        )}
      </div>

      <table className="jmx-table pe-table">
        <thead>
          <tr>
            <th style={{ width: '20%' }}>名称</th>
            <th style={{ width: 112 }}>定位方式</th>
            <th style={{ width: '26%' }}>定位值</th>
            <th>说明</th>
            {/* 行右端的「▶ 校验」；宽度压到最小，免得把说明列挤没 */}
            <th style={{ width: 42 }} />
            <th style={{ width: 30 }} />
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            const mode = normalizeMode(r.mode);
            // 编辑器里没有语言上下文，按 Java 语法预览（CodegenPage 会按当前生成目标预览）
            // v0.67：这份预览只出现在 hover 提示里，不再占行高
            const preview = previewLocatorCode(mode, r.selector, 'java');
            // 正在校验的就是这一行 → 按钮转圈；其余行只是禁用（点下去锁住，bugD）
            const verifyingThis =
              !!sniff.target &&
              sniff.target.name === String(r.name || '').trim() &&
              sniff.target.selector === String(r.selector || '').trim();
            return (
              <tr key={i}>
                <td>
                  <Input
                    size="small"
                    className="mono"
                    value={r.name}
                    placeholder="usernameInput"
                    // 不合法就直接标红（antd 的 status 只改边框色，不动布局）
                    status={!isLegalIdentifier(r.name) ? 'error' : undefined}
                    onChange={(e) => setRow(i, 'name', e.target.value)}
                  />
                  {/* 名字问题必须常驻可见：藏进 tooltip 里等于没提示（生成出来才发现就晚了） */}
                  {nameIssues[i] ? (
                    <div className="pe-el-name-hint" style={NAME_HINT_STYLE}>
                      ⚠ {nameIssues[i]}
                    </div>
                  ) : null}
                </td>
                <td>
                  <Select
                    size="small"
                    className="pe-mode-select"
                    style={{ width: '100%' }}
                    value={mode}
                    // v0.69：二级分组（CSS / XPath · getBy 语法 · 其他），10 项平铺太长
                    options={LOCATOR_MODE_GROUPS}
                    // 允许直接打字找：HTML 原生元素按标签名、XPath 按路径，输入即过滤
                    showSearch
                    optionFilterProp="label"
                    /*
                      下拉不再跟随选择框宽度：
                      这一列在表格里只有 100px 出头，分组标题和「Placeholder（占位文字）」
                      都会被截成「Placeho...」，看不出是什么。
                      也顺手放宽 search 输入框（showSearch 后框里会多一个放大镜）。
                    */
                    popupMatchSelectWidth={false}
                    dropdownStyle={{ minWidth: 230 }}
                    onChange={(v) => setRow(i, 'mode', v)}
                  />
                </td>
                <td>
                  {/*
                    v0.67：生成的代码塞进 hover 提示，不再占一行。
                    以前每行下面都挂一句「→ page.getByRole(...)」，
                    4 个元素就能把表格撑高一倍、还不齐整；它属于「想确认时才看」的信息。
                    该定位方式可用的过滤后缀（v0.66 加的）也一起收进来 ——
                    placeholder 里已经写了最常用的 |exact，细节悬停可看。
                  */}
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
                      value={r.selector}
                      placeholder={LOCATOR_MODE_PLACEHOLDER[mode]}
                      onChange={(e) => setRow(i, 'selector', e.target.value)}
                      onFocus={() => setFocusRow(i)}
                      onBlur={() => setFocusRow(-1)}
                    />
                  </Tooltip>
                  {/* 这个是真警告（写错了定位方式），必须常驻可见，不能藏进 tooltip */}
                  {mode === 'css' && looksLikeXPath(r.selector) ? (
                    <div className="pe-el-xpath-hint" style={XPATH_HINT_STYLE}>
                      ⚠ 看起来像 XPath，建议把定位方式改成 XPath
                    </div>
                  ) : null}
                </td>
                <td>
                  <Input
                    size="small"
                    value={r.desc}
                    placeholder="用户名输入框"
                    onChange={(e) => setRow(i, 'desc', e.target.value)}
                  />
                </td>
                <td style={{ textAlign: 'center', whiteSpace: 'nowrap' }}>
                  {/* 行右端的小按钮：只校验这一行（把这一行的 name / mode / selector 和页面 url 发过去） */}
                  <Button
                    type="link"
                    size="small"
                    style={{ paddingInline: 0, fontSize: 11 }}
                    loading={sniff.busy && verifyingThis}
                    disabled={sniff.busy}
                    onClick={() => verifyRow(i)}
                    title="在浏览器里高亮这一行的元素"
                  >
                    ▶ 校验
                  </Button>
                </td>
                <td style={{ textAlign: 'center' }}>
                  {/* 只有图标：title 悬停才出，键盘/触屏没有名字，读屏只能念「按钮」 */}
                  <Button
                    type="text"
                    size="small"
                    danger
                    icon={<DeleteOutlined />}
                    onClick={() => removeRow(i)}
                    aria-label={'删除第 ' + (i + 1) + ' 个元素'}
                    title="删除这行"
                  />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <Space size={8} style={{ marginTop: 6 }}>
        <Button size="small" type="link" icon={<PlusOutlined />} onClick={addRow}>
          添加元素
        </Button>
        <span className="muted" style={{ fontSize: 12 }}>
          {filled ? `${filled} 个元素` : placeholder || '至少填一个'}
        </span>
        {/* 汇总一句就够：具体哪一行有问题，行内已经标红并写明会改成什么 */}
        {renamedCount ? (
          <Tag color="orange" style={{ fontSize: 11 }}>
            {renamedCount} 个名称会被自动改名
          </Tag>
        ) : null}
        <Tag style={{ fontSize: 11 }}>优先用语义化定位（Role / Label / Text），data-testid 垫底</Tag>
      </Space>

      {/* 校验面板：只报事实，进度不落库 */}
      {sniff.open ? (
        <SniffPanel
          phase={sniff.phase}
          busy={sniff.busy}
          resp={sniff.resp}
          error={sniff.error}
          sequential={sniff.seq}
          index={sniff.index}
          total={sniff.total}
          currentName={sniff.target ? sniff.target.name : ''}
          currentModeLabel={sniff.target ? MODE_LABEL[sniff.target.mode] || sniff.target.mode : ''}
          currentSelector={sniff.target ? sniff.target.selector : ''}
          skipped={sniff.skipped}
          url={String(pageUrl || '').trim()}
          browser={sniffBrowser}
          browserNotice={sniff.browserNotice}
          onBrowserChange={changeSniffBrowser}
          onClose={closeSniff}
          onHighlight={() => {
            if (sniff.target) seqRepeat();
          }}
          onReopen={reopenPage}
          onStopBrowser={stopBrowser}
          onNext={seqNext}
          onRepeat={seqRepeat}
          onSkip={seqSkip}
          onStopSeq={seqStop}
          onRestart={sniffRestart}
        />
      ) : null}

      {/* AI 定位建议：候选的生命周期全在面板里（含浏览器会话），采纳才回到这张表格 */}
      {aiLocatorReady ? (
        <AiLocatorPanel
          open={aiLocatorOpen}
          pageUrl={String(pageUrl || '').trim()}
          browser={sniffBrowser}
          takenNames={rows.map((r) => String(r.name || '').trim()).filter(Boolean)}
          canCall={aiLocatorReady}
          onClose={() => setAiLocatorOpen(false)}
          onAdopt={adoptAiLocator}
        />
      ) : null}

      {/*
        codegen 录制：平台只负责「拉起录制器」和「把贴回来的定位器解析成行」，
        中间那段真实录制交给 Playwright 自己（它比我们做得好）。
      */}
      <Modal
        open={codegen.open}
        title={
          <span style={{ display: 'inline-flex', alignItems: 'center' }}>
            快速识别元素
            <ParseRulesTip />
          </span>
        }
        /* v1.2.0：裸数字收进 DIALOG_W 四档（720 原本就是 lg 的取值） */
        width={DIALOG_W.lg}
        onCancel={() => setCodegen((s) => Object.assign({}, s, { open: false }))}
        footer={null}
        destroyOnClose
      >
        <div style={{ fontSize: 12, color: 'var(--text-3)', lineHeight: 1.9, marginBottom: 10 }}>
          <b>最常用：</b>把定位器代码粘到下面的框里 → 「识别并添加」，
          不用先点录制器（代码可以从 codegen、IDEA/PyCharm 插件、SelectorsHub 任何地方来）
          <br />
          要在这台机器上现场录：点「启动录制器」→ 平台<b>自动挑一个能用的</b>
          （Python 录制器 → 本机 Maven 缓存里的 Playwright jar → 你的 Maven 项目 → Node 版），
          <b>Inspector 右上角的 Target 可切输出语言</b>，录完点 <b>Copy</b> 贴回来
          <br />
          <span style={{ color: 'var(--text-2)' }}>
            只识别定位器，动作（click / fill / press…）会被忽略；Python、Java、JS 三种写法都认，不用事先声明语言。
            中文名称会先落成 el1/el2，你改个名字即可。
          </span>
        </div>

        <div style={{ fontSize: 12, color: 'var(--text-3)', marginBottom: 8 }}>
          平台不会自动安装、也不会联网下载；一条路都起不来时会告诉你差什么，并给出可直接跑的命令。
        </div>

        {codegen.err ? (
          <div style={{ marginBottom: 10 }}>
            <Tag color="red" style={{ fontSize: 11 }}>
              失败
            </Tag>
            <span style={{ fontSize: 12, whiteSpace: 'pre-wrap', lineHeight: 1.7 }}>{codegen.err}</span>
          </div>
        ) : null}
        {/*
          v0.57：Java 录制装不了时后端会给一条可直接跑的命令（command），
          这里给个「复制命令」——比让用户从一大段说明里挑命令靠谱。
        */}
        {codegen.command ? (
          <div
            style={{
              marginBottom: 10,
              padding: '8px 10px',
              background: 'var(--bg-subtle, #f6f7fb)',
              border: '1px solid var(--line-soft, #e8eaf2)',
              borderRadius: 6,
              display: 'flex',
              alignItems: 'center',
              gap: 8
            }}
          >
            <code style={{ flex: 1, minWidth: 0, fontSize: 12, wordBreak: 'break-all', fontFamily: 'Consolas, Monaco, monospace' }}>
              {codegen.command}
            </code>
            <Button
              size="small"
              onClick={() => {
                try {
                  navigator.clipboard.writeText(codegen.command);
                } catch (e) {
                  /* 剪贴板不可用就算了，命令就在上面，可以手选 */
                }
              }}
            >
              复制命令
            </Button>
          </div>
        ) : null}
        {codegen.msg ? (
          <div style={{ marginBottom: 10, fontSize: 12, color: 'var(--text-2)' }}>
            {codegen.route ? (
              <Tag color="green" style={{ fontSize: 11, marginInlineEnd: 6 }}>
                {{ 'm2-jar': '本机 jar', maven: '你的 Maven 项目', node: 'Node 版', python: 'Python' }[codegen.route] || codegen.route}
              </Tag>
            ) : null}
            {codegen.msg}
            {/*
              v0.69：把被忽略的行**原文贴出来**。
              原来只说「忽略动作 N 行」，用户没法判断自己那段代码到底哪儿没认出来 ——
              实测过：跨行链式调用里 `.filter(...)` 被丢了，界面只报「忽略 1 行」，
              用户以为识别成功，结果入库的元素少了过滤条件（比不识别更危险）。
            */}
            {codegen.ignored.length ? (
              <div
                style={{
                  marginTop: 8,
                  padding: '8px 10px',
                  background: 'var(--bg-subtle, #f6f7fb)',
                  border: '1px solid var(--line-soft, #e8eaf2)',
                  borderRadius: 6,
                  lineHeight: 1.7
                }}
              >
                <div style={{ color: 'var(--text-2)', marginBottom: 4 }}>这些行没认出来（不影响上面已添加的）：</div>
                {codegen.ignored.map((ig, k) => (
                  <div key={k} style={{ display: 'flex', gap: 6, alignItems: 'baseline', marginTop: 2 }}>
                    <code
                      style={{
                        fontFamily: 'Consolas, Monaco, monospace',
                        fontSize: 11.5,
                        color: 'var(--text-2)',
                        wordBreak: 'break-all',
                        flex: '0 1 auto'
                      }}
                    >
                      {ig.text}
                    </code>
                    <span style={{ color: 'var(--text-3)', fontSize: 11, flex: '0 0 auto' }}>—— {ig.reason}</span>
                  </div>
                ))}
                <div style={{ color: 'var(--text-3)', fontSize: 11, marginTop: 6 }}>
                  点标题旁的 <b>?</b> 看「能认什么、不能认什么」的完整说明。
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        {/*
          v0.75.0：链式定位单独一块。
          为什么不塞进上面的「没认出来」：那些是「认不出」，这些是「认出来了但不能这么导」——
          后者要用户做决定（raw / CSS 改写），混在忽略列表里会被当成噪音划过去。
        */}
        {(codegen.chains || []).length ? (
          <div
            style={{
              marginBottom: 10,
              padding: '10px 12px',
              background: 'var(--warn-bg, #fffbe6)',
              border: '1px solid var(--warn-line, #ffe58f)',
              borderRadius: 6,
              fontSize: 12,
              lineHeight: 1.8
            }}
          >
            <div style={{ fontWeight: 600, marginBottom: 4 }}>
              ⚠ 识别到 {(codegen.chains || []).length} 条链式定位，没有自动导入
            </div>
            <div style={{ color: 'var(--text-2)', marginBottom: 8 }}>
              链式定位（<code>.locator(...).filter(...).getByRole(...)</code>）能生成代码，
              但<b>没法做实时校验</b> —— 校验只能跑浏览器里的 DOM 查询，跑不了 Playwright 的
              filter / getByRole。硬导进去还会丢掉父级条件，定位到错元素。
            </div>

            {(codegen.chains || []).map((c, k) => (
              <div
                key={k}
                style={{
                  marginTop: 8,
                  padding: '8px 10px',
                  background: 'var(--surface, #fff)',
                  border: '1px solid var(--line-soft, #e8eaf2)',
                  borderRadius: 6
                }}
              >
                <code
                  style={{
                    fontFamily: 'Consolas, Monaco, monospace',
                    fontSize: 11.5,
                    color: 'var(--text-2)',
                    wordBreak: 'break-all',
                    display: 'block',
                    marginBottom: 6
                  }}
                >
                  {c.text}
                </code>

                {c.suggestion ? (
                  <>
                    <div style={{ marginBottom: 4 }}>
                      建议改写成（<b>能生成 + 能校验</b>）：
                    </div>
                    <code
                      style={{
                        fontFamily: 'Consolas, Monaco, monospace',
                        fontSize: 11.5,
                        color: 'var(--primary)',
                        wordBreak: 'break-all',
                        display: 'block',
                        marginBottom: 4
                      }}
                    >
                      {c.suggestion.selector}
                    </code>
                    {c.suggestion.note ? (
                      <div style={{ color: 'var(--text-3)', fontSize: 11, marginBottom: 6 }}>
                        ⚠ {c.suggestion.note}
                      </div>
                    ) : null}
                    <Space size={6} wrap>
                      <Button size="small" type="primary" onClick={() => importChainAsCss(c)}>
                        用这条导入
                      </Button>
                      <Button size="small" onClick={() => importChainAsRaw(c)}>
                        还是用原生表达式
                      </Button>
                    </Space>
                  </>
                ) : (
                  <>
                    <div style={{ color: 'var(--text-3)', fontSize: 11, marginBottom: 6 }}>
                      没法改写成 CSS：{c.reason}
                    </div>
                    <Button size="small" onClick={() => importChainAsRaw(c)}>
                      按原生表达式导入（不能校验）
                    </Button>
                  </>
                )}
              </div>
            ))}
          </div>
        ) : null}

        <Space style={{ marginBottom: 10 }} wrap>
          <Button size="small" type="primary" loading={codegen.busy} onClick={launchCodegen} disabled={!String(pageUrl || '').trim()}>
            启动录制器
          </Button>
          <span style={{ fontSize: 12, color: 'var(--text-3)' }}>
            {String(pageUrl || '').trim() ? '目标：' + String(pageUrl).trim() : '这条记录还没填页面地址（url）'}
          </span>
        </Space>

        <Input.TextArea
          rows={10}
          value={codegen.text}
          onChange={(ev) => setCodegen((s) => Object.assign({}, s, { text: ev.target.value, err: '' }))}
          placeholder={
            '把 codegen 复制的代码贴在这里，Python / Java / JS 都行，例如：\n' +
            'page.get_by_role("button", name="登 录").click()\n' +
            'page.getByRole(AriaRole.BUTTON, new Page.GetByRoleOptions().setName("登录")).click();'
          }
          style={{ fontFamily: 'Consolas, Monaco, monospace', fontSize: 12 }}
        />

        <div style={{ marginTop: 10, textAlign: 'right' }}>
          <Space>
            <Button size="small" onClick={() => setCodegen((s) => Object.assign({}, s, { text: '' }))} disabled={!codegen.text}>
              清空
            </Button>
            <Button size="small" type="primary" onClick={importSnippet} disabled={!codegen.text.trim()}>
              识别并添加
            </Button>
          </Space>
        </div>
      </Modal>
    </div>
  );
}
