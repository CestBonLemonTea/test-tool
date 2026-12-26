import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Empty, Modal, Segmented, Select, Spin, Switch } from 'antd';
import { CheckCircleOutlined, LinkOutlined, ReloadOutlined, SwapOutlined } from '@ant-design/icons';
import api from '../api';
import { DIALOG_W } from '../dialogWidth';
import { connectTargetOf, diffSites, envHealth, siteFieldsOf } from '../../shared/envCheck';

/**
 * 「环境对比 / 体检」入口按钮 + 弹窗（v1.18.0）。
 *
 * 做什么：
 *   · 环境对比：选两个站点，并排看 名称 / 访问地址 / 根地址 / 环境 / 账号 / 环境变量 / 备注；
 *   · 环境体检：逐站离线静态检查（地址完整性、主机是否一致、账号与密钥变量有没有漏填），
 *     外加每个站点一个手点的「检测连通」。
 *
 * 三条底线：
 *   1. 只读：打开弹窗只调一次本地 IPC `api.records('sites')`，不写库、不落盘；
 *   2. 不自动发网络请求：`api.sendApi` 只出现在 checkConnect 里，而 checkConnect 只绑在
 *      「检测连通」按钮的 onClick 上；useEffect 里绝不碰它；
 *   3. 不编造 / 不泄露：账号没有「最近改密时间 / 上次验证结果」，界面直说没有这两项；
 *      密码与 secret 变量明文不进展示文本（摘要由 shared/envCheck.js 统一产出）。
 *
 * 样式见 src/styles/11-envcheck.css（类前缀 .envck-）。
 */

type Props = {
  /** 可选：从体检卡片跳去打开某条网站记录；不传就不显示「打开记录」入口 */
  onOpenRecord?: (id: string) => void;
};

type TabKey = 'diff' | 'health';

type CheckState = {
  phase: 'loading' | 'done';
  ok?: boolean;
  text?: string;
};

/** records:list 回包归一化：契约是 `{ items, total, truncated }`，也兜一层裸数组（与 RecordDetail.listItems 同口径） */
function listItems(res: any): any[] {
  if (Array.isArray(res)) return res;
  return res && Array.isArray(res.items) ? res.items : [];
}

/** 站点在界面里的稳定 key：优先用记录 id；缺 id 的坏数据退回下标 */
function siteKeyOf(site: any, index: number): string {
  return site && site.id !== undefined && site.id !== null ? String(site.id) : '__idx_' + index;
}

function errorText(e: any): string {
  if (e && typeof e === 'object' && e.message) return String(e.message);
  return String(e == null ? '未知错误' : e);
}

/** 提示里的失败原因截断：只给一眼能读的长度，完整内容不展开（错误里本来也没有密钥） */
function clipText(raw: any, max: number): string {
  const t = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
}

/** 连通按钮被禁用时的原因文案（与 shared/envCheck.connectTargetOf 的 reason 对应） */
function connectHint(reason: string): string {
  if (reason === 'empty') return '先填根地址或访问地址，才能检测连通';
  if (reason === 'bad-url') return '地址不是合法的 http(s)，没法检测连通';
  return '';
}

export default function EnvCompareButton({ onOpenRecord }: Props = {}) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<TabKey>('diff');
  const [sites, setSites] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [reloadTick, setReloadTick] = useState(0);

  const [aId, setAId] = useState('');
  const [bId, setBId] = useState('');
  const [onlyDiff, setOnlyDiff] = useState(false);

  /** 连通检测结果：只活在组件 state 里，不写库、不落盘；按站点 key 存 */
  const [checks, setChecks] = useState<Record<string, CheckState>>({});
  /** 回包作废序号：关窗 / 重新加载时自增，在路上的旧回包不再写回 state */
  const runSeq = useRef(0);
  /** 每站一把同步闸：状态更新是异步的，防止连点发出两次请求 */
  const inFlightRef = useRef<Record<string, boolean>>({});

  const close = () => {
    runSeq.current += 1;
    setOpen(false);
  };

  /**
   * 打开时读一次网站记录（本地 IPC，不是网络请求）。重试按钮 / 重新打开都会再读。
   * 失败只提示、不清空到崩；卸载或关闭后不再 setState。
   */
  useEffect(() => {
    if (!open) return;
    let alive = true;
    runSeq.current += 1;
    inFlightRef.current = {};
    setChecks({});
    setLoading(true);
    setLoadError('');
    (async () => {
      try {
        const res = await api.records('sites');
        if (!alive) return;
        setSites(listItems(res));
      } catch (e: any) {
        if (!alive) return;
        setSites([]);
        setLoadError(errorText(e));
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
      runSeq.current += 1;
    };
  }, [open, reloadTick]);

  // 站点列表变了：A 默认第一条、B 默认第二条；原来的选择还在就保留
  useEffect(() => {
    if (!sites.length) {
      setAId('');
      setBId('');
      return;
    }
    const ids = sites.map((s, i) => siteKeyOf(s, i));
    setAId((prev) => (prev && ids.indexOf(prev) >= 0 ? prev : ids[0]));
    setBId((prev) => (prev && ids.indexOf(prev) >= 0 ? prev : ids[Math.min(1, ids.length - 1)]));
  }, [sites]);

  const options = useMemo(
    () =>
      sites.map((s, i) => {
        const d = siteFieldsOf(s);
        const name = String(d.name == null ? '' : d.name).trim() || '（未命名站点）';
        const env = String(d.env == null ? '' : d.env).trim();
        return {
          value: siteKeyOf(s, i),
          name,
          label: (
            <span className="envck-opt">
              <span className="envck-opt-name">{name}</span>
              {env ? <span className="envck-envtag">{env}</span> : null}
            </span>
          )
        };
      }),
    [sites]
  );

  // 渲染时用的有效选择：sites 刚到、state 还没被 effect 同步的那一帧也不会空着
  const aValue = options.some((o) => o.value === aId) ? aId : options[0] ? options[0].value : '';
  const bIdx = Math.min(1, options.length - 1);
  const bValue = options.some((o) => o.value === bId) ? bId : bIdx >= 0 ? options[bIdx].value : '';
  const aIndex = options.findIndex((o) => o.value === aValue);
  const bIndex = options.findIndex((o) => o.value === bValue);
  const siteA = aIndex >= 0 ? sites[aIndex] : null;
  const siteB = bIndex >= 0 ? sites[bIndex] : null;

  const diff = useMemo(() => (siteA && siteB ? diffSites(siteA, siteB) : null), [siteA, siteB]);
  const shownRows = useMemo(
    () => (diff ? (onlyDiff ? diff.rows.filter((r) => !r.same) : diff.rows) : []),
    [diff, onlyDiff]
  );

  const issues = useMemo(() => envHealth(sites), [sites]);
  const issuesBySite = useMemo(() => {
    const map: Record<string, any[]> = {};
    for (const it of issues) {
      const k = String(it.siteId == null ? '' : it.siteId);
      if (!map[k]) map[k] = [];
      map[k].push(it);
    }
    return map;
  }, [issues]);

  /**
   * 手动连通检测：全文件唯一碰 api.sendApi 的地方，只由「检测连通」按钮的 onClick 触发。
   * 发一次 GET（不带账号密码、不带任何 cookie / 密钥变量），成功显示「HTTP 状态码 · 耗时 ms」，
   * 失败显示「连不上：<message 截断>」。结果只写进 checks state。
   */
  const checkConnect = async (key: string, target: string) => {
    if (inFlightRef.current[key]) return;
    inFlightRef.current[key] = true;
    const seq = runSeq.current;
    setChecks((prev) => ({ ...prev, [key]: { phase: 'loading' } }));
    try {
      const fn = (api as any).sendApi;
      if (typeof fn !== 'function') throw new Error('当前环境不支持发请求（没有 sendApi）');
      const raw = await fn({ method: 'GET', url: target });
      if (seq !== runSeq.current) return;
      if (raw && raw.ok === true) {
        const status = Number(raw.status);
        const ms = Number(raw.durationMs);
        const statusText = Number.isFinite(status) && status > 0 ? 'HTTP ' + status : 'HTTP 状态未知';
        const msText = Number.isFinite(ms) && ms >= 0 ? Math.round(ms) + ' ms' : '耗时未知';
        setChecks((prev) => ({ ...prev, [key]: { phase: 'done', ok: true, text: statusText + ' · ' + msText } }));
      } else {
        const msg = raw && typeof raw === 'object' ? String(raw.message || raw.code || '') : '';
        setChecks((prev) => ({
          ...prev,
          [key]: { phase: 'done', ok: false, text: '连不上：' + clipText(msg || '没有拿到响应', 120) }
        }));
      }
    } catch (e: any) {
      if (seq !== runSeq.current) return;
      setChecks((prev) => ({
        ...prev,
        [key]: { phase: 'done', ok: false, text: '连不上：' + clipText(errorText(e), 120) }
      }));
    } finally {
      if (seq === runSeq.current) inFlightRef.current[key] = false;
    }
  };

  return (
    <>
      <Button
        icon={<SwapOutlined />}
        onClick={() => setOpen(true)}
        title="并排对比两个环境的字段差异，并做离线静态体检；连通检测只在你手动点击时发一次请求"
      >
        {'环境对比 / 体检'}
      </Button>

      <Modal
        open={open}
        onCancel={close}
        width={DIALOG_W.xl}
        title="环境对比 / 体检"
        footer={
          <Button onClick={close}>关闭</Button>
        }
      >
        <div className="envck-root">
          <div className="envck-top">
            <Segmented
              value={tab}
              onChange={(v) => setTab(v === 'health' ? 'health' : 'diff')}
              options={[
                { label: '环境对比', value: 'diff' },
                { label: '环境体检', value: 'health' }
              ]}
            />
            <span className="envck-hint">只读本地记录，不会改动任何数据</span>
          </div>

          {loadError ? (
            <Alert
              type="error"
              showIcon
              message="读取网站记录失败"
              description={loadError}
              action={
                <Button size="small" icon={<ReloadOutlined />} onClick={() => setReloadTick((n) => n + 1)}>
                  重试
                </Button>
              }
            />
          ) : null}

          {loading ? (
            <div className="envck-loading" role="status" aria-live="polite">
              <Spin size="small" />
              <span>正在读取网站记录…</span>
            </div>
          ) : null}

          {!loading && !loadError && tab === 'diff' ? (
            sites.length === 0 ? (
              <div className="envck-empty">
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有网站记录" />
              </div>
            ) : sites.length < 2 ? (
              <Alert
                type="info"
                showIcon
                message="至少要有两个环境才能对比"
                description="现在只有一条网站记录；「环境体检」页签可以照常使用。"
              />
            ) : (
              <div className="envck-diff">
                <div className="envck-pickers">
                  <div className="envck-picker">
                    <span className="envck-picker-label">A</span>
                    <div className="envck-picker-control">
                      <Select
                        value={aValue || undefined}
                        options={options}
                        onChange={(v) => setAId(String(v))}
                        aria-label="选择环境 A"
                        popupMatchSelectWidth={false}
                      />
                    </div>
                  </div>
                  <div className="envck-picker">
                    <span className="envck-picker-label">B</span>
                    <div className="envck-picker-control">
                      <Select
                        value={bValue || undefined}
                        options={options}
                        onChange={(v) => setBId(String(v))}
                        aria-label="选择环境 B"
                        popupMatchSelectWidth={false}
                      />
                    </div>
                  </div>
                </div>

                {aValue && bValue && aValue === bValue ? (
                  <div className="envck-same-pick">两边选的是同一个站点，内容会完全一致。</div>
                ) : null}

                {diff ? (
                  <>
                    <div className="envck-diff-bar">
                      <span
                        className={'envck-diff-sum ' + (diff.diffCount ? 'is-diff' : 'is-same')}
                        role="status"
                        aria-live="polite"
                      >
                        {diff.diffCount ? diff.diffCount + ' 个字段不同' : '两边一致'}
                      </span>
                      <label className="envck-switch" htmlFor="envck-only-diff">
                        <Switch id="envck-only-diff" size="small" checked={onlyDiff} onChange={(v) => setOnlyDiff(v)} />
                        <span>只看差异</span>
                      </label>
                    </div>

                    {onlyDiff && shownRows.length === 0 ? (
                      <div className="envck-diff-none">两边一致，没有差异字段。</div>
                    ) : (
                      <div className="envck-diff-wrap">
                        <table className="jmx-table envck-diff-table" aria-label="环境字段并排对比">
                          <colgroup>
                            <col className="envck-col-field" />
                            <col />
                            <col />
                          </colgroup>
                          <thead>
                            <tr>
                              <th scope="col">字段</th>
                              <th scope="col">A（{aIndex >= 0 ? options[aIndex].name : '—'}）</th>
                              <th scope="col">B（{bIndex >= 0 ? options[bIndex].name : '—'}）</th>
                            </tr>
                          </thead>
                          <tbody>
                            {shownRows.map((row) => (
                              <tr key={row.key} className={row.same ? 'is-same' : 'is-diff'}>
                                <td>
                                  <span className="envck-field-label">{row.label}</span>
                                  <span className="envck-field-flag">{row.same ? '一致' : '不同'}</span>
                                </td>
                                <td>
                                  <div className="envck-cell-text">{row.aText}</div>
                                </td>
                                <td>
                                  <div className="envck-cell-text">{row.bText}</div>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </>
                ) : null}
              </div>
            )
          ) : null}

          {!loading && !loadError && tab === 'health' ? (
            sites.length === 0 ? (
              <div className="envck-empty">
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有网站记录" />
              </div>
            ) : (
              <div className="envck-health">
                <div className="envck-health-note">
                  <div>
                    静态体检只看本地记录、不联网：检查地址是否完整、账号和密钥变量有没有漏填。账号里没有保存「最近改密时间」和「上次验证结果」，这里不会编造这两项。
                  </div>
                  <div>
                    连通检测是你手点的一次请求，不会自动发：点「检测连通」才用 GET 探一次根地址（没填就用访问地址），结果只留在当前窗口，不写库、不落盘。
                  </div>
                </div>

                {sites.map((site, i) => {
                  const key = siteKeyOf(site, i);
                  const d = siteFieldsOf(site);
                  const sid = site && site.id !== undefined && site.id !== null ? String(site.id) : '';
                  const siteIssues = issuesBySite[sid] || [];
                  const name = String(d.name == null ? '' : d.name).trim() || '（未命名站点）';
                  const env = String(d.env == null ? '' : d.env).trim();
                  const target = connectTargetOf(site);
                  const hint = connectHint(target.reason);
                  const st = checks[key];

                  return (
                    <div className="envck-site" key={key}>
                      <div className="envck-site-head">
                        <span className="envck-site-name">{name}</span>
                        {env ? <span className="envck-envtag">{env}</span> : null}
                        {onOpenRecord && sid ? (
                          <Button
                            type="link"
                            size="small"
                            className="envck-open"
                            onClick={() => {
                              onOpenRecord(sid);
                              close();
                            }}
                          >
                            打开记录
                          </Button>
                        ) : null}
                        <div className="envck-site-actions">
                          <Button
                            size="small"
                            icon={<LinkOutlined />}
                            loading={!!st && st.phase === 'loading'}
                            disabled={!target.ok}
                            onClick={() => checkConnect(key, target.url)}
                            title={target.ok ? '手动发一次 GET 请求，测一下这个地址能不能连' : hint}
                          >
                            检测连通
                          </Button>
                        </div>
                      </div>

                      {siteIssues.length ? (
                        <ul className="envck-issues">
                          {siteIssues.map((it: any, j: number) => (
                            <li className={'envck-issue is-' + it.level} key={it.code + '-' + j}>
                              <span className={'envck-level envck-level-' + it.level} data-level={it.level}>
                                {it.level === 'warn' ? '警告' : '提示'}
                              </span>
                              <span className="envck-issue-text">{it.text}</span>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <div className="envck-ok">
                          <CheckCircleOutlined className="envck-ok-icon" aria-hidden="true" />
                          <span>没发现静态问题 ✓</span>
                        </div>
                      )}

                      <div className="envck-check-row">
                        {target.url ? (
                          <span className="envck-check-target" title={target.url}>
                            连通目标：{target.url}
                          </span>
                        ) : (
                          <span className="envck-check-target">{hint}</span>
                        )}
                        {target.url && !target.ok ? <span className="envck-check-hint">{hint}</span> : null}
                        {st && st.phase === 'loading' ? <span className="envck-check-result is-loading">正在请求…</span> : null}
                        {st && st.phase === 'done' ? (
                          <span className={'envck-check-result ' + (st.ok ? 'is-ok' : 'is-fail')} role="status">
                            {st.text}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            )
          ) : null}
        </div>
      </Modal>
    </>
  );
}
