import React, { useCallback, useEffect, useState } from 'react';
import { Button, Spin, Tag } from 'antd';
import { FileSearchOutlined, ReloadOutlined } from '@ant-design/icons';
import api from '../api';
import StateEmpty from './states/StateEmpty';
import StateError from './states/StateError';
import JmxReportSummary, { fmtNum } from './JmxReportSummary';
import { describeFailures, failedCases } from '../../shared/runSummary';

/**
 * 「测试执行」详情里的报告摘要（v0.80）。
 *
 * 以前写完一条执行，用户还得自己去「报告分析」页按目录再找一遍那份报告 ——
 * 记录和结论被拆成两个页面，中间那一次跳转纯属体力活。这里直接把报告里的
 * 「过几挂几 / 挂在哪 / 为什么挂」放在详情正下方。
 *
 * 两类报告共用一块地方，但解析通道不一样：
 *   · Allure（api / ui）→ allure:parse，给用例级结果
 *   · JMeter（perf）     → report:parse，给聚合指标，界面直接复用 JmxReportSummary
 * 所以「哪几类走哪条通道」写在集合配置里（shared/collections.js 的 reportSummary），
 * 这个组件只负责按配置选通道，不认识集合 key。
 */

type Props = {
  /** 详情全文的记录（要有 data） */
  record: any;
  /** 集合定义里的 reportSummary 配置；没有就整个不渲染 */
  conf: any;
  /** 「选择报告目录」→ 父页那套 openLinkedReport（归档 / 导入） */
  onArchive: () => void;
  /** 「去报告分析」→ 父页导航 */
  onGoReport?: () => void;
  /**
   * 窄栏模式：分栏布局的右栏只有 420px，压测报告的 7 列表格必须收窄
   * （只留采样器/样本/错误率/P95）。抽屉模式下不传，按完整表渲染。
   */
  compact?: boolean;
};

type Slot = {
  /** 这份结果从哪个目录解析来的；换记录时必须能分辨「旧结果」 */
  dir: string;
  status: 'idle' | 'loading' | 'ok' | 'error';
  kind: 'allure' | 'jmeter';
  data: any;
  error: string;
  at: number;
};

const emptySlot = (): Slot => ({ dir: '', status: 'idle', kind: 'allure', data: null, error: '', at: 0 });

/** 解析失败原因原文：用户要的是「到底哪一步不行」，不是「解析失败」四个字 */
function errText(e: any, fallback: string) {
  if (!e) return fallback;
  if (typeof e === 'string') return e;
  return String(e.message || e) || fallback;
}

export default function RunReportSummary({ record, conf, onArchive, onGoReport, compact }: Props) {
  const rs = (conf && conf && conf.reportSummary) || null;
  const data = (record && record.data) || {};
  const dir = rs ? String(data[rs.dirField] || '').trim() : '';
  const kind = rs ? String(data[rs.kindField] || '') : '';
  const isAllure = !!rs && rs.allureKinds.indexOf(kind) >= 0;
  const isJmeter = !!rs && rs.jmeterKinds.indexOf(kind) >= 0;

  const [slot, setSlot] = useState<Slot>(emptySlot);

  /**
   * 解析一次。dir 由记录给，解析结果的 dir 一起记下来：
   * 换一条记录时旧结果不能冒充新记录的（同 ReportPage 那个「界面在骗人」的坑）。
   */
  const run = useCallback(
    async (targetDir: string, mode: 'allure' | 'jmeter') => {
      setSlot({ dir: targetDir, status: 'loading', kind: mode, data: null, error: '', at: Date.now() });
      try {
        if (mode === 'allure') {
          const res = await api.allureParse(targetDir);
          if (!res || !res.ok) throw new Error(String((res && res.message) || '报告里没有可用的用例数据'));
          const tests = Array.isArray(res.tests) ? res.tests : [];
          if (!tests.length) throw new Error('解析成功，但报告里一条用例都没有（目录选对了吗）');
          setSlot({ dir: targetDir, status: 'ok', kind: 'allure', data: res, error: '', at: Date.now() });
        } else {
          // 主进程只认「刚扫过的目录」（白名单），不先扫一遍就一律回「不在允许范围内」
          try {
            await api.reportScan();
          } catch (e) {
            void e;
          }
          const res = await api.reportParse(targetDir);
          if (!res || !res.ok || !res.report) throw new Error(String((res && res.message) || '这份目录里没找到 JMeter 报告'));
          setSlot({ dir: targetDir, status: 'ok', kind: 'jmeter', data: res.report, error: '', at: Date.now() });
        }
      } catch (e: any) {
        setSlot({ dir: targetDir, status: 'error', kind: mode, data: null, error: errText(e, '解析失败了'), at: Date.now() });
      }
    },
    []
  );

  // 换记录 / 换目录才重新解析；同一条记录重渲染不该再打一次 IPC
  useEffect(() => {
    if (!dir || (!isAllure && !isJmeter)) return;
    run(dir, isJmeter ? 'jmeter' : 'allure');
  }, [dir, isAllure, isJmeter, run]);

  if (!rs) return null;

  const head = (
    <div className="run-report-head">
      <span className="run-report-title">
        <FileSearchOutlined /> 报告摘要
      </span>
      {dir ? (
        <Tag className="run-report-dir" title={dir}>
          {dir}
        </Tag>
      ) : null}
      <span className="spacer" />
      {slot.status === 'ok' && onGoReport ? (
        <Button type="link" size="small" onClick={onGoReport}>
          在报告分析里看
        </Button>
      ) : null}
    </div>
  );

  // 没挂报告：给两个出口，别让用户自己猜「报告去哪了」
  if (!dir || (!isAllure && !isJmeter)) {
    return (
      <div className="run-report">
        {head}
        <StateEmpty
          kind="no-data"
          object="这份报告"
          title="这条执行还没挂报告"
          desc={
            isJmeter
              ? '压测跑完把 report 目录导进来，执行记录就能看到样本数、错误率、TPS 这些指标。'
              : '接口测试 / UI 测试的 Allure 报告可以归档到这个目录，之后在这条执行里直接看挂了哪几条。'
          }
          action={{ label: '选择报告目录', onClick: onArchive }}
          secondary={onGoReport ? { label: '去报告分析', onClick: onGoReport } : undefined}
        />
      </div>
    );
  }

  if (slot.status === 'loading') {
    return (
      <div className="run-report">
        {head}
        <div className="run-report-loading">
          <Spin size="small" /> 正在解析报告…
        </div>
      </div>
    );
  }

  if (slot.status === 'error') {
    return (
      <div className="run-report">
        {head}
        <StateError
          message={'报告没解析出来：' + slot.error}
          detail={dir}
          onRetry={() => run(dir, isJmeter ? 'jmeter' : 'allure')}
          retryLabel="重试"
        />
      </div>
    );
  }

  if (slot.status !== 'ok' || slot.dir !== dir) {
    // 还没解析（或者结果是别的目录的）——先别渲染数字，免得显示错目录的结论
    return (
      <div className="run-report">
        {head}
        <div className="run-report-loading">
          <ReloadOutlined /> 等待解析…
        </div>
      </div>
    );
  }

  if (slot.kind === 'jmeter') {
    return (
      <div className="run-report">
        {head}
        <JmxReportSummary report={slot.data} compact={compact} />
      </div>
    );
  }

  const report = slot.data;
  const summary = report.summary || {};
  const all = failedCases(report, 9999);
  const top = all.items.slice(0, 5);
  const verdict = describeFailures(all.items);
  const passRate =
    summary.total > 0 && typeof summary.passed === 'number' ? Math.round((summary.passed / summary.total) * 100) : null;

  return (
    <div className="run-report">
      {head}

      <div className="run-report-stats">
        <div>
          <span className="muted">通过</span>
          <b className="tone-ok">{summary.passed}</b>
        </div>
        <div>
          <span className="muted">失败</span>
          <b className={summary.failed + summary.broken > 0 ? 'tone-bad' : undefined}>{summary.failed + summary.broken}</b>
        </div>
        <div>
          <span className="muted">耗时</span>
          {/* 用秒而不是毫秒：报告总量级都是秒，底下也已经写了「7s」，两处单位得一致 */}
          <b>{typeof summary.duration === 'number' ? fmtNum(summary.duration / 1000, 1) + 's' : '—'}</b>
        </div>
        <div>
          <span className="muted">通过率</span>
          <b>{passRate === null ? '—' : passRate + '%'}</b>
        </div>
      </div>

      <div className={'run-report-verdict tone-' + (verdict.focus === 'none' ? 'ok' : 'bad')}>{verdict.text}</div>

      {top.length ? (
        /* 类名必须和 styles.css 里的 `.run-fail-list` 对齐：写过 `run-report-fails`
           但 CSS 里没有这条规则，间距/布局一直是没生效的死类名（审查 P1） */
        <div className="run-fail-list">
          <div className="run-report-sub">
            失败用例{all.total > top.length ? `（${top.length}/${all.total}）` : ''}
          </div>
          {top.map((c: any, i: number) => (
            <div className="run-fail" key={c.name + '#' + i}>
              <div className="run-fail-name" title={c.name}>
                {c.name}
              </div>
              <div className="run-fail-msg" title={c.message}>
                {c.message}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="run-report-sub muted">这次没有失败用例</div>
      )}

      {/* 报告里的告警（summary.json 缺失之类）不是二进制开关，有才画 */}
      {report.summaryWarning ? <div className="run-report-warn">{report.summaryWarning}</div> : null}
      <div className="run-report-foot muted">
        共 {summary.total} 条用例 · 跳过 {typeof summary.skipped === 'number' ? summary.skipped : 0} 条
        {typeof summary.duration === 'number' ? ' · ' + fmtNum(summary.duration / 1000, 1) + 's' : ''}
      </div>
    </div>
  );
}
