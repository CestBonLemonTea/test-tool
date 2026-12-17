import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from 'antd';
import { CopyOutlined } from '@ant-design/icons';
import api from '../../api';
import { toast } from '../../msg';
import { canCall, describeState } from '../../../shared/aiConfig';
import { aiConfigVersion, subscribeAiConfigChanged } from './aiCapabilityEvents';
import { fmtTime } from '../../utils';
import AiSourceMark from './AiSourceMark';
import AiUnavailableHint, { type AiUnavailableReason } from './AiUnavailableHint';

/**
 * 「压测报告解读」—— 失败聚类注脚的前端落点（`docs/AI功能说明.md` §4 压测报告解读）。
 *
 * 落点：报告页「失败聚类」那一块的**正下方**。用户在看着聚类结果点它，
 * 放到页头就等于让他先相信一份自己还没看的东西。
 *
 * 七条不能破的规矩：
 *   1. **没配就整块消失**：`canCall` 为假时这里返回 null —— 一个 DOM 节点都不出现。
 *      这条不是为了好看，是阶段 5 的验收原话：「关掉开关后报告页与现在逐像素一致」。
 *      所以这块也**不许给外层加 margin / padding**（版式由自己内部的 padding 撑），
 *      更不许为了给它腾位置去改原有聚类卡的间距。
 *   2. **只加，不改**：注脚挂在每张聚类卡下面，聚类卡自己的 pattern、命中数、
 *      样本、用例列表一个字都不动 —— 那是既有算法算出来的结论，模型只配加批注。
 *   3. **只发聚合摘要**：界面只传每类的 key / 命中数 / 几条样本，**不传整份报告**。
 *      脱敏在主进程那一侧（forDigest 白名单），界面这里不做、也不假装做。
 *   4. **来源看得出来**：每条注脚前面是 AiSourceMark（「模型生成」），
 *      灰字说明写的是「批注」不是「结论」。
 *   5. **只读 + 一个「复制」**：不写库、不改记录、不碰报告；唯一的产出是复制出来的纯文本。
 *   6. **一次请求覆盖全部类**：不按类循环发请求（贵、慢，而且模型看不到彼此）。
 *   7. **错要分层**：`no-clusters`（没有可解读的类，先解析报告）和 `parse-failed`
 *      （模型回的不合格，别当注脚读）必须分开说，混在一起用户会以为功能坏了。
 *
 * 为什么本文件不 import `shared/aiPrompts.js`：那是个 CJS 模块，esbuild 摇不了树，
 * 只要有一条 import 边，整套提示词（三份 system 文本）就会被打进 dist/app.js。
 * 注脚在这边只是字符串，一个提示词常量都用不上。
 */

/** 交给主进程的一类（**只有聚合摘要**，没有整份报告、没有用例列表） */
export type ClusterNoteInput = {
  key: string;
  count: number;
  /** 这一类占全部失败用例的百分比；没有就不传（不写 0%，那会被当成真值） */
  errorRate?: number;
  samples: string[];
};

/** 一类注脚（字段名是通道契约里的，别改名） */
export type ClusterNote = { key: string; note: string; where: string };

/** 通道回来的元信息（只用来画来源标记与降级提示） */
export type ClusterNotesMeta = {
  model?: string;
  ms?: number;
  hits?: string;
  warnings?: string[];
};

export type ClusterNotesResult = {
  ok: boolean;
  code?: string;
  message?: string;
  notes?: ClusterNote[];
  meta?: ClusterNotesMeta;
};

/** 交回报告页的东西：注脚 + 来源标记要用的那几项（页面自己排版，本组件不碰卡片结构） */
export type ClusterNotesHandoff = {
  notes: ClusterNote[];
  model: string;
  /** 发起时间（点按钮那一刻） */
  at: number;
  ms?: number;
};

/**
 * 按 code 分层的文案：`title` 说「这是哪一类」，`hint` 说「先干嘛」。
 * 主进程给的 `message` 原文在界面上单独一行照显，这里不替它改口。
 *
 * 这张表**只覆盖本通道自己的 code**（no-clusters 是阶段 5 独有的）：
 * 其余通用 code（timeout / network / http-NNN / parse-failed）的措辞逻辑跟阶段 2
 * 是同一套，但那边在 explainText.ts、本轮不许动，所以这里写一份并集。
 */
const ERROR_TEXT: Record<string, { title: string; hint: string }> = {
  'not-configured': {
    title: '模型没配好，这次没发出去',
    hint: '到设置页的「AI 接入」里把开关打开，地址、模型名填全；要密钥的协议还得填密钥。'
  },
  blocked: {
    title: '这批样本被外发策略拦住了',
    hint: '报告里有一类内容标着「不外发」，那整批就一个字节都不出去。先看是哪条记录被标了，再决定要不要放行。'
  },
  'no-clusters': {
    title: '没有可解读的失败聚类',
    hint: '报告里没有失败用例，或者还没解析出聚类结果。先在页面上点「扫描」/「解析」，等聚类卡片出来再点这里。'
  },
  timeout: {
    title: '模型在超时时间里没回话',
    hint: '多半是模型慢或者网络卡。过一会儿再点一次；两次都一样就换个更快的模型。'
  },
  network: {
    title: '请求没发到服务端',
    hint: '查两件事：服务地址填的对不对、这台机器能不能访问那个地址（公司网络、代理、本机 Ollama 有没有起来）。'
  },
  'bad-response': {
    title: '模型这次没给出能用的回复',
    hint: '上面那行原文写了它回了什么（不是 JSON、空响应、或服务端报错）。再点一次；每次都这样，先看原文，再换个模型试试。'
  },
  'parse-failed': {
    title: '模型回的话解析不出注脚',
    hint: '通常是它没按 JSON 格式输出，或者自己造了类名（造出来的一律丢掉）。再点一次一般就好；每次都这样说明这个模型跟这套提示词不合。'
  }
};

function httpHint(status: number): string {
  if (status === 401 || status === 403) return '密钥不对、或者这个密钥没有调这个模型的权限。';
  if (status === 404) return '地址或模型名写错了（有的服务要带 /v1，有的不要）。';
  if (status === 429) return '被限流了，等一会儿再点。';
  if (status >= 500) return '对方服务自己的问题，跟这份报告无关，隔一阵再试。';
  return '看上面那行原文，状态码能说明是哪一步挂的。';
}

/** ok:false 时按 code 给出「哪一类 + 先干嘛」；认不出的 code 也不许只显示「出错了」 */
export function clusterNotesErrorText(code: string): { title: string; hint: string } {
  const m = /^http-(\d{3})$/.exec(String(code || ''));
  if (m) return { title: '服务端回了 HTTP ' + m[1], hint: httpHint(Number(m[1])) };
  const hit = ERROR_TEXT[String(code || '')];
  if (hit) return hit;
  return {
    title: '没拿到能用的注脚',
    hint: '这次是意外情况。再点一次；一直都这样就把上面那行原文记下来。'
  };
}

/** 通道回来的东西整形一次：缺字段不炸，一律变成界面上看得懂的结构 */
export function normalizeClusterNotes(r: any): ClusterNotesResult {
  if (!r || typeof r !== 'object') return { ok: false, code: 'bad-response', message: '通道没回任何东西', notes: [], meta: {} };
  const notes = (Array.isArray(r.notes) ? r.notes : [])
    .map((n: any) => ({
      key: String((n && n.key) || ''),
      note: String((n && n.note) || ''),
      where: String((n && n.where) || '')
    }))
    .filter((n: ClusterNote) => n.key && n.note && n.where);
  if (r.ok === true) return { ok: true, code: 'ok', message: r.message ? String(r.message) : '', notes, meta: r.meta || {} };
  return {
    ok: false,
    code: r.code ? String(r.code) : 'bad-response',
    message: r.message ? String(r.message) : '',
    notes,
    meta: r.meta || {}
  };
}

/**
 * 复制出去的纯文本：贴进缺陷单要能自证是「机器加的批注」+ 对得回哪一类。
 * 空注脚不占位（和界面上看到的一致）。
 */
export function buildClusterNotesText(input: {
  reportName: string;
  total: number;
  at: number;
  meta?: ClusterNotesMeta;
  notes: ClusterNote[];
  /** key → 聚类里的模式（人认得出的那个），用来给每段起标题 */
  patternOf?: (key: string) => string;
}): string {
  const meta = input.meta || {};
  const lines: string[] = [];
  lines.push('失败聚类注脚（模型生成，只作批注，以人判断为准）');
  lines.push('报告：' + (input.reportName || '(未提供)') + ' · 共 ' + input.total + ' 类失败');
  const took = typeof meta.ms === 'number' && meta.ms > 0 ? ' · 耗时 ' + (meta.ms / 1000).toFixed(1) + ' 秒' : '';
  lines.push('模型：' + (meta.model || '没回') + ' · 发起于 ' + fmtTime(input.at, true) + took);
  if (String(meta.hits || '').trim()) lines.push('外发前已脱敏：' + String(meta.hits).trim());
  const warnings = (meta.warnings || []).map((w) => String(w || '').trim()).filter(Boolean);
  if (warnings.length) lines.push('降级提示：' + warnings.join('；'));
  lines.push('说明：聚类结论（模式 / 命中数）没动过，下面只是模型补的注脚。');

  input.notes.forEach((n, i) => {
    const pattern = input.patternOf ? String(input.patternOf(n.key) || '') : '';
    lines.push('');
    lines.push('【' + (i + 1) + '】' + (pattern || n.key));
    lines.push('大概率：' + n.note);
    lines.push('先看：' + n.where);
  });
  return lines.join('\n');
}

/** 从样本里猜一次技术栈：只影响提示词里的一句话，猜错也不影响结论 */
export function langOfSamples(samples: string[]): 'java' | 'other' {
  const text = (Array.isArray(samples) ? samples : []).join('\n');
  return /java\.|at [a-z][\w.$]*\(|NullPointerException|AssertionFailedError|java\.lang\./i.test(text) ? 'java' : 'other';
}

export type AiClusterNotesPanelProps = {
  /** 每类的聚合摘要（**不含整份报告**） */
  clusters: ClusterNoteInput[];
  /** 报告名（只用于文案与来源标记，不参与判断） */
  reportName: string;
  /** 注脚交回页面（null = 清空）：页面负责把每行贴到对应聚类卡下面 */
  onNotes: (value: ClusterNotesHandoff | null) => void;
};

/** 一类一块，key 变了就清空（换了报告/重新解析后，旧注脚对不上新聚类） */
function signatureOf(clusters: ClusterNoteInput[]): string {
  return (Array.isArray(clusters) ? clusters : []).map((c) => c.key + '#' + c.count).join('|');
}

export default function AiClusterNotesPanel({ clusters, reportName, onNotes }: AiClusterNotesPanelProps) {
  /**
   * 能不能调：'unknown' 是「还没读到」，这时候**什么都不渲染**。
   * 先画一个按钮再让它消失，会出现「点了没反应」那一下。
   */
  const [avail, setAvail] = useState<'unknown' | 'yes' | 'no'>('unknown');
  /** v0.100.3：不可用时也要说清原因，别再静默消失 */
  const [why, setWhy] = useState<AiUnavailableReason | null>(null);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<ClusterNotesResult | null>(null);
  /** 发起时间（点按钮那一刻），来源标记显示的是它 */
  const [startedAt, setStartedAt] = useState(0);
  /** 防连点：setState 是异步的，光靠 disabled 挡不住同一帧里的第二次点击 */
  const busy = useRef(false);
  /** onNotes 每次渲染都是新的函数引用，放进 effect 依赖会死循环，所以走 ref */
  const onNotesRef = useRef(onNotes);
  onNotesRef.current = onNotes;

  const signature = signatureOf(clusters);
  /** 配置版本号：设置页保存 AI 配置后 +1，已经开着的面板据此立刻重判一次开关 */
  const [cfgVer, setCfgVer] = useState(0);
  useEffect(() => {
    const off = subscribeAiConfigChanged(() => setCfgVer(aiConfigVersion()));
    return off;
  }, []);

  useEffect(() => {
    let alive = true;
    setResult(null);
    setAvail('unknown');
    setStartedAt(0);
    onNotesRef.current(null);
    (async () => {
      try {
        const cfg = await api.aiConfig();
        if (!alive) return;
        if (canCall(cfg, 'clusterNotes')) {
          setAvail('yes');
        } else {
          setAvail('no');
          /* describeState 已经能给出精确原因，这里别再扔掉了 */
          const st = describeState(cfg);
          setWhy(st.tone === 'off' ? { kind: 'off' } : { kind: 'missing', text: st.text });
        }
      } catch (e) {
        // 读不到配置：以前直接当「没配」静默消失，现在把故障说出来
        if (alive) {
          setAvail('no');
          setWhy({
            kind: 'error',
            text: String((e && (e as any).message) || e || '读取配置失败'),
          });
        }
      }
    })();
    return () => {
      alive = false;
      /* 面板卸载（切到「用例」视图、离开报告页）时把注脚一起收走：
         否则再切回来会看到一批对不上当前卡片的旧注脚。 */
      onNotesRef.current(null);
    };
  }, [signature, reportName, cfgVer]);

  const run = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    const at = Date.now();
    setLoading(true);
    setResult(null);
    onNotesRef.current(null);
    try {
      /* 点之前再判一次：用户可能刚在设置页把开关关了，而这块是换报告时才重读配置的 */
      const cfg = await api.aiConfig().catch(() => null);
      if (!cfg || !canCall(cfg, 'clusterNotes')) {
        setAvail('no');
        toast(describeState(cfg || {}).text, 'warning');
        return;
      }
      /* 只发聚合摘要：每类的 key / 命中数 / 几条样本；整份报告不出渲染进程 */
      const r = await api.aiClusterNotes({
        clusters,
        reportName,
        lang: langOfSamples(clusters.reduce((acc: string[], c) => acc.concat(c.samples || []), []))
      });
      const shaped = normalizeClusterNotes(r);
      setStartedAt(at);
      setResult(shaped);
      onNotesRef.current(
        shaped.ok && shaped.notes && shaped.notes.length
          ? { notes: shaped.notes, model: String((shaped.meta && shaped.meta.model) || ''), at, ms: shaped.meta && shaped.meta.ms }
          : null
      );
    } catch (e: any) {
      const message = e && e.message ? e.message : String(e);
      setStartedAt(at);
      setResult({ ok: false, code: 'exception', message, notes: [], meta: {} });
      onNotesRef.current(null);
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }, [clusters, reportName]);

  const notes = useMemo(() => (result && result.ok && result.notes ? result.notes : []), [result]);
  const meta: ClusterNotesMeta = (result && result.meta) || {};
  const errText = result && !result.ok ? clusterNotesErrorText(String(result.code || '')) : null;
  const warnings = (meta.warnings || []).map((w) => String(w || '').trim()).filter(Boolean);

  /* 没配就整块不渲染 —— 这一句是阶段 5 验收（关掉开关逐像素一致）的关键 */
  /*
   * v0.100.3：**不再静默消失**。
   * 原来越是配置有问题，面板越是完全不可见 —— 用户分不清「没配」和「没这功能」。
   * 现在留一行说明，配置齐全才是真按钮。
   */
  if (avail !== 'yes') {
    if (avail === 'unknown') return null;
    return <AiUnavailableHint reason={why || { kind: 'off' }} what={"让模型加注脚"} />;
  }

  const copy = async () => {
    if (!notes.length) return;
    const text = buildClusterNotesText({
      reportName,
      total: clusters.length,
      at: startedAt || Date.now(),
      meta,
      notes
    });
    try {
      await api.copy(text, false);
      toast('已复制');
    } catch (e: any) {
      toast('复制失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  return (
    <div className="ai-cluster-notes">
      <div className="ai-cluster-notes-head">
        <Button size="small" loading={loading} onClick={run}>
          {result ? '再解读一次' : '让模型加注脚'}
        </Button>
        <span className="ai-cluster-notes-hint">
          拿这 {clusters.length} 类的错误样本问一次模型 · 只加批注，不动聚类结论 · 只读，不写库
        </span>
        {notes.length ? (
          <Button className="ai-cluster-notes-copy" type="text" size="small" icon={<CopyOutlined />} onClick={copy}>
            复制
          </Button>
        ) : null}
      </div>

      {result ? (
        <div className="ai-cluster-notes-body">
          <AiSourceMark
            source="报告解读"
            model={String(meta.model || '')}
            at={startedAt || Date.now()}
            refLabel="报告"
            refId={reportName || clusters.length + ' 类失败聚类'}
            ms={meta.ms}
            note="这是批注不是结论：聚类结论没动，以人判断为准"
          />

          {/* 失败态：按 code 分层说「哪一类 + 先干嘛」，主进程那句原文单独一行照显 */}
          {!result.ok && errText ? (
            <div className="ai-cluster-notes-error">
              <div className="ai-cluster-notes-error-title">{errText.title}</div>
              {result.message ? <div className="ai-cluster-notes-error-msg">{result.message}</div> : null}
              {errText.hint ? <div className="ai-cluster-notes-error-hint">{errText.hint}</div> : null}
            </div>
          ) : null}

          {/* ok 但一条都没有：说清是「模型没给」而不是「功能坏了」 */}
          {result.ok && !notes.length ? (
            <div className="ai-cluster-notes-empty">模型没给注脚。空手回来也是一次可信的回答，聚类结果本身照样能看。</div>
          ) : null}

          {notes.length ? (
            <div className="ai-cluster-notes-done">
              已给 {notes.length} 类补上注脚（下面每张聚类卡里各一行）：只加不改，命中数和模式按原样。
            </div>
          ) : null}

          {String(meta.hits || '').trim() ? <div className="ai-cluster-notes-hits">外发前已脱敏：{String(meta.hits)}</div> : null}
          {warnings.length ? (
            <div className="ai-cluster-notes-warn">
              这次是降级路径跑的：
              {warnings.map((w, i) => (
                <div className="ai-cluster-notes-warn-item" key={i}>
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

/**
 * 一行注脚：挂在每个聚类卡下面（**紧挨着那一类**，不是攒在页尾）。
 *
 * 结构固定为「来源标记 + 大概率 + 先看」三段，不改聚类卡自己的任何节点：
 * 卡片里的 pattern / 命中数 / 样本 / 用例列表都由报告页原样渲染。
 */
export function ClusterNoteLine({
  note,
  model,
  at,
  ms,
  refLabel,
  refId
}: {
  note: ClusterNote;
  model: string;
  at: number;
  ms?: number;
  refLabel: string;
  refId: string;
}) {
  return (
    <div className="cluster-ai-note" role="note" aria-label="模型加的注脚">
      <AiSourceMark
        source="报告解读"
        model={model}
        at={at}
        refLabel={refLabel}
        refId={refId}
        ms={ms}
        note="只当批注用：聚类结论没动，以人判断为准"
      />
      <div className="cluster-ai-note-line">
        <span className="cluster-ai-note-k">大概率：</span>
        <span className="cluster-ai-note-v">{note.note}</span>
        <span className="cluster-ai-note-k">先看：</span>
        <span className="cluster-ai-note-v">{note.where}</span>
      </div>
    </div>
  );
}
