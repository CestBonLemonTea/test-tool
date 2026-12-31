/**
 * 浏览器预览用的内存实现。
 * 只有在没有 window.api（即不是 Electron 环境）时才启用，不影响正式运行。
 *
 * 契约提醒（评审 A5）：这份 mock 是「同一份 IPC 契约」的 4 个副本之一，
 * 出入参必须和 src/platform/api.ts 里的类型一致。见 installMockIfNeeded 里的
 * `_mockMatchesContract` —— 那是编译期断言，改歪了 tsc 会当场报错。
 */

import { COLLECTION_MAP } from '../shared/collections';
import { buildTemplate, templateFileName } from '../shared/importTemplate';
import { stampCaseStatus, cleanCaseState } from '../shared/caseStatus';
/**
 * v0.74.4：生成目标的元数据从**唯一事实源**读，不再手写一份。
 *
 * 以前这里手写了 7 项，而真实目标有 13 项 —— v0.74.1 加配置读取器时漏了一次，
 * v0.74.4 加登录辅助 / DB 工具时又漏了一次。漏了不报错，只是预览里看不到新目标
 * （真实环境正常），是最难查的那种不一致。
 *
 * `codegenTargetMeta.js` 是零依赖纯数据，渲染层可以直接 import；
 * 带模板的 `codegen.js` 不行（它 require ejs → fs，浏览器打包会炸）。
 */
import { TARGET_META } from '../shared/codegenTargetMeta';
import { checkSync } from '../shared/jmxPresets';
import { generateJmx } from '../shared/jmxgen';
import { PROVIDERS, CAPABILITIES, normalizeConfig, describeState, canCall } from '../shared/aiConfig';
/**
 * v0.99.0：预览的默认设置从**唯一事实源**派生，不再手抄一份字面量。
 *
 * `settings-schema.js` 是零 node 内建的纯逻辑（只 require ./weatherFx，那个也是纯算术），
 * 所以渲染层可以安全 import —— 踩坑 #121：带 require('fs') 的 shared 模块一被 src/ 引用，
 * 浏览器打包就炸。这条边界由 scripts/selfcheck.cjs 的 checkSharedBoundary 兜着。
 */
import { DEFAULTS } from '../shared/settings-schema';
import type { RendererApi, RunCase } from './platform/api';

const now = () => Date.now();
const uid = () => 'r_' + now().toString(36) + Math.random().toString(36).slice(2, 8);

/** 预览用的「上次同步变更」样例：两个挂了用例、一个没挂（灰色不催） */
const impactFixture = (at: number) => ({
  at,
  affectedCases: 3,
  changed: [
    {
      apiId: 'p1',
      name: '创建退款单',
      method: 'POST',
      url: 'https://test.refund.local/api/v1/refund',
      changes: [
        { kind: 'req-param-add', label: '必填参数 +1', detail: 'X-Request-Id' },
        { kind: 'resp-field-add', label: '响应体字段 +1', detail: 'failReason' }
      ],
      cases: [
        {
          filePath: '模块A重构/TC_模块A重构_第三次迭代_混合_2026_10_08_修正版.md',
          caseTitle: '工作台快捷操作区渲染 9 入口且「网点」位序正确'
        },
        { filePath: 'TC_回归测试_极简链路用例_20260701.md', caseTitle: '余额核销核心回归链' }
      ]
    },
    {
      apiId: 'p2',
      name: '查询订单详情',
      method: 'GET',
      url: 'https://test.order.local/api/v1/order/{{orderNo}}',
      changes: [{ kind: 'resp-field-add', label: '响应体字段 +2', detail: 'payTime, refundStatus' }],
      cases: [
        { filePath: '模块A重构/TC_模块A重构_第三次迭代_混合_2026_10_08_修正版.md', caseTitle: '仅展示「网点」引导气泡且四功能引导不显示' }
      ]
    },
    {
      apiId: 'p9',
      name: '关闭订单',
      method: 'POST',
      url: 'https://test.order.local/api/v1/order/close',
      changes: [{ kind: 'req-param-add', label: '必填参数 +1', detail: 'closeReason' }],
      cases: []
    }
  ]
});

/** 预览种子用：相对今天偏移 n 天的本地日期 YYYY-MM-DD（待办看板演示「逾期 / 今天 / 未来」） */
function dayFromNow(n: number): string {
  const t = new Date();
  t.setDate(t.getDate() + n);
  const p = (x: number) => String(x).padStart(2, '0');
  return t.getFullYear() + '-' + p(t.getMonth() + 1) + '-' + p(t.getDate());
}

const SEED: Record<string, any[]> = {
  sites: [
    {
      id: 's1',
      collection: 'sites',
      title: '资产管理系统-管理后台',
      data: {
        name: '资产管理系统-管理后台',
        url: 'https://test.asset.local/admin',
        /*
         * v0.81.0：一条站点记录 = 一套环境。baseUrl 是这套环境的根地址，
         * 接口记录只存路径（/api/...），完整地址 = 这里 + 路径。
         */
        baseUrl: 'https://test.asset.local',
        variables: [
          { key: 'token', value: 'eyJhbGciOiJIUzI1NiJ9.mock', secret: true },
          { key: 'tenant', value: 'asset-test' }
        ],
        env: 'test',
        accounts: [
          { label: '管理员', account: 'admin', password: 'Admin@123', role: ['admin'], isDefault: true, note: '能改配置' },
          /*
           * 第二个账号用**标签**而不是备注：备注和标签是二选一（有备注时标签框会禁用），
           * 只留一个可编辑标签的账号就验证不了「账号 A 加的标签，账号 B 能不能看到」。
           * 用户的实际数据就是多账号打标签，mock 也照这个形态造。
           */
          {
            label: '普通用户',
            account: 'user01',
            password: 'User@123',
            role: ['user'],
            isDefault: false,
            note: '',
            tags: ['只读权限']
          },
          /*
           * v0.73.4：补一条**用户真实形态**的账号 —— 11 位手机号 + 四字用途 + 自定义标签。
           * 用户报「列宽不够、账号和用途被挤断行」，原来的 mock 全是 admin/user01 这种短账号，
           * 预览里根本复现不出来。造数据要贴着用户的实际数据造，否则永远测不出他的问题。
           */
          {
            label: '云服务器',
            account: '13456686126',
            password: 'Cloud#2026',
            role: ['admin', 'merchant'],
            isDefault: false,
            note: '',
            tags: ['区域总代理', '合伙人']
          }
        ],
        note: '入口 /login，测试环境见站点地址'
      },
      tags: ['核心'],
      favorite: true,
      created_at: now() - 86400000 * 3,
      updated_at: now() - 3600000
    },
    {
      id: 's2',
      collection: 'sites',
      title: '退款服务-运营端',
      data: {
        name: '退款服务-运营端',
        url: 'https://test.refund.local',
        baseUrl: 'https://staging.refund.local',
        variables: [{ key: 'token', value: 'stg-9f2c1a', secret: true }],
        env: 'staging',
        accounts: [
          { label: '测试账号', account: 'qa_refund', password: 'Refund#2026', role: ['user'], isDefault: true, note: '预发环境专用' }
        ],
        note: '预发环境，数据每天凌晨重置'
      },
      tags: ['退款'],
      favorite: false,
      created_at: now() - 86400000 * 2,
      updated_at: now() - 7200000
    },
    {
      id: 's3',
      collection: 'sites',
      title: '支付网关-沙箱',
      data: {
        name: '支付网关-沙箱',
        url: 'https://sandbox.pay.local',
        baseUrl: 'https://sandbox.pay.local',
        // 故意不填变量：预览里能看到「变量数 0」和「根地址有、变量空」的样子
        variables: [],
        env: 'other',
        accounts: [
          { label: '沙箱账号', account: 'sandbox', password: 'pay123456', role: ['user'], isDefault: true, note: '只用于联调' }
        ],
        note: '只用于联调，不要提交真实卡号'
      },
      tags: ['支付'],
      favorite: false,
      created_at: now() - 86400000 * 6,
      updated_at: now() - 86400000
    },
    /*
     * v0.81.0 的两个造数据点（预览必须能复现两种边角）：
     *   s4 = 生产环境 —— 切到它时页头整条变黄，接口地址是真的；
     *   s5 = 新建了但**还没填根地址** —— 绑在它上面的接口要显示「该环境暂无地址」，
     *        而不是拿当前环境的地址顶上（那是最严重的一种撒谎）。
     */
    {
      id: 's4',
      collection: 'sites',
      title: '支付网关-生产',
      data: {
        name: '支付网关-生产',
        url: 'https://pay.example.com',
        baseUrl: 'https://pay.example.com',
        variables: [
          { key: 'appKey', value: 'k_live_8823', secret: true },
          { key: 'region', value: 'cn-east' }
        ],
        env: 'prod',
        accounts: [{ label: '生产只读', account: 'pay_ro', password: 'Prod#2026', role: ['只读'], isDefault: true, note: '只读账号' }],
        note: '生产环境：地址是真的，别拿它跑压测'
      },
      tags: ['支付'],
      favorite: false,
      created_at: now() - 86400000 * 4,
      updated_at: now() - 1800000
    },
    {
      id: 's5',
      collection: 'sites',
      title: '优惠券服务-待配置',
      data: {
        name: '优惠券服务-待配置',
        url: '',
        // 有记录、没根地址：接口列会显示「该环境暂无地址」
        baseUrl: '',
        variables: [],
        env: 'test',
        accounts: [],
        note: '新加的，根地址还没问到'
      },
      tags: [],
      favorite: false,
      created_at: now() - 3600000,
      updated_at: now() - 3600000
    }
  ],
  sqls: [
    {
      id: 'q1',
      collection: 'sqls',
      title: '按订单号查退款流水',
      data: {
        name: '按订单号查退款流水',
        db: 'test_order',
        sql:
          'select r.refund_no, r.order_no, r.amount, r.status, r.created_at\nfrom t_refund r\nwhere r.order_no = {{orderNo}}\n  and r.created_at >= {{startDate}}\norder by r.created_at desc;',
        vars: '{{orderNo}} = 订单号；{{startDate}} = 起始日期',
        note: 'order_no 上有索引'
      },
      tags: ['退款'],
      favorite: true,
      created_at: now() - 86400000 * 7,
      updated_at: now() - 3600000 * 2
    },
    {
      id: 'q2',
      collection: 'sqls',
      title: '查重复支付单',
      data: {
        name: '查重复支付单',
        db: 'test_pay',
        sql: 'select pay_no, count(*) c from t_payment group by pay_no having c > 1;',
        vars: '',
        note: '排查并发时用'
      },
      tags: ['支付'],
      favorite: false,
      created_at: now() - 86400000 * 9,
      updated_at: now() - 86400000 * 2
    }
  ],
  apis: [
    {
      id: 'p1',
      collection: 'apis',
      title: '创建退款单',
      data: {
        name: '创建退款单',
        method: 'POST',
        url: 'https://test.refund.local/api/v1/refund',
        /*
         * v0.81.0：接口只存路径，地址由「当前环境根地址 + 路径」拼。
         * 这一条故意**绑到 s2（预发）**：预览里能看到「绑定环境和当前环境不是同一套」时，
         * 列里给的是它自己那套的地址 + 一句说明，而不是悄悄换成当前环境的地址。
         */
        path: '/api/v1/refund',
        siteId: 's2',
        headers: 'Content-Type: application/json\nAuthorization: Bearer {{token}}',
        body: '{\n  "orderNo": "{{orderNo}}",\n  "amount": 99.9,\n  "reason": "用户申请"\n}',
        note: '幂等键放 header: X-Request-Id',
        // 以下为「从 Apifox 同步」带过来的镜像字段（详情里只读展示）
        module: '退款',
        summary: '创建退款单。金额不能超过订单实付；同一订单可多次部分退款。',
        params: 'header: X-Request-Id* (string) 幂等键\nheader: Authorization* (string) Bearer token',
        reqSchema:
          '{\n  "type": "object",\n  "required": ["orderNo", "amount"],\n  "properties": {\n    "orderNo": { "type": "string", "example": "SO20261102001", "description": "订单号" },\n    "amount": { "type": "number", "example": 99.9, "description": "退款金额，两位小数" },\n    "reason": { "type": "string", "example": "用户申请", "description": "退款原因" }\n  }\n}',
        respSchema:
          '{\n  "type": "object",\n  "properties": {\n    "code": { "type": "integer", "example": 0 },\n    "data": {\n      "type": "object",\n      "properties": {\n        "refundNo": { "type": "string", "example": "RF20261102001" },\n        "status": { "type": "string", "enum": ["PENDING", "SUCCESS", "FAILED"], "example": "SUCCESS" }\n      }\n    }\n  }\n}',
        completeness: 'ok',
        source: 'openapi',
        syncedAt: now() - 1800000,
        // 上次同步检出的结构变化（详情里只读展示，表单里不出现）
        lastChange: JSON.stringify({
          at: now() - 1800000,
          changes: [
            { kind: 'req-param-add', label: '必填参数 +1', detail: 'X-Request-Id' },
            { kind: 'resp-field-add', label: '响应体字段 +1', detail: 'data.failReason' }
          ]
        }),
        myNote: '走的是支付网关，退款成功回调有 3~5 秒延迟，断言前先 sleep；失败用例要用已超过 90 天的订单。'
      },
      tags: ['退款', '核心'],
      favorite: true,
      created_at: now() - 86400000 * 3,
      updated_at: now() - 1800000
    },
    {
      id: 'p2',
      collection: 'apis',
      title: '查询订单详情',
      data: {
        name: '查询订单详情',
        method: 'GET',
        url: 'https://test.order.local/api/v1/order/{{orderNo}}',
        // 绑到 s5（还没填根地址的环境）→ 列里显示「该环境暂无地址」，绝不拿当前环境顶上
        path: '/api/v1/order/{{orderNo}}',
        siteId: 's5',
        headers: 'Authorization: Bearer {{token}}',
        body: '',
        note: '',
        // 缺描述 + 缺示例：预览里能看到灰字「缺描述 / 缺示例」长什么样
        module: '订单',
        summary: '',
        params: 'path: orderNo* (string) 订单号',
        respSchema:
          '{\n  "type": "object",\n  "properties": {\n    "orderNo": { "type": "string" },\n    "status": { "type": "string", "description": "订单状态" }\n  }\n}',
        completeness: 'missing-desc',
        source: 'openapi',
        syncedAt: now() - 86400000 * 3,
        myNote: ''
      },
      tags: [],
      favorite: false,
      created_at: now() - 86400000 * 8,
      updated_at: now() - 86400000 * 3
    },
    {
      /*
       * v0.81.0：**没绑定环境**的接口 —— 跟着页头「当前环境」走。
       * 预览里刻意留这一条，才能看出三种情况（绑本环境 / 绑别的环境 / 不绑）的区别。
       */
      id: 'p3',
      collection: 'apis',
      title: '查询库存',
      data: {
        name: '查询库存',
        method: 'GET',
        path: '/api/v1/stock',
        url: '/api/v1/stock',
        headers: '',
        body: '',
        note: '不绑环境，用右上角当前环境的根地址拼',
        module: '库存',
        summary: '按 SKU 查可用库存。',
        params: 'query: sku* (string) 商品编码',
        completeness: 'ok',
        source: 'manual',
        myNote: ''
      },
      tags: [],
      favorite: false,
      created_at: now() - 3600000,
      updated_at: now() - 3600000
    }
  ],
  runs: [
    {
      id: 'r1',
      collection: 'runs',
      title: '退款主链路 · 10 并发 1 分钟',
      data: {
        name: '退款主链路 · 10 并发 1 分钟',
        kind: 'perf',
        result: 'ok',
        ranAt: now() - 86400000 * 1,
        apiRef: 'p1',
        env: 'test',
        scene: 'refund_main.jmx',
        report: 'https://apifox.example.com/perf/refund-20261102',
        concurrency: 10,
        duration: '60s',
        tps: 320,
        p95: 180,
        errRate: 0.2,
        conclusion: '达标（目标 P95 < 300ms）。余量还有，瓶颈在支付网关回调，不在本服务。'
      },
      tags: [],
      favorite: false,
      created_at: now() - 86400000,
      updated_at: now() - 86400000
    },
    {
      id: 'r2',
      collection: 'runs',
      title: '退款接口 · 改动后回归',
      data: {
        name: '退款接口 · 改动后回归',
        kind: 'api',
        result: 'bad',
        ranAt: now() - 3600000,
        apiRef: 'p1',
        env: 'test',
        scene: '退款回归（Apifox 测试场景）',
        report: '',
        passCount: 11,
        failCount: 2,
        conclusion: 'X-Request-Id 必填后，两条老用例没带这个头，已补。'
      },
      tags: [],
      favorite: false,
      created_at: now() - 3500000,
      updated_at: now() - 3500000
    }
  ]
,
  pages: [
    {
      id: 'pg1',
      collection: 'pages',
      title: '登录页',
      data: {
        name: '登录页',
        url: '/login',
        project: 'OTA-automation',
        elements: '[{"name":"usernameInput","selector":"#username","desc":"用户名输入框"},{"name":"passwordInput","selector":"#password","desc":"密码输入框"},{"name":"submitBtn","selector":"button[type=submit]","desc":"登录按钮"}]',
        note: '演示数据'
      },
      tags: []
    }
  ],
  /**
   * 流程模板：积木区「保存为流程」写出来的样子（预览里给一条现成的，方便直接点「载入流程」）。
   * steps 是 JSON 字符串，和真机一致；pomMode / pomClass / pomVar 是当时的 POM 快照。
   */
  flows: [
    {
      id: 'fl1',
      collection: 'flows',
      title: '登录页流程-1125',
      data: {
        name: '登录页流程-1125',
        pageId: 'pg1',
        pageName: '登录页',
        steps: JSON.stringify([
          { actionId: 'goto', params: { url: '/login' } },
          {
            actionId: 'fill',
            params: { el: 'usernameInput', text: 'admin' },
            elementMode: 'css',
            elementSelector: '#username'
          },
          {
            actionId: 'click',
            params: { el: 'submitBtn' },
            elementMode: 'css',
            elementSelector: 'button[type=submit]'
          }
        ]),
        pomMode: 'generated',
        pomClass: 'LoginPage',
        pomVar: 'loginPage',
        note: '演示数据：登录成功链路，POM 用本页生成的'
      },
      tags: [],
      favorite: false,
      created_at: now() - 3600000,
      updated_at: now() - 3600000
    },
    /**
     * 接口流程（kind: 'api'）：接口积木「保存为流程」写出来的样子。
     * 上面那条 UI 流程**故意没有 kind** —— 预览里正好能看出「老记录当 ui」的兜底。
     */
    {
      id: 'fl2',
      collection: 'flows',
      title: '接口流程-1125',
      data: {
        name: '接口流程-1125',
        kind: 'api',
        baseUrl: 'http://localhost:8080',
        testName: 'testOrderFlow',
        steps: JSON.stringify([
          {
            actionId: 'call',
            params: {
              apiId: 'p1',
              apiName: '登录',
              as: 'loginResp',
              method: 'POST',
              path: '/api/login',
              headers: [{ k: 'Content-Type', v: 'application/json' }],
              body: '{"username":"admin","password":"123"}'
            }
          },
          {
            actionId: 'extract-json',
            params: { from: 'loginResp', path: '$.data.token', as: 'token' }
          },
          {
            actionId: 'call',
            params: {
              apiId: 'p2',
              apiName: '查询订单详情',
              as: 'orderResp',
              method: 'GET',
              path: '/api/order',
              headers: [{ k: 'Authorization', v: 'Bearer ${token}' }],
              body: ''
            }
          },
          { actionId: 'assert-status', params: { from: 'orderResp', code: 200 } }
        ]),
        note: '演示数据：接口流程（登录 → 提取 token → 查订单 → 断言 200）'
      },
      tags: [],
      favorite: false,
      created_at: now() - 1800000,
      updated_at: now() - 1800000
    }
  ],
  /* 需求待办（预览模式的演示数据）：截止日相对今天生成，保证「逾期 / 今天到期 / 未来」三种状态都能看到 */
  todos: [
    {
      id: 'todo-seed-1',
      collection: 'todos',
      title: '对账报表增加按商户导出',
      data: { title: '对账报表增加按商户导出', kind: '需求', status: '待办', priority: '高', dueAt: dayFromNow(2), project: '订单中心', requester: '产品-李敏', link: 'https://docs.example.local/order-report', note: '支持按商户 + 日期范围导出 Excel；字段口径等产品给最终版。' },
      tags: [],
      favorite: false
    },
    {
      id: 'todo-seed-2',
      collection: 'todos',
      title: '商品列表支持批量上下架',
      data: { title: '商品列表支持批量上下架', kind: '需求', status: '进行中', priority: '高', dueAt: dayFromNow(5), project: '商品中心', requester: '产品-周航', link: 'https://docs.example.local/goods-batch', note: '已和开发对过方案，等联调环境到位后跟一轮回归。' },
      tags: [],
      favorite: false
    },
    {
      id: 'todo-seed-3',
      collection: 'todos',
      title: '登录页验证码偶发不显示',
      data: { title: '登录页验证码偶发不显示', kind: '需求', status: '等待中', priority: '中', dueAt: dayFromNow(6), project: '用户中心', requester: '测试-陈可', link: '', note: '等运维确认短信通道限流配置，有结论再继续。' },
      tags: [],
      favorite: false
    },
    {
      id: 'todo-seed-4',
      collection: 'todos',
      title: '购物车合单优惠校验需求评审',
      data: { title: '购物车合单优惠校验需求评审', kind: '需求', status: '待办', priority: '中', dueAt: dayFromNow(8), project: '订单中心', requester: '产品-李敏', link: '', note: '评审前先看 PRD 第 3 章，列出测试关注点。' },
      tags: [],
      favorite: false
    },
    {
      id: 'todo-seed-5',
      collection: 'todos',
      title: '回归环境测试账号权限申请',
      data: { title: '回归环境测试账号权限申请', kind: '其他工作', status: '进行中', priority: '中', dueAt: dayFromNow(0), project: '工作台', requester: '运维-赵毅', link: '', note: '今天到期：先把新增账号清单发给运维。' },
      tags: [],
      favorite: false
    },
    {
      id: 'todo-seed-6',
      collection: 'todos',
      title: '11 月质量周报数据整理',
      data: { title: '11 月质量周报数据整理', kind: '其他工作', status: '进行中', priority: '中', dueAt: dayFromNow(-1), project: '报告', requester: '测试负责人', link: '', note: '逾期示例：缺陷趋势和自动化通过率两块还没补。' },
      tags: [],
      favorite: false
    },
    {
      id: 'todo-seed-7',
      collection: 'todos',
      title: '新人 onboarding 测试流程说明补充',
      data: { title: '新人 onboarding 测试流程说明补充', kind: '其他工作', status: '待办', priority: '低', dueAt: dayFromNow(14), project: '团队', requester: '测试-陈可', link: '', note: '把提测、冒烟、回归三个环节的入口链接补进文档。' },
      tags: [],
      favorite: false
    },
    {
      id: 'todo-seed-8',
      collection: 'todos',
      title: '整理 Q4 自动化脚本待补清单',
      data: { title: '整理 Q4 自动化脚本待补清单', kind: '其他工作', status: '已完成', priority: '低', dueAt: dayFromNow(-3), project: '工作台', requester: '自己', link: '', note: '已同步到团队周会纪要。' },
      tags: [],
      favorite: false
    },
    {
      id: 'todo-seed-9',
      collection: 'todos',
      title: '验证购物车券叠加（测试环境）',
      data: { title: '验证购物车券叠加（测试环境）', kind: '测试任务', status: '待办', priority: '高', dueAt: dayFromNow(4), project: '订单中心', requester: '产品-李敏', link: '', note: '提测通知：购物车券叠加已发测试环境，验完在群里回一声。' },
      tags: [],
      favorite: false
    }
  ]
};

/** 预览模式的压测报告（真机上是扫描目录得到的） */
const MOCK_REPORTS: any[] = [
  {
    dir: 'D:\\demo\\jmx\\report',
    name: '压测结果',
    mtime: Date.now() - 3600e3,
    sources: ['statistics.json', 'jtl'],
    samples: 50,
    fails: 0,
    errRate: 0,
    tps: 29.41,
    durationS: 1.699,
    concurrency: 2,
    avg: 4.04,
    min: 1,
    max: 87,
    p50: 2,
    p90: 4,
    p95: 4,
    p99: 87,
    labels: [{ label: '商品详情', samples: 50, fails: 0, errRate: 0, avg: 4.04, p95: 4 }],
    warnings: [],
    files: {
      jtl: 'D:\\demo\\jmx\\report\\result.jtl',
      statistics: 'D:\\demo\\jmx\\report\\html-report\\statistics.json',
      htmlIndex: 'D:\\demo\\jmx\\report\\html-report\\index.html'
    }
  }
];

function seedData() {
  const db: Record<string, any[]> = {};
  for (const key of Object.keys(SEED)) db[key] = SEED[key].map((r) => ({ ...r, data: { ...r.data }, tags: [...r.tags] }));
  // 和真实迁移 v5/v13 对齐：sites 的 env 是单选字符串，账号在 accounts 数组里
  for (const r of db['sites'] || []) {
    const d = r.data || {};
    if (Array.isArray(d.env)) d.env = d.env.find((x: any) => x !== undefined && x !== null && String(x).trim() !== '') || '';
    if (!Array.isArray(d.accounts)) d.accounts = [];
  }
  return db;
}

/** 预览模式的选项配置（真机上是 meta 表，这里放内存） */
function seedOptions() {
  const env: any[] = [
    { value: 'test', label: '测试', color: 'green' },
    { value: 'staging', label: '预发', color: 'gold' },
    { value: 'prod', label: '生产', color: 'red' },
    { value: 'other', label: '其他', color: 'default' }
  ];
  const role = ['超级管理员', '只读'];
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const key of Object.keys(SEED)) {
    for (const r of SEED[key]) for (const t of r.tags || []) {
      if (!seen.has(t)) {
        seen.add(t);
        tags.push(t);
      }
    }
  }
  return { env, role, tags };
}

/**
 * 造一次执行的用例明细（预览用）。
 *
 * 为什么按 run 的 result 分两套：预览最怕「界面自相矛盾」—— 一条 result=ok 的执行
 * 底下却躺着一个 failed 用例，看的人会以为统计算错了。所以：
 *   r1（压测，result=ok）  → 3 通过 + 1 跳过，共 4 条
 *   r2（接口，result=bad） → 3 通过 + 1 失败 + 1 跳过，共 5 条（三态齐全）
 * 真机上这些数据来自 Allure 报告解析（electron/allure.js 的 tests[]），
 * 字段映射写在 src/platform/api.ts 的 RunCase 注释里。
 */
function mockRunCases(run: any): RunCase[] {
  const d = (run && run.data) || {};
  const title = String(d.name || (run && run.title) || '（未命名执行）');
  const bad = d.result === 'bad' || Number(d.failCount) > 0;

  const list: RunCase[] = [
    {
      case_id: 'mock-case-1',
      case_name: title + ' · 正常路径退款成功',
      status: 'passed',
      duration_ms: 128,
      message: null,
      stack: null,
      source: 'com.example.mock.RefundApiTest.shouldRefundSuccess'
    },
    {
      case_id: 'mock-case-2',
      case_name: title + ' · 缺少必填参数返回 400',
      status: 'passed',
      duration_ms: 96,
      message: null,
      stack: null,
      source: 'com.example.mock.RefundApiTest.shouldRejectMissingParam'
    },
    {
      case_id: 'mock-case-4',
      case_name: title + ' · 重复提交保持幂等',
      status: 'passed',
      duration_ms: 132,
      message: null,
      stack: null,
      source: 'com.example.mock.RefundApiTest.shouldBeIdempotent'
    },
    {
      // 手工补的用例没有 Allure uuid —— 契约允许 case_id 为 null
      case_id: null,
      case_name: title + ' · 老用例（依赖的下游未部署，本次跳过）',
      status: 'skipped',
      duration_ms: null,
      message: '环境未部署：pay-core 未启动，本用例由脚本主动 skip',
      stack: null,
      source: null
    }
  ];

  if (bad) {
    // 插到第 3 条位置，看起来像「跑了一圈，第三条挂了」
    list.splice(2, 0, {
      case_id: 'mock-case-3',
      case_name: title + ' · X-Request-Id 缺失时仍应返回 400',
      status: 'failed',
      duration_ms: 214,
      message: 'expected 400 but was 500（X-Request-Id 必填后，老用例没带这个头）',
      stack:
        'java.lang.AssertionError: expected 400 but was 500\n' +
        '\tat io.restassured.internal.ValidatableResponseImpl.statusCode(ValidatableResponseImpl.java:141)\n' +
        '\tat com.example.mock.RefundApiTest.shouldRejectMissingRequestId(RefundApiTest.java:88)',
      source: 'com.example.mock.RefundApiTest.shouldRejectMissingRequestId'
    });
  }

  return list;
}

/**
 * 预览里**故意**与真机默认值不同的那几个键。
 *
 * 为什么需要这一层：真机默认值全是空串（新装机器还没配任何目录），
 * 而浏览器预览没有磁盘，空串会让「用例 / 压测 / 报告 / 知识库 / 笔记」几个页面
 * 直接是空的 —— 预览就失去了「点开就能看界面」的意义。所以这里用 `D:\demo`、`C:/mock`
 * 这套假路径把界面喂满。
 *
 * 白名单式写法（而不是再抄一份完整默认值）：**没在这里列出的键一律取 schema 的 DEFAULTS**。
 * 这样 schema 加了新键，预览自动跟上；哪天有人把某个键改成手写值，也必须在下面留一行。
 * `scripts/test-skin.cjs` 会把「实际差异集合」和这张表逐字比，多一个少一个都红。
 */
export const MOCK_PREVIEW_OVERRIDES: Record<string, any> = {
  /** 预览默认指向 s1（资产管理系统-测试），切到 s4 能看到生产黄条 */
  currentSiteId: 's1',
  /** 工作区与 7 个子目录：假路径，让相关页面有内容可看 */
  workspaceDir: 'D:\\demo',
  casesDir: 'D:\\demo\\cases',
  jmxDir: 'D:\\demo\\jmx',
  reportDir: 'D:\\demo\\jmx\\report',
  kbDir: 'D:\\demo\\kb',
  notesDir: 'D:\\demo\\notes',
  projectDir: 'D:\\demo\\Project',
  /** 四个「会被真的执行」的路径：预览里不会真执行，给个像样的假值即可 */
  jmeterPath: 'D:\\apache-jmeter-5.4.3\\bin\\jmeter.bat',
  javaHome: 'C:/mock/jdk-17',
  pythonPath: 'C:/mock/python.exe',
  mvnPath: 'C:/mock/mvn.cmd',
  /** PIN：schema 默认 null，mock 内部一直用空串表示「没设密码」（setPin/clearPin 都写空串） */
  pin: ''
};

/**
 * 预览用的设置默认值 = schema 的 DEFAULTS + 上面那层预览覆盖。
 *
 * v0.99.0：原来是这里手抄一份 30 个键的字面量。抄的时候恰好是对的，
 * 但没有任何机制保证它跟得上 —— schema 加一个新键，预览就永远读不到它
 * （表现是「真机有、预览没有」，而预览是评审和截图用的那一份）。
 * 现在「哪些键存在」由 schema 说了算，只剩「哪些键要演示值」需要人工维护，
 * 而那一份有测试盯着（见 test-skin.cjs 的 ④）。
 *
 * 依赖边界：settings-schema.js 是零 node 内建的纯 JS（只 require ./weatherFx），
 * 所以渲染层可以直接 import —— 这里**不许**再引任何带 fs/path 的模块。
 */
export const MOCK_SETTINGS_DEFAULTS: Record<string, any> = {
  ...(DEFAULTS as Record<string, any>),
  ...MOCK_PREVIEW_OVERRIDES,
  /** 真机的 hasPin 由 settings.pin 派生（在 shared-helpers.publicSettings 里），mock 直接存一份 */
  hasPin: false
};

export function installMockIfNeeded() {
  // 已经有 window.api（真机的 preload、或预览里第二次调用）就别覆盖，原样交回去
  if ((window as any).api) return (window as any).api;
  // eslint-disable-next-line no-console
  console.log('[mock] 未检测到 Electron API，使用内存数据预览');

  const db = seedData();
  const options = seedOptions();
  let settings: Record<string, any> = { ...MOCK_SETTINGS_DEFAULTS };
  let locked = false;
  // 用例通过状态（预览模式只放内存，刷新页面就是未标记；和真机一样绝不改用例内容）。
  let caseStatuses: Record<string, any> = {};

  // 用例 ↔ 接口关联（预览模式的内存版，和真实 store 的软键一致）
  const CASE_FILE = '模块A重构/TC_模块A重构_第三次迭代_混合_2026_10_08_修正版.md';
  let linkSeq = 10;
  let linkRows: any[] = [
    {
      id: 1,
      file_path: CASE_FILE,
      case_title: '工作台快捷操作区渲染 9 入口且「网点」位序正确',
      case_index: 1,
      api_id: 'p1',
      source: 'manual',
      created_at: now() - 3600000
    }
  ];

  const findCollection = (collection: string) => {
    if (!db[collection]) db[collection] = [];
    return db[collection];
  };

  const clone = (v: any) => JSON.parse(JSON.stringify(v));

/** 这条记录是不是在回收站里（关联查询要据此过滤） */
const isTrashed = (id: string) => {
  for (const key of Object.keys(db)) {
    const hit = db[key].find((r: any) => r.id === id);
    if (hit) return (hit.deleted_at || 0) > 0;
  }
  return true;
};

  /**
   * 预览模式的「局部编辑」状态（L2 写回）。
   *
   * 真机里 editable 来自 jmx:detail、写回由主进程改文件；浏览器里没有文件系统，
   * 就把这份基线放在内存，让两条主路径都能真跑：
   *   · 写回成功 → 改内存值 + stamp 前移，界面重新拉详情能看到新值；
   *   · STALE   → 任意输入框填 `stale`（大小写不限）模拟「文件被外部改动」；
   *   · BAD_VALUE → 线程组三个数字字段填非整数会被逐条拒绝；
   *   · NOT_EDITABLE → loops / 断言值留空（文件里没有这一项）的输入框是禁用的。
   */
  let jmxStampSeq = 1;
  /**
   * 写回成功后的 pruned（本次清理掉的旧备份份数）在预览里**交替**给 0 / 2：
   * 第 1 次写回 0（工作区还干净）、第 2 次 2（假装已经攒了 10 份以上旧 .bak 被清掉），
   * 这样两种 toast 文案在浏览器里各点一次保存就能各看到一次。
   */
  let jmxWriteSeq = 0;
  /**
   * jmxgenSave 的「第几次保存同名文件」计数（契约：同名要走原生三选框）。
   * 按文件名记，一轮三拍：新建 → 取消 → 覆盖，见 jmxgenSave 的注释。
   */
  const jmxSaveHits: Record<string, number> = {};
  /**
   * 线程组基线：type 跟真后端一致（thread / setup / teardown），
   * index 是全文顺序下三类合起来的序号 —— 和 jmxScan 里那一行的 threadGroups 顺序对齐，
   * 预览里写回后才能就地更新左侧列表（不用靠重扫）。
   */
  const jmxEdit: { stamp: string; groups: any[]; assertions: any[] } = {
    stamp: 'mock-stamp-' + jmxStampSeq,
    groups: [
      { index: 0, name: 'setUp 登录准备', type: 'setup', numThreads: '1', rampUp: '0', loops: '' },
      { index: 1, name: '用户模块', type: 'thread', numThreads: '10', rampUp: '2', loops: '1', duration: '30', scheduler: true },
      { index: 2, name: '门店模块', type: 'thread', numThreads: '5', rampUp: '1', loops: '3' }
    ],
    assertions: [
      { index: 0, name: '响应断言-状态码200', testField: 'resp_code', value: '200' },
      { index: 1, name: '断言-返回体成功', testField: 'success', value: '' }
    ]
  };
  /** 每次返回新快照（真 IPC 也是深拷贝回来，界面拿这份基线算 from→to） */
  const jmxEditable = () => clone({ stamp: jmxEdit.stamp, groups: jmxEdit.groups, assertions: jmxEdit.assertions });

  /**
   * 扫描行里的线程组（预览用）。
   *
   * 数值优先取内存 editable：真机「写回 → 重扫」是重读文件，能看到刚写进去的值；
   * 预览里没有文件系统，不同步的话走静默重扫兜底时列表会看起来回退到旧值。
   * fallback 只给 editable 里没有的组（支付模块 / 模块B业务）用。
   */
  const jmxScanGroup = (name: string, type: string, enabled: boolean, fallback: any) => {
    const hit = jmxEdit.groups.find((g: any) => g.name === name && String(g.type || 'thread') === type);
    const src = hit || fallback;
    return { type, name, enabled, numThreads: src.numThreads, rampUp: src.rampUp, duration: src.duration || '', loops: src.loops, scheduler: !!src.scheduler };
  };

  /* ============================================================
   * 页面元素「实时校验」的预览实现
   *
   * 浏览器预览里没有 CDP、没有本地进程，**不假装能起浏览器**：
   * 默认五个通道一律回
   *   { ok:false, running:false, message:'浏览器预览模式不支持实时校验，请在安装版里使用' }
   * 界面把这句原文显示出来（错误态本身也就能在浏览器里验到）。
   *
   * 但面板还有十来个状态（多个匹配 / 找不到 / 不可见 / iframe / shadow DOM /
   * 会话被关掉…），只看错误态等于没验过。所以留一个**显式调试开关**：
   *   · 地址栏 `?sniff=cycle`  → 每调一次 highlight/start 走下一个场景（默认推荐）
   *   · `?sniff=ready | multi | invisible | missing | iframe | shadow | error | closed`
   *   · 运行中也可以在控制台敲 `__SNIFF_MODE = 'multi'` 即时切换
   * 不带开关 = 上面那句「不支持」（绝不自作主张起浏览器）。
   * ============================================================ */

  /** 统一返回体的「什么都不成立」版本 */
  const sniffUnsupported = () => ({
    ok: false,
    running: false,
    browser: '',
    browserChosen: '',
    url: '',
    name: '',
    mode: '',
    selector: '',
    found: 0,
    total: 0,
    visible: false,
    inIframe: false,
    reason: '',
    message: '浏览器预览模式不支持实时校验，请在安装版里使用'
  });

  /** 调试开关：优先看控制台里现敲的 __SNIFF_MODE，其次地址栏 ?sniff= */
  const sniffModeName = () => {
    try {
      const fromWindow = String((window as any).__SNIFF_MODE || '').trim();
      if (fromWindow) return fromWindow.toLowerCase();
      const q = new URLSearchParams(window.location.search).get('sniff');
      return String(q || '').trim().toLowerCase();
    } catch (e) {
      return '';
    }
  };
  const sniffDebug = () => !!sniffModeName();
  /** 装配版里起浏览器要 1~3 秒，预览里给一小段延迟，好让「启动中」这个状态看得见 */
  const sniffDelay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  let sniffRunning = false;
  let sniffStep = 0;
  let sniffUrl = '';
  let sniffName = '';
  let sniffMode = 'css';
  let sniffSelector = '';
  /**
   * 浏览器选择（v0.56）：界面传 { browser: 'auto'|'edge'|'chrome' }，默认 auto。
   * 真机上 auto 由主进程读系统默认浏览器；预览里固定按「系统默认 = chrome」演，
   * 这样用户默认 Chrome 却拉起 Edge 的那种回显差异在浏览器里也看得见。
   */
  let sniffBrowserChosen = 'auto';
  let sniffBrowser = 'chrome';

  /** 记住这次按哪个选择起的，并算回「实际用哪个」 */
  const applyBrowserChoice = (choice: any) => {
    const v = String(choice === undefined || choice === null ? '' : choice)
      .trim()
      .toLowerCase();
    sniffBrowserChosen = v === 'edge' || v === 'chrome' ? v : 'auto';
    sniffBrowser = sniffBrowserChosen === 'auto' ? 'chrome' : sniffBrowserChosen;
    return sniffBrowser;
  };

  /** 当前这次解析出的统一返回体底稿（真机里 url/name/mode/selector 是回显上次的目标） */
  const sniffBase = () => ({
    ok: true,
    running: sniffRunning,
    browser: sniffBrowser,
    browserChosen: sniffBrowserChosen,
    url: sniffUrl,
    name: sniffName,
    mode: sniffMode,
    selector: sniffSelector,
    found: 0,
    total: 0,
    visible: true,
    inIframe: false,
    reason: '',
    message: ''
  });

  /**
   * cycle 模式的九个场景，和面板文案一一对应，点一次「重新高亮 / 下一个」走一个：
   *   1 已在页面上高亮 → 2 匹配到 3 个 → 3 元素不可见 → 4 没找到 →
   *   5 iframe → 6 shadow DOM → 7 ok:false 原文 → 8 恢复正常 → 9 会话已结束
   */
  const SNIFF_STEPS: Array<() => any> = [
    () => Object.assign(sniffBase(), { found: 1, total: 1, visible: true }),
    () => Object.assign(sniffBase(), { found: 3, total: 3, visible: true }),
    () => Object.assign(sniffBase(), { found: 1, total: 1, visible: false }),
    () => Object.assign(sniffBase(), { found: 0, total: 0, visible: true, reason: 'not-found' }),
    () => Object.assign(sniffBase(), { found: 0, total: 0, visible: true, inIframe: true, reason: 'in-iframe' }),
    () => Object.assign(sniffBase(), { found: 0, total: 0, visible: true, reason: 'shadow-dom' }),
    () => Object.assign(sniffBase(), { ok: false, found: 0, message: '没找到浏览器：请先安装 Microsoft Edge' }),
    () => Object.assign(sniffBase(), { found: 1, total: 1, visible: true }),
    () => {
      sniffRunning = false;
      return Object.assign(sniffBase(), { running: false, message: '浏览器窗口已被关闭' });
    }
  ];

  const sniffResult = () => {
    const mode = sniffModeName();
    const b = sniffBase();
    if (mode === 'cycle' || mode === 'all') {
      const step = SNIFF_STEPS[sniffStep % SNIFF_STEPS.length];
      sniffStep += 1;
      return step();
    }
    if (mode === 'multi') return Object.assign(b, { found: 3, total: 3, visible: true });
    if (mode === 'invisible') return Object.assign(b, { found: 1, total: 1, visible: false });
    if (mode === 'missing' || mode === 'notfound') return Object.assign(b, { found: 0, total: 0, visible: true, reason: 'not-found' });
    if (mode === 'iframe') return Object.assign(b, { found: 0, total: 0, visible: true, inIframe: true, reason: 'in-iframe' });
    if (mode === 'shadow') return Object.assign(b, { found: 0, total: 0, visible: true, reason: 'shadow-dom' });
    if (mode === 'error') return Object.assign(b, { ok: false, found: 0, message: '没找到浏览器：请先安装 Microsoft Edge' });
    // ready / closed / 其他：正常命中一个
    return Object.assign(b, { found: 1, total: 1, visible: true });
  };

  /* ---- 命令行压测的「假跑」：预览里不能真起 JMeter，但事件流程要能走一遍 ----
   * 主进程那三个事件（jmx:run-output / phase / exit）在这里用定时器重放，
   * 形状和 electron/jmeter-run.js 完全一致，前端代码在预览里也能调到真实分支。
   */
  const jmxRunListeners: { output: any[]; phase: any[]; exit: any[] } = { output: [], phase: [], exit: [] };
  let jmxRunSeq = 0;
  let jmxRunTimers: any[] = [];

  /**
   * 预览模式的「跑批目录」：真机上是 jmeter-run 在报告根下建出来的，
   * 报告分析页的 `report:scan` 能扫到它。预览里没有真文件系统，
   * 就把跑过的目录记在内存里，扫描时一起吐出来 —— 否则「跑完点查看测试报告」
   * 这条链在预览里永远断在「预览模式只认识内置的那条」，没法验收。
   */
  /**
 * AI 接入的预览态：真机里配置存 meta、密钥加密存单独一个键。
 * 这里只记「有没有密钥」不记值，形状和真机 ai:config 的回执保持一致。
 */
const aiMock: any = {
  config: { enabled: false, provider: 'openai', baseUrl: '', model: '', timeoutMs: 8000, capabilities: {} },
  hasKey: false
};

/** 预览里 ai:config / ai:save 共用的回执（形状和真机一致） */
function aiMockSnapshot() {
  /**
   * 直接用真机的 shared/aiConfig 算 state / canCall / providers ——
   * 预览自己另写一套判断，就会出现「预览说能用了、真机还缺东西」这种最难查的差异。
   * 这里唯一跟真机不同的是：hasKey 是预览里的布尔值，没有真密钥。
   */
  const cfg = normalizeConfig(aiMock.config);
  const input = { ...cfg, hasKey: aiMock.hasKey };
  // perCapability：界面拿它决定每条能力的开关与超时（形状跟真机 ai:config 回执一致）
  const perCapability: any = {};
  for (const c of CAPABILITIES) {
    perCapability[c.key] = {
      enabled: cfg.capabilities[c.key] ? cfg.capabilities[c.key].enabled !== false : true,
      timeoutMs: (cfg.capabilities[c.key] && cfg.capabilities[c.key].timeoutMs) || 0
    };
  }
  return {
    ...cfg,
    hasKey: aiMock.hasKey,
    secureAvailable: true,
    providers: PROVIDERS,
    state: describeState(input),
    canCall: canCall(input),
    perCapability
  };
}

const mockRunDirs: string[] = [];
  const mockRunReports = () =>
    mockRunDirs.map((dir, i) =>
      Object.assign({}, MOCK_REPORTS[0], {
        dir,
        name: dir.replace(/^.*[\\/]/, ''),
        mtime: Date.now() - i * 1000,
        samples: 120,
        fails: 3,
        errRate: 2.5,
        tps: 41.2,
        durationS: 24,
        concurrency: 10,
        avg: 118,
        min: 62,
        max: 420,
        p50: 110,
        p90: 180,
        p95: 240,
        p99: 380,
        labels: [{ label: 'POST /api/v1/user/login', samples: 120, fails: 3, errRate: 2.5, avg: 118, p95: 240 }],
        warnings: [],
        files: { jtl: dir + '\\result.jtl', statistics: '', htmlIndex: dir + '\\html-report\\index.html' }
      })
    );

  const jmxRunEmit = (kind: 'output' | 'phase' | 'exit', payload: any) => {
    const list = jmxRunListeners[kind].slice();
    list.forEach((cb) => {
      try {
        cb(payload);
      } catch (e) {
        /* 订阅方自己炸了不该影响别的订阅方 */
      }
    });
  };

  const api = {
    init: async () => ({
      locked,
      version: '0.1.0-preview',
      dataDir: '(浏览器预览，无数据目录)',
      encryptionAvailable: false,
      settings: {
        // v0.81.0：这份 init 回执是手抄白名单（见下面踩坑 #100 的注释），新键必须补进来
        currentSiteId: settings.currentSiteId,
        autoLockMinutes: settings.autoLockMinutes,
        clipboardClearSeconds: settings.clipboardClearSeconds,
        autoBackup: settings.autoBackup,
        openCopyPassword: settings.openCopyPassword, closeAction: settings.closeAction,
        backupKeep: settings.backupKeep,
        hasPin: settings.hasPin,
        workspaceDir: settings.workspaceDir,
        casesDir: settings.casesDir,
        jmxDir: settings.jmxDir,
        jmeterPath: settings.jmeterPath,
        // 踩坑 #100 的老地方：这份 init 回执是手抄的白名单，加新键总会漏。
        // 漏了的表现特别好认 —— 开关点下去、后端存了、界面纹丝不动（读到的还是旧回执）。
        jmeterHideConsole: settings.jmeterHideConsole,
        reportDir: settings.reportDir,
        allureDir: settings.allureDir,
        kbDir: settings.kbDir,
        notesDir: settings.notesDir,
        projectDir: settings.projectDir,
        javaHome: settings.javaHome,
        pythonPath: settings.pythonPath,
        mvnPath: settings.mvnPath,
        themeColor: settings.themeColor,
        // 踩坑 #100 的坑口就在这一行隔壁：init 回执是手抄白名单，加键必漏。
        // weatherFx 漏了的时候表现是「下拉选了雪、存进去了、界面一点雪都没有」
        weatherFx: settings.weatherFx,
        // 同理：密度漏了的表现是「滑杆拖到 200、粒子数一点没变」
        weatherFxDensity: settings.weatherFxDensity,
        // 提示条（v0.90.0）：这两个键漏了的表现是「预览里拖了停留时长 / 关了绿条，一点反应都没有」
        tipDurationSeconds: settings.tipDurationSeconds,
        tipShowBar: settings.tipShowBar,
        // 待办到期提醒（v1.23.0）：同理，漏了的表现是「预览里关了开关 / 改了时刻，界面纹丝不动」
        todoNotify: settings.todoNotify,
        todoNotifyTime: settings.todoNotifyTime,
        // 下班时间（v1.24.0）：默认截止时刻 / 「下班前」的口径，漏了识别出来的时刻和设置页对不上
        todoDayEnd: settings.todoDayEnd,
        bgImage: settings.bgImage,
        bgOpacity: settings.bgOpacity,
        bgTextMode: settings.bgTextMode,
        bgOverlay: settings.bgOverlay,
        bgOverlayColor: settings.bgOverlayColor
      }
    }),
    lock: async () => {
      locked = true;
      return true;
    },
    unlock: async (pin: string) => {
      if (!settings.hasPin || pin === settings.pin) {
        locked = false;
        return { ok: true };
      }
      return { ok: false };
    },
    setPin: async (oldPin: string, pin: string) => {
      if (settings.hasPin && oldPin !== settings.pin) return { ok: false, message: '原密码不对' };
      if (!pin || pin.length < 4) return { ok: false, message: '密码至少 4 位' };
      settings.pin = pin;
      settings.hasPin = true;
      return { ok: true };
    },
    clearPin: async (pin: string) => {
      if (settings.hasPin && pin !== settings.pin) return { ok: false, message: '密码不对' };
      settings.hasPin = false;
      settings.pin = '';
      return { ok: true };
    },
    /**
     * 返回完整 settings（原来是白名单，加新字段就会漏 —— 踩坑 #100）。
     * 真机的 settings:get 返回的就是全部字段，预览也该一致。
     */
    settings: async () => ({ ...settings }),
    saveSettings: async (patch: any) => {
      settings = { ...settings, ...patch };
      /**
       * 和真机一致：backupKeep 会被收成 1..100 的整数，非法值回默认 10。
       * 预览里不模拟这一步的话，用户会看到「填 0 也存进去了」，
       * 而真机上会被悄悄纠正 —— 那种差异最难查。
       */
      const n = Math.floor(Number(settings.backupKeep));
      settings.backupKeep = isFinite(n) && n > 0 ? Math.max(1, Math.min(100, n)) : 10;
      // 和真机 schema 一致：只认明确的 false（含字符串 "false"），其余一律视为开启
      settings.autoBackup = settings.autoBackup !== false && settings.autoBackup !== 'false';
      /*
       * 提示停留时长同理（v0.90.0）：真机的 settings:set 之后由 publicSettings 的
       * resolveTipSeconds 收成 3~20 的整数秒，预览也得一样收 ——
       * 否则「预览里能拖到 0 秒、真机上被悄悄纠正」这种差异最难查。
       */
      const tipSeconds = Math.round(Number(settings.tipDurationSeconds));
      settings.tipDurationSeconds =
        isFinite(tipSeconds) && tipSeconds > 0 ? Math.max(3, Math.min(20, tipSeconds)) : 8;
      return { ...settings };
    },
    /**
     * 列表（**契约已冻结**）：返回 `{ items, total, truncated }`，不再是裸数组。
     *
     * total = 同过滤条件下的全量条数，truncated = 这次有没有被截。
     * mock 的数据量很小，不截断，所以恒有 total === items.length、truncated === false；
     * 真机 store.list 有 `LIMIT 5000` 的硬上限（见 electron/store.js）。
     *
     * opts（keyword / tag / favorite / includeDeleted）在 mock 里**不参与过滤** ——
     * 和改动前一致：预览的搜索与筛选一直是页面本地做的（searchIndex + useDeferredValue），
     * 这里再筛一遍反而会和真机的 SQL LIKE 语义对不上，制造第二种真相。
     */
    records: async (collection: string) => {
      // 回收站里的不出现（和真机 store.list 一致）
      const items = clone(findCollection(collection).filter((r: any) => !(r.deleted_at || 0)));
      return { items, total: items.length, truncated: false };
    },
    record: async (id: string) => {
      for (const key of Object.keys(db)) {
        const hit = db[key].find((r: any) => r.id === id && !(r.deleted_at || 0));
        if (hit) return clone(hit);
      }
      return null;
    },
    /**
     * 保存（**契约已冻结**）：新记录 / 更新都返回「完整记录 + persisted」。
     *
     * mock 没有磁盘，落盘永远不会失败，所以恒为 persisted:true。
     * 真机写盘是 400ms 防抖 + 失败只写 debug.log（评审 M 系列），
     * 所以那边可能是 false —— 界面拿到 false 时要提示「只在内存里」。
     */
    saveRecord: async (input: any) => {
      const list = findCollection(input.collection);
      // 和真实 store 一样：只把「本次新加的标签」收进配置（v1.15.4；记录上原有的旧标签不回填）
      const prev: any = input.id ? list.find((r: any) => r.id === input.id) || null : null;
      const prevTags: string[] = (prev && Array.isArray(prev.tags) ? prev.tags : []).map((t: any) => String(t || '').trim());
      for (const t of input.tags || []) {
        const s = String(t || '').trim();
        if (s && prevTags.indexOf(s) < 0 && options.tags.indexOf(s) < 0) options.tags.push(s);
      }
      const conf = (COLLECTION_MAP as any)[input.collection] || { titleField: 'name' };
      const titleField = conf.titleField || 'name';
      const title = String((input.data && input.data[titleField]) || '').trim() || '(未命名)';
      if (input.id) {
        const idx = list.findIndex((r) => r.id === input.id);
        const updated = {
          ...list[idx],
          title,
          data: clone(input.data),
          tags: input.tags || [],
          favorite: !!input.favorite,
          updated_at: now()
        };
        list[idx] = updated;
        return { ...clone(updated), persisted: true };
      }
      const created = {
        id: uid(),
        collection: input.collection,
        title,
        data: clone(input.data),
        tags: input.tags || [],
        favorite: !!input.favorite,
        deleted_at: 0,
        created_at: now(),
        updated_at: now()
      };
      list.unshift(created);
      return { ...clone(created), persisted: true };
    },
    /**
     * 落盘状态（**契约已冻结**，只读通道 `data:persistState`）。
     *
     * 预览没有磁盘，所以这里演的就是「一切正常」：ok:true、lastOkAt 取当前时间、
     * 从没失败过（failedAt / lastError 空）、attempts 为 0（没发生过真实写盘）。
     * 真机由主进程统计，字段含义见 src/platform/api.ts 的 PersistState 注释。
     */
    persistState: async () => ({
      ok: true,
      lastOkAt: now(),
      failedAt: null,
      attempts: 0,
      lastError: ''
    }),
    /** 删除 = 移入回收站（软删除），和真实 store 语义一致：只打 deleted_at */
    removeRecord: async (id: string) => {
      let hit: any = null;
      for (const key of Object.keys(db)) {
        const row = db[key].find((r: any) => r.id === id);
        if (row) {
          hit = row;
          break;
        }
      }
      if (!hit) return false;
      if (!hit.deleted_at) hit.deleted_at = now(); // 已删过不刷新时间（幂等）
      return true;
    },

    /**
     * 批量删除（v0.74.9），语义和 removeRecord 一致：只打 deleted_at。
     * 返回实际改动条数（已删过的、不存在的都不算），和主进程口径一致。
     */
    removeRecords: async (ids: string[]) => {
      const list = Array.isArray(ids) ? ids : [];
      const seen = new Set<string>();
      let removed = 0;
      for (const id of list) {
        if (seen.has(id)) continue; // 重复 id 只算一次
        seen.add(id);
        for (const key of Object.keys(db)) {
          const row = db[key].find((r: any) => r.id === id);
          if (row) {
            if (!row.deleted_at) {
              row.deleted_at = now();
              removed += 1;
            }
            break;
          }
        }
      }
      return { removed };
    },

    /** 冲突查询（v0.74.9）：按「方法 + 路径」找库里已有的接口 */
    findApiConflicts: async (payload: any) => {
      const { apiIdentityOf } = require('../shared/apiIdentity');
      const collection = String((payload && payload.collection) || 'apis');
      const items = Array.isArray(payload && payload.items) ? payload.items : [];
      const rows = (db[collection] || []).filter((r: any) => !r.deleted_at);
      const byIdentity = new Map<string, any>();
      for (const r of rows) {
        const id = apiIdentityOf(collection, r.data || {});
        if (!id) continue;
        const prev = byIdentity.get(id);
        // 同 identity 多条时取 updated_at 最新的那条
        if (!prev || (r.updated_at || 0) > (prev.updated_at || 0)) byIdentity.set(id, r);
      }
      const conflicts: any[] = [];
      for (const it of items) {
        const id = String((it && it.identity) || '');
        if (!id) continue;
        const hit = byIdentity.get(id);
        if (hit) {
          conflicts.push({
            identity: id,
            existing: { id: hit.id, title: hit.title, data: hit.data, updatedAt: hit.updated_at }
          });
        }
      }
      return { ok: true, conflicts };
    },

    /* ---- 回收站（deleted_at > 0 就是在回收站里）---- */
    trashList: async () => {
      const out: any[] = [];
      for (const key of Object.keys(db)) {
        for (const r of db[key]) if ((r.deleted_at || 0) > 0) out.push(r);
      }
      out.sort((a, b) => (b.deleted_at || 0) - (a.deleted_at || 0));
      return clone(out);
    },
    trashCount: async () => {
      let n = 0;
      for (const key of Object.keys(db)) {
        for (const r of db[key]) if ((r.deleted_at || 0) > 0) n++;
      }
      return n;
    },
    trashRestore: async (id: string) => {
      for (const key of Object.keys(db)) {
        const row = db[key].find((r: any) => r.id === id && (r.deleted_at || 0) > 0);
        if (row) {
          row.deleted_at = 0;
          return true;
        }
      }
      return false;
    },
    trashPurge: async (id: string) => {
      let found = false;
      for (const key of Object.keys(db)) {
        const before = db[key].length;
        db[key] = db[key].filter((r: any) => r.id !== id);
        if (db[key].length !== before) found = true;
      }
      if (found) linkRows = linkRows.filter((r) => r.api_id !== id);
      return found;
    },
    trashClear: async () => {
      let removed = 0;
      const purgedApis: string[] = [];
      for (const key of Object.keys(db)) {
        const keep: any[] = [];
        for (const r of db[key]) {
          if ((r.deleted_at || 0) > 0) {
            removed++;
            if (r.collection === 'apis') purgedApis.push(r.id);
          } else {
            keep.push(r);
          }
        }
        db[key] = keep;
      }
      if (purgedApis.length) linkRows = linkRows.filter((r) => purgedApis.indexOf(r.api_id) < 0);
      return { removed };
    },
    counts: async () => {
      const out: Record<string, number> = {};
      for (const key of Object.keys(db)) {
        out[key] = db[key].filter((r: any) => !(r.deleted_at || 0)).length;
      }
      return out;
    },
    copy: async (text: string) => {
      try {
        await navigator.clipboard.writeText(String(text));
      } catch (e) {
        /* 预览环境可能没有剪贴板权限 */
      }
      // 浏览器预览没有主进程定时器，不会在后台清剪贴板；回执必须如实说 0 秒
      return { ok: true, clearAfterSeconds: 0 };
    },
    openUrl: async (url: string) => {
      window.open(url, '_blank');
      return true;
    },

    /* ---- 代码调试（mock）---- */
    runnerList: async () => ({
      ok: true,
      runners: [
        { key: 'groovy', label: 'Groovy（JMeter）', desc: '用 JMeter 自带的 Groovy 跑脚本', ext: '.groovy', needs: ['java', 'jmeter'] },
        { key: 'python', label: 'Python', desc: '直接跑 Python 脚本', ext: '.py', needs: ['python'] },
        { key: 'pytest', label: 'Python（pytest）', desc: '用 pytest 跑测试文件', ext: '.py', needs: ['python'] },
        { key: 'maven', label: 'Java（Maven）', desc: '跑 Maven 项目的测试类', ext: null, needs: ['mvn', 'java'] }
      ],
      env: { java: 'C:/mock/java.exe', python: 'C:/mock/python.exe', mvn: 'C:/mock/mvn.cmd', javaHome: 'C:/mock/jdk-17', jmeter: '', playwright: { found: true, dir: 'C:/mock/ms-playwright', browsers: [{ name: 'chromium-1234', size: 427 * 1024 * 1024 }], totalSize: 427 * 1024 * 1024 } },
      jdks: [{ version: 17, home: 'C:/mock/jdk-17', name: 'jdk-17' }],
      pythons: [{ version: '3.14', path: 'C:/mock/python.exe', name: 'python' }],
      manual: { javaHome: '', pythonPath: '', mvnPath: '' }
    }),
    runnerRun: async () => ({ ok: true, runId: 'mock-run-1', cmd: 'mock', args: [], cwd: '' }),
    runnerCancel: async () => ({ ok: true }),
    projectsScan: async () => ({
      ok: true,
      root: 'D:/mock/Project',
      projects: [
        { name: 'example', dir: 'D:/mock/Project/example', type: 'maven', frameworks: [{ key: 'rest-assured', label: 'REST Assured', color: 'blue' }, { key: 'testng', label: 'TestNG', color: 'green' }], isTest: true, testDir: '' },
        { name: 'OTA-automation', dir: 'D:/mock/Project/OTA-automation', type: 'maven', frameworks: [{ key: 'playwright', label: 'Playwright', color: 'purple' }], isTest: true, testDir: '' }
      ]
    }),
    projectsTestClasses: async () => ({ ok: true, classes: ['LoginApiTest', 'RefundApiTest'] }),
    // 「在项目中定位」：预览里给一份固定的假映射，够把按钮点通；
    // 真机的映射由 electron/projects.js 的 locateTestClass 扫 src/test/java 得出
    projectsLocateTest: async (payload: any) => {
      const cls = String((payload && payload.testClass) || '').trim() || 'LoginApiTest';
      const simple = cls.split('.').filter(Boolean).pop() || cls;
      const dir = 'D:/mock/Project/example';
      return {
        ok: true,
        root: 'D:/mock/Project',
        testClass: cls,
        scanned: [dir],
        truncated: [],
        matches: [
          {
            className: simple,
            fqcn: 'com.example.' + simple,
            package: 'com.example',
            lang: 'java',
            file: dir + '/src/test/java/com/example/' + simple + '.java'
          }
        ]
      };
    },
    projectsReveal: async (file: string) => ({ ok: true, file: String(file || '') }),
    projectsPickDir: async () => ({ ok: false, canceled: true }),
    runnerOpenBrowserDir: async () => ({ ok: true, dir: 'C:/mock/ms-playwright' }),
    /**
     * 预览模式没有真实子进程，也就没有真实输出日志文件。
     *
     * 为什么不做成"假装成功"：预览里点「打开完整日志」若回 ok:true，
     * 界面会以为打开了，实际什么都没发生 —— 又是一次假成功。
     * 回一个明确的拒绝 + 原因，界面 toast 出来就是实话。
     */
    runnerOpenLog: async () => ({
      ok: false,
      code: 'LOG_NOT_ALLOWED',
      message: '预览模式没有真实日志文件'
    }),
    pickFile: async () => ({ ok: false, canceled: true }),
    pickDir: async () => ({ ok: false, canceled: true }),
    onRunnerOutput: () => () => {},
    onRunnerExit: () => () => {},

    /* ---- JMeter 脚本生成（mock）---- */
    /**
     * 预览。
     *
     * `warnings` 用**和真机同一个函数**算（`shared/jmxPresets.checkSync`），不是另写一份：
     * 预览模式下也得能看到「集合人数大于线程数 → 会卡住」这条警告，否则这个提示
     * 只有在真展示器里才出现，预览就变成了「看起来一切正常」。
     * xml 仍是固定文本（mock 不重造生成器），所以元件细节以真机为准。
     */
    jmxgenPreview: async (payload: any) => {
      // payload.syncTimer 是生成器口径 { groupSize, timeout }，**有对象就代表启用**（没有 enabled 字段）；
      // checkSync 是表单口径 { syncEnabled, syncGroupSize, syncTimeout, threads }，这里转一次。
      const st = payload && payload.syncTimer;
      const issues = st
        ? checkSync({
            syncEnabled: true,
            syncGroupSize: st.groupSize,
            syncTimeout: st.timeout,
            threads: payload && payload.threads
          })
        : [];
      /**
       * 浏览器预览里没有主进程，但生成器是纯函数 —— 直接用它算。
       * 为什么不用写死的假 XML：附加元件、断言、CSV、集合点这些都得在预览里
       * 看得见，写死的话「预览有、真机没有」这类问题在预览阶段永远发现不了。
       * 接口记录用两段占位数据（mock 里没有库），只要能体现元件挂载位置即可。
       */
      const demoApis = [
        { data: { name: '登录', method: 'POST', url: 'http://127.0.0.1:8080/api/login', headers: 'Content-Type: application/json', body: '{"user":"a"}', bodyType: 'json' } },
        { data: { name: '查询', method: 'GET', url: 'http://127.0.0.1:8080/api/list', headers: '', body: '', bodyType: 'none' } }
      ];
      const gen = generateJmx({
        apis: demoApis,
        name: (payload && payload.name) || '压测计划',
        threads: payload && payload.threads,
        rampUp: payload && payload.rampUp,
        loops: payload && payload.loops,
        duration: payload && payload.duration,
        rtLimit: payload && payload.rtLimit,
        onError: payload && payload.onError,
        csv: payload && payload.csv,
        syncTimer: payload && payload.syncTimer,
        extraElements: payload && payload.extraElements,
        nativeElements: payload && payload.nativeElements
      });
      return {
        ok: true,
        jmeterVersion: '5.6.3',
        filename: (gen && gen.filename) || '压测计划.jmx',
        xml: (gen && gen.xml) || '<?xml version="1.0" encoding="UTF-8"?>\n<jmeterTestPlan version="1.2" properties="5.0" jmeter="5.6.3">\n  <hashTree>\n  </hashTree>\n</jmeterTestPlan>\n',
        warnings: issues.map((i: any) => i.text).concat((gen && gen.warnings) || [])
      };
    },
    /**
     * 保存 jmx（**契约已冻结**）。
     *
     * 真机上同名文件已存在时会弹原生三选框（覆盖 / 另存 / 取消），mock 得能把
     * 三条分支都演出来，否则「点了取消界面却报错」这种毛病在预览里永远看不见。
     * 按文件名记次数，一轮三拍：
     *   第 1 次 → ok:true（新文件）
     *   第 2 次 → { ok:false, canceled:true }（模拟点了「取消」，**不是失败**）
     *   第 3 次 → ok:true + replaced:true（模拟点了「覆盖」），然后回到第 1 拍
     * 换个 name 就是另一个文件，从头数起。
     */
    jmxgenSave: async (payload: any) => {
      const raw = String((payload && payload.name) || '').trim() || '压测计划';
      // 和真机一样把文件名里的非法字符换掉（Windows 不让写 \ / : * ? " < > |）
      const safe = raw.replace(/[\\/:*?"<>|]/g, '_');
      const filename = /\.jmx$/i.test(safe) ? safe : safe + '.jmx';
      const n = (jmxSaveHits[filename] || 0) + 1;
      jmxSaveHits[filename] = n;
      const file = 'D:\\demo\\jmx\\' + filename;
      if (n % 3 === 2) return { ok: false, canceled: true };
      if (n % 3 === 0) return { ok: true, file, filename, replaced: true };
      return { ok: true, file, filename };
    },

    /* ---- MySQL / SQLite SQL 生成（mock）---- */
    sqlgenSnapshot: async (payload: any) => {
      const sq = payload && payload.dialect === 'sqlite';
      return {
        ok: true,
        sql: sq
          ? '-- 测试库快照（建备份表）（SQLite）\n-- mock 预览\n\n-- 快照：t_order → bak_t_order_20261124_120000\nCREATE TABLE "bak_t_order_20261124_120000" AS SELECT * FROM "t_order";\n'
          : '-- 测试库快照（建备份表）（MySQL）\n-- mock 预览\n\nUSE `test_db`;\n\n-- 快照：t_order → bak_t_order_20261124_120000\nCREATE TABLE `bak_t_order_20261124_120000` LIKE `t_order`;\nINSERT INTO `bak_t_order_20261124_120000` SELECT * FROM `t_order`;\n'
      };
    },
    sqlgenCleanup: async (payload: any) => {
      const sq = payload && payload.dialect === 'sqlite';
      return {
        ok: true,
        sql: sq
          ? '-- 测试数据清理（SQLite）\n-- mock 预览\n\nPRAGMA foreign_keys = OFF;\n\nDELETE FROM "t_order";\nDELETE FROM sqlite_sequence WHERE name = \'t_order\';\n\nPRAGMA foreign_keys = ON;\nVACUUM;\n'
          : '-- 测试数据清理（MySQL）\n-- mock 预览\n\nUSE `test_db`;\n\nDELETE FROM `t_order` WHERE create_time < \'2026-01-01\';\n'
      };
    },
    sqlgenRestore: async (payload: any) => {
      const sq = payload && payload.dialect === 'sqlite';
      return {
        ok: true,
        sql: sq
          ? '-- 测试数据还原（SQLite）\n-- mock 预览\n\nPRAGMA foreign_keys = OFF;\n\nDELETE FROM "t_order";\nINSERT INTO "t_order" SELECT * FROM "bak_t_order_20261124_120000";\n\nPRAGMA foreign_keys = ON;\n'
          : '-- 测试数据还原（MySQL）\n-- mock 预览\n\nUSE `test_db`;\n\nTRUNCATE TABLE `t_order`;\nINSERT INTO `t_order` SELECT * FROM `bak_t_order_20261124_120000`;\n'
      };
    },
    sqlgenListBackups: async () => ({ ok: true, list: [] }),

    /* ---- 代码生成（mock）---- */
    openapiPickFile: async () => ({ ok: false, canceled: true }),
    openapiParseFile: async () => ({
      ok: true,
      file: 'D:/demo/openapi.json',
      doc: { title: '示例模块', version: '1.0.0', baseUrl: '' },
      items: [
        { tmpId: 'tmp-0', name: '创建用户', method: 'POST', url: '/user', module: '用户', paramTable: '[]', body: '', bodyType: 'none' },
        { tmpId: 'tmp-1', name: '查用户', method: 'GET', url: '/user/{id}', module: '用户', paramTable: '[]', body: '', bodyType: 'none' }
      ]
    }),

    codegenTargets: async () => ({
      ok: true,
      /*
       * v0.74.4：直接返回 TARGET_META —— 唯一事实源。
       *
       * 以前这里是手写的 7 项，真实目标 13 项 —— v0.74.1 和 v0.74.4 各漏过一次，
       * 漏了不报错，只是预览里看不到新目标（真实环境正常）。
       * 现在元数据在 shared/codegenTargetMeta.js，生成器和这里读的是同一份。
       */
      targets: TARGET_META.map((t) => Object.assign({}, t))
    }),
    codegenPreview: async () => ({
      ok: true,
      filename: 'PetApiTest.java',
      code: 'package com.test.api;\n\npublic class PetApiTest {\n    @Test\n    public void testCreatePet() {\n        // mock 预览\n    }\n}\n'
    }),
    codegenSave: async () => ({ ok: false, canceled: true }),
    // 预览里没有真实文件系统：返回取消，界面走「没选到文件」的分支
    codegenPickClass: async () => ({ ok: false, canceled: true }),

    /*
     * v0.74.0 测试配置页（mock）
     * 预览模式给一份**看起来真实**的台账，否则「从台账选类」那块永远是空的，
     * 界面的排版和空态都没法看。
     */
    codegenOutputs: async () => ({
      ok: true,
      items: [
        {
          id: 1,
          fqn: 'com.how2j.LoginTest',
          className: 'LoginTest',
          packageName: 'com.how2j',
          language: 'java',
          target: 'java-playwright',
          source: 'generated',
          sourceName: 'LoginTest.java',
          createdAt: Date.now() - 3600000,
          updatedAt: Date.now() - 3600000
        },
        {
          id: 2,
          fqn: 'com.how2j.api.OrderApiTest',
          className: 'OrderApiTest',
          packageName: 'com.how2j.api',
          language: 'java',
          target: 'java-restassured',
          source: 'generated',
          sourceName: 'OrderApiTest.java',
          createdAt: Date.now() - 7200000,
          updatedAt: Date.now() - 7200000
        },
        {
          id: 3,
          fqn: 'com.how2j.smoke.SmokeTest',
          className: 'SmokeTest',
          packageName: 'com.how2j.smoke',
          language: 'java',
          target: '',
          source: 'scanned',
          sourceName: 'D:\\proj\\src\\test\\java\\com\\how2j\\smoke\\SmokeTest.java',
          createdAt: Date.now() - 86400000,
          updatedAt: Date.now() - 86400000
        }
      ]
    }),
    codegenOutputRemove: async () => ({ ok: true, removed: 1 }),
    codegenScanJava: async () => ({
      ok: false,
      message: '预览模式没有真实文件系统，扫描目录只在安装版里可用'
    }),
    configSave: async () => ({ ok: false, canceled: true }),
    /*
     * v0.74.3 配置台账（mock）
     * 给一份样例，否则代码生成页的「选择已有配置」下拉永远空着，看不出排版。
     */
    configOutputs: async () => ({
      ok: true,
      items: [
        {
          id: 1,
          filename: 'config-test.yaml',
          envName: 'test',
          language: 'both',
          blockKeys: 'env,db,accounts,browser,report',
          savedPath: 'D:\\proj\\src\\test\\resources\\config-test.yaml',
          createdAt: Date.now() - 7200000,
          updatedAt: Date.now() - 3600000
        },
        {
          id: 2,
          filename: 'config-staging.yaml',
          envName: 'staging',
          language: 'both',
          blockKeys: 'env,browser',
          savedPath: '',
          createdAt: Date.now() - 86400000,
          updatedAt: Date.now() - 86400000
        }
      ]
    }),
    configOutputRemove: async () => ({ ok: true, removed: 1 }),

    /* ---- 皮肤（mock）---- */
    skinPickImage: async () => ({ ok: false, canceled: true }),
    skinClearImage: async () => ({ ok: true }),
    skinGetImage: async () => ({ ok: true, url: '' }),

    /**
     * ---- AI 接入（mock）----
     * 预览模式**不联网**：测试连接一律回一条「预览里不真的连」的失败，
     * 免得演示时看起来像真连上了某个不存在的服务。
     * 密钥同理只记「有没有」，不存值 —— 跟真机接口的形状保持一致。
     */
    aiConfig: async () => aiMockSnapshot(),
    aiSave: async (payload: any = {}) => {
      const p = payload || {};
      if (p.enabled !== undefined) aiMock.config.enabled = p.enabled === true;
      if (p.provider !== undefined) aiMock.config.provider = p.provider;
      if (p.baseUrl !== undefined) aiMock.config.baseUrl = String(p.baseUrl || '');
      if (p.model !== undefined) aiMock.config.model = String(p.model || '');
      if (p.capabilities && typeof p.capabilities === 'object') {
        aiMock.config.capabilities = Object.assign({}, aiMock.config.capabilities, p.capabilities);
      }
      if (p.clearKey === true) aiMock.hasKey = false;
      else if (typeof p.apiKey === 'string' && p.apiKey.trim()) aiMock.hasKey = true;
      return { ok: true, error: '', config: aiMockSnapshot() };
    },
    aiTest: async () =>
      aiMock.config.enabled && aiMock.config.baseUrl
        ? { ok: false, code: 'preview', message: '预览模式不会真的联网：装到本机后点这里才会发那一次请求' }
        : { ok: false, code: 'not-configured', message: '还没开启 AI 接入，先打开开关' },
    /**
     * aiExplain —— 「让模型解释一下」（**mock**：预览模式不联网，下面这段是人写死的示例）
     *
     * 但「这个按钮该不该出现」必须和真机一致：先用 aiMockSnapshot().canCall 判，
     * 没配好就回 not-configured（预览默认 enabled=false，所以默认就走这条），
     * 于是预览里那个按钮也不会出现 —— 和真机「没配就整个消失，不是灰按钮」对得上。
     * 预览里想看到三段长什么样：去设置页把开关打开、地址和模型名填上就行。
     */
    aiExplain: async (payload: any = {}) => {
      const snap = aiMockSnapshot();
      if (!snap.canCall) {
        return {
          ok: false,
          code: 'not-configured',
          message: snap.state.text,
          sections: { causes: [], next: [], unsure: [] },
          meta: { model: snap.model || '', ms: 0, hits: '未发现需要脱敏的内容', warnings: [] }
        };
      }
      const id = String((payload && payload.id) || '');
      return {
        ok: true,
        code: 'ok',
        message: '预览模式：下面是写死的示例，不是真模型说的话（0ms）',
        sections: {
          causes: [
            '可能是断言里的预期值写成了字符串 "200"，实际拿到的是数字 200（示例）',
            '可能是这条执行关联的环境地址指向了一个已经下线的服务（示例）'
          ],
          next: [
            '先在接口记录里用同一个请求跑一次，看状态码和响应体（示例）',
            '再核对这次执行用的环境和接口记录里选的环境是不是同一个（示例）'
          ],
          unsure: [
            '记录里没写失败发生在哪一秒，偶发还是必现判断不了（示例）',
            '预览模式没有真实记录，' + (id ? '只拿到 id=' + id : '连 id 都没拿到') + '（示例）'
          ]
        },
        meta: {
          model: snap.model || '',
          ms: 0,
          hits: '预览模式：没有任何数据真的发出去',
          warnings: ['预览模式：这三段是人写死的示例，没有发任何请求']
        }
      };
    },

    /**
     * aiSuggestAssertions —— 阶段 3「断言建议」（**mock**：预览模式不联网，候选是人写死的示例）
     *
     * 「这个入口该不该出现」必须和真机同一套口径：先 aiMockSnapshot().canCall 判，
     * 没配好就回 not-configured（预览默认 enabled=false，所以默认就走这条）。
     * 三条候选故意覆盖三种 kind（json / status / time）+ 三档 confidence ——
     * 预览里才能同时看到「带来源标记的建议行」在不同置信度下长什么样。
     */
    aiSuggestAssertions: async (payload: any = {}) => {
      const snap = aiMockSnapshot();
      if (!snap.canCall) {
        return {
          ok: false,
          code: 'not-configured',
          message: snap.state.text,
          candidates: [],
          meta: { model: snap.model || '', ms: 0, hits: '未发现需要脱敏的内容', warnings: [] }
        };
      }
      const id = String((payload && payload.id) || '');
      return {
        ok: true,
        code: 'ok',
        message: '预览模式：下面是写死的 3 条示例候选，不是真模型给的（0ms）',
        candidates: [
          {
            kind: 'json',
            path: '$.code',
            expect: '0',
            reason: '业务码是最稳的契约：它不为 0 这条接口就算失败（示例）',
            confidence: 'high'
          },
          {
            kind: 'status',
            path: '',
            expect: '200',
            reason: 'HTTP 200 是正常返回，先断言它能挡掉一半的环境问题（示例）',
            confidence: 'mid'
          },
          {
            kind: 'time',
            path: '',
            expect: '2000',
            reason: '耗时上限只能算「看一眼」，机器慢时会误报，所以给 low（示例）',
            confidence: 'low'
          }
        ],
        meta: {
          model: snap.model || '',
          ms: 0,
          hits: '预览模式：没有任何数据真的发出去',
          warnings: ['预览模式：这 3 条候选是人写死的示例，没有发任何请求' + (id ? '（记录 id=' + id + '）' : '')]
        }
      };
    },

    /**
     * aiSuggestLocators —— 阶段 4「元素定位建议」（**mock**：预览模式不联网，候选是人写死的示例）
     *
     * 「这个入口该不该出现」必须和真机同一套口径：先 aiMockSnapshot().canCall 判，
     * 没配好就回 not-configured（预览默认 enabled=false，所以默认就走这条），
     * 于是页面元素编辑器工具栏上那个「AI 定位建议」按钮也不会出现 ——
     * 和真机「canCall 为假时整块不渲染」对得上。
     *
     * 三条候选故意覆盖三种**校验结果**（预览里才能把「能采纳 / 不能用」两种长相都看到）：
     *   ① css：假设页面上只有一个 → 命中 1 个 → 可采纳；
     *   ② xpath：同上；
     *   ③ css：故意给一个很宽的选择器（`button`）→ 命中多个 → 界面必须明确写「不能用」。
     * 真正的命中个数由界面向 sniffStart / sniffHighlight 问（预览里要带 ?sniff=... 才有回执）。
     */
    aiSuggestLocators: async (payload: any = {}) => {
      const snap = aiMockSnapshot();
      if (!snap.canCall) {
        return {
          ok: false,
          code: 'not-configured',
          message: snap.state.text,
          candidates: [],
          meta: { model: snap.model || '', ms: 0, hits: '未发现需要脱敏的内容', warnings: [] }
        };
      }
      const html = String((payload && payload.html) || '');
      if (!html.trim()) {
        return {
          ok: false,
          code: 'no-html',
          message: '还没有粘 HTML 片段（预览模式）：从 DevTools 里把目标元素那一块复制出来再试',
          candidates: [],
          meta: { model: snap.model || '', ms: 0, hits: '未发现需要脱敏的内容', warnings: [] }
        };
      }
      return {
        ok: true,
        code: 'ok',
        message: '预览模式：下面是写死的 3 条示例候选，不是真模型给的（0ms）',
        candidates: [
          { mode: 'css', selector: '#username', reason: 'input 上有唯一的 id，是最省事也最稳的定位（示例）' },
          { mode: 'xpath', selector: '//form[@id="loginForm"]//input[@name="username"]', reason: '挂在表单上，表单换了外层结构也不受影响（示例）' },
          { mode: 'css', selector: 'button', reason: '故意给一个很宽的选择器：预览里用来看「命中多个 = 不能用」长什么样（示例）' }
        ],
        meta: {
          model: snap.model || '',
          ms: 0,
          hits: '预览模式：没有任何数据真的发出去',
          warnings: ['预览模式：这 3 条候选是人写死的示例，没有发任何请求']
        }
      };
    },

    /**
     * aiClusterNotes —— 阶段 5「压测报告解读」（**mock**：预览模式不联网，注脚是人写死的示例）
     *
     * 「这个入口该不该出现」必须和真机同一套口径：先 aiMockSnapshot().canCall 判，
     * 没配好就回 not-configured（预览默认 enabled=false，所以默认就走这条），
     * 于是预览里那块注脚入口也不会出现 —— 和真机「没配就整块不渲染」对得上。
     * 预览想看到注脚长什么样：去设置页把开关打开、地址和模型名填上，再来报告页点一下。
     *
     * 三条注脚故意挂在前 3 个聚类的 key 上（跟真机一样按 key 对号）：
     * 预览里才能同时看到「有注脚 / 没注脚」两种聚类卡片长什么样。
     * 预览里也**不动聚类结论**：命中数、pattern 原样来自 allureParse 的 mock。
     */
    aiClusterNotes: async (payload: any = {}) => {
      const snap = aiMockSnapshot();
      if (!snap.canCall) {
        return {
          ok: false,
          code: 'not-configured',
          message: snap.state.text,
          notes: [],
          meta: { model: snap.model || '', ms: 0, hits: '未发现需要脱敏的内容', warnings: [] }
        };
      }
      const list = Array.isArray(payload && payload.clusters) ? payload.clusters : [];
      if (!list.length) {
        return {
          ok: false,
          code: 'no-clusters',
          message: '没有失败聚类可解读（预览模式：报告页还没有解析出聚类结果）',
          notes: [],
          meta: { model: snap.model || '', ms: 0, hits: '预览模式：没有任何数据真的发出去', warnings: [] }
        };
      }
      const picked = list.slice(0, 3).map((c: any) => String((c && c.key) || '')).filter(Boolean);
      /* 注脚正文不以「大概率 / 先看」开头：界面上那两行已经有这两个前缀了（真机提示词也是这么要求的） */
      const notes = picked.map((key: string, i: number) => ({
        key,
        note:
          i === 0
            ? '测试代码里的空指针：断言拿到 null 就往下走，先崩在取属性那一步（示例）'
            : i === 1
              ? '连接层面的问题：建连阶段就超时，请求根本没到服务端（示例）'
              : '断言值与实际返回值的类型不一致，比如字符串 "200" 对数字 200（示例）',
        where:
          i === 0
            ? '这条用例的失败堆栈第一行，再对上断言的预期值与实际值（示例）'
            : i === 1
              ? '聚合报告里这一类用例的 Average 与 P90，再看网关日志同一时间段的 502（示例）'
              : '响应体里的 code 字段，再核对接入时的断言配置（示例）'
      }));
      return {
        ok: true,
        code: 'ok',
        message: '预览模式：下面是写死的 ' + notes.length + ' 条示例注脚，不是真模型说的（0ms）',
        notes,
        meta: {
          model: snap.model || '',
          ms: 0,
          hits: '预览模式：没有任何数据真的发出去',
          warnings: ['预览模式：这几条注脚是人写死的示例，没有发任何请求']
        }
      };
    },

    /**
     * aiReviewIntent —— 第一批只读 AI（代码生成意图审查，**mock**）
     *
     * 入参空时回 no-code / no-steps，与真机同一套 code；成功回 2 条写死的示例问题。
     */
    aiReviewIntent: async (payload: any = {}) => {
      const snap = aiMockSnapshot();
      if (!snap.canCall) {
        return {
          ok: false,
          code: 'not-configured',
          message: snap.state.text,
          issues: [],
          meta: { model: snap.model || '', ms: 0, hits: '未发现需要脱敏的内容', warnings: [] }
        };
      }
      const code = String((payload && payload.code) || '');
      if (!code.trim()) {
        return {
          ok: false,
          code: 'no-code',
          message: '还没有生成代码可审查（预览模式）：先在积木区拼好步骤、生成预览再来',
          issues: [],
          meta: { model: snap.model || '', ms: 0, hits: '未发现需要脱敏的内容', warnings: [] }
        };
      }
      if (!Array.isArray(payload && payload.steps) || !payload.steps.length) {
        return {
          ok: false,
          code: 'no-steps',
          message: '还没有步骤列表（预览模式）：没有想做什么就没法判断对错',
          issues: [],
          meta: { model: snap.model || '', ms: 0, hits: '未发现需要脱敏的内容', warnings: [] }
        };
      }
      return {
        ok: true,
        code: 'ok',
        message: '预览模式：下面是写死的 2 条示例问题，不是真模型给的（0ms）',
        issues: [
          { line: 1, problem: '步骤里要填「用户名」，代码里看不到对应的 fill（示例）', fix: '在点登录前补一条 fill 用户名（示例）' },
          { line: 2, problem: '意图里要求断言登录后跳转，代码里没有这一句（示例）', fix: '补一条断言 URL 的 step（示例）' }
        ],
        meta: {
          model: snap.model || '',
          ms: 0,
          hits: '预览模式：没有任何数据真的发出去',
          warnings: ['预览模式：这 2 条问题是人写死的示例，没有发任何请求']
        }
      };
    },

    /**
     * aiExplainOutput —— 第一批只读 AI（代码调试输出解释，**mock**）
     *
     * 入参空时回 no-output；成功回三段写死的示例。
     */
    aiExplainOutput: async (payload: any = {}) => {
      const snap = aiMockSnapshot();
      if (!snap.canCall) {
        return {
          ok: false,
          code: 'not-configured',
          message: snap.state.text,
          sections: { causes: [], next: [], unsure: [] },
          meta: { model: snap.model || '', ms: 0, hits: '未发现需要脱敏的内容', warnings: [] }
        };
      }
      const output = String((payload && payload.output) || '');
      if (!output.trim()) {
        return {
          ok: false,
          code: 'no-output',
          message: '还没有运行输出可解释（预览模式）：先在代码调试页跑一次再来',
          sections: { causes: [], next: [], unsure: [] },
          meta: { model: snap.model || '', ms: 0, hits: '未发现需要脱敏的内容', warnings: [] }
        };
      }
      return {
        ok: true,
        code: 'ok',
        message: '预览模式：下面是写死的三段示例，不是真模型给的（0ms）',
        sections: {
          causes: ['可能是目标元素没找到：输出里出现 TimeoutError 等定位失败（示例）', '运行文件可能没跑到最后一步（示例）'],
          next: ['去页面确认元素定位器还在不在（示例）', '用 --headed 再跑一次看卡在哪一步（示例）'],
          unsure: ['示例里没有真实堆栈行号，需要真跑一次才能定位（示例）']
        },
        meta: {
          model: snap.model || '',
          ms: 0,
          hits: '预览模式：没有任何数据真的发出去',
          warnings: ['预览模式：这三段解释是人写死的示例，没有发任何请求']
        }
      };
    },

    /**
     * aiReviewJmx —— 第一批只读 AI（脚本生成 JMX 审查，**mock**）
     *
     * 入参空时回 no-xml；成功回 2 条写死的示例问题。
     */
    aiReviewJmx: async (payload: any = {}) => {
      const snap = aiMockSnapshot();
      if (!snap.canCall) {
        return {
          ok: false,
          code: 'not-configured',
          message: snap.state.text,
          issues: [],
          meta: { model: snap.model || '', ms: 0, hits: '未发现需要脱敏的内容', warnings: [] }
        };
      }
      const xml = String((payload && payload.xml) || '');
      if (!xml.trim()) {
        return {
          ok: false,
          code: 'no-xml',
          message: '还没有 JMX 脚本可审查（预览模式）：先在脚本生成页生成一份 .jmx 再来',
          issues: [],
          meta: { model: snap.model || '', ms: 0, hits: '未发现需要脱敏的内容', warnings: [] }
        };
      }
      /*
       * v1.11.0：JMX 审查可以带可选 edit。预览版的 editable 来自上面同一份 jmxEdit，
       * 所以这里按**当前内存值**造一条真能应用的示例（from 对得上、白名单内），其余仍是只读示例。
       * 写回仍走 jmxWriteback（内存模拟），不另开写入口。
       */
      const ed: any = jmxEditable();
      const tg: any = (ed.groups || []).find((g: any) => Number(g.index) === 1 && String(g.numThreads) !== '') || null;
      const curN = tg ? Number(tg.numThreads) : NaN;
      const canEditThread = !!(tg && Number.isFinite(curN) && curN >= 1 && curN + 10 <= 1000000);
      const issues: any[] = [
        canEditThread
          ? {
              line: 0,
              problem: '线程组「' + tg.name + '」的线程数 ' + curN + ' 看起来偏小（示例）',
              fix: '把线程数改成 ' + (curN + 10) + '（示例，可按需调整）',
              edit: { kind: 'thread', index: Number(tg.index), name: String(tg.name), field: 'numThreads', from: curN, to: curN + 10 }
            }
          : { line: 0, problem: '某个线程组的线程数看起来偏小（示例）', fix: '按目标并发调整线程数（示例）' },
        { line: 0, problem: '断言引用了变量，但前置提取器不存在（示例）', fix: '补一个正则提取器或改成固定值（示例，这条只有只读建议）' }
      ];
      return {
        ok: true,
        code: 'ok',
        message: '预览模式：下面是 2 条示例问题（不是真模型给的，0ms）；第一条带可应用的示例 edit，第二条只能手动改',
        issues,
        meta: {
          model: snap.model || '',
          ms: 0,
          hits: '预览模式：没有任何数据真的发出去',
          warnings: ['预览模式：这 2 条问题是人写死的示例，没有发任何请求']
        }
      };
    },

    /**
     * aiReviewConfig —— 第二批只读 AI（测试配置检查，**mock**）
     *
     * 入参空时回 no-config；成功回 2 条写死的示例问题（一条 yaml、一条 testng）。
     */
    aiReviewConfig: async (payload: any = {}) => {
      const snap = aiMockSnapshot();
      if (!snap.canCall) {
        return {
          ok: false,
          code: 'not-configured',
          message: snap.state.text,
          issues: [],
          meta: { model: snap.model || '', ms: 0, hits: '未发现需要脱敏的内容', warnings: [] }
        };
      }
      const yaml = String((payload && payload.yaml) || '');
      if (!yaml.trim()) {
        return {
          ok: false,
          code: 'no-config',
          message: '还没有 config.yaml 原文可检查（预览模式）：先在测试配置页生成一次配置再来',
          issues: [],
          meta: { model: snap.model || '', ms: 0, hits: '未发现需要脱敏的内容', warnings: [] }
        };
      }
      const issues: any[] = [
        { part: 'yaml', line: 0, problem: 'baseUrl 写成了固定外网地址，换环境时容易忘改（示例）', fix: '改用环境变量或配置项，不要写死地址（示例）' }
      ];
      if (String((payload && payload.testng) || '').trim()) {
        issues.push({ part: 'testng', line: 0, problem: 'suite 里 parallel 与 thread-count 设置可能不匹配（示例）', fix: '确认并发模式后再决定 thread-count（示例）' });
      }
      return {
        ok: true,
        code: 'ok',
        message: '预览模式：下面是写死的 ' + issues.length + ' 条示例问题，不是真模型给的（0ms）',
        issues,
        meta: {
          model: snap.model || '',
          ms: 0,
          hits: '预览模式：没有任何数据真的发出去',
          warnings: ['预览模式：这些问题是人写死的示例，没有发任何请求']
        }
      };
    },

    /**
     * aiDraftFlow —— 第二批只读 AI（流程模板草稿，**mock**）
     *
     * 入参空时回 no-description；成功回一份写死的两步草稿（不落库）。
     */
    aiDraftFlow: async (payload: any = {}) => {
      const snap = aiMockSnapshot();
      if (!snap.canCall) {
        return {
          ok: false,
          code: 'not-configured',
          message: snap.state.text,
          draft: null,
          meta: { model: snap.model || '', ms: 0, hits: '未发现需要脱敏的内容', warnings: [] }
        };
      }
      const description = String((payload && payload.description) || '');
      if (!description.trim()) {
        return {
          ok: false,
          code: 'no-description',
          message: '先用一句话描述你想做的流程（预览模式）',
          draft: null,
          meta: { model: snap.model || '', ms: 0, hits: '未发现需要脱敏的内容', warnings: [] }
        };
      }
      const kind = payload && payload.kind === 'api' ? 'api' : 'ui';
      const steps = kind === 'api'
        ? [
            {
              actionId: 'call',
              action: '调用接口',
              // v1.9.0：接口草稿把 method/path 等快照一并放进 call 的 params（不只是 apiId/as）
              params: {
                apiId: '（示例接口）',
                as: 'resp',
                apiName: '示例接口',
                method: 'POST',
                path: '/api/login',
                headers: 'Content-Type: application/json',
                body: '{"username":"demo","password":"demo"}'
              }
            },
            { actionId: 'assert-status', action: '断言状态码', params: { from: 'resp', code: '200' } }
          ]
        : [
            { actionId: 'goto', action: '打开地址', params: { url: 'https://example.com' } },
            { actionId: 'click', action: '点击元素', params: { el: '登录按钮' } }
          ];
      return {
        ok: true,
        code: 'ok',
        message: '预览模式：下面是一份写死的示例草稿，不是真模型给的（0ms）；只是草稿，不会自动保存',
        draft: {
          name: '示例草稿',
          kind,
          pageName: String((payload && payload.pageName) || ''),
          note: '预览模式：步骤和参数都是写死的示例，请在真实模式下重新草拟',
          steps
        },
        meta: {
          model: snap.model || '',
          ms: 0,
          hits: '预览模式：没有任何数据真的发出去',
          warnings: ['预览模式：这份草稿是人写死的示例，没有发任何请求']
        }
      };
    },

    /* ---- Allure 报告（mock）---- */
    allureScan: async () => ({ ok: true, dirs: ['D:/mock/Project/example/allure-results'] }),
    allurePickDir: async () => ({ ok: false, canceled: true }),
    allureParse: async () => ({
      ok: true,
      dir: 'D:/mock/Project/example/allure-results',
      tests: [
        { id: '1', name: '正确用户名和密码登录成功', fullName: 't1', status: 'passed', message: '', trace: '', suite: '登录', testClass: 'LoginApiTest', testMethod: 'testLogin', feature: '登录', severity: 'normal', duration: 1200, attachments: [], steps: [{ name: '构造登录请求体', status: 'passed', duration: 300, steps: [], attachments: [] }, { name: 'POST /api/login', status: 'passed', duration: 620, steps: [], attachments: [] }, { name: '断言 code=0 且 token 非空', status: 'passed', duration: 280, steps: [], attachments: [] }], stepSummary: { total: 3, passed: 3, failed: 0, skipped: 0, broken: 0 }, firstFailedStep: '' },
        { id: '2', name: '空用户名登录失败', fullName: 't2', status: 'broken', message: 'Cannot invoke "Response.getStatusCode()" because "response" is null', trace: 'java.lang.NullPointerException: Cannot invoke "Response.getStatusCode()" because "response" is null\n\tat com.example.LoginApiTest.testEmpty(LoginApiTest.java:42)\n\tat java.base/jdk.internal.reflect.NativeMethodAccessorImpl.invoke0(Native Method)', suite: '登录', testClass: 'LoginApiTest', testMethod: 'testEmpty', feature: '登录', severity: 'normal', duration: 3000, attachments: [], steps: [{ name: '构造 username="" 的请求体', status: 'passed', duration: 240, steps: [], attachments: [] }, { name: 'POST /api/login', status: 'passed', duration: 900, steps: [], attachments: [] }, { name: '断言 HTTP 400', status: 'broken', duration: 1860, steps: [{ name: '读取响应状态码', status: 'broken', duration: 1800, steps: [], attachments: [{ name: '接口响应', source: 'mock-attach-1', type: 'text/plain' }] }], attachments: [] }], stepSummary: { total: 4, passed: 2, failed: 0, skipped: 0, broken: 2 }, firstFailedStep: '断言 HTTP 400' },
        { id: '3', name: '错误密码登录失败', fullName: 't3', status: 'broken', message: 'Cannot invoke "Response.getStatusCode()" because "response" is null', trace: '', suite: '登录', testClass: 'LoginApiTest', testMethod: 'testWrong', feature: '登录', severity: 'normal', duration: 2800, attachments: [], steps: [{ name: '构造错误密码请求体', status: 'passed', duration: 220, steps: [], attachments: [] }, { name: 'POST /api/login', status: 'passed', duration: 780, steps: [], attachments: [] }, { name: '断言 HTTP 401', status: 'broken', duration: 1800, steps: [], attachments: [] }], stepSummary: { total: 3, passed: 2, failed: 0, skipped: 0, broken: 1 }, firstFailedStep: '断言 HTTP 401' }
      ],
      summary: { total: 3, passed: 1, failed: 0, broken: 2, skipped: 0, unknown: 0, duration: 7000 },
      clusters: [
        { key: 'k1', pattern: 'Cannot invoke "<STR>" because "<STR>" is null', count: 2, sample: 'Cannot invoke "Response.getStatusCode()" because "response" is null', tests: [{ id: '2', name: '空用户名登录失败', status: 'broken' }, { id: '3', name: '错误密码登录失败', status: 'broken' }] }
      ]
    }),
      /** v1.16.0 预览桩：接口记录「发一次」—— 固定回一份 200 的示例响应（不真发请求） */
  sendApi: async (payload: any) => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    durationMs: 128,
    sizeBytes: 128,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: 0, message: 'ok', data: { orderNo: 'SO202612260001', amount: '99.90' } }),
    truncated: false,
    url: String((payload && payload.url) || '')
  }),
  /** v1.16.0 预览桩：全局快捷窗事件（预览里没有主进程热键，永远不触发） */
  /**
   * v1.16.1 预览桩：把订阅回调挂到 globalThis.__ttQuickSearch 上，
   * 浏览器预览 / 走查脚本可以 `window.__ttQuickSearch()` 手动触发一次「快捷窗打开」。
   * 真机走的是 preload 的 ipcRenderer.on('palette:open')，与这里无关。
   */
  onQuickSearch: (cb: any) => {
    const g: any = globalThis;
    g.__ttQuickSearch = typeof cb === 'function' ? cb : null;
    return () => {
      if (g.__ttQuickSearch === cb) g.__ttQuickSearch = null;
    };
  },
  /**
   * v1.23.0 预览桩：待办提醒通知被点击（预览里没有主进程系统通知，永远不自动触发）。
   * 走查脚本可 `window.__ttOpenTodos()` 手动触发，验证「点击通知 → 跳待办看板」。
   * 真机走 preload 的 ipcRenderer.on('todos:open')，与这里无关。
   */
  onOpenTodos: (cb: any) => {
    const g: any = globalThis;
    g.__ttOpenTodos = typeof cb === 'function' ? cb : null;
    return () => {
      if (g.__ttOpenTodos === cb) g.__ttOpenTodos = null;
    };
  },
  allureFlaky: async () => ({ ok: true, runs: 2, flaky: [{ fullName: 't1', name: '正确用户名和密码登录成功', history: ['passed', 'failed', 'passed'], flaky: true }], errors: [] }),
    allureArchive: async (payload: any) => ({
      ok: true,
      // 预览里不落库，给个假 id 让「去测试执行看看」的跳转能跑通
      id: 'r_mock_allure_archive',
      name: (payload && payload.name) || 'Allure 归档-11-25 09:40',
      kind: (payload && payload.kind) || 'api',
      result: payload && Number(payload.failCount) > 0 ? 'bad' : 'ok',
      dir: (payload && payload.dir) || 'D:/mock/Project/example/allure-results',
      duplicated: false,
      duplicates: 0,
      counts: {
        total: Number((payload && payload.total) || 3),
        passCount: Number((payload && payload.passCount) || 1),
        failCount: Number((payload && payload.failCount) || 2),
        skipped: 0,
        duration: Number((payload && payload.duration) || 7000)
      }
    }),

    /**
     * 一次执行里的用例明细（**契约已冻结**，只读通道 `runs:cases`）。
     *
     * 入参 runId 就是 runs 集合里的记录 id（r1 / r2）。找不到就回空数组 ——
     * 真机上也一样：没有这次执行，就没有它的用例，界面该显示空态而不是编数据。
     */
    runsCases: async (runId: string) => {
      const run = (db['runs'] || []).find((r: any) => r && r.id === runId);
      if (!run) return [];
      return mockRunCases(run);
    },

    /* ---- 代码体检（mock）---- */
    codescanCoverage: async () => ({
      ok: true,
      total: 5,
      covered: 3,
      scannedFiles: 12,
      uncovered: [
        { id: 'u1', name: '删除用户', method: 'DELETE', url: '/api/v1/user/{id}', module: '用户', hits: 0, files: [] },
        { id: 'u2', name: '导出报表', method: 'GET', url: '/api/v1/report/export', module: '报表', hits: 0, files: [] }
      ],
      coveredList: [
        { id: 'c1', name: '登录', method: 'POST', url: '/api/login', module: '认证', hits: 2, files: ['D:/mock/Project/example/AuthClient.java'] },
        { id: 'c2', name: '查用户', method: 'GET', url: '/api/v1/user', module: '用户', hits: 1, files: ['D:/mock/Project/example/UserClient.java'] },
        { id: 'c3', name: '退款', method: 'POST', url: '/api/v1/refund', module: '退款', hits: 3, files: ['D:/mock/Project/example/RefundClient.java'] }
      ],
      codePaths: []
    }),
    codescanHardcoded: async () => ({
      ok: true,
      scannedFiles: 12,
      summary: { high: 1, medium: 2, low: 1, total: 4 },
      issues: [
        { rule: 'hardcoded-password', label: '硬编码密码', severity: 'high', hint: '密码应放配置/环境变量', file: 'D:/mock/Project/example/LoginApiTest.java', line: 38, snippet: 'correctPassword = "admin123";' },
        { rule: 'sleep', label: '硬编码 sleep', severity: 'medium', hint: 'sleep 会让测试变慢且不稳定', file: 'D:/mock/Project/example/BaseApiTest.java', line: 64, snippet: 'Thread.sleep(1000L * attempt);' },
        { rule: 'sleep', label: '硬编码 sleep', severity: 'medium', hint: 'sleep 会让测试变慢且不稳定', file: 'D:/mock/Project/example/BaseApiTest.java', line: 75, snippet: 'Thread.sleep(1000L * attempt);' },
        { rule: 'absolute-xpath', label: '绝对 XPath', severity: 'low', hint: '绝对 XPath 极易失效', file: 'D:/mock/Project/example/LoginPage.java', line: 12, snippet: 'By.xpath("/html/body/div[1]/span")' }
      ]
    }),
    dataGenFile: async (payload: any) => {
      if (!payload || !payload.count) return { ok: false, message: '参数错' };
      return { ok: true, file: 'D:/demo/multi-data-' + payload.count + '-2026-11-24.csv', count: payload.count, bytes: payload.count * 20 };
    },
    dataOpenWorkspace: async () => ({ ok: true }),

    runnerDetect: async () => ({
      node: { ok: true, path: 'C:/mock/node.exe', viaElectron: false },
      python: { ok: true, path: 'C:/mock/python.exe' },
      java: { ok: true, java: 'C:/mock/jdk-17/bin/java.exe', javac: 'C:/mock/jdk-17/bin/javac.exe' },
      supported: ['javascript', 'python', 'java']
    }),

    importTemplate: async (collection?: string) => {
      const conf: any = collection ? (COLLECTION_MAP as any)[collection] : null;
      if (!conf) return { ok: false, message: '不认识的集合：' + (collection || '(空)') };
      const text = buildTemplate(conf);
      const name = templateFileName(conf);
      const blob = new Blob([text], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      return { ok: true, file: name, count: 1, bytes: blob.size, collection: conf.key };
    },

    demoCount: async () => ({ ok: true, count: 11 }),
    demoClear: async () => ({ ok: true, removed: 11, errors: [] }),
    demoPaths: async () => ({
      ok: true,
      project: 'D:/demo/demo-project',
      allure: 'D:/demo/demo-allure-results'
    }),

    codescanModules: async () => ({
      ok: true,
      kind: 'api',
      total: 5,
      noModule: 0,
      modules: [
        { name: '认证', count: 2 },
        { name: '订单', count: 2 },
        { name: '退款', count: 1 }
      ]
    }),

    codescanRules: async () => ({
      ok: true,
      total: 17,
      packs: [
        { id: 'audit', label: '代码体检', count: 12 },
        { id: 'coverage', label: '接口覆盖取数', count: 5 }
      ],
      rules: [
        { id: 'ui-hard-sleep', pack: 'audit', category: 'ui', severity: 'medium', title: '硬编码等待', desc: '写死 sleep / waitForTimeout：慢机器上偶发失败，快机器上白等。改成显式等待或轮询条件。' },
        { id: 'ui-abs-xpath', pack: 'audit', category: 'ui', severity: 'low', title: '绝对 XPath', desc: '以 /html/body 开头的绝对路径，页面结构一变就整条失效。改用相对定位或 data-testid。' },
        { id: 'ui-deep-css', pack: 'audit', category: 'ui', severity: 'low', title: '深层 CSS 选择器', desc: '四级以上 a > b > c > d > e 对 DOM 层级高度敏感，加一层包裹就全挂。' },
        { id: 'ui-fragile-locator', pack: 'audit', category: 'ui', severity: 'medium', title: '按下标定位', desc: '用 [n] / :nth-child 按下标取元素，列表插一个节点就错位。改用 data-testid。' },
        { id: 'ui-text-locator', pack: 'audit', category: 'ui', severity: 'low', title: '按界面文案定位', desc: 'linkText / By.text 依赖文案，改个文案或被翻译就挂。改用 data-testid。' },
        { id: 'sec-hardcoded-url', pack: 'audit', category: 'secret', severity: 'medium', title: '硬编码地址', desc: '把环境地址写进代码，换环境要改代码。改成配置或变量占位。' },
        { id: 'sec-token-literal', pack: 'audit', category: 'secret', severity: 'high', title: '硬编码令牌', desc: 'token / secret / apiKey 直接写字符串，提交进仓库即泄露。' },
        { id: 'sec-password-literal', pack: 'audit', category: 'secret', severity: 'high', title: '硬编码口令', desc: 'password / pwd 写成字面量，等于把测试账号公开。' },
        { id: 'sec-intranet-ip', pack: 'audit', category: 'secret', severity: 'medium', title: '内网 IP 直连', desc: '10./192.168./172.16-31. 网段写死，换环境即不可用。' },
        { id: 'assert-status-only', pack: 'audit', category: 'assert', severity: 'medium', title: '只断言状态码', desc: '只校验 HTTP 状态码，不校验响应体：200 但业务 code=500 时抓不到。' },
        { id: 'assert-truthy-only', pack: 'audit', category: 'assert', severity: 'medium', title: '只判真假', desc: 'assert xxx 只是「有值/非空」，证明不了「值对」。' },
        { id: 'assert-no-assertion', pack: 'audit', category: 'assert', severity: 'high', title: '断言缺失', desc: '测试方法里一条断言都没有：这条用例永远「通过」，等于没测。' },
        { id: 'cov-spring-mapping', pack: 'coverage', category: 'coverage', severity: 'low', title: 'Spring 映射路径', desc: '@GetMapping/@PostMapping 上的路径原文。' },
        { id: 'cov-restassured', pack: 'coverage', category: 'coverage', severity: 'low', title: '链式客户端调用', desc: 'RestAssured / axios 的 .get("/x") 链式调用。' },
        { id: 'cov-python-requests', pack: 'coverage', category: 'coverage', severity: 'low', title: 'Python requests 调用', desc: 'requests.get/post/put/delete("…")。' },
        { id: 'cov-url-literal', pack: 'coverage', category: 'coverage', severity: 'low', title: '.url("/x") 字面量', desc: 'HttpRequest.url("/x") 这类显式设置路径的写法。' },
        { id: 'cov-path-literal', pack: 'coverage', category: 'coverage', severity: 'low', title: '路径字面量', desc: '任何形如 "/api/..." 的字符串字面量，以及 page.goto 的路径。' }
      ]
    }),

    codescanDeps: async () => ({
      ok: true,
      poms: 1,
      reqs: 0,
      summary: { high: 1, medium: 2, low: 0, total: 3 },
      issues: [
        {
          kind: 'maven-version-conflict',
          severity: 'high',
          title: '同一依赖声明了不同版本',
          detail: 'org.junit:junit-jupiter → 5.9.0 / 5.10.0',
          file: 'pom.xml'
        },
        {
          kind: 'maven-duplicate',
          severity: 'medium',
          title: '依赖声明了多次',
          detail: 'org.junit:junit-jupiter 在同一个 pom 里出现 2 次',
          file: 'pom.xml'
        },
        {
          kind: 'pip-duplicate',
          severity: 'medium',
          title: '同一个 requirements 里包重复',
          detail: 'requests 出现 2 次',
          file: 'requirements.txt'
        }
      ]
    }),
    codescanPickDir: async () => ({ ok: false, canceled: true }),
    hash: async (algo: string, text: string) => {
      const map: Record<string, string> = { md5: 'SHA-256', sha1: 'SHA-1', sha256: 'SHA-256', sha512: 'SHA-512' };
      const buf = await crypto.subtle.digest(map[algo] || 'SHA-256', new TextEncoder().encode(text));
      return Array.from(new Uint8Array(buf))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    },
    backupNow: async () => ({ file: '(预览模式无备份)' }),
    backups: async () => [],
    openDataDir: async () => '',
    getOptions: async () => clone(options),
    saveOptions: async (key: string, items: any[]) => {
      const clean = (items || [])
        .map((it: any) => (typeof it === 'string' ? it.trim() : it))
        .filter(Boolean);
      (options as any)[key] = clean;
      return clone(options);
    },
    /** v1.15.4：删标签前先数一下还有多少条未删除记录带着它（只读） */
    tagUsage: async (tag: string) => {
      const t = String(tag === undefined || tag === null ? '' : tag).trim();
      let count = 0;
      if (t) {
        for (const key of Object.keys(db)) {
          for (const r of db[key] || []) {
            if (r && r.deleted_at) continue;
            const arr: any[] = r && Array.isArray(r.tags) ? r.tags : [];
            if (arr.some((x: any) => String(x).trim() === t)) count++;
          }
        }
      }
      return { tag: t, count };
    },
    /** v1.15.4：连记录带候选一起清掉一个标签（预览没有磁盘，不产生真实备份文件） */
    tagPurge: async (tag: string) => {
      const t = String(tag === undefined || tag === null ? '' : tag).trim();
      if (!t) return { ok: false, code: 'BAD_TAG', message: '标签名不能为空' };
      let removed = 0;
      for (const key of Object.keys(db)) {
        for (const r of db[key] || []) {
          if (!r || r.deleted_at) continue;
          const arr: any[] = Array.isArray(r.tags) ? r.tags : [];
          if (arr.some((x: any) => String(x).trim() === t)) {
            r.tags = arr.filter((x: any) => String(x).trim() !== t);
            removed++;
          }
        }
      }
      const before = options.tags.length;
      options.tags = options.tags.filter((x: string) => String(x).trim() !== t);
      return {
        ok: true,
        tag: t,
        removed,
        backup: '(预览模式无真实备份)',
        tags: clone(options.tags),
        noop: removed === 0 && before === options.tags.length
      };
    },
    clearData: async (target: string) =>
      target === 'local'
        ? { ok: true, target, removed: ['data.db'] }
        : { ok: true, target, removed: 0, bytes: 0 },
    exportDb: async () => ({ ok: false, message: '预览模式不支持导出整库' }),
    restoreBackup: async () => ({ ok: false, message: '预览模式不支持恢复备份' }),
    caseScan: async () => {
      const res: any = {
      root: 'D:\\demo\\cases（预览模式模拟）',
      totalCases: 9,
      totalFiles: 4,
      errors: [],
      files: [
        {
          relPath: '模块A重构/TC_模块C券_20250109.md',
          name: 'TC_模块C券_20250109.md',
          dir: '模块A重构',
          fullPath: 'D:\\demo\\cases\\module-a\\TC_coupon_20250109.md',
          title: '模块C券',
          meta: ['生成日期: 2025-01-09'],
          kind: 'cases',
          mtime: Date.now() - 86400000 * 9,
          size: 8800,
          cases: [
            {
              kind: 'standard',
              index: 1,
              id: '#1',
              module: '新人券',
              branch: '领取',
              title: '新用户首次进入可领取新人券且金额正确',
              risk: '🔴高',
              type: '功能',
              corePath: true,
              tags: ['🔴高', '功能'],
              line: 12,
              pre: [{ depth: 1, text: '新注册且未领过券的用户' }],
              steps: [{ depth: 0, text: '进入券中心 → 点「立即领取」' }],
              expects: [{ depth: 1, text: '结果1：券到账，金额 20 元' }],
              notes: [],
              checklist: [],
              chainMeta: [],
              assertions: [
                { dim: 'API', text: '200 且 couponId 非空' },
                { dim: 'DB', text: 't_user_coupon 一条' },
                { dim: 'UI', text: '券中心显示已领取' }
              ],
              covers: ['R12.1']
            },
            {
              kind: 'standard',
              index: 2,
              id: '#2',
              module: '新人券',
              branch: '重复领取',
              title: '同一用户重复领取新人券应被拦截',
              risk: '🟡中',
              type: '异常',
              corePath: false,
              tags: ['🟡中', '异常'],
              line: 30,
              pre: [{ depth: 1, text: '该用户已领过新人券' }],
              steps: [{ depth: 0, text: '再次点「立即领取」' }],
              expects: [{ depth: 1, text: '结果1：提示「已领取」，不重复到账' }],
              notes: [],
              checklist: [],
              chainMeta: [],
              assertions: [{ dim: 'API', text: '业务码 COUPON_REPEAT' }],
              covers: ['R12.2']
            }
          ]
        },
        {
          relPath: '模块A重构/TC_模块B卡券_核销_20250210.md',
          name: 'TC_模块B卡券_核销_20250210.md',
          dir: '模块A重构',
          fullPath: 'D:\\demo\\cases\\module-a\\TC_coupon_redeem_20250210.md',
          title: '模块B卡券核销',
          meta: ['生成日期: 2025-02-10'],
          kind: 'cases',
          mtime: Date.now() - 86400000 * 6,
          size: 6600,
          cases: [
            {
              kind: 'standard',
              index: 1,
              id: '#1',
              module: '模块B卡券',
              branch: '核销',
              title: '券核销成功后订单状态变为已完成',
              risk: '🔴高',
              type: '冒烟',
              corePath: true,
              tags: ['🔴高', '冒烟'],
              line: 18,
              pre: [{ depth: 1, text: '用户持有一张可用券' }],
              steps: [{ depth: 0, text: '门店扫码核销' }],
              expects: [{ depth: 1, text: '结果1：券状态 USED，订单已完成' }],
              notes: [],
              checklist: [],
              chainMeta: [],
              assertions: [
                { dim: 'API', text: '200' },
                { dim: 'DB', text: 't_coupon.status=USED' },
                { dim: 'UI', text: '订单列表显示已完成' }
              ],
              covers: ['R13.1']
            },
            {
              kind: 'standard',
              index: 2,
              id: '#2',
              module: '模块B卡券',
              branch: '核销',
              title: '已过期的券核销应失败',
              risk: '🟡中',
              type: '异常',
              corePath: false,
              tags: ['🟡中', '异常'],
              line: 40,
              pre: [{ depth: 1, text: '券有效期为昨天' }],
              steps: [{ depth: 0, text: '门店扫码核销' }],
              expects: [{ depth: 1, text: '结果1：提示券已过期' }],
              notes: [],
              checklist: [],
              chainMeta: [],
              assertions: [{ dim: 'API', text: '业务码 COUPON_EXPIRED' }],
              covers: ['R13.2']
            }
          ]
        },
        {
          relPath: '模块A重构/TC_模块A重构_第三次迭代_混合_2026_10_08_修正版.md',
          name: 'TC_模块A重构_第三次迭代_混合_2026_10_08_修正版.md',
          dir: '模块A重构',
          fullPath: 'D:\\demo\\cases\\module-a\\TC_module_a_iter3_20261008.md',
          title: '模块A重构· 第三次迭代测试用例（修正版）',
          meta: ['生成日期: 2026-10-08', '总计: 56用例 (15高+28中+13低)'],
          kind: 'cases',
          mtime: Date.now() - 86400000 * 3,
          size: 42000,
          cases: [
            {
              kind: 'standard',
              index: 1,
              id: '#1',
              module: '工作台与全局',
              branch: '快捷操作区入口栅格',
              title: '工作台快捷操作区渲染 9 入口且「网点」位序正确',
              risk: '🟡中',
              type: '冒烟',
              corePath: true,
              tags: ['🟡中', '冒烟'],
              line: 12,
              pre: [
                { depth: 1, text: '基础前置：商家账号已登录新版模块A' },
                { depth: 1, text: '环境/规则前置：新版门户为第三次迭代版本（含「网点」入口）' }
              ],
              steps: [{ depth: 0, text: '打开 App 底部「工作台」，核对快捷操作区入口清单与位序' }],
              expects: [
                { depth: 1, text: '结果1：快捷操作区完整渲染 9 个入口' },
                { depth: 1, text: '结果2：9 入口按 4 列栅格排布为 4＋4＋1' }
              ],
              notes: [],
              checklist: [],
              chainMeta: [],
              assertions: [
                { dim: 'UI', text: '9入口齐全且「网点」在第4位' },
                { dim: 'API', text: '200' },
                { dim: 'DB', text: '无' }
              ],
              covers: ['R9.2']
            },
            {
              kind: 'standard',
              index: 2,
              id: '#2',
              module: '工作台与全局',
              branch: '上线引导切换',
              title: '仅展示「网点」引导气泡且四功能引导不显示',
              risk: '🟡中',
              type: '冒烟',
              corePath: true,
              tags: ['🟡中', '冒烟'],
              line: 44,
              pre: [{ depth: 1, text: '基础前置：商家账号已登录，且已清除本地存储中的引导已读标记' }],
              steps: [{ depth: 0, text: '冷启动 App 后进入「工作台」，观察引导气泡数量、锚点位置与文案' }],
              expects: [{ depth: 1, text: '结果1：仅展示 1 个「网点」引导气泡' }],
              notes: [],
              checklist: [],
              chainMeta: [],
              assertions: [
                { dim: 'UI', text: '仅1个「网点」气泡且锚点正确' },
                { dim: 'API', text: '无' },
                { dim: 'DB', text: '—' }
              ],
              covers: ['R9.1', 'R9.2']
            },
            {
              // 故意和「创建退款单」这个接口同一个模块（退款），用来看关联弹窗里的灰字候选
              kind: 'standard',
              index: 3,
              id: '#3',
              module: '退款',
              branch: '创建退款单',
              title: '创建退款单成功且退款流水可查',
              risk: '🔴高',
              type: '功能',
              corePath: true,
              tags: ['🔴高', '功能'],
              line: 88,
              pre: [{ depth: 1, text: '存在已支付且未全额退款的订单' }],
              steps: [{ depth: 0, text: '调用创建退款单接口，订单号与金额合法' }],
              expects: [{ depth: 1, text: '结果1：返回 refundNo，状态 PENDING；3~5 秒后变 SUCCESS' }],
              notes: [],
              checklist: [],
              chainMeta: [],
              assertions: [
                { dim: 'API', text: '200 且 refundNo 非空' },
                { dim: 'DB', text: 't_refund 落一条 PENDING' },
                { dim: 'UI', text: '退款列表能看到这条' }
              ],
              covers: ['R10.1']
            }
          ]
        },
        {
          relPath: 'TC_回归测试_极简链路用例_20260701.md',
          name: 'TC_回归测试_极简链路用例_20260701.md',
          dir: '',
          fullPath: 'D:\\demo\\cases\\TC_regression_20260701.md',
          title: '回归测试 — 极简链路用例',
          meta: ['生成日期: 2026-07-01', '用途: 功能上线后核心流程快速回归'],
          kind: 'cases',
          mtime: Date.now() - 86400000 * 20,
          size: 5200,
          cases: [
            {
              kind: 'chain',
              index: 1,
              id: 'C1',
              module: '',
              branch: '',
              title: '余额核销核心回归链',
              risk: '',
              type: '冒烟',
              corePath: false,
              tags: ['冒烟'],
              line: 9,
              pre: [{ depth: 0, text: '手机号未注册，微信/支付宝支付可用' }],
              steps: [
                { depth: 1, text: '打开小程序 → 微信一键授权注册并登录' },
                { depth: 1, text: '进入充值页 → 选择充值档位(¥100) → 确认支付' },
                { depth: 1, text: '打开核销码页 → 扫码 → 启动核销流程' }
              ],
              expects: [
                { depth: 1, text: '注册成功进入首页' },
                { depth: 1, text: '余额增加至充值金额+赠送金(如108元)' }
              ],
              notes: [],
              checklist: [
                { depth: 0, text: '扫码登录', done: false },
                { depth: 0, text: '结算扣减', done: false }
              ],
              chainMeta: ['覆盖回归流程: #1注册 + #3充值 + #5扫码消费'],
              assertions: [],
              covers: []
            },
            {
              kind: 'chain',
              index: 2,
              id: 'C2',
              module: '',
              branch: '',
              title: '平台卡券核销回归链',
              risk: '',
              type: '冒烟',
              corePath: false,
              tags: ['冒烟'],
              line: 31,
              pre: [{ depth: 0, text: '已登录，支付可用，券列表无平台券' }],
              steps: [{ depth: 1, text: '购买全自动卡 → 完成支付' }],
              expects: [{ depth: 1, text: '券到账，"全自动"Tab可查看' }],
              notes: [],
              checklist: [{ depth: 0, text: '购买到账', done: false }],
              chainMeta: ['覆盖回归流程: #7 购买全自动卡'],
              assertions: [],
              covers: []
            }
          ]
        }
      ]
    };
      for (const f of res.files) stampCaseStatus(f.cases, f.relPath);
      return res;
    },
    caseStatusAll: async () => ({ ok: true, items: clone(caseStatuses) }),
    caseStatusSet: async (payload: any) => {
      const key = payload && typeof payload.key === 'string' ? payload.key : '';
      const fp = payload && typeof payload.fingerprint === 'string' ? payload.fingerprint : '';
      if (!key || key.length > 512 || !/^[0-9a-f]{16}$/.test(fp)) {
        return { ok: false, message: '用例状态参数不合法，没有保存' };
      }
      const clean = cleanCaseState(payload && payload.state);
      if (!clean) return { ok: false, message: '用例状态格式不对，没有保存' };
      if (!clean.passed && !clean.checked.length) {
        delete caseStatuses[key];
        return { ok: true, key, state: { passed: false, manual: false, checked: [] } };
      }
      caseStatuses[key] = { fingerprint: fp, passed: clean.passed, manual: clean.manual, checked: clean.checked };
      return { ok: true, key, state: clone(clean) };
    },
    caseOpen: async () => ({ ok: true }),
    caseReveal: async () => ({ ok: true }),
    casePickDir: async () => ({ ok: false, message: '预览模式请直接编辑输入框' }),

    linksForApi: async (apiId: string) =>
      clone(linkRows.filter((r) => r.api_id === apiId && !isTrashed(r.api_id))),
    linksForCase: async (filePath: string, caseTitle: string) =>
      clone(
        linkRows.filter((r) => r.file_path === filePath && r.case_title === caseTitle && !isTrashed(r.api_id))
      ),
    linkCounts: async () => {
      const out: Record<string, number> = {};
      for (const r of linkRows) if (!isTrashed(r.api_id)) out[r.api_id] = (out[r.api_id] || 0) + 1;
      return out;
    },
    linksAll: async () => clone(linkRows),
    linkSave: async (apiId: string, targets: any[]) => {
      const before = linkRows.filter((r) => r.api_id === apiId).length;
      linkRows = linkRows.filter((r) => r.api_id !== apiId);
      const seen = new Set<string>();
      for (const t of targets || []) {
        const key = String(t.filePath) + '\u0001' + String(t.caseTitle);
        if (seen.has(key)) continue;
        seen.add(key);
        linkRows.push({
          id: linkSeq++,
          file_path: String(t.filePath),
          case_title: String(t.caseTitle),
          case_index: t.caseIndex === undefined ? null : t.caseIndex,
          api_id: apiId,
          source: 'manual',
          created_at: now()
        });
      }
      return { apiId, count: seen.size, added: 0, removed: before - seen.size > 0 ? before - seen.size : 0 };
    },
    linkAdd: async (payload: any) => {
      linkRows.push({
        id: linkSeq++,
        file_path: String(payload.filePath),
        case_title: String(payload.caseTitle),
        case_index: payload.caseIndex === undefined ? null : payload.caseIndex,
        api_id: String(payload.apiId),
        source: 'manual',
        created_at: now()
      });
      return { ok: true };
    },
    linkRemove: async (id: number) => {
      const before = linkRows.length;
      linkRows = linkRows.filter((r) => r.id !== id);
      return { removed: before - linkRows.length };
    },
    linkPrune: async () => {
      const ids = new Set<string>();
      for (const key of Object.keys(db)) for (const r of db[key]) ids.add(r.id);
      const before = linkRows.length;
      linkRows = linkRows.filter((r) => ids.has(r.api_id));
      return { removed: before - linkRows.length };
    },

    // 预览模式：假装同步了一个 128 条接口的导出文件（不真读文件）
    syncOpenApi: async (file?: string) => {
      const impact = impactFixture(now() - 60000);
      return {
        ok: true,
        file: file || 'D:\\demo\\openapi.json',
        doc: { title: '示例 API', version: '1.4.0', baseUrl: 'https://test.merchant.local' },
        stats: {
          total: 128,
          added: 118,
          updated: 6,
          skipped: 4,
          unchanged: 4,
          invalid: 1,
          dupInBatch: 0,
          missingDesc: 31,
          changed: impact.changed.length,
          affectedCases: impact.affectedCases,
          changedList: impact.changed,
          /*
           * v0.72：「没写进库的明细」。
           * 预览模式也要有，否则在浏览器里跑 build -- --preview 时看不到这个新块，
           * 改版效果没法自查（这个 mock 的职责就是「让界面上每块都能被看到」）。
           */
          skippedList: [
            {
              name: '创建退款单',
              method: 'POST',
              url: 'https://test.merchant.local/api/v1/refund/',
              kind: 'dup',
              reason: '同一个文件里重复定义（同方法同地址），只留了第一条'
            },
            {
              name: '查询订单详情',
              method: 'GET',
              url: 'https://test.merchant.local/api/v1/order/{orderNo}',
              kind: 'unchanged',
              reason: '库里已有这条且内容一致，没有要更新的字段'
            },
            {
              name: '发放优惠券',
              method: 'POST',
              url: 'https://test.merchant.local/api/v1/coupon',
              kind: 'unchanged',
              reason: '库里已有这条且内容一致，没有要更新的字段'
            },
            {
              name: '',
              method: 'GET',
              url: '',
              kind: 'invalid',
              reason: 'url 是空的，算不出唯一键'
            }
          ],
          skippedListTotal: 5,
          at: impact.at
        },
        dup: 2,
        /*
         * 文档里声明的服务地址（v0.82.0）。
         * 同步结果卡片会把它们交给「用文档的 servers 建环境」按钮，
         * 所以预览模式必须带两条，否则预览里那个按钮永远是 disabled。
         */
        servers: [
          { name: '测试环境', baseUrl: 'https://test.merchant.local', env: 'test' },
          { name: '预发环境', baseUrl: 'https://uat.merchant.local', env: 'staging' }
        ],
        serverStats: { total: 2, invalid: 0, unresolved: 0, dup: 0, skipped: [] }
      };
    },

    /**
     * 预览模式：把 servers 建成 sites（只增不改，和主进程同一套语义）。
     * 真机在 electron/ipc/ipc-env.js，这里只保证界面走通、能看见「新建 N 条 / 跳过 M 条」。
     */
    sitesCreateFromServers: async (servers: any[]) => {
      const list = findCollection('sites');
      const list0 = Array.isArray(servers) ? servers : [];
      if (!list0.length) return { ok: true, created: [], skipped: [], currentSiteId: settings.currentSiteId || '' };
      const created: any[] = [];
      const createdEnv: string[] = [];
      const skipped: any[] = [];
      for (const raw of list0) {
        const baseUrl = String((raw && raw.baseUrl) || '').trim().replace(/\/+$/, '');
        if (!/^https?:\/\//i.test(baseUrl)) {
          skipped.push({ baseUrl, reason: '不是合法的 http(s) 地址' });
          continue;
        }
        if (list.some((r: any) => String((r.data || {}).baseUrl || '').replace(/\/+$/, '') === baseUrl)) {
          skipped.push({ baseUrl, reason: '已存在同地址的环境，没动它' });
          continue;
        }
        const env = String((raw && raw.env) || 'other');
        const name = String((raw && raw.name) || baseUrl);
        const id = uid();
        list.unshift({
          id,
          collection: 'sites',
          title: name,
          data: { name, url: baseUrl, baseUrl, env, variables: '[]' },
          tags: [],
          favorite: false,
          deleted_at: 0,
          created_at: now(),
          updated_at: now()
        });
        created.push({ id, name, baseUrl });
        createdEnv.push(env);
      }
      // 主进程语义：没有当前环境时，把「测试/其他」那条设成当前（这里优先测试）
      if (!settings.currentSiteId && created.length) {
        let i = createdEnv.indexOf('test');
        if (i < 0) i = createdEnv.indexOf('other');
        if (i >= 0) settings.currentSiteId = created[i].id;
      }
      return { ok: true, created, skipped, currentSiteId: settings.currentSiteId || '' };
    },

    // 预览模式：默认就带一份「上次同步变更」，方便看页头入口
    lastSyncChanges: async () => impactFixture(now() - 3600000),

    jmxScan: async () => ({
      root: 'D:\\demo\\jmx（预览模式模拟）',
      totalFiles: 2,
      errors: [],
      jmeter: { path: 'D:\\apache-jmeter-5.4.3\\bin\\jmeter.bat', version: '5.4.3', found: true },
      files: [
        {
          file: '测试计划.jmx',
          relPath: '测试计划.jmx',
          dir: '',
          fullPath: 'D:\\demo\\jmx\\demo-plan.jmx',
          jmeterVersion: '5.4.3',
          testPlanName: '测试计划',
          mtime: Date.now() - 86400000 * 280,
          size: 49439,
          parseError: '',
          // 顺序和 jmxEdit.groups 对齐（index 0 是 setup）；数值每次现取，写回后重扫也不会回退
          threadGroups: [
            jmxScanGroup('setUp 登录准备', 'setup', true, { numThreads: '1', rampUp: '0', loops: '' }),
            jmxScanGroup('用户模块', 'thread', true, { numThreads: '10', rampUp: '2', loops: '1', duration: '30', scheduler: true }),
            jmxScanGroup('门店模块', 'thread', false, { numThreads: '5', rampUp: '1', loops: '3' }),
            jmxScanGroup('支付模块', 'thread', false, { numThreads: '1', rampUp: '1', loops: '' }),
            jmxScanGroup('模块B业务', 'thread', false, { numThreads: '1', rampUp: '1', loops: '' })
          ],
          samplers: [
            { name: '查询用户余额', enabled: true, method: 'GET', path: '/api/v1/user/info', domain: '', port: '', protocol: '', args: [] },
            { name: '小程序登录', enabled: true, method: 'POST', path: '/api/v1/user/login', domain: '127.0.0.1', port: '8080', protocol: 'http', args: [] },
            { name: '商品详情', enabled: false, method: 'GET', path: '/api/v1/product/detail', domain: '', port: '', protocol: '', args: [] },
            { name: '微信登录', enabled: true, method: 'GET', path: '', domain: '', port: '', protocol: '', args: [] }
          ],
          defaults: [{ name: 'HTTP请求默认值', domain: '${test_environment}', port: '8080', protocol: 'http', path: '' }],
          headers: [{ name: 'HTTP信息头管理器', enabled: true, headers: [{ name: 'Content-Type', value: 'application/json' }, { name: 'token', value: '${token_file}' }] }],
          variables: [
            {
              name: '用户定义的变量',
              enabled: true,
              vars: [
                { name: 'test_environment', value: '127.0.0.1', desc: '测试环境' },
                { name: 'mail', value: 'test@example.com', desc: '账号' },
                { name: 'pwd', value: '123456', desc: '密码' }
              ]
            }
          ],
          csvs: [
            { name: 'CSV 数据文件设置', enabled: true, filename: 'D:/demo/压测数据/token.txt', variableNames: 'token_file', delimiter: '||', shareMode: 'shareMode.all' },
            { name: 'account数据csv', enabled: true, filename: 'D:/demo/压测数据/user.csv', variableNames: 'account', delimiter: '||', shareMode: 'shareMode.all' }
          ],
          responseAssertions: [],
          durationAssertions: [],
          beanShell: { pre: [{ name: 'BeanShell 预处理程序', enabled: false, script: '' }], post: [{ name: 'BeanShell 提取token', enabled: true, script: '' }], assert: [{ name: 'BeanShell 断言', enabled: true, script: '' }] },
          jsonExtractors: [{ name: '提取登录token', enabled: false, varName: 'token', jsonPath: '$.data.token', defaultValue: '' }],
          syncTimers: [{ name: '同步定时器', enabled: true, groupSize: '10', timeout: '5000' }],
          listeners: [
            { name: '察看结果树', enabled: true, class: 'ResultCollector', guiClass: 'ViewResultsFullVisualizer', filename: '', scope: '查询用户余额' },
            { name: '察看结果树', enabled: true, class: 'ResultCollector', guiClass: 'ViewResultsFullVisualizer', filename: '', scope: '商品详情' },
            { name: '察看结果树', enabled: true, class: 'ResultCollector', guiClass: 'ViewResultsFullVisualizer', filename: '', scope: '用户模块' },
            { name: '聚合报告', enabled: true, class: 'ResultCollector', guiClass: 'StatVisualizer', filename: '', scope: '小程序登录' },
            { name: '察看结果树', enabled: true, class: 'ResultCollector', guiClass: 'ViewResultsFullVisualizer', filename: '', scope: '小程序登录' }
          ],
          loops: [{ name: '循环控制器', loops: '1' }],
          placeholders: ['test_environment', 'token_file', 'mail', 'pwd'],
          health: {
            level: 'error',
            issues: [
              { level: 'warn', code: 'no-assertion', title: '没有任何断言', detail: '教程第四章：响应断言 + 持续时间断言是常规必备' },
              { level: 'error', code: 'csv-missing', title: 'CSV 文件不存在：token.txt', detail: 'D:/demo/压测数据/token.txt' },
              {
                level: 'warn',
                code: 'csv-absolute-path',
                title: 'CSV 用了绝对路径：user.csv',
                detail:
                  '当前机器上能找到（D:/demo/压测数据/user.csv），但换机器/换人必挂。建议改成相对路径（相对 jmx 所在目录）或 ${__P(user.dir)}，让脚本和数据一起搬'
              },
              { level: 'info', code: 'sampler-inherit', title: '1 个采样器 path 为空（继承 HTTP 请求默认值）', detail: '默认值 domain=${test_environment}' },
              { level: 'info', code: 'partial-groups', title: '5 个线程组只启用了 2 个', detail: 'setUp 登录准备、用户模块' }
            ]
          }
        },
        {
          file: 'demo测试计划.jmx',
          relPath: 'demo测试计划.jmx',
          dir: '',
          fullPath: 'D:\\demo\\jmx\\demo-plan-2.jmx',
          jmeterVersion: '5.4.3',
          testPlanName: 'demo测试计划',
          mtime: Date.now() - 86400000 * 283,
          size: 47806,
          parseError: '',
          threadGroups: [{ type: 'thread', name: '用户模块', enabled: true, numThreads: '10', rampUp: '2', duration: '', loops: '', scheduler: false }],
          samplers: [
            { name: '微信小程序注册', enabled: true, method: 'POST', path: '/member/register/wechat', domain: '', port: '', protocol: '', args: [] },
            { name: '微信验证码登录', enabled: true, method: 'POST', path: '/member/register/user', domain: '', port: '', protocol: '', args: [] }
          ],
          defaults: [{ name: 'HTTP请求默认值', domain: '${test_environment}', port: '8080', protocol: 'http', path: '' }],
          headers: [{ name: 'HTTP信息头管理器', enabled: true, headers: [{ name: 'Content-Type', value: 'application/json' }] }],
          variables: [{ name: '用户定义的变量', enabled: true, vars: [{ name: 'test_environment', value: 'test.example.com', desc: '测试环境' }] }],
          csvs: [{ name: 'CSV 数据文件设置', enabled: true, filename: 'D:/demo/压测数据/user.csv', variableNames: 'account', delimiter: '||', shareMode: 'shareMode.all' }],
          responseAssertions: [],
          durationAssertions: [],
          beanShell: { pre: [], post: [], assert: [] },
          jsonExtractors: [],
          syncTimers: [],
          listeners: [{ name: '聚合报告', enabled: true, class: 'ResultCollector', guiClass: 'StatVisualizer', filename: '', scope: '微信验证码登录' }],
          loops: [],
          placeholders: ['test_environment'],
          health: {
            level: 'warn',
            issues: [{ level: 'warn', code: 'no-assertion', title: '没有任何断言', detail: '教程第四章：响应断言 + 持续时间断言是常规必备' }]
          }
        }
      ]
    }),
    /**
     * 预览模式的 jmx 详情（L1 只读解析）。
     * 浏览器里没有文件系统，返回一份和真实 IPC 同形的样例 ——
     * 带 JSR223 断言 / 前置，正好用来核对详情抽屉的展示效果。
     */
    jmxDetail: async (file?: string) => ({
      ok: true,
      file: file ? String(file).split(/[\\/]/).pop() : '测试计划.jmx',
      fullPath: file || 'D:\\demo\\jmx\\demo-plan.jmx',
      size: 49439,
      modifiedAt: Date.now() - 86400000 * 280,
      jmeterVersion: '5.4.3',
      testPlan: { name: '测试计划' },
      threadGroups: jmxEdit.groups.map((g: any, i: number) => ({
        name: g.name,
        // type 三类都可能有（setup / teardown 现在也进 editable，详情表按它显示「前置 / 后置」）
        type: g.type || 'thread',
        enabled: g.type === 'setup' || g.name === '用户模块',
        numThreads: g.numThreads,
        rampUp: g.rampUp,
        loops: g.loops,
        duration: 0,
        scheduler: false
      })),
      samplers: [
        {
          name: '小程序登录',
          method: 'POST',
          path: '/api/v1/user/login',
          domain: '127.0.0.1',
          enabled: true,
          assertions: [
            { name: '响应断言-状态码200', type: 'ResponseAssertion', kind: 'assertion', enabled: true, scope: '小程序登录' },
            {
              name: '断言-返回体成功',
              type: 'JSR223Assertion',
              kind: 'assertion',
              enabled: true,
              scope: '小程序登录',
              language: 'groovy',
              scriptPreview: 'assert json.success == true'
            }
          ],
          preProcessors: [
            {
              name: '附加前置处理',
              type: 'JSR223PreProcessor',
              kind: 'preProcessor',
              enabled: true,
              scope: '小程序登录',
              language: 'groovy',
              scriptPreview: 'vars.put("sign", "abc")'
            }
          ],
          postProcessors: [],
          timers: []
        },
        {
          name: '查询用户余额',
          method: 'GET',
          path: '/api/v1/user/info',
          domain: '',
          enabled: true,
          assertions: [],
          preProcessors: [],
          postProcessors: [],
          timers: []
        }
      ],
      configs: [
        { name: 'CSV 数据文件设置', type: 'CSVDataSet', enabled: true, scope: '用户模块' },
        { name: 'HTTP信息头管理器', type: 'HeaderManager', enabled: true, scope: '小程序登录' }
      ],
      variables: ['test_environment', 'token_file', 'mail', 'pwd'],
      assertionCount: 2,
      summary: { threadGroups: jmxEdit.groups.length, samplers: 2, assertions: 2, configs: 2 },
      /*
       * v1.11.0：给详情里的 AI 审查面板一份只读 XML 原文，预览模式也能看到「JMX 审查 → 应用所选」。
       * mock 的审查桩不解析这段文本（只回示例问题），真实环境里这里来自文件本身。
       */
      xml: '<?xml version="1.0" encoding="UTF-8"?>\n<jmeterTestPlan version="1.2" properties="5.0" jmeter="5.6.3">\n  <hashTree>\n    <!-- 预览模式示例原文：仅给 AI 审查面板只读展示用 -->\n  </hashTree>\n</jmeterTestPlan>\n',
      // L2 局部编辑：stamp + 可改字段清单（值为空串 = 文件里没有这一项，界面会禁用输入框）
      editable: jmxEditable()
    }),
    /**
     * 预览模式的写回（L2）：没有文件系统，只改内存里的 editable 快照。
     * 返回结构和真 IPC 完全同形，错误分支在浏览器里也能真跑（见上面 jmxEdit 的注释）。
     */
    jmxWriteback: async (payload?: any) => {
      const req = payload || {};
      const file = String(req.file || '');
      const edits: any[] = Array.isArray(req.edits) ? req.edits : [];
      if (!file) return { ok: false, code: 'BAD_PATH', message: '没拿到文件路径' };
      if (!/[\\/]jmx[\\/]/i.test(file)) {
        return { ok: false, code: 'OUTSIDE_ROOT', message: '预览模式只接受 jmx 目录下的文件：' + file };
      }
      if (String(req.stamp || '') !== jmxEdit.stamp) {
        return { ok: false, code: 'STALE', message: '预览模式模拟：文件已被外部改动（stamp 已过期）' };
      }
      if (!edits.length) return { ok: false, code: 'NOT_EDITABLE', message: '这次没有任何要改的字段' };
      // 特殊开关：任意一处填 stale 就模拟「打开详情后文件被外部改过」
      if (edits.some((e) => String(e && e.value).trim().toLowerCase() === 'stale')) {
        return { ok: false, code: 'STALE', message: '预览模式模拟：文件已被外部改动（填 stale 触发）' };
      }

      const noTarget: string[] = [];
      const notEditable: string[] = [];
      const badValues: string[] = [];
      const changes: any[] = [];
      for (const e of edits) {
        const kind = e && e.kind === 'assertion' ? 'assertion' : 'thread';
        const index = Number(e && e.index);
        const field = String((e && e.field) || '');
        const to = String(e && e.value !== undefined && e.value !== null ? e.value : '').trim();
        const list = kind === 'thread' ? jmxEdit.groups : jmxEdit.assertions;
        const hit = list.find((x: any) => Number(x.index) === index);
        const owner = kind === 'thread' ? '线程组' : '断言';
        if (!hit) {
          noTarget.push(owner + ' #' + (index + 1) + ' 在文件里找不到');
          continue;
        }
        // 和真后端一样核对可选 name / type：详情打开后索引漂移时宁可直接拒绝
        if (e && e.name !== undefined && e.name !== null && String(e.name) !== String(hit.name)) {
          noTarget.push(owner + ' #' + (index + 1) + ' 的名字对不上（文件里是「' + hit.name + '」，请求是「' + String(e.name) + '」）');
          continue;
        }
        if (kind === 'thread' && e && e.type !== undefined && e.type !== null) {
          const hitType = String(hit.type || 'thread');
          if (String(e.type) !== hitType) {
            noTarget.push(owner + ' #' + (index + 1) + ' 的类型对不上（文件里是「' + hitType + '」，请求是「' + String(e.type) + '」）');
            continue;
          }
        }
        const from = String(hit[field] === undefined || hit[field] === null ? '' : hit[field]);
        if (from === '') {
          notEditable.push(owner + '「' + hit.name + '」的「' + (field === 'value' ? '值' : field) + '」在文件里没有这一项');
          continue;
        }
        if (kind === 'assertion' && !to) {
          badValues.push('断言「' + hit.name + '」的值不能为空');
          continue;
        }
        if (kind === 'thread') {
          // 值区间和真后端一致：numThreads 1..1e6、rampUp 0..1e6、loops -1 或 1..1e6
          const n = Number(to);
          const intOk = /^-?\d+$/.test(to);
          const label = field === 'numThreads' ? '线程数' : field === 'rampUp' ? '爬坡秒' : field === 'loops' ? '循环次数' : field;
          let err = '';
          if (!intOk) err = '「' + to + '」不是整数';
          else if (field === 'loops' && !(n === -1 || (n >= 1 && n <= 1000000))) err = '必须是 -1（永久循环）或 1..1000000';
          else if (field === 'rampUp' && (n < 0 || n > 1000000)) err = '必须在 0..1000000 之间';
          else if (field === 'numThreads' && (n < 1 || n > 1000000)) err = '必须在 1..1000000 之间';
          if (err) {
            badValues.push('线程组「' + hit.name + '」的' + label + err);
            continue;
          }
        }
        if (to === from) continue;
        changes.push({ kind, index, field, from, to });
      }

      if (noTarget.length) return { ok: false, code: 'NO_SUCH_TARGET', message: noTarget.join('\n') };
      if (notEditable.length) return { ok: false, code: 'NOT_EDITABLE', message: notEditable.join('\n') };
      if (badValues.length) return { ok: false, code: 'BAD_VALUE', message: badValues.join('\n') };
      if (!changes.length) return { ok: false, code: 'NOT_EDITABLE', message: '这些值和文件里的一样，不需要写回' };

      for (const c of changes) {
        const list = c.kind === 'thread' ? jmxEdit.groups : jmxEdit.assertions;
        const hit = list.find((x: any) => Number(x.index) === c.index);
        if (hit) hit[c.field] = c.to;
      }
      jmxStampSeq += 1;
      jmxEdit.stamp = 'mock-stamp-' + jmxStampSeq;
      jmxWriteSeq += 1;
      // 交替 0 / 2：两种 pruned 文案（不追加 / 追加「已清理 N 份旧备份」）都能在预览里点到
      const pruned = jmxWriteSeq % 2 === 1 ? 0 : 2;
      return {
        ok: true,
        file,
        backup: 'D:\\demo\\jmx\\demo-plan.jmx.bak',
        pruned,
        changes,
        editable: jmxEditable()
      };
    },
    jmxOpenFile: async () => ({ ok: true }),
    jmxReveal: async () => ({ ok: true }),
    jmxOpenGui: async () => ({ ok: false, message: '预览模式不能启动 JMeter' }),
    jmxLaunch: async () => ({ ok: false, message: '预览模式不能启动 JMeter' }),
    jmxPickDir: async () => ({ ok: false, message: '预览模式请直接编辑输入框' }),
    jmxPickJmeter: async () => ({ ok: false, message: '预览模式请直接编辑输入框' }),

    /* ---- 命令行压测（mock）：演一遍「准备 → 压测中 → 生成报告 → 完成」----
     * 预览里不能真起 JMeter，但「点运行 → 阶段条 → 输出滚动 → 回执」这条路要能走，
     * 所以这里用定时器把主进程那三个事件（jmx:run-output / phase / exit）重放一遍，
     * 形状与 electron/jmeter-run.js 完全一致。指标和目录都是假的。
     */
    jmxRun: async (file?: string) => {
      if (jmxRunTimers.length) return { ok: false, code: 'BUSY', message: '已经有一次压测在跑，等它结束或先点「取消」' };
      jmxRunSeq += 1;
      const runId = `jmx-run-${jmxRunSeq}-${Date.now()}`;
      const name = String(file || 'demo-plan.jmx').replace(/^.*[\\/]/, '').replace(/\.jmx$/i, '');
      // 目录形状跟真机一致：<报告根>\<计划名>-<时间戳>-<4位>（直接一层，报告页才扫得到）
      const dir = `D:\\demo\\jmx\\TestResult\\${name || 'jmx'}-20260101-120000-abcd`;
      // 让报告分析页扫得到这次「假跑」的产物（见 mockRunReports）
      if (mockRunDirs.indexOf(dir) < 0) mockRunDirs.unshift(dir);
      const paths = {
        jtl: dir + '\\result.jtl',
        log: dir + '\\jmeter-run.log',
        html: dir + '\\html-report',
        stdout: dir + '\\jmeter-stdout.log'
      };
      const at = Date.now();
      const elapsed = () => Date.now() - at;
      const schedule: Array<[number, () => void]> = [
        [60, () => jmxRunEmit('phase', { runId, phase: 'prepare', message: '正在准备运行环境…', progress: 5, dir, elapsedMs: elapsed() })],
        [260, () => jmxRunEmit('phase', { runId, phase: 'running', message: 'JMeter 正在压测…', progress: 10, dir, elapsedMs: elapsed() })],
        [
          700,
          () => {
            jmxRunEmit('output', { runId, stream: 'stdout', text: 'Creating summariser <summary>\nCreated the tree successfully using plan.jmx\n' });
            jmxRunEmit('phase', { runId, phase: 'running', message: 'JMeter 正在压测…', progress: 30, samples: 24, bytes: 1840, dir, elapsedMs: elapsed() });
          }
        ],
        [
          1400,
          () => {
            jmxRunEmit('output', { runId, stream: 'stdout', text: 'summary +     24 in 00:00:03 =    8.0/s Avg: 118 Min: 62 Max: 420 Err: 0 (0.00%) Active: 5 Started: 5 Finished: 0\n' });
            jmxRunEmit('phase', { runId, phase: 'running', message: 'JMeter 正在压测…', progress: 45, samples: 96, bytes: 7310, dir, elapsedMs: elapsed() });
          }
        ],
        [1900, () => jmxRunEmit('phase', { runId, phase: 'reporting', message: '正在生成压测报告…', progress: 70, samples: 120, dir, elapsedMs: elapsed() })],
        [
          2500,
          () => {
            jmxRunTimers = [];
            jmxRunEmit('exit', {
              runId,
              ok: true,
              code: 0,
              signal: null,
              duration: elapsed(),
              timedOut: false,
              canceled: false,
              phase: 'done',
              dir,
              paths,
              samples: 120,
              report: {
                dir,
                samples: 120,
                fails: 3,
                errRate: 2.5,
                tps: 41.2,
                avg: 118,
                min: 62,
                max: 420,
                p90: 210,
                p95: 260,
                p99: 380,
                files: { jtl: true, html: true }
              },
              parseError: '',
              stderrTail: '',
              stdoutLog: paths.stdout,
              message: '压测完成'
            });
          }
        ]
      ];
      jmxRunTimers = schedule.map(([ms, fn]) => setTimeout(fn, ms));
      return { ok: true, runId, dir, paths };
    },
    jmxRunCancel: async (runId?: string) => {
      if (!jmxRunTimers.length) return { ok: false, code: 'NOT_RUNNING', message: '现在没有在跑的压测' };
      jmxRunTimers.forEach((t) => clearTimeout(t));
      jmxRunTimers = [];
      // 取消也走 exit 事件（canceled:true），和主进程一样，不然面板一直转圈
      jmxRunEmit('exit', {
        runId: runId || '',
        ok: false,
        code: null,
        signal: null,
        duration: 0,
        timedOut: false,
        canceled: true,
        phase: 'canceled',
        dir: '',
        paths: {},
        samples: null,
        report: null,
        parseError: '',
        stderrTail: '',
        message: '已取消压测'
      });
      return { ok: true };
    },
    onJmxRunOutput: (cb: any) => {
      jmxRunListeners.output.push(cb);
      return () => {
        jmxRunListeners.output = jmxRunListeners.output.filter((x) => x !== cb);
      };
    },
    onJmxRunPhase: (cb: any) => {
      jmxRunListeners.phase.push(cb);
      return () => {
        jmxRunListeners.phase = jmxRunListeners.phase.filter((x) => x !== cb);
      };
    },
    onJmxRunExit: (cb: any) => {
      jmxRunListeners.exit.push(cb);
      return () => {
        jmxRunListeners.exit = jmxRunListeners.exit.filter((x) => x !== cb);
      };
    },

    /* ---- 页面元素实时校验（mock）----
     * 五个通道，返回统一形状；不带调试开关时一律「预览不支持」，见上方说明。
     */
    sniffStatus: async () => {
      if (!sniffDebug()) return sniffUnsupported();
      // closed 这个场景专门演「用户把浏览器窗口关了」：状态回 running:false，面板切到「会话已结束」
      if (sniffModeName() === 'closed') return Object.assign(sniffBase(), { running: false, message: '浏览器窗口已被关闭' });
      return Object.assign(sniffBase(), { found: sniffRunning ? 1 : 0, total: sniffRunning ? 1 : 0 });
    },
    sniffStart: async (payload?: any) => {
      if (!sniffDebug()) return sniffUnsupported();
      sniffUrl = String((payload && payload.url) || '');
      sniffName = String((payload && payload.name) || '');
      sniffMode = String((payload && payload.mode) || 'css');
      sniffSelector = String((payload && payload.selector) || '');
      // v0.56：{ browser: 'auto'|'edge'|'chrome' }，默认 auto（跟随系统）
      applyBrowserChoice(payload && payload.browser);
      await sniffDelay(600); // 让「正在启动浏览器…」这个状态能被看到
      sniffRunning = true;
      return sniffResult();
    },
    sniffHighlight: async (payload?: any) => {
      if (!sniffDebug()) return sniffUnsupported();
      if (payload && payload.name) sniffName = String(payload.name);
      if (payload && payload.mode) sniffMode = String(payload.mode);
      if (payload && payload.selector) sniffSelector = String(payload.selector);
      // 换浏览器「下一次启动生效」：高亮时把选择记住，真机会在需要重新拉起时用它
      if (payload && payload.browser) applyBrowserChoice(payload.browser);
      // 高亮之前顺手保证会话在（真机里主进程也会负责起浏览器）
      sniffRunning = true;
      return sniffResult();
    },
    /**
     * 重新打开页面。
     * v0.56 入参是 `{ url, browser }`；老调用方还会传纯字符串 url，
     * 两种都认（真机 preload 两代形态并存，这里保持同样的宽容）。
     */
    sniffReopen: async (payload?: any) => {
      if (!sniffDebug()) return sniffUnsupported();
      const p = payload && typeof payload === 'object' ? payload : { url: payload };
      if (p.browser) applyBrowserChoice(p.browser);
      sniffUrl = String(p.url || sniffUrl);
      sniffRunning = true;
      sniffStep = 0;
      return Object.assign(sniffBase(), { found: 1, total: 1, visible: true, message: '已重新打开页面' });
    },
    sniffStop: async () => {
      if (!sniffDebug()) return sniffUnsupported();
      sniffRunning = false;
      return Object.assign(sniffBase(), { running: false, message: '浏览器已关闭' });
    },
    /**
     * 拉起 Playwright codegen：预览模式没有 Python / Node 子进程，如实说不行。
     * （打开 ?sniff=... 调试开关时给一个假的成功回执，好把弹窗交互看全。）
     */
    sniffCodegen: async (payload?: any) => {
      const lang = String((payload && payload.lang) || 'python');
      if (!sniffDebug()) {
        return { ok: false, lang, message: '浏览器预览模式不能拉起 Playwright codegen，请在安装版里使用' };
      }
      return {
        ok: true,
        pid: 0,
        lang,
        message: lang === 'java' ? 'Playwright codegen（Java · Node 版）已启动（预览模拟）' : 'Playwright codegen（Python）已启动（预览模拟）'
      };
    },

    reportScan: async () => ({
      root: 'D:\\demo\\jmx\\report（预览模式模拟）',
      reports: MOCK_REPORTS.concat(mockRunReports()),
      errors: []
    }),
    reportPick: async () => ({ ok: false, message: '预览模式不支持选目录' }),
    reportParse: async (dir: string) => {
      const hit = MOCK_REPORTS.concat(mockRunReports()).find((r) => r.dir === dir);
      return hit ? { ok: true, report: hit } : { ok: false, message: '预览模式只认识内置的那条' };
    },
    reportPickDir: async () => ({ ok: false, message: '预览模式请直接编辑输入框' }),

    kbScan: async () => ({
      root: 'D:\\demo\\kb（预览模式模拟）',
      totalDocs: 2,
      errors: [],
      docs: [
        {
          relPath: '业务规则沉淀_模块I公告.md',
          name: '业务规则沉淀_模块I公告.md',
          dir: '',
          fullPath: 'D:\\demo\\kb\\business-rules_module-i.md',
          title: '业务规则沉淀_模块I公告',
          meta: { updatedAt: '2026-05-27 (新增发布者角色与审批规则)', tags: [] },
          chars: 930,
          lines: 47,
          mtime: Date.now() - 86400000 * 5,
          size: 2226,
          body: '## 一、用户类型\n- 查看用户类型可选：**商家** / **用户**\n\n## 二、发布者角色与审批规则（新增）\n- **管理员**发布公告：提交后**默认审批通过**，直接生效\n- **商家**发布公告：提交后状态为**待审核**',
          sections: [
            {
              title: '一、用户类型',
              line: 5,
              text: '- 查看用户类型可选：**商家** / **用户**\n- 选择"用户"时不区分具体用户类型',
              children: []
            },
            {
              title: '二、发布者角色与审批规则（新增）',
              line: 10,
              text: '- **管理员**发布公告：提交后**默认审批通过**，直接生效\n- **商家**发布公告：提交后状态为**待审核**',
              children: []
            },
            {
              title: '四、已读统计规则',
              line: 20,
              text: '',
              children: [
                { title: '4.1 基本统计', line: 22, text: '- 已读人数 = 已读商家去重计数\n- 未读人数 = 应该商家数 - 已读商家数', children: [] },
                { title: '4.2 编辑后统计动态更新', line: 27, text: '- 编辑公告修改发送范围后，已读统计**动态跟随变化**', children: [] }
              ]
            }
          ]
        },
        {
          relPath: '业务规则沉淀_模块D配置.md',
          name: '业务规则沉淀_模块D配置.md',
          dir: '',
          fullPath: 'D:\\demo\\kb\\business-rules_module-d.md',
          title: '业务规则沉淀_模块D配置',
          meta: { updatedAt: '2026-11-03', tags: [] },
          chars: 43824,
          lines: 620,
          mtime: Date.now() - 86400000 * 14,
          size: 96757,
          body: '## 一、折扣类型\n- 满减 / 折扣 / 立减',
          sections: [{ title: '一、折扣类型', line: 5, text: '- 满减 / 折扣 / 立减', children: [] }]
        }
      ]
    }),
    kbOpenFile: async () => ({ ok: true }),
    kbReveal: async () => ({ ok: true }),
    kbPickDir: async () => ({ ok: false, message: '预览模式请直接编辑输入框' }),

    updateCheck: async () => ({
      ok: true,
      hasNew: true,
      current: '0.25.0',
      latest: '0.26.0',
      asset: { name: 'test-tool-Setup-0.26.0-x64.exe', size: 125000000, url: 'https://example.com/x.exe' },
      /*
       * v0.73.1：真实 updater 一定会带 integrity（取 latest.yml 的结果）。
       * 预览模拟的是**正常网络**（ok: true），否则一进设置页就挂着一条警告，
       * 反而误导人。想看警告长什么样，把 ok 改成 false 跑一次 preview 即可。
       */
      integrity: { ok: true, message: '' },
      notes: '预览模式：这是模拟的更新说明。',
      publishedAt: new Date().toISOString()
    }),
    updateDownload: async () => ({ ok: false, message: '预览模式不支持下载' }),
    updateCancel: async () => ({ ok: true }),
    updateCleanup: async () => ({ ok: true }),
    updateCacheInfo: async () => ({
      ok: true,
      dir: 'C:\\Users\\demo\\AppData\\Local\\Temp\\test-tool-update',
      totalBytes: 0,
      fileCount: 0,
      installerCount: 0,
      downloading: false,
      pendingName: ''
    }),
    updateOpenDir: async () => ({ ok: false, message: '预览模式不能打开本地文件夹' }),
    updateInstall: async () => ({ ok: false, message: '预览模式不支持安装' }),
    onUpdateProgress: () => () => {},
    notesScan: async () => ({
      root: 'D:\\demo\\notes（预览模式模拟）',
      totalNotes: 2,
      errors: [],
      notes: [
        {
          relPath: '退款并发问题的复现步骤.md',
          name: '退款并发问题的复现步骤.md',
          dir: '',
          fullPath: 'D:\\demo\\notes\\refund-concurrency-repro.md',
          title: '退款并发问题的复现步骤',
          meta: { updatedAt: '2026-10-15', tags: [] },
          chars: 320,
          lines: 18,
          mtime: Date.now() - 86400000 * 2,
          size: 1200,
          body: '## 前置\n- 订单状态 PAID\n\n## 步骤\n1. 并发发起 2 次退款\n\n## 结论\n- 建议加唯一索引',
          sections: [
            { title: '前置', line: 3, text: '- 订单状态 `PAID`\n- 退款金额 = 订单金额', children: [] },
            { title: '步骤', line: 7, text: '1. 用同一个 `X-Request-Id` 并发发起 2 次退款\n2. 观察 `t_refund` 是否出现两条记录', children: [] },
            { title: '结论', line: 12, text: '- 幂等键只在网关生效，业务库没加唯一索引', children: [] }
          ]
        },
        {
          relPath: '接口联调记录.md',
          name: '接口联调记录.md',
          dir: '',
          fullPath: 'D:\\demo\\notes\\api-integration-log.md',
          title: '接口联调记录',
          meta: { updatedAt: '2026-11-10', tags: [] },
          chars: 180,
          lines: 10,
          mtime: Date.now() - 86400000 * 8,
          size: 800,
          body: '## 联调环境\n- 测试环境地址见配置\n\n## 问题\n- 返回 500',
          sections: [{ title: '联调环境', line: 3, text: '- 测试环境地址见配置', children: [] }]
        }
      ]
    }),
    notesOpenFile: async () => ({ ok: true }),
    notesReveal: async () => ({ ok: true }),
    notesPickDir: async () => ({ ok: false, message: '预览模式请直接编辑输入框' }),
    notesPickImport: async () => ({ ok: false, message: '预览模式不支持导入' }),
    notesImport: async () => ({ ok: false, message: '预览模式不支持导入' }),

    exportData: async (includeSecrets?: boolean, collection?: string) => {
      const lists: any[] = collection ? db[collection] || [] : Object.keys(db).reduce((acc: any[], k) => acc.concat(db[k]), []);
      const payload = {
        version: 1,
        exportedAt: new Date().toISOString(),
        includeSecrets: !!includeSecrets,
        records: lists.map((r: any) => ({
          collection: r.collection,
          title: r.title,
          data: clone(r.data),
          tags: r.tags,
          favorite: r.favorite,
          created_at: r.created_at,
          updated_at: r.updated_at
        }))
      };
      const name = `测试工作台-${collection || '备份'}-${new Date().toISOString().slice(0, 10)}.json`;
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      return { ok: true, file: name, count: payload.records.length };
    },
    importData: async () => ({ ok: false, message: '预览模式不支持导入（正式版可用）' }),
    /** v1.16.0 预览桩：缺陷清单保存 —— 预览里不落盘，回一个 ok 让界面提示已保存（file 只回文件名） */
    exportBugsFile: async (payload: any) => ({ ok: true, file: String((payload && payload.filename) || '') }),
    info: async () => ({
      version: '0.1.0-preview',
      dataDir: '(浏览器预览)',
      dbPath: '',
      backupDir: '',
      encryptionAvailable: false,
      backups: []
    })
  };

  /**
   * 编译期契约断言（评审 A5 的护栏）。
   *
   * 把 mock 的 surface 赋给 `RendererApi` 类型的变量：已冻结的那几个通道
   * （records / saveRecord / persistState / runsCases / jmxgenSave）只要形状对不上，
   * `tsc -p tsconfig.preflight.json --noEmit` 就会在这行报错。运行期没有副作用。
   *
   * 为什么值得多这一行：mock 是同一份契约的 4 个副本之一，而 scripts/test-mock-coverage.cjs
   * 用的是文本正则，只认「有没有这个名字」，不认形状 —— 名字对、返回裸数组照样能过。
   */
  const _mockMatchesContract: RendererApi = api;
  void _mockMatchesContract;

  (window as any).api = api;

  /**
   * 返回值只给测试用（老调用忽略它，行为不变）。
   * 拿来做一次性契约体检：`checkApiContract(installMockIfNeeded())`，
   * 见 src/api.ts 的 checkApiContract 注释。
   */
  return api;
}
