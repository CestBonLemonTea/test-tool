import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Input, Modal, Popconfirm, Select, Space, Tag, Tooltip } from 'antd';
import {
  CopyOutlined,
  DatabaseOutlined,
  DeleteOutlined,
  FolderOpenOutlined,
  ReloadOutlined
} from '@ant-design/icons';
import api from '../api';
import { toast } from '../msg';
import StateEmpty from './states/StateEmpty';
import { DIALOG_W } from '../dialogWidth';
// 编码 / 解码 / CSV 全在 shared/dataPool.js（纯函数，node 可测）；这里只管界面和 API 调用
import { LIMITS, decodeDataset, encodeDataset, summaryOf, toCsvText } from '../../shared/dataPool';

/**
 * 测试数据池（v1.18.0）。
 *
 * 页面里拆两个出口：
 *   · DataPoolCard（默认导出）—— 数据池列表卡片：载入回多字段 / 复制 CSV / 删除进回收站；
 *   · DataPoolSaveModal（具名导出）—— 「保存为数据池」弹窗：起名 + 可选关联用例 / 执行 / 备注。
 *
 * 为什么拆出来：DataTool 页本身状态已经很多（fields / multiRows / multiSnap / 大数量导出…），
 * 数据池的列表拉取、保存、删除都走现有 records 系列 API（api.records / api.saveRecord /
 * api.removeRecord / api.copy），不新增 IPC 通道，也没必要再往 DataTool 里塞一堆界面状态。
 * 载入必须改 DataTool 的字段表和多字段结果，所以由 DataTool 通过 onLoad 回调接手。
 */

/** 列表里的一条数据集（decodeDataset 的产物 + 记录元信息） */
type PoolItem = {
  id: string;
  updatedAt: number;
  name: string;
  columns: string[];
  rows: string[][];
  caseRef: string;
  runRef: string;
  note: string;
  /** 解码时发现的结构问题；非空 = 这条数据坏了（载入 / 复制 CSV 禁用，但仍可删除） */
  errors: string[];
  ok: boolean;
};

/** 交给 DataTool 载入的最小载荷 */
export type DataPoolDraft = { name: string; columns: string[]; rows: string[][] };

export type DataPoolCardProps = {
  /** 变化就重新拉一次列表（DataTool 保存成功后 +1） */
  refreshKey?: number;
  /** 点「载入」：把解码好的数据集交回 DataTool，由它写回多字段模式 */
  onLoad?: (draft: DataPoolDraft) => void;
};

/**
 * records:list 回包兼容：新契约是 `{items,total,truncated}`，老 mock / 老主进程可能还是裸数组。
 * 和 RecordDetail 里 listItems 的兼容写法一致，别假设一定带 items。
 */
function listItems(res: any): any[] {
  if (Array.isArray(res)) return res;
  return res && Array.isArray(res.items) ? res.items : [];
}

/** 把任意异常转成能给人看的一句话 */
function errText(e: any): string {
  if (!e) return '未知错误';
  if (typeof e === 'string') return e;
  return e.message ? String(e.message) : String(e);
}

/** 「测试执行」下拉里显示的文字：记录标题优先，其次 data.name，最后退回 id */
function runLabel(rec: any): string {
  const d = rec && rec.data ? rec.data : {};
  return String((rec && (rec.title || d.name)) || (rec && rec.id) || '').trim();
}

/**
 * 数据池卡片：放「测试数据」页多字段结果下方（整宽）。
 * mount 时拉 api.records('datasets')，保存成功后由 refreshKey 触发重拉。
 */
export default function DataPoolCard({ refreshKey = 0, onLoad }: DataPoolCardProps) {
  const [items, setItems] = useState<PoolItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [truncated, setTruncated] = useState<{ shown: number; total: number } | null>(null);
  /** runs 记录 id → 标题：把 runRef 显示成人看得懂的执行记录名；拉不到就退回显示 id */
  const [runTitles, setRunTitles] = useState<Record<string, string>>({});
  const [copyingId, setCopyingId] = useState('');
  const [deletingId, setDeletingId] = useState('');

  /** 请求序号：只认最后一次回包（连点刷新 / 保存后刷新时，旧回包晚到不能覆盖新列表） */
  const seqRef = useRef(0);
  /** 卸载后别再把回包写进 state */
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const reload = useCallback(async () => {
    const seq = ++seqRef.current;
    setLoading(true);
    try {
      const [dsRes, runsRes] = await Promise.all([
        api.records('datasets'),
        // 执行记录只用来把 runRef 翻成标题：拉不到不影响数据池列表
        api.records('runs').catch(() => null)
      ]);
      if (!aliveRef.current || seq !== seqRef.current) return;
      const next: PoolItem[] = listItems(dsRes).map((r: any) => {
        const d = decodeDataset(r && r.data);
        return {
          id: String((r && r.id) || ''),
          updatedAt: Number(r && r.updated_at) || 0,
          name: d.name,
          columns: d.columns,
          rows: d.rows,
          caseRef: d.caseRef,
          runRef: d.runRef,
          note: d.note,
          errors: d.errors,
          ok: d.ok
        };
      });
      // 最近保存 / 修改的排前面（新建 / 更新都会刷新 updated_at）；时间相同保持原顺序
      next.sort((a, b) => b.updatedAt - a.updatedAt);
      const titles: Record<string, string> = {};
      for (const r of listItems(runsRes)) {
        const label = runLabel(r);
        if (r && r.id && label) titles[String(r.id)] = label;
      }
      setItems(next);
      setRunTitles(titles);
      const total = dsRes && typeof (dsRes as any).total === 'number' ? (dsRes as any).total : next.length;
      const cut = !!(dsRes && (dsRes as any).truncated) || total > next.length;
      setTruncated(cut ? { shown: next.length, total } : null);
      setError('');
    } catch (e: any) {
      if (!aliveRef.current || seq !== seqRef.current) return;
      // 读失败不清掉已有列表（上一次的结果先留着），顶部给出原因 + 重试；首次就失败 → 空态 + 失败文案
      setError(errText(e));
    } finally {
      if (aliveRef.current && seq === seqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload, refreshKey]);

  /** 复制 CSV（不带 BOM：粘进 Excel / 编辑器都干净；要下载带 BOM 的文件用页面上的「导出 CSV」） */
  const copyCsv = async (it: PoolItem) => {
    if (!it.ok) return;
    setCopyingId(it.id);
    try {
      const text = toCsvText(it.columns, it.rows, { bom: false });
      await api.copy(text, false);
      toast('已复制「' + it.name + '」的 CSV（' + summaryOf(it.columns, it.rows) + '）');
    } catch (e: any) {
      toast('复制失败：' + errText(e), 'error');
    } finally {
      setCopyingId('');
    }
  };

  /**
   * 删除 = 移入回收站（api.removeRecord 是软删除，只打 deleted_at），
   * 所以文案说清楚「还能找回」，别让人以为数据没了。
   */
  const removeItem = async (it: PoolItem) => {
    if (!it.id || deletingId) return;
    setDeletingId(it.id);
    try {
      const res: any = await api.removeRecord(it.id);
      if (res === false) {
        toast('这条数据集已经不在库里了，刷新一下列表', 'warning');
      } else {
        toast('已移入回收站，可在回收站里恢复');
      }
      // 先从本地列表拿掉（界面立刻有反馈），再拉一次真源对齐 total / truncated
      setItems((prev) => prev.filter((x) => x.id !== it.id));
      void reload();
    } catch (e: any) {
      toast('删除失败：' + errText(e), 'error');
    } finally {
      setDeletingId('');
    }
  };

  const load = (it: PoolItem) => {
    if (!it.ok || !onLoad) return;
    // 传副本：DataTool 后面会改自己的状态，别让它改到列表里的这份
    onLoad({ name: it.name, columns: it.columns.slice(), rows: it.rows.map((r) => r.slice()) });
  };

  const count = items.length;

  return (
    <div className="panel datapool-card">
      <div className="datapool-head">
        <div className="datapool-head-main">
          <DatabaseOutlined className="datapool-head-icon" />
          <div className="datapool-head-text">
            <div className="datapool-title-row">
              <span className="datapool-title">数据池</span>
              {count ? <Tag className="datapool-tag datapool-count">{truncated ? truncated.total : count} 个数据集</Tag> : null}
            </div>
            <div className="datapool-sub">
              存好的测试数据集：可载入回多字段模式、复制 CSV；跟着备份一起走，删了进回收站。
            </div>
          </div>
        </div>
        <Button size="small" icon={<ReloadOutlined />} onClick={() => void reload()} loading={loading}>
          刷新
        </Button>
      </div>

      <div className="datapool-body">
        {error ? (
          <Alert
            className="datapool-alert"
            type={items.length ? 'warning' : 'error'}
            showIcon
            message={items.length ? '数据池刷新失败，下面还是上一次的列表' : '没读到数据池'}
            description={
              <div className="datapool-alert-desc">
                <span className="datapool-alert-msg">{error}</span>
                <Button size="small" onClick={() => void reload()}>
                  重试
                </Button>
              </div>
            }
          />
        ) : null}

        {!items.length && loading ? (
          <div className="datapool-loading muted">正在读数据池…</div>
        ) : null}

        {!items.length && !loading && !error ? (
          <StateEmpty
            size="inline"
            kind="no-data"
            object="数据集"
            desc="在上面的「多字段组合」里生成一批数据，点「保存为数据池」存下来；之后就能在这里载入、复制 CSV。"
            action={{ label: '刷新', onClick: () => void reload() }}
          />
        ) : null}

        {items.length ? (
          <div className="datapool-list">
            {items.map((it) => {
              const runText = it.runRef ? runTitles[it.runRef] || it.runRef : '';
              return (
                <div className="datapool-item" key={it.id || it.name}>
                  <div className="datapool-main">
                    <div className="datapool-line">
                      <span className="datapool-name">{it.name}</span>
                      <Tag className="datapool-tag datapool-size">{summaryOf(it.columns, it.rows)}</Tag>
                      {it.caseRef ? (
                        <Tag className="datapool-tag datapool-ref" color="blue" title={'关联用例：' + it.caseRef}>
                          关联用例：{it.caseRef}
                        </Tag>
                      ) : null}
                      {runText ? (
                        <Tag className="datapool-tag datapool-ref" color="purple" title={'关联执行：' + runText}>
                          关联执行：{runText}
                        </Tag>
                      ) : null}
                      {!it.ok ? (
                        <Tag className="datapool-tag" color="red">
                          数据损坏
                        </Tag>
                      ) : null}
                    </div>
                    {it.note ? (
                      <div className="datapool-note muted" title={it.note}>
                        {it.note}
                      </div>
                    ) : null}
                    {!it.ok && it.errors.length ? (
                      <div className="datapool-broken">{it.errors.join('；')}</div>
                    ) : null}
                  </div>

                  <Space size={6} wrap className="datapool-ops">
                    <Tooltip title={it.ok ? '载入到上面的「多字段组合」，可继续复制 / 导出 / 重新生成' : '数据不完整，不能载入'}>
                      <span>
                        <Button
                          size="small"
                          icon={<FolderOpenOutlined />}
                          disabled={!it.ok || !onLoad}
                          onClick={() => load(it)}
                        >
                          载入
                        </Button>
                      </span>
                    </Tooltip>
                    <Tooltip title={it.ok ? '复制成 CSV 文本（首行表头，可直接粘贴）' : '数据不完整，不能复制 CSV'}>
                      <span>
                        <Button
                          size="small"
                          icon={<CopyOutlined />}
                          disabled={!it.ok}
                          loading={copyingId === it.id}
                          onClick={() => void copyCsv(it)}
                        >
                          复制 CSV
                        </Button>
                      </span>
                    </Tooltip>
                    <Popconfirm
                      title="删除这个数据集？"
                      description="会移入回收站，之后可以在回收站里恢复。"
                      okText="删除"
                      cancelText="取消"
                      okButtonProps={{ danger: true }}
                      onConfirm={() => removeItem(it)}
                    >
                      <Button size="small" danger icon={<DeleteOutlined />} loading={deletingId === it.id}>
                        删除
                      </Button>
                    </Popconfirm>
                  </Space>
                </div>
              );
            })}
          </div>
        ) : null}

        {truncated ? (
          <div className="datapool-foot muted">
            只显示了前 {truncated.shown} 条（共 {truncated.total} 条）—— 记录太多被截断了，可以先在「数据池」集合页里清理。
          </div>
        ) : null}
      </div>
    </div>
  );
}

/* ========================================================================== *
 * 保存弹窗
 * ========================================================================== */

export type DataPoolSaveModalProps = {
  open: boolean;
  /** 当前多字段结果的列名（生成快照优先，见 DataTool 的 activeFieldNames） */
  columns: string[];
  /** 当前多字段结果的行（只有完整结果才允许打开本弹窗） */
  rows: string[][];
  onCancel?: () => void;
  onSaved?: (saved: any) => void;
};

/**
 * 「保存为数据池」弹窗：名称（必填）+ 关联用例（可选文本）+ 关联执行（可选，下拉选 runs）+ 备注（可选）。
 *
 * 校验不另写一套：直接调 shared/dataPool.encodeDataset，errors 原样就地列出来，不通过不调保存。
 * 保存走现有 api.saveRecord（新建不传 id），落到 datasets 集合 —— 侧栏资产组、备份、导出自动覆盖。
 */
export function DataPoolSaveModal({ open, columns, rows, onCancel, onSaved }: DataPoolSaveModalProps) {
  const [name, setName] = useState('');
  const [caseRef, setCaseRef] = useState('');
  const [runRef, setRunRef] = useState('');
  const [note, setNote] = useState('');
  const [errors, setErrors] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [runs, setRuns] = useState<{ value: string; label: string }[]>([]);
  /** idle / loading = 还在拉；ready = 有列表（可能为空）；failed = 拉不到 → 退化成手填 Input */
  const [runsState, setRunsState] = useState<'idle' | 'loading' | 'ready' | 'failed'>('idle');
  const nameRef = useRef<any>(null);

  /* 每次打开都从干净的表单开始（上一次取消 / 保存的内容不带过来） */
  useEffect(() => {
    if (!open) return undefined;
    setName('');
    setCaseRef('');
    setRunRef('');
    setNote('');
    setErrors([]);
    setSaving(false);
    const timer = window.setTimeout(() => {
      if (nameRef.current && typeof nameRef.current.focus === 'function') nameRef.current.focus();
    }, 60);
    return () => window.clearTimeout(timer);
  }, [open]);

  /* 打开时拉一次「测试执行」列表给下拉用；失败不拦保存，退化成普通输入框 */
  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    setRunsState('loading');
    (async () => {
      try {
        const res: any = await api.records('runs');
        if (!alive) return;
        const opts = listItems(res)
          .map((r: any) => ({ value: String((r && r.id) || ''), label: runLabel(r) }))
          .filter((o) => !!o.value);
        setRuns(opts);
        setRunsState('ready');
      } catch (e) {
        if (!alive) return;
        setRuns([]);
        setRunsState('failed');
      }
    })();
    return () => {
      alive = false;
    };
  }, [open]);

  const save = async () => {
    if (saving) return;
    const enc = encodeDataset({ name, columns, rows, caseRef, runRef, note });
    if (!enc.ok || !enc.data) {
      // 校验失败就地列原因，不保存、不关窗
      setErrors(enc.errors && enc.errors.length ? enc.errors : ['数据校验没通过，请检查后再试']);
      return;
    }
    setErrors([]);
    setSaving(true);
    try {
      const saved: any = await api.saveRecord({
        collection: 'datasets',
        data: enc.data,
        tags: [],
        favorite: false
      });
      if (saved && saved.conflict) {
        setErrors(['保存被拦下了：这条数据在别处被改过，请关掉弹窗刷新后再试']);
        return;
      }
      if (saved && saved.persisted === false) {
        // 主进程落盘失败时 persisted=false：记录只在内存里，得说清楚，别只报「已保存」
        toast('已存入数据池，但还没写进磁盘（只在内存里）', 'warning');
      } else {
        toast('已存入数据池：' + enc.data.name);
      }
      if (onSaved) onSaved(saved);
    } catch (e: any) {
      const msg = errText(e);
      setErrors(['保存失败：' + msg]);
      toast('保存失败：' + msg, 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      title="保存为数据池"
      width={DIALOG_W.sm}
      onCancel={() => {
        if (!saving && onCancel) onCancel();
      }}
      onOk={() => void save()}
      okText="保存"
      cancelText="取消"
      confirmLoading={saving}
      maskClosable={!saving}
    >
      <div className="datapool-form">
        <div className="datapool-form-meta">
          将保存当前多字段结果：<b>{summaryOf(columns, rows)}</b>
          <span className="datapool-form-meta-sub">列名和值原样存下，字段类型不存</span>
        </div>

        <div className="datapool-field">
          <label className="datapool-label" htmlFor="datapool-save-name">
            数据集名称<span className="datapool-req">*</span>
          </label>
          <Input
            id="datapool-save-name"
            ref={nameRef}
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={LIMITS.name}
            placeholder="如：回归用-老用户账号"
            allowClear
          />
        </div>

        <div className="datapool-field">
          <label className="datapool-label" htmlFor="datapool-save-case">
            关联用例（可选）
          </label>
          <Input
            id="datapool-save-case"
            value={caseRef}
            onChange={(e) => setCaseRef(e.target.value)}
            maxLength={LIMITS.caseRef}
            placeholder="TC 编号或用例名，如 TC-ORDER-012"
            allowClear
          />
        </div>

        <div className="datapool-field">
          <label className="datapool-label" htmlFor="datapool-save-run">
            关联执行（可选）
          </label>
          {runsState === 'failed' ? (
            <>
              <Input
                id="datapool-save-run"
                value={runRef}
                onChange={(e) => setRunRef(e.target.value)}
                maxLength={LIMITS.runRef}
                placeholder="执行记录没读出来，可先留空（或手填记录 id）"
                allowClear
              />
              <div className="datapool-hint">
                没读到「测试执行」列表（不影响保存）；之后可在侧栏「数据池」里补关联。
              </div>
            </>
          ) : (
            <Select
              id="datapool-save-run"
              value={runRef || undefined}
              onChange={(v) => setRunRef(v ? String(v) : '')}
              options={runs}
              loading={runsState === 'loading' || runsState === 'idle'}
              allowClear
              showSearch
              optionFilterProp="label"
              placeholder="从「测试执行」里选一条，可留空"
              notFoundContent={runsState === 'loading' || runsState === 'idle' ? '加载中…' : '还没有执行记录，可留空'}
              style={{ width: '100%' }}
            />
          )}
        </div>

        <div className="datapool-field">
          <label className="datapool-label" htmlFor="datapool-save-note">
            备注（可选）
          </label>
          <Input.TextArea
            id="datapool-save-note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={LIMITS.note}
            rows={3}
            showCount
            placeholder="这批数据给谁用、什么场景、有什么坑…"
          />
        </div>

        {errors.length ? (
          <Alert
            type="error"
            showIcon
            className="datapool-form-err"
            message="还不能保存"
            description={
              <ul className="datapool-err-list">
                {errors.map((m, i) => (
                  <li key={i}>{m}</li>
                ))}
              </ul>
            }
          />
        ) : null}
      </div>
    </Modal>
  );
}
