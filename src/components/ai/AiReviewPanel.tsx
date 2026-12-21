import React, { useEffect, useRef, useState } from 'react';
import { Button, Checkbox } from 'antd';
import api from '../../api';
import { toast } from '../../msg';
import { canCall, describeState } from '../../../shared/aiConfig';
import { aiConfigVersion, subscribeAiConfigChanged } from './aiCapabilityEvents';
import AiSourceMark from './AiSourceMark';
import AiUnavailableHint, { type AiUnavailableReason } from './AiUnavailableHint';
import { buildReviewText, errorTextOf, formatWhen, normalizeReview, type ReviewKind, type ReviewResult } from './reviewText';
import { buildApplyRows, type JmxAiChange, type JmxApplyRow } from './jmxApply';

/**
 * AI 审查（意图审查 / JMX 审查）—— 第一批只读 AI 的前端落点。
 * v1.11.0 起：JMX 审查在压测脚本页多了一段「应用所选」——模型给的每条建议可带一个结构化 edit，
 * 对着当前详情 editable 再校验通过、用户勾选并在页内确认条点确认后，才交回挂载页调既有
 * jmx:writeback（备份 + 乐观锁 + 原子写）。审查通道本身仍是只读；意图审查、以及没给
 * editable / onApplyEdits 的场景（脚本生成页的 JMX 预览）完全不变，只展示文字。
 *
 * 五条规矩跟 AiExplainPanel 一致：
 *   1. 没配就整个消失（unknown 不渲染；不可用给 AiUnavailableHint 说明原因）；
 *   2. 每次挂载 / 切换对象都重新判一次可用性，不做全局缓存；
 *   3. 不写库、不直接改代码：复制与（JMX 可应用时的）写回都各自走既有通道；
 *   4. 不弹对话框、不跳页：结果原地展开，按钮进 loading 防连点；
 *   5. 错要分层：配置问题与能力边界分开说，主进程 message 原文照显。
 *
 * 为什么用受保护 require 的入口在 BricksPanel / ApiBricksPanel 那边：
 * 那两个套件跑的是极简 hooks 运行时（没有记忆化钩子，也不认裸包 dayjs），
 * 所以这里**只用 useState / useRef / useEffect**，别上记忆化钩子。
 */

export type AiReviewPanelProps = {
  /** intent = 代码生成的「意图审查」；jmx = 脚本生成的「JMX 审查」 */
  variant?: 'intent' | 'jmx';
  /** 意图审查：生成的代码（已脱敏由主进程负责） */
  code?: string;
  /** 意图审查：用户想要的步骤（纯文本） */
  steps?: string[];
  /** 意图审查：语言标记（java / python / other） */
  lang?: string;
  /** 意图审查：页面名称 */
  pageName?: string;
  /** JMX 审查：脚本 XML */
  xml?: string;
  /** JMX 审查：文件名 */
  fileName?: string;
  /** JMX 审查：当前详情的可编辑快照（jmx:detail 的 editable，带 stamp）；有它且给了 onApplyEdits 才可应用 */
  editable?: any;
  /** JMX 审查：确认后写回；由压测脚本页提供（复用既有 jmxWriteback 流程）。缺省 = 只读展示 */
  onApplyEdits?: (changes: JmxAiChange[]) => Promise<{ ok: boolean; code?: string; message?: string }>;
};

export default function AiReviewPanel(props: AiReviewPanelProps) {
  const variant: 'intent' | 'jmx' = props.variant === 'jmx' ? 'jmx' : 'intent';
  const kind: ReviewKind = variant === 'intent' ? 'intent' : 'jmx';
  const code = String(props.code === undefined || props.code === null ? '' : props.code);
  const xml = String(props.xml === undefined || props.xml === null ? '' : props.xml);
  const steps = Array.isArray(props.steps) ? props.steps : [];
  const lang = props.lang || '';
  const pageName = props.pageName || '';
  const fileName = props.fileName || '';

  /** 输入指纹：对象变了就把上一条结果清掉、重新判一次可用性 */
  const inputKey = variant === 'jmx' ? 'jmx|' + fileName + '|' + xml : 'intent|' + lang + '|' + pageName + '|' + code + '|' + steps.join('\n');

  const [avail, setAvail] = useState<'unknown' | 'yes' | 'no'>('unknown');
  const [why, setWhy] = useState<AiUnavailableReason | null>(null);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<ReviewResult | null>(null);
  const [startedAt, setStartedAt] = useState(0);
  const [open, setOpen] = useState(true);
  /** 勾选了的、可应用建议的 issue 下标（默认一条都不勾） */
  const [sel, setSel] = useState<number[]>([]);
  /** 页内确认条：点「应用所选（N 项）」后展开，点确认才真正写回 */
  const [confirming, setConfirming] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyFail, setApplyFail] = useState<{ code: string; message: string } | null>(null);
  // 这条审查通道对应哪条能力开关：意图审查 / JMX 审查各关各的
  const capKey: 'intentReview' | 'jmxReview' = variant === 'jmx' ? 'jmxReview' : 'intentReview';
  const busy = useRef(false);
  const applyBusy = useRef(false);

  // 配置版本：设置页保存 AI 配置后 +1，正在展示的审查面板据此立刻重查一次开关，被关掉就马上收起。
  const [cfgVer, setCfgVer] = useState(0);
  useEffect(() => {
    const off = subscribeAiConfigChanged(() => setCfgVer(aiConfigVersion()));
    return off;
  }, []);

  useEffect(() => {
    let alive = true;
    setResult(null);
    setOpen(true);
    setSel([]);
    setConfirming(false);
    setApplyFail(null);
    setAvail('unknown');
    (async () => {
      try {
        const cfg = await api.aiConfig();
        if (!alive) return;
        if (canCall(cfg, capKey)) {
          setAvail('yes');
        } else {
          setAvail('no');
          const st = describeState(cfg);
          setWhy(st.tone === 'off' ? { kind: 'off' } : { kind: 'missing', text: st.text });
        }
      } catch (e) {
        if (alive) {
          setAvail('no');
          setWhy({ kind: 'error', text: String((e && (e as any).message) || e || '读取配置失败') });
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [inputKey, cfgVer]);

  async function run() {
    if (busy.current) return;
    busy.current = true;
    const at = Date.now();
    setLoading(true);
    setResult(null);
    setOpen(true);
    setSel([]);
    setConfirming(false);
    setApplyFail(null);
    try {
      const cfg = await api.aiConfig().catch(() => null);
      if (!cfg || !canCall(cfg, capKey)) {
        setAvail('no');
        toast(describeState(cfg || {}).text, 'warning');
        return;
      }
      const r =
        variant === 'jmx'
          ? await api.aiReviewJmx({ xml, fileName })
          : await api.aiReviewIntent({ code, steps, lang, pageName });
      setStartedAt(at);
      setResult(normalizeReview(r));
    } catch (e: any) {
      setStartedAt(at);
      setResult({ ok: false, code: 'exception', message: e && e.message ? e.message : String(e), issues: [], meta: {} });
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }

  if (avail !== 'yes') {
    if (avail === 'unknown') return null;
    return (
      <AiUnavailableHint
        reason={why || { kind: 'off' }}
        what={variant === 'jmx' ? '让模型只读审查这份 JMX' : '让模型对照意图审查代码'}
      />
    );
  }

  const issues = result ? result.issues : [];
  const hasContent = !!result && (result.ok === true || issues.length > 0);
  const meta = (result && result.meta) || {};
  const hits = String(meta.hits || '').trim();
  const warnings = (meta.warnings || []).map((w) => String(w || '').trim()).filter(Boolean);

  /* ---------------- 应用所选（仅 JMX 审查、且挂载页给了 editable + onApplyEdits） ---------------- */
  const canApply = variant === 'jmx' && !!props.editable && typeof props.onApplyEdits === 'function';
  const applyRows: JmxApplyRow[] = canApply && result && result.ok === true ? buildApplyRows(issues, props.editable) : [];
  const rowOf: Record<number, JmxApplyRow> = {};
  for (const row of applyRows) rowOf[row.issueIndex] = row;
  const usableCount = applyRows.filter((r) => r.usable).length;
  const pickedRows: JmxApplyRow[] = [];
  for (const i of sel) {
    const row = rowOf[i];
    if (row && row.usable && row.change) pickedRows.push(row);
  }

  const togglePick = (issueIndex: number, on: boolean) => {
    const row = rowOf[issueIndex];
    if (!row || !row.usable || applying) return;
    setSel((prev) => {
      if (!on) return prev.filter((x) => x !== issueIndex);
      if (prev.indexOf(issueIndex) >= 0) return prev;
      return prev.concat(issueIndex).sort((a, b) => a - b);
    });
    setConfirming(false);
    setApplyFail(null);
  };

  async function applySelected() {
    if (applyBusy.current || !props.onApplyEdits) return;
    const changes: JmxAiChange[] = [];
    for (const row of pickedRows) {
      if (row.usable && row.change) changes.push(row.change);
    }
    if (!changes.length) {
      toast('一条可应用的修改都没勾选', 'warning');
      return;
    }
    applyBusy.current = true;
    setApplying(true);
    setApplyFail(null);
    try {
      const res = await props.onApplyEdits(changes);
      if (res && res.ok === true) {
        // 文件已经变了：这份审查结果不再对应当前内容，收起等页面重新加载详情
        setConfirming(false);
        setSel([]);
        setResult(null);
        setApplyFail(null);
      } else {
        setApplyFail({
          code: String((res && res.code) || 'WRITE_FAILED'),
          message: String((res && res.message) || '写回失败（后端没有给出原因）')
        });
        setConfirming(false);
      }
    } catch (e: any) {
      setApplyFail({ code: 'EXCEPTION', message: '写回时出了意外：' + (e && e.message ? e.message : String(e)) });
      setConfirming(false);
    } finally {
      applyBusy.current = false;
      setApplying(false);
    }
  }

  const copy = async () => {
    if (!result || !hasContent) return;
    const text = buildReviewText({
      kind,
      refTitle: variant === 'jmx' ? fileName || 'JMX 脚本' : pageName || '代码生成',
      refId: '',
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

  const errText = errorTextOf(String((result && result.code) || ''));

  return (
    <div className="ai-review">
      <div className="ai-review-head">
        <Button size="small" loading={loading} onClick={run}>
          {result ? '再问一次' : variant === 'jmx' ? '让模型审查这份 JMX' : '让模型审查意图'}
        </Button>
        <span className="ai-review-hint">
          {variant === 'jmx'
            ? canApply
              ? '拿这份 .jmx 让模型审查 · 审查本身只读；能落地的修改要你勾选并在页内确认后才写回脚本'
              : '拿这份 .jmx 只读问一次模型 · 只读，不写库、不改脚本'
            : '拿生成的代码和步骤只读问一次模型 · 只读，不写库、不改代码'}
        </span>
        {hasContent ? (
          /* 纯文字按钮：不挂图标，免得抢积木面板套件按图标找复制按钮 */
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
            source={variant === 'jmx' ? 'JMX 审查' : '意图审查'}
            model={String(meta.model || '')}
            at={startedAt || Date.now()}
            refLabel={variant === 'jmx' ? '脚本' : '页面'}
            refId={variant === 'jmx' ? fileName : pageName}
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
                模型审查完了，没有发现能直接证明的缺陷。这只说明它没看出问题，不代表一定没问题 —— 拿不准的地方自己再核一遍。
              </div>
            ) : issues.length ? (
              <ul className="ai-review-list">
                {issues.map((it, i) => {
                  const row = canApply ? rowOf[i] : undefined;
                  return (
                    <li className="ai-review-item" key={i}>
                      {row && row.usable ? (
                        <Checkbox
                          className="ai-review-apply-check"
                          checked={sel.indexOf(i) >= 0}
                          disabled={applying}
                          onChange={(e: any) => togglePick(i, !!(e && e.target && e.target.checked))}
                          aria-label={'勾选应用这条建议：' + it.problem}
                        />
                      ) : null}
                      <span className="ai-review-line">{it.line > 0 ? '第 ' + it.line + ' 行' : '位置未知'}</span>
                      <div className="ai-review-texts">
                        <div className="ai-review-problem">{it.problem}</div>
                        {it.fix ? <div className="ai-review-fix">建议：{it.fix}</div> : null}
                        {row && row.usable ? <div className="ai-review-apply-diff">应用后：{row.label}</div> : null}
                        {row && !row.usable ? (
                          <div className="ai-review-apply-no">这条不能直接应用：{row.reason} —— 可照建议手动改</div>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : null
          ) : null}

          {open && canApply && usableCount > 0 ? (
            <div className="ai-review-apply">
              {applyFail ? (
                <div className="ai-review-error">
                  <div className="ai-review-error-title">写回没成功（{applyFail.code}）</div>
                  <div className="ai-review-error-msg">{applyFail.message}</div>
                  <div className="ai-review-error-hint">
                    {applyFail.code === 'STALE'
                      ? '文件已被外部改动，本次没有写入；点「重新加载」拿到最新内容后再试。'
                      : '文件没有改动；核对后再试，或关掉这份详情重新打开。'}
                  </div>
                </div>
              ) : null}
              {confirming && pickedRows.length ? (
                <div className="ai-review-apply-confirm">
                  <div className="ai-review-apply-confirm-title">
                    将写回 {fileName || '当前脚本'}：共 {pickedRows.length} 项
                  </div>
                  {pickedRows.map((row) => (
                    <div className="ai-review-apply-diff" key={row.issueIndex}>
                      {row.label}
                    </div>
                  ))}
                  <div className="ai-review-note">
                    只改上面列出的字段，其它内容原样保留；写回前会在同目录生成 .bak 备份，成功后自动重新读取这份脚本。若文件已被外部改动，会拒绝写入并提示刷新。
                  </div>
                  <div className="ai-review-apply-buttons">
                    <Button size="small" type="primary" loading={applying} onClick={applySelected}>
                      确认写回
                    </Button>
                    <Button size="small" disabled={applying} onClick={() => setConfirming(false)}>
                      取消
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="ai-review-apply-bar">
                  <Button size="small" type="primary" disabled={!pickedRows.length || applying} onClick={() => setConfirming(true)}>
                    {'应用所选（' + pickedRows.length + ' 项）'}
                  </Button>
                  <span className="ai-review-hint">
                    默认不勾选；只应用你勾选的条目（共 {usableCount} 条可应用）。写回前还会再确认一次，并自动备份原文件。
                  </span>
                </div>
              )}
            </div>
          ) : null}

          {!result.ok && issues.length && open ? (
            <div className="ai-review-error-msg">{result.message}</div>
          ) : null}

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
