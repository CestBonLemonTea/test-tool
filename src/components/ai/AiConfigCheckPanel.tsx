import React, { useEffect, useRef, useState } from 'react';
import { Button } from 'antd';
import api from '../../api';
import { toast } from '../../msg';
import { canCall, capabilityInfo, describeState } from '../../../shared/aiConfig';
import { aiConfigVersion, subscribeAiConfigChanged } from './aiCapabilityEvents';
import AiSourceMark from './AiSourceMark';
import AiUnavailableHint, { type AiUnavailableReason } from './AiUnavailableHint';
import { formatWhen } from './reviewText';
import { errorTextOf as genericErrorTextOf } from './explainText';

/**
 * 只读 AI「测试配置检查」（第二批只读 AI · v1.6.0）—— 测试配置页的落点。
 *
 * 规矩跟 AiReviewPanel 一致：
 *   1. 没配就整个消失（unknown 不渲染；不可用给 AiUnavailableHint 说明原因）；
 *   2. 挂载 / 配置版本变化 / 换了一份配置，都重新判一次可用性，不做全局缓存；
 *   3. 只读：不写库、不改配置，唯一的动作是「复制」把结果拼成纯文本；
 *   4. 不弹对话框、不跳页：结果原地展开，按钮进 loading 防连点；
 *   5. 错要分层：配置问题、能力开关、模型回复格式各说各的，主进程 message 原文照显。
 *
 * 为什么这里**只用 useState / useRef / useEffect**：界面套件可能拿极简 hooks
 * 运行时来跑这个组件，它只认这三个，带缓存语义的那几个钩子一概别上。
 */

export type AiConfigCheckPanelProps = {
  /** config.yaml 原文（主角：没有它后端会直接回 no-config，面板也不渲染） */
  yaml?: string;
  /** testng.xml 原文（可选，有就一起给模型看） */
  testng?: string;
  /** 配置文件名（给模型当上下文、界面显示用），缺省 config.yaml */
  fileName?: string;
};

/** 一条配置检查意见：part 说的是 config.yaml 还是 testng.xml；line 为 0 表示位置未知 */
export type ConfigCheckIssue = { part: 'yaml' | 'testng'; line: number; problem: string; fix: string };

export type ConfigCheckMeta = {
  model?: string;
  ms?: number;
  /** 脱敏摘要（主进程 summarizeHits 生成） */
  hits?: string;
  /** 非空 = 这次是降级路径跑的，用户得知道 */
  warnings?: string[];
};

export type ConfigCheckResult = {
  ok: boolean;
  code?: string;
  message?: string;
  issues: ConfigCheckIssue[];
  meta: ConfigCheckMeta;
};

/** part 字段翻成人话：config.yaml / testng.xml */
export function partLabelOf(part: string): string {
  return part === 'testng' ? 'testng.xml' : 'config.yaml';
}

/**
 * 本通道特有的错误码文案；其余（not-configured / timeout / network / http-NNN …）
 * 复用 explainText 的既有分层，不在这里另写一套。
 */
const CONFIG_ERROR_TEXT: Record<string, { title: string; hint: string }> = {
  'no-config': {
    title: '还没有 config.yaml 原文可检查',
    hint: '先在测试配置页把「根地址」填上，让右边出现 config.yaml 预览，再来让模型只读看一遍。'
  },
  'capability-off': {
    title: '「测试配置检查」这条能力在设置里关着',
    hint: '到 设置 → AI 接入 里把「测试配置检查」这一项的开关打开（总开关开着、单条能力关着也会这样），再回来点一次。'
  },
  'parse-failed': {
    title: '模型回的话没按约定格式来',
    hint: '通常是它没照着 JSON 格式输出。再点一次一般就好；每次都这样说明这个模型跟这套提示词不合，换一个模型试试。'
  },
  'bad-response': {
    title: '模型这次没给出能用的回复',
    hint: '上面那行原文写了它回了什么（不是 JSON、空响应、或服务端报错）。再点一次；每次都这样，先看原文，再换个模型试试。'
  },
  exception: {
    title: '调用通道时出了意外',
    hint: '再点一次；一直都这样就把下面那行原文记下来，多半是主进程故障。'
  }
};

/** 按 code 给出「这是哪一类 + 先干嘛」；认不出的落 explainText 的兜底文案，不许只显示「出错了」 */
export function configErrorTextOf(code: string): { title: string; hint: string } {
  const own = CONFIG_ERROR_TEXT[String(code || '')];
  if (own) return own;
  return genericErrorTextOf(code);
}

/** 只留「part 认得、problem 非空」的条目：脏数据一律当没有（不炸、不编） */
export function cleanConfigIssues(raw: any): ConfigCheckIssue[] {
  if (!Array.isArray(raw)) return [];
  const out: ConfigCheckIssue[] = [];
  for (const it of raw) {
    if (!it || typeof it !== 'object' || Array.isArray(it)) continue;
    const part = (it as any).part;
    if (part !== 'yaml' && part !== 'testng') continue;
    const problemRaw = (it as any).problem;
    const problem = String(problemRaw === undefined || problemRaw === null ? '' : problemRaw).trim();
    if (!problem) continue;
    const fixRaw = (it as any).fix;
    const fix = fixRaw === undefined || fixRaw === null ? '' : String(fixRaw).trim();
    const n = Number((it as any).line);
    const line = Number.isFinite(n) && n >= 0 && Math.floor(n) === n ? n : 0;
    out.push({ part, line, problem, fix });
  }
  return out;
}

/** 通道回来的东西整形一次：缺字段不炸；失败分支也照带 issues / meta，不许把已有信息吃掉 */
export function normalizeConfigCheck(r: any): ConfigCheckResult {
  if (!r || typeof r !== 'object') {
    return { ok: false, code: 'bad-response', message: '通道没回任何东西', issues: [], meta: {} };
  }
  const meta = r.meta && typeof r.meta === 'object' ? r.meta : {};
  if (r.ok === true) {
    return { ok: true, code: 'ok', issues: cleanConfigIssues(r.issues), meta };
  }
  return {
    ok: false,
    code: r.code || 'bad-response',
    message: r.message ? String(r.message) : '',
    issues: cleanConfigIssues(r.issues),
    meta
  };
}

/**
 * canCall(cfg, 'configReview') 为假时，说清「为什么现在不能点」：
 *   · 总开关关着 → off
 *   · 总开关开着但缺地址 / 模型名 / 密钥 → 直接说缺哪个（describeState 的原文）
 *   · 三项都齐、还是不能调 → 只可能是「测试配置检查」这条能力自己关着
 */
export function unavailableReasonOf(cfg: any, label: string): AiUnavailableReason {
  const st = describeState(cfg || {});
  if (st.tone === 'off') return { kind: 'off' };
  if (st.tone === 'warn') return { kind: 'missing', text: st.text };
  return { kind: 'missing', text: '「' + label + '」这条能力在设置里关着' };
}

export type CopyConfigCheckInput = {
  fileName: string;
  /** 发起时间（毫秒戳） */
  at: number;
  meta?: ConfigCheckMeta;
  issues: ConfigCheckIssue[];
  /** 额外说明（比如「这次没完全成功」），有就单独占一行 */
  extraNote?: string;
};

/** 复制出去的纯文本：第一行写明「模型生成，以人判断为准」，再是对象 / 模型 / 时间，最后逐条编号 */
export function buildConfigCheckText(input: CopyConfigCheckInput): string {
  const lines: string[] = [];
  lines.push('测试配置检查（模型生成，仅供参考，以人判断为准）');
  lines.push('配置：' + (String(input.fileName || '').trim() || 'config.yaml'));
  const meta = input.meta || {};
  const ms = typeof meta.ms === 'number' && meta.ms > 0 ? ' · 耗时 ' + (meta.ms / 1000).toFixed(1) + ' 秒' : '';
  lines.push('模型：' + (meta.model || '没回') + ' · 发起于 ' + formatWhen(input.at) + ms);
  if (String(meta.hits || '').trim()) lines.push('外发前已脱敏：' + String(meta.hits).trim());
  const warnings = (Array.isArray(meta.warnings) ? meta.warnings : []).map((w) => String(w || '').trim()).filter(Boolean);
  if (warnings.length) lines.push('降级提示：' + warnings.join('；'));
  if (String(input.extraNote || '').trim()) lines.push(String(input.extraNote).trim());

  if (!input.issues.length) {
    lines.push('');
    lines.push('（模型没有指出问题）');
    return lines.join('\n');
  }
  input.issues.forEach((it, i) => {
    lines.push('');
    lines.push(i + 1 + '. [' + partLabelOf(it.part) + '] ' + (it.line > 0 ? '第 ' + it.line + ' 行' : '位置未知'));
    lines.push('   问题：' + it.problem);
    if (it.fix) lines.push('   建议：' + it.fix);
  });
  return lines.join('\n');
}

export default function AiConfigCheckPanel(props: AiConfigCheckPanelProps) {
  const yaml = String(props.yaml === undefined || props.yaml === null ? '' : props.yaml);
  const testng = String(props.testng === undefined || props.testng === null ? '' : props.testng);
  const fileName = String(props.fileName || '').trim() || 'config.yaml';

  /** 输入指纹：配置内容或文件名变了，就把上一条结果清掉、重新判一次可用性 */
  const inputKey = 'config|' + fileName + '|' + testng + '|' + yaml;
  /** 没有 config.yaml 原文就没什么可检查的：整个面板不渲染（testng.xml 只是附带） */
  const ready = !!yaml.trim();

  // 这条通道对应哪条能力开关：测试配置页的「AI 检查配置」归 configReview 管
  const capKey = 'configReview';
  const info = capabilityInfo(capKey);
  const what = info ? info.label : '测试配置检查';

  const [avail, setAvail] = useState<'unknown' | 'yes' | 'no'>('unknown');
  const [why, setWhy] = useState<AiUnavailableReason | null>(null);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<ConfigCheckResult | null>(null);
  const [startedAt, setStartedAt] = useState(0);
  const [open, setOpen] = useState(true);
  const busy = useRef(false);

  // 配置版本：设置页保存 AI 配置后 +1，正在展示的面板据此立刻重查一次开关，被关掉就马上收起。
  const [cfgVer, setCfgVer] = useState(0);
  useEffect(() => {
    const off = subscribeAiConfigChanged(() => setCfgVer(aiConfigVersion()));
    return off;
  }, []);

  useEffect(() => {
    if (!ready) return;
    let alive = true;
    setResult(null);
    setOpen(true);
    setAvail('unknown');
    (async () => {
      try {
        const cfg = await api.aiConfig();
        if (!alive) return;
        if (canCall(cfg, capKey)) {
          setAvail('yes');
        } else {
          setAvail('no');
          setWhy(unavailableReasonOf(cfg, what));
        }
      } catch (e: any) {
        if (alive) {
          setAvail('no');
          setWhy({ kind: 'error', text: String((e && e.message) || e || '读取配置失败') });
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [inputKey, cfgVer, ready]);

  async function run() {
    if (busy.current) return;
    busy.current = true;
    const at = Date.now();
    setLoading(true);
    setResult(null);
    setOpen(true);
    try {
      let cfg: any;
      try {
        cfg = await api.aiConfig();
      } catch (e: any) {
        const text = String((e && e.message) || e || '读取配置失败');
        setAvail('no');
        setWhy({ kind: 'error', text });
        toast(text, 'warning');
        return;
      }
      // 点按钮时再判一次：挂载时开着、点的这一下可能已经被设置页关掉了
      if (!cfg || !canCall(cfg, capKey)) {
        setAvail('no');
        const reason = unavailableReasonOf(cfg || {}, what);
        setWhy(reason);
        toast(reason.kind === 'off' ? describeState(cfg || {}).text : reason.text, 'warning');
        return;
      }
      const r = await api.aiReviewConfig({ yaml, testng, fileName });
      setStartedAt(at);
      setResult(normalizeConfigCheck(r));
    } catch (e: any) {
      setStartedAt(at);
      setResult({ ok: false, code: 'exception', message: e && e.message ? e.message : String(e), issues: [], meta: {} });
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }

  if (!ready) return null;
  if (avail !== 'yes') {
    if (avail === 'unknown') return null;
    return <AiUnavailableHint reason={why || { kind: 'off' }} what={what} />;
  }

  const issues = result ? result.issues : [];
  const hasContent = !!result && (result.ok === true || issues.length > 0);
  const meta: ConfigCheckMeta = (result && result.meta) || {};
  const hits = String(meta.hits || '').trim();
  const warnings = (Array.isArray(meta.warnings) ? meta.warnings : []).map((w) => String(w || '').trim()).filter(Boolean);
  const errText = configErrorTextOf(String((result && result.code) || ''));

  const copy = async () => {
    if (!result || !hasContent) return;
    const text = buildConfigCheckText({
      fileName,
      at: startedAt || Date.now(),
      meta,
      issues,
      extraNote: result.ok === false && issues.length ? '（这次没完全成功，下面能看到的条目先当线索看）' : ''
    });
    try {
      await api.copy(text, false);
      toast('已复制');
    } catch (e: any) {
      toast('复制失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  return (
    <div className="ai-review">
      <div className="ai-review-head">
        <Button size="small" loading={loading} onClick={run}>
          {result ? '再检查一次' : '让模型检查配置'}
        </Button>
        <span className="ai-review-hint">
          拿 config.yaml{testng.trim() ? ' 和 testng.xml' : ''} 只读问一次模型 · 只读，不会改你的配置
        </span>
        {hasContent ? (
          /* 纯文字按钮：不挂图标 */
          <Button className="ai-review-copy" type="text" size="small" onClick={copy}>
            复制
          </Button>
        ) : null}
        {hasContent ? (
          <Button type="link" size="small" onClick={() => setOpen((v) => !v)}>
            {open ? '收起' : '展开'}
          </Button>
        ) : null}
      </div>

      {result ? (
        <div className="ai-review-body">
          <AiSourceMark
            source="测试配置检查"
            model={String(meta.model || '')}
            at={startedAt || Date.now()}
            refLabel="配置"
            refId={fileName}
            ms={meta.ms}
          />

          {!result.ok && !issues.length ? (
            <div className="ai-review-error">
              <div className="ai-review-error-title">{errText.title}</div>
              {result.message ? <div className="ai-review-error-msg">{result.message}</div> : null}
              <div className="ai-review-error-hint">{errText.hint}</div>
            </div>
          ) : null}

          {open ? (
            result.ok === true && issues.length === 0 ? (
              <div className="ai-review-empty">
                模型检查完了，没有发现能直接证明的问题。这只说明它没看出来，不代表配置一定没问题 —— 拿不准的地方自己再核一遍。
              </div>
            ) : issues.length ? (
              <ul className="ai-review-list">
                {issues.map((it, i) => (
                  <li className="ai-review-item" key={i}>
                    <span className="ai-review-line">
                      {partLabelOf(it.part)} · {it.line > 0 ? '第 ' + it.line + ' 行' : '位置未知'}
                    </span>
                    <div className="ai-review-texts">
                      <div className="ai-review-problem">{it.problem}</div>
                      {it.fix ? <div className="ai-review-fix">建议：{it.fix}</div> : null}
                    </div>
                  </li>
                ))}
              </ul>
            ) : null
          ) : null}

          {!result.ok && issues.length && open ? <div className="ai-review-error-msg">{result.message}</div> : null}

          {hits ? <div className="ai-review-note">外发前已脱敏：{hits}</div> : null}
          {warnings.length ? (
            <div className="ai-review-warn">
              这次是降级路径跑的：
              {warnings.map((w, i) => (
                <div className="ai-review-warn-item" key={i}>
                  {w}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
