import React, { useEffect, useRef, useState } from 'react';
import { Button } from 'antd';
import api from '../../api';
import { toast } from '../../msg';
import { canCall, describeState } from '../../../shared/aiConfig';
import { aiConfigVersion, subscribeAiConfigChanged } from './aiCapabilityEvents';
import AiExplainBody from './AiExplainBody';
import AiUnavailableHint, { type AiUnavailableReason } from './AiUnavailableHint';
import { buildExplainText, errorTextOf, filledSections, normalizeExplain, type ExplainResult } from './explainText';
import { errorTextOf as reviewErrorTextOf } from './reviewText';

/**
 * 「让模型解释一下输出」—— 代码调试页运行输出的前端落点（第一批只读 AI）。
 *
 * 结果区直接复用 AiExplainBody（同一套三段：可能原因 / 下一步查什么 / 我不确定的地方），
 * 来源标记固定「失败原因解释」那条 —— 只是这里输入的是运行输出不是记录，
 * 所以在下方补一行提示：这是对哪份运行文件说的、退出码 / 耗时是多少。
 *
 * 规矩同 AiExplainPanel：没配不渲染（未知时不画灰按钮，可用性有结果后给说明条）；
 * 每次输出变化重判一次；只读、不写库；不弹对话框；错分层。
 */

export type AiOutputExplainPanelProps = {
  /** 运行输出全文（已包含 stdout / stderr，行以换行拼接） */
  output: string;
  /** 运行的文件（只用于来源说明） */
  runFile?: string;
  /** 语言标记（java / python / other） */
  lang?: string;
  /** 退出码；null / undefined = 还没跑完或被取消 */
  exitCode?: any;
  /** 耗时（毫秒） */
  ms?: any;
};

export default function AiOutputExplainPanel(props: AiOutputExplainPanelProps) {
  const output = String(props.output === undefined || props.output === null ? '' : props.output);
  const runFile = String(props.runFile || '');
  const lang = String(props.lang || '');
  const exitCode = props.exitCode === undefined || props.exitCode === null ? '' : props.exitCode;
  const ms = props.ms === undefined || props.ms === null ? '' : props.ms;

  /** 输出指纹：输出 / 文件 / 退出码变了就清掉旧结果并重新判可用性 */
  const inputKey = output + '|' + runFile + '|' + String(exitCode);

  const [avail, setAvail] = useState<'unknown' | 'yes' | 'no'>('unknown');
  const [why, setWhy] = useState<AiUnavailableReason | null>(null);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<ExplainResult | null>(null);
  const [startedAt, setStartedAt] = useState(0);
  const [open, setOpen] = useState(true);
  const busy = useRef(false);
  /** 配置版本号：设置页保存 AI 配置后 +1，已经开着的面板据此立刻重判一次开关 */
  const [cfgVer, setCfgVer] = useState(0);
  useEffect(() => {
    const off = subscribeAiConfigChanged(() => setCfgVer(aiConfigVersion()));
    return off;
  }, []);

  useEffect(() => {
    let alive = true;
    setResult(null);
    setOpen(true);
    setAvail('unknown');
    (async () => {
      try {
        const cfg = await api.aiConfig();
        if (!alive) return;
        if (canCall(cfg, 'outputExplain')) {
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
    try {
      const cfg = await api.aiConfig().catch(() => null);
      if (!cfg || !canCall(cfg, 'outputExplain')) {
        setAvail('no');
        toast(describeState(cfg || {}).text, 'warning');
        return;
      }
      const r = await api.aiExplainOutput({ output, runFile, lang, exitCode, ms });
      setStartedAt(at);
      setResult(normalizeExplain(r));
    } catch (e: any) {
      setStartedAt(at);
      setResult({ ok: false, code: 'exception', message: e && e.message ? e.message : String(e), sections: {}, meta: {} });
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }

  if (avail !== 'yes') {
    if (avail === 'unknown') return null;
    return <AiUnavailableHint reason={why || { kind: 'off' }} what="让模型解释一下输出" />;
  }

  const sections = result ? filledSections(result.sections) : [];
  const hasContent = !!result && (result.ok === true || sections.length > 0);
  const code = String((result && result.code) || '');
  const isNoOutput = !!result && !result.ok && !hasContent && code === 'no-output';

  const copy = async () => {
    if (!result || !hasContent) return;
    const text = buildExplainText({
      recordTitle: runFile || '代码调试输出',
      recordId: '代码调试',
      at: startedAt || Date.now(),
      meta: result.meta,
      sections,
      extraNote:
        result.code === 'parse-failed' && sections.length
          ? '（模型没按三段格式回，下面是不带整理的原文，别当结论读）'
          : '（来自「代码调试」页的一次运行输出，配「意图审查 / JMX 审查」无关）'
    });
    try {
      await api.copy(text, false);
      toast('已复制');
    } catch (e: any) {
      toast('复制失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  return (
    <div className="ai-explain ai-output-explain">
      <div className="ai-explain-head">
        <Button size="small" loading={loading} onClick={run}>
          {result ? '再问一次' : '让模型解释一下输出'}
        </Button>
        <span className="ai-explain-hint">
          拿这段运行输出问一次模型 · 只读，不写库（带上退出码与耗时）
        </span>
        {hasContent ? (
          <Button className="ai-explain-copy" type="text" size="small" onClick={copy}>
            复制
          </Button>
        ) : null}
        {hasContent ? (
          <Button type="link" size="small" onClick={() => setOpen((v) => !v)}>
            {open ? '收起' : '展开'}
          </Button>
        ) : null}
      </div>

      {isNoOutput ? (
        <div className="ai-explain-error">
          <div className="ai-explain-error-title">{reviewErrorTextOf('no-output').title}</div>
          {result && result.message ? <div className="ai-explain-error-msg">{result.message}</div> : null}
          <div className="ai-explain-error-hint">{reviewErrorTextOf('no-output').hint}</div>
        </div>
      ) : result ? (
        <AiExplainBody
          result={result}
          recordId={runFile || '代码调试输出'}
          kindLabel="运行输出"
          at={startedAt || Date.now()}
          open={open}
        />
      ) : null}
    </div>
  );
}
