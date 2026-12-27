import React, { useMemo, useState } from 'react';
import { Drawer, Input, Tag, Button, Alert, Empty, Space } from 'antd';
import {
  CopyOutlined,
  SearchOutlined,
  BulbOutlined,
  WarningOutlined,
  FolderOpenOutlined,
  PlayCircleOutlined,
  ImportOutlined,
  ThunderboltOutlined
} from '@ant-design/icons';
import api from '../api';
import { toast } from '../msg';
import {
  NO_CODE_NEEDED,
  TEMPLATES,
  TEMPLATE_CATEGORIES,
  CATEGORY_MAP,
  fillTemplateDefaults,
  GROOVY_CATEGORIES,
  CODE_CATEGORIES
} from '../../shared/scriptTemplates';
import { extractVars } from '../utils';
import VarFillModal from './VarFillModal';
import CodeBlock from './CodeBlock';

/** 「填入附加代码」的目标位置：和 shared/jmxgen.js 的 extraElements.type 对齐 */
export type TemplateInsertKind = 'assertion' | 'pre' | 'post';

/** 模板分类 → 生成进 jmx 时用哪个 JSR223 元件 */
const INSERT_KIND: Record<string, TemplateInsertKind> = {
  assert: 'assertion',
  extract: 'post',
  generate: 'pre',
  crypto: 'pre',
  flow: 'pre'
};

/** 底部说明的默认文案（代码调试页会换成「插入到光标处」的说法） */
const DEFAULT_FOOTER_HINT =
  '复制后粘到 JMeter GUI 的对应元件里（断言 / 前置处理器 / 后置处理器）。' +
  'JMeter 模板还可以点「填入附加代码」，直接写进「脚本生成」出来的新 jmx。';

/**
 * 代码生成页的底部说明：那边不挂 JMeter 元件，复制走人。
 *
 * v0.78.0：只剩两条 Schema 校验 —— 其余（状态码 / 字段值 / 元素可见 / 文本 / 属性）
 * 积木库都能直接拼出来，再摆一份手写片段就是两套东西。所以这里明说「去积木那边拼」。
 */
const CODE_FOOTER_HINT =
  '复制后粘进你自己的测试类。这里只留积木覆盖不到的 Schema 校验；' +
  '状态码 / 字段值 / 元素可见 / 文本 / 属性这些，直接在左边的「动作拼装」里加积木，不用复制。';

/**
 * 一个抽屉，两种用途。之前没有这个参数，18 条模板在 JMeter 场景里全被列出来
 * （用户打开 JMeter 模板库看到 `.statusCode(200)` 和 `expect(page...)`）。
 */
export type TemplateScope = 'groovy' | 'code';

/**
 * 代码类模板的「语言」判定。
 *
 * 不按 category 一刀切：api-assert 里既有 Java（RestAssured）又有 Python（pytest），
 * 按 category 判会把 pytest 标成 Java。也不在模板数据里加 lang 字段 ——
 * id 已经把语言写在里面了（api-assert-pytest-*），加字段等于同一件事记两遍。
 *
 * ui-assert 给 'auto' 而不是 'javascript'：codeHighlight 的 CFG 里没有 JS 配置
 * （只有 java/groovy/python/json/xml/sql/bash/powershell），传 js 会被
 * normalizeLang 当成不认识的语言交给自动识别 —— 那就直接说 auto，别假装支持。
 */
function codeLangOf(t: any): { label: string; lang: string } {
  const id = String((t && t.id) || '');
  if (id.indexOf('pytest') >= 0) return { label: 'Python 代码', lang: 'python' };
  if (id.indexOf('ui-assert') >= 0) return { label: 'TypeScript 代码', lang: 'auto' };
  return { label: 'Java 代码', lang: 'java' };
}

/** onPickTemplate 交出去的模板对象（只给用得上的字段，避免调用方依赖内部结构） */
export type TemplatePickPayload = {
  id: string;
  category: string;
  name: string;
  code: string;
  vars?: any[];
};

type Props = {
  open: boolean;
  onClose: () => void;
  /**
   * 可选：提供后，JMeter 相关模板上会多一个「填入附加代码」按钮，
   * 点一下就把代码（占位符已填默认值）塞进脚本生成页的附加代码区，
   * 生成 jmx 时会写成 JSR223 断言 / 前置 / 后置处理器。
   * api-assert / ui-assert 是 RestAssured/pytest/Playwright 代码，不能进 jmx，不显示该按钮。
   */
  onPick?: (item: { type: TemplateInsertKind; code: string; name: string }) => void;
  /**
   * 可选：和 onPick 二选一（都传时优先这个）。
   *
   * 区别只在「交出去的东西」：onPick 给的是填好默认值的代码 + 元件类型，
   * 给脚本生成页用；这里给整个模板对象，代码调试页要靠 category 补上
   * 「这段断言在 JMeter 里挂哪」的说明——调试页跑通不等于断言生效。
   */
  onPickTemplate?: (tpl: TemplatePickPayload) => void;
  /** 插入按钮文案（脚本生成页是「填入附加代码」，代码调试页是「插入到光标处」） */
  pickLabel?: string;
  /**
   * 可选：能产出 JMeter 原生元件的模板上多一个「用元件代替」按钮。
   *
   * 为什么要有：这类模板（断言状态码 / 提取 token…）本来就用原生元件更合适，
   * 塞 Groovy 脚本反而会互相覆盖变量、压测机还多一层解释执行开销。
   * 返回 true = 添加成功（抽屉自己弹提示），false = 这条没有原生替代。
   */
  onPickNative?: (id: string) => boolean;
  /** 底部说明第一句；两个场景的说法不一样，所以可覆盖 */
  footerHint?: string;
  /**
   * 模板来源，默认 `groovy`（JMeter 的 JSR223 脚本）。
   *
   * `groovy` → 只列 GROOVY_CATEGORIES（断言/提取/生成/加密/流程）；
   * `code`   → 只列 CODE_CATEGORIES（RestAssured / pytest / Playwright）。
   *
   * 默认值取 groovy，是因为三个既有入口（脚本生成 / 压测脚本 / 代码调试）
   * 都是 Groovy 场景 —— 忘了传也不会把 Java 代码塞进 JMeter 模板库。
   */
  scope?: TemplateScope;
};

/**
 * 可点击容器的键盘通道（Enter / Space 等同点击），和 Sidebar / CasePage 同一套配方。
 *
 * 模板列表项用的是 `.tpl-item`，这条规则只按 div 写过样式（没有按钮复位），
 * styles.css 也不归本文件改：换 <button> 会多出浏览器默认灰底 + 边框，
 * 行内复位又会盖掉 `.tpl-item:hover` / `.active` 的背景（行内永远赢过类）。
 */
function activateOnEnterSpace(e: React.KeyboardEvent, run: () => void) {
  if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
    // Space 不 preventDefault 会顺手滚动模板列表
    e.preventDefault();
    run();
  }
}

/**
 * 脚本模板库。
 * 定位是「带注释的起点」，不是生成器——用户能看懂示例、在示例上改。
 */
export default function ScriptTemplatesDrawer({
  open,
  onClose,
  onPick,
  onPickTemplate,
  pickLabel = '填入附加代码',
  onPickNative,
  footerHint,
  scope = 'groovy'
}: Props) {
  const isCode = scope === 'code';

  /**
   * 本条 scope 能看的模板。过滤放在最前面（而不是在渲染时逐条判断），
   * 是为了让 activeId 的兜底、分组、搜索都共用一个事实源 ——
   * 否则「列表里没有它、右侧还显示它」这种不一致很容易出现。
   */
  const scoped = useMemo(() => {
    const allow = isCode ? CODE_CATEGORIES : GROOVY_CATEGORIES;
    return TEMPLATES.filter((t) => allow.indexOf(t.category) >= 0);
  }, [isCode]);

  const [keyword, setKeyword] = useState('');
  const [activeId, setActiveId] = useState(scoped[0] ? scoped[0].id : '');
  // 「先看：这些不用写代码」只对 JMeter 有意义（列的是内置元件），代码场景没有这个概念
  const [showNoCode, setShowNoCode] = useState(!isCode);
  // 速填弹窗（有 {{变量}} 占位符时用）
  const [fillOpen, setFillOpen] = useState(false);

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    if (!kw) return scoped;
    return scoped.filter((t) =>
      [t.name, t.when, t.code, t.gotcha].join(' ').toLowerCase().includes(kw)
    );
  }, [keyword, scoped]);

  /** 按分类分组，组内保持原顺序；分类按 order 排 */
  const grouped = useMemo(() => {
    const byCat = new Map<string, any[]>();
    for (const t of filtered) {
      const cat = t.category || 'other';
      if (!byCat.has(cat)) byCat.set(cat, []);
      byCat.get(cat)!.push(t);
    }
    return TEMPLATE_CATEGORIES.filter((c) => byCat.has(c.key)).map((c) => ({
      ...c,
      items: byCat.get(c.key)!
    }));
  }, [filtered]);

  /*
   * 兜底链：选中的 → 过滤后的第一条 → 本 scope 第一条。
   * 不能退回 TEMPLATES[0]：那是「断言：HTTP 状态码」（Groovy），
   * 在代码场景里会右边显示一段不属于这里的代码。
   */
  const active = scoped.find((t) => t.id === activeId) || filtered[0] || scoped[0];

  const copy = async (text: string) => {
    await api.copy(text);
    toast(isCode ? '已复制，粘到你的测试类里' : '已复制，粘到 JMeter 的脚本框里');
  };

  /** 当前模板能不能「直接带进生成的 jmx」 */
  const insertKind = active && active.category ? INSERT_KIND[active.category] : undefined;
  const canInsert = !isCode && !!insertKind && (!!onPick || !!onPickTemplate);

  /**
   * 当前模板有没有原生元件替代。
   * 用 native 声明判断，不在界面里重写一份「哪些模板能转元件」的名单。
   */
  const canNative = !!onPickNative && !!(active && active.native);

  /** 用原生元件代替脚本 */
  const insertNative = () => {
    if (!active || !onPickNative) return;
    onPickNative(active.id);
  };

  /** 把当前模板塞进脚本生成页的附加代码区（占位符换成默认值，粘进去就能跑） */
  const insert = () => {
    if (!active || !insertKind) return;
    if (onPickTemplate) {
      // 代码调试页：交整个模板对象，它自己决定要不要补「JMeter 里怎么挂载」
      onPickTemplate({ id: active.id, category: active.category, name: active.name, code: active.code, vars: active.vars });
      return;
    }
    if (!onPick) return;
    onPick({
      type: insertKind,
      code: fillTemplateDefaults(active.code, active.vars),
      name: active.name
    });
    // 回执交给调用方（脚本生成页会提示「已填入附加代码」），这里不重复弹 toast，
    // 否则同一次点击会冒出两条一模一样的提示。
  };

  /** 快捷入口：打开 jmx 目录（生成的脚本都在这里） */
  const openJmxDir = async () => {
    try {
      const s = await api.settings();
      const dir = (s && s.jmxDir) || '';
      if (!dir) {
        toast('还没配 jmx 目录 —— 去「设置 → 目录配置 → 压测脚本」选一个', 'warning');
        return;
      }
      const res = await api.jmxReveal(dir);
      if (res && res.ok === false) toast(res.message || '打开目录失败', 'warning');
    } catch (e: any) {
      toast('打开目录失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  /** 快捷入口：直接启动 JMeter GUI，粘完代码就能存 */
  const launchJmeter = async () => {
    try {
      const res = await api.jmxLaunch();
      if (res && res.ok) toast('JMeter 已启动，把代码粘到对应元件里');
      else toast((res && res.message) || '启动失败：去「设置 → 开发环境 → JMeter」指定 bin\\jmeter.bat', 'warning');
    } catch (e: any) {
      toast('启动失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      width={980}
      title={
        <div className="tpl-title">
          <span>{isCode ? '代码片段' : '脚本模板'}</span>
          <span className="muted" style={{ fontSize: 12, fontWeight: 400 }}>
            {isCode
              ? 'REST Assured / pytest · Schema 校验片段'
              : 'Groovy · 带注释的起点，改两处就能用'}
          </span>
        </div>
      }
      footer={
        /*
         * 底部说明 + 快捷入口。
         * 用户真实卡点是「知道怎么写断言，但不知道粘到 JMeter 哪里」，
         * 所以这里直接把「复制后粘到 JMeter GUI 的对应元件里」写出来，
         * 再给两个能立刻过去的按钮（打开 jmx 目录 / 启动 JMeter）。
         * 代码场景没有 JMeter 这回事，两个按钮和那段说明都不出现。
         */
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <div className="muted" style={{ fontSize: 12, lineHeight: 1.6 }}>
            {footerHint || (isCode ? CODE_FOOTER_HINT : DEFAULT_FOOTER_HINT)}
          </div>
          {isCode ? null : (
            <Space size={8} style={{ flex: 'none' }}>
              <Button size="small" icon={<FolderOpenOutlined />} onClick={openJmxDir}>
                打开 jmx 目录
              </Button>
              <Button size="small" icon={<PlayCircleOutlined />} onClick={launchJmeter}>
                启动 JMeter
              </Button>
            </Space>
          )}
        </div>
      }
    >
      <div className="tpl-layout">
        <aside className="tpl-list">
          {/*
           * 搜索框跟着列表一起滚，模板一多就得先滚回顶上才能换关键词。
           * 这里只加一层 sticky 外壳（.tpl-list-search），DOM 结构不动。
           */}
          <div className="tpl-list-search">
            <Input
              allowClear
              size="small"
              prefix={<SearchOutlined style={{ color: 'var(--text-3)' }} />}
              placeholder={isCode ? '搜片段' : '搜模板'}
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              style={{ marginBottom: 8 }}
            />
          </div>
          {isCode ? null : (
            <>
              <div
                className={'tpl-item' + (showNoCode ? ' active' : '')}
                role="button"
                tabIndex={0}
                aria-pressed={showNoCode}
                aria-label="先看：这些不用写代码"
                onClick={() => setShowNoCode(true)}
                onKeyDown={(e) => activateOnEnterSpace(e, () => setShowNoCode(true))}
              >
                <BulbOutlined style={{ color: '#f5a623' }} />
                <span>先看：这些不用写代码</span>
              </div>
              <div className="tpl-divider" />
            </>
          )}
          {grouped.map((group) => (
            <div key={group.key} className="tpl-group">
              <div className="tpl-group-head">
                <Tag color={group.color} className="tpl-cat-tag">
                  {group.name}
                </Tag>
                <span className="tpl-group-count">{group.items.length}</span>
              </div>
              {group.items.map((t) => {
                const pick = () => {
                  setActiveId(t.id);
                  setShowNoCode(false);
                };
                return (
                  <div
                    key={t.id}
                    className={'tpl-item' + (!showNoCode && activeId === t.id ? ' active' : '')}
                    role="button"
                    tabIndex={0}
                    aria-pressed={!showNoCode && activeId === t.id}
                    aria-label={`${group.name}｜${t.name}`}
                    onClick={pick}
                    onKeyDown={(e) => activateOnEnterSpace(e, pick)}
                  >
                    <span className="tpl-item-name">{t.name}</span>
                  </div>
                );
              })}
            </div>
          ))}
          {!filtered.length ? <div className="tpl-empty">{isCode ? '没有匹配的片段' : '没有匹配的模板'}</div> : null}
        </aside>

        <main className="tpl-main">
          {showNoCode ? (
            <div>
              <Alert
                type="info"
                showIcon
                icon={<BulbOutlined />}
                message="先确认这件事要不要写代码"
                description="JMeter 的内置组件能覆盖大部分需求。写脚本只在「内置组件做不到」时才必要——脚本会拖慢压测机，而且更难维护。"
                style={{ marginBottom: 14 }}
              />
              <table className="tpl-table">
                <thead>
                  <tr>
                    <th style={{ width: '30%' }}>你想做的事</th>
                    <th style={{ width: '24%' }}>用内置组件</th>
                    <th>怎么加</th>
                  </tr>
                </thead>
                <tbody>
                  {NO_CODE_NEEDED.map((row, i) => (
                    <tr key={i}>
                      <td>{row.need}</td>
                      <td>
                        <Tag color="green">{row.use}</Tag>
                      </td>
                      <td>
                        <div>{row.how}</div>
                        {row.note ? <div className="tpl-note">{row.note}</div> : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : active ? (
            <div>
              <div className="tpl-head">
                <h3>
                  {active.category && CATEGORY_MAP[active.category] ? (
                    <Tag color={CATEGORY_MAP[active.category].color} style={{ marginRight: 8 }}>
                      {CATEGORY_MAP[active.category].name}
                    </Tag>
                  ) : null}
                  {active.name}
                </h3>
                <Space size={8}>
                  {canNative ? (
                    <Button size="small" icon={<ThunderboltOutlined />} onClick={insertNative}>
                      用元件代替
                    </Button>
                  ) : null}
                  {canInsert ? (
                    <Button size="small" icon={<ImportOutlined />} onClick={insert}>
                      {pickLabel}
                    </Button>
                  ) : null}
                  <Button
                    size="small"
                    type="primary"
                    icon={<CopyOutlined />}
                    onClick={() => {
                      // 有占位符 → 打开速填弹窗；没有 → 直接复制
                      if (extractVars(active.code).length) setFillOpen(true);
                      else copy(active.code);
                    }}
                  >
                    {extractVars(active.code).length ? '填写并复制' : '复制代码'}
                  </Button>
                </Space>
              </div>

              <div className="tpl-when">
                <span className="muted">什么时候用</span>
                <div>{active.when}</div>
              </div>

              <div className="tpl-where">
                <span className="muted">{isCode ? '用在哪' : 'JMeter 里怎么加'}</span>
                <div className="mono">{active.where}</div>
              </div>

              <div className="tpl-code-head">
                <span>{isCode ? codeLangOf(active).label : 'Groovy 代码'}</span>
                <span className="muted" style={{ fontSize: 12 }}>
                  注释里标了「↓ 改成你的…」的地方就是要改的
                </span>
              </div>
              {/*
                Groovy 代码：统一走 CodeBlock（语法高亮 + 行号 + 跟随主题的浅底）。
                复制/填变量仍然走右上角那颗「复制代码 / 填写并复制」，所以这里 copyable={false}；
                原来的 .tpl-code 是写死深色底的，切主题时和周围不搭，这次一并收掉。
              */}
              <CodeBlock
                code={active.code}
                lang={isCode ? codeLangOf(active).lang : 'groovy'}
                copyable={false}
                maxHeight={460}
              />

              {active.gotcha ? (
                <Alert
                  type="warning"
                  showIcon
                  icon={<WarningOutlined />}
                  style={{ marginTop: 12 }}
                  message="注意"
                  description={active.gotcha}
                />
              ) : null}
            </div>
          ) : (
            <Empty description={isCode ? '选一个片段' : '选一个模板'} />
          )}
        </main>
      </div>

      {/* 速填弹窗：和 SQL 片段同款（变量表格 + 拼接预览标色） */}
      {active ? (
        <VarFillModal
          open={fillOpen}
          text={active.code}
          title={`填写变量并复制 · ${active.name}`}
          varsRaw={active.vars ? JSON.stringify(active.vars) : ''}
          onClose={() => setFillOpen(false)}
        />
      ) : null}
    </Drawer>
  );
}
