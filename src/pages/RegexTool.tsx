import React, { useMemo, useRef, useState } from 'react';
import { Input, Button, Space, Tag, Checkbox, Tooltip } from 'antd';
import { CopyOutlined } from '@ant-design/icons';
import api from '../api';
import { toast } from '../msg';
import {
  DIALECTS,
  DEFAULT_DIALECT,
  checkSyntax,
  explain,
  toJsRun,
  runOnText,
  explainNoMatch,
  captureSnippets,
  flagList
} from '../../shared/regexExplain';

/**
 * 正则表达式解释器（工具箱里的那张大卡片）。
 *
 * 三条不可让步的规矩：
 *   1. 只解释 Java 方言。用 JS 引擎去校验 Java 正则会假报错，「假报错」比「不检查」更糟。
 *   2. 解释是**语法层面**的，不做业务猜测。它不会告诉你「这是在匹配手机号」，
 *      只会说「这是 1 个数字，重复 11 次」。
 *   3. 测试区遇到 Java 独有写法（a++、\Q…\E、\p{InGreek}）时**拒绝执行**并说明原因，
 *      绝不硬跑一个「看着像对、其实语义不同」的结果。
 */

const EXAMPLES: Array<{ label: string; src: string }> = [
  { label: '邮箱', src: '^(?<user>[a-z0-9_]{3,16})@(?:qq|163)\\.com$' },
  { label: '手机号', src: '^1[3-9]\\d{9}$' },
  { label: '日志时间', src: '\\[(\\d{4}-\\d{2}-\\d{2}) (\\d{2}:\\d{2}:\\d{2})\\]' },
  { label: '中文姓名', src: '^[\\u4e00-\\u9fa5]{2,4}$' }
];

/**
 * 示例旁边那个「几位」必须由引擎算，不能手写。
 * 手写过一次就出过事：`^1[3-9]\\d{9}$` 明明是 11 位，被当成 12 位。
 * 现在改哪个数字，这格立刻跟着变，数错一眼能看见。
 */
const EXAMPLES_WITH_LEN = EXAMPLES.map((e) => {
  const s = explain(e.src, DEFAULT_DIALECT).sentence;
  return { ...e, len: s ? s.lengthText.replace(/^整串\s*/, '') : '' };
});

export default function RegexTool() {
  const [src, setSrc] = useState('');
  const [flags, setFlags] = useState<string[]>([]);
  const [text, setText] = useState('');
  /**
   * 套用示例/清空之前的输入，用来「撤销」。
   * 之前示例区只在输入框为空时出现，点了就再也回不去 —— 用户要的就是能退回来。
   */
  const [prevSrc, setPrevSrc] = useState<string | null>(null);

  /**
   * 点「一句话概述」里某个片段时，把下面「逐段解释」对应的那一行闪一下。
   * 用 `at`（在正则里的起始下标）对齐，**不用序号** —— 序号会因为嵌套、量词拆分而错位。
   */
  const [hlAt, setHlAt] = useState<number | null>(null);
  const hlTimer = useRef<number | null>(null);
  const flashAt = (at: number) => {
    setHlAt(at);
    if (hlTimer.current) window.clearTimeout(hlTimer.current);
    hlTimer.current = window.setTimeout(() => setHlAt(null), 1600);
  };

  const flagStr = useMemo(() => flags.slice().sort().join(''), [flags]);

  /** 套用示例：只记**第一次**套用前的内容，连点几个示例时撤销仍然回到用户自己写的那条 */
  const applyExample = (e: { label: string; src: string }) => {
    setPrevSrc((p) => (p === null ? src : p));
    setSrc(e.src);
    setFlags([]);
  };

  const clearSrc = () => {
    if (!src) return;
    setPrevSrc(src);
    setSrc('');
  };

  const undoSrc = () => {
    if (prevSrc === null) return;
    setSrc(prevSrc);
    setPrevSrc(null);
  };

  /** 勾上某个标志（「勾上 m 再试」用） */
  const addFlag = (f: string) => setFlags((prev) => (prev.indexOf(f) >= 0 ? prev : prev.concat(f)));

  /* 解释与检查都只用 java 方言 */
  const ex = useMemo(() => explain(src, DEFAULT_DIALECT), [src]);
  const syntax = useMemo(() => checkSyntax(src, DEFAULT_DIALECT), [src]);

  /**
   * 一句话概述的两种说法：
   *   casual（口语）：整串定长时按位置说，「第 2 位是 3~9 之一」——更像人话；
   *   step（逐段）：按正则里出现的先后说，「接着是…再是…」——对复杂式子更清楚。
   *
   * `explain()` 只在能说准位置时才给 casual，给不出就是 null。
   * 所以默认用 casual，拿不到自动落到 step；**两版都在时留个开关让用户自己切**。
   */
  const [sentMode, setSentMode] = useState<'casual' | 'step'>('casual');
  const casualSentence = (ex as any).sentenceCasual;
  const canToggle = !!(casualSentence && ex.sentence);
  const sent = sentMode === 'casual' && casualSentence ? casualSentence : ex.sentence;
  const runnable = useMemo(() => (src ? toJsRun(src, flagStr) : null), [src, flagStr]);
  const run = useMemo(() => {
    if (!text || !runnable || !runnable.ok) return null;
    return runOnText(runnable.source, runnable.jsFlags, text);
  }, [text, runnable]);

  /** 一处都没命中时，能说清原因就说清 —— 只丢一句「没有匹配」等于让用户自己猜 */
  const noMatch = useMemo(() => {
    if (!run || !run.ok || run.matches.length > 0) return null;
    return explainNoMatch(src, flagStr, text, 0);
  }, [run, src, flagStr, text]);

  const caps = useMemo(() => captureSnippets(ex.captures), [ex]);
  const flagItems = useMemo(() => flagList(), []);

  const copy = async (value: string, label: string) => {
    if (!value) {
      toast('没有内容', 'warning');
      return;
    }
    await api.copy(value, false);
    toast(label);
  };

  /** 把测试文本按匹配位置切成「普通 / 命中」片段 */
  const highlighted = useMemo(() => {
    if (!run || !run.ok || !text) return null;
    const parts: React.ReactNode[] = [];
    const hits = run.matches.filter((m) => m.text !== '').sort((a, b) => a.index - b.index);
    let cursor = 0;
    hits.forEach((m, i) => {
      if (m.index < cursor) return;
      if (m.index > cursor) parts.push(<span key={'t' + i}>{text.slice(cursor, m.index)}</span>);
      parts.push(
        <mark key={'m' + i} className="reg-hit">
          {m.text}
        </mark>
      );
      cursor = m.index + m.text.length;
    });
    if (cursor < text.length) parts.push(<span key="tail">{text.slice(cursor)}</span>);
    return parts;
  }, [run, text]);

  const dialectLabel = (DIALECTS as any)[DEFAULT_DIALECT]?.label || DEFAULT_DIALECT;

  return (
    <div className="reg-grid">
      {/* ---------------- 左：输入 + 语法检查 + 测试区 ---------------- */}
      <div className="reg-col">
        <div className="reg-label">
          正则表达式
          <Tooltip title="只按 Java（java.util.regex）的规则解释和校验；JS / Python 的方言差异会单独标出来">
            <Tag style={{ marginLeft: 8, fontSize: 11 }}>{dialectLabel}</Tag>
          </Tooltip>
        </div>
        <Input.TextArea
          className="code-area"
          value={src}
          onChange={(e) => setSrc(e.target.value)}
          autoSize={{ minRows: 2, maxRows: 6 }}
          placeholder="把正则粘到这里，不用带两侧的斜杠，例如 ^1[3-9]\d{9}$"
          spellCheck={false}
        />

        <div className="reg-label">匹配标志</div>
        <Checkbox.Group
          value={flags}
          onChange={(v) => setFlags(v as string[])}
          className="reg-flag"
          options={flagItems.map((f) => ({
            label: (
              <Tooltip title={f.desc + (f.js ? '' : '（JS 没有对应物，开了就不跑测试）')}>
                <span>{f.key}</span>
              </Tooltip>
            ),
            value: f.key
          }))}
        />

        {/* 示例常驻：之前只在空输入时出现，点一下就再也回不去 */}
        <Space wrap size={6} className="reg-examples">
          <span className="reg-examples-label">示例</span>
          {EXAMPLES_WITH_LEN.map((e) => (
            <Button key={e.label} size="small" onClick={() => applyExample(e)}>
              {e.label}
              {e.len ? <span className="reg-ex-len">{e.len}</span> : null}
            </Button>
          ))}
          {src ? (
            <Button size="small" type="text" onClick={clearSrc}>
              清空
            </Button>
          ) : null}
          {prevSrc !== null ? (
            <Button size="small" type="text" onClick={undoSrc}>
              撤销
            </Button>
          ) : null}
        </Space>

        {!src ? (
          <div className="reg-hint">
            <div>粘一条正则进来，右边会逐层解释它的每一段；也可以用上面的示例先看看效果。</div>
          </div>
        ) : syntax.ok ? (
          <div className="reg-ok">
            <div className="reg-ok-title">
              语法没问题
              {syntax.confidence !== 'full' ? (
                <Tag color="orange" style={{ marginLeft: 8, fontSize: 11 }}>
                  有 {syntax.unknown.length} 处没完全识别
                </Tag>
              ) : null}
            </div>
            <div>
              共 {ex.nodes.length} 段，{ex.captures.length} 个捕获组
              {ex.javaOnly.length ? `，其中 ${ex.javaOnly.length} 处是 Java 独有写法` : ''}
            </div>
            <div className="reg-ok-sub">这两项只跟正则本身有关，和下面的测试文本无关。</div>
            {syntax.confidence !== 'full' && syntax.unknown.length ? (
              <ul className="reg-unknown">
                {syntax.unknown.slice(0, 6).map((u: any, i: number) => (
                  <li key={i}>
                    第 {u.charNo} 字符：{u.message || String(u)}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : (
          <div className="reg-err">
            <div className="reg-err-title">
              第 {syntax.error.charNo} 个字符：{syntax.error.message}
            </div>
            {syntax.error.hint ? <div className="reg-err-hint">提示：{syntax.error.hint}</div> : null}
            <div className="reg-caret">
              {syntax.error.context}
              {'\n'}
              {syntax.error.caret}
            </div>
          </div>
        )}

        {ex.warnings.length ? (
          <div className="reg-warn">
            {ex.warnings.map((w: any, i: number) => (
              <div key={i}>
                · 第 {w.index + 1} 字符：{w.message}
              </div>
            ))}
          </div>
        ) : null}

        <div className="reg-label">测试区（在本机用 JS 引擎跑，只用来验证匹配效果）</div>
        <Input.TextArea
          value={text}
          onChange={(e) => setText(e.target.value)}
          autoSize={{ minRows: 3, maxRows: 8 }}
          placeholder="粘一段要被匹配的文本，命中的部分会高亮"
          spellCheck={false}
        />
        {runnable && !runnable.ok ? (
          <div className="reg-blocked">
            <div className="reg-blocked-title">这条正则不在测试区执行</div>
            <div>{runnable.reason}</div>
            <ul className="reg-unknown">
              {(runnable.details || []).slice(0, 6).map((d: string, i: number) => (
                <li key={i}>{d}</li>
              ))}
            </ul>
          </div>
        ) : run && run.ok ? (
          <>
            <div className="reg-hits">
              命中 {run.matches.length} 处{run.truncated ? '（只显示前 500 处）' : ''}
              {run.matches.length ? '' : ' —— 这段文本里没有匹配'}
            </div>
            {noMatch ? (
              <div className="reg-nomatch">
                <div className="reg-nomatch-title">{noMatch.title}</div>
                <div className="reg-nomatch-detail">{noMatch.detail}</div>
                {noMatch.suggestFlag ? (
                  <Button size="small" onClick={() => addFlag(noMatch.suggestFlag as string)}>
                    {noMatch.suggestLabel || `勾上 ${noMatch.suggestFlag}`}
                  </Button>
                ) : null}
              </div>
            ) : null}
            {text ? <div className="reg-preview">{highlighted}</div> : null}
          </>
        ) : null}
      </div>

      {/* ---------------- 右：一句话概述 + 解释树 + 捕获组 ---------------- */}
      <div className="reg-col">
        {sent ? (
          <div className="reg-sentence">
            <div className="reg-sentence-label">
              一句话概述
              {canToggle ? (
                <span className="reg-mode">
                  <span
                    className={'reg-mode-i' + (sentMode === 'casual' ? ' reg-mode-on' : '')}
                    onClick={() => setSentMode('casual')}
                  >
                    口语
                  </span>
                  <span
                    className={'reg-mode-i' + (sentMode === 'step' ? ' reg-mode-on' : '')}
                    onClick={() => setSentMode('step')}
                  >
                    逐段
                  </span>
                </span>
              ) : null}
              <span className="reg-sentence-tip">点带下划线的片段，可定位到下面那一段</span>
            </div>
            <div className="reg-sentence-body">
              {sent.segments.map((s: any, i: number) =>
                typeof s.at === 'number' ? (
                  <span
                    key={i}
                    className={'reg-seg' + (hlAt === s.at ? ' reg-seg-on' : '')}
                    onClick={() => flashAt(s.at)}
                  >
                    {s.text}
                  </span>
                ) : (
                  <span key={i}>{s.text}</span>
                )
              )}
            </div>
          </div>
        ) : null}

        <div className="reg-label">逐段解释</div>
        {ex.ok && ex.nodes.length ? (
          <div className="reg-tree">
            {ex.nodes.map((n: any, i: number) => (
              <div
                key={i}
                className={'reg-node' + (hlAt !== null && n.at === hlAt ? ' reg-node-on' : '')}
                style={{ paddingLeft: n.depth * 14 }}
              >
                <code className="reg-raw">{n.raw === '' ? '(空)' : n.raw}</code>
                <span className="reg-desc">{n.desc}</span>
              </div>
            ))}
          </div>
        ) : (
          <div className="reg-hint">输入正则后，这里从左到右逐段说明它在做什么。</div>
        )}

        {caps.length ? (
          <>
            <div className="reg-label">捕获组取值代码（直接贴进 Java）</div>
            <div className="reg-caps">
              {caps.map((c: any) => {
                const meta = ex.captures.find((g: any) => g.index === c.index);
                return (
                  <div key={c.index} className="reg-cap">
                    <div className="reg-cap-head">
                      <span className="reg-cap-label">{c.label}</span>
                      {meta && meta.brief ? <span className="reg-cap-brief">{meta.brief}</span> : null}
                    </div>
                    <div className="reg-cap-row">
                      <code className="reg-cap-code">{c.code}</code>
                      <Button
                        size="small"
                        type="link"
                        icon={<CopyOutlined />}
                        onClick={() => copy(c.code, '已复制取值代码')}
                      >
                        复制
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        ) : null}

        {ex.groups.length > caps.length ? (
          <div className="reg-hint" style={{ marginTop: 8 }}>
            另有 {ex.groups.length - caps.length} 个分组不产生取值（非捕获组 / 断言），它们只影响匹配规则。
          </div>
        ) : null}
      </div>
    </div>
  );
}
