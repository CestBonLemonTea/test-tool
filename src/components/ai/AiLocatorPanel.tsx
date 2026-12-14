import React, { useEffect, useRef, useState } from 'react';
import { Button, Input, Modal, Space, Tag, Tooltip } from 'antd';
import api from '../../api';
import AiSourceMark from './AiSourceMark';
import AiUnavailableHint, { type AiUnavailableReason } from './AiUnavailableHint';
import { errorTextOf } from './explainText';
import { DIALOG_W } from '../../dialogWidth';

/**
 * 「AI 定位建议」（规划 §4 阶段 4）。
 *
 * ============================================================
 * 这一块为什么风险最低、也为什么必须自己校验
 * ============================================================
 * 模型在「写定位值」这件事上编得最自然 —— 它会给你一个 `#submit-btn`，
 * 而页面上压根没有这个 id。平台的应对不是「提示用户小心」，而是**当场跑一次**：
 * 候选出来后逐个走既有的实时校验通道（sniff:start / sniff:highlight），
 * 拿回 found / total / visible / inIframe，命中唯一一个的才允许点「采纳」。
 *
 * 所以这个面板的判据是死的一条（`verdictOf`，单测直接盯着它）：
 *   **只有 found === 1 && visible && !inIframe 才可采纳**，其余一律显式写「不能用」+ 原因。
 * 规划原话：「校验失败的候选必须在视觉上明确『不能用』，不能只是灰色」——
 * 灰按钮只说「现在不能点」，说不清「为什么不能点、是不是我哪步没做」。
 *
 * ============================================================
 * 会话复用（别每个候选起一个浏览器）
 * ============================================================
 * 第一个候选用 `sniff:start`（导航 + 高亮，起一次浏览器），
 * 后面的候选改用 `sniff:highlight`（不导航，只重新框）—— 三个候选只起一个浏览器进程。
 * 一轮结束后 `sniff:stop`（幂等）；面板关掉、组件卸载时也会再收一次。
 *
 * ============================================================
 * 只读
 * ============================================================
 * 这个面板**不写库**：采纳只是往编辑器的草稿里插一行，保存仍走编辑器原来的「保存」按钮。
 * 校验进度也只活在组件内存里（和 SniffPanel 同一个口径）。
 */

/** 通道回来的候选（字段名是 electron/ipc/ipc-ai.js 的契约，别改名） */
export type LocatorCandidate = { mode: 'css' | 'xpath'; selector: string; reason: string };

/** 实时校验的事实（sniff:* 的统一返回体，只取这里用得到的几个） */
export type CheckFacts = {
  ok?: boolean;
  found?: number;
  total?: number;
  visible?: boolean;
  inIframe?: boolean;
  reason?: string;
  message?: string;
};

/** 校验结论（usable 才是唯一能点「采纳」的判据） */
export type LocatorVerdict = { usable: boolean; label: string; why: string; tone: 'ok' | 'bad' | 'muted' };

/** 定位方式的中文名（只有两种：平台能实时校验的就这两档） */
export const LOCATOR_MODE_LABEL: Record<string, string> = { css: 'CSS', xpath: 'XPath' };

/** 候选的去重键（同 mode + 同 selector 只算一条） */
export function locatorKeyOf(c: LocatorCandidate): string {
  return String(c && c.mode) + '\u0000' + String(c && c.selector);
}

/**
 * 回包 → 候选清单。
 *
 * 主进程已经清洗过一遍（mode 只可能是 css/xpath、selector 非空），
 * 这里再兜一层是为了「界面永远不因为一条脏数据白屏」：形状不对的整条丢掉。
 * 最多 3 条（规划 §4 阶段 4：2~3 个候选）。
 */
export function candidatesFromReply(res: any): LocatorCandidate[] {
  const list = res && Array.isArray(res.candidates) ? res.candidates : [];
  const out: LocatorCandidate[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const mode = String(raw.mode || '').trim().toLowerCase() === 'xpath' ? 'xpath' : 'css';
    const selector = String(raw.selector === undefined || raw.selector === null ? '' : raw.selector).trim();
    if (!selector) continue;
    const one: LocatorCandidate = { mode, selector, reason: String(raw.reason || '').trim() };
    const key = locatorKeyOf(one);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(one);
    if (out.length >= 3) break;
  }
  return out;
}

/**
 * 一句事实：命中几个。
 *
 * 措辞和 SniffPanel 保持同一套（那边说「匹配到 N 个」「当前没找到这个元素」），
 * 这里压短一点，因为它是候选行里的一枚标签，不是一整句话。
 */
export function hitTextOf(facts?: CheckFacts): string {
  if (!facts || typeof facts !== 'object') return '还没校验';
  if (facts.ok === false) return '校验没跑起来';
  if (facts.inIframe) return '在 iframe 里';
  if (String(facts.reason || '') === 'shadow-dom') return '在 shadow DOM 里';
  const found = Number(facts.found || 0);
  if (!found) return '没找到';
  return '命中 ' + found + ' 个';
}

/**
 * 能不能采纳 —— 整个阶段的判据，只写这一处。
 *
 * 顺序是有意的：先排除「压根没跑起来 / 框不进去」，再看命中个数，最后才看可见性
 * （一个不可见的元素命中了也点不到，但「在 iframe 里」这种更根本的原因要先说）。
 */
export function verdictOf(facts?: CheckFacts): LocatorVerdict {
  if (!facts || typeof facts !== 'object') {
    return { usable: false, label: '还没校验', why: '候选出来之后会自动逐个跑一次实时校验；命中唯一一个才能采纳', tone: 'muted' };
  }
  if (facts.ok === false) {
    return {
      usable: false,
      label: '不能用',
      why: '校验没跑起来：' + (String(facts.message || '').trim() || '浏览器没起来，或者这个地址打不开'),
      tone: 'bad'
    };
  }
  if (facts.inIframe) {
    return {
      usable: false,
      label: '不能用',
      why: '元素在 iframe 里：这一版实时校验框不进去，也别指望模型能写对里面的定位（换一份 iframe 内部的 HTML 片段再试）',
      tone: 'bad'
    };
  }
  if (String(facts.reason || '') === 'shadow-dom') {
    return { usable: false, label: '不能用', why: '元素在 shadow DOM 里：这一版实时校验框不进去', tone: 'bad' };
  }
  const found = Number(facts.found || 0);
  if (!found) {
    return {
      usable: false,
      label: '不能用',
      why: '页面上没找到这个元素（命中 0 个）：要么是模型编的，要么页面还没加载出来',
      tone: 'bad'
    };
  }
  if (found > 1) {
    return {
      usable: false,
      label: '不能用',
      why: '命中 ' + found + ' 个元素：点下去会落到第一个上，不是你以为的那个（先收窄到唯一一个）',
      tone: 'bad'
    };
  }
  if (facts.visible === false) {
    return { usable: false, label: '不能用', why: '元素现在不可见（隐藏 / 折叠 / 被遮挡）：命中了也点不到', tone: 'bad' };
  }
  return { usable: true, label: '可采纳', why: '命中唯一一个，而且是可见的', tone: 'ok' };
}

/**
 * 采纳 → 一条元素行。
 *
 * `desc` 固定写「AI 建议」：三个月后要分得清哪一行的定位值是模型给的
 * （规划 §5 第 1 条：整块 AI 建议都要有统一的来源标记，这一行是最容易被忘掉的那处）。
 */
export function adoptRowOf(cand: LocatorCandidate, name: string): { name: string; mode: string; selector: string; desc: string } {
  return {
    name: String(name === undefined || name === null ? '' : name).trim() || 'el1',
    mode: cand.mode,
    selector: cand.selector,
    desc: 'AI 建议'
  };
}

/** 元素名去重：撞名就加序号（`el1` 已有 → `el12`…），绝不覆盖别人那一行 */
export function uniqueName(base: string, taken: string[] | Set<string>): string {
  const raw = String(base === undefined || base === null ? '' : base).trim() || 'el1';
  const used = new Set(
    (Array.isArray(taken) ? taken : Array.from((taken as Set<string>) || [])).map((s) => String(s === undefined || s === null ? '' : s).trim()).filter(Boolean)
  );
  if (!used.has(raw)) return raw;
  for (let i = 2; i < 500; i += 1) {
    const candidate = raw + i;
    if (!used.has(candidate)) return candidate;
  }
  return raw + '_ai';
}

/** 校验状态（只在内存里） */
type CheckState = { state: 'checking' | 'done'; facts?: CheckFacts };

export type AiLocatorPanelProps = {
  open: boolean;
  /** 当前记录的页面地址（元素记录上的 url）—— 没有就明确说「先填」，不硬编一个 */
  pageUrl: string;
  /** 页面名称（只进提示词当上下文） */
  pageName?: string;
  /** 训练/调试用的浏览器偏好，和实时校验那张下拉同一个口径 */
  browser?: 'auto' | 'edge' | 'chrome';
  /** 已经有的元素名：采纳时用来防撞名 */
  takenNames?: string[];
  /** canCall 为假：整块不渲染（规划：没配好就整个消失，不是灰按钮） */
  canCall: boolean;
  onClose: () => void;
  /** 采纳：往编辑器草稿里插一行（不落库，保存仍走编辑器原来的按钮） */
  onAdopt: (row: { name: string; mode: string; selector: string; desc: string }) => void;
};

const BODY: React.CSSProperties = { fontSize: 12, lineHeight: 1.8, color: 'var(--text-2)' };
const HINT: React.CSSProperties = { fontSize: 12, color: 'var(--text-3)', lineHeight: 1.7 };
const CARD: React.CSSProperties = {
  marginTop: 10,
  padding: '10px 12px',
  border: '1px solid var(--line-soft, #e8eaf2)',
  borderRadius: 8,
  background: 'var(--surface, #fff)'
};
const MONO: React.CSSProperties = { fontFamily: 'Consolas, Monaco, monospace', fontSize: 12, wordBreak: 'break-all' };

export default function AiLocatorPanel(props: AiLocatorPanelProps) {
  const { open, pageUrl, pageName, browser } = props;

  const [html, setHtml] = useState('');
  const [elementName, setElementName] = useState('');
  /** 正在向模型要候选 */
  const [busy, setBusy] = useState(false);
  /** 正在逐个跑实时校验 */
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [cands, setCands] = useState<LocatorCandidate[]>([]);
  const [checks, setChecks] = useState<Record<string, CheckState>>({});
  const [meta, setMeta] = useState<any>(null);
  /** 发起时间（来源标记要能对上「我什么时候问的」） */
  const [at, setAt] = useState(0);
  const [adoptedKey, setAdoptedKey] = useState('');

  /** 面板关掉 / 卸载时也要把浏览器收掉（幂等，多收一次不影响） */
  const stopBrowser = () => {
    try {
      const fn = (api as any).sniffStop;
      if (typeof fn === 'function') Promise.resolve(fn()).catch(() => {});
    } catch (e) {
      /* 预览 / 测试桩里没有这个方法，忽略 */
    }
  };

  /** 一轮没跑完就被关掉了 → 回包别再往 state 里写（卸载后 setState 是警告，不是功能） */
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      stopBrowser();
    };
  }, []);

  /** 统一请求入口：通道不存在 / 主进程抛错都折成 { ok:false, message }，别让面板白屏 */
  const request = async (method: string, payload?: any): Promise<any> => {
    try {
      const fn = (api as any)[method];
      if (typeof fn !== 'function') return { ok: false, message: '当前环境没有 ' + method + '（浏览器预览不支持这一步）' };
      const raw = await fn(payload);
      return raw && typeof raw === 'object' ? raw : {};
    } catch (e: any) {
      return { ok: false, message: (e && e.message) || String(e) };
    }
  };

  /** 失败文案：能复用 explainText 的分层就复用（同一套 code 语义，别在这里另写一份） */
  const failTextOf = (res: any): string => {
    const code = String((res && res.code) || '');
    const msg = String((res && res.message) || '').trim() || '通道没给原因';
    const layer = errorTextOf(code);
    return layer.title + '。' + layer.hint + '（原文：' + msg + '）';
  };

  /**
   * 逐个候选跑一次实时校验（**复用同一个浏览器会话**）。
   *
   * 顺序：第一个 sniffStart（导航 + 高亮），后面的 sniffHighlight（只重新框）。
   * 第一个就起不来（找不到浏览器 / 地址不合法 / 页面打不开）时，剩下的不再硬试 ——
   * 每个候选都去起一次浏览器，用户会看到窗口反复开关，而结论一模一样。
   */
  const verifyAll = async (list: LocatorCandidate[]) => {
    const url = String(pageUrl || '').trim();
    const name = elementName.trim() || 'AI 候选';
    if (!url) {
      const blocked: Record<string, CheckState> = {};
      for (const c of list) {
        blocked[locatorKeyOf(c)] = {
          state: 'done',
          facts: { ok: false, message: '这条记录还没有页面地址（url）：先填上页面地址，再回来点「生成候选」' }
        };
      }
      setChecks(blocked);
      setNotice('没有页面地址就没法校验命中几个 —— 候选可以看，但不能采纳。先把这条记录的页面地址填上。');
      return;
    }

    setVerifying(true);
    setNotice('');
    let sessionUp = false;
    let startFailed = '';
    for (const c of list) {
      if (!alive.current) return;
      const key = locatorKeyOf(c);
      if (startFailed) {
        setChecks((prev) => ({ ...prev, [key]: { state: 'done', facts: { ok: false, message: startFailed } } }));
        continue;
      }
      setChecks((prev) => ({ ...prev, [key]: { state: 'checking' } }));
      const res = sessionUp
        ? await request('sniffHighlight', { name, mode: c.mode, selector: c.selector, browser })
        : await request('sniffStart', { url, name, mode: c.mode, selector: c.selector, browser });
      if (!alive.current) return;
      if (!sessionUp) {
        if (res && res.ok === true) sessionUp = true;
        else startFailed = String((res && res.message) || '浏览器没起来，或者这个地址打不开');
      }
      const facts: CheckFacts = startFailed ? { ok: false, message: startFailed } : (res && typeof res === 'object' ? res : { ok: false, message: '后端没回任何东西' });
      setChecks((prev) => ({ ...prev, [key]: { state: 'done', facts } }));
    }
    setVerifying(false);
    // 这一轮结束就把浏览器收掉：候选已经校验完，留着窗口只会让人以为它在等什么。
    // sniff:stop 是幂等的，面板关掉 / 组件卸载时还会再收一次（那边是 fire-and-forget）。
    await request('sniffStop');
  };

  /** 要候选：一段 HTML → 2~3 条 → 立刻逐个校验 */
  const generate = async () => {
    if (busy || verifying) return;
    const text = html.trim();
    if (!text) {
      setError('先粘一段 HTML：在 DevTools 里对着目标元素右键 → Copy → Copy element，把复制到的内容粘进上面的框');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    setCands([]);
    setChecks({});
    setMeta(null);
    setAdoptedKey('');
    setAt(Date.now());

    const res = await request('aiSuggestLocators', {
      html: text,
      elementName: elementName.trim(),
      pageName: String(pageName || '').trim(),
      pageUrl: String(pageUrl || '').trim()
    });
    if (!alive.current) return;
    setBusy(false);
    setMeta(res && res.meta ? res.meta : null);

    if (!res || res.ok !== true) {
      setError(failTextOf(res));
      return;
    }
    const list = candidatesFromReply(res);
    setCands(list);
    if (!list.length) {
      setError('通道说成功了，但回包里一条候选都没有（这条不该发生，记一下客户端的版本号）');
      return;
    }
    await verifyAll(list);
  };

  const adopt = (c: LocatorCandidate) => {
    const key = locatorKeyOf(c);
    if (adoptedKey === key) return;
    const verdict = verdictOf(checks[key] && checks[key].facts);
    if (!verdict.usable) return;
    /* 撞名就加序号：绝不覆盖编辑器里已有的那一行（uniqueName 的判据在单测里） */
    const row = adoptRowOf(c, uniqueName(elementName.trim() || 'el1', props.takenNames || []));
    props.onAdopt(row);
    setAdoptedKey(key);
    setNotice('已插入一行（「' + row.name + '」·' + row.mode + '）。保存仍走编辑器原来的「保存」按钮，这一步没有写库。');
  };

  const close = () => {
    alive.current = false;
    stopBrowser();
    props.onClose();
  };

  /* canCall 为假：整块不渲染（不是灰按钮、不是禁用提示） */
  if (!props.canCall) return null;
  if (!open) return null;

  const warnings: string[] = meta && Array.isArray(meta.warnings) ? meta.warnings.map((w: any) => String(w || '')).filter(Boolean) : [];

  return (
    <Modal
      open={open}
      title="AI 定位建议"
        /* v1.2.0：780 收进四档，取最近的 lg(720)（780 距离 720 更近） */
        width={DIALOG_W.lg}
      onCancel={close}
      footer={null}
      destroyOnClose
    >
      <div style={BODY}>
        <div style={{ marginBottom: 8 }}>
          粘一段 <b>HTML 片段</b>（不是整页 DOM）：DevTools 里对着目标元素右键 → <b>Copy</b> → <b>Copy element</b>，
          把复制到的内容粘进下面。候选出来后会<b>逐个跑一次实时校验</b>，只有<b>命中唯一一个</b>的才能采纳。
        </div>
        <div style={HINT}>
          片段在发出去之前会强制脱敏（主机名 / 手机号 / 本地路径 / 密钥一律打码），内部域名和设备信息不会原样外发。
        </div>
      </div>

      <Input.TextArea
        rows={8}
        value={html}
        onChange={(e) => setHtml(e.target.value)}
        placeholder={'<div class="login-form">\n  <input id="username" name="username" type="text" />\n  <button type="submit">登录</button>\n</div>'}
        style={Object.assign({}, MONO, { marginTop: 10 })}
      />

      <Space size={8} style={{ marginTop: 10, width: '100%' }} wrap>
        <Input
          size="small"
          value={elementName}
          onChange={(e) => setElementName(e.target.value)}
          placeholder="元素名（可选，例如 usernameInput）"
          style={{ width: 260 }}
        />
        <Button size="small" type="primary" loading={busy} disabled={busy || verifying} onClick={generate}>
          生成候选
        </Button>
        <Button size="small" onClick={() => setHtml('')} disabled={!html || busy || verifying}>
          清空
        </Button>
        <span style={HINT}>
          {String(pageUrl || '').trim() ? '校验目标：' + String(pageUrl).trim() : '这条记录还没填页面地址（url），候选能看但没法校验'}
        </span>
      </Space>

      {error ? (
        <div style={{ marginTop: 10 }} role="alert">
          <Tag color="red" style={{ fontSize: 11 }}>
            没拿到
          </Tag>
          <span style={{ fontSize: 12, whiteSpace: 'pre-wrap', lineHeight: 1.7 }}>{error}</span>
        </div>
      ) : null}

      {notice ? (
        <div style={{ marginTop: 10, fontSize: 12, color: 'var(--text-2)' }}>{notice}</div>
      ) : null}

      {warnings.length ? (
        <div style={{ marginTop: 10, padding: '8px 10px', background: 'var(--warn-bg, #fffbe6)', border: '1px solid var(--warn-line, #ffe58f)', borderRadius: 6 }}>
          {warnings.map((w, i) => (
            <div key={i} style={{ fontSize: 11.5, lineHeight: 1.7, color: 'var(--warning)' }}>
              ⚠ {w}
            </div>
          ))}
        </div>
      ) : null}

      {meta ? (
        <div style={{ marginTop: 10 }}>
          <AiSourceMark
            source="定位建议"
            model={String(meta.model || '')}
            at={at}
            refLabel={String(pageName || '').trim() || '页面元素'}
            refId={String(pageUrl || '').trim() || '（没填页面地址）'}
            ms={Number(meta.ms) || undefined}
            note="只当线索用：每条都跑过实时校验，以页面上框出来的为准"
          />
          {meta.hits ? <div style={HINT}>外发前脱敏：{String(meta.hits)}</div> : null}
        </div>
      ) : null}

      {verifying ? (
        <div style={{ marginTop: 10, fontSize: 12, color: 'var(--text-2)' }}>正在用实时校验逐个核对（第一个会拉起浏览器，后面复用这个会话）…</div>
      ) : null}

      {cands.map((c) => {
        const key = locatorKeyOf(c);
        const check = checks[key];
        const facts = check && check.facts;
        const verdict = verdictOf(facts);
        const checking = !!check && check.state === 'checking';
        return (
          <div key={key} className="ai-locator-candidate" style={CARD} data-ai-locator-candidate="1">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <Tag color="blue" style={{ fontSize: 11, marginInlineEnd: 0 }}>
                {LOCATOR_MODE_LABEL[c.mode] || c.mode}
              </Tag>
              <code style={Object.assign({}, MONO, { flex: 1, minWidth: 0 })}>{c.selector}</code>
              <Tag
                color={verdict.tone === 'ok' ? 'green' : verdict.tone === 'bad' ? 'red' : 'default'}
                style={{ fontSize: 11, marginInlineEnd: 0 }}
              >
                {checking ? '校验中…' : hitTextOf(facts)}
              </Tag>
            </div>

            {c.reason ? <div style={{ marginTop: 4, fontSize: 11.5, color: 'var(--text-3)', lineHeight: 1.7 }}>{c.reason}</div> : null}

            {/*
              校验结论**必须常驻可见**：
              「能用」写清理由，「不能用」用红色 + 一段原因（不是把按钮灰掉就算完）。
              规划原话：「校验失败的候选必须在视觉上明确『不能用』，不能只是灰色」。
            */}
            <div
              className={'ai-locator-verdict ' + (verdict.usable ? 'is-usable' : 'is-unusable')}
              style={{
                marginTop: 6,
                fontSize: 12,
                lineHeight: 1.7,
                color: verdict.tone === 'bad' ? 'var(--danger)' : verdict.tone === 'ok' ? 'var(--primary-text, var(--primary))' : 'var(--text-3)'
              }}
              data-ai-locator-verdict={verdict.usable ? 'usable' : 'unusable'}
            >
              {verdict.tone === 'bad' ? '✗ ' : verdict.tone === 'ok' ? '✓ ' : ''}
              <b>{verdict.label}</b>
              {verdict.why ? '：' + verdict.why : ''}
            </div>

            <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {/*
                按钮只在「校验通过」时可用；不通过时按钮**保留在界面上**但disabled，
                旁边那句红字说明原因 —— 直接隐藏按钮会让人以为「这条还没校验完」。
              */}
              <Tooltip title={verdict.usable ? '插一行到下面的元素表格（不保存，保存仍走编辑器的「保存」）' : verdict.why}>
                <Button size="small" type={verdict.usable ? 'primary' : 'default'} disabled={!verdict.usable} onClick={() => adopt(c)}>
                  {adoptedKey === key ? '已采纳' : '采纳'}
                </Button>
              </Tooltip>
              {!verdict.usable ? (
                <span style={{ fontSize: 11.5, color: 'var(--danger)' }}>不能用 —— 原因见上面那行</span>
              ) : (
                <span style={{ fontSize: 11.5, color: 'var(--text-3)' }}>校验通过：命中 1 个且可见</span>
              )}
            </div>
          </div>
        );
      })}

      <div style={{ marginTop: 12, textAlign: 'right' }}>
        <Button size="small" onClick={close}>
          关闭
        </Button>
      </div>
    </Modal>
  );
}
