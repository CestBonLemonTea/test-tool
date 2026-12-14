import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { highlight, detectLang, normalizeLang } from '../../shared/codeHighlight.js';

/**
 * 可编辑的代码高亮编辑器（「代码调试」页用）。
 *
 * ============================================================
 * 为什么不是换一个编辑器库
 * ============================================================
 * 页面只要三件事：看得清、能编辑、Ctrl+Enter 能跑。引 Monaco / CodeMirror 会带进
 * 一两兆依赖、一套自己的主题系统，跟仓库现有的 CSS 变量主题对不上；而 shared/codeHighlight.js
 * 已经在全站（CodeBlock）跑了很久，词法和配色都是现成的。所以这里用最朴素的
 * 「透明 textarea 盖在高亮层上」方案 —— 也就是 CodeMirror 2 时代的 editor-overlay 做法。
 *
 * ============================================================
 * 结构（两层严格重叠）
 * ============================================================
 *   .ced-wrap（relative，border/背景/焦点色都在这层）
 *     ├─ <pre aria-hidden>（absolute inset:0，overflow:hidden，pointer-events:none）
 *     │    └─ <code class="code-block-code"> token span（真文本 + 真 \n）
 *     └─ <textarea>（在文档流里，决定盒子高度；文字 color:transparent，
 *                     caret-color / 选区 / 输入法全交给浏览器原生实现）
 *
 * 为什么 textarea 走文档流、pre 走 absolute：用户拖右下角改高度时，textarea 变高 →
 * 外层盒子跟着高 → pre 的 inset:0 自动跟上。反过来（textarea absolute）就得自己
 * 监听 resize 再回写高度，是个白白多出来的时序 bug 源。
 *
 * ============================================================
 * 同步规矩（错了就是「字和色错位」）
 * ============================================================
 * 1. 字体 / 字号 / 行高 / 内边距 / tab-size 两层必须是同一组值（都用 FOX 这一份常量）；
 * 2. 都不折行：textarea 用 wrap="off"，pre 用 white-space:pre；
 * 3. 滚动：textarea 是唯一滚动者，onScroll 把 scrollTop/scrollLeft 抄给 pre；
 * 4. 尺寸：pre 的宽高由 ResizeObserver 跟着 textarea 的 clientWidth/clientHeight 改 ——
 *    Windows 经典滚动条会吃掉 15px 客户区，硬写 inset:0 会在滚到底时错位；
 * 5. pre 的 code 底部留一行（paddingBottom: 1.7em = 一个行高）：
 *    textarea 结尾的 "\n" 会**多出一个可见空行**，而 `white-space:pre` 的 `<pre>`
 *    不渲染末尾换行产生的空行 —— 不留这一行，滚到最底部时高亮层会比文字少滚一行，
 *    后半屏全是错位的。留的是空白，所以内容一行没多。
 *
 * ============================================================
 * 中文输入法（IME）组字
 * ============================================================
 * 浏览器的原生 IME 组字串（拼音字母、候选框下面那条下划线）是画在**真实文字**上的：
 * textarea 的文字是 color:transparent，组字串就跟着一起透明 —— 用户敲拼音时屏幕上
 * 什么都不显示，只剩候选框在飘。这不是「样式不好看」，是「看不见自己在敲什么」。
 *
 * 所以组字期间（compositionstart → compositionend）把 textarea 的文字临时改成实色、
 * 底色改成不透明，交给浏览器原生 IME 正常画。但高亮层的彩色文字还在原地，
 * 实色文字和彩色文字叠在一起就是重影 —— 因此：
 *   · **组字期间高亮层必须隐藏（visibility:hidden）**，组字结束再恢复可见；
 *   · 占位文案组字期间不渲染（否则提示文字会和组字串叠在一起）；
 *   · 组字结束把 textarea 立刻改回 color:transparent / background:transparent，
 *     高亮层重新接管颜色。caret-color 全程不变。
 *
 * ============================================================
 * 主题
 * ============================================================
 * 颜色只取 styles.css 的 CSS 变量（--bg-subtle / --surface / --line-soft / --primary /
 * --text / --muted），token 配色直接复用 `.code-block-tok.is-*` 那套 class 名。
 * 本文件不写任何十六进制颜色 —— 写死底色在换主题时会变成一块黑（模板抽屉踩过）。
 */

/**
 * 两层必须完全一致的一组排版值（改一处等于改两处）。
 *
 * v1.2.0 起 padding 不再从这里取：加了行号栏之后左边距要按行号宽度算（见下面 gutterW），
 * 所以 padding 在组件里现算；这里只留其余三个「两层必须一致」的值。
 */
const FOX = {
  fontSize: 'var(--fs-sm)',
  lineHeight: 1.7,
  whiteSpace: 'pre' as const
};

/** 一行的高度（line-height 是 1.7，字号用 em 跟着走，所以正好 1.7em） */
const ONE_LINE = '1.7em';

/**
 * 运行器 → highlight 的语言。
 *
 * 单独抽成纯函数是为了能测（scripts/test-runner-editor.cjs 直接把它转成 CJS 跑）：
 *   · Groovy（JMeter）→ groovy
 *   · pytest / python → python
 *   · 其它：currentRunner.lang 归一化（java → java）；认不出来（javascript 这种高亮器
 *     没有词表的）就返回 'auto'，由 detectLang 按内容兜底，别硬塞一个错语言进去。
 *
 * @param {string} runnerKey 运行器 key（groovy / pytest / maven / java / javascript …）
 * @param {string} [runnerLang] 运行器自带的 lang（CODE_LANGS 里的）
 * @returns {string} highlight 的语言 key，或 'auto'
 */
export function editorLangFor(runnerKey: string, runnerLang?: string | null): string {
  const key = String(runnerKey || '')
    .trim()
    .toLowerCase();
  if (key === 'groovy') return 'groovy';
  if (key === 'pytest' || key === 'python') return 'python';
  const norm = normalizeLang(runnerLang);
  return norm;
}

export type CodeEditorProps = {
  /** 受控值 */
  value: string;
  onChange: (next: string) => void;
  /** highlight 语言：groovy / python / java … 或 'auto'（按内容识别） */
  lang?: string;
  /** 空内容时的提示文案（画在高亮层里，见下面 placeholder 的说明） */
  placeholder?: string;
  /** 外层拿到真实 textarea（插入模板要拿 selectionStart） */
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
  /** 无障碍名 */
  ariaLabel?: string;
  className?: string;
};

/** token → span（配色全在 `.code-block-tok.is-*`，这里只给类型） */
function renderTokens(tokens: Array<{ type: string; text: string }>): React.ReactNode {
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

export default function CodeEditor({
  value,
  onChange,
  lang,
  placeholder,
  textareaRef,
  ariaLabel,
  className
}: CodeEditorProps) {
  const preRef = useRef<HTMLPreElement | null>(null);
  const ownTaRef = useRef<HTMLTextAreaElement | null>(null);
  /** 行号栏（自己滚，只跟 textarea 的 scrollTop 走；不参与横向滚动） */
  const gutterRef = useRef<HTMLDivElement | null>(null);
  const [focused, setFocused] = useState(false);
  /** 中文输入法组字中：见文件头「中文输入法（IME）组字」 */
  const [composing, setComposing] = useState(false);

  /** 把内层 ref 和外部传入的 textareaRef 串起来（插入模板要从外面读 selectionStart） */
  const setTaRef = useCallback(
    (el: HTMLTextAreaElement | null) => {
      ownTaRef.current = el;
      if (textareaRef) textareaRef.current = el;
    },
    [textareaRef]
  );

  /**
   * 尺寸对齐：pre 的宽高跟 textarea 的**内容区**（clientWidth/clientHeight）走。
   * 平时两者本来就一样；一旦系统用非覆盖式滚动条（Windows 经典滚动条会占 15px），
   * textarea 的客户区会变小，而 pre 还按 inset:0 撑满，结果滚到底时高亮层比文字多露一截。
   * 用 ResizeObserver 跟着改，比猜「滚动条有多宽」靠谱。
   */
  useEffect(() => {
    const ta = ownTaRef.current;
    const pre = preRef.current;
    if (!ta || !pre) return;
    const syncBox = () => {
      pre.style.height = ta.clientHeight + 'px';
      pre.style.width = ta.clientWidth + 'px';
    };
    syncBox();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(syncBox);
    ro.observe(ta);
    return () => ro.disconnect();
  }, []);

  // 语言：'auto' / 空 → 按内容识别；显式给了就用显式的
  const langKey = useMemo(() => {
    const norm = normalizeLang(lang);
    return norm === 'auto' ? detectLang(value) : norm;
  }, [lang, value]);

  // 高亮只依赖内容 + 语言：几千行也只在真正变化时算一次
  const tokens = useMemo(() => highlight(value, langKey), [value, langKey]);

  /**
   * 行号（v1.2.0）。
   *
   * 行号不是装饰，是定位工具：报错说「第 48 行」，用户得能在编辑器里数得到。
   *
   * 三条硬约束，踩了就是「号和人错位」：
   *   1. 字号 / 行高必须和文字层同一组值（FOX），否则滚到第 200 行就差出半行；
   *   2. 行号栏自己是一个 overflow:hidden 的滚动容器，**内容是一整块带 \n 的文本**，
   *      不是一堆 <div> —— 一整块才能保证每行高度和文字层逐行对齐；
   *   3. scrollTop 由 textarea 单向灌进来（这里是唯一的滚动权威，见 syncScroll）。
   *
   * 宽度按最大行号的位数算（3 位数 27px + 内边距），最多 4 位（几万行已经很离谱了）。
   */
  const lineCount = useMemo(() => value.split('\n').length, [value]);
  const gutterW = Math.min(4, String(lineCount).length) * 9 + 18;
  /** 行号文本块：1 到 N 用换行连起来，一次渲染（见 gutterInnerStyle 的注释） */
  const lineNumbers = useMemo(
    () => Array.from({ length: lineCount }, (_, i) => String(i + 1)).join('\n'),
    [lineCount]
  );
  /** 文字层的左内边距要让开行号栏（12 是原本的右内边距） */
  const padding = `8px 12px 8px ${gutterW + 10}px`;

  /**
   * 滚动同步：textarea 滚多少，高亮层就跟着滚多少。
   * 用 rAF 合并同一帧里的多次 scroll，长文档快速拖动时不至于每次都写一遍 DOM。
   */
  const syncScroll = useCallback((e: React.UIEvent<HTMLTextAreaElement>) => {
    const ta = e.currentTarget;
    const pre = preRef.current;
    if (pre) {
      pre.scrollTop = ta.scrollTop;
      pre.scrollLeft = ta.scrollLeft;
    }
    /* 行号栏只跟纵向：横向滚动时行号必须钉在原地不动 */
    const gut = gutterRef.current;
    if (gut) gut.scrollTop = ta.scrollTop;
  }, []);

  const wrapStyle: React.CSSProperties = {
    position: 'relative',
    width: '100%',
    border: '1px solid ' + (focused ? 'var(--primary)' : 'var(--line-soft)'),
    borderRadius: 'var(--radius-md)',
    background: focused ? 'var(--surface)' : 'var(--bg-subtle)',
    overflow: 'hidden',
    transition: 'border-color 0.12s ease, background 0.12s ease'
  };

  const preStyle: React.CSSProperties = {
    position: 'absolute',
    inset: 0,
    margin: 0,
    padding,
    boxSizing: 'border-box',
    overflow: 'hidden',
    pointerEvents: 'none',
    color: 'var(--text)',
    fontSize: FOX.fontSize,
    lineHeight: FOX.lineHeight,
    whiteSpace: FOX.whiteSpace,
    overflowWrap: 'normal',
    wordBreak: 'normal',
    tabSize: 4,
    /* 组字期间隐藏：实色组字串和彩色高亮文字叠一起会重影，见文件头 IME 那段 */
    visibility: composing ? 'hidden' : 'visible'
  };

  const codeStyle: React.CSSProperties = {
    display: 'block',
    fontFamily: 'inherit',
    fontSize: 'inherit',
    lineHeight: 'inherit',
    whiteSpace: 'inherit',
    /* 末尾空行补偿，见文件头「同步规矩 4」 */
    paddingBottom: ONE_LINE
  };

  /** 行号栏外壳：钉在左边缘、只纵向滚动，永远不跟内容横向跑 */
  const gutterStyle: React.CSSProperties = {
    position: 'absolute',
    top: 0,
    left: 0,
    bottom: 0,
    width: gutterW,
    boxSizing: 'border-box',
    overflow: 'hidden',
    pointerEvents: 'none',
    userSelect: 'none',
    borderRight: '1px solid var(--line-soft)'
  };

  /**
   * 行号内容：一整块 `1\n2\n3…` 的文本（不是一堆 div）——
   * whiteSpace: pre + 同一组字号行高，才能保证第 N 行的位置和文字层第 N 行完全重合。
   * 上内边距必须等于文字层的 8px，否则整列从第一行就偏高。
   */
  const gutterInnerStyle: React.CSSProperties = {
    padding: '8px 6px 8px 0',
    textAlign: 'right',
    color: 'var(--muted)',
    fontSize: FOX.fontSize,
    lineHeight: FOX.lineHeight,
    whiteSpace: FOX.whiteSpace,
    overflowWrap: 'normal',
    wordBreak: 'normal',
    tabSize: 4,
    fontVariantNumeric: 'tabular-nums'
  };

  const taStyle: React.CSSProperties = {
    display: 'block',
    width: '100%',
    height: 'clamp(220px, 34vh, 40vh)',
    minHeight: 220,
    maxHeight: '40vh',
    margin: 0,
    padding,
    boxSizing: 'border-box',
    border: 0,
    outline: 'none',
    background: 'transparent',
    /* 文字透明、光标和选区保留 —— 颜色由下面的 pre 负责 */
    color: 'transparent',
    caretColor: 'var(--text)',
    /*
      组字期间例外：文字变实色 + 底色不透明，正好盖住被隐藏的高亮层，
      原生 IME 的拼音和下划线才看得见（见文件头 IME 那段）。
    */
    ...(composing ? { color: 'var(--text)', background: 'var(--surface)' } : {}),
    fontSize: FOX.fontSize,
    lineHeight: FOX.lineHeight,
    whiteSpace: FOX.whiteSpace,
    overflowWrap: 'normal',
    wordBreak: 'normal',
    resize: 'vertical',
    overflow: 'auto',
    tabSize: 4
  };

  /**
   * 占位文案画在高亮层里，而不是用 textarea 的 placeholder 属性：
   * `::placeholder` 没法用内联样式改颜色，也就会在深色主题下变成一块灰不溜秋
   * （透明文字 + 继承色还可能直接看不见）。这里自己画一行 var(--muted) 的提示，
   * 空内容时才出现，和原生 placeholder 的观感一致。
   */
  const hintStyle: React.CSSProperties = {
    position: 'absolute',
    /* 跟着文字层的左内边距走，别压在行号栏上 */
    left: gutterW + 10,
    top: 8,
    right: 12,
    color: 'var(--muted)',
    fontSize: FOX.fontSize,
    lineHeight: FOX.lineHeight,
    whiteSpace: 'normal',
    pointerEvents: 'none',
    userSelect: 'none'
  };

  return (
    <div className={'ced-wrap' + (className ? ' ' + className : '')} style={wrapStyle}>
      {/*
        唯一一处「没法内联」的样式：textarea 的文字是透明的，而浏览器默认的选区背景
        是不透明的一块，选中后会把下层的高亮文字整个盖掉 —— 结果就是「选中了但看不见字」。
        把选区背景换成主色的半透明，选中时下层的高亮文字能透出来，选区仍在。
        只作用于本组件的 .ced-wrap，不碰 styles.css（那边另一个改动在落地）。
      */}
      <style>{'.ced-wrap textarea::selection{background:color-mix(in srgb, var(--primary) 26%, transparent);}'}</style>
      <div ref={gutterRef} aria-hidden="true" className="ced-gutter" style={gutterStyle}>
        <div className="mono" style={gutterInnerStyle}>
          {lineNumbers}
        </div>
      </div>
      <pre ref={preRef} aria-hidden="true" className="mono" style={preStyle}>
        <code className="code-block-code" style={codeStyle}>
          {renderTokens(tokens)}
        </code>
      </pre>
      {!value && placeholder && !composing ? (
        <div aria-hidden="true" style={hintStyle}>
          {placeholder}
        </div>
      ) : null}
      <textarea
        ref={setTaRef}
        className="mono"
        style={taStyle}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onScroll={syncScroll}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        wrap="off"
        aria-label={ariaLabel || '代码编辑器'}
        aria-keyshortcuts="Control+Enter"
      />
    </div>
  );
}
