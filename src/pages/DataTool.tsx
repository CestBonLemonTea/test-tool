import React, { useEffect, useMemo, useRef, useState } from 'react';
import { InputNumber, Input, Button, Select, Space, Tag, Tooltip, Segmented, Modal, Alert } from 'antd';
import {
  CopyOutlined,
  ThunderboltOutlined,
  DownloadOutlined,
  PlusOutlined,
  DeleteOutlined,
  DatabaseOutlined
} from '@ant-design/icons';
import api from '../api';
import { toast } from '../msg';
import StateEmpty from '../components/states/StateEmpty';
import { useHotkeys } from '../hooks/useHotkeys';
// 数据池（v1.18.0）：列表卡片 + 「保存为数据池」弹窗；编码 / 解码 / CSV 纯函数在 shared/dataPool.js
import DataPoolCard, { DataPoolSaveModal } from '../components/DataPoolCard';

// 生成逻辑抽到 shared/faker.js，前后端共用（大数量在 Node 侧生成写文件）
// 字段名序号器也放那边：纯函数，Node 测试能直接跑（.tsx 跑不了）
import {
  TYPES,
  TYPE_MAP,
  createFieldNamer,
  renameOnTypeChange,
  genOne,
  genDate,
  toCsv,
  toJson
} from '../../shared/faker';
// 「用作压测参数」：把 CSV 的路径/表头/跳过首行一次性交给「脚本生成」
import { buildCsvHandoff, setCsvHandoff } from '../features/jmx/csvHandoff';
import type { OnNavigate } from '../route';


/** 多字段组合里的一个字段 */
type Field = {
  /** 行键：删中间一行时不能让后面整排错位（不能用数组下标当 key） */
  id: number;
  name: string;
  type: string;
  /** 固定值（填了就不用随机生成） */
  fixed: string;
  /**
   * 这个名字是不是「按类型自动生成」的。
   *
   * true  → 切类型时名字跟着改（电话 → 邮箱，mobile 变 email）
   * false → 用户亲手敲过，切类型不动它（他可能故意叫 mobile 却存别的）
   *
   * 老数据没有这个字段时按 true 算（见 shared/faker.renameOnTypeChange）。
   */
  nameAuto: boolean;
};

/** 字段行自增 id（只在前端用于 React key，不发给主进程） */
let fieldSeq = 0;
const makeField = (patch?: Partial<Omit<Field, 'id'>>): Field =>
  Object.assign({ id: ++fieldSeq, name: '', type: 'name', fixed: '', nameAuto: true }, patch || {});

/** 默认字段组合（开箱即用的「用户表」样例） */
const DEFAULT_FIELDS: Field[] = [
  makeField({ name: 'userName', type: 'name' }),
  makeField({ name: 'mobile', type: 'phone' }),
  makeField({ name: 'email', type: 'email' }),
  makeField({ name: 'idCard', type: 'idcard' })
];

/**
 * 只把协议需要的三列送给主进程：id 是前端行键，别塞进 IPC 载荷。
 * （shared/faker 只读 name / type / fixed，多传也不会坏，但没必要）
 */
const toPayloadFields = (list: Field[]) =>
  list.filter((f) => f.name.trim()).map((f) => ({ name: f.name, type: f.type, fixed: f.fixed }));

/**
 * 字段表的「指纹」：名字 / 类型 / 固定值全算进去。
 *
 * 只记名字不够 —— 把类型从「姓名」改成「手机号」名字没变，
 * 但旧行里存的值已经不是这个类型的东西了，一样不能用。
 */
const fieldsSignature = (list: Field[]) =>
  JSON.stringify(list.filter((f) => f.name.trim()).map((f) => [f.name.trim(), f.type, f.fixed]));

/**
 * 造数预览行的 key。
 *
 * 生成结果没有业务主键，纯下标当 key 在「重新生成 / 行内容变了」时会让
 * React 复用旧节点；这里用「内容 + 位置」：内容变了就换 key，重复内容靠位置去重。
 */
const previewKey = (content: string, index: number) => index + ':' + content;

/**
 * 「大数量」分界线 + 预览条数。
 *
 * 用户要求：超过 200 条就**不再全量展示**，但也不是啥都不显示——
 * 展示前 200 条让人确认「格式对不对」，剩下的一次性写成文件。
 *
 * 为什么 200：
 *   一屏 20 行，200 行 = 10 屏，足够看清数据长什么样；
 *   再多就是给程序吃的（CSV Data Set / parametrize），不需要肉眼看。
 */
const LARGE_THRESHOLD = 200;
/** 大数量时最多展示多少条 */
const PREVIEW_ROWS = 200;

export default function DataTool({ onNavigate }: { onNavigate?: OnNavigate }) {
  // 单类型模式
  const [type, setType] = useState('phone');
  const [rows, setRows] = useState<string[]>([]);

  // 多字段模式
  const [mode, setMode] = useState<'single' | 'multi'>('single');
  const [fields, setFields] = useState<Field[]>(DEFAULT_FIELDS);
  const [multiRows, setMultiRows] = useState<string[][]>([]);
  /**
   * 生成结果和「生成那一刻的字段表」的绑定：列名快照 + 字段指纹。
   *
   * multiRows 是**按位**排列的二维数组，它只跟「生成时的字段顺序」配得上一一对应。
   * 导出（CSV 表头 / JSON key / 复制 TSV）要是拿当前字段名去配旧行，用户生成后
   * 删掉中间一个字段就会整体错一位：手机号顶到「邮箱」那列下面，而且导出的文件
   * 看起来完全正常 —— 这是最难被发现的一类错。
   *
   * 所以把列名跟行一起存下来，导出只认快照；字段一改（见下面的 effect）结果直接作废。
   */
  const [multiSnap, setMultiSnap] = useState<{ names: string[]; sig: string } | null>(null);

  /**
   * 当前这批多字段结果是不是「大数量预览」。
   *
   * 数量 > LARGE_THRESHOLD 时页面只留前 PREVIEW_ROWS 行做预览，完整数据在导出文件里。
   * 预览不是完整数据集 —— 存进数据池会让人以为存全了，其实只存了前 200 行。所以单独记一笔，
   * 「保存为数据池」据此禁用并说明原因（见 canSavePool / poolSaveHint）。
   */
  const [multiPartial, setMultiPartial] = useState(false);
  /** 当前多字段结果是不是刚从数据池载入的（只用于在字段表下面提示「字段类型没存」） */
  const [loadedFromPool, setLoadedFromPool] = useState(false);
  /** 「保存为数据池」弹窗开关 */
  const [poolSaveOpen, setPoolSaveOpen] = useState(false);
  /** 数据池保存成功后 +1 → 下面的数据池卡片重新拉列表 */
  const [poolRefresh, setPoolRefresh] = useState(0);
  /** 多字段结果面板：数据池载入后滚回来看结果 */
  const resultRef = useRef<HTMLDivElement | null>(null);

  /**
   * 写入多字段生成结果：行和字段快照必须一起写。
   * 少写一个，导出就只能拿当前字段名现算表头 —— 那正是列错位的来源。
   *
   * opts.partial：这批只是大数量预览（不是完整数据，不能存数据池）。
   * opts.sig：快照指纹显式传入 —— 数据池载入时行是按「新的字段表」摆的，
   *   而 setFields 还没生效，fields 闭包还是旧表；不显式传就会拿旧指纹配新行，
   *   下面盯 fields 的 effect 会当成「字段改过」把刚载入的行清掉。
   */
  const putMultiRows = (
    nextRows: string[][],
    used: { name: string }[],
    opts?: { partial?: boolean; sig?: string }
  ) => {
    setMultiSnap({
      names: used.map((f) => f.name.trim()),
      sig: opts && opts.sig ? opts.sig : fieldsSignature(fields)
    });
    setMultiRows(nextRows);
    setMultiPartial(!!(opts && opts.partial));
  };

  /**
   * 字段一改，旧结果立刻作废（清空 + 提示，逼用户重新生成）。
   *
   * 为什么用 effect 盯 fields，而不是在 addField / setField 里逐个调：
   * 能改字段的入口有好几个（增、删、改名、换类型、改固定值），漏一个就又能
   * 导出一份错位文件；盯住 fields 这唯一源头，以后再加新的编辑方式也不会漏。
   * 提示只会出现一次：清空后 multiSnap 变 null，这个 effect 直接返回。
   *
   * 为什么不「按 id 把那一列从旧行里抠掉」：值本来就是按那个字段生成的，
   * 现场改行只是让数据和字段名看起来还配套，实际已经对不上了。
   */
  useEffect(() => {
    if (!multiSnap) return;
    if (multiSnap.sig === fieldsSignature(fields)) return;
    setMultiSnap(null);
    setMultiRows([]);
    setMultiPartial(false);
    setLoadedFromPool(false);
    toast('字段已改，请重新生成', 'warning');
  }, [fields, multiSnap]);

  /**
   * 字段名序号器（每个类型一个单调递增的计数器）。
   *
   * 为什么放 ref 而不是 state：增删字段 / 自动命名都不会因为计数器变化而重渲染，
   * 但计数器必须**跨渲染连续**——否则「删掉 userName_2 再加一个」会退回
   * userName_2，正好违反用户要的「删除不重置序号」。
   *
   * 初始把已有字段喂进去：字段将来若能从别处恢复（缓存 / 导入），
   * 序号从名字里的最大值往后推，不会撞名（见 shared/faker.createFieldNamer）。
   */
  const namerRef = useRef<ReturnType<typeof createFieldNamer> | null>(null);
  if (!namerRef.current) namerRef.current = createFieldNamer(DEFAULT_FIELDS);

  const [count, setCount] = useState(5);
  /** 最近一次「大数量导出」的结果 */
  const [lastExport, setLastExport] = useState<{
    file: string;
    count: number;
    bytes: number;
    /** 表头（= JMeter 变量名），v0.76.3 加：交给「脚本生成」用，不用再读文件 */
    headers: string[];
    /** single = 单类型（表头是中文标签）/ multi = 多字段组合（表头是字段名） */
    mode: 'single' | 'multi';
  } | null>(null);
  const [busyFile, setBusyFile] = useState(false);
  /** 日期范围（只在「日期」类型时用） */
  const [dateFrom, setDateFrom] = useState('2020-01-01');
  const [dateTo, setDateTo] = useState('2026-12-31');

  /** 上限 10 万（CSV 导出用，太多会卡） */
  const normalizeCount = () => Math.max(1, Math.min(100000, Number(count) || 1));

  /**
   * 大数量：不塞进页面，直接生成文件到工作区。
   *
   * 没配工作区就拦下来，引导去设置（不静默失败）。
   */
  const generateToFile = async (n: number) => {
    const payload: any = {
      mode,
      type,
      fields: toPayloadFields(fields),
      count: n,
      format: 'csv',
      from: dateFrom,
      to: dateTo
    };

    setBusyFile(true);
    try {
      const res = await api.dataGenFile(payload);
      if (res && res.needWorkspace) {
        Modal.warning({
          title: '还没配工作区目录',
          content: (
            <div style={{ lineHeight: 1.8 }}>
              <div>
                生成 <b>{n.toLocaleString()}</b> 条数据不会显示在页面上，而是直接写成文件。
              </div>
              <div>文件要放在「工作区」目录下，但你还没配。</div>
              <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
                去 <b>设置 → 目录配置 → 工作区目录</b> 配一个就行（配了之后下面 7 个子目录也会自动推导）。
              </div>
            </div>
          ),
          okText: '知道了'
        });
        return;
      }
      if (!res || !res.ok) {
        toast((res && res.message) || '生成失败', 'error');
        return;
      }
      setLastExport({
        file: res.file,
        count: res.count,
        bytes: res.bytes,
        headers: Array.isArray(res.headers) ? res.headers : [],
        mode
      });
      setRows([]);
      setMultiRows([]);
      // 行没了，快照也必须一起失效，否则后面会拿旧快照去配一份空表
      setMultiSnap(null);
      setMultiPartial(false);
      setLoadedFromPool(false);
      toast(`已生成 ${res.count.toLocaleString()} 条 → ${res.file}`);
    } catch (e: any) {
      toast('生成失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setBusyFile(false);
    }
  };

  /**
   * 把刚生成的 CSV 带去「脚本生成」当压测参数（v0.76.3）。
   *
   * 一次交接三样东西：文件路径、变量名（表头）、跳过首行。
   * 这三样生成端都知道，让用户手抄的代价是「抄错一个就一跑就报错」。
   */
  const useAsJmxParam = () => {
    if (!lastExport) return;
    const handoff = buildCsvHandoff({
      ok: true,
      file: lastExport.file,
      headers: lastExport.headers,
      count: lastExport.count,
      mode: lastExport.mode
    });
    if (!handoff) {
      toast('这份导出没有可用的表头，当不了压测参数——换「多字段组合」重新生成一份', 'error');
      return;
    }
    if (!onNavigate) {
      toast('这个页面没接跳转，请从左侧「脚本生成」进去手动选文件', 'error');
      return;
    }
    setCsvHandoff(handoff);
    // 注意：路由是判别联合，简单页跳转必须写成 { type: 'tool', key }。
    // 曾经写成 onNavigate('scriptgen') —— 运行期 route.type 是 undefined，直接落到 PageMissing。
    onNavigate({ type: 'tool', key: 'scriptgen' });
    toast('已带到「脚本生成」：文件名、变量名、跳过首行都填好了');
  };

  const generate = async () => {
    const n = normalizeCount();    /**
     * 大数量：**展示前 200 条 + 同时导出全量文件**。
     *
     * 之前是「完全不展示，只出文件」——用户反馈看不到数据长什么样不放心。
     * 现在折中：页面给预览（能确认格式），完整数据落文件。
     */
    if (n > LARGE_THRESHOLD) {
      const previewCount = PREVIEW_ROWS;

      if (mode === 'single') {
        const def = TYPES.find((t) => t.value === type) || TYPES[0];
        // 传行号：边界值是有序循环，不能每条都从第 0 个开始
        const gen = (index: number) => (def.value === 'date' ? genDate(dateFrom, dateTo) : def.fn(index));
        setRows(Array.from({ length: previewCount }, (_, i) => gen(i)));
      } else {
        const valid = toPayloadFields(fields);
        const resolved = valid.map((f) => {
          const t = TYPES.find((x) => x.value === f.type) || TYPES[0];
          return { fixed: f.fixed, fn: t.value === 'date' ? () => genDate(dateFrom, dateTo) : t.fn };
        });
        // 只留前 PREVIEW_ROWS 行：标成 partial，数据池不允许把截断的预览当完整数据集存
        putMultiRows(
          Array.from({ length: previewCount }, (_, i) =>
            resolved.map((r) => (r.fixed ? r.fixed : r.fn(i)))
          ),
          valid,
          { partial: true }
        );
      }

      await generateToFile(n);
      return;
    }

    setLastExport(null);

    if (mode === 'single') {
      const def = TYPES.find((t) => t.value === type) || TYPES[0];
      // 日期类型用自定义范围；其他类型传 undefined，忽略
      // 行号一路传下去：边界值按行取池子里的下一个
      const gen = (index: number) => (def.value === 'date' ? genDate(dateFrom, dateTo) : def.fn(index));
      setRows(Array.from({ length: n }, (_, i) => gen(i)));
      return;
    }

    // 多字段：每行按字段列表逐个生成
    const valid = toPayloadFields(fields);
    if (!valid.length) {
      toast('至少填一个字段名', 'warning');
      return;
    }
    const resolved = valid.map((f) => {
      const t = TYPES.find((x) => x.value === f.type) || TYPES[0];
      return {
        fixed: f.fixed,
        // 日期字段也走自定义范围
        fn: t.value === 'date' ? () => genDate(dateFrom, dateTo) : t.fn
      };
    });
    setLoadedFromPool(false);
    putMultiRows(
      Array.from({ length: n }, (_, i) => resolved.map((r) => (r.fixed ? r.fixed : r.fn(i)))),
      valid
    );
  };

  /* ---------- 字段增删改 ---------- */
  // 增删都按 id 走：删中间一行后，剩下每行的 id 不变，React 不会错位复用输入框
  /**
   * 添加字段。
   *
   * 字段名不再让用户手打：按「上一个字段的类型」（没有就 name）自动命名，
   * 同类型自动带递增序号（userName → userName_2 → userName_3）。
   *
   * **新字段是空白待填的**（用户反馈：原来「类型跟随上一行 + 名字自动填」
   * 让新行看起来像「已经填好的」，反而不知道该改什么）。
   *
   * 现在：点「添加字段」→ 一行空白（类型回默认、名字留空、placeholder 提示）；
   * 用户**选了类型之后**，setFieldType 会自动补默认名（它只在 name 为空时补）。
   * 所以「连着加 5 个手机号」仍然只需要点 5 次下拉，名字自动递增。
   */
  /**
   * 加一行空白待填的字段。
   *
   * 这里**故意不给名字**（v0.46.0 用户反馈：自动填好名字的新行看起来像已经有数据了）。
   * 但「空白行 + 再点同一个类型」曾经什么都不发生 —— antd Select 选同一值不触发
   * onChange，名字就永远空着。现在由 Select 的 onSelect 兜这一种情况（见下方字段行）。
   */
  const addField = () => {
    setFields((prev) => prev.concat([makeField()]));
  };
  const removeField = (id: number) => setFields((prev) => prev.filter((f) => f.id !== id));
  const setField = (id: number, key: 'name' | 'type' | 'fixed', v: string) => {
    setFields((prev) =>
      prev.map((f) => {
        if (f.id !== id) return f;
        // 手改过名字就不能再当成「自动名」——否则切类型会把用户起的名字冲掉
        if (key === 'name') return Object.assign({}, f, { name: v, nameAuto: false });
        return Object.assign({}, f, { [key]: v });
      })
    );
  };

  /**
   * 切换字段类型（名字要不要跟着改见 shared/faker.renameOnTypeChange）。
   *
   * 老逻辑是「名字有内容就不动」，本意是怕覆盖用户手改的名字，但把「自动生成的名字」
   * 也一起保护了 —— 电话改成邮箱后名字还叫 mobile，导出的表头和内容对不上。
   * 现在按 nameAuto 分开处理：自动名跟着改，手写名不动。
   */
  const setFieldType = (id: number, v: string) => {
    const target = fields.find((f) => f.id === id);
    if (!target) return;
    const takenNames = fields.filter((f) => f.id !== id).map((f) => f.name);
    const renamed = renameOnTypeChange(target, v, namerRef.current!, takenNames);
    setFields((prev) =>
      prev.map((f) =>
        f.id === id
          ? Object.assign({}, f, { type: v, name: renamed.name, nameAuto: renamed.nameAuto })
          : f
      )
    );
  };

  /**
   * 导出 / 预览用的列名。
   *
   * 有生成快照就（只）用快照，**绝不再拿当前 fields 现算**：旧行是按生成时的字段顺序
   * 排的，表头一旦跟着字段编辑变，两边就对不成一列（见 multiNames 的注释）。
   * 没生成过时退回当前字段名，只给空表格 / 列宽度提示这类不用对齐的地方看。
   */
  const activeFieldNames = useMemo(
    () =>
      multiSnap ? multiSnap.names : fields.filter((f) => f.name.trim()).map((f) => f.name.trim()),
    [multiSnap, fields]
  );

  const copyOne = async (v: string) => {
    await api.copy(v, false);
    toast('已复制');
  };

  /**
   * 导出为 CSV / JSON。
   *
   * 用 Blob + a[download] 触发浏览器下载（Electron 里也能用）。
   * CSV 加 BOM，否则 Excel 打开中文乱码。
   */
  const doExport = (format: 'csv' | 'json') => {
    const isMulti = mode === 'multi';
    const dataCount = isMulti ? multiRows.length : rows.length;
    if (!dataCount) return;

    const def = TYPES.find((t) => t.value === type) || TYPES[0];
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').replace(/\..+/, '');
    let content = '';
    let mime = '';
    let ext = '';
    const baseName = isMulti ? 'multi' : def.value;

    // CSV 转义：值里有逗号/引号/换行要包起来
    const esc = (v: string) => {
      const t = String(v);
      return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
    };

    if (format === 'csv') {
      if (isMulti) {
        // 表头 = 字段名，每行 = 一条记录
        const lines = [activeFieldNames.map(esc).join(',')];
        for (const row of multiRows) lines.push(row.map(esc).join(','));
        content = '\uFEFF' + lines.join('\n');
      } else {
        content = '\uFEFF' + def.label + '\n' + rows.map(esc).join('\n');
      }
      mime = 'text/csv;charset=utf-8';
      ext = 'csv';
    } else {
      if (isMulti) {
        // JSON：对象数组，key 是字段名
        const objs = multiRows.map((row) => {
          const o: Record<string, string> = {};
          activeFieldNames.forEach((n, i) => {
            o[n] = row[i] === undefined ? '' : row[i];
          });
          return o;
        });
        content = JSON.stringify(objs, null, 2);
      } else {
        content = JSON.stringify(rows, null, 2);
      }
      mime = 'application/json;charset=utf-8';
      ext = 'json';
    }

    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${baseName}-${dataCount}-${stamp}.${ext}`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(`已导出 ${dataCount} 条 ${ext.toUpperCase()}`);
  };

  const copyAll = async () => {
    if (mode === 'multi') {
      if (!multiRows.length) {
        toast('还没有生成数据', 'warning');
        return;
      }
      // 复制成 TSV（Excel 直接粘贴就是多列）
      const lines = [activeFieldNames.join('\t')];
      for (const row of multiRows) lines.push(row.join('\t'));
      await api.copy(lines.join('\n'), false);
      toast(`已复制 ${multiRows.length} 行（制表符分隔，可直接粘进 Excel）`);
      return;
    }
    if (!rows.length) {
      toast('还没有生成数据', 'warning');
      return;
    }
    await api.copy(rows.join('\n'), false);
    toast(`已复制 ${rows.length} 条`);
  };

  const hasData = mode === 'multi' ? multiRows.length > 0 : rows.length > 0;

  /**
   * 从数据池载入一条数据集 → 灌回「多字段组合」。
   *
   * 1) fields 按列名重建：数据池只存列名和值，没存字段类型；这里统一给占位类型 name，
   *    并把 nameAuto 置 false（列名是用户存好的，切类型时不能被自动改名冲掉）。
   *    类型只影响「重新生成」，不影响复制 / 导出 / 预览。
   * 2) 快照指纹必须用**新字段表**算好再传（putMultiRows 的 opts.sig）：
   *    setFields 此刻还没生效，若让 putMultiRows 拿旧 fields 现算，下面盯 fields 的 effect
   *    会认为「字段被改过」，刚载入的行立刻被清空 + 弹「请重新生成」。
   * 3) lastExport 清掉：那是上一次大数量导出的结果，跟这份数据集无关；
   *    大数量预览标记 partial 也由 putMultiRows 重置为 false（这是完整数据）。
   */
  const loadDataset = (ds: { name: string; columns: string[]; rows: string[][] }) => {
    const nextFields: Field[] = ds.columns.map((col) =>
      makeField({ name: col, type: 'name', fixed: '', nameAuto: false })
    );
    setFields(nextFields);
    setMode('multi');
    setLastExport(null);
    setLoadedFromPool(true);
    putMultiRows(
      ds.rows.map((r) => r.slice()),
      ds.columns.map((col) => ({ name: col })),
      { sig: fieldsSignature(nextFields) }
    );
    toast(`已载入「${ds.name}」到多字段组合（${ds.columns.length} 列 × ${ds.rows.length} 行）`);
    // 结果面板在数据池卡片上方：载入后滚回去让人看见数据
    window.setTimeout(() => {
      const el = resultRef.current;
      if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 60);
  };

  /**
   * 能不能存数据池：必须多字段模式 + 有一份**完整**结果。
   *   · 空表不行；
   *   · multiSnap 为空 = 行和字段表对不上（理论上会被 effect 清掉，这里再兜一层）；
   *   · multiPartial = 大数量只留的预览（截断的）—— 绝不能当完整数据集存；
   *   · busyFile = 还在生成 / 写文件，别让人存到一半。
   */
  const canSavePool =
    mode === 'multi' && multiRows.length > 0 && !!multiSnap && !multiPartial && !busyFile;

  /** 「保存为数据池」按钮禁用时给出具体原因（Tooltip 文案，也是 title） */
  const poolSaveHint = canSavePool
    ? `把当前 ${multiRows.length} 行 × ${activeFieldNames.length} 列存成数据集：之后可载入复用、复制 CSV，跟着备份走`
    : multiPartial
      ? `当前只是大数量预览（只留前 ${PREVIEW_ROWS} 行，完整数据在导出文件里），不能当完整数据集保存；想存请把数量调到 ${LARGE_THRESHOLD} 条以内重新生成`
      : busyFile
        ? '正在生成文件，稍等一下再存'
        : '先在「多字段组合」里生成一批数据（数量不超过 ' + LARGE_THRESHOLD + ' 条），再保存为数据池';

  /* ---------- 快捷键 ---------- */
  /**
   * Ctrl+Enter 生成（和代码调试页一致）。挂在 window 上，
   * 焦点在数量框 / 字段输入框里也能直接按，不用先去点按钮。
   */
  useHotkeys({
    'Ctrl+Enter': () => {
      if (busyFile) return;
      void generate();
    }
  });

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">测试数据</h1>
          <div className="page-desc">常用测试数据批量生成，本地计算，随机但格式合法</div>
        </div>
      </div>

      <div className="tool-card" style={{ marginBottom: 14 }}>
        <Space wrap size={12} style={{ marginBottom: 10 }}>
          <Segmented
            value={mode}
            onChange={(v) => setMode(v as 'single' | 'multi')}
            options={[
              { label: '单类型', value: 'single' },
              { label: '多字段组合', value: 'multi' }
            ]}
          />
          {mode === 'single' ? (
            /*
             * 14 个类型必须一次全给出来：rc-select 默认虚拟滚动
             * （listHeight 200 / listItemHeight 20 = 刚好 10 行），
             * 第 11~14 项要滚才能看到，用户会怀疑「是不是缺功能」。
             * 14 项虚拟化没有任何性能收益，直接关掉。
             */
            <Select
              value={type}
              onChange={setType}
              options={TYPES}
              virtual={false}
              style={{ width: 140 }}
            />
          ) : null}

          {/* 日期类型：可以指定范围（规划要求「指定范围的时间戳」） */}
          {type === 'date' ? (
            <Space size={4}>
              <span className="muted">从</span>
              <Input
                size="small"
                type="date"
                value={dateFrom}
                onChange={(e) => setDateFrom(e.target.value)}
                style={{ width: 140 }}
              />
              <span className="muted">到</span>
              <Input
                size="small"
                type="date"
                value={dateTo}
                onChange={(e) => setDateTo(e.target.value)}
                style={{ width: 140 }}
              />
            </Space>
          ) : null}
          <Space size={6}>
            <span className="muted">数量</span>
            <InputNumber
              min={1}
              max={1000000}
              value={count}
              onChange={(v) => setCount(Number(v) || 1)}
              style={{ width: 110 }}
            />
            {count > LARGE_THRESHOLD ? (
              <Tooltip
                title={
                  <div style={{ lineHeight: 1.7 }}>
                    超过 {LARGE_THRESHOLD.toLocaleString()} 条时不显示在页面上（会卡），
                    直接写成 CSV 文件放到「工作区」目录。
                  </div>
                }
              >
                <Tag color="orange" style={{ fontSize: 11 }}>
                  走文件
                </Tag>
              </Tooltip>
            ) : null}
          </Space>
          <Button
            type="primary"
            icon={<ThunderboltOutlined />}
            onClick={generate}
            loading={busyFile}
          >
            {count > LARGE_THRESHOLD ? `生成并导出（${count.toLocaleString()} 条）` : '生成'}
          </Button>
          <Button icon={<CopyOutlined />} onClick={copyAll} disabled={!hasData}>
            {mode === 'multi' ? '复制（TSV）' : '复制全部'}
          </Button>
          <Button icon={<DownloadOutlined />} onClick={() => doExport('csv')} disabled={!hasData}>
            导出 CSV
          </Button>
          <Button icon={<DownloadOutlined />} onClick={() => doExport('json')} disabled={!hasData}>
            导出 JSON
          </Button>
          {/*
            保存为数据池：只在多字段模式出现（单类型是一列值，没有列名可存）。
            禁用时包一层 span —— 禁用的 Button 不触发鼠标事件，Tooltip 挂不住，原因就说不出来了。
          */}
          {mode === 'multi' ? (
            <Tooltip title={poolSaveHint}>
              <span className="datapool-save-wrap">
                <Button
                  icon={<DatabaseOutlined />}
                  onClick={() => setPoolSaveOpen(true)}
                  disabled={!canSavePool}
                >
                  保存为数据池
                </Button>
              </span>
            </Tooltip>
          ) : null}
        </Space>

        {/* 多字段模式的字段表 */}
        {mode === 'multi' ? (
          <>
            <table className="jmx-table" style={{ marginBottom: 6 }}>
              <thead>
                <tr>
                  <th style={{ width: '28%' }}>字段名</th>
                  <th style={{ width: '30%' }}>类型</th>
                  <th>固定值（可选，填了就不随机）</th>
                  <th style={{ width: 32 }} />
                </tr>
              </thead>
              <tbody>
                {fields.map((f) => (
                  // key 用行 id：删中间一行时后面的输入框不会被错位复用
                  <tr key={f.id}>
                    <td>
                      <Input
                        size="small"
                        className="mono"
                        value={f.name}
                        placeholder="默认按类型自动命名"
                        onChange={(e) => setField(f.id, 'name', e.target.value)}
                      />
                    </td>
                    <td>
                      <Select
                        size="small"
                        value={f.type}
                        onChange={(v) => setFieldType(f.id, v)}
                        // 选「同一个」类型时 onChange 不触发，但名字还可能空着（用户手动清空过），
                        // 这里补一手：只在「同值且名字为空」时动，别和 onChange 双触发多占号
                        onSelect={(v) => {
                          if (v === f.type && !f.name.trim()) setFieldType(f.id, v);
                        }}
                        style={{ width: '100%' }}
                        options={TYPES}
                        virtual={false}
                      />
                    </td>
                    <td>
                      <Input
                        size="small"
                        value={f.fixed}
                        placeholder="（留空 = 随机生成）"
                        onChange={(e) => setField(f.id, 'fixed', e.target.value)}
                      />
                    </td>
                    <td>
                      <Button
                        type="text"
                        size="small"
                        danger
                        icon={<DeleteOutlined />}
                        onClick={() => removeField(f.id)}
                        aria-label={'删除字段 ' + (f.name.trim() || '未命名字段')}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Button size="small" type="link" icon={<PlusOutlined />} onClick={addField}>
              添加字段
            </Button>
            <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
              字段名不用手打：按类型自动命名（userName / mobile / email…），同类型从第二个起带序号（userName_2、userName_3）。
              序号只增不减——删掉中间那个字段也不会把号收回去，避免和已有字段重名。
            </div>
            <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
              一行 = 一条完整记录（比如「姓名 + 手机号 + 邮箱 + 身份证」），导出的 CSV 可直接喂给 pytest / JMeter 的 CSV Data Set。
            </div>
            {loadedFromPool ? (
              <div className="datapool-loaded-tip" role="note">
                这批数据来自数据池：列名和值原样恢复；字段类型没有存，先按占位「姓名」给 —— 复制 / 导出不受影响，要重新生成前按需改类型。
              </div>
            ) : null}
          </>
        ) : null}
      </div>

      {/* 大数量导出的结果 */}
      {lastExport ? (
        <Alert
          type="success"
          showIcon
          style={{ marginBottom: 12 }}
          message={`已生成 ${lastExport.count.toLocaleString()} 条（页面只展示前 ${PREVIEW_ROWS} 条），完整文件：`}
          description={
            <div style={{ fontSize: 12, lineHeight: 1.7 }}>
              <div className="mono" style={{ wordBreak: 'break-all' }}>
                {lastExport.file}
              </div>
              <div className="muted">
                大小 {(lastExport.bytes / 1024).toFixed(1)} KB · 用 Excel 或 CSV Data Set 直接打开
              </div>
              <Space size={8} style={{ marginTop: 6 }}>
                <Button
                  size="small"
                  onClick={async () => {
                    try {
                      await api.dataOpenWorkspace('');
                    } catch (e) {
                      /* ignore */
                    }
                  }}
                >
                  打开工作区
                </Button>
                <Button
                  size="small"
                  onClick={async () => {
                    await api.copy(lastExport.file, false);
                    toast('路径已复制');
                  }}
                >
                  复制路径
                </Button>
                <Button
                  size="small"
                  type="primary"
                  ghost
                  icon={<ThunderboltOutlined />}
                  onClick={useAsJmxParam}
                >
                  用作压测参数
                </Button>
              </Space>
            </div>
          }
          closable
          onClose={() => setLastExport(null)}
        />
      ) : null}

      <div className="panel" ref={resultRef}>
        <div className="panel-head">
          <span className="muted" style={{ fontSize: 12 }}>
            {mode === 'multi'
              ? multiRows.length
                ? lastExport
                  ? `前 ${multiRows.length} 行预览（共 ${lastExport.count.toLocaleString()} 行，完整版见导出文件）`
                  : `${multiRows.length} 行 × ${activeFieldNames.length} 列`
                : '点「生成」开始'
              : rows.length
                ? lastExport
                  ? `前 ${rows.length} 条预览（共 ${lastExport.count.toLocaleString()} 条，完整版见导出文件）`
                  : `${rows.length} 条`
                : '点「生成」开始'}
          </span>
        </div>

        {/* 多字段预览：表格 */}
        {mode === 'multi' ? (
          multiRows.length === 0 ? (
            <StateEmpty
              size="page"
              kind="no-data"
              object="数据"
              desc="填好字段和数量，点「生成」；多字段一行 = 一条完整记录"
              action={{ label: '生成数据', onClick: generate }}
            />
          ) : (
            <div style={{ maxHeight: 460, overflow: 'auto' }}>
              <table className="jmx-table data-multi-table">
                <thead>
                  <tr>
                    <th style={{ width: 44 }}>#</th>
                    {activeFieldNames.map((n) => (
                      <th key={n}>{n}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {multiRows.slice(0, 500).map((row, i) => (
                    // 预览行没有主键：用「行内容 + 位置」，重新生成时内容变了就换 key
                    <tr key={previewKey(row.join('\u0001'), i)}>
                      <td className="muted mono" style={{ fontSize: 12 }}>
                        {i + 1}
                      </td>
                      {row.map((v, j) => (
                        // 列 key 用字段名（字段顺序会随编辑变化），没有名字时退回下标
                        <td key={activeFieldNames[j] || j} className="mono" style={{ fontSize: 12 }}>
                          {v}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
              {multiRows.length > 500 ? (
                <div className="muted" style={{ padding: '8px 12px', fontSize: 12 }}>
                  只显示前 500 行（共 {multiRows.length} 行，导出时是全部）
                </div>
              ) : null}
            </div>
          )
        ) : rows.length === 0 ? (
          <StateEmpty
            size="page"
            kind="no-data"
            object="数据"
            desc="选好类型和数量，点「生成」；生成的记录只在本机计算，不上传"
            action={{ label: '生成数据', onClick: generate }}
          />
        ) : (
          <div style={{ maxHeight: 460, overflow: 'auto' }}>
            {rows.map((v, i) => (
              <div
                key={previewKey(v, i)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  padding: '7px 14px',
                  borderBottom: '1px solid var(--line-faint)'
                }}
              >
                <span className="muted mono" style={{ width: 34, fontSize: 12 }}>
                  {i + 1}
                </span>
                <span className="mono" style={{ flex: 1 }}>
                  {v}
                </span>
                <Tooltip title="复制">
                  <Button
                    type="text"
                    size="small"
                    icon={<CopyOutlined />}
                    onClick={() => copyOne(v)}
                    aria-label={'复制第 ' + (i + 1) + ' 条'}
                  />
                </Tooltip>
              </div>
            ))}
          </div>
        )}
      </div>

      <div style={{ marginTop: 10 }}>
        <Tag style={{ fontSize: 11 }}>身份证带校验位</Tag>
        <Tag style={{ fontSize: 11 }}>银行卡通过 Luhn 校验</Tag>
        <Tag style={{ fontSize: 11 }}>仅供测试环境使用</Tag>
      </div>

      {/* 数据池：存好的数据集（载入 / 复制 CSV / 删除进回收站）；保存入口在上面工具条的「保存为数据池」 */}
      <DataPoolCard refreshKey={poolRefresh} onLoad={loadDataset} />

      {/*
        保存弹窗：只在多字段模式、且当前结果完整可存时才可能被打开（按钮禁用兜住）；
        保存成功 → 关窗 + poolRefresh+1 让数据池卡片重拉列表。
      */}
      <DataPoolSaveModal
        open={poolSaveOpen}
        columns={activeFieldNames}
        rows={multiRows}
        onCancel={() => setPoolSaveOpen(false)}
        onSaved={() => {
          setPoolSaveOpen(false);
          setPoolRefresh((n) => n + 1);
        }}
      />
    </div>
  );
}
