import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Checkbox } from 'antd';
import { CheckCircleFilled, ClockCircleOutlined, QuestionCircleOutlined } from '@ant-design/icons';
import api from '../../api';
import { toast } from '../../msg';
import { canCall, describeState } from '../../../shared/aiConfig';
import { aiConfigVersion, subscribeAiConfigChanged } from './aiCapabilityEvents';
import { fmtTime } from '../../utils';
import AiSourceMark from './AiSourceMark';
import AiUnavailableHint, { type AiUnavailableReason } from './AiUnavailableHint';
import { createSlot } from '../../features/handoff/createSlot';
import { setFlowHandoff } from '../../features/flows/handoff';
import type { OnNavigate } from '../../route';
import type { ApiBricksStep } from '../api-bricks/apiBrickHelpers';
import {
  BRICK_PHASE_LABEL,
  buildBrickSteps,
  canJoin,
  confidenceOf,
  errorTextOfAssert,
  hitsOf,
  joinGuard,
  joinReceiptText,
  kindLabelOf,
  normalizeAssertions,
  subjectParts,
  warningsOf,
  type AssertionCandidate,
  type AssertionResult
} from './assertionText';

/**
 * 「生成断言建议」—— 断言建议的前端落点（`docs/AI功能说明.md` §2 断言建议）。
 *
 * 入口位置：接口记录详情的**响应示例那一行下面**。用户是看着响应点它的，
 * 放到页头右上角就等于让他先相信一份自己没看过的东西。
 *
 * 六条不能破的规矩：
 *   1. **没配就整个消失**：`canCall` 为假时这一块一个字都不渲染（不是灰按钮），
 *      且跟着 (collection, recordId) 每次重判，不做全局缓存 —— 同 AiExplainPanel。
 *   2. **勾了才进积木**：默认一条都不勾；一条不勾时点主按钮只提示，**一个接口都不调、
 *      一个字节都不写**（连读接口以外的调用都没有）。
 *   3. **进积木只走 `assertionToBrick`**：这里没有第二张 kind → 动作 的映射表。
 *   4. **来源必须看得出来**：整块顶部是 AiSourceMark，**每条候选行首还有固定的
 *      「模型」标位**（虚线边 + 主色浅底）。手工加的积木步骤没有这个标位 ——
 *      三个月后要能一眼分清哪条是机器提的。
 *   5. **不写库**：整条链路只读记录、只回候选；唯一的产出是交接槽里的一份步骤。
 *      addRecord / saveRecord 一次都不出现。
 *   6. **错要分层**：`no-response`（没有响应体，先补样例）和 `parse-failed`
 *      （模型回的不合格，别当候选读）必须分开说，混在一起用户会以为功能坏了。
 *
 * ---------------------------------------------------------------------------
 * 关于下面那个交接槽（handoff）
 * ---------------------------------------------------------------------------
 * 语义照抄 `features/codegen/handoff.ts`：跳转前写、目标页挂载时 take、带 TTL、
 * 只活在渲染进程内存里。**位置是妥协**：本该是 `features/api-bricks/handoff.ts`，
 * 但本轮允许改的文件只有这六个，所以先贴着面板放；要搬走是纯移动（四个函数 + 一个 slot）。
 *
 * ⚠️ 现状（别读成已完成）：写入端在这里已接好，**积木面板那一端的 take 还没接**
 * （`ApiBricksPanel.tsx` 不在本轮写入范围）。所以「加入积木」现在只是把步骤写进交接槽，
 * 面板还不会取用 —— 这一环要等面板侧加一行 `useAssertionBricksHandoff(...)` 才算通。
 */

/** 交接内容：哪条接口、几个积木步骤（形状与 ApiBricksPanel 的 initialState.steps 一致） */
export type AssertionBricksHandoff = {
  /** apis 记录主键（对回库里那一条） */
  apiId: string;
  /** 只用于提示文案，不参与逻辑 */
  apiTitle: string;
  steps: ApiBricksStep[];
  /** 写入时间（毫秒戳） */
  at: number;
};

/** 5 分钟：用户可能先看一眼候选、再切过去拼流程；再旧就该当没发生过 */
const TTL_MS = 5 * 60 * 1000;

const slot = createSlot<AssertionBricksHandoff>({ ttlMs: TTL_MS });

/** 跳转前写入（传 null = 取消交接） */
export function setAssertionBricksHandoff(value: AssertionBricksHandoff | null): void {
  if (!value || !value.steps || !value.steps.length) {
    slot.clear();
    return;
  }
  slot.set(value);
}

/** 目标页挂载时取走并清空 —— 只生效一次 */
export function takeAssertionBricksHandoff(): AssertionBricksHandoff | null {
  return slot.take();
}

/** 只看不取（「加入积木」要算这次会不会替换掉一份还没取用的交接） */
export function peekAssertionBricksHandoff(): AssertionBricksHandoff | null {
  return slot.peek();
}

/**
 * 目标页的「挂载即消费」钩子（给 ApiBricksPanel 用）。
 * 依赖数组故意留空：交接只在跳转那一瞬间有效，之后用户在本页换接口不该被改回去。
 */
export function useAssertionBricksHandoff(onSteps: (h: AssertionBricksHandoff) => void): void {
  useEffect(() => {
    const h = takeAssertionBricksHandoff();
    if (h && h.steps.length) onSteps(h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

export type AiAssertionPanelProps = {
  /** 集合名：只有 apis 这一种记录有响应体，但名字照契约传 */
  collection: string;
  /** 记录主键 */
  recordId: string;
  /** 记录标题：只用于回执与来源标记，不参与判断 */
  recordTitle: string;
  /**
   * v1.3.11：跳转能力（传送门用）。
   *
   * 可选 —— 不传时传送门按钮不出现（而不是点了没反应）。
   * RecordDetail 那边本来就有 onNavigate，直接传进来。
   */
  onNavigate?: OnNavigate;
};

/** 三档置信度的图标：实心 / 空心 / 问号，形状不同 —— 不许只靠颜色深浅分档 */
function ConfidenceIcon({ level }: { level: 'high' | 'mid' | 'low' }) {
  if (level === 'high') return <CheckCircleFilled />;
  if (level === 'mid') return <ClockCircleOutlined />;
  return <QuestionCircleOutlined />;
}

export default function AiAssertionPanel({ collection, recordId, recordTitle, onNavigate }: AiAssertionPanelProps) {
  /**
   * 能不能调：'unknown' 是「还没读到」，这时候什么都不渲染。
   * 先画一个按钮再让它消失，会出现「点了没反应」那一下。
   */
  const [avail, setAvail] = useState<'unknown' | 'yes' | 'no'>('unknown');
  /** v0.100.3：不可用时也要说清原因，别再静默消失 */
  const [why, setWhy] = useState<AiUnavailableReason | null>(null);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<AssertionResult | null>(null);
  /** 勾中的候选下标；**默认空**（勾了才进积木，这是规划的原话） */
  const [sel, setSel] = useState<number[]>([]);
  /** 发起时间（点按钮那一刻），来源标记显示的是它 */
  const [startedAt, setStartedAt] = useState(0);
  /** 加入积木的回执（留在原地，不弹窗、不跳页） */
  const [receipt, setReceipt] = useState<{ count: number; skipped: number; replaced: number; at: number } | null>(null);
  /** 防连点：setState 是异步的，光靠 disabled 挡不住同一帧里的第二次点击 */
  const busy = useRef(false);
  /** 交接步骤 key 的序号：连点两次也不会撞出重复 key */
  const seq = useRef(0);
  /** 配置版本号：设置页保存 AI 配置后 +1，已经开着的面板据此立刻重判一次开关 */
  const [cfgVer, setCfgVer] = useState(0);
  useEffect(() => {
    const off = subscribeAiConfigChanged(() => setCfgVer(aiConfigVersion()));
    return off;
  }, []);

  /** 换记录 / 第一次进详情 → 重新判一次「配没配」，顺手清掉上一条的结果与勾选 */
  useEffect(() => {
    let alive = true;
    setResult(null);
    setSel([]);
    setReceipt(null);
    setAvail('unknown');
    (async () => {
      try {
        const cfg = await api.aiConfig();
        if (!alive) return;
        if (canCall(cfg, 'assertions')) {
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
    setSel([]);
    setReceipt(null);
    try {
      /* 点之前再判一次：用户可能刚在设置页把开关关了，而这块是切记录时才重读配置的 */
      const cfg = await api.aiConfig().catch(() => null);
      if (!cfg || !canCall(cfg, 'assertions')) {
        setAvail('no');
        toast(describeState(cfg || {}).text, 'warning');
        return;
      }
      /* 界面只传 {collection, id}：响应体由主进程自己读、自己脱敏（不传内容） */
      const r = await api.aiSuggestAssertions({ collection, id: recordId });
      setStartedAt(at);
      setResult(normalizeAssertions(r));
    } catch (e: any) {
      setStartedAt(at);
      setResult(
        normalizeAssertions({ ok: false, code: 'exception', message: e && e.message ? e.message : String(e) })
      );
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }, [collection, recordId]);

  /**
   * 勾选 / 取消一条。
   * 勾中的下标保持升序，回执和步骤顺序就跟着界面从上到下走，不会因为点击顺序乱掉。
   */
  const toggle = (index: number, on: boolean) => {
    setSel((prev) => {
      if (!on) return prev.filter((i) => i !== index);
      if (prev.indexOf(index) >= 0) return prev;
      return prev.concat(index).sort((a, b) => a - b);
    });
  };

  /*
   * v0.100.3：**不再静默消失**。
   * 原来越是配置有问题，面板越是完全不可见 —— 用户分不清「没配」和「没这功能」。
   * 现在留一行说明，配置齐全才是真按钮。
   */
  if (avail !== 'yes') {
    if (avail === 'unknown') return null;
    return <AiUnavailableHint reason={why || { kind: 'off' }} what={"生成断言建议"} />;
  }

  const candidates: AssertionCandidate[] = result && result.ok ? result.candidates : [];
  const meta = (result && result.meta) || {};

  /**
   * 加入积木：**一条没勾就到此为止**。
   *
   * 这里必须先过 `joinGuard` 再碰任何别的东西 —— 0 勾选时既不调接口、也不写交接槽，
   * 只在界面上提示一句。顺序反了（先 build 再判空）就会出现「没勾也动了交接槽」。
   */
  const join = () => {
    const guard = joinGuard(sel.length);
    if (!guard.proceed) {
      toast(guard.hint, 'warning');
      return;
    }
    const picked = sel.map((i) => candidates[i]).filter(Boolean);
    seq.current += 1;
    const built = buildBrickSteps(picked, { prefix: 'ai-assert-' + Date.now() + '-' + seq.current });
    if (!built.steps.length) {
      toast('这几条类别都对不上积木动作，一条也没放进去', 'warning');
      return;
    }
    const pending = peekAssertionBricksHandoff();
    const replaced = pending && pending.steps ? pending.steps.length : 0;
    const at = Date.now();
    setAssertionBricksHandoff({ apiId: recordId, apiTitle: recordTitle, steps: built.steps, at });
    setReceipt({ count: built.steps.length, skipped: built.skipped.length, replaced, at });
    toast(joinReceiptText({ count: built.steps.length, skipped: built.skipped.length, replaced }), built.skipped.length ? 'warning' : 'success');
  };

    /**
   * v1.3.11：传送门 —— 跳到「代码生成 → 接口流程（积木）」。
   *
   * 只在勾了候选（sel.length > 0）时出现：没勾东西跳过去，积木页是空的。
   *
   * 跳转前要写两样东西：
   *   ① setFlowHandoff({ kind: 'api' }) —— 让代码生成页落到「接口流程（积木）」视图
   *      （不写的话它默认停在「接口测试类骨架」）；
   *   ② 断言步骤本身已经在 assertionBricksHandoff 槽里（点「加入积木」时写的）。
   *
   * 如果用户还没点过「加入积木」就直接点传送门：先替他 join 一次，
   * 否则跳过去积木是空的 —— 那就不叫传送门了。
   */
  const goBricks = () => {
    if (!onNavigate) {
      toast('打不开代码生成页', 'warning');
      return;
    }
    if (!receipt) join();
    setFlowHandoff({ id: recordId, kind: 'api', name: recordTitle });
    onNavigate({ type: 'tool', key: 'codegen' });
  };

const errText = result && !result.ok ? errorTextOfAssert(result.code) : null;
  const hits = hitsOf(meta);
  const warnings = warningsOf(meta);

  return (
    <div className="ai-assert">
      <div className="ai-assert-head">
        <Button size="small" loading={loading} onClick={run}>
          {result ? '再生成一次' : '生成断言建议'}
        </Button>
        {/*
         * v1.3.5：提示按状态变。
         *
         * 原来无条件写「勾了才进积木」，但失败态下 candidates 为空、列表根本不渲染，
         * 用户照着提示找勾选框，一个都找不到 —— 提示在说一件当前做不到的事。
         */}
        <span className="ai-assert-hint">
          {candidates.length
            ? '看这条记录的响应体给候选断言 · 勾了才进积木 · 只读，不改记录'
            : '看这条记录的响应体给候选断言 · 只读，不改记录'}
        </span>
        {/*
          * v1.3.11：传送门（方案 4）—— 和「加入积木」并排，只在勾了候选时出现。
          *
          * 为什么放头部而不是回执条里：用户选的就是这个位置（4 个原型里挑的），
          * 而且它和「加入积木」是同一件事的两个动作（加完 → 去看），并排最顺。
          *
          * 为什么 gate 在 sel.length > 0：没勾东西跳过去，积木页是空的。
          */}
        {sel.length ? (
          <Button size="small" onClick={goBricks}>
            去积木页 →
          </Button>
        ) : null}
        {candidates.length ? (
          <Button className="ai-assert-join" type="primary" size="small" onClick={join}>
            {'加入积木（' + sel.length + ' 条）'}
          </Button>
        ) : null}
      </div>

      {result ? (
        <div className="ai-assert-body">
          <AiSourceMark
            source="断言建议"
            model={String(meta.model || '')}
            at={startedAt || Date.now()}
            refLabel="接口记录"
            refId={recordId}
            ms={meta.ms}
note={candidates.length ? "勾了才进积木：以人判断为准" : "只做参考：以人判断为准"}
          />

          {/* 失败态：按 code 分层说「哪一类 + 先干嘛」，主进程那句原文单独一行照显 */}
          {result && !result.ok && errText ? (
            <div className="ai-assert-error">
              <div className="ai-assert-error-title">{errText.title}</div>
              {result.message ? <div className="ai-assert-error-msg">{result.message}</div> : null}
              {result.dropped ? (
                <div className="ai-assert-error-msg">
                  {'模型这趟回了 ' + result.dropped + ' 条，但这次不算候选，一条都没列出来。'}
                </div>
              ) : null}
              {errText.hint ? <div className="ai-assert-error-hint">{errText.hint}</div> : null}
            </div>
          ) : null}

          {/* 候选列表：每条一行，kind 中文名 / 主体（mono）/ 理由（灰字）/ 置信度（图标+文字） */}
          {candidates.length ? (
            <div className="ai-assert-list">
              {candidates.map((c: AssertionCandidate, i: number) => {
                const conf = confidenceOf(c);
                const parts = subjectParts(c);
                const joinable = canJoin(c);
                return (
                  <div className={'ai-assert-row' + (sel.indexOf(i) >= 0 ? ' is-picked' : '') + (joinable ? '' : ' is-locked')} key={c.kind + '-' + i}>
                    <Checkbox
                      className="ai-assert-check"
                      checked={sel.indexOf(i) >= 0}
                      disabled={!joinable}
                      onChange={(e) => toggle(i, e.target.checked)}
                      aria-label={'勾选这条断言建议：' + kindLabelOf(c.kind)}
                    />
                    {/* 行首固定的来源标位：手工加的积木步骤没有这个东西 */}
                    <span className="ai-assert-origin" title="这条是模型提的，不是你加的">
                      模型
                    </span>
                    <span className="ai-assert-kind">{kindLabelOf(c.kind)}</span>
                    <span className="ai-assert-subject">
                      {parts.map((p: { text: string; mono: boolean }, k: number) => (
                        <span className={p.mono ? 'mono' : undefined} key={k}>
                          {p.text}
                        </span>
                      ))}
                    </span>
                    <span className={'ai-assert-conf ai-assert-conf-' + conf.level} title={conf.hint}>
                      <ConfidenceIcon level={conf.level} />
                      <span className="ai-assert-conf-text">{conf.label}</span>
                      <span className="ai-assert-conf-mark">{conf.mark}</span>
                    </span>
                    <span className="ai-assert-reason" title={c.reason}>
                      {c.reason || '（模型没给理由）'}
                    </span>
                    {joinable ? null : <span className="ai-assert-locked-note">这个类别没有对应的积木动作，勾不了</span>}
                  </div>
                );
              })}
            </div>
          ) : null}

          {/* ok 但一条都没有：说清是「模型没给」而不是「功能坏了」 */}
          {result.ok && !candidates.length ? (
            <div className="ai-assert-empty">
              模型没给出值得断言的候选。看下面那行降级提示或自己补一条 —— 空手回来也是一次可信的回答。
            </div>
          ) : null}

          {/* 加入积木的回执：留在原地，说清加了几条、加到哪一段 */}
          {receipt ? (
            <div className="ai-assert-receipt">
              <CheckCircleFilled className="ai-assert-receipt-icon" />
              <b>{'已加入积木 ' + receipt.count + ' 条'}</b>
              <span className="ai-assert-receipt-meta">
                {BRICK_PHASE_LABEL + ' · ' + fmtTime(receipt.at, true) + ' · 只写交接槽，不动记录'}
              </span>
              {receipt.skipped ? (
                <span className="ai-assert-receipt-skip">{receipt.skipped + ' 条类别对不上积木，没放进去'}</span>
              ) : null}
              {receipt.replaced ? (
                <span className="ai-assert-receipt-skip">{'交接槽里原有 ' + receipt.replaced + ' 条还没取用，被这次替换了'}</span>
              ) : null}
            </div>
          ) : null}

          {hits ? <div className="ai-assert-note">外发前已脱敏：{hits}</div> : null}
          {warnings.length ? (
            <div className="ai-assert-warn">
              这次是降级路径跑的：
              {warnings.map((w: string, i: number) => (
                <div className="ai-assert-warn-item" key={i}>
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
