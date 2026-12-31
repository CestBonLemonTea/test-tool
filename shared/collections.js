'use strict';

/**
 * 集合定义 —— 主进程与渲染进程共用（唯一事实源）。
 * 新增一个集合 = 在这里加一段 JSON，UI 全自动适配。
 */

/*
 * 两个「策略字段」的取值表不在这里另抄一份：
 *   · 上线结论（runs.verdict）        → shared/verdict.js 的 VERDICTS；
 *   · 外发策略（四个集合的 sharePolicy）→ shared/sharePolicy.js 的 SHARE_POLICIES。
 * 取值和校验必须是同一份，抄两遍就会出现「字段里能选、校验不认」的错位。
 * 两个模块都零依赖，渲染进程可以直接打包。
 */
const { VERDICTS } = require('./verdict.js');
const { SHARE_POLICIES, SHARE_POLICY_HINT, DEFAULT_POLICY } = require('./sharePolicy.js');

const ENV_OPTIONS = [
  { value: 'test', label: '测试', color: 'green' },
  { value: 'staging', label: '预发', color: 'gold' },
  { value: 'prod', label: '生产', color: 'red' },
  { value: 'other', label: '其他', color: 'default' }
];

/** 角色 / 权限：默认留空，靠历史数据和用户自己攒（迁移会把老数据里的文本收进来） */
const ROLE_OPTIONS = [];

/** 标签：默认留空，新增记录时手输的标签会自动加入这里 */
const TAG_OPTIONS = [];

/** 接口模块 / 目录：默认留空，由用户在设置里维护；表单里手输的新模块会自动收进来 */
const MODULE_OPTIONS = [];

/** 页面所属项目：默认留空，同上 */
const PROJECT_OPTIONS = [];

/**
 * 可配置选项集（设置页能增删改）。
 * value 就是存进记录里的值：环境的 value 一旦被记录引用就别改（改的是 label）。
 *
 * kind:
 *   env  —— 选项是 { value, label, color } 对象
 *   text —— 选项就是一个字符串（值即显示名）
 */
const OPTION_SETS = {
  env: { key: 'env', name: '环境', kind: 'env', defaults: ENV_OPTIONS },
  role: { key: 'role', name: '角色 / 权限', kind: 'text', defaults: ROLE_OPTIONS },
  tags: { key: 'tags', name: '标签', kind: 'text', defaults: TAG_OPTIONS },
  module: { key: 'module', name: '接口模块', kind: 'text', defaults: MODULE_OPTIONS },
  project: { key: 'project', name: '页面项目', kind: 'text', defaults: PROJECT_OPTIONS }
};

const METHOD_OPTIONS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((v) => ({
  value: v,
  label: v,
  color: v === 'GET' ? 'green' : v === 'DELETE' ? 'red' : v === 'POST' ? 'blue' : 'purple'
}));

/** 接口完整度：只做灰字提示，不用红色警告（没描述是常态，不是事故） */
const COMPLETENESS_OPTIONS = [
  { value: 'ok', label: '信息齐', color: 'green' },
  { value: 'missing-desc', label: '缺描述', color: 'default' },
  { value: 'missing-example', label: '缺示例', color: 'default' }
];

const SOURCE_OPTIONS = [
  { value: 'manual', label: '手录', color: 'default' },
  { value: 'openapi', label: 'Apifox', color: 'blue' }
];

/**
 * Body 的媒体类型（和 Apifox 的 Body 页签一致）。
 * 只用于展示「这个接口的 body 是什么格式」，不参与解析。
 */
const BODY_TYPE_OPTIONS = [
  { value: 'none', label: 'none', color: 'default' },
  { value: 'form-data', label: 'form-data', color: 'purple' },
  { value: 'x-www-form-urlencoded', label: 'x-www-form-urlencoded', color: 'blue' },
  { value: 'json', label: 'JSON', color: 'cyan' },
  { value: 'xml', label: 'XML', color: 'orange' },
  { value: 'text', label: 'Text', color: 'default' },
  { value: 'binary', label: 'Binary', color: 'default' },
  { value: 'graphql', label: 'GraphQL', color: 'magenta' },
  { value: 'msgpack', label: 'msgpack', color: 'default' }
];

/**
 * 测试执行：一次跑批 = 一条记录（接口测试 / UI 测试 / 压测）。
 *
 * ui 是 v0.50.x 补的第三档（P1-2「账本口径」）：
 *   以前 Allure 报告归档一律硬编码成 api，UI 自动化（Playwright / Selenium）跑出来的
 *   报告也记成「接口测试」，账本口径就是错的。
 *
 * 加一个值要同步对齐**三处**（这次一次性做了）：
 *   1. 本表（下拉 + 列表筛选都读它，filterField = 'kind'）；
 *   2. 字段裁剪：passCount / failCount 用 onlyFor.alsoKinds 让 api、ui 共用一套；
 *   3. 关联报告筛选：capabilities.linkedReport.when 里 api / ui 都能回报告分析页
 *      （只有压测 perf 的 reportDir 指向 jmeter 报告，解析不了）。
 */
const RUN_KIND_OPTIONS = [
  { value: 'api', label: '接口测试', color: 'blue' },
  { value: 'ui', label: 'UI 测试', color: 'cyan' },
  { value: 'perf', label: '压测', color: 'purple' }
];

/** 结果用「正常 / 异常」而不是「通过 / 失败」：压测说「达标」更自然，两边都能用同一套词 */
const RUN_RESULT_OPTIONS = [
  { value: 'ok', label: '正常', color: 'green' },
  { value: 'bad', label: '异常', color: 'red' },
  { value: 'unknown', label: '未判定', color: 'default' }
];

const COLLECTIONS = [
  {
    key: 'sites',
    name: '网站管理',
    group: '资产',
    icon: 'GlobalOutlined',
    desc: '站点地址与账号，点开就能用',
    titleField: 'name',
    titlePlaceholder: '如：资产管理系统-管理后台',
    // 环境标签（单选改版）不再单独占一列：它跟在首列名称前面显示。
    // filterField 仍保留 'env'，右栏「环境」筛选照旧可用。
    listFields: ['accounts'],
    filterField: 'env',
    noFavorite: true,
    openField: 'url',
    actions: ['open'],
    /**
     * 能力描述（纯数据，主进程不读）。
     * 页面只读这里，不再按 key 写 if/else —— 加第 6 个集合时只改本文件。
     */
    capabilities: {
    /** 保存后刷新环境条：地址改名/改 URL 后，侧栏环境卡要跟着变 */
    envRefreshOnSave: true,
    /** baseUrl 字段旁给『跟随当前环境』提示（详情 + 表单共用） */
    envUrlHint: true,
    /** 新建时预填 { asEnv: false }：网站默认不当环境入口（v0.92.3 从 conf.key 判定升格） */
    formPrefillAsEnv: false,
      open: 'url',
      copyKinds: ['accounts'],
      sync: null,
      showRunLog: false,
      favorite: false,
      headerActions: ['importData', 'importTemplate', 'exportData', 'refresh'],
      titleWidthPct: 32
    },
    fields: [
      { key: 'name', label: '名称', type: 'text', required: true, placeholder: '如：资产管理系统-管理后台' },
      { key: 'url', label: '地址', type: 'url', placeholder: 'https://test.example.com/admin' },
      /**
       * 根地址（v0.81.0）：这套环境的**接口根**。
       *
       * 和上面的 url 是两回事，别合并：
       *   · url      = 人点开就能进的后台地址（可能带 /admin 这类入口路径）；
       *   · baseUrl  = 接口的地址前缀，接口记录只存路径，完整地址 = baseUrl + 路径。
       * 两者经常一样，但也经常不一样（后台在 /admin，接口在 /api），所以保留两个字段。
       */
      {
        key: 'baseUrl',
        label: '根地址',
        type: 'url',
        placeholder: 'https://test.example.com（完整地址 = 根地址 + 接口路径，如 https://test.example.com/api/refund）'
      },
      // 一个站点只属于一个环境：从多选收敛为单选，旧数组由迁移 v13 取第一个值。
      { key: 'env', label: '环境', type: 'select', optionsKey: 'env', default: 'test' },
      // 账号列表：一个站点可以有多个账号（管理员 / 普通用户 / 只读…）
      // 密码是嵌套字段，靠 secretPaths 声明加密
      {
        key: 'accounts',
        label: '账号列表',
        type: 'accounts',
        secretPaths: ['accounts[].password'],
        placeholder: '一个站点可以有多个账号'
      },
      /**
       * 环境变量（v0.81.0）：这套环境下的 KEY=VALUE 集合（token、租户号…）。
       * 值标了 secret 的会在界面上打码，靠 secretPaths 声明加密（同 accounts 的写法）。
       * 存储形状见 src/features/env/siteFields.tsx（数组 / 字符串都认，写回保持原形状）。
       */
      {
        key: 'variables',
        label: '环境变量',
        type: 'envvars',
        secretPaths: ['variables[].value'],
        placeholder: 'KEY=VALUE，一行一条；标了密钥的会加密保存'
      },
      { key: 'note', label: '备注', type: 'textarea', placeholder: '入口路径、注意事项…' },
      {
        key: 'sharePolicy',
        label: '外发策略',
        type: 'select',
        options: SHARE_POLICIES,
        default: DEFAULT_POLICY,
        hint: SHARE_POLICY_HINT
      }
    ]
  },
  {
    key: 'sqls',
    name: 'SQL 片段',
    group: '资产',
    icon: 'ConsoleSqlOutlined',
    desc: '常用 SQL 模板，填变量后复制',
    titleField: 'name',
    titlePlaceholder: '如：按订单号查退款流水',
    listFields: ['db'],
    actions: ['sql'],
    capabilities: {
    /** 哪个字段用 SQL 编辑器渲染（null / 缺省 = 没有） */
    sqlEditorField: 'sql',
      open: null,
      copyKinds: ['sql'],
      sync: null,
      showRunLog: false,
      favorite: true,
      headerActions: ['importData', 'importTemplate', 'exportData', 'refresh'],
      titleWidthPct: 50
    },
    fields: [
      { key: 'name', label: '名称', type: 'text', required: true, placeholder: '如：按订单号查退款流水' },
      { key: 'db', label: '库 / 环境', type: 'text', placeholder: '如：test_order' },
      // exportMask（P2-6）：SQL 里写死的密码 / 手机号（`password='TopSecret'`）不该原样导出
      { key: 'sql', label: 'SQL', type: 'code', required: true, rows: 10, exportMask: true, placeholder: 'select * from t_refund where order_no = {{orderNo}}' },
      { key: 'vars', label: '变量说明', type: 'vars', exportMask: true, placeholder: '在 SQL 里写 {{orderNo}}，这里填说明' },
      { key: 'note', label: '备注', type: 'textarea', placeholder: '索引、坑点…' },
      {
        key: 'sharePolicy',
        label: '外发策略',
        type: 'select',
        options: SHARE_POLICIES,
        default: DEFAULT_POLICY,
        hint: SHARE_POLICY_HINT
      }
    ]
  },
  {
    key: 'runs',
    name: '测试执行',
    group: '资产',
    icon: 'ThunderboltOutlined',
    desc: '测试 / 压测跑一次，记一笔结果',
    titleField: 'name',
    titlePlaceholder: '如：下单链路 10 并发 1 分钟',
    listFields: ['apiRef', 'kind', 'result', 'ranAt'],
    filterField: 'kind',
    noFavorite: true,
    capabilities: {
    /** 详情里显示"执行摘要"（结果 / 耗时 / 失败用例数） */
    runSummary: true,
      open: null,
      copyKinds: ['text'],
      sync: null,
      showRunLog: false,
      favorite: false,
      headerActions: ['importReport', 'importData', 'importTemplate', 'exportData', 'refresh'],
      titleWidthPct: 50,
      /**
       * 「关联报告」锚点（v0.46.1，v0.50.x 扩到 api + ui）。
       *
       * 有值 = 这条执行能在「报告分析」页重新打开那份报告：
       *   Allure 报告 → 归档时写 reportDir（allure:archive），kind 是 api 或 ui
       *   jtl 压测报告 → 导入时也写 reportDir，但目录里是 JMeter 的报告，
       *                  报告分析页解析不了 → 用 when 把 perf 排除掉
       * 存的是**字段名**而不是布尔值：页面拿它去 data 里取值，不认识集合 key。
       * equals 支持数组（多值），见 src/features/collections/capabilities.ts。
       */
      linkedReport: { field: 'reportDir', when: { field: 'kind', equals: ['api', 'ui'] } }
    },
    /**
     * 页面布局（v0.80）。缺省 = 通用集合页的老样子：列表 + 点行弹抽屉。
     * 'split' = 左列表 / 右常驻详情，点一行只换右边内容。
     *
     * 为什么放成集合配置而不是页面里写 if (key === 'runs')：
     * CollectionPage 是十几个集合共用的框架，把「runs 特殊」写进框架里，
     * 下次哪个集合想要分栏就得再改框架；写成开关，谁要谁加一行。
     * 详情里要不要插报告摘要、列表行要不要显示指标，同理。
     *
     * v1.2.0：`layout: 'split'` 已取消（原来只有「测试执行」一个集合在用）。
     * 起因：v1.1.0 把「查看详情」从右栏改成居中窗口之后，右栏里只剩一张筛选卡，
     * 列表却被挤成整宽的三分之二 —— 筛选跑到侧边、表格变窄，跟其它资产页不一致。
     * 现在所有集合都走同一条路：筛选是表格上方一条通栏折叠条，详情是居中窗口。
     * 框架里那套 split 分支暂时留着（已成为死代码），下一轮清理时一并删掉。
     */
    /**
     * 详情窗口的分区（v1.1.0）：把「查看详情」从侧边栏换成居中窗口后，
     * 字段不再一条条平铺，而是按语义归组、给标题，扫读更顺。
     *
     * 顺序即展示顺序；没被点名、又确实要显示的字段（未来加了字段忘了配）
     * 会归进末尾的「其它」分区兜底，不丢字段。
     * 「更新于」由 RecordDetail 单独收进元信息区，这里不用列。
     */
    detailSections: [
      { title: '基本信息', keys: ['name', 'kind', 'result', 'ranAt', 'apiRef', 'env', 'scene', 'report'] },
      { title: '执行指标', keys: ['perfMetrics'] },
      { title: '结论', keys: ['reportDir', 'conditions', 'conclusion', 'sharePolicy'] }
    ],
    /**
     * 顶部聚合条：'runs' = 近 7 天次数 / 功能通过率 / 采样错误率 / 功能失败最多 /
     * 压测错误最多 / 最慢 P95。
     * 注意（v0.80 修）：功能（条用例）和压测（个采样）是两套量纲，分两组显示、绝不跨组相加
     * —— 400 个采样能把 3 条失败用例稀释成 0.7%，那种百分数谁看了都误解。
     * 值就是这个集合独有的统计口径名，页面只认这几个字符串，
     * 不认识的集合什么都不画 —— 不用在框架里判断「这条是不是测试执行」。
     */
    statsBar: 'runs',
    /** 详情页内嵌的报告摘要：目录字段 / 类型字段 / 哪几类走 allure、哪几类走 jmeter */
    reportSummary: {
      dirField: 'reportDir',
      kindField: 'kind',
      allureKinds: ['api', 'ui'],
      jmeterKinds: ['perf']
    },
    /**
     * 列表行内指标：按 kind 取一组字段拼成「通过 39 / 失败 3」。
     * 只描述取哪些字段，怎么画由 CollectionPage 统一做——别的集合加一份配置就能复用。
     */
    rowMetrics: [
      {
        when: { field: 'kind', equals: ['api', 'ui'] },
        items: [
          { label: '通过', field: 'passCount', tone: 'ok' },
          { label: '失败', field: 'failCount', tone: 'bad' }
        ]
      },
      {
        when: { field: 'kind', equals: ['perf'] },
        items: [
          /**
           * 待定（v0.80）：'TPS' 和下面的「并发」最终叫什么，要等主进程那一路把口径写完
           * （TPS 是「每秒事务数」还是「每秒请求数」、并发是「线程数」还是「最高并发请求」）。
           * 现在只改展示位置和说明方式，取值逻辑一行不动，免得两路改动互相打架。
           */
          { label: 'TPS', field: 'tps', digits: 1 },
          { label: '错误率', field: 'errRate', suffix: '%', tone: 'bad' }
        ]
      }
    ],
    fields: [
      { key: 'name', label: '标题', type: 'text', required: true, placeholder: '如：下单链路 10 并发 1 分钟' },
      {
        key: 'kind',
        label: '类型',
        type: 'select',
        options: RUN_KIND_OPTIONS,
        default: 'api',
        // 选哪一类，下面的字段就跟哪一类走
        hint: '接口测试 / UI 测试只填通过、失败数；压测填并发、时长和耗时'
      },
      { key: 'result', label: '结果', type: 'select', options: RUN_RESULT_OPTIONS, default: 'unknown' },
      /**
       * 上线结论（v0.83）：result 说的是「这次跑得怎么样」，这里说的是「所以能不能发」。
       * 两件事分开记：异常 3 条也可能可上线，正常也可能因为口径变化不能上线。
       * 不设 default —— 没写就是「未判定」，详情里不画 Tag（见 shared/verdict.js）。
       * hideInDetail：详情里这行由 RecordDetail 自己画成带色的 Tag（放在「结论」上方），
       * 不交给通用 select 渲染（那里只会出一颗 default 灰色的 Tag）。
       */
      {
        key: 'verdict',
        label: '上线结论',
        type: 'select',
        options: VERDICTS,
        hideInDetail: true,
        hint: '可上线 / 有条件上线 / 不能上线；后两种必须写清「上线条件」'
      },
      { key: 'ranAt', label: '执行时间', type: 'datetime' },
      { key: 'apiRef', label: '关联接口', type: 'link', linkTo: 'apis', placeholder: '从「接口记录」里选，接口详情里就能看到这次执行' },
      { key: 'env', label: '环境', type: 'select', options: ENV_OPTIONS, optionsKey: 'env', default: 'test' },
      { key: 'scene', label: '场景 / 脚本', type: 'scene', placeholder: 'Apifox 测试场景名，或从下拉选已导入的 jmx' },
      { key: 'report', label: '报告链接', type: 'url', placeholder: 'Apifox 跑完的报告地址（选填）' },
      // ---- 接口测试 / UI 测试（同一套统计口径：都看通过条数和失败条数）----
      { key: 'passCount', label: '通过', type: 'number', onlyFor: { kind: 'api', alsoKinds: ['ui'] }, hideInDetail: true, placeholder: '通过多少条' },
      { key: 'failCount', label: '失败', type: 'number', onlyFor: { kind: 'api', alsoKinds: ['ui'] }, hideInDetail: true, placeholder: '挂了哪些，写结论里' },
      // ---- 压测 ----
      { key: 'concurrency', label: '并发', type: 'number', onlyFor: { kind: 'perf' }, hideInDetail: true, placeholder: '虚拟用户数' },
      { key: 'duration', label: '时长', type: 'text', onlyFor: { kind: 'perf' }, hideInDetail: true, placeholder: '如：60s / 5m' },
      { key: 'tps', label: 'TPS / 吞吐', type: 'number', onlyFor: { kind: 'perf' }, hideInDetail: true, placeholder: '每秒请求数' },
      { key: 'p90', label: 'P90 (ms)', type: 'number', onlyFor: { kind: 'perf' }, hideInDetail: true, placeholder: '90% 请求的响应时间' },
      { key: 'p95', label: 'P95 (ms)', type: 'number', onlyFor: { kind: 'perf' }, hideInDetail: true, placeholder: '95% 请求的响应时间' },
      { key: 'p99', label: 'P99 (ms)', type: 'number', onlyFor: { kind: 'perf' }, hideInDetail: true, placeholder: '99% 请求的响应时间' },
      { key: 'errRate', label: '错误率 (%)', type: 'number', onlyFor: { kind: 'perf' }, hideInDetail: true, placeholder: '如：0.2' },
      { key: 'samples', label: '样本数', type: 'number', onlyFor: { kind: 'perf' }, hideInDetail: true, placeholder: '总请求数（导入报告自动填）' },
      // 报告目录：接口测试（Allure 归档）和压测（jtl 导入）都会写，是「关联报告」的锚点。
      // 不再用 onlyFor 限成压测专用 —— 否则接口测试那条执行永远看不到自己的报告目录。
      {
        key: 'reportDir',
        label: '报告目录',
        type: 'text',
        formHidden: true,
        // 没归档过的执行不显示这一行（否则每条都挂一条空行）
        hideEmpty: true,
        formHiddenReason: '导入压测报告 / 归档 Allure 报告时自动写入，表单里不给改'
      },
      // 压测指标汇总（详情页渲染成表格，字段本身不单独展示）
      { key: 'perfMetrics', label: '压测指标', type: 'metrics', onlyFor: { kind: 'perf' }, formHidden: true, hideEmpty: true, formHiddenReason: '详情页渲染成指标表格，表单里不给改' },
      /**
       * 上线条件 / 遗留问题（v0.83）：选「有条件上线」或「不能上线」时的必填项。
       * 必填不是靠 required 兜的 —— 「可上线」时它本来就该空着；
       * 真正拦在保存那一步：RecordForm 保存前调 shared/verdict.js 的 validateVerdict。
       */
      {
        key: 'conditions',
        label: '上线条件 / 遗留问题',
        type: 'textarea',
        hint: '选「有条件上线」或「不能上线」时必填：遗留问题、风险、跟进人；口头说一声不算过'
      },
      { key: 'conclusion', label: '结论', type: 'textarea', placeholder: '达标没达标、瓶颈在哪、要不要跟进' },
      {
        key: 'sharePolicy',
        label: '外发策略',
        type: 'select',
        options: SHARE_POLICIES,
        default: DEFAULT_POLICY,
        hint: SHARE_POLICY_HINT
      }
    ]
  },
  {
    key: 'apis',
    name: '接口记录',
    group: '资产',
    icon: 'ApiOutlined',
    desc: '接口清单，一键复制成 cURL',
    titleField: 'name',
    titlePlaceholder: '如：创建退款单',
    /*
     * v0.81.3：不再单独出「方法」列 —— 名称格里已经有方法徽标（apiCellMeta），
     * 两处说同一件事白占一列宽度。url 列由 features/env/listColumns 的「完整地址」接管
     * （它要跟当前环境联动，算不出来，塞不进字段定义）。
     */
    listFields: [],
    actions: ['curl'],
    sync: 'openapi',
    capabilities: {
    /** 详情里把响应示例按 JSON 预览（而不是原始文本） */
    respExamplePreview: true,
      open: null,
      copyKinds: ['curl', 'text'],
      sync: 'openapi',
      showRunLog: true,
      favorite: true,
      // impact = 「上次同步变更」入口，只有真的读到变更才显示
      headerActions: ['importCurl', 'syncOpenApi', 'importData', 'importTemplate', 'exportData', 'refresh', 'impact'],
      titleWidthPct: 50
    },
    fields: [
      { key: 'name', label: '名称', type: 'text', required: true, placeholder: '如：创建退款单' },
      { key: 'method', label: '方法', type: 'select', options: METHOD_OPTIONS, default: 'POST' },
      /**
       * 路径或完整地址（v0.81.0 两种都合法）：
       *   · `/api/refund`                  → 推荐写法，完整地址 = 当前环境根地址 + 路径，
       *                                     换环境只换「当前环境」，接口记录一条就够；
       *   · `https://x.com/api/refund`     → 老记录 / 外部接口，原样使用，不吃环境。
       * 身份判定（shared/apiIdentity.js）取的是 pathname，两种写法都能判对。
       */
      { key: 'url', label: '路径或完整地址', type: 'url', required: true, placeholder: '/api/refund' },
      // 绑定环境（v0.81.0）：留空 = 跟随右上角「当前环境」。
      // 填了就是「这条接口固定在这套环境上」，切全局环境不该改它的地址。
      {
        key: 'siteId',
        label: '绑定环境',
        type: 'link',
        linkTo: 'sites',
        placeholder: '留空 = 跟随当前环境'
      },
      // 模块 / 目录：Apifox 同步会写，用户也可以自己选或直接输入新名字（选项集 module）
      {
        key: 'module',
        label: '模块 / 目录',
        type: 'selectOrCreate',
        optionsKey: 'module',
        placeholder: '选一个模块，或直接输入新模块名'
      },
      // ---- 以下为同步镜像字段：详情里只读展示，编辑表单里不出现（formHidden） ----
      // 每个 formHidden 都写明原因（formHiddenReason）：没有原因的 formHidden 会被
      // scripts/test-module-field.cjs 的「详情/表单一致性」检查拦下来 —— 用户报的 bug 正是这个
      { key: 'summary', label: '接口描述', type: 'textarea', formHidden: true, formHiddenReason: '同步镜像：Apifox 自动写入，表单里不给改' },
      // exportMask：同步镜像里也可能带示例值（token / 手机号），普通导出时按内容脱敏（P2-6）
      { key: 'params', label: '参数摘要', type: 'code', rows: 4, formHidden: true, exportMask: true, formHiddenReason: '同步镜像：Apifox 自动写入，表单里不给改' },
      // 参数的结构化快照：只给「变更 diff」用，界面上不出现
      { key: 'paramSpec', label: '参数快照', type: 'code', formHidden: true, hideInDetail: true },
      { key: 'paramTable', label: '参数', type: 'code', formHidden: true, exportMask: true, formHiddenReason: '同步镜像：Apifox 自动写入，表单里不给改' },
      { key: 'reqSchema', label: '请求 Schema', type: 'code', rows: 8, formHidden: true, formHiddenReason: '同步镜像：Apifox 自动写入，表单里不给改' },
      { key: 'respSchema', label: '响应 Schema', type: 'code', rows: 8, formHidden: true, formHiddenReason: '同步镜像：Apifox 自动写入，表单里不给改' },
      // exportMask：响应示例里经常是**真实**回包（带 token / 手机号），普通导出时按内容脱敏
      { key: 'respExample', label: '响应示例', type: 'code', rows: 8, formHidden: true, exportMask: true, formHiddenReason: '同步镜像：Apifox 自动写入，表单里不给改' },
      { key: 'completeness', label: '完整度', type: 'select', options: COMPLETENESS_OPTIONS, formHidden: true, formHiddenReason: '按导入内容自动判定，表单里不给改' },
      { key: 'source', label: '来源', type: 'select', options: SOURCE_OPTIONS, default: 'manual', formHidden: true, formHiddenReason: '导入 / 同步时自动标记，表单里不给改' },
      { key: 'syncedAt', label: '同步于', type: 'datetime', formHidden: true, formHiddenReason: '同步时自动记录时间，表单里不给改' },
      // 上次同步的变更（只有真变过才有这行，空了整行不显示）
      { key: 'lastChange', label: '上次同步变更', type: 'change', formHidden: true, hideEmpty: true, formHiddenReason: '同步时自动生成的 diff，表单里不给改' },
      // ---- 以下是你自己的，同步永不覆盖 ----
      { key: 'myNote', label: '我的备注', type: 'textarea', placeholder: '能不能测、坑在哪、要哪个账号 —— 这些 Apifox 里没有' },
      // exportMask（P2-6）：Headers 就是 `Authorization: Basic xxx` / `Cookie:` 的家，普通导出要脱敏
      { key: 'headers', label: 'Headers', type: 'code', rows: 5, exportMask: true, placeholder: 'Content-Type: application/json\nAuthorization: Bearer {{token}}' },
      // exportMask（P2-6）：Body 里常见 `{"token":"abc"}` / 表单里的 `password=`
      { key: 'body', label: 'Body', type: 'code', rows: 8, exportMask: true, placeholder: '{"orderNo": "{{orderNo}}"}' },
      // body 的媒体类型（和 Apifox 的 Body 页签一致）
      { key: 'bodyType', label: 'Body 类型', type: 'select', options: BODY_TYPE_OPTIONS, formHidden: true, formHiddenReason: '导入 / 同步时自动判定，表单里不给改' },
      { key: 'note', label: '其他备注', type: 'textarea', placeholder: '前置条件、返回字段…' },
      {
        key: 'sharePolicy',
        label: '外发策略',
        type: 'select',
        options: SHARE_POLICIES,
        default: DEFAULT_POLICY,
        hint: SHARE_POLICY_HINT
      }
    ]
  }
  // 测试笔记已改成 md 只读索引（见 electron/notes.js + src/pages/NotesPage.tsx），
  // 不再作为数据库集合存在。旧的 notes 记录如果出现在备份 JSON 里，导入时会被跳过。
,
  /**
   * 页面元素（Playwright Page Object 生成用）。
   *
   * 规划要求「在平台里可视化维护页面元素名称和定位器，一键生成 POM」。
   * 元素存在 elements 字段（JSON 数组：[{name, selector, desc}]）。
   */
  {
    key: 'pages',
    name: '页面元素',
    group: '资产',
    icon: 'LayoutOutlined',
    desc: '页面元素定位器，一键生成脚本',
    titleField: 'name',
    titlePlaceholder: '如：登录页',
    listFields: ['url', 'project'],
    noFavorite: true,
    capabilities: {
      open: null,
      copyKinds: ['text'],
      sync: null,
      showRunLog: false,
      favorite: false,
      headerActions: ['importData', 'importTemplate', 'exportData', 'refresh'],
      titleWidthPct: 50
    },
    fields: [
      {
        key: 'name',
        label: '页面名',
        type: 'text',
        required: true,
        placeholder: '如：登录页'
      },
      {
        key: 'url',
        label: '页面地址',
        type: 'text',
        required: true,
        /**
         * v0.57：以前 label 叫「页面路径」、placeholder 只写 `/login`，
         * 让人以为填相对路径就行——但「实时校验」拿它当起始地址起浏览器，必须是**带协议的完整地址**。
         * 这里直接示范完整写法，并把「相对路径不行」写进占位符。
         */
        placeholder: 'https://www.example.com/login（完整地址；/login 这种相对路径不行）'
      },
      {
        key: 'project',
        label: '所属项目',
        type: 'selectOrCreate',
        optionsKey: 'project',
        placeholder: '选一个项目，或直接输入新项目名（可留空）'
      },
      {
        key: 'elements',
        label: '元素定位器',
        type: 'elements',
        placeholder: '每个元素一行：名称 + 定位器 + 说明'
      },
      {
        key: 'note',
        label: '备注',
        type: 'textarea',
        placeholder: '可选'
      }
    ]
  },
  /**
   * 流程模板（积木区保存的流程）。
   *
   * 用户原话：「积木库功能缺保存按钮」—— 拼好的步骤只能当场复制走，关掉就没了。
   * 这里存的是**结构化步骤 + POM 配置**，读写都在积木区
   * （src/components/ui-bricks/BricksPanel.tsx），集合页只负责列出来给人看：
   *   steps 是 JSON 字符串 [{actionId, params, elementMode, elementSelector}]，
   *   载入时按当前页面元素重新生成定位器，所以元素改了流程不会跟着烂。
   *
   * 表单里只留「流程名 / 备注」：其余字段是积木区自动写的快照，手改会把
   * 步骤和 POM 配置写乱。每个 formHidden 都写明 formHiddenReason，
   * 否则 scripts/test-module-field.cjs 的「详情/表单一致性」检查会红
   * （详情看得见、表单里没有，正是 v0.46 修的那个 bug）。
   * 注意：真正让表单不渲染的是 `formHidden`（RecordForm 按它过滤），
   * `hideInForm` 只是「这个字段归 UI 管、不该手填」的声明，两个都要写。
   */
  {
    key: 'flows',
    name: '流程模板',
    group: '资产',
    // 图标沿用 src/icons.tsx 已有的映射（ProfileOutlined = 一页流程卡片），不新增图标资源
    icon: 'ProfileOutlined',
    desc: '把常用步骤存成模板，下次载入',
    titleField: 'name',
    titlePlaceholder: '如：登录页流程-1125',
    listFields: ['pageName'],
    noFavorite: true,
    capabilities: {
    /** 详情里显示"流程步骤"视图（把步骤数组画成有序列表） */
    flowDetail: true,
      open: null,
      copyKinds: ['text'],
      sync: null,
      showRunLog: false,
      favorite: false,
      // 导入 / 导出 / 刷新都有；流程模板没有外部同步源
      headerActions: ['importData', 'importTemplate', 'exportData', 'refresh'],
      titleWidthPct: 50
    },
    fields: [
      {
        key: 'name',
        label: '流程名',
        type: 'text',
        required: true,
        placeholder: '如：登录页流程-1125',
        /*
         * v0.82.5：手动新建只能填名字 —— 用户以为是「字段少了 / 坏了」，
         * 其实是下面 9 个字段都由积木区写快照。在最早的输入框下面说清楚，
         * 别让人建出一条空模板回去猜。
         */
        hint: '这里建的只是空壳：步骤、页面、POM 配置要回「代码生成 → 积木」拼好步骤再点「保存为流程模板」'
      },
      /**
       * 流程类型：ui（页面动作积木）/ api（接口流程积木）。
       *
       * 两种积木共用 flows 集合，靠这个字段把「载入流程」下拉分成两拨 ——
       * UI 积木只列 ui、接口积木只列 api。**老记录没有这个字段，一律当 ui**
       * （v0.49 之前只有 UI 积木，兜底规则见 apiBrickHelpers.flowKindOf 和 CodegenPage.flowIsApiKind）。
       */
      {
        key: 'kind',
        label: '流程类型',
        type: 'text',
        hideInForm: true,
        formHidden: true,
        formHiddenReason: '由积木区自动写入（ui/api）'
      },
      {
        key: 'baseUrl',
        label: 'BaseUrl',
        type: 'text',
        hideInForm: true,
        formHidden: true,
        formHiddenReason: '接口流程由积木区自动写入，生成时拼在 path 前'
      },
      {
        key: 'testName',
        label: '测试方法名',
        type: 'text',
        hideInForm: true,
        formHidden: true,
        formHiddenReason: '接口流程由积木区自动写入，留空按 test_flow 兜底'
      },
      {
        key: 'pageId',
        label: '关联页面',
        type: 'text',
        hideInForm: true,
        formHidden: true,
        formHiddenReason: '由积木区自动写入，选页面元素即可'
      },
      {
        key: 'pageName',
        label: '页面',
        type: 'text',
        hideInForm: true,
        formHidden: true,
        formHiddenReason: '同上，只读快照'
      },
      {
        key: 'steps',
        label: '步骤',
        type: 'textarea',
        hideInForm: true,
        formHidden: true,
        formHiddenReason: '结构化数据，由积木区管理'
      },
      {
        key: 'pomMode',
        label: 'POM 模式',
        type: 'text',
        hideInForm: true,
        formHidden: true,
        formHiddenReason: '由积木区管理'
      },
      {
        key: 'pomClass',
        label: 'POM 类名',
        type: 'text',
        hideInForm: true,
        formHidden: true,
        formHiddenReason: '由积木区管理'
      },
      {
        key: 'pomVar',
        label: 'POM 变量名',
        type: 'text',
        hideInForm: true,
        formHidden: true,
        formHiddenReason: '由积木区管理'
      },
      { key: 'note', label: '备注', type: 'textarea', placeholder: '这个流程测什么、前置条件…（选填）' }
    ]
  },
  /**
   * 缺陷记录（v1.16.0，批 C）。
   *
   * 单人测试、单人使用的缺陷台账：没有负责人 / 指派人 / 流转，只记录「发现了什么、修没修、怎么复现」。
   * 核心理念是**标题 + 严重级就能存**，其余字段随时回来补：
   *   · name 必填；severity / status 都有 default（新建时 RecordForm 会灌默认值）；
   *   · siteId / apiRef / runRef 是三条 link，列表里靠 linkMap 解析成可读名字；
   *   · steps 是 v1.16.0 新增的字段类型（值形状 Array<{step, expect}>），表单里用 StepsTableEditor，
   *     只读详情由 RecordDetail 按 type === 'steps' 渲染；
   *   · 其它字段和别的集合一样，自动进导入模板 / JSON 导出。
   *
   * 列表列：严重级 / 状态 / 发现环境 / 关联接口 / 发现日期 —— CollectionPage 的 renderListField
   * 本来就支持 select（Tag）、link（linkMap 可读名）、date（YYYY-MM-DD 文本），不用为 bugs 特判列渲染。
   * 右栏筛选用 status（最常切的维度：还有哪些没修完）。
   */
  {
    key: 'bugs',
    name: '缺陷记录',
    group: '资产',
    icon: 'BugOutlined',
    desc: '记缺陷、追修复，标题加严重级就能存',
    titleField: 'name',
    titlePlaceholder: '如：订单详情接口 amount 从数字变字符串',
    listFields: ['severity', 'status', 'siteId', 'apiRef', 'foundAt'],
    filterField: 'status',
    actions: [],
    capabilities: {
      open: null,
      copyKinds: ['text'],
      sync: null,
      showRunLog: false,
      // 缺陷值得钉在工具条「收藏」里（同 sqls / apis）
      favorite: true,
      // 全量 JSON 备份仍走「导出」；「导出清单」是 bugs 专属的页头按钮，不走这张表
      headerActions: ['importData', 'importTemplate', 'exportData', 'refresh'],
      titleWidthPct: 36
    },
    fields: [
      { key: 'name', label: '标题', type: 'text', required: true, placeholder: '如：订单详情接口 amount 从数字变字符串' },
      /**
       * 严重级 5 档，顺序即下拉顺序（从重到轻）。value 就是落库的中文标签 ——
       * 导出（shared/bugExport.js）按这 5 个值映射 Jira Priority，别单独改名。
       */
      {
        key: 'severity',
        label: '严重级',
        type: 'select',
        options: [
          { value: '致命', label: '致命', color: 'red' },
          { value: '严重', label: '严重', color: 'volcano' },
          { value: '一般', label: '一般', color: 'gold' },
          { value: '轻微', label: '轻微', color: 'cyan' },
          { value: '建议', label: '建议', color: 'default' }
        ],
        default: '一般'
      },
      /** 状态 5 档：已关闭 / 不修 算「已关闭」（导出默认只导未关闭） */
      {
        key: 'status',
        label: '状态',
        type: 'select',
        options: [
          { value: '待处理', label: '待处理', color: 'gold' },
          { value: '处理中', label: '处理中', color: 'blue' },
          { value: '已修待验', label: '已修待验', color: 'purple' },
          { value: '已关闭', label: '已关闭', color: 'green' },
          { value: '不修', label: '不修', color: 'default' }
        ],
        default: '待处理'
      },
      { key: 'siteId', label: '发现环境', type: 'link', linkTo: 'sites', placeholder: '从「网站管理」里选，可留空' },
      { key: 'apiRef', label: '关联接口', type: 'link', linkTo: 'apis', placeholder: '从「接口记录」里选，可留空' },
      { key: 'runRef', label: '关联执行', type: 'link', linkTo: 'runs', placeholder: '从「测试执行」里选，可留空' },
      { key: 'caseRef', label: '关联用例', type: 'text', placeholder: 'TC 编号或用例名，可留空' },
      // defaultToday：新建时由 RecordForm 灌「今天」（YYYY-MM-DD），见 RecordForm 的初始化循环
      { key: 'foundAt', label: '发现日期', type: 'date', defaultToday: true },
      { key: 'fixedIn', label: '修复版本', type: 'text', placeholder: '如：v1.16.1（还没修可留空）' },
      /**
       * 复现步骤与预期：新字段类型 steps，值形状 Array<{step, expect}>。
       * label 就写「复现步骤与预期」—— 不加括注、表格下方不挂说明（用户明确要求）。
       */
      { key: 'steps', label: '复现步骤与预期', type: 'steps' },
      { key: 'note', label: '备注', type: 'textarea', placeholder: '其它想记的…' }
    ]
  },
  /**
   * 数据池（v1.18.0）：存好的测试数据集 —— 「测试数据」页多字段组合生成的结果，
   * 以前关掉页面就没了；现在能起名存下来，回头载入回多字段模式、复制 CSV，进备份。
   *
   * 存法：columns / rows 是 JSON **字符串**（列名数组 / 二维字符串数组），
   * 和 accounts / elements / steps 同一套路；真正读写它们的是 shared/dataPool.js
   * （编码 / 解码 / CSV 纯函数）和 DataTool 页的数据池卡片。
   *
   * 通用表单里只留「名称 / 关联用例 / 关联执行 / 备注」：
   *   · columns / rows 是页面自动写的快照，手改 JSON 只会把数据改坏 → formHidden；
   *   · 详情里也不逐行铺 JSON（通用详情不会画表格，铺出来是一坨字符串）→ hideInDetail；
   *     要看内容回「测试数据」页的「数据池」卡片，载入 / 复制 CSV。
   *   · 两个隐藏字段都写明 formHiddenReason：test-module-field 的「详情/表单一致性」要求。
   *
   * 注意：这两个字段的 type 是 textarea → 落库时算「大文本」，受主进程写库闸管
   * （单字段 256 KB / 单条 1 MB）。shared/dataPool.js 的 LIMITS 和那道闸对齐，
   * 保存前就先拦下来并说清楚原因。
   */
  {
    key: 'datasets',
    name: '数据池',
    group: '资产',
    // 图标沿用 src/icons.tsx 已有的映射（LayoutOutlined = 表格状，一组列 + 行），不新增图标资源
    icon: 'LayoutOutlined',
    desc: '存好的测试数据集：复用 / 导 CSV',
    titleField: 'name',
    titlePlaceholder: '如：回归用-老用户账号',
    listFields: [],
    noFavorite: true,
    capabilities: {
      open: null,
      copyKinds: ['text'],
      sync: null,
      showRunLog: false,
      favorite: false,
      headerActions: ['importData', 'importTemplate', 'exportData', 'refresh'],
      titleWidthPct: 50
    },
    fields: [
      { key: 'name', label: '数据集名称', type: 'text', required: true, placeholder: '如：回归用-老用户账号' },
      {
        key: 'columns',
        label: '列定义',
        type: 'textarea',
        hideInForm: true,
        formHidden: true,
        hideInDetail: true,
        formHiddenReason: '由「测试数据」页保存数据池时自动写入（JSON 字符串数组），表单里不给改'
      },
      {
        key: 'rows',
        label: '行数据',
        type: 'textarea',
        hideInForm: true,
        formHidden: true,
        hideInDetail: true,
        formHiddenReason: '由「测试数据」页保存数据池时自动写入（JSON 二维数组），表单里不给改'
      },
      { key: 'caseRef', label: '关联用例', type: 'text', placeholder: 'TC 编号或用例名，如 TC-ORDER-012，可留空' },
      { key: 'runRef', label: '关联执行', type: 'link', linkTo: 'runs', placeholder: '从「测试执行」里选，可留空' },
      { key: 'note', label: '备注', type: 'textarea', placeholder: '这批数据给谁用、什么场景、有什么坑…（选填）' }
    ]
  },

  /**
   * 需求待办：测试之外的工作收口（需求、对接、临时事项）。
   *
   * 展示不走通用表格，而是「待办看板」页（src/pages/TodoBoardPage.tsx，路由 type:'todos'）：
   *   4 列 = 待办 / 进行中 / 等待中 / 已完成；点卡片先「查看」（只读），点「编辑」才可改。
   * 这里只声明数据契约 —— 落库仍走通用 records/saveRecord，备份、回收站、导入模板自动覆盖。
   * 注意：更新记录时要把原 tags / favorite 一起回传，否则 store.save 会按默认值清空（看板页已处理）。
   */
  {
    key: 'todos',
    name: '需求待办',
    group: '资产',
    // 图标沿用已有映射：CheckSquareOutlined（看板/待办）
    icon: 'CheckSquareOutlined',
    desc: '需求、测试任务和其他工作的待办看板',
    titleField: 'title',
    titlePlaceholder: '如：对账报表增加按商户导出',
    listFields: ['kind', 'status', 'priority', 'dueAt', 'project'],
    filterField: 'status',
    noFavorite: true,
    capabilities: {
      open: null,
      copyKinds: ['text'],
      sync: null,
      showRunLog: false,
      favorite: false,
      headerActions: ['importData', 'importTemplate', 'exportData', 'refresh'],
      titleWidthPct: 40
    },
    fields: [
      { key: 'title', label: '标题', type: 'text', required: true, placeholder: '一句话说清要做什么，如：对账报表增加按商户导出' },
      {
        key: 'kind',
        label: '类型',
        type: 'select',
        default: '需求',
        options: [
          { value: '需求', label: '需求' },
          { value: '测试任务', label: '测试任务' },
          { value: '其他工作', label: '其他工作' }
        ]
      },
      {
        key: 'status',
        label: '状态',
        type: 'select',
        default: '待办',
        options: [
          { value: '待办', label: '待办' },
          { value: '进行中', label: '进行中' },
          { value: '等待中', label: '等待中' },
          { value: '已完成', label: '已完成' }
        ]
      },
      {
        key: 'priority',
        label: '优先级',
        type: 'select',
        default: '中',
        options: [
          { value: '高', label: '高' },
          { value: '中', label: '中' },
          { value: '低', label: '低' }
        ]
      },
      // 截止时间存本地时间字符串：'YYYY-MM-DD HH:mm'（v1.24.0 起；老数据可能只有 'YYYY-MM-DD'，按当天 23:59 截止）。
      // 不存时间戳/时区：备份还原、跨机器打开字面值都不变；逾期判断交给看板页 / 提醒内核按本地时间算。
      // type 仍是通用字段类型 'date'（通用页 / 导入模板按它渲染），带不带时刻由待办看板自己的控件决定。
      { key: 'dueAt', label: '截止时间', type: 'date' },
      { key: 'project', label: '所属项目 / 业务线', type: 'text', placeholder: '如：订单中心（选填，输入新的会出现在项目筛选里）' },
      { key: 'requester', label: '需求方 / 对接人', type: 'text', placeholder: '如：产品-李敏（选填）' },
      { key: 'link', label: '参考链接', type: 'textarea', placeholder: '每行一条：https://… 或文档路径（选填）' },
      { key: 'note', label: '说明 / 备注', type: 'textarea', placeholder: '背景、口径、验收要点…（选填）' }
    ]
  }
];

/**
 * 工具分组：按「测试工作流」排序。
 *
 *   写代码前  → 代码生成（骨架）
 *   写代码时  → 代码调试（跑起来看输出）
 *   写完后    → 代码体检（覆盖 + 硬编码）
 *   跑完后    → 报告分析（Allure 失败聚类 / 压测指标 / Flaky）
 *   日常辅助  → 测试数据 / JSON 转化 / 工具箱
 */
const TOOLS = [
  // ---- 自动化工作流 ----
  { key: 'codegen', name: '代码生成', icon: 'FileAddOutlined', desc: '接口与页面元素，一键生成代码', group: '自动化' },
  { key: 'runner', name: '代码调试', icon: 'BugOutlined', desc: '在线跑代码，直接看输出', group: '自动化' },
  { key: 'codescan', name: '代码体检', icon: 'SafetyOutlined', desc: '扫接口覆盖与风险，只提示不改', group: '自动化' },
  { key: 'scriptgen', name: '脚本生成', icon: 'ThunderboltOutlined', desc: '生成压测脚本与清理 SQL 快照', group: '自动化' },
  { key: 'report', name: '报告分析', icon: 'BarChartOutlined', desc: '看报告：失败聚类、压测指标', group: '自动化' },
  {
    key: 'config',
    name: '测试配置',
    icon: 'SettingOutlined',
    desc: '拼出配置文件，选目录直接保存',
    group: '自动化'
  },
  // ---- 日常辅助 ----
  { key: 'data', name: '测试数据', icon: 'ExperimentOutlined', desc: '批量造测试数据：手机号、证件等', group: '辅助' },
  { key: 'json', name: 'JSON 工具', icon: 'CodeOutlined', desc: '格式化、压缩、校验 JSON', group: '辅助' },
  { key: 'toolbox', name: '工具箱', icon: 'ToolOutlined', desc: 'Base64、时间戳、哈希、UUID', group: '辅助' }
];

const COLLECTION_MAP = COLLECTIONS.reduce((acc, c) => {
  acc[c.key] = c;
  return acc;
}, {});

/**
 * 需要加密的字段。
 *
 * 支持两种形式：
 *   - 顶层字段：`type: 'secret'` → 自动收集
 *   - **嵌套路径**：字段上写 `secretPaths: ['accounts[].password']`
 *     （数组里的密码，`type` 不是 secret，靠这个显式声明）
 */
const SECRET_KEYS = COLLECTIONS.reduce((acc, c) => {
  const keys = c.fields.filter((f) => f.type === 'secret').map((f) => f.key);
  // 收集嵌套路径
  for (const f of c.fields) {
    if (Array.isArray(f.secretPaths)) keys.push(...f.secretPaths);
  }
  if (keys.length) acc[c.key] = keys;
  return acc;
}, {});

/* ============================================================
 * P2-6：普通导出（includeSecrets=false）还要脱敏的**自由文本字段**
 * ============================================================
 * 为什么单独一张表，而不是塞进 SECRET_KEYS：
 *   SECRET_KEYS 是「加密 + 清空」的名单 —— store 的 serialize/deserialize 按它跑
 *   DPAPI 加解密、exportAll(false) 按它**整字段清空**。往里面加 headers / body / sql，
 *   等于把这些字段改成加密存储 + 导出时整段抹掉：
 *     · 加密存储没必要（它们本来就是给人看的明文，只是里面**可能夹着**密钥）；
 *     · 整段抹掉更不能接受（接口的 Headers 全没了，导出去没法看）。
 *
 * 所以这张表的口径是「**导出时按内容脱敏**」而不是「整字段清空」：
 *   exportAll(false) 时对这些字段跑 maskText / maskByName（见 P2-6 建议），
 *   密钥被替换成 ***，其余内容（Content-Type、URL、SQL 结构）原样保留。
 *
 * 目前放的是「**看起来是结构化文本、实际可能夹着凭证**」的两类字段：
 *   · apis.headers —— 就是 `Authorization: Basic xxx` / `Cookie:` 的家；
 *   · apis.body    —— JSON 里常见 `{"token":"abc"}`、表单里的 `password=`;
 *   · apis.params / paramTable / respExample —— 同样可能带示例 token；
 *   · sqls.sql     —— SQL 里写死的密码（`password='TopSecret'`）也算；
 *   · sqls.vars    —— 变量说明里粘过真实密钥的情况不少。
 *
 * ⚠️ 这张表只是**声明**（数据）。真正执行脱敏的地方是 electron/store.js 的 exportAll
 * ——那一侧不在本批次范围（另一个批次在改 P0-1 + P2-7，同一个文件不同区域），
 * 所以这里只把「要脱哪几个字段」这个事实源先立起来，等 store.js 那边接上
 * （见 docs/脱敏收敛建议.md，以及 P2-6 的收口说明）。
 * ============================================================ */
const EXPORT_MASK_FIELDS = COLLECTIONS.reduce((acc, c) => {
  const keys = (c.fields || [])
    .filter((f) => f && f.exportMask === true)
    .map((f) => f.key);
  if (keys.length) acc[c.key] = keys;
  return acc;
}, {});

/* ============================================================
 * 字段级声明：哪些自由文本字段在「普通导出」时要做内容脱敏
 * ============================================================
 * 用法（写字段上）：`exportMask: true` —— 只说「这个字段别原样导出去」，
 * 不改它的类型、不改存储形态、不影响表单和详情。
 *
 * 为什么不复用 `type:'code'` 自动推：code 也包括 respSchema / paramSpec 这类
 * **纯结构**字段（里面只有字段名和类型，没有值），脱它只会白跑正则；
 * 「哪个字段可能夹着值」是这个集合的知识，写死在这里比在 store.js 里写 if 更清楚。
 * ============================================================ */

module.exports = {
  COLLECTIONS,
  COLLECTION_MAP,
  SECRET_KEYS,
  EXPORT_MASK_FIELDS,
  TOOLS,
  ENV_OPTIONS,
  ROLE_OPTIONS,
  TAG_OPTIONS,
  MODULE_OPTIONS,
  PROJECT_OPTIONS,
  OPTION_SETS,
  METHOD_OPTIONS,
  COMPLETENESS_OPTIONS,
  SOURCE_OPTIONS,
  BODY_TYPE_OPTIONS,
  RUN_KIND_OPTIONS,
  RUN_RESULT_OPTIONS
};
