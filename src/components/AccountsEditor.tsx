import React, { useEffect, useMemo, useState } from 'react';
import { Input, Button, Select, Tag, Tooltip, Checkbox } from 'antd';
import { PlusOutlined, DeleteOutlined, CopyOutlined, StarFilled, WarningOutlined } from '@ant-design/icons';
import {
  fieldOptions,
  getOptionsSync,
  loadOptions,
  OptionsMap,
  appendOptionValue,
  mergeOptionCache
} from '../options';
import { toast } from '../msg';
import api from '../api';
import { clipboardHint } from '../utils/clipboardHint';
import { duplicateAccountKeys, duplicateAccountKeysHint } from '../../shared/accountLabels.js';

export type AccountRow = {
  label: string;
  account: string;
  password: string;
  isDefault: boolean;
  note: string;
  /**
   * 标签。
   *
   * 注意：编辑表单里备注和标签仍是**二选一**（填了备注就禁用标签下拉，反之亦然），
   * 但只读视图必须两样都显示 —— 老数据 / 导入的数据完全可能两样都有，
   * 而「二选一」的显示逻辑会把标签整列吞掉（2026-12 修，见只读表格「备注 / 标签」列）。
   */
  tags: string[];
  /**
   * @deprecated 旧的「角色」字段（v0.81.x 起并入 tags，行数据不再写它）。
   *
   * 为什么类型上还留着：它只在**读老数据**时出现，accountTagsOf 负责把值搬进
   * tags；parseAccounts / serializeAccounts 都不再产出它。但「网站管理」列表
   * 和一键启动的选账号弹窗仍然按 `a.role` 读（读到的永远是 undefined），
   * 那两个文件不在这次改动范围内 —— 保留可选声明只是让它们编译得过，
   * 不代表这个字段还活着。新代码请一律用 accountTagsOf / row.tags。
   */
  role?: string[];
};

type Props = {
  /** 存储值：JSON 字符串 `[{label,account,password,isDefault,note,tags}]` */
  value: string;
  onChange: (next: string) => void;
  readOnly?: boolean;
};

/**
 * 一行账号的标签（v0.81.x）。
 *
 * 来由：老数据里有两套并行的「多选自由文本」—— 角色（role）和标签（tags），
 * 都是可多选、可自由输入、都只用于展示。用户要求删掉角色那套，
 * 于是老数据里「只在 role 里有值」的账号不能凭空丢标签，这里做**读取侧合并**：
 *   · tags 在前（用户自己选的标签优先、顺序不动）
 *   · role 的旧值去重后追加在后面（纯迁移，不覆盖已有标签）
 *   · 空值 / 非数组 / 空白项一律丢掉，返回值里不会出现空串或重复项
 *
 * 合并只发生在**读**的时候；下一次保存（RecordForm → dropEmptyAccounts →
 * serializeAccounts）写回去的 JSON 里就没有 role 了，老字段自然消失。
 *
 * @param row 一行账号（老形态 `{tags?, role?}` 也行，直接传 raw 对象也认）
 * @returns 去重后的标签数组；没有 → `[]`
 */
export function accountTagsOf(row: { tags?: string[]; role?: string[] } | null | undefined): string[] {
  const pick = (v: any): string[] =>
    Array.isArray(v) ? v.map((x) => String(x == null ? '' : x).trim()).filter((s) => s.length > 0) : [];
  const out: string[] = [];
  // tags 先、role 后：既有标签排在前，迁移来的旧角色值排在后，重复的只留第一次出现的
  for (const v of pick(row && row.tags).concat(pick(row && row.role))) {
    if (out.indexOf(v) < 0) out.push(v);
  }
  return out;
}

/** 解析存储值（老数据里的 role 会被并进 tags，见 accountTagsOf） */
export function parseAccounts(raw: string): AccountRow[] {
  const text = String(raw || '').trim();
  if (!text) return [];
  try {
    const arr = JSON.parse(text);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((x) => x && typeof x === 'object')
      .map((x) => ({
        label: String(x.label || ''),
        account: String(x.account || ''),
        password: String(x.password || ''),
        isDefault: !!x.isDefault,
        note: String(x.note || ''),
        tags: accountTagsOf(x)
      }));
  } catch (e) {
    return [];
  }
}

/**
 * 序列化（**编辑时用，不过滤空行**）。
 *
 * 为什么不过滤：用户点「添加账号」时新行是全空的，
 * 过滤掉会导致「点了没反应」（行加不进去）—— 这个坑踩过两次（§11.2.6 #63 / #75）。
 *
 * 空账号的清理放在**保存时**（见 dropEmptyAccounts）。
 */
export function serializeAccounts(rows: AccountRow[]): string {
  if (!rows.length) return '';
  // 默认账号是**可选的**（不是必填）：
  //   - 没设默认 → 一键启动时弹窗让用户选
  //   - 设了默认 → 一键启动直接用
  // 只保证「最多一个」默认，不强制「必须有一个」。
  /*
   * 只挑活着的字段写出去（v0.81.x）。
   * 不用 Object.assign({}, r) 的原因是：老行对象上可能还挂着 role，
   * 直接摊开就会把它又写回库里 —— 用户要的是「角色消失」，不是「换个地方存」。
   * tags 统一走 accountTagsOf，保证写出去的永远是去重后的那一份。
   */
  const out = rows.map((r) => ({
    label: String(r.label || ''),
    account: String(r.account || ''),
    password: String(r.password || ''),
    isDefault: !!r.isDefault,
    note: String(r.note || ''),
    tags: accountTagsOf(r)
  }));
  let seen = false;
  for (const r of out) {
    if (r.isDefault) {
      if (seen) r.isDefault = false;
      else seen = true;
    }
  }
  return JSON.stringify(out);
}

/**
 * 保存前清理：丢掉完全空的账号（label/account/password/note/tags 全空）。
 * 只过滤「全空」的，填了任意一项就保留（用户可能只填了备注）。
 */
export function dropEmptyAccounts(raw: string): string {
  const rows = parseAccounts(raw);
  const clean = rows.filter(
    (r) =>
      String(r.label || '').trim() ||
      String(r.account || '').trim() ||
      String(r.password || '').trim() ||
      // 标签（含从老 role 迁过来的）也算内容，只填了标签的账号不能丢
      accountTagsOf(r).length ||
      String(r.note || '').trim()
  );
  if (!clean.length) return '';
  return serializeAccounts(clean);
}

export default function AccountsEditor({ value, onChange, readOnly }: Props) {
  const rows = useMemo(() => parseAccounts(value), [value]);
  // 标签候选从配置读（设置 → 选项配置）
  const [opts, setOpts] = useState<OptionsMap>(getOptionsSync());
  useEffect(() => {
    loadOptions().then(setOpts).catch(() => {});
  }, []);
  // 标签选项（设置 → 选项配置里的 tags）
  const tagOptions = fieldOptions({ key: 'tags', optionsKey: 'tags' } as any, opts).map((o: any) => ({
    value: o.value,
    label: o.label || o.value
  }));

  const update = (next: AccountRow[]) => onChange(serializeAccounts(next));

  /**
   * 自定义标签要**写进选项表**，否则别的账号看不到。
   *
   * 用户反馈：「账号 A 添加自定义标签并保存，账号 B 的标签列表未更新，
   * 刷新重进也没更新」。根因是 `Select mode="tags"` 只把新值存进**当前账号那一行**，
   * 从来没进过「设置 → 选项配置」那张表。
   *
   * 历史上这里是 key 参数化的（标签和角色共用一套）。角色的那套已经删了
   * （v0.81.x：role 并入 tags，两套同构的多选自由文本没必要留两份），
   * 所以现在只剩 tags 一个 key —— 不再是参数，省得以后有人以为还有第二处。
   *
   * 照 RecordForm 的 rememberOption 做：新值 → 追加进选项集 → 落盘 →
   * 同步更新本组件的 opts 和进程内缓存（其它表单/详情页立刻能选到）。
   *
   * 为什么在 onChange 就存（不像 RecordForm 那样等失焦）：
   *   antd 的 tags 模式在按回车/选完时才触发 onChange，「资」「资产」这种碎词不会出现；
   *   而失焦时机在弹窗里不可靠（点保存时焦点可能已经跳走）。
   */
  const rememberOption = async (values: string[]) => {
    const key = 'tags';
    let list: any[] = (opts as any)[key] || [];
    let changed = false;
    for (const v of values) {
      const next = appendOptionValue(list, v);
      if (!next) continue; // 空值或已在选项集里
      list = next;
      changed = true;
    }
    if (!changed) return;
    try {
      const saved: any = await api.saveOptions(key, list);
      const finalList = saved && Array.isArray(saved[key]) ? saved[key] : list;
      setOpts((prev) => ({ ...prev, [key]: finalList }) as OptionsMap);
      mergeOptionCache(key, finalList);
    } catch (e) {
      /* 忽略：值本身已经跟着账号存下了，候选没记住不影响这条数据 */
    }
  };

  const setCell = (i: number, key: keyof AccountRow, v: any) => {
    const next = rows.slice();
    next[i] = Object.assign({}, next[i], { [key]: v });
    update(next);
  };

  /** 设为默认（互斥：只能有一个；再点一次取消） */
  const setDefault = (i: number) => {
    const wasDefault = rows[i].isDefault;
    const next = rows.map((r, idx) =>
      Object.assign({}, r, { isDefault: wasDefault ? false : idx === i })
    );
    update(next);
  };

  const addRow = () => {
    // 不自动设默认：默认账号是可选的，用户自己勾
    update(rows.concat([{ label: '', account: '', password: '', isDefault: false, note: '', tags: [] }]));
    toast('已添加一个账号，填完记得点「保存」');
  };

  const removeRow = (i: number) => {
    // 删掉默认账号后不自动补：让用户自己决定新的默认（或干脆不设）
    const next = rows.filter((_, idx) => idx !== i);
    update(next);
    toast('已删除该账号，记得点「保存」');
  };

  const copyPassword = async (pwd: string) => {
    if (!pwd) {
      toast('这个账号没填密码', 'warning');
      return;
    }
    try {
      const receipt = await (window as any).api.copy(pwd, true);
      toast(clipboardHint('密码已复制', receipt));
    } catch (e: any) {
      toast('复制失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  /**
   * v0.73.5：点账号文字即复制（用户要求：点 admin 就复制 admin，配合复制密码更顺手）。
   *
   * **和密码共用同一套「定时清空剪贴板」机制**（用户明确要求）：
   *   两个都传敏感标志 → 主进程 30 秒后清空。
   *   账号确实不如密码敏感，但它是登录凭据的另一半，而且复制完通常立刻就粘掉了，
   *   留在剪贴板里没有任何好处。更重要的是：一套机制比两套好维护 ——
   *   否则以后调「清空时间」要改两处，迟早有一处忘掉。
   *
   * 只在**只读**视图里可点：编辑态那格是输入框，点它是为了改值。
   */
  const copyAccount = async (account: string) => {
    const v = String(account || '').trim();
    if (!v) return;
    try {
      const receipt = await (window as any).api.copy(v, true);
      toast(clipboardHint('账号已复制', receipt));
    } catch (e: any) {
      toast('复制失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  // 只读：4 列表格（用途/账号 / 密码 / 备注·标签 / 默认）
  if (readOnly) {
    if (!rows.length) return <span className="muted">—</span>;
    /**
     * 悬停提示（v0.76.4）：跟「网站管理」列表页账号单元格是同一套写法。
     *
     * 为什么加：列表页那格悬停能看清「用途/账号/标签/还有几个」，点进详情反而只有
     * 浏览器原生 title —— 又慢又没样式，长备注也看不全。用户要求两边一致。
     *
     * 密码只报「已填写 / 未填」，绝不把明文塞进提示气泡（截图、录屏都会带出去）。
     * 账号文字仍然点一下就复制，所以提示里留一行说明，否则新用户不知道能点。
     */
    const rowTip = (r: AccountRow) =>
      [
        r.label ? `用途：${r.label}` : '',
        `账号：${r.account || '—'}`,
        `密码：${r.password ? '已填写（不在这里显示）' : '未填'}`,
        r.note ? `备注：${r.note}` : '',
        r.tags && r.tags.length ? `标签：${r.tags.join('、')}` : '',
        r.isDefault ? '默认账号（一键启动时用这个）' : '',
        '点账号即可复制'
      ]
        .filter(Boolean)
        .join('\n');
    return (
      <table className="jmx-table accounts-table">
        <thead>
          <tr>
            {/*
              v0.73.4：把「用途」和「账号」合并成一列。
              用户反馈：账号多是 11 位手机号，「云服务器」这类用途也会被挤断行
              （截图里「云服务 / 器」「13456686 / 126」）。
              两列各自都要 6~8 个字宽，合计起来正好是一条账号行的信息量，
              拆成两列反而两边都不够 —— 合并后单列能吃满宽度，两个字段都不换行。

              v0.81.x：删掉「角色」列（role 并入 tags，同一行里不再有两套标签）。
              列宽按抽屉实际可用宽度（约 500px）反推：
                40% 用途/账号（4 字用途 56px + 间距 + 11 位手机号 77px ≈ 139px，
                    40% ≈ 200px 减内边距后仍有余量，两个字段都不截断）
                自适应 备注/标签 —— 角色列腾出来的 16% **归这里**
                        （别让「密码」顺势变宽，那里只有一个图标）

              v0.82.3：密码 / 默认两列从 5% / 7% 改成固定像素。
              为什么：这张表改成了 table-layout: fixed（见 styles.css 里 .accounts-table 的注释，
              不改成定宽的话长备注会把整张表撑出容器）。定宽之后百分比就**真的按百分比算**了，
              5% × 434px = 21.7px，减掉左右 8px 内边距只剩 5.7px —— 表头「密码」两个字
              直接溢到「备注 / 标签」上，截图里成了「密码备注 / 标签」。
              这两列装的东西是固定的（一个复制图标 / 一个星标 + 两个字的表头），
              所以给死像素比给百分比稳：44px 装得下「密码」两字（24 + 16 内边距），
              48px 装得下「默认」；剩下的宽度全归备注列，超长才出省略号。
            */}
            <th style={{ width: '40%' }}>用途 / 账号</th>
            <th style={{ width: 44 }}>密码</th>
            <th>备注 / 标签</th>
            <th style={{ width: 48 }}>默认</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              <td className="acct-who">
                <Tooltip title={<span style={{ whiteSpace: 'pre-line' }}>{rowTip(r)}</span>}>
                  <span className="acct-who-inner">
                    <span className="acct-label">{r.label || <span className="muted">—</span>}</span>
                    {r.account ? (
                      <span
                        className="acct-account mono copyable"
                        role="button"
                        tabIndex={0}
                        onClick={() => copyAccount(r.account)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            copyAccount(r.account);
                          }
                        }}
                      >
                        {r.account}
                      </span>
                    ) : (
                      <span className="acct-account mono">—</span>
                    )}
                  </span>
                </Tooltip>
              </td>
              <td>
                {r.password ? (
                  <Button
                    type="text"
                    size="small"
                    icon={<CopyOutlined />}
                    title="复制密码"
                    /*
                     * title 只是鼠标悬停提示，读屏拿不到，必须另给中文 aria-label。
                     * 名字取 row 上真有的字段：用途（label）优先，没有就用账号本身。
                     * 以前这里读的是 r.username / r.name —— AccountRow 里根本没有这两个字段，
                     * 读屏永远念成「复制「这个账号」的密码」，一行有多个账号时分不清是哪一个。
                     */
                    aria-label={'复制「' + (r.label || r.account || '这个账号') + '」的密码'}
                    onClick={() => copyPassword(r.password)}
                  />
                ) : (
                  <span className="muted">—</span>
                )}
              </td>
              <td className="muted">
                {/*
                  备注和标签是**并列**的两项信息（v0.81.x 修）：以前写成 `r.note ? note : tags ? tags`，
                  两个都填时标签被整列吞掉，用户以为标签没存上。
                  现在同一行里：备注占剩余宽度、单行省略（title 给全文），后面跟最多 2 个标签，
                  多出来的折成「+N」（悬停能看到漏掉的那几个）。只有其中一样时就只显示那一样。
                */}
                {r.note || (r.tags && r.tags.length) ? (
                  <span style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0, flexWrap: 'nowrap' }}>
                    {r.note ? (
                      <span className="muted ellipsis" title={r.note} style={{ flex: '1 1 auto', minWidth: 0 }}>
                        {r.note}
                      </span>
                    ) : null}
                    {r.tags && r.tags.length ? (
                      <span
                        className="role-tags"
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flex: 'none', whiteSpace: 'nowrap' }}
                      >
                        {r.tags.slice(0, 2).map((t) => (
                          <Tag key={t} style={{ margin: 0 }}>
                            {t}
                          </Tag>
                        ))}
                        {r.tags.length > 2 ? (
                          <Tag style={{ margin: 0 }} title={'还有：' + r.tags.slice(2).join('、')}>
                            +{r.tags.length - 2}
                          </Tag>
                        ) : null}
                      </span>
                    ) : null}
                  </span>
                ) : (
                  '—'
                )}
              </td>
              <td>
                {r.isDefault ? (
                  <Tooltip title="默认账号（一键启动时用这个）">
                    <StarFilled style={{ color: 'var(--warning)' }} />
                  </Tooltip>
                ) : (
                  <span className="muted">—</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }

  // 编辑：卡片式（每行一个账号，字段多，表格塞不下）
  /*
   * 用途重名的软提示（v1.20.0）：只提醒，不拦保存。
   * 口径与生成 config.yaml 的警告是同一份（shared/accountLabels.js）——
   * 用途是 accounts.<用途> 的键，两个账号同名会写出两个同名键，登录只认其中一个。
   */
  const dupUses = duplicateAccountKeys(rows);
  const dupHint = dupUses.length ? duplicateAccountKeysHint(rows) : '';
  return (
    <div className="accounts-editor">
      {rows.map((r, i) => (
        <div className="account-card" key={i}>
          <div className="account-card-head">
            <Checkbox checked={r.isDefault} onChange={() => setDefault(i)}>
              {r.isDefault ? (
                <span style={{ color: 'var(--warning)' }}>
                  <StarFilled /> 默认账号
                </span>
              ) : (
                <span className="muted">设为默认</span>
              )}
            </Checkbox>
            <Button
              type="text"
              size="small"
              danger
              icon={<DeleteOutlined />}
              aria-label={'删除第 ' + (i + 1) + ' 个账号'}
              onClick={() => removeRow(i)}
            />
          </div>

          <div className="account-card-body">
            <div className="account-field">
              <label>用途</label>
              <Input
                size="small"
                value={r.label}
                placeholder="如：管理员 / 商家 / 普通用户"
                onChange={(e) => setCell(i, 'label', e.target.value)}
              />
            </div>
            <div className="account-field">
              <label>账号</label>
              <Input
                size="small"
                value={r.account}
                placeholder="登录账号"
                onChange={(e) => setCell(i, 'account', e.target.value)}
              />
            </div>
            <div className="account-field">
              <label>密码</label>
              <Input.Password
                size="small"
                value={r.password}
                placeholder="登录密码"
                onChange={(e) => setCell(i, 'password', e.target.value)}
              />
            </div>
            <div className="account-field account-field-wide">
              <label>备注 / 标签</label>
              {/*
                备注和标签不再二选一（v1.20.0）：备注是给这个账号的注意事项，标签是可复用的分类，
                两样可以同时填。老数据和只读视图本来就把两者并存显示，这里只是把编辑态的
                disabled 拿掉，和数据层对齐。
              */}
              <div className="note-tag-row">
                <Input
                  size="small"
                  value={r.note}
                  placeholder="限制、注意事项…"
                  onChange={(e) => setCell(i, 'note', e.target.value)}
                  style={{ flex: 1 }}
                />
                <Select
                  size="small"
                  mode="tags"
                  value={r.tags}
                  placeholder="选或新建标签（可多个）"
                  options={tagOptions}
                  onChange={(v) => {
                    setCell(i, 'tags', v);
                    // 新标签同时收进全局选项表，别的账号立刻能选到
                    rememberOption(v as string[]);
                  }}
                  style={{ flex: 1 }}
                />
              </div>
            </div>
          </div>
        </div>
      ))}

      {dupHint ? (
        <div className="account-dup-hint" role="status">
          <WarningOutlined />
          <span>{dupHint}（不拦你保存）</span>
        </div>
      ) : null}

      {!rows.length ? (
        <div className="muted" style={{ fontSize: 12, padding: '8px 0' }}>
          还没有账号。点下面「添加账号」，一个站点可以有多个账号（管理员 / 商家 / 普通用户…）
        </div>
      ) : null}

      <Button size="small" type="link" icon={<PlusOutlined />} onClick={addRow}>
        添加账号
      </Button>
    </div>
  );
}
