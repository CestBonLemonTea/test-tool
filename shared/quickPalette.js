'use strict';

/**
 * 全局快捷窗（Quick Palette，v1.16.0）的**纯逻辑**：目录构建 / 匹配 / 分组 / 键盘索引。
 *
 * 为什么单独抽出来：
 *   · 组件（src/components/QuickPalette.tsx）只负责画和收键盘，规则全在这里；
 *   · 零 DOM / 零 electron / 零 Node 内建 —— Node 测试直接 require 就能真跑，
 *     不用起浏览器，也不靠「读源码猜行为」。
 *
 * 分组顺序是硬约定：模块 → 记录 → 动作。
 *   · 空查询只出模块（不把所有记录铺出来）；
 *   · 记录每组最多 8 条，多出来的用 `more` 告诉界面「还有 N 条」；
 *   · 每条结果的 `nav` 就是 App 的 Route（见 src/route.ts），组件点选时原样交给 onNavigate。
 */

const { COLLECTIONS, TOOLS, ENV_OPTIONS } = require('./collections.js');

/** 记录分组默认最多显示 8 条（多出来的提示「还有 N 条」） */
const DEFAULT_RECORD_LIMIT = 8;

/** 分组顺序 / 标题（唯一事实源） */
const GROUP_ORDER = ['modules', 'records', 'actions'];
const GROUP_LABELS = { modules: '模块', records: '记录', actions: '动作' };

/**
 * 固定页面（不是集合、也不是 TOOLS 里的工具页，但侧栏有入口）。
 * name / desc 与 Sidebar 的文案对齐；keywords 只是别名，方便换几种说法都能搜到。
 */
const FIXED_PAGES = [
  { key: 'cases', name: '测试用例', desc: '按文件维护的测试用例与执行结果', keywords: '用例 自动化 case cases' },
  { key: 'jmx', name: '压测脚本', desc: 'JMeter 压测脚本的编辑、生成与运行', keywords: 'jmx jmeter 性能 压测 脚本' },
  { key: 'kb', name: '知识库', desc: '沉淀团队知识、规范与排查经验', keywords: '知识 文档 kb 教程' },
  { key: 'notes', name: '测试笔记', desc: '随手记的测试笔记，Markdown 只读索引', keywords: '笔记 记录 markdown notes' },
  { key: 'trash', name: '回收站', desc: '已删除的记录，可还原或彻底删除', keywords: '删除 回收 还原 trash' },
  { key: 'settings', name: '设置', desc: '数据目录、外观、备份与更新', keywords: '偏好 配置 外观 主题 备份 settings' }
];

/**
 * 记录除了标题 / 标签之外，还允许按哪些关键字段搜。
 *
 * 只挑「用户会拿来当名字用」的字段：接口的 method/url/module、站点的 url、SQL 的库名……
 * 不把 body / headers / note 这种长文本放进来 —— 既慢又容易搜出一堆不相关的东西，
 * 而且那些字段里常有密钥类内容，不该出现在搜索匹配面里。
 */
const RECORD_EXTRA_FIELDS = {
  sites: ['url'],
  sqls: ['db'],
  runs: ['scene'],
  apis: ['method', 'url', 'module'],
  pages: ['url', 'project'],
  flows: ['pageName']
};

/** 统一转小写；null / undefined 一律当空串 */
function normalizeText(value) {
  return String(value == null ? '' : value).toLowerCase();
}

/** 拼搜索串：字段之间留空格，避免两个字段首尾粘成一个不存在的词 */
function toHaystack(parts) {
  return normalizeText((parts || []).filter((p) => p != null && p !== '').join(' '));
}

/** 查询拆词：按空白切，全部小写；空查询得到空数组 */
function tokenize(query) {
  const text = normalizeText(query).trim();
  if (!text) return [];
  return text.split(/\s+/).filter(Boolean);
}

/** 多词 = AND：每个词都要在 haystack 里出现（顺序不限） */
function matchesTokens(haystack, tokens) {
  if (!tokens || !tokens.length) return true;
  const h = haystack || '';
  for (let i = 0; i < tokens.length; i++) {
    if (h.indexOf(tokens[i]) < 0) return false;
  }
  return true;
}

/**
 * 模块目录：集合（COLLECTIONS）→ 工具（TOOLS）→ 固定页面（FIXED_PAGES）。
 * 顺序与侧栏的阅读顺序一致（资产在前、工具居中、索引/设置在后）。
 */
function buildModules(collections, tools, pages) {
  const cs = Array.isArray(collections) ? collections : COLLECTIONS;
  const ts = Array.isArray(tools) ? tools : TOOLS;
  const ps = Array.isArray(pages) ? pages : FIXED_PAGES;
  const out = [];

  for (const c of cs) {
    if (!c || !c.key) continue;
    const title = String(c.name || c.key);
    const desc = String(c.desc || '');
    out.push({
      id: 'module:collection:' + c.key,
      group: 'modules',
      kind: 'collection',
      badge: '集合',
      title,
      desc,
      haystack: toHaystack([title, desc, c.key, c.group]),
      nav: { type: 'collection', key: c.key }
    });
  }

  for (const t of ts) {
    if (!t || !t.key) continue;
    const title = String(t.name || t.key);
    const desc = String(t.desc || '');
    out.push({
      id: 'module:tool:' + t.key,
      group: 'modules',
      kind: 'tool',
      badge: '工具',
      title,
      desc,
      haystack: toHaystack([title, desc, t.key, t.group]),
      nav: { type: 'tool', key: t.key }
    });
  }

  for (const p of ps) {
    if (!p || !p.key) continue;
    const title = String(p.name || p.key);
    const desc = String(p.desc || '');
    out.push({
      id: 'module:page:' + p.key,
      group: 'modules',
      kind: 'page',
      badge: '页面',
      title,
      desc,
      haystack: toHaystack([title, desc, p.keywords, p.key]),
      nav: { type: p.key }
    });
  }

  return out;
}

/**
 * 动作：只放「真的做得到、而且有明确出口」的。
 *   · 立即锁定 → 由组件回调父组件的 onLock（App 的 doLock：api.lock() + setLocked(true)）。
 * 「打开设置」不再单列为动作 —— 固定页面里已经有「设置」，重复一条只会让结果变啰嗦。
 */
function buildActions() {
  return [
    {
      id: 'action:lock',
      group: 'actions',
      kind: 'action',
      action: 'lock',
      title: '立即锁定',
      desc: '马上锁屏，回到主窗口需要输入 PIN 才能继续',
      haystack: toHaystack(['立即锁定', '马上锁屏，回到主窗口需要输入 PIN 才能继续', '锁定 锁屏 离开 lock']),
      nav: null
    }
  ];
}

/** 环境值 → 中文短标签（未知值原样返回，空值返回空串） */
function envLabelOf(value) {
  const v = String(value == null ? '' : value);
  if (!v) return '';
  const hit = ENV_OPTIONS.find((o) => o && o.value === v);
  return hit ? String(hit.label) : v;
}

/**
 * 把「按集合分组的原始记录」摊平成可搜索的条目。
 *
 * @param {Record<string, any[]>} recordsByCollection 形如 { sites: [item...], apis: [...] }
 *        （item 是 api.records(key) 回包里的 items 元素：{ id, collection, title, data, tags }）
 * @param {any[]} [collections] 集合定义（默认 COLLECTIONS）
 */
function buildRecordItems(recordsByCollection, collections) {
  const cs = Array.isArray(collections) ? collections : COLLECTIONS;
  const map = recordsByCollection && typeof recordsByCollection === 'object' ? recordsByCollection : {};
  const out = [];
  const seen = {};

  for (const c of cs) {
    if (!c || !c.key) continue;
    const list = Array.isArray(map[c.key]) ? map[c.key] : [];
    const extraFields = RECORD_EXTRA_FIELDS[c.key] || [];
    const collectionName = String(c.name || c.key);

    for (const raw of list) {
      if (!raw || raw.id == null) continue;
      const id = String(raw.id);
      const collectionKey = c.key;
      const data = raw.data && typeof raw.data === 'object' ? raw.data : {};
      const title = String(raw.title || data.name || data.title || '（未命名）');
      const tags = Array.isArray(raw.tags)
        ? raw.tags.map((t) => String(t))
        : raw.tags
          ? [String(raw.tags)]
          : [];
      const extras = [];
      for (const f of extraFields) {
        const v = data[f];
        if (v != null && v !== '') extras.push(String(v));
      }

      const descParts = [collectionName];
      const env = envLabelOf(data.env);
      if (env) descParts.push(env);
      if (collectionKey === 'apis') {
        const method = data.method ? String(data.method).toUpperCase() : '';
        const url = data.url ? String(data.url) : '';
        const line = [method, url].filter(Boolean).join(' ');
        if (line) descParts.push(line);
      }

      const uid = 'record:' + collectionKey + ':' + id;
      if (seen[uid]) continue;
      seen[uid] = true;

      out.push({
        id: uid,
        group: 'records',
        kind: 'record',
        badge: '',
        title,
        desc: descParts.join(' · '),
        collectionKey,
        collectionName,
        recordId: id,
        tags,
        haystack: toHaystack([title, tags.join(' '), extras.join(' ')]),
        /* 记录跳转：集合页 + focus.record —— App 现有的 focus 消费逻辑会打开详情 */
        nav: {
          type: 'collection',
          key: collectionKey,
          focus: { kind: 'record', collection: collectionKey, id }
        }
      });
    }
  }

  return out;
}

/**
 * 搜索 + 分组。纯函数，不改入参。
 *
 * @param {{ query?: string, modules?: any[], records?: any[], actions?: any[], limit?: number }} opts
 * @returns {{ query: string, tokens: string[], empty: boolean, groups: any[], flat: any[], total: number }}
 *   groups: [{ id, label, items, total, more }]  —— total = 命中总数，more = 被截掉没显示的条数
 *   flat:   所有显示出来的条目，按「分组顺序 → 组内顺序」连续排列（键盘 ↑↓ 直接按它走，跳过标题）
 */
function searchPalette(opts) {
  const o = opts || {};
  const query = String(o.query == null ? '' : o.query);
  const tokens = tokenize(query);
  const empty = tokens.length === 0;
  const limit =
    typeof o.limit === 'number' && Number.isFinite(o.limit) && o.limit > 0
      ? Math.floor(o.limit)
      : DEFAULT_RECORD_LIMIT;

  const modules = Array.isArray(o.modules) ? o.modules : [];
  const records = Array.isArray(o.records) ? o.records : [];
  const actions = Array.isArray(o.actions) ? o.actions : [];

  const groups = [];
  const pushGroup = (id, list, cap) => {
    const hits = empty ? list.slice() : list.filter((it) => it && matchesTokens(it.haystack, tokens));
    if (!hits.length) return;
    const shown = cap > 0 ? hits.slice(0, cap) : hits;
    groups.push({
      id,
      label: GROUP_LABELS[id] || id,
      items: shown,
      total: hits.length,
      more: hits.length - shown.length
    });
  };

  /* 模块永远在最前；空查询时只出这一组 */
  pushGroup('modules', modules, 0);
  if (!empty) {
    pushGroup('records', records, limit);
    pushGroup('actions', actions, 0);
  }

  const flat = [];
  for (const g of groups) {
    for (const it of g.items) flat.push(it);
  }

  return { query: normalizeText(query).trim(), tokens, empty, groups, flat, total: flat.length };
}

/**
 * 键盘选择索引（↑↓ 在全部结果里循环移动）。
 *   current 传 -1 / 非法值：向下从 0 开始，向上从最后一条开始；
 *   length 为 0 时恒返回 -1。
 */
function moveIndex(current, delta, length) {
  const n = typeof length === 'number' && Number.isFinite(length) ? Math.floor(length) : 0;
  if (n <= 0) return -1;
  const step = Number(delta) || 0;
  const cur = typeof current === 'number' && Number.isFinite(current) ? Math.floor(current) : -1;
  if (cur < 0) return step >= 0 ? 0 : n - 1;
  return (((cur + step) % n) + n) % n;
}

module.exports = {
  DEFAULT_RECORD_LIMIT,
  GROUP_ORDER,
  GROUP_LABELS,
  FIXED_PAGES,
  RECORD_EXTRA_FIELDS,
  normalizeText,
  tokenize,
  matchesTokens,
  buildModules,
  buildActions,
  buildRecordItems,
  searchPalette,
  moveIndex
};
