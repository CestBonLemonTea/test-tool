/* 接口只读镜像（OpenAPI → apis）测试
 *   1) 解析层：paths/method/servers/标签/参数摘要/$ref 内联/完整度/去重/各种坏文件
 *   2) store 层：幂等 upsert、只覆盖 OpenAPI 字段、认领手写记录、URL 变了不删老记录、落盘重开
 *   3) IPC 层：apis:sync 读文件、坏文件给明确错误、锁屏拒绝
 * 用一个 stub 顶掉 electron，不需要 GUI。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const Module = require('module');

const proj = path.join(__dirname, '..');
const tmp = path.join(os.tmpdir(), 'tt-openapi-' + Date.now());
const dirStore = path.join(tmp, 'store');
const dirIpc = path.join(tmp, 'ipc');
const fileDir = path.join(tmp, 'files');
fs.mkdirSync(fileDir, { recursive: true });

const handlers = {};
const clip = { value: '' };
const fakeElectron = {
  app: {
    setName() {},
    setAppUserModelId() {},
    setPath() {},
    getPath(p) {
      return path.join(tmp, p);
    },
    requestSingleInstanceLock() {
      return true;
    },
    on() {},
    once() {},
    whenReady() {
      return Promise.resolve();
    },
    quit() {},
    getVersion() {
      return '0.8.0';
    },
    commandLine: { appendSwitch() {} }
  },
  BrowserWindow: class {
    constructor() {
      this.webContents = { send() {}, on() {}, toggleDevTools() {} };
    }
    loadFile() {
      return Promise.resolve();
    }
    once() {}
    on() {}
    show() {}
    isMinimized() {
      return false;
    }
    restore() {}
    focus() {}
  },
  ipcMain: {
    handle(channel, fn) {
      handlers[channel] = fn;
    }
  },
  clipboard: {
    writeText(t) {
      clip.value = String(t);
    },
    readText() {
      return clip.value;
    },
    clear() {
      clip.value = '';
    }
  },
  shell: { openExternal: async () => true, openPath: async () => '', showItemInFolder() {} },
  Tray: class {
    setToolTip() {}
    setContextMenu() {}
    on() {}
    destroy() {}
  },
  Menu: { setApplicationMenu() {}, buildFromTemplate() { return {}; } },
  globalShortcut: { register() {}, unregisterAll() {} },
  /*
   * v0.99.1：main.js 在模块加载时就会调 protocol.registerSchemesAsPrivileged
   * （app:// 协议要求它在 app ready 之前注册）。桩里必须有这个方法，
   * 否则加载 main.js 直接抛错、整套断言跑不到（会被判「零断言」）。
   */
  protocol: {
    registerSchemesAsPrivileged() {},
    handle() {},
    unhandle() {},
    isProtocolHandled: () => false
  },
  dialog: {
    showErrorBox() {},
    showSaveDialog: async () => ({ canceled: true }),
    showOpenDialog: async () => ({ canceled: true })
  },
  nativeImage: { createFromPath() { return {}; } },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from('enc:' + s, 'utf8'),
    decryptString: (b) => b.toString('utf8').replace(/^enc:/, '')
  }
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'electron') return fakeElectron;
  return origLoad.apply(this, arguments);
};

const results = [];
function check(name, cond, extra) {
  results.push({ name, ok: !!cond, extra: cond ? '' : JSON.stringify(extra) });
}

/* ------------------------------ 测试用 OpenAPI ------------------------------ */

function baseDoc() {
  return {
    openapi: '3.0.1',
    info: { title: '示例 API', version: '1.4.0' },
    servers: [{ url: 'https://test.merchant.local/' }],
    paths: {
      '/api/v1/refund': {
        parameters: [{ name: 'tenantId', in: 'header', required: true, schema: { type: 'string' }, description: '租户' }],
        post: {
          tags: ['退款'],
          summary: '创建退款单',
          description: '创建退款单。金额不能超过订单实付。',
          parameters: [
            { name: 'X-Request-Id', in: 'header', required: true, schema: { type: 'string' }, description: '幂等键' },
            { name: 'orderNo', in: 'query', schema: { type: 'string' }, description: '订单号' }
          ],
          requestBody: {
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/RefundReq' }, example: { orderNo: 'SO1' } }
            }
          },
          responses: {
            200: { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/RefundResp' } } } }
          }
        }
      },
      '/api/v1/order/{orderNo}': {
        get: {
          tags: ['订单'],
          operationId: 'getOrder',
          // 故意不写 summary / description → 缺描述
          parameters: [{ name: 'orderNo', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            200: { description: 'ok', content: { 'application/json': { schema: { type: 'object', properties: { orderNo: { type: 'string' } } } } } }
          }
        }
      },
      '/api/v1/ping': {
        // 有描述、没 example → 缺示例
        get: { summary: '健康检查', responses: { 200: { description: 'ok', content: { 'text/plain': { schema: { type: 'string' } } } } } }
      },
      '/api/v1/echo': {
        put: {
          summary: 'Echo',
          requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { a: { type: 'string', example: 'x' } } } } } },
          responses: { 201: { description: 'created' } }
        }
      },
      '/api/v1/not-api': {
        // 非 HTTP 方法，必须忽略
        trace: { summary: '不该出现' },
        'x-custom': { summary: '也不该出现' }
      }
    },
    components: {
      schemas: {
        RefundReq: {
          type: 'object',
          required: ['orderNo', 'amount'],
          properties: { orderNo: { type: 'string' }, amount: { type: 'number', example: 99.9 } }
        },
        RefundResp: { type: 'object', properties: { refundNo: { type: 'string' } } }
      }
    }
  };
}

(async () => {
  const openapi = require(path.join(proj, 'electron', 'openapi.js'));

  // ================= 1. 解析层 =================
  const parsed = openapi.parseOpenApi(baseDoc());
  check('解析出 4 条接口（忽略非 HTTP 方法）', parsed.items.length === 4, parsed.items.map((i) => i.method + ' ' + i.url));
  check('method 一律大写', parsed.items.every((i) => i.method === i.method.toUpperCase()), parsed.items.map((i) => i.method));
  check(
    'url = servers 去尾斜杠 + path',
    parsed.items[0].url === 'https://test.merchant.local/api/v1/refund',
    parsed.items[0].url
  );
  check('name 优先取 summary', parsed.items[0].name === '创建退款单', parsed.items[0].name);
  check('没有 summary 时退回 operationId', !!parsed.items.find((i) => i.name === 'getOrder'), parsed.items.map((i) => i.name));
  check('module 取第一个 tag', parsed.items[0].module === '退款', parsed.items[0].module);
  check('没有 tag 时归到「未分组」', parsed.items.find((i) => i.url.endsWith('/ping')).module === '未分组');

  const refund = parsed.items[0];
  const paramLines = refund.params.split('\n');
  check(
    '参数摘要按 query → header 排序且必填带 *',
    paramLines.length === 3 &&
      paramLines[0].indexOf('query: orderNo') === 0 &&
      paramLines[1].indexOf('header: tenantId*') === 0 &&
      paramLines[2].indexOf('header: X-Request-Id*') === 0,
    paramLines
  );
  check('参数摘要带类型和描述', /header: X-Request-Id\* \(string\) 幂等键/.test(refund.params), refund.params);
  check('$ref 被内联进 reqSchema', refund.reqSchema.indexOf('"$ref"') < 0 && refund.reqSchema.indexOf('amount') >= 0, refund.reqSchema.slice(0, 120));
  check('respSchema 取 200 的 schema', refund.respSchema.indexOf('refundNo') >= 0, refund.respSchema.slice(0, 120));
  check('只有 201 时也能取到 respSchema', !!parsed.items.find((i) => i.method === 'PUT').reqSchema);
  check('有描述有 example → ok', refund.completeness === 'ok', refund.completeness);
  check('没描述 → missing-desc', parsed.items.find((i) => i.name === 'getOrder').completeness === 'missing-desc');
  check('有描述没 example → missing-example', parsed.items.find((i) => i.url.endsWith('/ping')).completeness === 'missing-example');
  check('每条都标 source = openapi', parsed.items.every((i) => i.source === 'openapi'));

  // servers 变量替换 / 无 servers
  const withVar = baseDoc();
  withVar.servers = [{ url: 'https://{host}/', variables: { host: { default: 'api.dev.local' } } }];
  check('servers 的 {变量} 用 default 填', openapi.parseOpenApi(withVar).items[0].url.indexOf('https://api.dev.local/api/v1/refund') === 0, openapi.parseOpenApi(withVar).items[0].url);

  const noServer = baseDoc();
  delete noServer.servers;
  check('没有 servers 时用相对 path', openapi.parseOpenApi(noServer).items[0].url === '/api/v1/refund', openapi.parseOpenApi(noServer).items[0].url);

  // 尾斜杠重复：/a 与 /a/ 归一成同一个键
  const dupDoc = baseDoc();
  dupDoc.paths['/api/v1/ping/'] = { get: { summary: '健康检查', responses: { 200: { description: 'ok' } } } };
  const dupParsed = openapi.parseOpenApi(dupDoc);
  check('同一 method + url（只差尾斜杠）只留一条', dupParsed.items.length === 4 && dupParsed.stats.dup === 1, {
    n: dupParsed.items.length,
    dup: dupParsed.stats.dup
  });

  // 坏文件
  const bad = [];
  const tryBad = (doc) => {
    try {
      openapi.parseOpenApi(doc);
      bad.push('no-throw');
    } catch (e) {
      bad.push(e.message);
    }
  };
  tryBad({ swagger: '2.0', paths: {} });
  check('Swagger 2.0 给明确报错', bad[0].indexOf('OpenAPI 3') >= 0, bad[0]);
  tryBad({ openapi: '4.0.0', paths: {} });
  check('openapi 版本不是 3 时报错', bad[1].indexOf('只支持 OpenAPI 3') >= 0, bad[1]);
  tryBad({ openapi: '3.0.0', paths: {} });
  check('paths 为空时报错', bad[2].indexOf('没有 paths') >= 0, bad[2]);
  tryBad('not-an-object');
  check('传字符串时报错而不是崩', typeof bad[3] === 'string' && bad[3].length > 0, bad[3]);

  // 超长 schema 截断
  const big = baseDoc();
  const props = {};
  for (let i = 0; i < 900; i++) props['field_' + i] = { type: 'string', description: '很长的说明文字啊啊啊啊' };
  big.components.schemas.RefundReq = { type: 'object', properties: props };
  const bigParsed = openapi.parseOpenApi(big);
  check('超长 Schema 截断并注明', bigParsed.items[0].reqSchema.indexOf('已截断') > 0 && bigParsed.items[0].reqSchema.length < 7000, bigParsed.items[0].reqSchema.length);

  // 循环 $ref 不能炸
  const loopDoc = {
    openapi: '3.0.0',
    info: { title: 'loop' },
    paths: {
      '/x': {
        post: {
          summary: '循环引用',
          requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/A' } } } },
          responses: { 200: { description: 'ok' } }
        }
      }
    },
    components: { schemas: { A: { type: 'object', properties: { child: { $ref: '#/components/schemas/A' } } } } }
  };
  let loopErr = null;
  try {
    openapi.parseOpenApi(loopDoc);
  } catch (e) {
    loopErr = e;
  }
  check('循环 $ref 不会栈溢出', loopErr === null, loopErr && loopErr.message);

  /* ================= 1.4 v0.74.7：解析预算（防「小文件撑爆主进程」） =================
   *
   * 老实现只有 depth>12 + 「同一个 ref 不重复走」两条限制，但 YAML 锚点/别名
   * 展开出来的是**实体副本**，几百字节的文件就能把节点数推到百万级。
   * 这一节验两件事：超预算要抛明确失败；预算不能误伤正常文档。
   */
  {
    const bombDoc = {
      openapi: '3.0.0',
      info: { title: 'bomb' },
      paths: {
        '/bomb': {
          post: {
            summary: '炸弹',
            requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Bomb' } } } },
            responses: { 200: { description: 'ok' } }
          }
        }
      },
      components: { schemas: { Bomb: { type: 'object', properties: {} } } }
    };
    // 一个属性大约算 3 个节点（键 + type 键 + 值），凑到预算的 2 倍以上
    const n = Math.ceil((openapi.MAX_RESOLVE_NODES * 2) / 3) + 100;
    for (let i = 0; i < n; i++) bombDoc.components.schemas.Bomb.properties['f' + i] = { type: 'string' };

    let bombErr = null;
    try {
      openapi.parseOpenApi(bombDoc);
    } catch (e) {
      bombErr = e;
    }
    check('展开节点超预算 → 抛 DOC_TOO_COMPLEX（不是把内存吃爆）', !!bombErr && bombErr.code === 'DOC_TOO_COMPLEX', bombErr && bombErr.message);
    check('超预算的文案是「文档过于复杂」这种人话', !!bombErr && /文档过于复杂/.test(String(bombErr.message)), bombErr && bombErr.message);
    check(
      '预算常量是个明确数字（' + openapi.MAX_RESOLVE_NODES + ' 量级）',
      openapi.MAX_RESOLVE_NODES >= 10000 && openapi.MAX_RESOLVE_NODES <= 200000,
      openapi.MAX_RESOLVE_NODES
    );

    // 边界：预算内的「大但正常」文档必须照旧解析成功，否则上限就是误伤
    const okDoc = baseDoc();
    okDoc.components.schemas.RefundReq = { type: 'object', properties: {} };
    for (let i = 0; i < 2000; i++) okDoc.components.schemas.RefundReq.properties['p' + i] = { type: 'string' };
    const okParsed = openapi.parseOpenApi(okDoc);
    check('2000 个字段的 schema 仍然解析成功（预算没误伤正常文档）', okParsed.items.length === 4, okParsed.items.length);
  }

  /* ============ 1.5 v0.74.7：openapifile 的扩展名白名单 + 别名预检 ============ */
  {
    const openapifile = require(path.join(proj, 'electron', 'openapifile.js'));
    const oaDir = path.join(fileDir, 'oa');
    fs.mkdirSync(oaDir, { recursive: true });

    const goodJson = path.join(oaDir, 'good.openapi.json');
    fs.writeFileSync(goodJson, JSON.stringify(baseDoc()), 'utf8');
    check('扩展名白名单：.json 照常解析', openapifile.parseFile(goodJson).ok === true);

    const txtFile = path.join(oaDir, 'openapi.txt');
    fs.writeFileSync(txtFile, JSON.stringify(baseDoc()), 'utf8');
    const txtRes = openapifile.parseFile(txtFile);
    check('扩展名不是 .json/.yaml/.yml → 直接拒（并说清支持哪三种）', txtRes.ok === false && /\.json/.test(txtRes.message) && /\.yaml/.test(txtRes.message), txtRes);

    const yamlInJson = path.join(oaDir, 'actually-yaml.json');
    fs.writeFileSync(yamlInJson, 'openapi: 3.0.1\npaths:\n  /a:\n    get:\n      responses:\n        "200":\n          description: ok\n', 'utf8');
    const yamlInJsonRes = openapifile.parseFile(yamlInJson);
    check('扩展名说了 .json 就不再偷偷回落 YAML（报解析失败）', yamlInJsonRes.ok === false && /解析失败/.test(yamlInJsonRes.message), yamlInJsonRes);

    // 深层级别名：600 个锚点 + 600 个别名（真解析完就已经把内存吃掉了，所以必须在 load 之前拦）
    const lines = [
      'openapi: 3.0.1',
      'info:',
      '  title: bomb',
      '  version: 1.0.0',
      'paths:',
      '  /x:',
      '    post:',
      '      summary: x',
      '      responses:',
      "        '200':",
      '          description: ok',
      'components:',
      '  schemas:'
    ];
    for (let i = 0; i < 600; i++) lines.push('    a' + i + ': &anc' + i + ' {type: string}');
    for (let i = 0; i < 600; i++) lines.push('    b' + i + ': *anc' + i);
    const bombYaml = path.join(oaDir, 'bomb.yaml');
    fs.writeFileSync(bombYaml, lines.join('\n') + '\n', 'utf8');
    const bombRes = openapifile.parseFile(bombYaml);
    check('锚点/别名超过阈值 → yaml.load 之前就拒（DOC_TOO_COMPLEX）', bombRes.ok === false && bombRes.code === 'DOC_TOO_COMPLEX', bombRes);
    check('拒绝文案说清是「锚点/别名太多」', /锚点\/别名/.test(String(bombRes.message || '')), bombRes.message);

    // 不误杀：描述里的 markdown 加粗 / glob 写法不是别名
    const boldYaml = path.join(oaDir, 'bold.yaml');
    fs.writeFileSync(
      boldYaml,
      [
        'openapi: 3.0.1',
        'info:',
        '  title: 说明里有 **重点** 和 - "*.js" 这种写法',
        '  version: 1.0.0',
        'paths:',
        '  /a:',
        '    get:',
        '      summary: 查询 **全部** 记录',
        '      responses:',
        "        '200':",
        '          description: ok'
      ].join('\n') + '\n',
      'utf8'
    );
    check('描述里的 ** 加粗不会被当成别名（不误杀正常文档）', openapifile.parseFile(boldYaml).ok === true, openapifile.parseFile(boldYaml).message);
  }

  // ================= 1.5 变更 diff（纯函数） =================
  const d1 = openapi.diffApi(
    { paramSpec: JSON.stringify([{ in: 'query', name: 'a', required: false, type: 'string' }]) },
    { paramSpec: JSON.stringify([{ in: 'query', name: 'a', required: true, type: 'string' }]) }
  );
  check('可选参数变必填也算「必填参数 +1」', d1.length === 1 && d1[0].kind === 'req-param-add' && d1[0].detail === 'a', d1);

  const d2 = openapi.diffApi(
    { paramSpec: JSON.stringify([{ in: 'query', name: 'a', required: true, type: 'string' }]) },
    { paramSpec: JSON.stringify([{ in: 'query', name: 'a', required: true, type: 'number' }]) }
  );
  check('参数类型变化能检出', d2.length === 1 && d2[0].kind === 'param-type' && d2[0].detail.indexOf('string→number') >= 0, d2);

  const d3 = openapi.diffApi(
    { paramSpec: JSON.stringify([{ in: 'query', name: 'gone', required: true, type: 'string' }]) },
    { paramSpec: '[]' }
  );
  check('必填参数被删能检出', d3.length === 1 && d3[0].kind === 'req-param-remove', d3);

  const d4 = openapi.diffApi(
    { reqSchema: JSON.stringify({ type: 'object', required: ['x'], properties: { x: { type: 'string' }, y: { type: 'string' } } }) },
    { reqSchema: JSON.stringify({ type: 'object', required: ['x', 'z'], properties: { x: { type: 'string' }, z: { type: 'string' } } }) }
  );
  const kinds4 = d4.map((c) => c.kind).sort();
  check('请求体：必填 +1、字段增删都能检出', kinds4.indexOf('req-required-add') >= 0 && kinds4.indexOf('req-field-add') >= 0 && kinds4.indexOf('req-field-remove') >= 0, d4);

  const d5 = openapi.diffApi(
    { respSchema: JSON.stringify({ type: 'object', properties: { ok: { type: 'boolean' } } }) },
    { respSchema: JSON.stringify({ type: 'array', items: { type: 'object', properties: { ok: { type: 'boolean' }, msg: { type: 'string' } } } }) }
  );
  check('响应体是数组时钻一层再比', d5.length === 1 && d5[0].kind === 'resp-field-add' && d5[0].detail === 'msg', d5);

  check('只改描述 → 没有结构变更', openapi.diffApi({ summary: '旧' }, { summary: '新' }).length === 0);
  check('老记录没有镜像字段 → 不算变更（不虚报）', openapi.diffApi({}, { paramSpec: '[]', reqSchema: '{"type":"object"}' }).length === 0);
  check('完全一样 → 0 条', openapi.diffApi({ paramSpec: '[]' }, { paramSpec: '[]' }).length === 0);
  check('坏 JSON 不会抛异常', (() => {
    try {
      openapi.diffApi({ paramSpec: '{oops', reqSchema: 'nope' }, { paramSpec: '[]', reqSchema: '{}' });
      return true;
    } catch (e) {
      return false;
    }
  })());

  const many = {};
  for (let i = 0; i < 30; i++) many['p' + i] = { type: 'string' };
  const d6 = openapi.diffApi({ reqSchema: JSON.stringify({ type: 'object', properties: {} }) }, { reqSchema: JSON.stringify({ type: 'object', properties: many }) });
  check('变更条数有上限（最多 8 项）', d6.length <= 8 && d6.length > 0, d6.length);

  // ================= 2. store 层 =================
  const store = require(path.join(proj, 'electron', 'store'));
  await store.init(dirStore);
  const items = () => openapi.parseOpenApi(baseDoc()).items;

  const s1 = store.syncApis({ items: items() });
  check('首次同步全部新增', s1.added === 4 && s1.updated === 0 && s1.total === 4, s1);
  check('库里正好 4 条接口记录', store.list('apis').length === 4, store.list('apis').length);
  check('缺描述计数 = 1', s1.missingDesc === 1, s1.missingDesc);

  const s2 = store.syncApis({ items: items() });
  check('再同步同一份：0 新增 0 更新 4 跳过', s2.added === 0 && s2.updated === 0 && s2.skipped === 4, s2);
  check('重复同步不产生重复记录（幂等）', store.list('apis').length === 4, store.list('apis').length);

  const refundRec = store.list('apis').find((r) => r.data.url === 'https://test.merchant.local/api/v1/refund');
  check('镜像字段写进记录（module/summary/source/syncedAt）', refundRec.data.module === '退款' && !!refundRec.data.syncedAt && refundRec.data.source === 'openapi', refundRec.data.module);

  // 用户写了备注、打了标签、收藏，然后 Apifox 里改了描述
  store.save({
    id: refundRec.id,
    collection: 'apis',
    data: Object.assign({}, refundRec.data, { myNote: '回调有 3 秒延迟', headers: 'X-A: 1', body: '{"a":1}', note: '手写备注' }),
    tags: ['退款', '核心'],
    favorite: true
  });
  const changedDoc = baseDoc();
  changedDoc.paths['/api/v1/refund'].post.description = '改过的描述：金额不能超过订单实付，且需传幂等键。';
  const s3 = store.syncApis({ items: openapi.parseOpenApi(changedDoc).items });
  const afterChange = store.get(refundRec.id);
  check('描述变了会更新这条', s3.updated === 1 && afterChange.data.summary.indexOf('改过的描述') >= 0, s3);
  check('myNote 不被覆盖', afterChange.data.myNote === '回调有 3 秒延迟', afterChange.data.myNote);
  // headers / body 现在由同步管理（v0.27.1 起从 openapi 的 example 生成），
  // 只有 note / myNote 这类「用户字段」不被覆盖
  check('note 不被覆盖', afterChange.data.note === '手写备注', afterChange.data.note);
  check('headers 由同步更新（不再保留手填值）', afterChange.data.headers !== 'X-A: 1', afterChange.data.headers);
  check('tags / favorite 保留', afterChange.tags.indexOf('退款') >= 0 && afterChange.favorite === true, { tags: afterChange.tags, fav: afterChange.favorite });
  check('只改描述 → 不算「有变更」（updated 但 changed=0）', s3.updated === 1 && s3.changed === 0, { updated: s3.updated, changed: s3.changed });
  check('没变更时不写 lastChange', !afterChange.data.lastChange, afterChange.data.lastChange);
  check('没变更时「上次同步变更」清空', store.lastSyncChanges() === null, store.lastSyncChanges());

  // ---- 结构化变更：加一个必填 header + 一个新响应字段，并且这条接口挂了用例 ----
  store.links.add({ apiId: refundRec.id, filePath: '退款/退款主流程.md', caseTitle: '正常退款成功' });
  const structDoc = baseDoc();
  structDoc.paths['/api/v1/refund'].post.description = '改过的描述：金额不能超过订单实付，且需传幂等键。';
  structDoc.paths['/api/v1/refund'].post.parameters.push({ name: 'X-Idem-Key', in: 'header', required: true, schema: { type: 'string' } });
  structDoc.components.schemas.RefundResp.properties.refundReason = { type: 'string' };
  const s3b = store.syncApis({ items: openapi.parseOpenApi(structDoc).items });
  const afterStruct = store.get(refundRec.id);
  const lastChange = afterStruct.data.lastChange ? JSON.parse(afterStruct.data.lastChange) : null;
  check('结构变了 → changed=1、updated=1', s3b.updated === 1 && s3b.changed === 1, { updated: s3b.updated, changed: s3b.changed });
  check('变更清单带 apiId / 名称 / 结构标签', (() => {
    const c = (s3b.changedList || [])[0];
    return !!c && c.apiId === refundRec.id && c.name === '创建退款单' && c.changes.some((x) => x.label === '必填参数 +1' && x.detail === 'X-Idem-Key');
  })(), s3b.changedList);
  check('响应体字段新增也算变更', (s3b.changedList[0].changes || []).some((x) => x.kind === 'resp-field-add' && x.detail === 'refundReason'), s3b.changedList[0].changes);
  check('变更落到记录的 lastChange（带时间）', !!lastChange && lastChange.changes.length >= 2 && lastChange.at > 0, lastChange);
  check('影响面：这条变更接口挂着 1 条用例', s3b.affectedCases === 1 && s3b.changedList[0].cases[0].caseTitle === '正常退款成功', { affected: s3b.affectedCases, cases: s3b.changedList[0].cases });
  check('变更清单落 meta，关掉卡片还能再打开', (() => {
    const m = store.lastSyncChanges();
    return !!m && m.changed.length === 1 && m.changed[0].apiId === refundRec.id && m.affectedCases === 1;
  })(), store.lastSyncChanges());

  // ---- 同一份再同步：没有变化 → 不算变更，meta 清空（「上次同步」永远指最近一次） ----
  const s3c = store.syncApis({ items: openapi.parseOpenApi(structDoc).items });
  check('无变化再同步：changed=0 且 meta 清空', s3c.changed === 0 && store.lastSyncChanges() === null, { s3c: s3c.changed, meta: store.lastSyncChanges() });

  // ---- 把加的参数再删掉（回退）→ 检出「必填参数 -1」 ----
  const revertDoc = baseDoc();
  revertDoc.paths['/api/v1/refund'].post.description = '改过的描述：金额不能超过订单实付，且需传幂等键。';
  const s3d = store.syncApis({ items: openapi.parseOpenApi(revertDoc).items });
  check('参数被删掉也能检出（必填参数 -1）', s3d.changed === 1 && (s3d.changedList[0].changes || []).some((x) => x.kind === 'req-param-remove' && x.detail === 'X-Idem-Key'), s3d.changedList);
  check('回退后 lastChange 反映最近一次', (() => {
    const lc = JSON.parse(store.get(refundRec.id).data.lastChange || '{}');
    return (lc.changes || []).some((x) => x.kind === 'req-param-remove');
  })());
  store.links.save({ apiId: refundRec.id, targets: [] });

  // 手写的占位接口：先手动建（Apifox 里还没有），后来导出文件里出现了同 method+url → 应被认领
  const beforeAdopt = store.list('apis').length;
  const manual = store.save({
    collection: 'apis',
    data: { name: '手写的发券接口', method: 'POST', url: 'https://test.merchant.local/api/v1/coupon', myNote: '先占位，等开发给真实路径' },
    tags: ['占位'],
    favorite: false
  });
  const adoptDoc = baseDoc();
  adoptDoc.paths['/api/v1/coupon'] = {
    post: { tags: ['营销'], summary: '发放优惠券', responses: { 200: { description: 'ok' } } }
  };
  const s4 = store.syncApis({ items: openapi.parseOpenApi(adoptDoc).items });
  const adopted = store.get(manual.id);
  check('手写占位接口被认领（不新增重复记录）', store.list('apis').length === beforeAdopt + 1 && s4.added === 0, { len: store.list('apis').length, s4 });
  check('认领后 source 变 openapi、名字跟 Apifox 走、myNote 保留', adopted.data.source === 'openapi' && adopted.data.name === '发放优惠券' && adopted.data.myNote === '先占位，等开发给真实路径', adopted.data);

  // URL 变了 → 新增一条，老记录不删
  const renamed = baseDoc();
  renamed.paths['/api/v1/coupon'] = adoptDoc.paths['/api/v1/coupon'];
  renamed.paths['/api/v1/ping2'] = renamed.paths['/api/v1/ping'];
  delete renamed.paths['/api/v1/ping'];
  const beforeRename = store.list('apis').length;
  const s5 = store.syncApis({ items: openapi.parseOpenApi(renamed).items });
  const urls = store.list('apis').map((r) => r.data.url);
  check('URL 变了算新增', s5.added === 1 && store.list('apis').length === beforeRename + 1, s5);
  check('老 URL 的记录还在（不偷偷删）', urls.indexOf('https://test.merchant.local/api/v1/ping') >= 0 && urls.indexOf('https://test.merchant.local/api/v1/ping2') >= 0, urls);

  // 同一批重复 + 残缺条目
  const s6 = store.syncApis({
    items: [
      { method: 'GET', url: 'https://test.merchant.local/api/v1/dup', name: 'dup' },
      { method: 'GET', url: 'https://test.merchant.local/api/v1/dup', name: 'dup' },
      { name: '没有 method 和 url' },
      null
    ]
  });
  check(
    '同一批重复只写一条、残缺条目计入 invalid',
    s6.added === 1 && s6.dupInBatch === 1 && s6.invalid === 2 &&
      store.list('apis').filter((r) => r.data.url === 'https://test.merchant.local/api/v1/dup').length === 1,
    s6
  );

  // 尾斜杠 / 大小写归一
  const s7 = store.syncApis({ items: [{ method: 'get', url: 'https://test.merchant.local/api/v1/dup/', name: 'dup' }] });
  check('尾斜杠和大小写不同视为同一条', s7.added === 0, s7);

  const s8 = store.syncApis({ items: [] });
  check('空同步不报错', s8 && s8.added === 0 && s8.total === 0, s8);

  // 落盘重开
  const countBefore = store.list('apis').length;
  store.persist();
  await store.init(dirStore);
  check('重开后接口记录还在', store.list('apis').length === countBefore, store.list('apis').length);
  check('重开后 myNote 还在', store.get(refundRec.id).data.myNote === '回调有 3 秒延迟', store.get(refundRec.id).data.myNote);

  // ================= 3. IPC 层 =================
  const goodFile = path.join(fileDir, 'openapi.json');
  fs.writeFileSync(goodFile, JSON.stringify(baseDoc()), 'utf8');
  const badFile = path.join(fileDir, 'broken.json');
  fs.writeFileSync(badFile, '{ not json', 'utf8');
  const swaggerFile = path.join(fileDir, 'swagger2.json');
  fs.writeFileSync(swaggerFile, JSON.stringify({ swagger: '2.0', paths: {} }), 'utf8');

  process.env.TT_DATA_DIR = dirIpc;
  require(path.join(proj, 'electron', 'main.js'));
  await new Promise((r) => setTimeout(r, 2500));
  /*
 * v0.94.0：通道收敛后 main.js 只注册 rpc:invoke（见 electron/ipc/rpc.js）。
 * 这里优先走同名老通道（DSH_LEGACY_CHANNELS=1 的回滚路径仍然覆盖到），
 * 没有就走 rpc:invoke 的 method 分发 —— 断言测的仍是「这个能力能不能调」。
 */
const methodsOf = () => require(path.join(proj, 'electron', 'ipc', 'rpc.js')).getRegisteredMethods();
const call = (channel, payload) =>
  typeof handlers[channel] === 'function'
    ? handlers[channel]({}, payload)
    : handlers['rpc:invoke']({}, { method: channel, payload });

  // apis:sync 现在对直传的 file 做白名单校验（v0.51.0 补的路径守卫）。
  // 生产里这一步由 dialog 完成并 rememberPicked；测试直接塞路径，
  // 所以这里等价地登记一次「用户选过这个目录」，否则会回 OUTSIDE_ROOT。
  require(path.join(proj, 'electron', 'shared-helpers.js')).rememberPicked(fileDir);

  /* v0.94.0：收敛后方法不再注册成通道，改为查方法表 */
  check('apis:sync 方法已注册', methodsOf().indexOf('apis:sync') >= 0, methodsOf().filter((k) => k.indexOf('apis:') === 0));

  const synced = await call('apis:sync', { file: goodFile });
  check('IPC 读文件同步成功', !!(synced && synced.ok) && synced.stats.added === 4, synced && synced.stats);
  check('IPC 返回文件信息与项目元信息', synced.file === goodFile && synced.doc.title === '示例 API' && synced.doc.version === '1.4.0', synced.doc);

  const again = await call('apis:sync', { file: goodFile });
  check('IPC 重复同步幂等', again.stats.added === 0 && again.stats.skipped === 4, again.stats);
  check('IPC 同步结果带变更字段', typeof again.stats.changed === 'number' && Array.isArray(again.stats.changedList) && again.stats.changed === 0, again.stats);
  check('apis:lastSync 方法已注册', methodsOf().indexOf('apis:lastSync') >= 0, methodsOf().filter((k) => k.indexOf('apis:') === 0));
  check('这次没变更 → apis:lastSync 返回 null', (await call('apis:lastSync')) === null);

  const missing = await call('apis:sync', { file: path.join(fileDir, 'nope.json') });
  check('文件不存在时返回 ok:false 而不是抛错', missing && missing.ok === false && !!missing.message, missing);

  const broken = await call('apis:sync', { file: badFile });
  check('坏 JSON 返回 ok:false 且说明原因', broken && broken.ok === false && broken.message.indexOf('JSON') >= 0, broken);

  const swag = await call('apis:sync', { file: swaggerFile });
  check('Swagger 2.0 文件给出「重新导出 OpenAPI 3」提示', swag && swag.ok === false && swag.message.indexOf('OpenAPI 3') >= 0, swag);

  /* v0.74.7：超预算的文档走 IPC 也要带 code
   * 原来 apis:sync 的 catch 只回 message，而 openapi:parseFile 已经带 code ——
   * 同一个错误两种形状，界面就没法按类型给下一步。 */
  {
    const bombFile = path.join(fileDir, 'bomb.json');
    const bombJson = {
      openapi: '3.0.1',
      info: { title: 'bomb', version: '1' },
      paths: {
        '/x': {
          post: {
            summary: 'x',
            requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/B' } } } },
            responses: { 200: { description: 'ok' } }
          }
        }
      },
      components: { schemas: { B: { type: 'object', properties: {} } } }
    };
    const bombN = Math.ceil((openapi.MAX_RESOLVE_NODES * 2) / 3) + 100;
    for (let i = 0; i < bombN; i++) bombJson.components.schemas.B.properties['f' + i] = { type: 'string' };
    fs.writeFileSync(bombFile, JSON.stringify(bombJson), 'utf8');

    const bombSync = await call('apis:sync', { file: bombFile });
    check(
      'IPC：超预算的文档回 ok:false + code=DOC_TOO_COMPLEX（和 openapi:parseFile 同形状）',
      !!(bombSync && bombSync.ok === false && bombSync.code === 'DOC_TOO_COMPLEX'),
      bombSync
    );
    check('IPC：超预算的文案是「文档过于复杂」这种人话', /文档过于复杂/.test(String((bombSync && bombSync.message) || '')), bombSync && bombSync.message);
    check('IPC：超预算时一条记录都没写进库（不留半成品）', store.list('apis').every((r) => r.data.url.indexOf('/x') !== 0), store.list('apis').length);
  }

  // ---- body / headers 从 requestBody 的 example 和 header 参数生成 ----
  const { parseOpenApi } = require(path.join(__dirname, '..', 'electron', 'openapi.js'));
  const withBody = parseOpenApi({
    openapi: '3.0.1',
    info: { title: 't', version: '1' },
    paths: {
      '/pet': {
        post: {
          summary: '新建宠物',
          tags: ['宠物'],
          requestBody: {
            content: {
              'application/x-www-form-urlencoded': {
                schema: { type: 'object', properties: { name: { type: 'string' }, status: { type: 'string' } } },
                example: { name: 'Hello Kitty', status: 'sold' }
              }
            }
          }
        }
      },
      '/item': {
        post: {
          summary: '新建条目',
          requestBody: {
            content: {
              'application/json': {
                schema: { type: 'object', properties: { id: { type: 'integer' } } },
                example: { id: 1, name: 'x' }
              }
            }
          }
        }
      },
      '/plain': {
        post: {
          summary: '无示例',
          requestBody: {
            content: { 'application/json': { schema: { type: 'object', properties: {} } } }
          }
        }
      },
      '/withHeader': {
        get: {
          summary: '带 header 参数',
          parameters: [
            { name: 'api_key', in: 'header', required: true, schema: { type: 'string' } },
            { name: 'page', in: 'query', schema: { type: 'integer' } }
          ]
        }
      }
    }
  });
  const byUrl = (u) => (withBody.items || []).find((it) => it.url === u);

  const pet = byUrl('/pet');
  check('form-urlencoded 的 example 转成 key=value', pet && pet.body === 'name=Hello%20Kitty&status=sold', pet && pet.body);
  check('bodyType 是 x-www-form-urlencoded', pet && pet.bodyType === 'x-www-form-urlencoded', pet && pet.bodyType);

  const item = byUrl('/item');
  check('JSON 的 example 转成格式化 JSON', item && /"id": 1/.test(item.body), item && item.body);
  check('bodyType 是 json', item && item.bodyType === 'json', item && item.bodyType);

  const plain = byUrl('/plain');
  check('没有 example 时 body 为空', plain && plain.body === '', plain && plain.body);
  check('没有 requestBody 时 bodyType 是 none', byUrl('/withHeader') && byUrl('/withHeader').bodyType === 'none', byUrl('/withHeader') && byUrl('/withHeader').bodyType);

  const wh = byUrl('/withHeader');
  check('header 参数转成 headers 文本', wh && wh.headers === 'api_key: <string>', wh && wh.headers);
  check('query 参数不进 headers', wh && wh.headers.indexOf('page') < 0, wh && wh.headers);

  // ---- paramTable / respExample ----
  const pt = wh && JSON.parse(wh.paramTable || '[]');
  check('paramTable 是数组', Array.isArray(pt), typeof pt);
  check('paramTable 含 2 个参数', pt && pt.length === 2, pt && pt.length);
  check('paramTable 有 in/name/type', pt && pt[0].in && pt[0].name && pt[0].type !== undefined, pt && pt[0]);
  check('paramTable 标了 required', pt && pt.some((p) => p.required === true), pt);

  const withResp = parseOpenApi({
    openapi: '3.0.1',
    info: { title: 't', version: '1' },
    paths: {
      '/x': {
        get: {
          summary: 'x',
          responses: {
            200: {
              content: {
                'application/json': {
                  schema: { type: 'object', properties: { code: { type: 'integer' } } },
                  example: { code: 0, msg: 'ok' }
                }
              }
            }
          }
        }
      }
    }
  });
  const xItem = (withResp.items || []).find((it) => it.url === '/x');
  check('respExample 提取响应示例', xItem && /"code": 0/.test(xItem.respExample), xItem && xItem.respExample);
  check('respExample 是格式化 JSON', xItem && xItem.respExample.indexOf('\n') > 0, xItem && xItem.respExample);

  // ---- 关键：同步白名单必须包含所有新字段 ----
  // v0.27.1/0.27.2 的 bug：解析对了但 store 的白名单漏了字段，存不进去
  const storeSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'store.js'), 'utf8');
  const m = /const API_SYNCED_KEYS = \[([\s\S]*?)\];/.exec(storeSrc);
  const syncedKeys = m ? m[1].match(/'([^']+)'/g).map((s) => s.replace(/'/g, '')) : [];
  const REQUIRED_KEYS = ['body', 'bodyType', 'headers', 'paramTable', 'respExample', 'reqSchema', 'respSchema'];
  for (const k of REQUIRED_KEYS) {
    check(`同步白名单含 ${k}`, syncedKeys.includes(k), syncedKeys);
  }

  const pinSet = await call('pin:set', { oldPin: '', pin: '2468' });
  await call('app:lock');
  let lockedErr = null;
  try {
    await call('apis:sync', { file: goodFile });
  } catch (e) {
    lockedErr = e;
  }
  check('锁定后同步被拒绝', !!(pinSet && pinSet.ok && lockedErr && lockedErr.code === 'LOCKED'), lockedErr && lockedErr.code);
  let lockedLast = null;
  try {
    await call('apis:lastSync');
  } catch (e) {
    lockedLast = e;
  }
  check('锁定后读变更清单也被拒绝', !!(lockedLast && lockedLast.code === 'LOCKED'), lockedLast && lockedLast.code);
  await call('app:unlock', { pin: '2468' });

  /**
   * ================= v0.72：同步结果的「没写进库」明细 =================
   *
   * 用户反馈：结果卡片只报「跳过 2」，不知道跳过了哪两条、为什么跳过。
   * 修法同 v0.69 的「忽略明细」：stats 带上 skippedList（带原因）+ 总数。
   *
   * 这一节是**永久断言** —— 之前只有临时脚本验过，容易被改回去（退回「只报数」）。
   */
  {
    const syncResult = await call('apis:sync', { file: goodFile });
    const st = (syncResult && syncResult.stats) || {};

    // 1. 新字段存在
    check('同步 stats 带 skippedList（明细数组）', Array.isArray(st.skippedList), typeof st.skippedList);
    check('同步 stats 带 skippedListTotal（截断前总数）', typeof st.skippedListTotal === 'number', st.skippedListTotal);

    // 2. 每条明细都有「谁 + 为什么」
    const rows = Array.isArray(st.skippedList) ? st.skippedList : [];
    check(
      '明细每条都带 kind（能分清是重复 / 无效 / 没变）',
      rows.length > 0 && rows.every((r) => r && typeof r.kind === 'string' && r.kind.length > 0),
      rows.map((r) => r && r.kind)
    );
    check(
      '明细每条都带 reason（中文原因，不是空）',
      rows.length > 0 && rows.every((r) => r && typeof r.reason === 'string' && r.reason.length >= 4),
      rows.map((r) => r && r.reason)
    );

    // 3. 限条数：不能一次列 200 条把卡片撑爆
    check('明细最多 8 条（防刷屏）', rows.length <= 8, rows.length);
    check(
      '截断时 skippedListTotal 仍报真实总数（≥ 明细条数）',
      st.skippedListTotal >= rows.length,
      { total: st.skippedListTotal, listed: rows.length }
    );

    // 4. 原有口径不能变（added/updated/unchanged 三个数字必须仍在）
    check(
      '原有计数口径没被明细挤掉（added/updated/unchanged/skipped 都在）',
      ['added', 'updated', 'unchanged', 'skipped'].every((k) => typeof st[k] === 'number'),
      { added: st.added, updated: st.updated, unchanged: st.unchanged, skipped: st.skipped }
    );

    // 5. 用户资产不被同步覆盖（这条是模块底线，加明细时最容易顺手写坏）
    const before = await call('records:list', { collection: 'apis' });
    const firstApi = (before && before.rows && before.rows[0]) || null;
    if (firstApi) {
      const id = firstApi.id;
      await call('records:save', {
        collection: 'apis',
        id,
        data: Object.assign({}, firstApi.data, { myNote: '我的批注', favorite: true })
      });
      await call('apis:sync', { file: goodFile });
      const after = await call('records:list', { collection: 'apis' });
      const same = (after.rows || []).find((r) => r.id === id);
      check(
        '同步不会覆盖用户资产（myNote / favorite）',
        !!same && same.data.myNote === '我的批注' && same.data.favorite === true,
        same && { myNote: same.data.myNote, favorite: same.data.favorite }
      );
    }
  }

  // ================= 汇总 =================
  const failed = results.filter((r) => !r.ok);
  for (const r of results) if (!r.ok) console.log('  ✗ ' + r.name + (r.extra ? '\n      ' + r.extra : ''));
  console.log(`\n${results.length - failed.length}/${results.length} passed\n`);
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch (e) {
    /* 清不掉就算了，在系统临时目录里 */
  }
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error('[test-openapi] 崩了：', e);
  process.exit(1);
});