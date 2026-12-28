import React, { useEffect, useMemo, useRef, useState } from 'react';
import { capabilitiesOf } from '../features/collections/capabilities';
import { Modal, Input, Select, DatePicker, Switch, Tooltip, Button, AutoComplete } from 'antd';
import { ImportOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import api from '../api';
import { toast } from '../msg';
import { COLLECTION_MAP } from '../../shared/collections';
import VarsEditor, { parseVars, serializeVars } from './VarsEditor';
import StepsTableEditor, { normalizeSteps } from './StepsTableEditor';
import { EnvVarsEditor, ENV_VARS_FIELD, dropEmptyEnvVars } from '../features/env/siteFields';
import { siteIsEnv } from '../../shared/envResolve';
import SiteBaseUrlField from './SiteBaseUrlField';
import { siteFieldHint, siteFormBlockers } from '../features/env/siteBaseUrl';
import ScenePicker from './ScenePicker';
import AccountsEditor, { dropEmptyAccounts, parseAccounts } from './AccountsEditor';
import { duplicateAccountKeysHint } from '../../shared/accountLabels.js';
import PageElementsEditor, { dropEmptyElements } from './PageElementsEditor';
import { visibleFields } from '../../shared/runs';
// 上线结论的三态校验只认 shared/verdict.js 一份（详情页画 Tag 也读它）
import { validateVerdict } from '../../shared/verdict';
import {
  appendOptionValue,
  asArray,
  fieldOptions,
  getOptionsSync,
  labelOf,
  loadOptions,
  mergeOptionCache,
  withCurrentOption,
  OptionsMap
} from '../options';
import { convertSelectionToVar, VAR_NAME_PATTERN } from '../utils';
import { dialogWidthOf } from '../dialogWidth';

/* ------------------------------------------------------------------ *
 * 写库前的体积预检查（和 electron/store.js 的字节闸同一口径）
 *
 * 为什么前端还要算一遍：后端那道闸是**兜底**，等它回一个
 * RECORD_TOO_LARGE / RECORD_FIELD_TOO_LARGE，用户已经等了一趟 IPC 往返，
 * 而且提示只能说「保存失败：…」。这里在点保存之前、输入时就当场算出来，
 * 能说清「这框超了多少 / 上限多少 / 该怎么办」。
 *
 * ⚠️ 两边数字必须一致：改这里要同步改 electron/store.js 顶上的
 * RECORD_MAX_BYTES / RECORD_TEXT_FIELD_MAX_BYTES。
 * scripts/test-data-safety.cjs 有一条断言直接把两份源码里的数字比出来，漂移会红。
 *
 * 拦谁：只按 type=code / textarea 判（和后端 largeTextFieldsOf 一致）——
 * 账号列表、页面元素那类结构化字段不按 256 KB 卡，只受「整条 1 MB」约束。
 * ------------------------------------------------------------------ */
const RECORD_MAX_BYTES = 1024 * 1024;
const RECORD_TEXT_FIELD_MAX_BYTES = 256 * 1024;

/** UTF-8 字节数：中文一个字 3 字节，不能拿字符串长度当体积 */
const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;

/**
 * 快路径门槛：UTF-8 一个字符最多 4 字节，所以字符数 ≤ 上限/4 时
 * 字节数**必然**不超限，连编码都不用做。
 *
 * 为什么值得：这个判断每次输入都会跑一遍。正常字段（备注、几行 SQL、头部）
 * 为了「算个体积」每敲一个键就把整段文字 UTF-8 编码一次，纯属自找卡顿 ——
 * 而「打字都卡」正是这一整套改动要治的病。
 */
const OVERSIZE_MIN_CHARS = Math.floor(RECORD_TEXT_FIELD_MAX_BYTES / 4);

/**
 * 大文本字段「超限的字节数」（没超返回 0）。
 * 非字符串（老数据的数组 / 对象）按 JSON 算，和后端 fieldBytesOf 同一个口径。
 */
const oversizeFieldBytes = (value: any) => {
  if (value === undefined || value === null) return 0;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const s = text === undefined ? '' : String(text);
  if (s.length <= OVERSIZE_MIN_CHARS) return 0;
  const bytes = utf8Bytes(s);
  return bytes > RECORD_TEXT_FIELD_MAX_BYTES ? bytes : 0;
};

/** 可读字节数（MB 保留一位小数，和后端 recordBytesText 一致） */
const humanBytes = (n: number) => {
  const v = Math.max(0, Number(n) || 0);
  if (v >= 1024 * 1024) return (v / (1024 * 1024)).toFixed(1) + ' MB';
  if (v >= 1024) return Math.round(v / 1024) + ' KB';
  return v + ' B';
};

/**
 * 保存前的体积问题说明（没问题返回空串）。
 * 判定顺序和后端一致：先逐个字段（能指名是哪个框），再判整条总量。
 */
function payloadSizeProblem(conf: any, payload: any): string {
  for (const f of conf.fields || []) {
    if (f.type !== 'code' && f.type !== 'textarea') continue;
    const bytes = oversizeFieldBytes(payload[f.key]);
    if (!bytes) continue;
    return (
      `「${f.label || f.key}」有 ${humanBytes(bytes)}，超过单字段上限 ${humanBytes(RECORD_TEXT_FIELD_MAX_BYTES)}` +
      `（多出 ${humanBytes(bytes - RECORD_TEXT_FIELD_MAX_BYTES)}）。` +
      `响应体 / 执行日志只存摘要或前 N 条就行，完整内容留报告目录、文件或 Apifox 里 —— ` +
      `库里存大文本会让之后每一次保存都变慢。`
    );
  }
  let total = 0;
  try {
    total = utf8Bytes(JSON.stringify(payload || {}));
  } catch (e) {
    // 序列化不了（循环引用之类，正常操作不会出现）：交给后端那道闸，别在这儿编错误
    return '';
  }
  if (total > RECORD_MAX_BYTES) {
    return (
      `这条记录一共 ${humanBytes(total)}，超过单条上限 ${humanBytes(RECORD_MAX_BYTES)}` +
      `（多出 ${humanBytes(total - RECORD_MAX_BYTES)}）。` +
      `把大文本换成摘要，或者拆成几条分别存 —— 库是纯内存的，每次保存都要整库重写，一条超大记录会让整个应用变卡。`
    );
  }
  return '';
}
type Props = {
  open: boolean;
  conf: any;
  record: any;
  /** cURL 导入的预填值（和 record 互斥：record 有值时忽略 prefill） */
  prefill?: any;
  /** 字段级提示（来自 cURL 解析），按 field 分组挂到对应字段旁 */
  warnings?: { field: string; text: string }[];
  onClose: () => void;
  onSaved: (rec: any) => void;
};
/**
 * 关联下拉：平铺按环境排序，每条都带「· 环境」后缀，避免同名站点分不清。
 * 目标集合没有 env 字段时就只显示名称。
 *
 * 站点（f.linkTo === 'sites'）还有一层：站点被取消「环境」标记后，
 * 它已经不在右上角环境下拉里了，但表单下拉必须让人看得出来 —— 否则用户
 * 会以为「绑了它 = 跟着右上角走」，其实地址照样按这个站点拼。
 * 处理方式与列表列（features/env/listColumns.tsx 的 envBound 分支）对齐：
 *   - 用 shared/envResolve.js 的 siteIsEnv 判（唯一口径，别自己写 asEnv !== false）；
 *   - label 前面加「非环境 · 」，后面环境段仍然拼上；
 *   - **不过滤**，仍然可选：已有记录可能正绑着一个取消环境的站点，
 *     直接把它从下拉里删掉 = 这条绑定变成「静默失效」，用户连改都改不回来。
 */
function buildLinkOptions(
  f: any,
  rows: any[],
  opts: OptionsMap
): { options: any[]; envById: Record<string, any> } {
  const targetConf = COLLECTION_MAP[f.linkTo];
  const envField =
    targetConf && targetConf.fields ? targetConf.fields.find((x: any) => x.key === 'env' && x.optionsKey) : null;
  const envList = envField ? fieldOptions(envField, opts) : [];
  const titleOf = (r: any) => r.title || (targetConf && (r.data || {})[targetConf.titleField]) || r.id;
  /** 只有「绑站点」的下拉才需要标「非环境」，其它集合的行为一字不变 */
  const markNonEnv = f.linkTo === 'sites';

  const items = rows.map((r: any) => {
    const envValue = (r.data || {}).env;
    const envArr = asArray(envValue);
    const idx = envArr.length ? envList.findIndex((o: any) => o.value === envArr[0]) : -1;
    const envLabel = envArr.map((e) => labelOf(e, envField || {}, opts)).join(' / ');
    return {
      value: r.id,
      name: titleOf(r),
      envValue,
      envLabel,
      // 记录行是 {id, data} 形状，siteIsEnv 两种形状都认（见 shared/envResolve.js）
      nonEnv: markNonEnv ? !siteIsEnv(r) : false,
      order: idx >= 0 ? idx : envList.length
    };
  });

  items.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, 'zh-Hans-CN'));

  const envById: Record<string, any> = {};
  items.forEach((it) => {
    if (it.envValue) envById[it.value] = it.envValue;
  });

  return {
    options: items.map((it) => {
      // 环境段为空时别拼出「 · · 」这种空段
      const parts = it.envLabel ? [it.name, it.envLabel] : [it.name];
      if (it.nonEnv) parts.unshift('非环境');
      return { value: it.value, label: parts.join(' · ') };
    }),
    envById
  };
}
export default function RecordForm({ open, conf, record, prefill, warnings, onClose, onSaved }: Props) {
  const [data, setData] = useState<any>({});
  const [tagArr, setTagArr] = useState<string[]>([]);
  const [favorite, setFavorite] = useState(false);
  const [saving, setSaving] = useState(false);

  /**
   * 本机解不开的密码字段（P0-1）。
   *
   * store.hydrate 会把「本机解不开」的 secret 字段从 data 里移除，
   * 并在记录上标 __secretUnreadable（只是内存标记，不落库）。
   * 这里据此：
   *   - 输入框 placeholder 写明「留空保持不变」
   *   - 提交时**不带这个键**（带了空串就等于告诉后端「清空」）
   */
  const unreadable = useMemo<string[]>(() => {
    const raw = record && (record as any).__secretUnreadable;
    return Array.isArray(raw) ? raw.map((x: any) => String(x)) : [];
  }, [record]);

  /** 顶部字段（accounts）有没有解不开的密码：路径形如 accounts[].password */
  const isSecretUnreadable = (key: string) => unreadable.some((p) => p === key || p.indexOf(key + '[]') === 0);

  /**
   * 打开表单时 accounts 的原始形态（数组 / JSON 字符串）。
   *
   * 为什么要记：迁移 v5 写进去的是**数组**，前端 AccountsEditor 只认 JSON 字符串。
   * 不归一化的话 String(数组) = "[object Object]" → 表单显示「还没有账号」，
   * 一保存就把整组账号（连同密码）抹成空。
   */
  const accountsWasArray = useRef<Record<string, boolean>>({});

  /** 按字段分组 warnings，供标签旁的 ? 使用 */
  const warnByField = useMemo(() => {
    const map: Record<string, { field: string; text: string }[]> = {};
    for (const w of warnings || []) {
      if (!w || !w.field) continue;
      if (!map[w.field]) map[w.field] = [];
      map[w.field].push(w);
    }
    return map;
  }, [warnings]);
  const [linkOptions, setLinkOptions] = useState<Record<string, any[]>>({});
  const [linkEnv, setLinkEnv] = useState<Record<string, Record<string, any>>>({});
  const [opts, setOpts] = useState<OptionsMap>(getOptionsSync());

  /* ------------------------------------------------------------------ *
   * SQL 片段：「转化为变量」
   *
   * 只有 sqls 集合的 sql 字段才有这个按钮（其他集合没有 SQL 正文）。
   * 三个状态各管一件事：
   *   sqlRef   → 拿到真正的 textarea（受控组件，光标要直接操作 DOM）
   *   sqlSel   → 记住「选区的起止」+「当时那段文字」，点按钮时用来防错位
   *   varDlg   → 改名弹框（变量名可改，比自动生成的可控）
   * ------------------------------------------------------------------ */
  const sqlRef = useRef<any>(null);
  const [sqlSel, setSqlSel] = useState<{ start: number; end: number; text: string } | null>(null);
  const [varDlg, setVarDlg] = useState<{ start: number; end: number; text: string; name: string; desc: string } | null>(
    null
  );

  /** 只有 sqls 集合的 sql 字段算「SQL 正文」 */
  const isSqlField = (f: any) => capabilitiesOf(conf).sqlEditorField === f.key;

  /** 变量表（data.vars 是 JSON 字符串） */
  const varsRows = useMemo(() => parseVars(String(data.vars || '')), [data.vars]);

  /** AntD TextArea 的 ref 不是原生 textarea，要往里挖一层 */
  const sqlTextarea = (): HTMLTextAreaElement | null => {
    const r: any = sqlRef.current;
    return r && r.resizableTextArea ? r.resizableTextArea.textArea : null;
  };

  /**
   * 记住这次选区。
   *
   * 关键点：除了起止位置，还要把「当时那段文字」一起记下来 ——
   * 用户选中之后又改了正文的话，位置就对不上了，点按钮时靠这段文字校验出来。
   */
  const rememberSqlSelection = (ta: HTMLTextAreaElement | null) => {
    if (!ta) return;
    const start = ta.selectionStart || 0;
    const end = ta.selectionEnd || 0;
    // 选区塌了（只是点了一下光标）就当没选
    if (end <= start) {
      setSqlSel(null);
      return;
    }
    setSqlSel({ start, end, text: ta.value.slice(start, end) });
  };

  /** 选区预览：太长就截断，别把工具条撑开 */
  const clipText = (s: string, n = 16) => {
    const one = String(s || '').replace(/\s+/g, ' ');
    return one.length > n ? one.slice(0, n) + '…' : one;
  };

  /** 点「转化为变量」：先校验，再弹改名框（不直接替换，给用户一次反悔机会） */
  const openVarDialog = () => {
    const cur = String(data.sql || '');
    const ta = sqlTextarea();
    // 优先用记住的选区（能查出「正文变了」）；没有就退回 DOM 当前的
    let sel = sqlSel;
    if (!sel && ta) {
      const s0 = ta.selectionStart || 0;
      const e0 = ta.selectionEnd || 0;
      sel = { start: s0, end: e0, text: cur.slice(s0, e0) };
    }
    if (!sel || !sel.text.trim()) {
      toast('先在 SQL 里选中一段文字，再点「转化为变量」', 'warning');
      return;
    }
    const probe = convertSelectionToVar(cur, sel.start, sel.end, varsRows, sel.text);
    if (!probe.ok) {
      if (probe.reason === 'changed') toast('正文已经变了，请重新选中再点一次', 'warning');
      else if (probe.reason === 'already') toast(`已经是变量了（${'{{' + probe.varName + '}}'}）`, 'warning');
      else toast('先在 SQL 里选中一段文字，再点「转化为变量」', 'warning');
      return;
    }
    setVarDlg({ start: sel.start, end: sel.end, text: sel.text, name: probe.varName, desc: '' });
  };

  /** 弹框点确定：按用户确认的名字替换正文 + 追加变量定义 */
  const applyVarDialog = () => {
    if (!varDlg) return;
    const name = varDlg.name.trim();
    if (!name) {
      toast('请填写变量名', 'warning');
      return;
    }
    if (!VAR_NAME_PATTERN.test(name)) {
      toast('变量名只能用字母、数字、下划线、点和横线，且不能以数字开头', 'warning');
      return;
    }
    if (varsRows.some((v: any) => v.name.trim() === name)) {
      toast(`已经有一个叫「${name}」的变量了，换个名字`, 'warning');
      return;
    }
    // 这里再算一次：弹框开着的时候正文可能又被改过，仍然要防错位
    const res = convertSelectionToVar(String(data.sql || ''), varDlg.start, varDlg.end, varsRows, varDlg.text, name);
    if (!res.ok) {
      setVarDlg(null);
      setSqlSel(null);
      toast(res.reason === 'changed' ? '正文已经变了，请重新选中再点一次' : '这段文字现在不能转成变量', 'warning');
      return;
    }
    // 变量表：追加一条，说明用弹框里填的
    const nextVars = res.vars.slice();
    nextVars[nextVars.length - 1] = { name, value: '', desc: varDlg.desc.trim() };
    set('sql', res.text);
    set('vars', serializeVars(nextVars));
    setVarDlg(null);
    setSqlSel(null);
    toast(`已转为 {{${name}}}`);
    // 光标落到 }} 后面；等受控值渲染完再设，否则会被打回原位置
    window.setTimeout(() => {
      const ta = sqlTextarea();
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(res.cursor, res.cursor);
    }, 0);
  };

  useEffect(() => {
    if (!open) return;
    loadOptions().then(setOpts).catch(() => {});
    const init: any = {};
    // record 优先（编辑已有记录），否则用 prefill（cURL 导入）
    const source = record && record.data ? record.data : prefill || {};
    for (const f of conf.fields) {
      const raw = source[f.key];
      if (f.type === 'multiselect') {
        init[f.key] = raw !== undefined ? asArray(raw) : asArray(f.default);
      } else if (f.type === 'accounts') {
        // 数组形态（迁移 v5 的老记录）先转成 AccountsEditor 认的 JSON 字符串
        accountsWasArray.current[f.key] = Array.isArray(raw);
        if (Array.isArray(raw)) init[f.key] = JSON.stringify(raw);
        else init[f.key] = raw !== undefined ? raw : f.default || '';
      } else if (f.type === 'select' && Array.isArray(raw)) {
        // 旧多选数据兜底（如 sites.env）：取第一个非空值，单选下拉不能拿到数组
        const first = raw.find((x: any) => x !== undefined && x !== null && String(x).trim() !== '');
        init[f.key] = first === undefined ? '' : String(first).trim();
      } else {
        // defaultToday（bugs.foundAt）：新建时默认「今天」；其余字段照旧吃 field.default
        init[f.key] = raw !== undefined ? raw : f.defaultToday ? dayjs().format('YYYY-MM-DD') : f.default || '';
      }
    }
    /**
     * prefill 里可能有**不在字段定义里的开关**（v0.81.3：sites 的 `asEnv`）。
     *
     * `asEnv` 不是 collections.js 里的字段 —— 它是列表页「设为环境」写进去的一个记号，
     * 没有输入控件。上面那个循环只灌 conf.fields 的键，所以新建站点时 `{asEnv:false}`
     * 会被原地丢掉，落库时这个键根本不存在，只能靠 siteIsEnv 的兼容口径算成「环境」。
     * 需求要的就是「新建的默认 False，不污染下拉」，所以这里把多出来的 prefill 键原样带上。
     * 只在 prefill 生效（record 为空）时做，编辑老记录不会被覆盖。
     */
    if (!(record && record.data)) {
      const extra = prefill || {};
      for (const k of Object.keys(extra)) if (!(k in init)) init[k] = extra[k];
    }
    setData(init);
    setTagArr(asArray((record && record.tags) || []));
    setFavorite(!!(record && record.favorite));
  }, [open, record, prefill, conf]);

  useEffect(() => {
    if (!open) return;
    const linkFields = conf.fields.filter((f: any) => f.type === 'link');
    linkFields.forEach(async (f: any) => {
      try {
        const res: any = await api.records(f.linkTo);
        // records:list 的回包已经从裸数组改成 { items, total, truncated }，
        // 但全仓还在逐个文件收口（预览的 mock / 没升级的主进程仍可能回数组），
        // 两种形状都认，过渡期少炸一次比多写两行值。buildLinkOptions 只要数组。
        const rows: any[] = Array.isArray(res) ? res : res && Array.isArray(res.items) ? res.items : [];
        const built = buildLinkOptions(f, rows, opts);
        setLinkOptions((prev) => ({ ...prev, [f.key]: built.options }));
        setLinkEnv((prev) => ({ ...prev, [f.key]: built.envById }));
      } catch (e) {
        /* ignore */
      }
    });
  }, [open, conf, opts]);

  const set = (key: string, value: any) => setData((prev: any) => ({ ...prev, [key]: value }));

  /** 正在保存选项集的 key：同一个选项集同时只留一次写盘，避免连点 / 连续失焦打架 */
  const optSaveRef = useRef<Record<string, boolean>>({});

  /**
   * 「可选择 + 可新建」字段：值不在选项集里就把它补进去。
   *
   * 为什么放到失焦 / 保存时才做：AutoComplete 的 onChange 每敲一个字符触发一次，
   * 在这儿直接写盘会把「资产管理系统」拆成「资」「资产」「资产管」… 一串碎词。
   * 老记录里的自由文本（导入的模块 / 项目）也走这条路，编辑一次就自动收进选项集。
   *
   * 失败只静默跳过：记录本身该存还是存，候选没记住不影响这条数据。
   */
  const rememberOption = async (f: any, value: any) => {
    const key = f && f.optionsKey;
    if (!key) return;
    const next = appendOptionValue((opts as any)[key], value);
    if (!next) return; // 空值或已经在选项集里
    if (optSaveRef.current[key]) return;
    optSaveRef.current[key] = true;
    try {
      const saved: any = await api.saveOptions(key, next);
      const list = saved && Array.isArray(saved[key]) ? saved[key] : next;
      setOpts((prev) => ({ ...prev, [key]: list }) as OptionsMap);
      // 同步进进程内缓存：别的表单 / 详情页下次打开就能选到这个新值
      mergeOptionCache(key, list);
    } catch (e) {
      /* 忽略：只是候选没记住 */
    } finally {
      optSaveRef.current[key] = false;
    }
  };

  /**
   * 当前已超限的大文本字段 → 字节数。
   *
   * 输入时就跟着算（而不是等点保存）：用户贴完一整个响应体，框下面立刻多一行红字，
   * 不用先点保存、等一圈才知道存不进去。只算 type=code/textarea 的字段，见上面的说明。
   */
  const tooBigFields = useMemo<Record<string, number>>(() => {
    const out: Record<string, number> = {};
    for (const f of conf.fields || []) {
      if (f.type !== 'code' && f.type !== 'textarea') continue;
      const bytes = oversizeFieldBytes((data as any)[f.key]);
      if (bytes) out[f.key] = bytes;
    }
    return out;
  }, [data, conf]);

  const save = async () => {
    for (const f of conf.fields) {
      if (f.required && !String(data[f.key] === undefined ? '' : data[f.key]).trim()) {
        toast(`请填写「${f.label}」`, 'error');
        return;
      }
    }
    /**
     * 站点表单的额外拦截（v0.81.3）：地址里算不出域名、根地址又空着。
     *
     * 为什么必须挡：根地址留空 = 自动用地址的域名派生，可地址是纯路径（`/admin`）时
     * 根本派不出来 —— 放它过去就会存下一条**空根地址**的记录，接口地址之后会静默拼成
     * 半截路径，谁也不知道错在哪。规则在 features/env/siteBaseUrl.ts（和字段灰字同一份）。
     */
    const blocked = siteFormBlockers(conf.key, data);
    if (blocked.length) {
      toast(blocked[0], 'error');
      return;
    }
    /**
     * 上线结论的额外拦截（v0.83）：「有条件上线 / 不能上线」却没写「上线条件」。
     *
     * 为什么不写成 required：条件字段只有在结论是那两态时才必填，写死 required 会让
     * 「可上线」的记录也存不进去。规则在 shared/verdict.js（和详情页的 Tag 同一份口径），
     * 这里只负责把 error 那句话原样弹给用户。
     */
    const verdictCheck = validateVerdict(data);
    if (!verdictCheck.ok) {
      toast(verdictCheck.error, 'error');
      return;
    }
    setSaving(true);
    try {
    // 保存前清理：丢掉完全空的账号行（编辑时不过滤，保存时才过滤）
    const payload = Object.assign({}, data);
    /** 账号「用途」重名提醒（v1.20.0）：保存成功后弹黄色轻提示，不拦保存 */
    const accountDupHints: string[] = [];
    for (const f of conf.fields) {
      if (f.type === 'accounts' && payload[f.key]) {
        payload[f.key] = dropEmptyAccounts(String(payload[f.key]));
        const dupHint = duplicateAccountKeysHint(parseAccounts(String(payload[f.key])));
        if (dupHint) accountDupHints.push(dupHint);
          // 原来是数组形态（迁移来的老记录）就还写回数组，别把存储形态改掉
          if (accountsWasArray.current[f.key] && payload[f.key]) {
            try {
              payload[f.key] = JSON.parse(payload[f.key]);
            } catch (e) {
              /* 解析失败就按字符串存，至少不丢数据 */
            }
          }
        }
        // 页面元素：丢掉空行 + 序列化成 JSON（steps 同样在保存时丢空行，落库只留有效步骤）
        if (f.type === 'elements' && payload[f.key]) payload[f.key] = dropEmptyElements(payload[f.key]);
        if (f.type === 'steps') payload[f.key] = normalizeSteps(payload[f.key]);
        /**
         * 环境变量（variables）：保存时丢掉「变量名空着」的行。
         *
         * 为什么不放在输入时清：用户点「+ 添加变量」正要敲名字，此时 key 还是空的，
         * 输入时清会把**正在输入的那一行**当场删掉；点保存才是「填完了」的信号。
         * 变量名有、值空的行会保留（先占位后填值是正常用法），判定口径见
         * siteFields.tsx 的 dropEmptyEnvVars。
         *
         * 本机解不开的密钥（unreadable / isSecretUnreadable）走的是 type=secret 的键，
         * 正常不会落到这里；条件里仍显式排除一次，避免以后有人把 variables 也标成
         * secret 时，这条清理把「留空 = 保持不变」的语义吃掉。
         */
        if (f.type === ENV_VARS_FIELD && payload[f.key] != null && !isSecretUnreadable(f.key)) {
          payload[f.key] = dropEmptyEnvVars(payload[f.key]);
        }
      }
      /**
       * 本机解不开的顶层密码字段：留空 = 保持不变（P0-1）。
       * 后端契约：传 undefined / 不带这个键 = 沿用磁盘原密文；
       * 传 '' = 只有解不开时才保留，所以**不能**把空串发出去。
       */
      for (const path of unreadable) {
        if (path.indexOf('[].') >= 0) continue; // 嵌套路径由 store 按账号逐条合并
        const cur = payload[path];
        if (cur === undefined || cur === null || String(cur) === '') delete payload[path];
      }
      /**
       * 体积先拦一道（**不等 IPC 往返**）。
       * 放在 payload 清理之后：账号空行 / 元素空行已经去掉，量的是真正要发出去的那份。
       * 后端 electron/store.js 里还有一道同口径的闸兜底 —— 那道管的是「别的调用方 / 导入 / 同步」，
       * 这道管的是「用户在表单里当场就知道」。
       */
      const sizeProblem = payloadSizeProblem(conf, payload);
      if (sizeProblem) {
        toast(sizeProblem, 'error');
        return;
      }
      // 「可选择 + 可新建」：用户输入完直接点保存、没触发失焦时，这里补一次
      for (const f of conf.fields) {
        if (f.type === 'selectOrCreate') await rememberOption(f, payload[f.key]);
      }
      const saved = await api.saveRecord({
        id: record && record.id,
        collection: conf.key,
        data: payload,
        tags: tagArr,
        favorite
    });
    toast(record && record.id ? '已保存' : '已新增');
    for (const h of accountDupHints) toast(h, 'warning');
    onSaved(saved);
      onClose();
    } catch (e: any) {
      toast('保存失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setSaving(false);
    }
  };

  const renderField = (f: any) => {
    const v = data[f.key];
    /**
     * 站点的「根地址」（v0.81.3）：不再是普通输入框，改成派生行。
     *
     * 用户反馈「同一个域名要填两遍」：填完地址还得再抄一遍根地址。
     * 现在留空 = 自动用地址的域名，输入框只负责「手动覆盖」这一条路径。
     * 派生/必填/报警的判断都在 features/env/siteBaseUrl.ts，这里只负责挂上去。
     */
    if (capabilitiesOf(conf).envUrlHint && f.key === 'baseUrl') {
      return (
        <SiteBaseUrlField
          value={String(v === undefined || v === null ? '' : v)}
          url={String(data.url === undefined || data.url === null ? '' : data.url)}
          onChange={(next: string) => set(f.key, next)}
        />
      );
    }
    switch (f.type) {
      case 'select':
        return (
          <Select
            value={v || undefined}
            placeholder={f.placeholder}
            options={fieldOptions(f, opts)}
            onChange={(val) => set(f.key, val)}
            allowClear
            style={{ width: '100%' }}
          />
        );
      case 'selectOrCreate': {
        // 候选里补上「当前值」：老数据的自由文本不在选项集里，也要能正常显示 / 保存
        const candidates = withCurrentOption(fieldOptions(f, opts), v).map((o: any) => ({
          value: o.value,
          label: o.label
        }));
        return (
          <AutoComplete
            value={v}
            options={candidates}
            placeholder={f.placeholder}
            // 打字只改本地值，不写盘（见 rememberOption 的说明）
            onChange={(val) => set(f.key, val)}
            // 失焦才把新值收进选项集：下次就能从下拉里直接选
            onBlur={() => rememberOption(f, data[f.key])}
            allowClear
            style={{ width: '100%' }}
            filterOption={(input, opt) =>
              String((opt && (opt as any).value) || '')
                .toLowerCase()
                .includes(String(input || '').toLowerCase())
            }
          />
        );
      }
      case 'multiselect':
        return (
          <Select
            mode="multiple"
            value={Array.isArray(v) ? v : asArray(v)}
            placeholder={f.placeholder || '可多选'}
            options={fieldOptions(f, opts)}
            onChange={(val: string[]) => set(f.key, asArray(val))}
            optionFilterProp="label"
            allowClear
            style={{ width: '100%' }}
          />
        );
      case 'date':
        return (
          <DatePicker
            value={v ? dayjs(v) : null}
            onChange={(d) => set(f.key, d ? d.format('YYYY-MM-DD') : '')}
            style={{ width: '100%' }}
          />
        );
      case 'datetime':
        return (
          <DatePicker
            showTime
            value={v ? dayjs(Number(v)) : null}
            onChange={(d) => set(f.key, d ? d.valueOf() : '')}
            style={{ width: '100%' }}
          />
        );
      case 'number':
        return (
          <Input
            type="number"
            value={v === undefined || v === null ? '' : String(v)}
            placeholder={f.placeholder}
            onChange={(e) => set(f.key, e.target.value === '' ? '' : Number(e.target.value))}
          />
        );
      case 'link': {
        const opts = linkOptions[f.key] || [];
        const stale = v && !opts.some((o: any) => o.value === v);
        const targetConf = COLLECTION_MAP[f.linkTo];
        const hasSyncEnv =
          !!(targetConf && targetConf.fields && targetConf.fields.some((x: any) => x.key === 'env')) &&
          conf.fields.some((x: any) => x.key === 'env');
        return (
          <Select
            value={v || undefined}
            placeholder={f.placeholder}
            options={stale ? [...opts, { value: v, label: '（原记录已删除）' }] : opts}
            onChange={(val) => {
              set(f.key, val);
              // 选了站点就把它所在环境带过来，省得再手选一次；清空则不动
              const env = val && linkEnv[f.key] ? linkEnv[f.key][val] : '';
              if (hasSyncEnv && env) {
                const localEnvField = conf.fields.find((x: any) => x.key === 'env');
                set('env', localEnvField && localEnvField.type === 'multiselect' ? asArray(env) : env);
              }
            }}
            allowClear
            showSearch
            optionFilterProp="label"
            style={{ width: '100%' }}
          />
        );
      }
      case 'secret':
        return (
          <Input.Password
            value={v}
            onChange={(e) => set(f.key, e.target.value)}
            // 本机解不开时明确告诉用户「留空 = 保持不变」，别让人以为要重填
            placeholder={isSecretUnreadable(f.key) ? '本机无法解密，留空保持不变' : f.placeholder}
          />
        );
      case 'accounts':
        return <AccountsEditor value={v} onChange={(next) => set(f.key, next)} />;
      case 'elements':
        return (
          <PageElementsEditor
            value={v}
            onChange={(next) => set(f.key, next)}
            placeholder={f.placeholder}
            // 实时校验要用页面地址起浏览器；url 就是这条记录自己的字段（改一处两处同时生效）
            pageUrl={String((data || {}).url || '')}
          />
        );
      case 'scene':
        return <ScenePicker value={v} onChange={(next) => set(f.key, next)} placeholder={f.placeholder} />;
      case 'vars':
        return <VarsEditor value={v} onChange={(next) => set(f.key, next)} sqlText={String(data.sql || '')} />;
      case 'steps':
        return <StepsTableEditor value={v} onChange={(next) => set(f.key, next)} />;
      /**
       * 环境变量（v0.81.0，网站管理的 variables）。
       * 和上面的 vars 不是一回事：那个是 SQL 占位符说明，这个是「跟环境走的键值 + 密钥标记」，
       * 值可以留空、密钥要打码，所以单独一个编辑器，别把 secret 混进 SQL 变量表。
       */
      case ENV_VARS_FIELD:
        return <EnvVarsEditor value={v} onChange={(next) => set(f.key, next)} />;
      case 'code':
      case 'markdown':
        return (
          <>
            <Input.TextArea
              ref={isSqlField(f) ? sqlRef : undefined}
              className="code-area"
              value={v}
              onChange={(e) => set(f.key, e.target.value)}
              // 选中就记下来（含当时那段文字），点「转化为变量」时校验用
              onSelect={(e: any) => {
                if (isSqlField(f)) rememberSqlSelection(e.target);
              }}
              autoSize={{ minRows: f.rows || 6, maxRows: 20 }}
              placeholder={f.placeholder}
            />
            {isSqlField(f) ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4, flexWrap: 'wrap' }}>
                {/* onMouseDown 拦默认行为：点按钮不抢焦点，textarea 的选区才不会丢 */}
                <Button
                  size="small"
                  type="link"
                  icon={<ImportOutlined />}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={openVarDialog}
                  style={{ paddingInline: 0 }}
                >
                  转化为变量
                </Button>
                <span className="muted" style={{ fontSize: 12 }}>
                  {sqlSel && sqlSel.text.trim()
                    ? `已选中「${clipText(sqlSel.text)}」—— 点左边把它变成 {'{{变量}}'}，并自动加一条变量说明`
                    : `先在 SQL 里选中一段写死的值（比如单号），再点「转化为变量」变成 {'{{变量}}'}`}
                </span>
              </div>
            ) : null}
          </>
        );
      case 'textarea':
        return (
          <Input.TextArea
            value={v}
            onChange={(e) => set(f.key, e.target.value)}
            autoSize={{ minRows: 2, maxRows: 6 }}
            placeholder={f.placeholder}
          />
        );
      default:
        return <Input value={v} onChange={(e) => set(f.key, e.target.value)} placeholder={f.placeholder} />;
    }
  };

  return (
    <>
      <Modal
        open={open}
        title={(record && record.id ? '编辑' : '新增') + conf.name}
        onCancel={onClose}
        width={dialogWidthOf(conf)}
        okText="保存"
        cancelText="取消"
        onOk={save}
        confirmLoading={saving}
        destroyOnClose
      >
      <div style={{ paddingTop: 8 }}>
        {visibleFields(conf.fields, data.kind)
          .filter((f: any) => !f.formHidden)
          .map((f: any) => (
          <div key={f.key} style={{ marginBottom: 14 }}>
            <div className="kv-label">
              {f.label}
              {f.required ? <span style={{ color: '#e5534b' }}> *</span> : null}
              {warnByField[f.key] && warnByField[f.key].length ? (
                <Tooltip
                  title={
                    <ol className="field-warn-list">
                      {warnByField[f.key].map((w: any, i: number) => (
                        <li key={i}>{w.text}</li>
                      ))}
                    </ol>
                  }
                >
                  <span className="field-warn-mark">?</span>
                </Tooltip>
              ) : null}
            </div>
            {renderField(f)}
            {isSecretUnreadable(f.key) ? (
              <div className="form-hint" style={{ color: '#d48806' }}>
                {f.type === 'accounts'
                  ? '有账号的密码在本机无法解密（跨机器导入过数据 / 换过 Windows 账户）。密码框留空 = 保持不变，只有输入新密码才会覆盖。'
                  : '本机无法解密这段密码（跨机器导入过数据 / 换过 Windows 账户）。留空 = 保持不变，只有输入新密码才会覆盖。'}
              </div>
            ) : null}
            {f.hint ? <div className="form-hint muted">{f.hint}</div> : null}
            {/*
              v0.81.3：某个字段的**口径说明**（不是后端 hint）。
              「地址」框现在既收完整 URL 又收 /admin 这种路径，不说清就是混乱源 ——
              这行就是那句「填完整地址或路径」，跟着字段走而不是塞进 placeholder（占不下）。
            */}
            {siteFieldHint(conf.key, f.key) ? (
              <div className="form-hint muted">{siteFieldHint(conf.key, f.key)}</div>
            ) : null}
            {/*
              超限提示：输入时就出现（见 tooBigFields 的说明）。
              文案三件事都要有 —— 现在多大、上限多少、该怎么办，
              只说「太大了」用户不知道要删到什么程度。
            */}
            {tooBigFields[f.key] ? (
              <div className="form-hint" style={{ color: '#e5534b' }}>
                这段有 {humanBytes(tooBigFields[f.key])}，超过上限 {humanBytes(RECORD_TEXT_FIELD_MAX_BYTES)}
                （多出 {humanBytes(tooBigFields[f.key] - RECORD_TEXT_FIELD_MAX_BYTES)}）。只留摘要或前几条吧 ——
                完整内容放报告目录、文件或 Apifox 里，太大的文本会让之后的每次保存都变慢。
              </div>
            ) : null}
            {f.key === conf.titleField && record && record.data && record.data.source === 'openapi' ? (
              <div className="form-hint muted">
                这条是同步来的：名称/描述以 Apifox 为准，下次同步会覆盖；你自己的东西写在「我的备注」里
              </div>
            ) : null}
          </div>
        ))}
        <div style={{ marginBottom: 14 }}>
          <div className="kv-label">标签</div>
          <Select
            mode="tags"
            value={tagArr}
            placeholder="输入后回车确认，新标签会自动加入配置"
            options={(opts.tags || []).map((t: string) => ({ value: t, label: t }))}
            onChange={(val: string[]) => setTagArr(asArray(val))}
            tokenSeparators={[',', '，', ' ']}
            allowClear
            style={{ width: '100%' }}
          />
        </div>
        {!conf.noFavorite ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className="kv-label" style={{ margin: 0 }}>
              收藏
            </span>
            <Switch checked={favorite} onChange={setFavorite} size="small" />
          </div>
        ) : null}
        </div>
      </Modal>

      {/*
        改名弹框：自动猜的名字只是草稿，用户在这里改。
        为什么不直接替换 —— 猜错一次就得撤销重来，弹框更可控。
      */}
      <Modal
        open={!!varDlg}
        title="转化为变量"
        okText="确定"
        cancelText="取消"
        width={420}
        onOk={applyVarDialog}
        onCancel={() => setVarDlg(null)}
        destroyOnClose
      >
        <div style={{ paddingTop: 4 }}>
          <div className="kv-label">变量名</div>
          <Input
            value={varDlg ? varDlg.name : ''}
            placeholder="如 orderNo"
            autoFocus
            onChange={(e) => setVarDlg((prev) => (prev ? { ...prev, name: e.target.value } : prev))}
            onPressEnter={applyVarDialog}
          />
          <div className="form-hint muted">
            正文里会变成 {'{{变量名}}'}；字母、数字、下划线、点和横线，且不能以数字开头
          </div>
          <div className="kv-label" style={{ marginTop: 10 }}>
            说明（选填）
          </div>
          <Input
            value={varDlg ? varDlg.desc : ''}
            placeholder="如 订单号"
            onChange={(e) => setVarDlg((prev) => (prev ? { ...prev, desc: e.target.value } : prev))}
            onPressEnter={applyVarDialog}
          />
          <div className="form-hint muted">写进「变量说明」，留空也行，之后在表格里补</div>
          {varDlg ? (
            <div className="muted" style={{ fontSize: 12, marginTop: 8 }}>
              要替换的文字：「{clipText(varDlg.text, 40)}」
            </div>
          ) : null}
        </div>
      </Modal>
    </>
  );
}
