import React, { useEffect, useState } from 'react';
import { Button, Input, Modal, Select, Tag } from 'antd';
import { PlusOutlined, DeleteOutlined } from '@ant-design/icons';
import api from '../api';
import { toast } from '../msg';
import { invalidateOptions, loadOptions } from '../options';

const COLORS = [
  { value: 'green', label: '绿' },
  { value: 'gold', label: '黄' },
  { value: 'red', label: '红' },
  { value: 'blue', label: '蓝' },
  { value: 'purple', label: '紫' },
  { value: 'default', label: '灰' }
];

type EnvItem = { value: string; label: string; color?: string };

/** 删除一个字符串选项前，用它数一下「还有多少条记录在用」 */
type UsageProbe = {
  collection: string;
  field: string;
  /** 提示文案：n 是正在用这个值的记录数 */
  text: (n: number) => string;
};

/**
 * 选项配置：环境 / 角色·权限 / 标签 / 接口模块 / 页面项目。
 * 环境的 value 是存进记录里的东西，只允许改显示名；新增项用显示名当 value。
 *
 * 接口模块和页面项目是「字符串选项集」：下拉候选 + 手输新值都算数，
 * 这里管的是候选列表本身 —— 删除 / 改名都不会改已有记录。
 *
 * v0.55 起支持 `only`：接口记录页 / 页面元素页的「⋯ → 管理模块 / 管理项目」
 * 只嵌**一套**，所以这里必须能只渲染那一套、只保存那一套（设置页仍用完整版）。
 * 只在前端控制展示，shared/collections.js 的选项集契约一个字不动。
 */
type Props = {
  /** 只渲染并只保存这一套（不传 = 设置页的完整版：环境 / 角色 / 标签） */
  only?: 'module' | 'project';
};

export default function OptionEditor({ only }: Props = {}) {
  const [env, setEnv] = useState<EnvItem[]>([]);
  const [tags, setTags] = useState<string[]>([]);
  const [modules, setModules] = useState<string[]>([]);
  const [projects, setProjects] = useState<string[]>([]);
  const [newEnv, setNewEnv] = useState('');
  const [newTag, setNewTag] = useState('');
  const [newModule, setNewModule] = useState('');
  const [newProject, setNewProject] = useState('');
  const [busy, setBusy] = useState('');
  /** v1.15.4：删标签确认框——记下正在问的那个标签和它的记录用量 */
  const [tagPending, setTagPending] = useState<{ tag: string; count: number } | null>(null);
  const [purgingTag, setPurgingTag] = useState(false);

  const applyAll = async () => {
    const o = await loadOptions(true);
    setEnv((o.env || []) as EnvItem[]);
    setTags(o.tags || []);
    setModules(o.module || []);
    setProjects(o.project || []);
  };

  useEffect(() => {
    applyAll().catch(() => {});
  }, []);

  /*
   * v0.73.5：删掉了原来的 save()。
   *
   * 它做的是「写盘 + invalidateOptions + applyAll（重读全部）」，只有手动点「保存」才触发。
   * 现在添加 / 删除 / 改名（失焦）/ 改色都走 persist 即时落盘，保存按钮已按用户要求去掉，
   * save() 就成了没人调用的死代码 —— 留着一个「看起来该用但没人用」的函数，
   * 下次维护者会以为还有手动保存这条路。
   *
   * 它唯一的独特行为是 applyAll()，而那个行为现在是**有害**的（会覆盖其它组未保存的改动），
   * 所以也没有保留的理由。
   */

  const addEnv = () => {
    const label = newEnv.trim();
    if (!label) return;
    if (env.some((x) => x.label === label || x.value === label)) {
      toast('已经有这个环境了', 'warning');
      return;
    }
    // value 用显示名：中文也没问题，筛选/关联都是按字符串比
    const next = [...env, { value: label, label, color: 'default' }];
    setEnv(next);
    setNewEnv('');
    // v0.73.4：添加即保存（见 persist 的注释）
    persist('env', next, '环境');
  };

  /**
   * v0.73.4：轻量保存 —— 只写这一个 key，**不拉全量**。
   *
   * 为什么不能复用上面的 save()：
   *   save() 结尾会 applyAll() 重新读全部选项，把用户正在编辑、
   *   还没保存的**其它**选项组（比如刚调了一半的环境颜色）一起覆盖掉。
   *
   * 用户报的问题（两轮都提到）：「设置里添加角色 → 回去编辑 → 下拉里没有」。
   * 根因是「添加」只改本地列表，「保存」才写盘，而中间那个「保存」按钮
   * 离得很远、很容易漏 —— 列表里已经出现新角色了，用户当然以为已经生效。
   * 现在添加/删除都立即落盘，按钮保留（幂等，点了也不出错）。
   */
  const persist = async (key: string, items: any[], label: string, okText?: string) => {
    setBusy(key);
    try {
      await api.saveOptions(key, items);
      invalidateOptions();
      toast(okText || label + '已保存');
    } catch (e: any) {
      toast('保存失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setBusy('');
    }
  };

  const addString = (
    key: string,
    list: string[],
    setList: (v: string[]) => void,
    value: string,
    clear: () => void,
    label: string
  ) => {
    const s = value.trim();
    if (!s) return;
    if (list.indexOf(s) >= 0) {
      toast('已经有这一项了', 'warning');
      return;
    }
    const next = [...list, s];
    setList(next);
    clear();
    // v0.73.4：添加即保存 —— 不再要求用户记得去点那个远处的「保存」
    persist(key, next, label);
  };

  /**
   * v1.15.4：点标签上的 × 不再直接删。
   *
   * 先问主进程「还有多少条记录在用它」：
   *   · 0 条（或问不到）→ 直接从候选列表移除（和以前一样，不动任何记录）；
   *   · N 条 → 弹确认：默认「仅从候选列表移除」，也可以明确选「同时从 N 条记录里移除」。
   * 记录上的旧标签保存时不再回填候选（见 store.save），所以「删了又回来」不会再出现。
   */
  const askRemoveTag = async (tag: string) => {
    let count = 0;
    try {
      const res: any = await api.tagUsage(tag);
      count = res && typeof res === 'object' ? Number(res.count) || 0 : 0;
    } catch (e) {
      count = 0;
    }
    if (count > 0) {
      setTagPending({ tag, count });
      return;
    }
    const next = tags.filter((x) => x !== tag);
    setTags(next);
    persist('tags', next, '标签', '已从候选列表移除「' + tag + '」');
  };

  /** 仅从候选列表移除：记录上的标签保留，只是下拉和筛选项里不再出现 */
  const dropTagFromCandidates = (tag: string) => {
    const next = tags.filter((x) => x !== tag);
    setTags(next);
    setTagPending(null);
    persist('tags', next, '标签', '已从候选列表移除「' + tag + '」，记录上的标签保留');
  };

  /**
   * 同时从 N 条记录里移除：主进程先把整库备份一份（backups/data-before-tag-*.db），
   * 再从记录和候选里一起摘掉；备份失败则一条都不改。回收站里的记录不动。
   */
  const purgeTagEverywhere = async (tag: string) => {
    if (purgingTag) return;
    setPurgingTag(true);
    try {
      const res: any = await api.tagPurge(tag);
      if (res && res.ok) {
        setTags(tags.filter((x) => x !== tag));
        setTagPending(null);
        invalidateOptions();
        toast('已从 ' + (Number(res.removed) || 0) + ' 条记录和候选列表里移除「' + tag + '」，清理前已自动备份');
      } else {
        toast('清理失败：' + ((res && res.message) || '未知原因'), 'error');
      }
    } catch (e: any) {
      toast('清理失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setPurgingTag(false);
    }
  };

  /**
   * 数一下有多少条记录还在用这个值。
   * 只读：删选项时用来提示，绝不回头改用户的记录。
   */
  const countUsage = async (collection: string, field: string, value: string) => {
    try {
      const res: any = await api.records(collection);
      // records:list 的回包已经从裸数组改成 { items, total, truncated }（见 platform/api.ts 的
      // ListResult 说明），但全仓还在逐个文件收口：预览的 mock 与没升级的主进程仍可能回数组。
      // 这里两种形状都认 —— 只数「有多少条还在用」，拿不到 items 就当 0，不让计数失败拖垮删选项。
      const rows: any[] = Array.isArray(res) ? res : res && Array.isArray(res.items) ? res.items : [];
      let n = 0;
      for (const r of rows) {
        const data = (r && r.data) || {};
        const raw = data[field];
        const v = raw === undefined || raw === null ? '' : String(raw);
        if (v.trim() === value) n++;
      }
      return n;
    } catch (e) {
      return 0;
    }
  };

  /**
   * 删除一个字符串选项。
   *
   * 只从选项集里移除，**不碰任何记录**：已经在用这个值的接口 / 页面保持原样，
   * 只是下拉里不再出现（值本身照常显示）。有记录在用时给个 toast 说清楚，
   * 否则用户会以为「删了选项 = 清空了字段」。
   */
  const removeStringOption = async (
    list: string[],
    setList: (v: string[]) => void,
    value: string,
    probe: UsageProbe
  ) => {
    setList(list.filter((x) => x !== value));
    const n = await countUsage(probe.collection, probe.field, value);
    if (n > 0) toast(probe.text(n), 'warning');
  };

  /**
   * 字符串选项集的通用管理区：一行一个（复用 opt-row），可改名、可删除，
   * 保存按钮按选项集各自 loading。接口模块 / 页面项目共用这段渲染。
   */
  const renderStringGroup = (cfg: {
    key: string;
    title: string;
    list: string[];
    setList: (v: string[]) => void;
    newValue: string;
    setNewValue: (v: string) => void;
    placeholder: string;
    emptyHint: string;
    probe: UsageProbe;
  }) => (
    <div className="opt-group">
      <div className="opt-group-head">
        <span>
          {cfg.title} <span className="muted">（{cfg.list.length}）</span>
        </span>
        {/* v0.73.5：去掉「保存」按钮 —— 改名（失焦）/ 添加 / 删除都即时落盘 */}
      </div>
      {cfg.list.map((item, i) => (
        <div className="opt-row" key={i}>
          <Input
            value={item}
            onChange={(e) => {
              const next = cfg.list.slice();
              next[i] = e.target.value;
              cfg.setList(next);
            }}
            /* 改名在失焦时落盘（理由同环境的 label） */
            onBlur={() => persist(cfg.key, cfg.list, cfg.title)}
            style={{ width: 240 }}
          />
          <Button
            type="text"
            danger
            size="small"
            icon={<DeleteOutlined />}
            aria-label={'删除选项「' + item + '」'}
            onClick={() => removeStringOption(cfg.list, cfg.setList, item, cfg.probe)}
          />
        </div>
      ))}
      {!cfg.list.length ? (
        <div className="muted" style={{ fontSize: 12 }}>
          {cfg.emptyHint}
        </div>
      ) : null}
      <div className="opt-row">
        <Input
          value={cfg.newValue}
          placeholder={cfg.placeholder}
          style={{ width: 240 }}
          onChange={(e) => cfg.setNewValue(e.target.value)}
          onPressEnter={() => addString(cfg.key, cfg.list, cfg.setList, cfg.newValue, () => cfg.setNewValue(''), cfg.title)}
        />
        <Button
          size="small"
          icon={<PlusOutlined />}
          onClick={() => addString(cfg.key, cfg.list, cfg.setList, cfg.newValue, () => cfg.setNewValue(''), cfg.title)}
        >
          添加
        </Button>
      </div>
      <div className="muted" style={{ fontSize: 12 }}>
        新增 / 编辑记录时手输的名字会自动收进来；改名等于换一个新值，已经在用的记录不会被改（仍显示原来的名字）
      </div>
    </div>
  );

  return (
    <div>
      {/* 设置页的完整版：环境 / 角色 / 标签（only 模式下整块不渲染） */}
      {only ? null : (
        <>
      {/* 环境 */}
      <div className="opt-group">
        <div className="opt-group-head">
          <span>
            环境 <span className="muted">（{env.length}）</span>
          </span>
          {/*
            v0.73.5：**去掉「保存」按钮** —— 添加/删除/改名/改色现在都即时落盘，
            留个按钮反而让人以为「不点就不生效」。用户明确要求去掉。
          */}
        </div>
        {env.map((item, i) => (
          <div className="opt-row" key={item.value}>
            <Input
              value={item.label}
              onChange={(e) => {
                const next = env.slice();
                next[i] = { ...item, label: e.target.value };
                setEnv(next);
              }}
              /* 改名在失焦时落盘：敲每个字都写盘会把「资产管理系统」拆成一串碎词 */
              onBlur={() => persist('env', env, '环境')}
              style={{ width: 200 }}
            />
            <Select
              size="small"
              value={item.color || 'default'}
              options={COLORS}
              onChange={(c) => {
                const next = env.slice();
                next[i] = { ...item, color: c };
                setEnv(next);
                /* 选颜色是一次性动作，直接存 */
                persist('env', next, '环境');
              }}
              style={{ width: 84 }}
            />
            <span className="opt-value mono muted" title="存进记录里的值，改显示名不影响它">
              {item.value}
            </span>
            <Button
              type="text"
              danger
              size="small"
              icon={<DeleteOutlined />}
              aria-label={'删除环境「' + (item.label || item.value) + '」'}
              onClick={() => {
                // v0.73.4：删一项也立即落盘（删了就该生效）
                const next = env.filter((_, j) => j !== i);
                setEnv(next);
                persist('env', next, '环境');
              }}
            />
          </div>
        ))}
        <div className="opt-row">
          <Input
            value={newEnv}
            placeholder="新增环境名称"
            style={{ width: 200 }}
            onChange={(e) => setNewEnv(e.target.value)}
            onPressEnter={addEnv}
          />
          <Button size="small" icon={<PlusOutlined />} onClick={addEnv}>
            添加
          </Button>
        </div>
      </div>

      {/* 标签 */}
      <div className="opt-group">
        <div className="opt-group-head">
          <span>
            标签 <span className="muted">（{tags.length}）</span>
          </span>
          {/* v0.73.5：去掉「保存」按钮 —— 添加 / 删除即时落盘 */}
        </div>
        <div className="opt-tags">
          {tags.map((t) => (
            <Tag
              key={t}
              closable
              onClose={(e) => {
                e.preventDefault();
                // v1.15.4：先查用量，有人在用就弹确认（见 askRemoveTag）
                if (purgingTag) return;
                askRemoveTag(t);
              }}
            >
              {t}
            </Tag>
          ))}
          {!tags.length ? <span className="muted" style={{ fontSize: 12 }}>还没有标签</span> : null}
        </div>
        <div className="opt-row">
          <Input
            value={newTag}
            placeholder="新增标签"
            style={{ width: 240 }}
            onChange={(e) => setNewTag(e.target.value)}
            onPressEnter={() => addString('tags', tags, setTags, newTag, () => setNewTag(''), '标签')}
          />
          <Button
            size="small"
            icon={<PlusOutlined />}
            onClick={() => addString('tags', tags, setTags, newTag, () => setNewTag(''), '标签')}
          >
            添加
          </Button>
        </div>
        <div className="muted" style={{ fontSize: 12 }}>
          删标签时若还有记录在用，会让你选：只移出候选，或连记录一起清（清理前自动备份）。新增/编辑记录时手输的新标签会自动加到这里，下次直接选；记录上原有的旧标签保存时不会回填。
        </div>
      </div>

        </>
      )}

      {/* 接口模块：接口记录里的「模块 / 目录」（只在 only='module' 时单独渲染） */}
      {only === 'module' ? renderStringGroup({
        key: 'module',
        title: '接口模块',
        list: modules,
        setList: setModules,
        newValue: newModule,
        setNewValue: setNewModule,
        placeholder: '新增模块，如：订单 / 退款',
        emptyHint: '还没有模块，新增 / 编辑接口时手输的模块名会自动收进来',
        probe: {
          collection: 'apis',
          field: 'module',
          // 用户最怕「删了选项 = 清空字段」：明确说记录不会被改
          text: (n: number) => `有 ${n} 条接口用了这个模块，删除选项不会改它们的值`
        }
      }) : null}

      {/* 页面项目：页面元素里的「所属项目」（只在 only='project' 时单独渲染） */}
      {only === 'project' ? renderStringGroup({
        key: 'project',
        title: '页面项目',
        list: projects,
        setList: setProjects,
        newValue: newProject,
        setNewValue: setNewProject,
        placeholder: '新增项目，如：OTA-automation',
        emptyHint: '还没有项目，新增 / 编辑页面元素时手输的项目名会自动收进来',
        probe: {
          collection: 'pages',
          field: 'project',
          text: (n: number) => `有 ${n} 个页面用了这个项目，删除选项不会改它们的值`
        }
      }) : null}

      {/* v1.15.4：删标签确认框——默认动作是安全的「仅从候选列表移除」，破坏性动作单独标红 */}
      {tagPending ? (
        <Modal
          open
          width={480}
          className="tag-remove-modal"
          title={'删除标签「' + tagPending.tag + '」？'}
          maskClosable={!purgingTag}
          closable={!purgingTag}
          onCancel={() => {
            if (!purgingTag) setTagPending(null);
          }}
          footer={
            <div className="tag-remove-actions">
              <Button type="text" disabled={purgingTag} onClick={() => setTagPending(null)}>
                取消
              </Button>
              <Button danger loading={purgingTag} onClick={() => purgeTagEverywhere(tagPending.tag)}>
                {'同时从 ' + tagPending.count + ' 条记录里移除'}
              </Button>
              <Button type="primary" disabled={purgingTag} onClick={() => dropTagFromCandidates(tagPending.tag)}>
                仅从候选列表移除
              </Button>
            </div>
          }
        >
          <p className="tag-remove-lead">
            还有 <b>{tagPending.count}</b> 条记录带着这个标签。
          </p>
          <ul className="tag-remove-options">
            <li>
              <b>仅从候选列表移除</b>：记录上的标签原样保留，只是标签下拉和筛选项里不再出现；以后编辑这些记录也不会把旧标签放回候选。
            </li>
            <li>
              <b>同时从 {tagPending.count} 条记录里移除</b>：把这些记录上的这个标签一起摘掉；执行前会自动备份整库，回收站里的记录不动。
            </li>
          </ul>
        </Modal>
      ) : null}
    </div>
  );
}
