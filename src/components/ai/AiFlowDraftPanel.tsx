import React, { useEffect, useRef, useState } from 'react';
import { Button, Input } from 'antd';
import api from '../../api';
import { toast } from '../../msg';
import { canCall, capabilityInfo, describeState } from '../../../shared/aiConfig';
import { aiConfigVersion, subscribeAiConfigChanged } from './aiCapabilityEvents';
import AiSourceMark from './AiSourceMark';
import AiUnavailableHint, { type AiUnavailableReason } from './AiUnavailableHint';
import {
  buildFlowDraftText,
  errorTextOf,
  formatParamValue,
  normalizeFlowDraft,
  type FlowDraftKind,
  type FlowDraftResult
} from './flowDraftText';

/**
 * 「AI 草拟流程」—— 流程模板列表页的只读草稿面板（第二批只读 AI）。
 *
 * 五条规矩跟 AiReviewPanel 一致：
 *   1. 没配好就整个不渲染（unknown 不画灰按钮；判过不可用给 AiUnavailableHint 说明原因）；
 *   2. 挂载时、以及设置页保存 AI 配置后都重判一次能力开关，关掉就立刻换成提示条；
 *   3. 纯只读：唯一的出口是「复制草稿」把文字放进剪贴板，不保存、不写库、不改模板；
 *   4. 不弹对话框、不跳页：结果原地展开，按钮进 loading，另有 busy 标记防连点；
 *   5. 错误分层说人话，主进程给的 message 原文照显，脱敏摘要与降级提醒不吞。
 *
 * 只用 useState / useRef / useEffect：有的套件跑极简 hooks 运行时，别上记忆化钩子。
 * 能力开关 key 固定 'flowDraft'（shared/aiConfig 的能力清单里那一条）。
 */

const CAP_KEY = 'flowDraft';

export type AiFlowDraftPanelProps = {
  /** 草拟哪种流程：ui = 页面动作积木；api = 接口流程积木。默认 ui */
  kind?: FlowDraftKind;
  /** 画给模型看的页面名（选填） */
  pageName?: string;
};

/** 不可用时的原因：能分清「总开关没开」「缺配置」「这条能力被关掉」 */
function unavailableReasonOf(cfg: any, capLabel: string): AiUnavailableReason {
  const st = describeState(cfg || {});
  const item = cfg && cfg.capabilities ? cfg.capabilities[CAP_KEY] : null;
  if (item && item.enabled === false) {
    return {
      kind: 'missing',
      text: '「' + capLabel + '」这条能力开关关着：到 设置 → AI 接入 把它重新打开'
    };
  }
  if (st.tone === 'off' || st.tone === 'ok') return { kind: 'off' };
  return { kind: 'missing', text: st.text };
}

function hintToastOf(reason: AiUnavailableReason): string {
  if (reason.kind === 'off') return 'AI 未启用：到 设置 → AI 接入 打开开关并填好服务地址、模型名';
  return reason.text;
}

export default function AiFlowDraftPanel(props: AiFlowDraftPanelProps) {
  const kind: FlowDraftKind = props.kind === 'api' ? 'api' : 'ui';
  const pageName = String(props.pageName === undefined || props.pageName === null ? '' : props.pageName);
  const capLabel = String((capabilityInfo(CAP_KEY) || ({} as any)).label || '流程模板草稿');

  const [description, setDescription] = useState('');
  const [avail, setAvail] = useState<'unknown' | 'yes' | 'no'>('unknown');
  const [why, setWhy] = useState<AiUnavailableReason | null>(null);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<FlowDraftResult | null>(null);
  const [startedAt, setStartedAt] = useState(0);
  const busy = useRef(false);

  // 配置版本：设置页保存 AI 配置后 +1，这里据此立刻重判一次能力开关
  const [cfgVer, setCfgVer] = useState(0);
  useEffect(() => {
    const off = subscribeAiConfigChanged(() => setCfgVer(aiConfigVersion()));
    return off;
  }, []);

  useEffect(() => {
    let alive = true;
    setAvail('unknown');
    (async () => {
      try {
        const cfg = await api.aiConfig();
        if (!alive) return;
        if (canCall(cfg, CAP_KEY)) {
          setAvail('yes');
        } else {
          setAvail('no');
          setWhy(unavailableReasonOf(cfg, capLabel));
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
  }, [cfgVer]);

  // 换流程类型 / 页面时，上一条草稿不再对应当前对象，先清掉免得看串
  useEffect(() => {
    setResult(null);
  }, [kind, pageName]);

  async function run() {
    if (busy.current) return;
    const desc = description.trim();
    if (!desc) {
      toast('先用一句话说下你想做什么流程，再让模型草拟', 'warning');
      return;
    }
    busy.current = true;
    const at = Date.now();
    setLoading(true);
    setResult(null);
    try {
      let cfg: any = null;
      try {
        cfg = await api.aiConfig();
      } catch (e: any) {
        const msg = String((e && e.message) || e || '读取配置失败');
        setAvail('no');
        setWhy({ kind: 'error', text: msg });
        toast('读不到 AI 配置：' + msg, 'error');
        return;
      }
      if (!cfg || !canCall(cfg, CAP_KEY)) {
        const reason = unavailableReasonOf(cfg || {}, capLabel);
        setAvail('no');
        setWhy(reason);
        toast(hintToastOf(reason), 'warning');
        return;
      }
      const r = await api.aiDraftFlow({ description: desc, kind, pageName });
      setStartedAt(at);
      setResult(normalizeFlowDraft(r, kind));
    } catch (e: any) {
      setStartedAt(at);
      setResult({
        ok: false,
        code: 'exception',
        message: e && e.message ? e.message : String(e),
        draft: null,
        meta: { warnings: [] }
      });
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }

  if (avail !== 'yes') {
    if (avail === 'unknown') return null;
    return <AiUnavailableHint reason={why || { kind: 'off' }} what={'让模型草拟' + capLabel} />;
  }

  const hasDesc = !!description.trim();
  const draft = result ? result.draft : null;
  const hasDraft = !!result && result.ok === true && !!draft;
  const meta = (result && result.meta) || {};
  const hits = String(meta.hits || '').trim();
  const warnings = (meta.warnings || []).map((w) => String(w || '').trim()).filter(Boolean);
  const errText = errorTextOf(String((result && result.code) || ''));

  const copyDraft = async () => {
    if (!draft) return;
    const text = buildFlowDraftText({ draft, meta });
    try {
      await api.copy(text, false);
      toast('草稿文本已复制');
    } catch (e: any) {
      toast('复制失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  return (
    <div className="ai-review">
      <div className="ai-review-head">
        <Button size="small" loading={loading} disabled={!hasDesc} onClick={run}>
          让模型草拟
        </Button>
        <span className="ai-review-hint">
          用一句话描述想做的流程 · 只读草稿，不会自动保存
        </span>
        {hasDraft ? (
          /* 纯文字按钮：不挂图标，复制出去的只是纯文本 */
          <Button className="ai-review-copy" type="text" size="small" onClick={copyDraft}>
            复制草稿
          </Button>
        ) : null}
      </div>

      <div className="ai-review-body">
        <Input.TextArea
          aria-label="流程描述"
          placeholder="比如：打开登录页，输入账号密码，点登录，再断言进了首页"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          autoSize={{ minRows: 2, maxRows: 5 }}
          style={{ marginBottom: 8 }}
        />

        {result ? (
          <>
            {draft ? (
              <AiSourceMark
                source={'流程模板草稿 · ' + (draft.kind === 'api' ? '接口流程' : 'UI 流程')}
                model={String(meta.model || '')}
                at={startedAt || Date.now()}
                refLabel="页面"
                refId={draft.pageName || pageName}
                ms={meta.ms}
                note="只是草稿，不会自动保存"
              />
            ) : null}

            {!result.ok ? (
              <div className="ai-review-error">
                <div className="ai-review-error-title">{errText.title}</div>
                {result.message ? <div className="ai-review-error-msg">{result.message}</div> : null}
                <div className="ai-review-error-hint">{errText.hint}</div>
              </div>
            ) : null}

            {result.ok && result.message ? <div className="ai-review-note">{result.message}</div> : null}

            {draft ? (
              <div className="ai-flow-draft" aria-label="只读流程草稿">
                <div className="ai-review-note" style={{ fontWeight: 600 }}>
                  只是草稿，不会自动保存；请逐条核对后再自己处理。
                </div>
                <div className="ai-review-fix">流程名：{draft.name || '（模型没起名）'}</div>
                <div className="ai-review-fix">类型：{draft.kind === 'api' ? '接口流程（api）' : 'UI 流程（ui）'}</div>
                <div className="ai-review-fix">页面：{draft.pageName || '（未指定）'}</div>
                <div className="ai-review-fix">备注：{draft.note || '（无）'}</div>

                {draft.steps.length ? (
                  <ol className="ai-review-list">
                    {draft.steps.map((s, i) => {
                      const paramKeys = s.params ? Object.keys(s.params) : [];
                      return (
                        <li className="ai-review-item" key={i}>
                          <span className="ai-review-line">第 {i + 1} 步</span>
                          <div className="ai-review-texts">
                            <div className="ai-review-problem">
                              {s.action || '（未命名动作）'} <code>{s.actionId || '（无 actionId）'}</code>
                            </div>
                            {paramKeys.length ? (
                              <div className="ai-review-fix">
                                {paramKeys.map((k) => (
                                  <div key={k}>
                                    {k}：{formatParamValue(s.params[k])}
                                  </div>
                                ))}
                              </div>
                            ) : (
                              <div className="ai-review-fix">（这一步没有参数）</div>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ol>
                ) : (
                  <div className="ai-review-empty">
                    模型这次没拆出可用的步骤，换个说法再试一次吧。
                  </div>
                )}
              </div>
            ) : null}

            {hits ? <div className="ai-review-note">外发前已脱敏：{hits}</div> : null}
            {warnings.length ? (
              <div className="ai-review-warn">
                模型这次带了几句提醒：
                {warnings.map((w, i) => (
                  <div className="ai-review-warn-item" key={i}>
                    {w}
                  </div>
                ))}
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}
