import React, { useEffect, useState } from 'react';
import type { OnNavigate } from '../route';
import api from '../api';
import { collectRefs, supportsRefs } from '../../shared/backRefs';

/**
 * 记录详情里的「被谁引用」面板（v1.18.0）。
 *
 * 以前详情只对接口列出了「关联用例」「最近执行（3 条）」，其它引用关系（流程模板里
 * 引用的接口 / 页面、挂在站点下的接口、缺陷关联的接口 / 站点 / 执行）要改要删时
 * 只能靠记忆。这里把它们汇总成一块紧凑的清单，每条都能点过去。
 *
 * 分工：
 *   · shared/backRefs.js —— 纯函数：给目标 id 和几份记录，算出分组与计数（可单测）；
 *   · 本文件 —— 只负责按集合取数（Promise.allSettled，各自容错）、把 nav 翻译成
 *     src/route.ts 的真实路由、渲染。
 *
 * 铁律：这是附加信息，不许把详情本体弄坏 ——
 *   · 不支持的集合直接 return null，一个请求都不发；
 *   · 全部来源都失败 → 一行灰字「引用检查暂时不可用」；
 *   · 部分来源失败 → 有什么先显示什么，并明说「可能不全」，不假装没事；
 *   · 换记录 / 卸载后过期回包一律丢掉（cancelled）；渲染异常由 ErrorBoundary 吞掉。
 */

type BackRefsProps = {
  record: any;
  onNavigate?: OnNavigate;
  onOpenCase?: (filePath: string, caseTitle: string) => void;
};

type RefItem = {
  title: string;
  sub?: string;
  nav?: any;
  recordId?: string;
  collection?: string;
};

type RefGroup = { key: string; label: string; items: RefItem[] };
type RefData = { total: number; groups: RefGroup[] };
type Phase = 'loading' | 'ready' | 'failed';

/** records:list 的回包归一化：契约是 { items, total, truncated }，兼容裸数组（mock / 老主进程） */
function listItems(res: any): any[] {
  if (Array.isArray(res)) return res;
  return res && Array.isArray(res.items) ? res.items : [];
}

/** 一条引用的点击动作：没有可用的回调 / 目标为空时返回 null，那一行就退化成纯文本 */
function actionOf(
  item: RefItem,
  onNavigate?: OnNavigate,
  onOpenCase?: (filePath: string, caseTitle: string) => void
): (() => void) | null {
  const nav = (item && item.nav) || {};
  if (nav.kind === 'case') {
    const filePath = String(nav.filePath || '');
    const caseTitle = String(nav.caseTitle || '');
    // 目标页按「文件 + 标题」定位，缺一个都打不开，不派死点击
    if (!filePath || !caseTitle) return null;
    // 优先走父页给的 onOpenCase（App.openCaseRecord 的同一入口）；没有才自己拼 cases 路由
    if (onOpenCase) return () => onOpenCase(filePath, caseTitle);
    if (onNavigate) {
      return () => onNavigate({ type: 'cases', focus: { kind: 'case', filePath, caseTitle } });
    }
    return null;
  }
  if (nav.kind === 'record') {
    const collection = String(nav.collection || '');
    const id = String(nav.id || '');
    if (!collection || !id || !onNavigate) return null;
    // 和 App.openApiRecord 同一个形状：切到目标集合页，用 focus 指定要直接打开的那条记录
    return () =>
      onNavigate({ type: 'collection', key: collection, focus: { kind: 'record', collection, id } });
  }
  return null;
}

/**
 * 渲染兜底：面板内部任何渲染期异常都只让这一块消失，RecordDetail 的字段 / 按钮照常。
 * 记录切换时外层用 key（集合 + id）重建本边界，失败状态不会粘到下一条记录上。
 */
class BackRefsBoundary extends React.Component<{ children?: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch() {
    /* 附加信息而已，自己咽下去，不往详情冒泡 */
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}

type InnerProps = {
  collection: string;
  id: string;
  onNavigate?: OnNavigate;
  onOpenCase?: (filePath: string, caseTitle: string) => void;
};

function BackRefsInner({ collection, id, onNavigate, onOpenCase }: InnerProps) {
  const [phase, setPhase] = useState<Phase>('loading');
  const [data, setData] = useState<RefData>({ total: 0, groups: [] });
  /** 有来源没读到（不是全挂）：有结果照显示，但文案要留余地，不能拍胸脯说「没有引用」 */
  const [partial, setPartial] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setPhase('loading');
    setPartial(false);
    setData({ total: 0, groups: [] });

    const records: Record<string, any[]> = {};
    let links: any[] = [];
    const jobs: Array<() => Promise<void>> = [];
    const readRecords = (name: string) => async () => {
      records[name] = listItems(await api.records(name));
    };

    // 每个集合只取和它有关系的那几份数据，不多读一条无关的集合
    if (collection === 'apis') {
      jobs.push(async () => {
        const rows = await api.linksForApi(id);
        links = Array.isArray(rows) ? rows : [];
      });
      jobs.push(readRecords('flows'), readRecords('runs'), readRecords('bugs'));
    } else if (collection === 'pages') {
      jobs.push(readRecords('flows'));
    } else if (collection === 'sites') {
      jobs.push(readRecords('apis'), readRecords('bugs'));
    } else if (collection === 'runs') {
      jobs.push(readRecords('bugs'));
    }

    // 同步抛错也收成 rejected：统一在 allSettled 里数失败数
    Promise.allSettled(jobs.map((run) => Promise.resolve().then(run)))
      .then((settled) => {
        if (cancelled) return; // 已经换了记录 / 卸载了，过期回包直接丢
        const failed = settled.filter((s) => s.status === 'rejected').length;
        if (!settled.length || failed === settled.length) {
          setPhase('failed');
          return;
        }
        try {
          const next = collectRefs({ collection, id }, { records, links });
          setData({
            total: Number(next.total) || 0,
            groups: Array.isArray(next.groups) ? next.groups : []
          });
          setPartial(failed > 0);
          setPhase('ready');
        } catch (e) {
          // 汇总本身出意外也只是一句灰字，不许抛给详情
          setPhase('failed');
        }
      })
      .catch(() => {
        if (!cancelled) setPhase('failed');
      });

    return () => {
      cancelled = true;
    };
  }, [collection, id]);

  const ready = phase === 'ready';
  const total = data.total;

  return (
    <section className="backrefs" aria-label="被谁引用">
      <div className="backrefs-head">
        <span className="backrefs-title">被谁引用</span>
        {ready && total > 0 ? <span className="backrefs-count">{total} 处</span> : null}
        {ready && total > 0 ? <span className="backrefs-hint">改或删之前先看这里</span> : null}
      </div>

      {phase === 'loading' ? <div className="backrefs-note muted">正在看谁引用了它…</div> : null}

      {phase === 'failed' ? <div className="backrefs-note muted">引用检查暂时不可用</div> : null}

      {ready && total === 0 ? (
        <div className="backrefs-note muted">
          {partial ? '有的引用来源没读到，暂时看不全' : '没有别的记录引用它'}
        </div>
      ) : null}

      {ready && total > 0 ? (
        <div className="backrefs-groups">
          {data.groups.map((g) => (
            <div className="backrefs-group" key={g.key}>
              <div className="backrefs-group-head">
                <span className="backrefs-group-label">{g.label}</span>
                <span className="backrefs-group-count">{g.items.length}</span>
              </div>
              <ul className="backrefs-list">
                {g.items.map((item, i) => {
                  const act = actionOf(item, onNavigate, onOpenCase);
                  const body = (
                    <>
                      <span className="backrefs-item-title">{item.title}</span>
                      {item.sub ? (
                        <span className="backrefs-item-sub" title={item.sub}>
                          {item.sub}
                        </span>
                      ) : null}
                    </>
                  );
                  return (
                    <li key={g.key + '-' + String(item.recordId || item.sub || '') + '-' + i}>
                      {act ? (
                        <button
                          type="button"
                          className="backrefs-item"
                          onClick={act}
                          title={
                            (item.nav && item.nav.kind === 'case' ? '打开这条用例：' : '打开这条记录：') +
                            item.title
                          }
                        >
                          {body}
                        </button>
                      ) : (
                        <span className="backrefs-item is-static">{body}</span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
          {partial ? <div className="backrefs-note muted">有的引用来源没读到，可能不全</div> : null}
        </div>
      ) : null}
    </section>
  );
}

export default function BackRefsPanel({ record, onNavigate, onOpenCase }: BackRefsProps) {
  const collection = String((record && record.collection) || '');
  const id = record && record.id !== undefined && record.id !== null ? String(record.id) : '';
  // 不支持的集合：不请求、不占地方（其它集合的详情底部保持原样）
  if (!supportsRefs(collection) || !id) return null;
  return (
    <BackRefsBoundary key={collection + ':' + id}>
      <BackRefsInner collection={collection} id={id} onNavigate={onNavigate} onOpenCase={onOpenCase} />
    </BackRefsBoundary>
  );
}
