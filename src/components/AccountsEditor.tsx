import React, { useEffect, useMemo, useState } from 'react';
import { Input, Button, Select, Tag, Tooltip, Checkbox } from 'antd';
import { PlusOutlined, DeleteOutlined, CopyOutlined, StarFilled } from '@ant-design/icons';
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

export type AccountRow = {
  label: string;
  account: string;
  password: string;
  role: string[];
  isDefault: boolean;
  note: string;
  /** 标签（和 note 二选一：填了标签就不填备注，反之亦然） */
  tags: string[];
};

type Props = {
  /** 存储值：JSON 字符串 `[{label,account,password,role,isDefault,note}]` */
  value: string;
  onChange: (next: string) => void;
  readOnly?: boolean;
};

/** 解析存储值 */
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
        role: Array.isArray(x.role) ? x.role.map(String) : [],
        isDefault: !!x.isDefault,
        note: String(x.note || ''),
        tags: Array.isArray(x.tags) ? x.tags.map(String) : []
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
  const out = rows.map((r) => Object.assign({}, r));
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
 * 保存前清理：丢掉完全空的账号（label/account/password/role/note 全空）。
 * 只过滤「全空」的，填了任意一项就保留（用户可能只填了备注）。
 */
export function dropEmptyAccounts(raw: string): string {
  const rows = parseAccounts(raw);
  const clean = rows.filter(
    (r) =>
      String(r.label || '').trim() ||
      String(r.account || '').trim() ||
      String(r.password || '').trim() ||
      (Array.isArray(r.role) && r.role.length) ||
      (Array.isArray(r.tags) && r.tags.length) ||
      String(r.note || '').trim()
  );
  if (!clean.length) return '';
  return serializeAccounts(clean);
}

/** 角色 → 显示标签（显式表达，如「商家」「用户」） */
function RoleTags({ role, opts }: { role: string[]; opts: OptionsMap }) {
  if (!role || !role.length) return <span className="muted">—</span>;
  // 角色选项在「设置 → 选项配置」里维护，通过 fieldOptions 读
  const roleField = { key: 'role', optionsKey: 'role' };
  const list = fieldOptions(roleField as any, opts);
  return (
    <span className="role-tags">
      {role.map((v) => {
        const opt = list.find((o: any) => o.value === v);
        return (
          <Tag key={v} color={opt && opt.color ? opt.color : 'default'} style={{ margin: '0 4px 0 0' }}>
            {opt ? opt.label || v : v}
          </Tag>
        );
      })}
    </span>
  );
}

export default function AccountsEditor({ value, onChange, readOnly }: Props) {
  const rows = useMemo(() => parseAccounts(value), [value]);
  // 角色选项从配置读（设置 → 选项配置）
  const [opts, setOpts] = useState<OptionsMap>(getOptionsSync());
  useEffect(() => {
    loadOptions().then(setOpts).catch(() => {});
  }, []);
  const roleOptions = fieldOptions({ key: 'role', optionsKey: 'role' } as any, opts).map((o: any) => ({
    value: o.value,
    label: o.label || o.value
  }));
  // 标签选项（设置 → 选项配置里的 tags）
  const tagOptions = fieldOptions({ key: 'tags', optionsKey: 'tags' } as any, opts).map((o: any) => ({
    value: o.value,
    label: o.label || o.value
  }));

  const update = (next: AccountRow[]) => onChange(serializeAccounts(next));

  /**
   * v0.73.4：自定义标签 / 角色要**写进选项表**，否则别的账号看不到。
   *
   * 用户反馈（两轮）：
   *   ① 「账号 A 添加自定义标签并保存，账号 B 的标签列表未更新，刷新重进也没更新」
   *   ② 「我发现角色字段也有这个问题」
   *
   * 根因同一处：`Select mode="tags"` 只把新值存进**当前账号那一行**的字段，
   * 从来没进过「设置 → 选项配置」那张表。角色原来更是 `mode="multiple"`
   * （只能选不能输入），连自定义的机会都没有。
   *
   * 所以这里做成**两个字段共用的一套逻辑**（key 参数化），
   * 而不是给标签和角色各写一份 —— 那正是评审报告批评的「同一类问题只修一处」。
   *
   * 照 RecordForm 的 rememberOption 做：新值 → 追加进选项集 → 落盘 →
   * 同步更新本组件的 opts 和进程内缓存（其它表单/详情页立刻能选到）。
   *
   * 为什么在 onChange 就存（不像 RecordForm 那样等失焦）：
   *   antd 的 tags 模式在按回车/选完时才触发 onChange，「资」「资产」这种碎词不会出现；
   *   而失焦时机在弹窗里不可靠（点保存时焦点可能已经跳走）。
   *
   * @param key 'tags' 或 'role' —— 对应 OPTION_SETS 里的 key
   */
  const rememberOption = async (key: 'tags' | 'role', values: string[]) => {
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
    update(rows.concat([{ label: '', account: '', password: '', role: [], isDefault: false, note: '', tags: [] }]));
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
    await (window as any).api.copy(pwd, true);
    toast('密码已复制，30 秒后自动清空');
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
      await (window as any).api.copy(v, true);
      toast('账号已复制，30 秒后自动清空');
    } catch (e: any) {
      toast('复制失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  // 只读：5 列表格（用途/账号 / 密码 / 角色 / 备注 / 默认）
  if (readOnly) {
    if (!rows.length) return <span className="muted">—</span>;
    /**
     * 悬停提示（v0.76.4）：跟「网站管理」列表页账号单元格是同一套写法。
     *
     * 为什么加：列表页那格悬停能看清「用途/账号/角色/还有几个」，点进详情反而只有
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
        r.role && r.role.length ? `角色：${r.role.join('、')}` : '',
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

              列宽按抽屉实际可用宽度（约 500px）反推：
                40% 用途/账号（4 字用途 56px + 间距 + 11 位手机号 77px ≈ 139px，
                    40% ≈ 200px 减内边距后仍有余量，两个字段都不截断）
                 5% 密码（只放一个复制图标）
                16% 角色（标签允许竖排，不影响识别）
               自适应 备注/标签
                 7% 默认（「默认」两字 + nowrap）
            */}
            <th style={{ width: '40%' }}>用途 / 账号</th>
            <th style={{ width: '5%' }}>密码</th>
            <th style={{ width: '16%' }}>角色</th>
            <th>备注 / 标签</th>
            <th style={{ width: '7%' }}>默认</th>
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
                    /* title 只是鼠标悬停提示，读屏拿不到，必须另给中文 aria-label */
                    aria-label={'复制「' + (r.username || r.name || '这个账号') + '」的密码'}
                    onClick={() => copyPassword(r.password)}
                  />
                ) : (
                  <span className="muted">—</span>
                )}
              </td>
              <td>
                <RoleTags role={r.role} opts={opts} />
              </td>
              <td className="muted">
                {r.note ? (
                  r.note
                ) : r.tags && r.tags.length ? (
                  <span className="role-tags">
                    {r.tags.map((t) => (
                      <Tag key={t} style={{ margin: '0 4px 0 0' }}>
                        {t}
                      </Tag>
                    ))}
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
              <label>角色</label>
              {/*
                v0.73.4：multiple → tags。
                用户反馈「角色字段也有这个问题」—— 原来的 multiple 模式只能从现有选项里勾，
                想加一个还没有的角色（比如新业务线的角色名）就得先去设置页建，
                而标签那边早就能直接输入。两个字段的用法本来就一样，没理由区别对待。
                改 tags 后可以直接输入，新值走 rememberOption('role', ...) 收进选项表。
              */}
              <Select
                size="small"
                mode="tags"
                value={r.role}
                placeholder="可多选，也能直接输入新角色"
                options={roleOptions}
                onChange={(v) => {
                  setCell(i, 'role', v);
                  rememberOption('role', v as string[]);
                }}
                style={{ width: '100%' }}
              />
            </div>
            <div className="account-field account-field-wide">
              <label>备注 / 标签</label>
              {/* 二选一：填了备注就不能选标签，选了标签就不能填备注 */}
              <div className="note-tag-row">
                <Input
                  size="small"
                  value={r.note}
                  placeholder="限制、注意事项…"
                  disabled={r.tags.length > 0}
                  onChange={(e) => setCell(i, 'note', e.target.value)}
                  style={{ flex: 1 }}
                />
                <Select
                  size="small"
                  mode="tags"
                  value={r.tags}
                  placeholder="或选标签"
                  disabled={String(r.note || '').trim().length > 0}
                  options={tagOptions}
                  onChange={(v) => {
                    setCell(i, 'tags', v);
                    // v0.73.4：新标签同时收进全局选项表，别的账号立刻能选到
                    rememberOption('tags', v as string[]);
                  }}
                  style={{ flex: 1 }}
                />
              </div>
            </div>
          </div>
        </div>
      ))}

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
