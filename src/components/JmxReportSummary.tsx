import React from 'react';
import { Table, Tag, Alert } from 'antd';

/**
 * 压测报告摘要（样本 / 失败 / 错误率 / TPS / 分位… + 按接口统计表）。
 *
 * ============================================================
 * 为什么抽成组件
 * ============================================================
 * 这份「指标网格 + 按接口统计表」原来只长在 ImportReportModal 里（导入压测报告时预览）。
 * v0.80.1 报告分析页也要显示同一份东西（压测脚本页跑完 →「查看测试报告」跳过来）——
 * 再抄一份就是「同一逻辑两份实现」，改一处等于没改，这坑前面已经踩过好几次
 * （hasRole 两份、生成器与高亮器的后缀处理两份，都漂移过）。
 *
 * 数据来自主进程 electron/jtl.js 的 parseReportDir，字段：
 * samples / fails / errRate / tps / durationS / concurrency / p90 / p95 / p99 / labels[] / warnings[]
 */
export const fmtMs = (v: any) => (v === null || v === undefined || v === '' ? '—' : `${Math.round(Number(v))} ms`);
export const fmtNum = (v: any, digits = 1) =>
  v === null || v === undefined || v === '' ? '—' : Number(v).toFixed(digits).replace(/\.0+$/, '');

export default function JmxReportSummary({
  report,
  showWarnings = true,
  compact = false
}: {
  report: any;
  /** 页面自己已经单独展示告警时传 false，避免同一句说两遍 */
  showWarnings?: boolean;
  /**
   * 窄栏模式（v0.80）：分栏右栏只有 420px。
   *
   * 旧实现这张表固定 80+70+90+90+90=420px，再搭一个弹性首列 —— 420px 的容器里
   * 永远放不下，「哪个接口错、P95 多慢」正好被裁在看不见的地方（审查 P0）。
   * compact 时只留 JMeter 用户最先看的三列：采样器 / 样本 / 错误率 / P95，
   * 并把表交给横向滚动（scroll.x）兜底，宁可横向滚也不裁掉结论。
   */
  compact?: boolean;
}) {
  if (!report) return null;
  const labels: any[] = report.labels || [];
  /** 压测报错降序：只作为列头可选排序，默认按脚本顺序（见下面 dataSource 注释） */
  const byErrDesc = (a: any, b: any) => {
    const ea = Number(a.errRate) || 0;
    const eb = Number(b.errRate) || 0;
    if (eb !== ea) return eb - ea;
    return (Number(b.p95) || 0) - (Number(a.p95) || 0);
  };

  return (
    <div className="jmx-report">
      <div className="report-metrics">
        <div>
          <span className="muted">样本</span>
          <b>{report.samples}</b>
        </div>
        <div>
          <span className="muted">错误</span>
          <b style={{ color: report.fails ? '#e5534b' : undefined }}>
            {report.fails}（{fmtNum(report.errRate, 2)}%）
          </b>
        </div>
        <div>
          {/* 这个标签的最终叫法要等主进程那边把口径写完（并发/线程数、TPS/吞吐）再定，
              这里先不改取值，只留个记号别让人以为已经定稿了 */}
          <span className="muted">TPS</span>
          <b>{fmtNum(report.tps)}</b>
        </div>
        <div>
          <span className="muted">时长</span>
          <b>{report.durationS ? fmtNum(report.durationS) + 's' : '—'}</b>
        </div>
        <div>
          {/* 同上：并发到底是「线程数」还是「最高并发请求」，等主进程口径定稿后再改名 */}
          <span className="muted">并发</span>
          <b>{report.concurrency || '—'}</b>
        </div>
        <div>
          <span className="muted">P90 / P95 / P99</span>
          <b>
            {fmtMs(report.p90)} / {fmtMs(report.p95)} / {fmtMs(report.p99)}
          </b>
        </div>
      </div>

      {labels.length ? (
        <>
          <div className="report-labels-title">
            {/* 「按接口统计」是自造词：统计对象其实是 JMeter 的 label（取样器名），
                一个 label 不一定等于一个接口（同一个接口的参数化可能拆成多个 sampler）。
                按 JMeter 原生术语叫采样器，用户对得上号，也不会怀疑工具不懂 JMeter */}
            <span>按采样器（label）统计</span>
          </div>
          <Table
            style={{ marginTop: 6 }}
            size="small"
            rowKey="label"
            pagination={false}
            /*
             * 默认**脚本顺序**（labels 本来就是按首次出现顺序给的）：
             * JMeter 用户是拿着 jmx 脚本对照结果的，按脚本顺序能一条条对下去；
             * 按错误率降序看着「贴心」，实际把顺序打乱了，对照时得来回翻。
             * 想看错的在前，点「错误率」列头排序即可。
             */
            dataSource={labels}
            /* 窄栏兜底：宁可横向滚，也不让「P95 / 错误率」被裁掉（旧实现固定 420px 被切成两半） */
            scroll={compact ? { x: 380 } : { x: 520 }}
            columns={[
              {
                title: '采样器（label）',
                dataIndex: 'label',
                ellipsis: true,
                render: (v: string, r: any) => {
                  const bad = (Number(r.errRate) || 0) > 0;
                  return (
                    <span style={{ color: bad ? '#e5534b' : undefined }}>
                      {v}
                      {/* 「重点」要用户猜是什么意思；直接把判断依据写脸上：错误率过半 */}
                      {bad && Number(r.errRate) >= 50 ? (
                        <Tag color="red" style={{ marginLeft: 6 }}>
                          错误率过半
                        </Tag>
                      ) : null}
                    </span>
                  );
                }
              },
              { title: '样本', dataIndex: 'samples', width: 80 },
              {
                title: '错误',
                dataIndex: 'fails',
                width: 70,
                /* compact 时连「错误」都省了：错误率已经含这条信息，窄栏里一格都金贵 */
                hidden: compact,
                render: (v: number) => (v ? <span style={{ color: '#e5534b' }}>{v}</span> : <span className="muted">0</span>)
              },
              {
                title: '错误率',
                dataIndex: 'errRate',
                width: 90,
                sorter: byErrDesc,
                render: (v: any) => {
                  const n = Number(v) || 0;
                  if (!n) return <span className="muted">0%</span>;
                  return (
                    <b style={{ color: n >= 50 ? '#e5534b' : n >= 10 ? '#f5a623' : '#8a90a2' }}>{fmtNum(n, 2)}%</b>
                  );
                }
              },
              { title: '平均', dataIndex: 'avg', width: 90, hidden: compact, render: (v: any) => fmtMs(v) },
              { title: 'P95', dataIndex: 'p95', width: 90, render: (v: any) => fmtMs(v) }
            ]}
          />
        </>
      ) : null}

      {showWarnings && report.warnings && report.warnings.length ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginTop: 10 }}
          message="解析时有告警"
          description={report.warnings.join('；')}
        />
      ) : null}
    </div>
  );
}
