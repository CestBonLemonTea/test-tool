import React, { useEffect, useRef, useState } from 'react';
import { Button } from 'antd';
import {
  ArrowRightOutlined,
  CheckCircleOutlined,
  InfoCircleOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  WarningOutlined
} from '@ant-design/icons';
import api from '../api';
import type { OnNavigate } from '../route';
import { auditData } from '../../shared/dataHealth';

/**
 * 数据体检（v1.18.0）—— 工具箱里的整行宽卡片内容。
 *
 * ============================================================
 * 边界：只读、不自动跑、结果只在内存里
 * ============================================================
 *   · 只调两个只读通道：api.records(集合) 和 api.linksAll()；不调任何写接口、不碰存储；
 *   · 不自动轮询、不在挂载时自动扫 —— 用户点「开始体检 / 重新体检」才读；
 *   · 报告只放在本组件的 useState 里，不落库、不写日志，切页即丢。
 *
 * 真正的检查逻辑全在 shared/dataHealth.js（纯函数），这里只负责取数 + 渲染 + 跳转。
 * 跳转沿用全站统一的 Route（src/route.ts）：
 *   · 集合记录 → { type:'collection', key, focus:{ kind:'record', collection, id } }
 *   · 用例关联 → { type:'cases', focus:{ kind:'case', filePath, caseTitle } }
 * 由 App.tsx 把 setRoute 作为 onNavigate 传进 Toolbox → 再传到这里。
 */

/** 要扫的集合。datasets 是 v1.18.0 新增的可选集合：没注册时 records 会 reject，直接忽略即可 */
const COLLECTION_KEYS = ['apis', 'sites', 'sqls', 'flows', 'pages', 'runs', 'bugs', 'datasets'] as const;

/** 给人看的集合名（提示里用；查不到就退回 key 本身） */
const COLLECTION_LABELS: Record<string, string> = {
  apis: '接口记录',
  sites: '网站管理',
  sqls: 'SQL 片段',
  flows: '流程模板',
  pages: '页面元素',
  runs: '测试执行',
  bugs: '缺陷记录',
  datasets: '数据池'
};

type AuditItem = {
  key?: string;
  title: string;
  detail: string;
  collection?: string;
  recordId?: string;
  nav?: any;
};

type AuditGroup = {
  key: string;
  title: string;
  level: 'warn' | 'info';
  desc: string;
  items: AuditItem[];
};

type AuditResult = {
  total: number;
  groups: AuditGroup[];
};

type TruncatedInfo = {
  key: string;
  label: string;
  loaded: number;
  total: number;
};

/** 一次体检的完整报告（只在 state 里活） */
type ScanReport = {
  result: AuditResult;
  /** 被 LIMIT 截断的集合：items 只是前 N 条，结论可能不全 */
  truncated: TruncatedInfo[];
  /** 关联表没读到（只影响孤儿关联这一项） */
  linksFailed: boolean;
  linksError: string;
  /** 非可选集合里没读到的（datasets 缺失不算） */
  failedCollections: string[];
  /** 本次成功读到的记录条数（不含未载入部分） */
  recordCount: number;
  /** 扫描时刻（毫秒时间戳） */
  scannedAt: number;
};

type LinksResult = { ok: boolean; rows: any[]; error?: string };

const pad2 = (n: number) => String(n).padStart(2, '0');

/** 本地时间 YYYY-MM-DD HH:mm:ss（只用于「扫描时间」展示） */
function fmtDateTime(ts: number): string {
  const d = new Date(ts);
  return (
    d.getFullYear() +
    '-' +
    pad2(d.getMonth() + 1) +
    '-' +
    pad2(d.getDate()) +
    ' ' +
    pad2(d.getHours()) +
    ':' +
    pad2(d.getMinutes()) +
    ':' +
    pad2(d.getSeconds())
  );
}

/**
 * 把 api.records 的回包读成统一形状。
 * 真机 / mock 都是 { items, total, truncated }；这里也容忍裸数组（老形状）和 null，
 * 免得一个集合回了怪东西就把整次体检带崩。
 */
function readList(key: string, raw: any): { key: string; items: any[]; total: number; truncated: boolean } {
  if (Array.isArray(raw)) return { key, items: raw, total: raw.length, truncated: false };
  const items: any[] = raw && Array.isArray(raw.items) ? raw.items : [];
  const totalNum = raw && Number.isFinite(Number(raw.total)) ? Number(raw.total) : items.length;
  const total = Math.max(totalNum, items.length);
  return { key, items, total, truncated: !!(raw && raw.truncated) || total > items.length };
}

/** 由 item 得到要跳的 Route：优先用体检函数给的 nav，其次用 collection + recordId 拼 record focus */
function routeOf(item: AuditItem): any {
  if (item.nav) return item.nav;
  if (item.collection && item.recordId) {
    return {
      type: 'collection',
      key: item.collection,
      focus: { kind: 'record', collection: item.collection, id: item.recordId }
    };
  }
  return null;
}

export default function DataHealthCard({ onNavigate }: { onNavigate?: OnNavigate }) {
  const [loading, setLoading] = useState(false);
  const [report, setReport] = useState<ScanReport | null>(null);
  const [error, setError] = useState('');
  /** 组件卸载后不再 setState（扫描是异步的，用户可能中途切走） */
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  /**
   * 点按钮才扫：逐个集合 api.records（allSettled，不存在的集合 reject 掉就忽略），
   * 同时 api.linksAll()（失败只标一句「关联表没读到」，不影响其它检查）。
   */
  const runAudit = async () => {
    if (loading) return;
    setLoading(true);
    setError('');
    try {
      const recordsPromise = Promise.allSettled(
        COLLECTION_KEYS.map((key) => Promise.resolve().then(() => api.records(key)))
      );
      const linksPromise: Promise<LinksResult> = Promise.resolve()
        .then(() => api.linksAll())
        .then((rows: any) => ({ ok: true, rows: Array.isArray(rows) ? rows : [] }))
        .catch((e: any) => ({ ok: false, rows: [], error: e && e.message ? e.message : String(e) }));
      const [settled, linksRes] = await Promise.all([recordsPromise, linksPromise]);
      if (!aliveRef.current) return;

      const records: Record<string, any[]> = {};
      const truncated: TruncatedInfo[] = [];
      const failed: string[] = [];
      let readOk = 0;
      let recordCount = 0;
      settled.forEach((r, i) => {
        const key = COLLECTION_KEYS[i];
        if (r.status === 'fulfilled') {
          const loaded = readList(key, r.value);
          records[key] = loaded.items;
          readOk += 1;
          recordCount += loaded.items.length;
          if (loaded.truncated) {
            truncated.push({ key, label: COLLECTION_LABELS[key] || key, loaded: loaded.items.length, total: loaded.total });
          }
        } else {
          failed.push(key);
        }
      });

      // 一个集合都没读出来：给明确的错误态，不假装「很干净」
      if (readOk === 0) {
        const firstRejected: any = settled.find((r) => r.status === 'rejected');
        const reason = firstRejected && (firstRejected as any).reason;
        const msg = reason && reason.message ? reason.message : String(reason || '未知原因');
        setReport(null);
        setError(msg);
        return;
      }

      const now = Date.now();
      const result = auditData({ records, links: linksRes.rows, now }) as AuditResult;
      setReport({
        result,
        truncated,
        linksFailed: !linksRes.ok,
        linksError: linksRes.ok ? '' : String(linksRes.error || ''),
        // datasets 是可选集合：它没注册时 reject 属正常，不吓用户；其它集合没读到要明说
        failedCollections: failed.filter((k) => k !== 'datasets'),
        recordCount,
        scannedAt: now
      });
    } catch (e: any) {
      if (aliveRef.current) {
        setReport(null);
        setError(e && e.message ? e.message : String(e));
      }
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  };

  const total = report ? report.result.total : 0;
  const groups = report ? report.result.groups : [];

  return (
    <div className="datahealth-root" aria-label="数据体检">
      <div className="datahealth-bar">
        {/* 结果出来后主按钮换成「重新体检」；loading 时 antd 自己上转圈并挡住重复点击 */}
        <Button
          type="primary"
          size="small"
          loading={loading}
          icon={report ? <ReloadOutlined /> : <SafetyCertificateOutlined />}
          onClick={runAudit}
        >
          {report ? '重新体检' : '开始体检'}
        </Button>
        <span className="datahealth-note muted">只在本机读取记录做检查，不会修改或删除任何数据。</span>
        {loading ? (
          <span className="datahealth-loading muted" role="status">
            正在读取本地记录，逐项检查…
          </span>
        ) : null}
      </div>

      {error ? (
        <div className="datahealth-error" role="alert">
          <WarningOutlined className="datahealth-error-icon" aria-hidden="true" />
          <div className="datahealth-error-body">
            <div className="datahealth-error-title">体检没跑成：本地记录一条都没读到</div>
            <div className="datahealth-error-detail">{error}</div>
            <div className="datahealth-error-hint">
              数据可能还没解锁，或者读取通道暂时不可用。没有改动任何数据，可以稍后再点一次。
            </div>
          </div>
        </div>
      ) : null}

      {!report && !loading && !error ? (
        <div className="datahealth-idle muted">
          还没体检过。点「开始体检」扫一遍本地记录：重复接口、孤儿关联、孤儿引用、空关键字段、很旧的执行记录都会列出来，每条都能点过去处理。
        </div>
      ) : null}

      {report ? (
        <div className="datahealth-report" aria-busy={loading}>
          {/* 截断提醒：只扫到已载入的前 N 条，不能把「没扫到」说成「没问题」 */}
          {report.truncated.length ? (
            <div className="datahealth-notice datahealth-warn" role="status">
              <WarningOutlined className="datahealth-notice-icon" aria-hidden="true" />
              <div className="datahealth-notice-body">
                <div className="datahealth-notice-title">部分集合只扫了已载入的记录（还有未载入数据），下面的结论可能不全：</div>
                <ul className="datahealth-notice-list">
                  {report.truncated.map((t) => (
                    <li key={t.key}>
                      {t.label}：只扫了已载入的前 {t.loaded} 条
                      {t.total > t.loaded ? '（共 ' + t.total + ' 条，还有未载入数据）' : '（还有未载入数据）'}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          ) : null}

          {report.linksFailed ? (
            <div className="datahealth-notice datahealth-warn" role="status" title={report.linksError || undefined}>
              <WarningOutlined className="datahealth-notice-icon" aria-hidden="true" />
              <div className="datahealth-notice-body">
                关联表没读到：孤儿关联这次没检查，其它检查不受影响。
                {report.linksError ? '（' + report.linksError + '）' : ''}
              </div>
            </div>
          ) : null}

          {report.failedCollections.length ? (
            <div className="datahealth-notice datahealth-warn" role="status">
              <WarningOutlined className="datahealth-notice-icon" aria-hidden="true" />
              <div className="datahealth-notice-body">
                有集合没读到：{report.failedCollections.map((k) => COLLECTION_LABELS[k] || k).join('、')}
                。这些集合里的数据这次没读到，相关结论可能不准，可以稍后重新体检。
              </div>
            </div>
          ) : null}

          {total > 0 ? (
            <>
              <div className="datahealth-summary" role="status" aria-live="polite">
                <span className="datahealth-summary-total">
                  共发现 <b>{total}</b> 处可疑
                </span>
                {groups.map((g) => (
                  <React.Fragment key={g.key}>
                    <span className="datahealth-sep" aria-hidden="true">
                      ·
                    </span>
                    <span className={'datahealth-chip datahealth-' + g.level}>
                      {g.title} {g.items.length}
                    </span>
                  </React.Fragment>
                ))}
                <span className="datahealth-sep" aria-hidden="true">
                  ·
                </span>
                <span className="datahealth-meta muted">
                  扫描于 {fmtDateTime(report.scannedAt)} · 读取 {report.recordCount} 条记录
                </span>
              </div>

              <div className="datahealth-groups">
                {groups.map((g) => (
                  <section key={g.key} className={'datahealth-group datahealth-' + g.level} aria-label={g.title}>
                    <div className="datahealth-group-head">
                      <span className="datahealth-group-icon" aria-hidden="true">
                        {g.level === 'warn' ? <WarningOutlined /> : <InfoCircleOutlined />}
                      </span>
                      <span className="datahealth-group-title">{g.title}</span>
                      <span className="datahealth-group-count">{g.items.length} 处</span>
                      <span className="datahealth-group-desc">{g.desc}</span>
                    </div>
                    <ul className="datahealth-items">
                      {g.items.map((item, idx) => {
                        // 没传 onNavigate（或这条没有可跳目标）时不渲染按钮，绝不给死入口
                        const route = onNavigate ? routeOf(item) : null;
                        return (
                          <li key={item.key || g.key + '-' + idx} className="datahealth-item">
                            <div className="datahealth-item-main">
                              <div className="datahealth-item-title">{item.title}</div>
                              <div className="datahealth-item-detail">{item.detail}</div>
                            </div>
                            {route ? (
                              <Button
                                type="link"
                                size="small"
                                className="datahealth-go"
                                aria-label={'去看看：' + item.title}
                                onClick={() => onNavigate && onNavigate(route)}
                              >
                                去看看
                                <ArrowRightOutlined />
                              </Button>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                ))}
              </div>
            </>
          ) : (
            <div className="datahealth-clean" role="status">
              <CheckCircleOutlined className="datahealth-clean-icon" aria-hidden="true" />
              <div className="datahealth-clean-body">
                <div className="datahealth-clean-title">数据很干净：没发现这些问题 ✓</div>
                <div className="datahealth-clean-meta">
                  扫描于 {fmtDateTime(report.scannedAt)} · 读取 {report.recordCount} 条记录 ·{' '}
                  {report.truncated.length || report.linksFailed || report.failedCollections.length
                    ? '注意：本次有没读全的部分，见上方提示，不代表一定没问题。'
                    : '只读检查，没有改动任何数据。'}
                </div>
              </div>
            </div>
          )}

          <div className="datahealth-foot muted">
            结果只显示在本页内存里，不保存、不写日志；刷新或离开工具箱就没了。体检只读扫描，不会自动修改或删除任何数据。
          </div>
        </div>
      ) : null}
    </div>
  );
}
