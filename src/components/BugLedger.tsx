import React, { useEffect, useRef, useState } from 'react';
import { Modal, Input, Select, DatePicker, Button, Popconfirm } from 'antd';
import dayjs from 'dayjs';
import api from '../api';
import { toast } from '../msg';
import StepsTableEditor, { normalizeSteps, stepsToRows } from './StepsTableEditor';
import { DIALOG_W } from '../dialogWidth';

/* ========================================================================== *
 * 缺陷台账专属弹窗（v1.16.1）
 *
 * 为什么单独一套，而不是复用 RecordDetail / RecordForm：
 *   用户看完成品第一句话是「和原型差太多」——通用详情是 label 一行、值一行的
 *   流水账（还带着别的集合才有的占位文案），通用表单是十几个字段垂直堆到底。
 *   缺陷台账在原型阶段定的是另一套版式：
 *     · 详情：标题 + 严重级 / 状态 两个胶囊一行 → 三栏信息栅格 → 步骤只读表 →
 *             底栏 删除 | 编辑 | 「标记为下一状态」；
 *     · 编辑：标题 → 严重级 / 状态 两排胶囊 → 三栏下拉 / 三栏文本 → 步骤表 →
 *             备注 → 标签 + 收藏。
 *   所以这里做一套只给 bugs 用的弹窗；其它集合继续走通用那两个，各不打扰。
 *
 * 字段口径（枚举顺序 / 默认值）仍以 shared/collections.js 为唯一事实源：
 *   颜色 tone 只在这里按展示需要映射（五档严重级与五档状态）。
 * ========================================================================== */

/** 与 shared/collections.js 的 bugs.severity / bugs.status 选项一一对应（test-bugs-ledger 有对账断言） */
export const BUG_SEVERITIES = ['致命', '严重', '一般', '轻微', '建议'];
export const BUG_STATUSES = ['待处理', '处理中', '已修待验', '已关闭', '不修'];

/** 严重级 → 展示色（对齐原型：致命红 / 严重橙 / 一般紫 / 轻微、建议灰） */
export const SEVERITY_TONE: Record<string, string> = {
  致命: 'red',
  严重: 'orange',
  一般: 'purple',
  轻微: 'gray',
  建议: 'gray'
};

/** 状态 → 展示色（待处理、不修灰 / 处理中蓝 / 已修待验橙 / 已关闭绿） */
export const STATUS_TONE: Record<string, string> = {
  待处理: 'gray',
  处理中: 'blue',
  已修待验: 'orange',
  已关闭: 'green',
  不修: 'gray'
};

/**
 * 详情底栏的「标记为「下一状态」」走哪一步。
 * 只给流程上顺向的三步：待处理 → 处理中 → 已修待验 → 已关闭。
 * 「已关闭 / 不修」不给（不提供一键重新打开，免得误点把结掉的缺陷又翻出来）。
 */
export const NEXT_STATUS: Record<string, string> = {
  待处理: '处理中',
  处理中: '已修待验',
  已修待验: '已关闭'
};

/** 本地今天的 YYYY-MM-DD（与 RecordForm 的 defaultToday 同口径） */
export function bugToday(now?: Date): string {
  const d = now || new Date();
  const p = (n: number) => (n < 10 ? '0' + n : String(n));
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

/** 关联记录在下拉里的显示名：站点带环境段（如「预发 · 预发布站点」），其它就标题 */
export function bugLinkLabel(target: string, r: any): string {
  const title = (r && (r.title || (r.data && r.data.name))) || (r && r.id) || '';
  if (target === 'sites') {
    const env = r && r.data && r.data.env;
    const envText = Array.isArray(env) ? env.filter(Boolean).join(' / ') : env ? String(env) : '';
    return envText ? envText + ' · ' + title : String(title);
  }
  return String(title);
}

/** 空值显示「—」，不把 placeholder 当内容（用户截图里那排「从「接口记录」里选…」就是这么来的） */
export function bugShow(v: any): string {
  const s = v === undefined || v === null ? '' : String(v).trim();
  return s || '—';
}

function ToneChip({ text, tone }: { text: string; tone?: string }) {
  return <span className={'bug-chip bug-chip-' + (tone || 'gray')}>{text}</span>;
}

/** 下拉选项：当前值不在选项里（原记录被删 / 还没加载完）时补一条占位，别把裸 id 晾出来 */
function withStaleOption(options: any[], value: any): any[] {
  const list = Array.isArray(options) ? options.slice() : [];
  if (value && !list.some((o) => o.value === value)) list.push({ value, label: '（原记录已删除）' });
  return list;
}

/* ========================================================================== *
 * 一、缺陷编辑 / 新增表单
 * ========================================================================== */

export type BugFormModalProps = {
  open: boolean;
  /** shared/collections.js 的 bugs 集合定义（字段默认值 / placeholder 从它读，不在页面里另抄一份） */
  conf: any;
  /** 编辑已有记录；为空 = 新增 */
  record: any | null;
  /** 标签候选项（来自 CollectionPage 的 opts.tags） */
  tagOptions?: string[];
  onClose: () => void;
  onSaved: (saved: any) => void;
  /** 编辑态底栏「删除」成功后的回调（父级关闭详情 / 刷新列表） */
  onDeleted?: () => void;
};

export function BugFormModal({ open, conf, record, tagOptions, onClose, onSaved, onDeleted }: BugFormModalProps) {
  const editing = !!(record && record.id);
  const fields: any[] = (conf && conf.fields) || [];
  const fieldOf = (key: string) => fields.find((f) => f.key === key) || {};
  const sevDef = fieldOf('severity');
  const statusDef = fieldOf('status');
  const defaultSev = String(sevDef.default || '一般');
  const defaultStatus = String(statusDef.default || '待处理');
  const placeholders = {
    name: fieldOf('name').placeholder || '一句话说清问题',
    caseRef: fieldOf('caseRef').placeholder || '如 TC-ORDER-012',
    fixedIn: fieldOf('fixedIn').placeholder || '还没修可留空',
    note: fieldOf('note').placeholder || '其它想记的……'
  };

  const [data, setData] = useState<any>({});
  const [tagArr, setTagArr] = useState<string[]>([]);
  const [favorite, setFavorite] = useState(false);
  const [saving, setSaving] = useState(false);
  const [delBusy, setDelBusy] = useState(false);
  const [err, setErr] = useState('');
  const [links, setLinks] = useState<Record<string, any[]>>({});
  const nameRef = useRef<any>(null);

  /* 打开 / 换记录时灌初值：默认严重级、状态、发现日期都来自字段定义 */
  useEffect(() => {
    if (!open) return;
    const d = (record && record.data) || {};
    setData({
      name: d.name || '',
      severity: d.severity || defaultSev,
      status: d.status || defaultStatus,
      siteId: d.siteId || '',
      apiRef: d.apiRef || '',
      runRef: d.runRef || '',
      caseRef: d.caseRef || '',
      foundAt: d.foundAt || (record && record.id ? '' : bugToday()),
      fixedIn: d.fixedIn || '',
      steps: Array.isArray(d.steps) ? d.steps : [],
      note: d.note || ''
    });
    setTagArr(Array.isArray(record && record.tags) ? record.tags.slice() : []);
    setFavorite(!!(record && record.favorite));
    setErr('');
    setSaving(false);
    setDelBusy(false);
    const timer = window.setTimeout(() => {
      if (nameRef.current && typeof nameRef.current.focus === 'function') nameRef.current.focus();
    }, 60);
    return () => window.clearTimeout(timer);
    // defaultSev / defaultStatus 来自 conf 的字段定义，同一集合内不变
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, record]);

  /* 三个关联下拉：进弹窗时各拉一次（与通用表单同一条 records:list 取数路径） */
  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    const targets: [string, string][] = [
      ['siteId', 'sites'],
      ['apiRef', 'apis'],
      ['runRef', 'runs']
    ];
    (async () => {
      const out: Record<string, any[]> = {};
      await Promise.all(
        targets.map(async ([key, to]) => {
          try {
            const res: any = await api.records(to);
            const rows: any[] = Array.isArray(res) ? res : res && Array.isArray(res.items) ? res.items : [];
            out[key] = rows.map((r: any) => ({ value: r.id, label: bugLinkLabel(to, r) }));
          } catch (e) {
            out[key] = [];
          }
        })
      );
      if (alive) setLinks(out);
    })();
    return () => {
      alive = false;
    };
  }, [open]);

  const set = (key: string, value: any) => setData((prev: any) => ({ ...prev, [key]: value }));

  const save = async () => {
    const name = String(data.name || '').trim();
    if (!name) {
      setErr('标题还没填');
      toast('请填写缺陷标题', 'error');
      if (nameRef.current && typeof nameRef.current.focus === 'function') nameRef.current.focus();
      return;
    }
    if (saving) return;
    setSaving(true);
    try {
      // 老记录里可能有我们不认识的键：以原 data 打底再覆盖表单字段，别丢东西
      const payload: any = Object.assign({}, (record && record.data) || {}, data, {
        name,
        severity: data.severity || defaultSev,
        status: data.status || defaultStatus,
        steps: normalizeSteps(data.steps)
      });
      const saved: any = await api.saveRecord({
        id: record && record.id,
        collection: 'bugs',
        data: payload,
        tags: tagArr,
        favorite
      });
      toast(editing ? '已保存' : '已新增');
      onSaved(saved);
      onClose();
    } catch (e: any) {
      toast('保存失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!record || !record.id || delBusy) return;
    setDelBusy(true);
    try {
      await api.removeRecord(record.id);
      toast('已移入回收站');
      onClose();
      if (onDeleted) onDeleted();
    } catch (e: any) {
      toast('删除失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setDelBusy(false);
    }
  };

  const pill = (key: 'severity' | 'status', value: string, list: string[]) => (
    <div className="bugform-pills" role="group" aria-label={key === 'severity' ? '严重级' : '状态'}>
      {list.map((s) => (
        <button
          key={s}
          type="button"
          className={'bug-pill' + (data[key] === s ? ' is-on' : '')}
          aria-pressed={data[key] === s}
          onClick={() => set(key, s)}
        >
          {s}
        </button>
      ))}
    </div>
  );

  return (
    <Modal
      open={open}
      footer={null}
      closable={false}
      width={DIALOG_W.xl}
      centered
      onCancel={onClose}
      destroyOnClose
      className="bugmodal bugmodal-form"
    >
      {open ? (
        <div className="bugform">
          <div className="bugform-head">
            <span className="bugform-title">{editing ? '编辑缺陷' : '新增缺陷'}</span>
            <button type="button" className="bugmodal-x" aria-label="关闭" onClick={onClose}>
              ×
            </button>
          </div>

          <div className="bugform-body">
            <div className="bugform-field">
              <label className="bugform-label" htmlFor="bugf-name">
                标题 <span className="bugform-req">*</span>
              </label>
              <Input
                id="bugf-name"
                ref={nameRef}
                value={data.name || ''}
                status={err ? 'error' : undefined}
                placeholder={placeholders.name}
                autoComplete="off"
                onChange={(e) => {
                  const v = e.target.value;
                  set('name', v);
                  if (err && v.trim()) setErr('');
                }}
                onPressEnter={(e) => {
                  // 标题框里回车：不提交（下面还有一堆字段），只是收起错误提示
                  if (err && String(data.name || '').trim()) setErr('');
                }}
              />
              {err ? <div className="bugform-err">{err}</div> : null}
            </div>

            <div className="bugform-row2">
              <div className="bugform-field">
                <div className="bugform-label">严重级</div>
                {pill('severity', data.severity || '', BUG_SEVERITIES)}
              </div>
              <div className="bugform-field">
                <div className="bugform-label">状态</div>
                {pill('status', data.status || '', BUG_STATUSES)}
              </div>
            </div>

            <div className="bugform-grid3">
              <div className="bugform-field">
                <label className="bugform-label" htmlFor="bugf-site">
                  发现环境
                </label>
                <Select
                  id="bugf-site"
                  value={data.siteId || undefined}
                  options={withStaleOption(links.siteId || [], data.siteId)}
                  placeholder="选站点 / 环境"
                  allowClear
                  showSearch
                  optionFilterProp="label"
                  onChange={(v) => set('siteId', v || '')}
                  style={{ width: '100%' }}
                />
              </div>
              <div className="bugform-field">
                <label className="bugform-label" htmlFor="bugf-api">
                  关联接口
                </label>
                <Select
                  id="bugf-api"
                  value={data.apiRef || undefined}
                  options={withStaleOption(links.apiRef || [], data.apiRef)}
                  placeholder="选接口记录"
                  allowClear
                  showSearch
                  optionFilterProp="label"
                  onChange={(v) => set('apiRef', v || '')}
                  style={{ width: '100%' }}
                />
              </div>
              <div className="bugform-field">
                <label className="bugform-label" htmlFor="bugf-run">
                  关联执行
                </label>
                <Select
                  id="bugf-run"
                  value={data.runRef || undefined}
                  options={withStaleOption(links.runRef || [], data.runRef)}
                  placeholder="选执行记录"
                  allowClear
                  showSearch
                  optionFilterProp="label"
                  onChange={(v) => set('runRef', v || '')}
                  style={{ width: '100%' }}
                />
              </div>
            </div>

            <div className="bugform-grid3">
              <div className="bugform-field">
                <label className="bugform-label" htmlFor="bugf-case">
                  关联用例
                </label>
                <Input
                  id="bugf-case"
                  value={data.caseRef || ''}
                  placeholder={placeholders.caseRef}
                  onChange={(e) => set('caseRef', e.target.value)}
                />
              </div>
              <div className="bugform-field">
                <label className="bugform-label" htmlFor="bugf-found">
                  发现日期
                </label>
                <DatePicker
                  id="bugf-found"
                  value={data.foundAt ? dayjs(data.foundAt) : null}
                  format="YYYY-MM-DD"
                  placeholder="选日期"
                  onChange={(d) => set('foundAt', d ? d.format('YYYY-MM-DD') : '')}
                  style={{ width: '100%' }}
                />
              </div>
              <div className="bugform-field">
                <label className="bugform-label" htmlFor="bugf-fixed">
                  修复版本
                </label>
                <Input
                  id="bugf-fixed"
                  value={data.fixedIn || ''}
                  placeholder={placeholders.fixedIn}
                  onChange={(e) => set('fixedIn', e.target.value)}
                />
              </div>
            </div>

            <div className="bugform-field">
              <div className="bugform-label">复现步骤与预期</div>
              <StepsTableEditor value={data.steps} onChange={(next) => set('steps', next)} />
            </div>

            <div className="bugform-field">
              <label className="bugform-label" htmlFor="bugf-note">
                备注
              </label>
              <Input.TextArea
                id="bugf-note"
                value={data.note || ''}
                autoSize={{ minRows: 2, maxRows: 6 }}
                placeholder={placeholders.note}
                onChange={(e) => set('note', e.target.value)}
              />
            </div>

            <div className="bugform-hr" />

            <div className="bugform-tags">
              <Select
                mode="tags"
                value={tagArr}
                onChange={(val: string[]) => setTagArr(Array.isArray(val) ? val : [])}
                options={((tagOptions || []) as string[]).map((t) => ({ value: t, label: t }))}
                placeholder="输入后回车加标签"
                tokenSeparators={[',', '，', ' ']}
                aria-label="标签"
                style={{ minWidth: 240, maxWidth: 460, flex: '0 1 auto' }}
              />
              <button
                type="button"
                className={'bugform-fav' + (favorite ? ' is-on' : '')}
                aria-pressed={favorite}
                onClick={() => setFavorite((v) => !v)}
              >
                {favorite ? '★ 已收藏' : '☆ 收藏'}
              </button>
            </div>
          </div>

          <div className="bugform-foot">
            {editing ? (
              <Popconfirm
                title="删除这条缺陷？"
                description="会先移入回收站，可在回收站恢复"
                okText="删除"
                cancelText="取消"
                okButtonProps={{ danger: true }}
                onConfirm={remove}
              >
                <Button type="text" danger loading={delBusy} disabled={saving} className="bugform-del">
                  删除
                </Button>
              </Popconfirm>
            ) : null}
            <div className="bugform-foot-gap" />
            <Button onClick={onClose} disabled={saving}>
              取消
            </Button>
            <Button type="primary" loading={saving} onClick={save}>
              保存
            </Button>
          </div>
        </div>
      ) : null}
    </Modal>
  );
}

/* ========================================================================== *
 * 二、缺陷详情弹窗
 * ========================================================================== */

export type BugDetailModalProps = {
  record: any | null;
  /** id → 可读标题（CollectionPage 已解析；空值 / 找不到都显示「—」而不是占位提示） */
  linkMap: Record<string, string>;
  onClose: () => void;
  onEdit: () => void;
  onDeleted: () => void;
  /** 状态快进 / 编辑保存后把最新记录写回父级（父级负责刷新列表） */
  onRecordUpdated?: (saved: any) => void;
};

export function BugDetailModal({ record, linkMap, onClose, onEdit, onDeleted, onRecordUpdated }: BugDetailModalProps) {
  const open = !!record;
  const [busy, setBusy] = useState(false);
  const [delBusy, setDelBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setBusy(false);
      setDelBusy(false);
    }
  }, [open, record && record.id]);

  const data = (record && record.data) || {};
  const title = String(data.name || (record && record.title) || '(未命名)');
  const severity = String(data.severity || '');
  const status = String(data.status || '');
  const next = NEXT_STATUS[status] || '';
  const map = linkMap || {};
  const linkTitle = (id: any) => (id ? map[String(id)] || '（已删除）' : '—');
  const steps = stepsToRows(data.steps).filter((r) => String(r.step || '').trim() || String(r.expect || '').trim());
  const note = String(data.note || '').trim();
  const tags: string[] = Array.isArray(record && record.tags) ? record.tags : [];

  const advance = async () => {
    if (!record || !record.id || !next || busy) return;
    setBusy(true);
    try {
      const saved: any = await api.saveRecord({
        id: record.id,
        collection: 'bugs',
        // 以当前 data 打底只改 status —— 不丢步骤 / 备注 / 未知键
        data: Object.assign({}, data, { status: next }),
        tags: record.tags || [],
        favorite: !!record.favorite
      });
      toast('已标记为「' + next + '」');
      if (onRecordUpdated) onRecordUpdated(saved);
    } catch (e: any) {
      toast('更新状态失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!record || !record.id || delBusy) return;
    setDelBusy(true);
    try {
      await api.removeRecord(record.id);
      toast('已移入回收站');
      onDeleted();
    } catch (e: any) {
      toast('删除失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setDelBusy(false);
    }
  };

  const meta: [string, string][] = [
    ['发现环境', linkTitle(data.siteId)],
    ['关联接口', linkTitle(data.apiRef)],
    ['关联执行', linkTitle(data.runRef)],
    ['发现日期', bugShow(data.foundAt)],
    ['关联用例', bugShow(data.caseRef)],
    ['修复版本', bugShow(data.fixedIn)]
  ];

  return (
    <Modal
      open={open}
      footer={null}
      closable={false}
      width={DIALOG_W.xl}
      centered
      onCancel={onClose}
      destroyOnClose
      className="bugmodal bugmodal-detail"
    >
      {record ? (
        <div className="bugdetail">
          <div className="bugdetail-head">
            <div className="bugdetail-title" title={title}>
              {title}
            </div>
            {severity ? <ToneChip text={severity} tone={SEVERITY_TONE[severity] || 'gray'} /> : null}
            {status ? <ToneChip text={status} tone={STATUS_TONE[status] || 'gray'} /> : null}
            <button type="button" className="bugmodal-x" aria-label="关闭" onClick={onClose}>
              ×
            </button>
          </div>

          <div className="bugdetail-body">
            <div className="bugdetail-meta">
              {meta.map(([label, value]) => (
                <div className="bugdetail-metaitem" key={label}>
                  <div className="bugdetail-metalabel">{label}</div>
                  <div className={'bugdetail-metaval' + (value === '—' ? ' is-empty' : '')} title={value}>
                    {value}
                  </div>
                </div>
              ))}
            </div>

            <div className="bugdetail-sec">
              <div className="bugdetail-sec-title">复现步骤与预期</div>
              {steps.length ? (
                <table className="bugdetail-steps jmx-table">
                  <thead>
                    <tr>
                      <th className="bugdetail-steps-no">#</th>
                      <th>步骤</th>
                      <th>预期结果</th>
                    </tr>
                  </thead>
                  <tbody>
                    {steps.map((r, i) => (
                      <tr key={i}>
                        <td className="bugdetail-steps-no">{i + 1}</td>
                        <td>{r.step || ''}</td>
                        <td className={r.expect ? '' : 'is-empty'}>{r.expect || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <div className="bugdetail-empty">还没有写复现步骤</div>
              )}
            </div>

            {note ? (
              <div className="bugdetail-sec">
                <div className="bugdetail-sec-title">备注</div>
                <div className="bugdetail-note">{note}</div>
              </div>
            ) : null}

            {tags.length ? (
              <div className="bugdetail-tags">
                {tags.map((t) => (
                  <span className="bugdetail-tag" key={t}>
                    {t}
                  </span>
                ))}
                {record.favorite ? <span className="bugdetail-fav">★ 已收藏</span> : null}
              </div>
            ) : record.favorite ? (
              <div className="bugdetail-tags">
                <span className="bugdetail-fav">★ 已收藏</span>
              </div>
            ) : null}
          </div>

          <div className="bugdetail-foot">
            <Popconfirm
              title="删除这条缺陷？"
              description="会先移入回收站，可在回收站恢复"
              okText="删除"
              cancelText="取消"
              okButtonProps={{ danger: true }}
              onConfirm={remove}
            >
              <Button type="text" danger loading={delBusy} disabled={busy} className="bugdetail-del">
                删除
              </Button>
            </Popconfirm>
            <div className="bugdetail-foot-gap" />
            <Button onClick={onEdit} disabled={busy || delBusy}>
              编辑
            </Button>
            {next ? (
              <Button type="primary" loading={busy} disabled={delBusy} onClick={advance}>
                标记为「{next}」
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </Modal>
  );
}
