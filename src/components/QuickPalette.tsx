import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import api from '../api';
import type { Route } from '../route';
import { COLLECTIONS } from '../../shared/collections';
import {
  buildActions,
  buildModules,
  buildRecordItems,
  moveIndex,
  searchPalette
} from '../../shared/quickPalette';

/**
 * 全局快捷窗（Quick Palette，v1.16.0）。
 *
 * 入口只有两个：托盘菜单「快速搜索  Ctrl+Alt+K」/ 全局热键 Ctrl+Alt+K。
 * 主进程收到后发 `palette:open`，本组件订阅 api.onQuickSearch 打开浮层。
 * 锁屏期间由 App 决定不渲染本组件（主进程也不会在 locked 时发事件）——两道保险。
 *
 * 数据：
 *   · 模块（集合 / 工具 / 固定页面 / 动作）是静态目录，来自 shared/collections.js；
 *   · 记录在每次打开时通过 api.records(key) 拉一次，上一次的结果先留着垫屏（缓存），
 *     新结果回来再替换；失败只给一行轻提示，模块搜索照常可用。
 *
 * 匹配 / 分组 / 键盘索引的规则全在 shared/quickPalette.js（纯函数，有独立测试）。
 */

type QuickPaletteProps = {
  /** 选中后的跳转：就是 App 的 setRoute */
  onNavigate: (route: Route) => void;
  /** 「立即锁定」动作用：App 的 doLock（api.lock() + setLocked(true)） */
  onLock?: () => void | Promise<void>;
  /** 锁屏等场景由父组件显式禁用（App 在锁屏分支里根本不渲染本组件，这是第二道保险） */
  disabled?: boolean;
};

type RecordMap = Record<string, any[]>;

/** 记录拉取失败时给一句人话，不把整段堆栈甩到界面上 */
function briefError(e: any): string {
  const msg = String((e && e.message) || e || '未知错误');
  return msg.length > 80 ? msg.slice(0, 80) + '…' : msg;
}

export default function QuickPalette({ onNavigate, onLock, disabled = false }: QuickPaletteProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  /** 当前高亮项在「全部结果」flat 数组里的下标（-1 = 没有） */
  const [active, setActive] = useState(0);
  /** 上次拉到的记录（按集合分组）；每次打开先拿它垫屏，再后台刷新 */
  const [recordMap, setRecordMap] = useState<RecordMap>({});
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');

  const inputRef = useRef<HTMLInputElement | null>(null);
  /** 拉取序号：关掉再开 / 重复刷新时，只认最后一次请求的回包 */
  const loadSeq = useRef(0);
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;

  /* 静态目录：集合 + 工具 + 固定页面；动作只有一个「立即锁定」 */
  const modules = useMemo(() => buildModules(), []);
  const actions = useMemo(() => buildActions(), []);
  const recordItems = useMemo(() => buildRecordItems(recordMap), [recordMap]);

  const result = useMemo(
    () => searchPalette({ query, modules, records: recordItems, actions }),
    [query, modules, recordItems, actions]
  );
  const flat: any[] = result.flat;
  const activeIndex = flat.length ? Math.min(Math.max(active, 0), flat.length - 1) : -1;

  /** 下标 → 条目在 flat 里的位置（渲染时给每一项算 id / aria-selected） */
  const indexOf = useMemo(() => {
    const map = new Map<string, number>();
    flat.forEach((it: any, i: number) => map.set(it.id, i));
    return map;
  }, [flat]);

  const close = useCallback(() => setOpen(false), []);

  /* ---------------- 拉记录 ---------------- */

  const loadRecords = useCallback(() => {
    const seq = ++loadSeq.current;
    setLoading(true);
    setLoadError('');
    const keys: string[] = ((COLLECTIONS as any[]) || []).map((c) => String(c && c.key)).filter(Boolean);

    Promise.all(
      keys.map((key) => {
        let p: any;
        try {
          p = api.records(key);
        } catch (e) {
          return Promise.reject(e);
        }
        return Promise.resolve(p).then((res: any) => ({
          key,
          items: Array.isArray(res) ? res : (res && Array.isArray(res.items) ? res.items : [])
        }));
      })
    )
      .then((arr) => {
        if (seq !== loadSeq.current) return;
        const next: RecordMap = {};
        arr.forEach(({ key, items }) => {
          next[key] = items;
        });
        setRecordMap(next);
        setLoadedOnce(true);
        setLoading(false);
      })
      .catch((e: any) => {
        if (seq !== loadSeq.current) return;
        setLoading(false);
        setLoadError(briefError(e));
      });
  }, []);

  /* ---------------- 订阅主进程事件：palette:open ---------------- */

  useEffect(() => {
    if (disabled) return undefined;
    let off: any = null;
    let cancelled = false;

    try {
      const subscribe = (api as any).onQuickSearch;
      if (typeof subscribe === 'function') {
        const ret = subscribe(() => {
          if (cancelled || disabledRef.current) return;
          setOpen(true);
        });
        if (typeof ret === 'function') off = ret;
        else if (ret && typeof ret.catch === 'function') ret.catch(() => {});
      }
    } catch (e) {
      /* 预加载缺失时没有事件源：保持关闭，不影响 App 其余部分 */
    }

    /*
     * 就绪标记：主进程在「窗口是刚创建的」情况下，要靠它判断渲染层订阅好了没有
     * （见 electron/main.js 的 openQuickPalette）。卸载 / 被禁用时摘掉。
     */
    if (typeof document !== 'undefined') document.documentElement.setAttribute('data-tt-palette', 'ready');

    return () => {
      cancelled = true;
      if (typeof document !== 'undefined') document.documentElement.removeAttribute('data-tt-palette');
      if (typeof off === 'function') {
        try {
          off();
        } catch (e) {
          /* 取消订阅失败不影响卸载 */
        }
      }
    };
  }, [disabled]);

  /* 被父组件禁用（例如进入锁屏）时立刻收起 */
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  /* ---------------- 每次打开：清空输入、聚焦、刷新记录 ---------------- */

  useEffect(() => {
    if (!open) return undefined;
    setQuery('');
    setActive(0);
    loadRecords();
    const timer = window.setTimeout(() => {
      if (inputRef.current) inputRef.current.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [open, loadRecords]);

  /* ---------------- 选中 / 打开 ---------------- */

  const choose = useCallback(
    (item: any) => {
      if (!item) return;
      setOpen(false);
      if (item.kind === 'action') {
        if (item.action === 'lock' && typeof onLock === 'function') {
          try {
            const ret = onLock();
            if (ret && typeof (ret as any).catch === 'function') (ret as any).catch(() => {});
          } catch (e) {
            /* 锁定失败：保持现状，不把浮层留在半关闭状态 */
          }
        }
        return;
      }
      if (item.nav && typeof onNavigate === 'function') onNavigate(item.nav as Route);
    },
    [onNavigate, onLock]
  );

  /* ---------------- 键盘：↑↓ 选择、Enter 打开、Esc 关闭 ---------------- */

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      /* 中文输入法组词时的回车 / 方向键归输入法，不抢 */
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (!flat.length) return;
        setActive(moveIndex(activeIndex, 1, flat.length));
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (!flat.length) return;
        setActive(moveIndex(activeIndex, -1, flat.length));
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        const item = activeIndex >= 0 ? flat[activeIndex] : null;
        if (item) choose(item);
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [open, flat, activeIndex, choose]);

  /* 高亮项始终滚在可视区内（长列表里按 ↓ 不会跑到屏幕外） */
  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const el = typeof document !== 'undefined' ? document.getElementById('qp-item-' + activeIndex) : null;
    if (el && typeof (el as any).scrollIntoView === 'function') {
      (el as any).scrollIntoView({ block: 'nearest' });
    }
  }, [open, activeIndex]);

  if (!open || disabled) return null;

  const hasResult = flat.length > 0;
  const showEmpty = !hasResult;
  const emptyTitle = result.empty
    ? '没有可跳转的模块'
    : loading
      ? '正在加载记录…'
      : '没有找到匹配「' + query.trim() + '」的模块或记录';
  const emptyDesc = result.empty
    ? '目录里暂时没有可搜索的入口'
    : loading
      ? '模块会先出来，记录稍等一下'
      : '换个关键词试试，比如「网站」「接口」「设置」；也可以按空格分开多个词';

  return (
    <div
      className="qp-overlay"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
      onWheel={(e) => e.stopPropagation()}
    >
      <div className="qp-card" role="dialog" aria-modal="true" aria-label="快速搜索">
        <div className="qp-search">
          <svg className="qp-search-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" strokeWidth="2" />
            <line x1="16.5" y1="16.5" x2="21" y2="21" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          </svg>
          <input
            ref={inputRef}
            className="qp-input"
            type="text"
            value={query}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            placeholder="搜索模块、记录或动作…"
            aria-label="快速搜索：输入模块名、记录标题或标签"
            role="combobox"
            aria-expanded="true"
            aria-controls="qp-results"
            aria-autocomplete="list"
            aria-activedescendant={activeIndex >= 0 ? 'qp-item-' + activeIndex : undefined}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
          />
          {loading ? (
            <span className="qp-loading" aria-live="polite">
              正在加载记录…
            </span>
          ) : null}
          <kbd className="qp-esc-hint">Esc</kbd>
        </div>

        <div className="qp-results" id="qp-results" role="listbox" aria-label="搜索结果">
          {result.groups.map((group: any) => (
            <div className="qp-group" key={group.id} role="group" aria-label={group.label}>
              <div className="qp-group-title">
                <span>{group.label}</span>
                <span className="qp-group-count">{group.total}</span>
              </div>
              {group.items.map((item: any) => {
                const idx = indexOf.get(item.id);
                const selected = idx === activeIndex;
                return (
                  <div
                    key={item.id}
                    id={'qp-item-' + idx}
                    role="option"
                    aria-selected={selected}
                    className={'qp-item' + (selected ? ' active' : '')}
                    onMouseEnter={() => {
                      if (typeof idx === 'number') setActive(idx);
                    }}
                    onClick={() => choose(item)}
                  >
                    <div className="qp-item-main">
                      <div className="qp-item-title">{item.title}</div>
                      {item.desc ? <div className="qp-item-desc">{item.desc}</div> : null}
                    </div>
                    {item.badge ? <span className="qp-item-badge">{item.badge}</span> : null}
                  </div>
                );
              })}
              {group.more > 0 ? (
                <div className="qp-more">
                  还有 {group.more} 条，再输入几个字缩小范围
                </div>
              ) : null}
            </div>
          ))}

          {showEmpty ? (
            <div className="qp-empty" role="status">
              <div className="qp-empty-title">{emptyTitle}</div>
              <div className="qp-empty-desc">{emptyDesc}</div>
            </div>
          ) : null}

          {loadError && !loading ? (
            <div className="qp-error" role="status">
              记录没加载出来（{loadError}），模块和动作仍然可以搜索
            </div>
          ) : null}
          {!loadedOnce && loading ? <div className="qp-skeleton-note">记录加载中，模块已经可以先选</div> : null}
        </div>

        <div className="qp-foot" aria-hidden="true">
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> 选择
          </span>
          <span>
            <kbd>Enter</kbd> 打开
          </span>
          <span>
            <kbd>Esc</kbd> 关闭
          </span>
          <span className="qp-foot-right">只搜模块、记录与动作，不搜密钥类字段</span>
        </div>
      </div>
    </div>
  );
}
