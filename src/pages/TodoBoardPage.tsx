/**
 * 需求待办看板（v1.21.0）
 *
 * 用来归纳手头所有要干的活（需求 / 测试任务 / 其他工作）：四列看板（待办 / 进行中 / 等待中 / 已完成），
 * 数据落通用 records 集合 `todos`（字段契约见 shared/collections.js），所以备份、回收站、
 * 导入模板自动覆盖，不需要新 IPC。
 *
 * 交互约定（用户明确要求）：
 *   · 点卡片 = 查看：其余字段只读；只有「状态 / 优先级 / 类型」三个胶囊可直接点开下拉改（选完即存，不用进编辑态）；
 *   · 点「编辑」= 进入编辑态：其余字段在表单里改，点「保存」才落库，点「取消」回到查看；
 *   · 新建 = 默认打开「识别建待办」抽屉（粘聊天记录提炼草稿）；里面的「手动创建」才进空白表单；
 *   · 删除（编辑态 / 查看态都有）= 软删进回收站，可在「回收站」恢复；
 *   · 状态下拉 / 拖拽 / 卡片上的「完成」= 只改 status，其余字段原样保留；
 *   · 截止时间 = 日期 + 时刻（本地时间 YYYY-MM-DD HH:mm）：过了时刻就算逾期，状态为「已完成」的卡片不再标红；
 *     老数据只有日期（YYYY-MM-DD）的按当天 23:59 截止，当天一整天都算「今天到期」。
 *
 * 数据保存的两个坑（都已处理）：
 *   1. store.save 的 tags / favorite 有默认值，更新时必须把原记录的值带回去，否则会被清空；
 *   2. 更新时带 baseUpdatedAt 做乐观锁，撞锁返回 { conflict:true }（不抛错）→ 提示并刷新列表。
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Button, DatePicker, Drawer, Dropdown, Empty, Form, Input, Popconfirm, Select, Spin, Tag } from 'antd';
import { DeleteOutlined, DownOutlined, EditOutlined, PlusOutlined, ReloadOutlined, SearchOutlined, ThunderboltOutlined } from '@ant-design/icons';
import dayjs, { type Dayjs } from 'dayjs';
import api, { type RecordItem } from '../api';
import { toast } from '../msg';
import TodoIntakeDrawer from '../components/TodoIntakeDrawer';
import { classifySaveResult } from '../utils/saveOutcome';
import { resolveDayEnd } from '../utils/todoIntake';

type PersistedTodo = { rec: RecordItem; diskFailed: boolean; message: string };

const COLLECTION = 'todos';

const STATUSES = ['待办', '进行中', '等待中', '已完成'] as const;
type Status = (typeof STATUSES)[number];

const KINDS = ['需求', '测试任务', '其他工作'];
const PRIORITIES = ['高', '中', '低'];

const STATUS_HINT: Record<Status, string> = {
  待办: '还没开始',
  进行中: '正在做',
  等待中: '等别人 / 等环境',
  已完成: '已交付或关闭'
};
/** 列头圆点 / 查看态状态胶囊的语义色（与 14-todos.css 的 .todo-pill.is-* 保持一致，都走主题令牌） */
const STATUS_DOT: Record<Status, string> = {
  待办: 'var(--text-3)',
  进行中: 'var(--info)',
  等待中: 'var(--warning)',
  已完成: 'var(--success)'
};
/** 查看态三个可点胶囊的配色类名（每个取值一种颜色；具体颜色在 14-todos.css） */
const STATUS_PILL: Record<Status, string> = {
  待办: 'is-todo',
  进行中: 'is-doing',
  等待中: 'is-waiting',
  已完成: 'is-done'
};
const PRIORITY_PILL: Record<string, string> = { 高: 'is-high', 中: 'is-mid', 低: 'is-low' };
const KIND_PILL: Record<string, string> = { 需求: 'is-req', 测试任务: 'is-test', 其他工作: 'is-other' };
const PRIORITY_TAG: Record<string, string> = { 高: 'red', 中: 'gold', 低: 'default' };
const PRIORITY_ORDER: Record<string, number> = { 高: 0, 中: 1, 低: 2 };

/** 「已完成」列默认只露最近 N 条；搜索 / 筛选时自动全展开（v1.24.0） */
const DONE_FOLD_N = 8;

/**
 * 看板列折叠：只在「已完成」列用（待办 / 进行中 / 等待中绝不再藏）。
 * 有搜索 / 筛选（hasFilter）或用户点了展开（expanded）时全展示，避免「搜到了却被折叠藏着」。
 */
function visibleDone<T>(list: T[], expanded: boolean, hasFilter: boolean, n: number = DONE_FOLD_N): { shown: T[]; hidden: number } {
  if (hasFilter || expanded || list.length <= n) return { shown: list, hidden: 0 };
  return { shown: list.slice(0, n), hidden: list.length - n };
}

/** 「已完成」列单独按最近更新倒序：刚拖进去 / 刚改完的排最前，折叠时不会被藏到后面 */
function sortDoneRecent<T extends { updated_at?: string }>(list: T[]): T[] {
  return list.slice().sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
}

/** 一条待办在 data 里的九个字段（与 shared/collections.js 的 todos 字段一一对应） */
type TodoData = {
  title: string;
  kind: string;
  status: Status;
  priority: string;
  dueAt: string;
  project: string;
  requester: string;
  link: string;
  note: string;
};

/** 抽屉表单值：截止时间在表单里是 Dayjs，存库一律本地时间字符串（YYYY-MM-DD HH:mm；老数据可能只有 YYYY-MM-DD） */
type TodoFormValues = {
  title: string;
  kind: string;
  status: Status;
  priority: string;
  dueAt: Dayjs | null;
  project?: string;
  requester?: string;
  link?: string;
  note?: string;
};

type DrawerMode = 'view' | 'edit';

function errText(e: any): string {
  if (!e) return '未知错误';
  if (typeof e === 'string') return e;
  return e.message || e.error || JSON.stringify(e);
}

function str(v: any): string {
  return v === null || v === undefined ? '' : String(v);
}

function isValidYmd(v: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(v) && dayjs(v).isValid();
}

/** 截止时间的两种合法写法：老数据只有日期 YYYY-MM-DD；新数据带时刻 YYYY-MM-DD HH:mm（本地时间，不存时区） */
const DUE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}))?$/;

type DueParts = { date: string; hh: number; mm: number; hasTime: boolean; ms: number };

/**
 * 解析截止时间：格式对 + 是真实存在的日子 / 时刻才算数，否则 null（脏值不会被当成逾期）。
 * 只有日期的老数据按当天 23:59 截止：当天一整天都不算逾期（与 v1.23.0 之前口径一致）。
 */
function parseDue(raw: string): DueParts | null {
  const m = DUE_TIME_RE.exec(str(raw).trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
  const hasTime = m[4] !== undefined;
  const hh = hasTime ? Number(m[4]) : 23;
  const mm = hasTime ? Number(m[5]) : 59;
  if (hh > 23 || mm > 59) return null;
  dt.setHours(hh, mm, 0, 0);
  return { date: m[1] + '-' + m[2] + '-' + m[3], hh, mm, hasTime, ms: dt.getTime() };
}

function isValidDue(v: string): boolean {
  return !!parseDue(v);
}

/** 设置里的「下班时间」HH:mm → 时间面板默认值（日期部分随便，只取时分） */
function dayEndDayjs(dayEnd: string): Dayjs {
  const m = /^(\d{2}):(\d{2})$/.exec(str(dayEnd));
  const hh = m ? Number(m[1]) : 18;
  const mm = m ? Number(m[2]) : 0;
  return dayjs().hour(hh).minute(mm).second(0).millisecond(0);
}

/** 存的截止时间 → 表单 Dayjs：老数据只有日期时按「下班时间」补时刻（保存后升级成日期+时刻） */
function dueToFormDayjs(v: string, dayEnd: string): Dayjs | null {
  const p = parseDue(v);
  if (!p) return null;
  const base = dayjs(p.date).hour(p.hh).minute(p.mm).second(0).millisecond(0);
  if (p.hasTime) return base;
  const e = dayEndDayjs(dayEnd);
  return base.hour(e.hour()).minute(e.minute());
}

function two(n: number): string {
  return n < 10 ? '0' + n : String(n);
}

/** 记录 → 九字段（老数据 / 手工导入缺字段时给出合法默认值，状态不认识就归到「待办」） */
function toData(rec: RecordItem): TodoData {
  const raw: any = (rec && rec.data) || {};
  // 三个枚举字段先 trim 再比对：手工导入 / 旧数据里带首尾空格也能认回原值
  const status = str(raw.status).trim();
  const kind = str(raw.kind).trim();
  const priority = str(raw.priority).trim();
  return {
    title: str(raw.title || (rec && rec.title)).trim(),
    kind: KINDS.indexOf(kind) >= 0 ? kind : '需求',
    status: (STATUSES as readonly string[]).indexOf(status) >= 0 ? (status as Status) : '待办',
    priority: PRIORITIES.indexOf(priority) >= 0 ? priority : '中',
    dueAt: isValidDue(str(raw.dueAt)) ? str(raw.dueAt).trim() : '',
    project: str(raw.project).trim(),
    requester: str(raw.requester).trim(),
    link: str(raw.link).replace(/\r\n?/g, '\n').trim(),
    note: str(raw.note).trim()
  };
}

/**
 * 截止时间展示口径（v1.24.0 起支持日期 + 时刻）：
 *   · 没有截止 / 脏值 → 未设截止 / 原样「截止 xxx」；
 *   · 已完成 → 只显示存的截止值，不标红、不算逾期；
 *   · 老数据只有日期（YYYY-MM-DD）→ 按天算：逾期 N 天 / 今天到期（当天不算逾期）/ 明天到期 / 还有 N 天；
 *   · 带时刻（YYYY-MM-DD HH:mm）→ 过了时刻就算逾期：
 *       更早的日子「逾期 N 天」；当天已过「今天 HH:mm 已超时」；
 *       当天未到「今天 HH:mm 到期」；次日「明天 HH:mm 到期」；再往后「还有 N 天」。
 */
function dueInfo(d: TodoData, nowMs: number = Date.now()): { text: string; over: boolean; today: boolean } {
  if (!d.dueAt) return { text: '未设截止', over: false, today: false };
  const p = parseDue(d.dueAt);
  if (!p) return { text: '截止 ' + d.dueAt, over: false, today: false };
  if (d.status === '已完成') return { text: '截止 ' + d.dueAt, over: false, today: false };
  const diff = dayjs(p.date).startOf('day').diff(dayjs(nowMs).startOf('day'), 'day');
  if (!p.hasTime) {
    if (diff < 0) return { text: '逾期 ' + -diff + ' 天', over: true, today: false };
    if (diff === 0) return { text: '今天到期', over: false, today: true };
    if (diff === 1) return { text: '明天到期', over: false, today: false };
    return { text: '还有 ' + diff + ' 天', over: false, today: false };
  }
  const hm = two(p.hh) + ':' + two(p.mm);
  if (p.ms < nowMs) {
    if (diff < 0) return { text: '逾期 ' + -diff + ' 天', over: true, today: false };
    return { text: '今天 ' + hm + ' 已超时', over: true, today: false };
  }
  if (diff <= 0) return { text: '今天 ' + hm + ' 到期', over: false, today: true };
  if (diff === 1) return { text: '明天 ' + hm + ' 到期', over: false, today: false };
  return { text: '还有 ' + diff + ' 天', over: false, today: false };
}

function isOverdue(d: TodoData): boolean {
  return d.status !== '已完成' && dueInfo(d).over;
}

/** 只看以 http(s) 开头的链接才可点（其余按纯文本展示，避免 javascript: 之类被当成链接） */
function isWebLink(v: string): boolean {
  return /^https?:\/\//i.test(v);
}

/** 参考链接支持多条：一条一行，拆成非空行并去首尾空白；只有一条时结果就一行 */
function linkLines(v: string): string[] {
  return str(v)
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

type Props = {
  /** 数据变动后通知外壳刷新侧栏角标（与 CollectionPage 的 onCounts 同一约定） */
  onCounts?: () => void;
  /** app:init 带回来的设置（取 todoDayEnd：只选日期没填时间时的默认截止时刻 / 「下班前」的含义） */
  settings?: Record<string, any>;
};

export default function TodoBoardPage({ onCounts, settings }: Props) {
  /** 下班时间（HH:mm，默认 18:00）：手填只选日期时的时间面板默认值，也是识别「下班前」的含义 */
  const dayEnd = resolveDayEnd(str(settings && settings.todoDayEnd));
  const [items, setItems] = useState<RecordItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  // 筛选
  const [q, setQ] = useState('');
  const [kind, setKind] = useState('');
  const [priority, setPriority] = useState('');
  const [project, setProject] = useState('');
  const [overdueOnly, setOverdueOnly] = useState(false);

  // 抽屉：查看 / 编辑（editing 为 null 表示新建）
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<DrawerMode>('view');
  const [editing, setEditing] = useState<RecordItem | null>(null);
  const [saving, setSaving] = useState(false);
  const [form] = Form.useForm<TodoFormValues>();

  // 快速添加（待办列顶部的输入框）
  const [quickTitle, setQuickTitle] = useState('');
  const [quickBusy, setQuickBusy] = useState(false);
  // 查看态点胶囊快捷修改（请求进行中时禁用三个胶囊，避免连点）
  const [patching, setPatching] = useState(false);

  // 拖拽
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState<Status | null>(null);
  /** 「已完成」列是否点过「展开其余 N 条」（只存组件 state，不落库；有搜索 / 筛选时自动全展开） */
  const [doneExpanded, setDoneExpanded] = useState(false);
  /** 识别建待办抽屉（「新建待办」默认打开它；手动创建才走下面的空白表单） */
  const [intakeOpen, setIntakeOpen] = useState(false);
  /** 递增 → 让识别抽屉清空已粘贴的文本 / 草稿（手动新建表单保存成功或关闭时） */
  const [intakeReset, setIntakeReset] = useState(0);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res: any = await api.records(COLLECTION);
      setItems(res && Array.isArray(res.items) ? res.items : []);
      setLoadError('');
    } catch (e: any) {
      const msg = errText(e);
      setLoadError(msg);
      toast('读取待办失败：' + msg, 'error');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  /**
   * 把一条记录写入（新建或更新）。撞乐观锁 / 没返回记录在这里统一处理并提示；成功返回最新记录 + 落盘结论。
   *
   * 注意（v1.22.1）：不要把回包里 persisted 为 false 当成失败 —— 主进程 400ms 防抖写盘，
   * 刚存完那一刻 pending 必为 true、persisted 必为 false。真实写盘失败看 persistState.ok === false：
   * 那时记录已入库，回 diskFailed:true 让调用方提醒用户（别再保存一遍，会重复）。
   */
  const persist = useCallback(async (rec: RecordItem | null, data: TodoData): Promise<PersistedTodo | null> => {
    const payload: any = {
      collection: COLLECTION,
      data,
      // 坑 1：tags / favorite 不传会被 store 按默认值清空
      tags: rec && Array.isArray(rec.tags) ? rec.tags : [],
      favorite: !!(rec && rec.favorite)
    };
    if (rec) {
      payload.id = rec.id;
      // 坑 2：乐观锁 —— 打开抽屉后记录被别处改过，主进程会回 { conflict:true } 而不是抛错
      payload.baseUpdatedAt = rec.updated_at;
    }
    const res: any = await api.saveRecord(payload);
    const out = classifySaveResult(res);
    if (out.conflict) {
      toast('这条待办刚被别处改过，已重新载入最新内容', 'warning');
      await load();
      return null;
    }
    if (!out.saved) {
      toast('保存失败：' + out.message, 'error');
      return null;
    }
    return { rec: res as RecordItem, diskFailed: out.diskFailed, message: out.message };
  }, [load]);

  /** 成功提示；写盘失败时改成 warning，把主进程给的原因带上（记录本身已入库） */
  const savedToast = useCallback((text: string, saved: PersistedTodo) => {
    if (saved.diskFailed) toast(`${text}，但写盘失败：${saved.message}（程序会自动重试，先别关软件）`, 'warning');
    else toast(text, 'success');
  }, []);

  /** 数据变动后：重读列表 + 刷新侧栏角标 */
  const reloadAll = useCallback(async () => {
    await load();
    if (onCounts) onCounts();
  }, [load, onCounts]);

  /* ------------------------------ 派生数据 ------------------------------ */

  /** 项目筛选项：从现有待办里现算（不需要单独维护配置） */
  const projects = useMemo(() => {
    const set = new Set<string>();
    for (const it of items) {
      const p = toData(it).project;
      if (p) set.add(p);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
  }, [items]);

  // 选中的项目筛选被改名 / 删光后自动退回「全部项目」，避免停在一个不存在的选项上
  useEffect(() => {
    if (project && projects.indexOf(project) < 0) setProject('');
  }, [projects, project]);

  const stats = useMemo(() => {
    let done = 0;
    let overdue = 0;
    for (const it of items) {
      const d = toData(it);
      if (d.status === '已完成') done += 1;
      if (isOverdue(d)) overdue += 1;
    }
    return { total: items.length, done, open: items.length - done, overdue };
  }, [items]);

  const hasFilter = !!(q.trim() || kind || priority || project || overdueOnly);

  const clearFilters = () => {
    setQ('');
    setKind('');
    setPriority('');
    setProject('');
    setOverdueOnly(false);
  };

  const filtered = useMemo(() => {
    const kw = q.trim().toLowerCase();
    const out = items.filter((it) => {
      const d = toData(it);
      if (kw) {
        const hay = [d.title, d.project, d.requester, d.note, d.kind].join('\n').toLowerCase();
        if (hay.indexOf(kw) < 0) return false;
      }
      if (kind && d.kind !== kind) return false;
      if (priority && d.priority !== priority) return false;
      if (project && d.project !== project) return false;
      if (overdueOnly && !isOverdue(d)) return false;
      return true;
    });
    // 排序：优先级高→低，有截止日的在前且越早越靠前，最后按最近更新
    out.sort((a, b) => {
      const da = toData(a);
      const db = toData(b);
      const pa = PRIORITY_ORDER[da.priority] === undefined ? 9 : PRIORITY_ORDER[da.priority];
      const pb = PRIORITY_ORDER[db.priority] === undefined ? 9 : PRIORITY_ORDER[db.priority];
      if (pa !== pb) return pa - pb;
      if (!!da.dueAt !== !!db.dueAt) return da.dueAt ? -1 : 1;
      if (da.dueAt !== db.dueAt) {
        // 按真实截止时刻比：带时刻的 18:00 早于只有日期的老数据（按 23:59 截止）
        const ta = parseDue(da.dueAt);
        const tb = parseDue(db.dueAt);
        if (ta && tb && ta.ms !== tb.ms) return ta.ms - tb.ms;
        return da.dueAt < db.dueAt ? -1 : 1;
      }
      return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
    });
    return out;
  }, [items, q, kind, priority, project, overdueOnly]);

  const byStatus = useMemo(() => {
    const map: Record<Status, RecordItem[]> = { 待办: [], 进行中: [], 等待中: [], 已完成: [] };
    for (const it of filtered) map[toData(it).status].push(it);
    map.已完成 = sortDoneRecent(map.已完成);
    return map;
  }, [filtered]);

  /* ------------------------------ 抽屉动作 ------------------------------ */

  const fillForm = (d: TodoData) => {
    form.setFieldsValue({
      title: d.title,
      kind: d.kind,
      status: d.status,
      priority: d.priority,
      dueAt: d.dueAt ? dueToFormDayjs(d.dueAt, dayEnd) : null,
      project: d.project,
      requester: d.requester,
      link: d.link,
      note: d.note
    });
  };

  // 打开抽屉时把表单灌成记录当前值（新建则清空 + 默认值）；等 Drawer 挂载完再灌，避免 form 未连接告警
  useEffect(() => {
    if (!open) return;
    if (editing) {
      fillForm(toData(editing));
    } else {
      form.resetFields();
      form.setFieldsValue({
        title: '',
        kind: '需求',
        status: '待办',
        priority: '中',
        dueAt: null,
        project: '',
        requester: '',
        link: '',
        note: ''
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing, mode === 'edit' && editing === null]);

  const openView = (rec: RecordItem) => {
    setEditing(rec);
    setMode('view');
    setOpen(true);
  };

  const openNew = () => {
    setIntakeOpen(true);
  };

  /** 识别抽屉里的「手动创建」：切到空白表单；「返回识别」时抽屉还挂着，已粘的文本不丢 */
  const openManual = () => {
    setIntakeOpen(false);
    setEditing(null);
    setMode('edit');
    setOpen(true);
  };

  const backToIntake = () => {
    setOpen(false);
    setIntakeOpen(true);
  };

  const closeDrawer = () => {
    // 关闭「新建待办」窗口：识别抽屉里的输入也一并清掉，下次打开是空白的
    if (!editing) setIntakeReset((n) => n + 1);
    setOpen(false);
  };

  /** 查看 → 编辑：每次都按记录当前值重置表单，丢掉上次取消时残留的改动 */
  const enterEdit = () => {
    if (!editing) return;
    fillForm(toData(editing));
    setMode('edit');
  };

  const cancelEdit = () => {
    if (editing) {
      fillForm(toData(editing));
      setMode('view');
    } else {
      setIntakeReset((n) => n + 1);
      setOpen(false);
    }
  };

  const handleFinish = async (values: TodoFormValues) => {
    const title = str(values.title).trim();
    if (!title) {
      toast('标题不能为空', 'warning');
      return;
    }
    const data: TodoData = {
      title,
      kind: KINDS.indexOf(str(values.kind)) >= 0 ? str(values.kind) : '需求',
      status: (STATUSES as readonly string[]).indexOf(str(values.status)) >= 0 ? (values.status as Status) : '待办',
      priority: PRIORITIES.indexOf(str(values.priority)) >= 0 ? str(values.priority) : '中',
      dueAt: values.dueAt ? values.dueAt.format('YYYY-MM-DD HH:mm') : '',
      project: str(values.project).trim(),
      requester: str(values.requester).trim(),
      link: str(values.link).replace(/\r\n?/g, '\n').trim(),
      note: str(values.note).trim()
    };
    setSaving(true);
    try {
      const rec = editing;
      const saved = await persist(rec, data);
      if (!saved) {
        // 撞锁：列表已刷新；关掉抽屉，让用户看最新内容再决定，避免拿旧值覆盖
        if (rec) {
          setEditing(null);
          setOpen(false);
        }
        return;
      }
      await reloadAll();
      if (rec) {
        setEditing(saved.rec);
        setMode('view');
        savedToast('已保存', saved);
      } else {
        setEditing(null);
        setIntakeReset((n) => n + 1);
        setOpen(false);
        savedToast('已创建待办', saved);
      }
    } catch (e: any) {
      toast('保存失败：' + errText(e), 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!editing) return;
    try {
      await api.removeRecord(editing.id);
      setEditing(null);
      setOpen(false);
      toast('已移到回收站，可在「回收站」恢复', 'success');
      await reloadAll();
    } catch (e: any) {
      toast('删除失败：' + errText(e), 'error');
    }
  };

  /* ------------------------------ 状态流转 ------------------------------ */

  /** 只改 status：其余八字段按记录当前值原样回写；tags / favorite 由 persist 带回 */
  const changeStatus = async (rec: RecordItem, next: Status, announce = true) => {
    const cur = toData(rec);
    if (cur.status === next) return;
    try {
      const saved = await persist(rec, { ...cur, status: next });
      if (!saved) {
        await reloadAll();
        return;
      }
      await reloadAll();
      if (announce) savedToast('已移到「' + next + '」', saved);
    } catch (e: any) {
      toast('更新状态失败：' + errText(e), 'error');
      // 失败时重读一次，避免卡片停在错误的状态上
      await load();
    }
  };

  /**
   * 查看态里点胶囊直接改一个字段（状态 / 优先级 / 类型），其余字段按当前值原样回写，不用进编辑态。
   * 成功后用回包里的最新记录刷新抽屉（带新的 updated_at，下一次乐观锁才对得上）。
   */
  const patchView = async (rec: RecordItem, field: 'status' | 'priority' | 'kind', value: string) => {
    if (patching || !editing) return;
    const cur = toData(editing);
    if (cur[field] === value) return;
    const next: TodoData =
      field === 'status'
        ? { ...cur, status: value as Status }
        : field === 'priority'
          ? { ...cur, priority: value }
          : { ...cur, kind: value };
    setPatching(true);
    try {
      const saved = await persist(rec, next);
      if (!saved) {
        // 撞锁 / 保存失败：persist 已提示并重读列表；这里把抽屉里这条也换成最新记录，别拿旧 updated_at 再保存
        try {
          const res: any = await api.records(COLLECTION);
          const list = res && Array.isArray(res.items) ? res.items : [];
          const fresh = list.find((x: RecordItem) => x.id === rec.id);
          if (fresh) setEditing(fresh);
          else {
            setEditing(null);
            setOpen(false);
          }
        } catch (_) {
          /* 重读失败就保持原样 */
        }
        return;
      }
      await reloadAll();
      setEditing(saved.rec);
      savedToast(
        field === 'status' ? '已改为「' + value + '」' : field === 'priority' ? '优先级已改为「' + value + '」' : '类型已改为「' + value + '」',
        saved
      );
    } catch (e: any) {
      toast('更新失败：' + errText(e), 'error');
      await reloadAll();
    } finally {
      setPatching(false);
    }
  };

  const addQuick = async () => {
    const title = quickTitle.trim();
    if (!title) {
      toast('先写一句要做什么，再回车', 'info');
      return;
    }
    if (quickBusy) return;
    setQuickBusy(true);
    try {
      const data: TodoData = {
        title,
        kind: '需求',
        status: '待办',
        priority: '中',
        dueAt: '',
        project: '',
        requester: '',
        link: '',
        note: ''
      };
      const saved = await persist(null, data);
      if (!saved) return;
      setQuickTitle('');
      await reloadAll();
      savedToast('已添加到待办', saved);
    } catch (e: any) {
      toast('新建失败：' + errText(e), 'error');
    } finally {
      setQuickBusy(false);
    }
  };

  /* ------------------------------ 渲染：卡片 ------------------------------ */

  const renderCard = (rec: RecordItem) => {
    const d = toData(rec);
    const done = d.status === '已完成';
    const due = dueInfo(d);
    const dragging = draggingId === rec.id;
    const moveItems = STATUSES.filter((s) => s !== d.status).map((s) => ({ key: s, label: '移到「' + s + '」' }));

    return (
      <article
        key={rec.id}
        className={
          'todo-card' + (done ? ' is-done' : '') + (due.over ? ' is-overdue' : '') + (dragging ? ' is-dragging' : '')
        }
        data-id={rec.id}
        draggable
        onClick={(e) => {
          // 卡片上的按钮 / 下拉菜单自己处理点击，不触发“查看”
          const t = e.target as HTMLElement;
          if (t && t.closest && t.closest('button, a, .ant-dropdown')) return;
          openView(rec);
        }}
        onDragStart={(e) => {
          try {
            e.dataTransfer.setData('text/plain', rec.id);
            e.dataTransfer.effectAllowed = 'move';
          } catch (_) {
            /* 某些环境 dataTransfer 只读，靠 draggingId 兜底 */
          }
          setDraggingId(rec.id);
        }}
        onDragEnd={() => {
          setDraggingId(null);
          setDragOver(null);
        }}
      >
        <div className="todo-card-tags">
          {due.over ? <Tag color="error" className="todo-tag">已逾期</Tag> : null}
          {!done && due.today ? <Tag color="warning" className="todo-tag">今天到期</Tag> : null}
          <Tag color={PRIORITY_TAG[d.priority] || 'default'} className="todo-tag">{d.priority}优先级</Tag>
          <Tag className="todo-tag">{d.kind}</Tag>
        </div>
        {/* 真正的按钮：键盘 Tab 可聚焦，Enter / Space 打开查看抽屉 */}
        <button
          type="button"
          className="todo-card-title-btn"
          onClick={(e) => {
            e.stopPropagation();
            openView(rec);
          }}
        >
          {d.title}
        </button>
        {d.note ? <div className="todo-card-note">{d.note}</div> : null}
        {d.project || d.requester ? (
          <div className="todo-card-meta">
            {d.project ? <span className="todo-meta-item" title={'所属项目：' + d.project}>{d.project}</span> : null}
            {d.requester ? <span className="todo-meta-item" title={'需求方：' + d.requester}>{d.requester}</span> : null}
          </div>
        ) : null}
        <div className="todo-card-foot">
          <span
            className={'todo-due' + (due.over ? ' is-overdue' : '')}
            title={d.dueAt ? '截止时间：' + d.dueAt : '还没设置截止时间'}
          >
            {due.text}
          </span>
          <span className="todo-card-acts">
            {!done ? (
              <button
                type="button"
                className="todo-card-act"
                title="标记为已完成"
                onClick={(e) => {
                  e.stopPropagation();
                  changeStatus(rec, '已完成');
                }}
              >
                完成
              </button>
            ) : null}
            <Dropdown
              trigger={['click']}
              menu={{
                items: moveItems,
                onClick: (info) => {
                  changeStatus(rec, info.key as Status);
                }
              }}
            >
              <button type="button" className="todo-card-act" onClick={(e) => e.stopPropagation()}>
                移到 ▾
              </button>
            </Dropdown>
          </span>
        </div>
      </article>
    );
  };

  /* ------------------------------ 渲染：抽屉 ------------------------------ */

  const view = editing ? toData(editing) : null;
  const viewDue = view ? dueInfo(view) : null;

  /** 查看态胶囊的下拉菜单：每个选项前带同款色点；当前值由 selectedKeys 打勾 */
  const pillMenu = (
    field: 'status' | 'priority' | 'kind',
    current: string,
    values: readonly string[],
    labelOf: (v: string) => string,
    clsOf: Record<string, string>
  ) => ({
    selectedKeys: [current],
    items: values.map((v) => ({
      key: v,
      label: (
        <span className="todo-pill-opt">
          <span className={'todo-pill-dot todo-pill ' + (clsOf[v] || '')} aria-hidden="true" />
          {labelOf(v)}
        </span>
      )
    })),
    onClick: (info: { key: string | number }) => {
      if (!editing) return;
      patchView(editing, field, String(info.key));
    }
  });

  const modeLabel = mode === 'view' ? '待办详情' : editing ? '编辑待办' : '新建待办';

  const drawerTitle = (
    <span className="todo-drawer-title">
      <span>{modeLabel}</span>
      {mode === 'view' ? <span className="todo-mode-pill">只读</span> : null}
    </span>
  );

  const deleteConfirm = (label: string) => (
    <Popconfirm
      title="移到回收站？"
      description="删除后可在「回收站」里恢复。"
      okText="删除"
      cancelText="取消"
      okButtonProps={{ danger: true }}
      onConfirm={handleDelete}
    >
      <Button type="text" danger icon={<DeleteOutlined />} className="todo-del-btn">
        {label}
      </Button>
    </Popconfirm>
  );

  const footer =
    mode === 'view' && editing ? (
      <div className="todo-drawer-foot">
        {deleteConfirm('删除')}
        <div className="todo-drawer-foot-right">
          <Button onClick={closeDrawer}>关闭</Button>
          <Button type="primary" icon={<EditOutlined />} onClick={enterEdit}>
            编辑
          </Button>
        </div>
      </div>
    ) : (
      <div className="todo-drawer-foot">
        {editing ? (
          deleteConfirm('删除到回收站')
        ) : (
          <Button type="text" icon={<ThunderboltOutlined />} className="todo-back-intake" onClick={backToIntake} disabled={saving}>
            返回识别
          </Button>
        )}
        <div className="todo-drawer-foot-right">
          <Button onClick={cancelEdit} disabled={saving}>
            取消
          </Button>
          <Button type="primary" loading={saving} onClick={() => form.submit()}>
            保存
          </Button>
        </div>
      </div>
    );

  const colBody = (st: Status) => {
    const list = byStatus[st];
    if (list.length) {
      const fold = st === '已完成' ? visibleDone(list, doneExpanded, hasFilter) : null;
      return (fold ? fold.shown : list).map(renderCard);
    }
    return (
      <div className="todo-col-empty">
        {hasFilter && items.length ? '没有符合条件的待办' : st === '已完成' ? '还没有完成的事项' : '暂无待办'}
      </div>
    );
  };

  return (
    <div className="todo-page">
      <header className="page-head todo-head">
        <div>
          <h1 className="page-title">需求待办</h1>
          <div className="page-desc">手头所有要干的活都在这：需求、测试任务和测试以外的工作 · 点卡片查看，点「编辑」才可修改</div>
        </div>
        <div className="page-head-right">
          <Button icon={<ReloadOutlined />} onClick={() => load()} loading={loading}>
            刷新
          </Button>
          <Button type="primary" icon={<PlusOutlined />} onClick={openNew}>
            新建待办
          </Button>
        </div>
      </header>

      <div className="todo-toolbar" role="search" aria-label="筛选待办">
        <Input
          className="todo-search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          allowClear
          prefix={<SearchOutlined style={{ color: 'var(--text-3)' }} />}
          placeholder="搜索标题 / 项目 / 对接人 / 说明"
          aria-label="搜索待办"
        />
        <Select
          className="todo-filter"
          value={kind || 'all'}
          onChange={(v) => setKind(v === 'all' ? '' : String(v))}
          aria-label="按类型筛选"
          options={[{ value: 'all', label: '全部类型' }].concat(KINDS.map((k) => ({ value: k, label: k })))}
        />
        <Select
          className="todo-filter"
          value={priority || 'all'}
          onChange={(v) => setPriority(v === 'all' ? '' : String(v))}
          aria-label="按优先级筛选"
          options={[{ value: 'all', label: '全部优先级' }].concat(PRIORITIES.map((k) => ({ value: k, label: k + '优先级' })))}
        />
        <Select
          className="todo-filter todo-filter--project"
          value={project || 'all'}
          onChange={(v) => setProject(v === 'all' ? '' : String(v))}
          aria-label="按项目筛选"
          options={[{ value: 'all', label: '全部项目' }].concat(projects.map((p) => ({ value: p, label: p })))}
        />
        <label className="todo-check">
          <input type="checkbox" checked={overdueOnly} onChange={(e) => setOverdueOnly(e.target.checked)} />
          <span>只看逾期</span>
        </label>
        {hasFilter ? (
          <Button type="link" size="small" onClick={clearFilters} className="todo-clear">
            清空筛选
          </Button>
        ) : null}
        <span className="todo-stats" aria-live="polite">
          共 {stats.total} 项 · 未完成 {stats.open} 项 · 逾期 {stats.overdue} 项
          {hasFilter ? ' · 当前显示 ' + filtered.length + ' 项' : ''}
        </span>
      </div>

      {loadError && items.length === 0 ? (
        <div className="todo-state" role="alert">
          <div className="todo-state-title">待办没读出来</div>
          <div className="todo-state-desc">{loadError}</div>
          <Button type="primary" onClick={() => load()} loading={loading}>
            重试
          </Button>
        </div>
      ) : loading && items.length === 0 ? (
        <div className="todo-state">
          <Spin />
          <div className="todo-state-desc">正在载入待办…</div>
        </div>
      ) : items.length === 0 ? (
        <div className="todo-state">
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有待办，先记一条吧">
            <Button type="primary" icon={<PlusOutlined />} onClick={openNew}>
              新建第一条待办
            </Button>
          </Empty>
        </div>
      ) : filtered.length === 0 ? (
        <div className="todo-state">
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有符合条件的待办" />
          <Button onClick={clearFilters}>清空筛选</Button>
        </div>
      ) : (
        <div className="todo-board-wrap">
          <div className="todo-board" aria-label="需求待办看板">
            {STATUSES.map((st) => {
              const list = byStatus[st];
              return (
                <section
                  key={st}
                  className={
                    'todo-col' +
                    (st === '已完成' ? ' todo-col--done' : '') +
                    (dragOver === st ? ' todo-col--over' : '') +
                    (draggingId ? ' todo-col--dragging' : '')
                  }
                  data-status={st}
                  aria-label={'「' + st + '」列，共 ' + list.length + ' 项'}
                  onDragOver={(e) => {
                    e.preventDefault();
                    try {
                      e.dataTransfer.dropEffect = 'move';
                    } catch (_) {
                      /* 忽略 */
                    }
                    if (dragOver !== st) setDragOver(st);
                  }}
                  onDragLeave={(e) => {
                    const next = e.relatedTarget as Node | null;
                    if (next && e.currentTarget.contains(next)) return;
                    if (dragOver === st) setDragOver(null);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    let id = '';
                    try {
                      id = e.dataTransfer.getData('text/plain') || '';
                    } catch (_) {
                      id = '';
                    }
                    if (!id) id = draggingId || '';
                    setDragOver(null);
                    setDraggingId(null);
                    if (!id) return;
                    const rec = items.find((x) => x.id === id);
                    if (!rec) return;
                    changeStatus(rec, st);
                  }}
                >
                  <div className="todo-col-head">
                    <span className="todo-col-dot" style={{ background: STATUS_DOT[st] }} aria-hidden="true" />
                    <h2 className="todo-col-title">{st}</h2>
                    <span className="todo-col-count">{list.length}</span>
                    <span className="todo-col-hint">{STATUS_HINT[st]}</span>
                  </div>

                  {st === '待办' ? (
                    <div className="todo-quick">
                      <Input
                        value={quickTitle}
                        onChange={(e) => setQuickTitle(e.target.value)}
                        onPressEnter={addQuick}
                        placeholder="快速记一条，回车添加…"
                        aria-label="快速新建待办"
                        maxLength={200}
                      />
                      <Button
                        icon={<PlusOutlined />}
                        onClick={addQuick}
                        loading={quickBusy}
                        aria-label="快速添加待办"
                        title="添加到「待办」"
                      />
                    </div>
                  ) : null}

                  <div className="todo-col-body">{colBody(st)}</div>
                  {st === '已完成' && !hasFilter && list.length > DONE_FOLD_N ? (
                    <div className="todo-col-more">
                      <button
                        type="button"
                        className="todo-col-more-btn"
                        aria-expanded={doneExpanded}
                        onClick={() => setDoneExpanded((v) => !v)}
                      >
                        {doneExpanded
                          ? '收起，只看最近 ' + DONE_FOLD_N + ' 条'
                          : '展开其余 ' + (list.length - DONE_FOLD_N) + ' 条'}
                      </button>
                    </div>
                  ) : null}
                </section>
              );
            })}
          </div>
        </div>
      )}

      <Drawer
        open={open}
        onClose={closeDrawer}
        width={460}
        title={drawerTitle}
        footer={footer}
        className="todo-drawer"
        styles={{ body: { paddingTop: 'var(--sp-3)' } }}
      >
        {mode === 'view' && view && editing ? (
          <div className="todo-view">
            <h3 className="todo-view-title">{view.title}</h3>
            <div className="todo-view-tags">
              <Dropdown
                trigger={['click']}
                disabled={patching}
                menu={pillMenu('status', view.status, STATUSES, (v) => v, STATUS_PILL)}
              >
                <button
                  type="button"
                  className={'todo-pill ' + STATUS_PILL[view.status]}
                  title="点击修改状态"
                  aria-label={'状态：' + view.status + '，点击修改'}
                  aria-haspopup="menu"
                >
                  {view.status}
                  <DownOutlined className="todo-pill-caret" aria-hidden="true" />
                </button>
              </Dropdown>
              <Dropdown
                trigger={['click']}
                disabled={patching}
                menu={pillMenu('priority', view.priority, PRIORITIES, (v) => v + '优先级', PRIORITY_PILL)}
              >
                <button
                  type="button"
                  className={'todo-pill ' + (PRIORITY_PILL[view.priority] || 'is-low')}
                  title="点击修改优先级"
                  aria-label={'优先级：' + view.priority + '，点击修改'}
                  aria-haspopup="menu"
                >
                  {view.priority}优先级
                  <DownOutlined className="todo-pill-caret" aria-hidden="true" />
                </button>
              </Dropdown>
              <Dropdown
                trigger={['click']}
                disabled={patching}
                menu={pillMenu('kind', view.kind, KINDS, (v) => v, KIND_PILL)}
              >
                <button
                  type="button"
                  className={'todo-pill ' + (KIND_PILL[view.kind] || 'is-other')}
                  title="点击修改类型"
                  aria-label={'类型：' + view.kind + '，点击修改'}
                  aria-haspopup="menu"
                >
                  {view.kind}
                  <DownOutlined className="todo-pill-caret" aria-hidden="true" />
                </button>
              </Dropdown>
            </div>
            <dl className="todo-view-list">
              <div className="todo-view-row">
                <dt>截止时间</dt>
                <dd>
                  {view.dueAt ? (
                    <>
                      <span>{view.dueAt}</span>
                      {viewDue && viewDue.over ? (
                        <span className="todo-view-warn is-overdue">{viewDue.text}</span>
                      ) : viewDue && viewDue.today ? (
                        <span className="todo-view-warn is-today">
                          {/ \d{2}:\d{2}$/.test(view.dueAt) ? '今天 ' + view.dueAt.slice(-5) + ' 前完成' : '今天到期（当天不算逾期）'}
                        </span>
                      ) : null}
                    </>
                  ) : (
                    <span className="todo-view-muted">未设置</span>
                  )}
                </dd>
              </div>
              <div className="todo-view-row">
                <dt>所属项目 / 业务线</dt>
                <dd>{view.project || <span className="todo-view-muted">未填写</span>}</dd>
              </div>
              <div className="todo-view-row">
                <dt>需求方 / 对接人</dt>
                <dd>{view.requester || <span className="todo-view-muted">未填写</span>}</dd>
              </div>
              <div className="todo-view-row">
                <dt>参考链接</dt>
                <dd>
                  {linkLines(view.link).length ? (
                    <div className="todo-view-links">
                      {linkLines(view.link).map((u, i) =>
                        isWebLink(u) ? (
                          <a key={i} href={u} target="_blank" rel="noopener noreferrer" className="todo-view-link">
                            {u}
                          </a>
                        ) : (
                          <span key={i} className="todo-view-link-text">
                            {u}
                          </span>
                        )
                      )}
                    </div>
                  ) : (
                    <span className="todo-view-muted">未填写</span>
                  )}
                </dd>
              </div>
              <div className="todo-view-row todo-view-row--block">
                <dt>说明 / 备注</dt>
                <dd>{view.note ? <div className="todo-view-note">{view.note}</div> : <span className="todo-view-muted">未填写</span>}</dd>
              </div>
            </dl>
            <div className="todo-view-meta">
              创建于 {dayjs(editing.created_at).isValid() ? dayjs(editing.created_at).format('YYYY-MM-DD HH:mm') : '—'}
              {' · '}
              最近更新 {dayjs(editing.updated_at).isValid() ? dayjs(editing.updated_at).format('YYYY-MM-DD HH:mm') : '—'}
            </div>
            <div className="todo-form-tip">状态 / 优先级 / 类型可直接点上面的胶囊切换，选完立即保存；其余字段点右下角「编辑」后修改。</div>
          </div>
        ) : (
          <Form<TodoFormValues> form={form} layout="vertical" requiredMark className="todo-form" onFinish={handleFinish}>
            <Form.Item
              name="title"
              label="标题"
              rules={[
                { required: true, whitespace: true, message: '标题不能为空' },
                { max: 200, message: '标题最多 200 个字' }
              ]}
            >
              <Input
                placeholder="一句话说清要做什么，如：对账报表增加按商户导出"
                maxLength={200}
                autoComplete="off"
                autoFocus={mode === 'edit'}
              />
            </Form.Item>
            <div className="todo-form-row">
              <Form.Item name="kind" label="类型">
                <Select options={KINDS.map((k) => ({ value: k, label: k }))} />
              </Form.Item>
              <Form.Item name="status" label="状态">
                <Select options={STATUSES.map((s) => ({ value: s, label: s }))} />
              </Form.Item>
            </div>
            <div className="todo-form-row">
              <Form.Item name="priority" label="优先级">
                <Select options={PRIORITIES.map((p) => ({ value: p, label: p }))} />
              </Form.Item>
              <Form.Item name="dueAt" label="截止时间">
                <DatePicker
                  style={{ width: '100%' }}
                  format="YYYY-MM-DD HH:mm"
                  showTime={{ format: 'HH:mm', defaultValue: dayEndDayjs(dayEnd) }}
                  placeholder={'选填，默认 ' + dayEnd}
                />
              </Form.Item>
            </div>
            <Form.Item name="project" label="所属项目 / 业务线">
              <Input placeholder="如：订单中心（选填）" maxLength={60} autoComplete="off" />
            </Form.Item>
            <Form.Item name="requester" label="需求方 / 对接人">
              <Input placeholder="如：产品-李敏（选填）" maxLength={60} autoComplete="off" />
            </Form.Item>
            <Form.Item name="link" label="参考链接">
              <Input.TextArea rows={3} placeholder="每行一条链接：https://…（选填）" maxLength={2000} />
            </Form.Item>
            <Form.Item name="note" label="说明 / 备注">
              <Input.TextArea rows={4} placeholder="背景、口径、验收要点…（选填）" maxLength={2000} />
            </Form.Item>
            <div className="todo-form-tip">
              过了截止时刻就算逾期（只选日期不填时间时，默认按「下班时间」{dayEnd} 截止，可在「设置」里改）；移到「已完成」后不再标红。不需要的待办直接删到回收站，可恢复。
            </div>
          </Form>
        )}
      </Drawer>

      <TodoIntakeDrawer open={intakeOpen} onClose={() => setIntakeOpen(false)} onManualCreate={openManual} onSaved={reloadAll} resetSignal={intakeReset} dayEnd={dayEnd} />
    </div>
  );
}
