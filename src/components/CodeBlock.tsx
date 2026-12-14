import React, { useCallback, useMemo, useState } from 'react';
import { Button } from 'antd';
import { CopyOutlined } from '@ant-design/icons';
import api from '../api';
import { toast } from '../msg';
import { highlight, detectLang, normalizeLang, countLines, limitTokens } from '../../shared/codeHighlight.js';
import { lintCode } from '../../shared/codeLint.js';

/**
 * 统一的代码展示组件（全站代码块都走这一个）。
 *
 * ============================================================
 * 为什么要统一
 * ============================================================
 * 之前每个页面各写各的：代码生成是 `.codegen-code`、脚本生成是 `.scriptgen-code`、
 * 模板抽屉是 `.tpl-code`（还写死了深色底）、JSON 预览是裸 `<pre className="mono">`。
 * 结果是「同一个东西在四个地方长得不一样」，而且除了模板抽屉都没有行号。
 *
 * ============================================================
 * 结构：行号槽 + 一段**带真换行**的代码文本
 * ============================================================
 * 没有做成「一行一个 <div>」，因为那样拖选复制会丢空行：
 *   实测「aaa / 空行 / ccc」三个块 div 复制出来是 "aaa\r\nccc"，
 *   空行被浏览器吞掉 —— 粘回 IDE 就是一段被合起来的代码。
 * 现在的结构是：
 *   .code-block-inner
 *     ├─ .code-block-gutter（1..N，user-select:none，横向滚动时 sticky 贴左）
 *     └─ .code-block-code  （token span + 源码里的真实 \n）
 * 空行就是两个连续的 \n，复制/粘贴天然无损；行号槽不进选区，
 * 复制出来的只有代码本身。（行高两列一致，所以行号与代码严格对齐；
 * 代码列 `white-space: pre` 不折行，一行源码 = 一行视觉行。）
 *
 * ============================================================
 * 几条不能丢的行为（改之前先看）
 * ============================================================
 * 1. **主题跟随**：颜色只取 styles.css 的 CSS 变量（--panel / --bg-subtle / --line-soft /
 *    --text / --muted / --text-3 / --primary-text）。5 套主题换的是 accent 色，
 *    所以这里绝不能写死背景色（原来 `.tpl-code` 的 #1e2233 就是反例：切主题、
 *    切到浅色界面里都是一块黑，跟周围不搭）。
 * 2. **超长折叠**：超过 COLLAPSE_AT 行先只渲染前面一段（顺带把 DOM 节点数压住），
 *    点「展开全部」才全渲染；但「复制」始终复制**完整**源码，不是折叠后的。
 * 3. **空内容不抛错**：`code` 为空时显示占位文案，而不是渲染一个空框。
 *
 * ============================================================
 * 可选的「生成代码体检」（阶段 1，传 lint / marks 才生效）
 * ============================================================
 * 不传这两个 prop 时，渲染路径和输出 markup 与加这个能力之前**逐字节一致**
 * （scripts 里对 CodeBlock 的源码断言也守着「代码列仍是真换行、不是一行一个 div」），
 * 所以 ReportPage / 模板抽屉 / JSON 视图这些调用方一个都不用改。
 *
 * 传了以后多两样东西，都是在「不进选区」的列里画：
 *   · 行号右边一列标记（图标 + 严重/警告/提醒 + 左侧色条），行号本身也跟着变色；
 *   · 代码块底部一条常驻汇总：「N 处问题（严重 X / 警告 Y / 提醒 Z）」，可展开看全，
 *     点某条的「第 N 行」会滚到那一行并闪一下。
 * 一个字符都不改：复制拿到的仍是 `code` 原文。
 *
 * 性能：高亮在 useMemo 里做，只依赖 code / lang。
 *
 * 性能：高亮在 useMemo 里做，只依赖 code / lang。50~60 KB 的 jmx 实测 ~8ms
 * （见 scripts/test-code-highlight.cjs 的性能用例）。
 */

/** 超过这么多行先折叠（避免一次往 DOM 里塞几万个 span） */
const COLLAPSE_AT = 400;

/**
 * 按「能看多少行」折叠的默认下限：小于这个数就别折了
 * （折成 3 行 2 行没有意义，只会让人多点一次）。
 */
const MIN_COLLAPSE_AT = 4;

/** 语言徽标文案（认不出来的不显示徽标） */
const LANG_LABEL: Record<string, string> = {
  java: 'Java',
  groovy: 'Groovy',
  python: 'Python',
  json: 'JSON',
  xml: 'XML',
  sql: 'SQL',
  bash: 'Shell',
  powershell: 'PowerShell',
  plain: '纯文本'
};

type Token = { type: string; text: string };

/* ============================================================
 * 生成代码体检（阶段 1）：行内标记 + 底部汇总
 * ============================================================
 * 形状与 shared/codeLint.js 的返回值逐字一致（那个文件由另一条线维护，
 * 这里只消费，不改它的判定）：line 是 1 基行号，0 表示「不对应某一行」。
 *
 * 三条界不能越：
 *   1. **只提示，不改代码**：一个字符都不动，复制拿到的还是原样源码；
 *      所以标记全部画在「不进选区」的列里（.code-block-lint-col 与 .code-block-gutter 同一条规矩）。
 *   2. **没有问题时整条不渲染**：不许出现「0 处问题」的绿条占地方。
 *   3. **常驻、不是 toast**：汇总要照着改，会自己消失的容器不行。
 */
export type CodeLintIssue = {
  ruleId: string;
  severity: 'high' | 'mid' | 'low' | string;
  /** 1 基行号；0 = 整段（不对应某一行） */
  line: number;
  message: string;
  hint?: string;
};

/**
 * 三档的视觉口径。
 *
 * 为什么不是「同一套色只调深浅」：危险/警告/提醒是三种不同的处置意图，
 * 只靠深浅区分的话，色弱和坏显示器上三档会长一个样。
 * 所以每档都同时在**四个维度**上分开：图标形状、中文字、颜色、左边框线型。
 */
const SEVERITY_META: Record<string, { label: string; icon: string; rank: number }> = {
  high: { label: '严重', icon: '✕', rank: 0 },
  mid: { label: '警告', icon: '▲', rank: 1 },
  low: { label: '提醒', icon: '●', rank: 2 }
};

/** 认不出来的 severity 一律当「提醒」——宁可少吓人，也不假装它是严重的 */
function severityOf(issue: CodeLintIssue): string {
  return issue && SEVERITY_META[issue.severity] ? String(issue.severity) : 'low';
}

/**
 * token 流 → 每行一段 token 流。
 *
 * 只有「要画行内标记」时走这条路；不画标记时代码列仍是原来那一段带真换行的文本
 * （见文件头「不做一行一个 div」的说明）。
 * 这里切出来的仍然是 inline <span>，「行与行之间」是真实写进 DOM 的 \n，
 * 所以拖选复制出来的内容和不切之前逐字节一致，空行也不会被吞。
 */
function splitByLine(tokens: Token[]): Token[][] {
  const lines: Token[][] = [[]];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const parts = String(tok.text == null ? '' : tok.text).split('\n');
    for (let j = 0; j < parts.length; j += 1) {
      if (j > 0) lines.push([]);
      if (parts[j]) lines[lines.length - 1].push({ type: tok.type, text: parts[j] });
    }
  }
  return lines;
}

export type CodeBlockProps = {
  /** 源码（原样展示，不做 trim —— 缩进是代码的一部分） */
  code: string;
  /** 语言：java / python / json / xml / sql / bash / powershell / groovy / plain；省略则自动识别 */
  lang?: string;
  /** 显示行号（默认 true） */
  showLineNumbers?: boolean;
  /** 代码区最大高度（px 或 CSS 值；传 'none' 表示跟着父容器撑满） */
  maxHeight?: number | string;
  /**
   * 超过这么多行就先只渲染前面一段（默认 400 行）。
   *
   * 为什么需要这个开关：详情页（v1.3.3）为了「右侧只留一条滚动条」把代码区的
   * `maxHeight` 关掉了 —— 一关，几十行的 JSON 就整段铺开，原来那种「只露一截、
   * 其余点开再看」的手感没了（用户 2026-12-14 反馈）。
   * 所以把折叠从「按高度截」换成「按行数折」：不产生内部滚动条，也照样有收起/展开。
   * 传 0 / 负数 / 非数字 → 回落到默认 400（反向：传超小值时按 MIN_COLLAPSE_AT 兜底）。
   */
  collapseAt?: number;
  /** 显示「复制」按钮（默认 true；页面已有复制按钮时传 false，别出两个） */
  copyable?: boolean;
  /** 头部标题（传了才显示头栏；不传时头栏只放语言徽标 / 复制） */
  title?: string;
  /** 额外类名（页面里用来让代码块撑满面板） */
  className?: string;
  /** 空内容占位文案 */
  emptyText?: string;
  /**
   * 生成代码体检：打开后由本组件自己调 lintCode(lang, code, lintCtx)。
   * 只认 java / python（别的语言 lintCode 自己返回空数组），所以打开它不会在
   * XML / SQL / JSON 预览上冒出任何东西。
   */
  lint?: boolean;
  /**
   * 体检需要的上下文（`{ steps, pomMode, pageName }`，可缺）。
   * **有 steps 才会跑「步数对不上」那条**——它是十条里价值最高的一条，
   * 但只有真正喂给生成器的那个数组才算数：别在预览区删了代码却传旧 steps，
   * 那样会报出「我改完了它还骂我」。
   */
  lintCtx?: { steps?: any[]; pomMode?: string; frameCount?: number; pageName?: string };
  /**
   * 已经算好的命中行（外部给了就不再自己跑 lint）。
   * 用在「体检对象不是当前这段代码」的场景，比如脚本生成页：真正该体检的是
   * 嵌进 jmx 里的附加 JSR223 代码，行号由页面映射回 jmx 预览的真实行号。
   */
  marks?: CodeLintIssue[];
};

/** token → React 节点；plain 直接出文本，少一层 span */
function renderTokens(tokens: Token[]): React.ReactNode {
  return tokens.map((t, i) =>
    t.type === 'plain' ? (
      <React.Fragment key={i}>{t.text}</React.Fragment>
    ) : (
      <span key={i} className={'code-block-tok is-' + t.type}>
        {t.text}
      </span>
    )
  );
}

export default function CodeBlock({
  code,
  lang,
  showLineNumbers = true,
  maxHeight,
  collapseAt,
  copyable = true,
  title,
  className,
  emptyText,
  lint = false,
  lintCtx,
  marks
}: CodeBlockProps) {
  const text = code == null ? '' : String(code);
  const [expanded, setExpanded] = useState(false);

  /**
   * 折叠阈值：默认 400 行；传了 collapseAt 就用它（< MIN_COLLAPSE_AT 时抬到下限）。
   * 一切都按「行数」算，不碰 maxHeight —— 两者职责分开：
   * maxHeight 管「滚动容器有多高」，collapseAt 管「先渲染多少行」。
   */
  const limit = useMemo(() => {
    const n = Number(collapseAt);
    if (!isFinite(n) || n <= 0) return COLLAPSE_AT;
    return Math.max(MIN_COLLAPSE_AT, Math.floor(n));
  }, [collapseAt]);

  // 语言：没传就自动识别；识别不出来（plain）就不显示徽标
  const langKey = useMemo(() => {
    const key = normalizeLang(lang);
    return key === 'auto' ? detectLang(text) : key;
  }, [lang, text]);

  const tokens = useMemo(() => highlight(text, langKey), [text, langKey]);
  const totalLines = useMemo(() => countLines(tokens), [tokens]);

  // 源码变了（切生成目标 / 重新生成）就回到折叠态，别把「上一次展开过」记到新内容上
  React.useEffect(() => {
    setExpanded(false);
  }, [text]);

  const collapsed = !expanded && totalLines > limit;
  const shownTokens = useMemo(
    () => (collapsed ? limitTokens(tokens, limit) : tokens),
    [collapsed, tokens, limit]
  );
  const shownLines = collapsed ? limit : totalLines;

  /* ---------------- 体检：命中行 + 汇总 ---------------- */

  /**
   * 命中项。外部给了 marks 就用外部的（脚本生成页那边是映射好的行号），
   * 否则 lint=true 时自己跑一遍 lintCode。
   *
   * 依赖是**拆开的字段**而不是 lintCtx 这个对象：页面上写 `lintCtx={{steps, pomMode}}`
   * 每次渲染都是新对象，直接依赖它等于每帧重算一遍体检。
   */
  const ctxSteps = lintCtx ? lintCtx.steps : undefined;
  const ctxPomMode = lintCtx ? lintCtx.pomMode : undefined;
  const ctxPageName = lintCtx ? lintCtx.pageName : undefined;
  const issues = useMemo<CodeLintIssue[]>(() => {
    if (Array.isArray(marks)) return marks;
    if (!lint || !text) return [];
    // 只认 java / python：xml / sql / json 这些没有对应的体检规则，
    // 与其让 lintCode 空转，不如在门口就拦掉（它那边同样返回空，双保险）
    if (langKey !== 'java' && langKey !== 'python') return [];
    try {
      const res: any = (lintCode as any)(langKey, text, {
        steps: ctxSteps,
        pomMode: ctxPomMode,
        pageName: ctxPageName
      });
      return Array.isArray(res) ? (res as CodeLintIssue[]) : [];
    } catch (e) {
      // 体检是「锦上添花」：它自己崩了不该让代码看不见
      return [];
    }
  }, [marks, lint, text, langKey, ctxSteps, ctxPomMode, ctxPageName]);

  /** 行号 → 这一行最重的那条（同一行多条只画一个标记，全部明细在汇总里） */
  const lineMarks = useMemo(() => {
    const map: Record<number, CodeLintIssue> = {};
    for (let i = 0; i < issues.length; i += 1) {
      const it = issues[i];
      const n = it ? Number(it.line) : 0;
      if (!n || !isFinite(n) || n < 1) continue;
      const old = map[n];
      if (!old || SEVERITY_META[severityOf(it)].rank < SEVERITY_META[severityOf(old)].rank) map[n] = it;
    }
    return map;
  }, [issues]);

  const hasMarks = issues.length > 0;

  /** 每档的条数（汇总那一句就是这三项） */
  const counts = useMemo(() => {
    const c: Record<string, number> = { high: 0, mid: 0, low: 0 };
    for (let i = 0; i < issues.length; i += 1) c[severityOf(issues[i])] += 1;
    return c;
  }, [issues]);

  // 汇总默认展开的阈值：一两条直接摊开（省一次点击），多了先只给一行数字
  const [listOpen, setListOpen] = useState<boolean | null>(null);
  const listShown = listOpen === null ? issues.length <= 3 : listOpen;

  const bodyRef = React.useRef<HTMLDivElement | null>(null);
  /** 正在闪的行：line + token（同一个行号连点两次也要再闪一下，所以带令牌） */
  const [flash, setFlash] = useState<{ line: number; token: number } | null>(null);
  const flashSeq = React.useRef(0);

  React.useEffect(() => {
    if (!flash) return undefined;
    const body = bodyRef.current;
    if (!body) return undefined;
    try {
      const el = body.querySelector('[data-line="' + flash.line + '"]') as HTMLElement | null;
      // 滚到这一行（浏览器与 jsdom 都可能有/没有这个方法，探一下再调）
      if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center' });
    } catch (e) {
      // 滚不动不算错，高亮照样给
    }
    const timer = setTimeout(() => setFlash(null), 1600);
    return () => clearTimeout(timer);
  }, [flash]);

  const jumpTo = useCallback(
    (line: number) => {
      const n = Number(line);
      if (!n || n < 1) return;
      // 目标行在折叠区之外（超过 COLLAPSE_AT）就先展开：
      // setExpanded 与 setFlash 会合成同一次提交，所以上面那个 effect 跑到时
      // 目标行已经在 DOM 里了，不用 RAF 再等一帧
      if (n > shownLines) setExpanded(true);
      flashSeq.current += 1;
      setFlash({ line: n, token: flashSeq.current });
    },
    [shownLines]
  );

  const copy = useCallback(async () => {
    if (!text) {
      toast('这里没有可复制的内容', 'warning');
      return;
    }
    try {
      // 走现有剪贴板通道（Electron 主进程，secret=false 表示不进密码库那种加密轨）
      await api.copy(text, false);
      toast('已复制');
    } catch (e: any) {
      toast('复制失败：' + (e && e.message ? e.message : e), 'error');
    }
  }, [text]);

  const label = LANG_LABEL[langKey] || '';
  const showBar = !!title || copyable;
  const bodyStyle = maxHeight === undefined ? undefined : { maxHeight };
  const cls = 'code-block is-hl' + (className ? ' ' + className : '');

  // 行号：一次算好，避免每行渲染时再算
  const gutter = useMemo(() => {
    if (!showLineNumbers) return null;
    const nums: React.ReactNode[] = new Array(shownLines);
    for (let i = 0; i < shownLines; i += 1) {
      nums[i] = (
        <div className="code-block-ln" key={i}>
          {i + 1}
        </div>
      );
    }
    return (
      <div className="code-block-gutter" aria-hidden="true">
        {nums}
      </div>
    );
  }, [showLineNumbers, shownLines]);

  /** 有标记时按行切开（切出来的仍是 inline span + 真 \n，复制无损） */
  const markedLines = useMemo(() => (hasMarks ? splitByLine(shownTokens) : null), [hasMarks, shownTokens]);

  /** 带标记的行号槽：命中行的行号变色加粗（其余与不带标记时一致） */
  const markedGutter = useMemo(() => {
    if (!showLineNumbers) return null;
    const nums: React.ReactNode[] = new Array(shownLines);
    for (let i = 0; i < shownLines; i += 1) {
      const it = lineMarks[i + 1];
      nums[i] = (
        <div className={'code-block-ln' + (it ? ' is-lint is-' + severityOf(it) : '')} key={i}>
          {i + 1}
        </div>
      );
    }
    return (
      <div className="code-block-gutter" aria-hidden="true">
        {nums}
      </div>
    );
  }, [showLineNumbers, shownLines, lineMarks]);

  /**
   * 标记列：每行一格，命中的那格画「图标 + 中文档位」+ 左侧色条。
   *
   * 为什么不把档位文字直接写在代码行尾：代码列是 `white-space: pre`，
   * 写进去就会被复制带走（等于改了代码）；而且长行会把标签顶到屏幕外。
   * 这一列和行号槽同一条规矩 —— 不进选区、只做提示。
   */
  const lintCol = useMemo(() => {
    const cells: React.ReactNode[] = new Array(shownLines);
    for (let i = 0; i < shownLines; i += 1) {
      const it = lineMarks[i + 1];
      if (!it) {
        cells[i] = <div className="code-lint-cell" key={i} />;
        continue;
      }
      const key = severityOf(it);
      const meta = SEVERITY_META[key];
      const tip =
        '第 ' +
        (i + 1) +
        ' 行 · ' +
        meta.label +
        '：' +
        String(it.message || '') +
        (it.hint ? '\n怎么改：' + it.hint : '');
      cells[i] = (
        <div className={'code-lint-cell is-' + key} key={i} title={tip}>
          <span className="code-lint-cell-icon">{meta.icon}</span>
          {meta.label}
        </div>
      );
    }
    return (
      <div className="code-block-lint-col" aria-hidden="true">
        {cells}
      </div>
    );
  }, [shownLines, lineMarks]);

  return (
    <div className={cls} role="group" aria-label={title || '代码块'}>
      {showBar ? (
        <div className="code-block-bar">
          {title ? (
            <span className="code-block-bar-title" title={title}>
              {title}
            </span>
          ) : null}
          {label && langKey !== 'plain' ? <span className="code-block-bar-lang">{label}</span> : null}
          {copyable ? (
            <Button
              className="code-block-copy"
              type="text"
              size="small"
              icon={<CopyOutlined />}
              onClick={copy}
              aria-label={title ? '复制 ' + title : '复制代码'}
            >
              复制
            </Button>
          ) : null}
        </div>
      ) : null}

      {text ? (
        <div className="code-block-body" style={bodyStyle} ref={bodyRef}>
          {markedLines ? (
            <div className="code-block-inner">
              {markedGutter}
              {lintCol}
              <code className="code-block-code">
                {markedLines.map((toks, i) => (
                  <React.Fragment key={i}>
                    {i > 0 ? '\n' : ''}
                    <span
                      className={'code-lint-line' + (flash && flash.line === i + 1 ? ' is-flash' : '')}
                      data-line={i + 1}
                    >
                      {renderTokens(toks)}
                    </span>
                  </React.Fragment>
                ))}
              </code>
            </div>
          ) : (
            <div className="code-block-inner">
              {gutter}
              <code className="code-block-code">{renderTokens(shownTokens)}</code>
            </div>
          )}
        </div>
      ) : (
        <div className="code-block-empty">{emptyText || '（空）'}</div>
      )}

      {totalLines > limit ? (
        <div className="code-block-more">
          {collapsed ? (
            <span className="code-block-more-hint">
              只显示前 {limit} 行（复制仍是完整代码）
            </span>
          ) : null}
          <Button type="link" size="small" onClick={() => setExpanded((v) => !v)}>
            {expanded ? '收起' : `展开全部（共 ${totalLines} 行）`}
          </Button>
        </div>
      ) : null}

      {/*
        体检汇总：常驻在代码块底部（不是 toast）。
        没有命中时整条不渲染 —— 「0 处问题」的绿条只会占地方。
      */}
      {hasMarks ? (
        <div className="code-lint-sum">
          <div className="code-lint-sum-head">
            <span className="code-lint-sum-title">
              {issues.length} 处问题（严重 {counts.high} / 警告 {counts.mid} / 提醒 {counts.low}）
            </span>
            <span className="code-lint-sum-note">只提示，代码没改</span>
            {issues.length > 3 || listOpen !== null ? (
              <Button
                className="code-lint-sum-toggle"
                type="link"
                size="small"
                onClick={() => setListOpen(!listShown)}
              >
                {listShown ? '收起' : '展开全部'}
              </Button>
            ) : null}
          </div>
          {listShown ? (
            <ul className="code-lint-list">
              {issues.map((it, i) => {
                const key = severityOf(it);
                const meta = SEVERITY_META[key];
                const line = Number(it.line) || 0;
                return (
                  <li className={'code-lint-item is-' + key} key={i}>
                    {line > 0 ? (
                      <button
                        type="button"
                        className="code-lint-line-btn"
                        onClick={() => jumpTo(line)}
                        title={'滚到第 ' + line + ' 行'}
                      >
                        第 {line} 行
                      </button>
                    ) : (
                      <span className="code-lint-line-btn is-plain">整段</span>
                    )}
                    <span className="code-lint-item-sev">
                      {meta.icon} {meta.label}
                    </span>
                    <span className="code-lint-item-msg">
                      {String(it.message || '')}
                      {it.hint ? <span className="code-lint-item-hint">怎么改：{String(it.hint)}</span> : null}
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
