import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from 'antd';
import { CopyOutlined } from '@ant-design/icons';
import api from '../../api';
import { toast } from '../../msg';
import { canCall, describeState } from '../../../shared/aiConfig';
import { aiConfigVersion, subscribeAiConfigChanged } from './aiCapabilityEvents';
import AiExplainBody from './AiExplainBody';
import { buildExplainText, filledSections, normalizeExplain, type ExplainResult } from './explainText';
import AiUnavailableHint, { type AiUnavailableReason } from './AiUnavailableHint';

/**
 * 「让模型解释一下」—— 失败原因解释的前端落点（`docs/AI功能说明.md` §1）。
 *
 * 五条不能破的规矩：
 *   1. **没配就整个消失**：`canCall` 为假时这一块一个字都不渲染（不是灰按钮、不是 disabled）。
 *      「配没配」只认 `shared/aiConfig.js` 的 canCall / describeState，这里不自己判字段。
 *   2. **每次进详情重新判**：可用性跟着 (collection, recordId) 重算，不做全局常量缓存 ——
 *      用户在设置页把开关关了，切一条记录回来这里就得消失。
 *   3. **只读**：不写库、不改记录，唯一的动作是「复制」把三段拼成纯文本。
 *   4. **不弹 Modal、不跳页**：结果原地展开，按钮进 loading 防连点。
 *   5. **错要分层**：配置问题（没配 / 被策略拦）和能力边界（超时 / 网络 / 解析不出来）
 *      文案必须分开，否则用户会以为功能坏了（规划 §5 第 3 条）。
 *
 * 界面不把三段说成「结论」「判定」：标题固定是「可能原因 / 下一步查什么 / 我不确定的地方」，
 * 外加 AiSourceMark 那句「以人判断为准」——它没资格下结论。
 */

export type AiExplainPanelProps = {
  /** 集合名（apis / runs）：主进程靠它自己读库，界面不传内容 */
  collection: string;
  /** 记录主键 */
  recordId: string;
  /** 记录标题：只用来写进复制文本和来源标记 */
  recordTitle: string;
  /** 这块在界面上指的是哪一种记录（「执行记录」「接口记录」），只用于文案 */
  kindLabel?: string;
};

export default function AiExplainPanel({ collection, recordId, recordTitle, kindLabel }: AiExplainPanelProps) {
  /**
   * 能不能调：'unknown' 是「还没读到」，这时候**什么都不渲染**。
   * 先画一个灰按钮再变出来，会出现「点了没反应」那一下。
   */
  const [avail, setAvail] = useState<'unknown' | 'yes' | 'no'>('unknown');
  /** v0.100.3：不可用时也要说清原因，别再静默消失 */
  const [why, setWhy] = useState<AiUnavailableReason | null>(null);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<ExplainResult | null>(null);
  /** 发起时间：点按钮那一刻，来源标记里显示的就是它（不是回来的时间） */
  const [startedAt, setStartedAt] = useState(0);
  /** 结果区展开 / 收起（三段加起来十几行，窄栏里得能收） */
  const [open, setOpen] = useState(true);
  /** 防连点：setState 是异步的，光靠 disabled 挡不住同一帧里的第二次点击 */
  const busy = useRef(false);
  /** 配置版本号：设置页保存 AI 配置后 +1，已经开着的面板据此立刻重判一次开关 */
  const [cfgVer, setCfgVer] = useState(0);

  useEffect(() => {
    const off = subscribeAiConfigChanged(() => setCfgVer(aiConfigVersion()));
    return off;
  }, []);

  /**
   * 换记录 / 第一次进详情 → 重新判一次「配没配」，顺便把上一条的结果清掉。
   * 依赖里带 recordId：用户可能正配着 AI，切回来就必须按新状态重判。
   * v1.5.1：配置一改（cfgVer 变）也立刻重判 —— 关掉能力时已打开的面板立刻收起。
   */
  useEffect(() => {
    let alive = true;
    setResult(null);
    setOpen(true);
    setAvail('unknown');
    (async () => {
      try {
        const cfg = await api.aiConfig();
        if (!alive) return;
        if (canCall(cfg, 'explain')) {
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
    };
  }, [collection, recordId, cfgVer]);

  const run = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    const at = Date.now();
    setLoading(true);
    setResult(null);
    setOpen(true);
    try {
      /**
       * 点之前再判一次：用户可能刚在设置页把开关关了，而这块是切记录时才重读配置的。
       * 关了就直接收起来 + 一句话说明，不发那次请求。
       */
      const cfg = await api.aiConfig().catch(() => null);
      if (!cfg || !canCall(cfg, 'explain')) {
        setAvail('no');
        toast(describeState(cfg || {}).text, 'warning');
        return;
      }
      const r = await api.aiExplain({ collection, id: recordId });
      setStartedAt(at);
      setResult(normalizeExplain(r));
    } catch (e: any) {
      setStartedAt(at);
      setResult({ ok: false, code: 'exception', message: e && e.message ? e.message : String(e) });
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }, [collection, recordId]);

  /*
   * v0.100.3：**不再静默消失**。
   * 原来越是配置有问题，面板越是完全不可见 —— 用户分不清「没配」和「没这功能」。
   * 现在留一行说明，配置齐全才是真按钮。
   */
  if (avail !== 'yes') {
    if (avail === 'unknown') return null;
    return <AiUnavailableHint reason={why || { kind: 'off' }} what={"让模型解释一下"} />;
  }

  /**
   * 有没有内容，看**三段本身**，不看 `ok`：`parse-failed` 时 ok 是 false，
   * 但主进程会把原始回复兜进 sections（契约订正）。这种也要能复制。
   */
  const sections = result ? filledSections(result.sections) : [];
  const hasContent = !!result && (result.ok === true || sections.length > 0);

  const copy = async () => {
    if (!result || !hasContent) return;
    const text = buildExplainText({
      recordTitle,
      recordId,
      at: startedAt || Date.now(),
      meta: result.meta,
      sections,
      /* 原文兜底时把这件事写进复制文本：贴进缺陷单后别人也得知道这段没整理过 */
      extraNote:
        result.code === 'parse-failed' && sections.length
          ? '（模型没按三段格式回，下面是不带整理的原文，别当结论读）'
          : ''
    });
    try {
      await api.copy(text, false);
      toast('已复制');
    } catch (e: any) {
      toast('复制失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  return (
    <div className="ai-explain">
      <div className="ai-explain-head">
        <Button size="small" loading={loading} onClick={run}>
          {result ? '再问一次' : '让模型解释一下'}
        </Button>
        <span className="ai-explain-hint">
          {kindLabel ? '拿这条' + kindLabel + '问一次模型' : '拿这条记录问一次模型'} · 只读，不写库
        </span>
        {hasContent ? (
          <Button className="ai-explain-copy" type="text" size="small" icon={<CopyOutlined />} onClick={copy}>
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
        <AiExplainBody
          result={result}
          recordId={recordId}
          kindLabel={kindLabel}
          at={startedAt || Date.now()}
          open={open}
        />
      ) : null}
    </div>
  );
}
