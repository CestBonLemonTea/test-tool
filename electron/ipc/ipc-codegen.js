'use strict';
/**
 * ipc-codegen.js —— 代码骨架生成 + SQL 脚本生成域的 IPC。
 * 从 main.js 搬迁而来，通道名/参数/返回值与搬迁前完全一致。
 *
 * codegen:* 从接口记录 / JSON / 页面元素生成 Java/Python 骨架（纯模板替换，不做 AST）。
 * sqlgen:* 只生成 SQL，不连数据库、不执行。
 */
const codegen = require('../../shared/codegen');
const sqlgen = require('../../shared/sqlgen');
/** v0.81.0：接口地址可能是相对路径，生成前按当前环境拼成完整地址（纯函数，零依赖） */
const { resolveApiUrl, siteVariables, substituteEnvVars, makeEnvLedger } = require('../../shared/envResolve');
/**
 * 扫描边界集中一处（electron/limits.js）。
 * 这三个值原先就写死在本文件的 codegen:scanJava 里，现在搬出去给知识库 / 笔记 / 用例
 * 三处扫描共用 —— 具体数值和「为什么是这组数」写在 limits.js 的注释里，这条只是引用。
 */
const { MAX_DEPTH, MAX_FILES, MAX_BYTES } = require('../limits');

/**
 * 积木视图直接写盘时的文件名守卫（v0.60）。
 *
 * 只收「单段文件名」：不含路径分隔符、不含 ..、不以点开头；
 * 扩展名必须在「这个生成目标」允许的那几个里 —— 免得传到一股 .exe 或者别的东西上。
 *
 * @returns 出错时返回 { ok:false, message }，通过返回 null
 */
function checkInlineFilename(name, targetKey) {
  const n = String(name || '').trim();
  if (!n) return { ok: false, message: '缺少文件名' };
  if (/[\\/]/.test(n) || n.indexOf('..') >= 0) {
    return { ok: false, message: '文件名只能是单段名字，不能带目录' };
  }
  if (/[<>:"|?*\u0000-\u001f]/.test(n)) {
    return { ok: false, message: '文件名里有不能用的字符' };
  }
  if (n.startsWith('.')) return { ok: false, message: '文件名不能以点开头' };
  const allowed = targetKey.indexOf('python') === 0 ? ['.py'] : targetKey.indexOf('java') === 0 ? ['.java'] : [];
  if (allowed.length) {
    const ext = n.slice(n.lastIndexOf('.')).toLowerCase();
    if (n.lastIndexOf('.') <= 0 || allowed.indexOf(ext) < 0) {
      return { ok: false, message: '这个生成目标只写 ' + allowed.join(' / ') + ' 文件（收到 ' + n + '）' };
    }
  }
  return null;
}

/**
 * 从页面对象类文件里猜类名（v0.63）。
 *
 * 优先级：文件里真实的 `class X` 声明 > 文件名去掉扩展名。
 * 为什么不能只靠文件名：有人一个文件里放多个类，也有人用 `class LoginPageTests`
 * 这种带后缀的命名；反过来文件名也可能叫 `LoginPageHelper` 而真正的页面对象类
 * 叫 `LoginPage`。所以先找声明，找不到再退回文件名，并把「怎么来的」告诉界面。
 *
 * @returns {{className:string, kind:'java'|'python'|'kotlin'|'', source:'declared'|'filename', message:string}}
 */
function guessClassFromFile(file, text) {
  const base = String(file || '').replace(/\\/g, '/').split('/').pop() || '';
  const ext = (base.match(/\.([A-Za-z0-9]+)$/) || [])[1] || '';
  const kind =
    ext === 'java' ? 'java' : ext === 'py' ? 'python' : ext === 'kt' ? 'kotlin' : '';
  const fileBase = base.replace(/\.[^.]+$/, '');
  const src = String(text || '');

  // Java / Kotlin：public class LoginPage / public final class X / open class X / data class X
  // 修饰符可能连着好几个（public final class），所以用「一个或多个修饰符」
  const javaDecl =
    /(?:^|\n)\s*(?:(?:public|private|protected|abstract|final|open|data|sealed|static)\s+)*(?:class|interface)\s+([A-Za-z_$][\w$]*)/.exec(
      src
    );
  // Python：class LoginPage(Base):（排除「# class ...」注释）
  let pyDecl = null;
  const pyRe = /(?:^|\n)\s*class\s+([A-Za-z_][\w]*)\s*[:(]/g;
  let m;
  while ((m = pyRe.exec(src))) {
    const before = src.slice(0, m.index + 1);
    const lineStart = before.lastIndexOf('\n') + 1;
    const line = src.slice(lineStart, m.index + 40);
    if (line.trimStart().startsWith('#')) continue; // 注释掉的不算
    pyDecl = m;
    break;
  }

  const decl = kind === 'python' ? pyDecl : javaDecl;
  if (decl && decl[1]) {
    return {
      className: decl[1],
      kind,
      source: 'declared',
      message: '已从文件里读到类名 ' + decl[1]
    };
  }
  return {
    className: fileBase,
    kind,
    source: 'filename',
    message: '文件里没找到 class 声明，先用文件名（' + fileBase + '），可以手动改'
  };
}

/**
 * v0.81.0：接口记录里的 `url` 现在是「路径或完整地址」（`/api/refund` 也算合法）。
 *
 * 生成的代码必须拿到**完整地址**（REST Assured 的 `.get("/api/refund")` 少个 host 就跑不通），
 * 所以查库取记录之后、交给生成器之前，在这里按当前环境拼一次。
 *
 * 为什么不放渲染层：
 *   勾多条接口时数据是这里从库里查出来的，渲染层根本没见过那些记录 —— 它想拼也没有料。
 *
 * 选哪个环境：**接口自己绑了环境就用绑定的**，否则用当前环境。
 * 这条和列表里「完整地址」列必须一致 —— 界面上显示 prod 地址、生成的代码打 test，
 * 是最难查的一类错。
 *
 * 拼不出来（没选环境 / 环境没填根地址）就**原样透传**：地址少一节时生成器照原样写出来，
 * 用户一眼能看出「这是相对路径」，比在这里偷偷塞个默认 host 强。
 */
/**
 * 把一条接口记录整理成「生成器能直接用的样子」：先替换环境变量，再拼环境根地址。
 *
 * v0.82.0 加变量替换时**顺序**是关键：
 *   `{{host}}/api/refund` 必须先变成 `https://real.host/api/refund` 再去拼根地址。
 *   反过来（先拼再替换）拿到的是 `https://test-env/{{host}}/api/refund`，
 *   替换后变成 `https://test-env/https://real.host/api/refund` —— 一条双主机的坏地址。
 *   而且替换后如果本身就是完整地址，resolveApiUrl 会判 absolute 直接原样用，正是想要的结果。
 *
 * 选变量的环境：**接口自己绑了环境就用绑定的**，否则用当前环境（这两条都在 envContext 里）。
 *
 * 密钥变量这里**先不替换**（keepSecrets）：它最终要变成目标语言的「读配置」表达式，
 * 而表达式长什么样取决于目标语言 —— 那是生成器（shared/codegen.js）的事，
 * 这一层只负责把地址拼对。占位原样留着，下一层自然会换掉。
 *
 * 拼不出来（没选环境 / 环境没填根地址）就**原样透传**：地址少一节时生成器照原样写出来，
 * 用户一眼能看出「这是相对路径」，比在这里偷偷塞个默认 host 强。
 *
 * @param {ApiRecordData} data 接口记录的 data
 * @param {{sites?: ApiRecordData[], site?: ApiRecordData|null, kind?: 'java'|'python'}} ctx
 * @returns {ApiRecordData} 新的 data（带 `url` 已替换/已拼好；有变量时带 `envVars` / `envVarsUsed`）
 */
function withEnvRecord(data, ctx) {
  if (!data || typeof data !== 'object') return data;
  const sites = (ctx && ctx.sites) || [];
  const bindId = String(data.siteId || '').trim();
  const bound = bindId ? sites.find((r) => String(r.id) === bindId) : null;
  const scopeSite = bound || (ctx && ctx.site) || null;

  const out = { ...data };
  const vars = scopeSite ? siteVariables(scopeSite) : [];
  if (vars.length) {
    /**
     * 记录里的地址字段有两种写法：`url`（新）和 `path`（OpenAPI 导入时留下的）。
     * 两个都替换 —— 只替换其中一个的话，用 path 的老记录会静默漏掉变量。
     */
    const ledger = makeEnvLedger();
    const opt = { vars, kind: (ctx && ctx.kind) === 'python' ? 'python' : 'java', ledger, keepSecrets: true };
    if (typeof out.url === 'string') out.url = substituteEnvVars(out.url, opt);
    if (typeof out.path === 'string') out.path = substituteEnvVars(out.path, opt);
    // 变量表交给生成器：请求头 / 参数 / 请求体里的占位由它替换（那里才知道语言）
    out.envVars = vars;
    /**
     * 地址里已经被替换掉的名字，生成器那边看不见了 —— 带过去，回执才完整。
     * 没替换成功的那些不用带：占位还留在地址里，生成器自己会再报一次。
     */
    if (ledger.used.length) out.envVarsUsed = ledger.used;
  }

  const resolved = resolveApiUrl(out, scopeSite);
  /**
   * absolute：记录本身就是完整地址（也可能是变量替换后变成的完整地址），原样用；
   * ok：相对路径 + 环境根地址 → 拼；
   * 其余（no-site / no-base / no-path）：不动，保留相对路径。
   *
   * 注意 `resolveApiUrl` 在 no-path 时返回 url: ''，拿它去覆盖会把地址清空，
   * 所以这里只认前两种 —— 这是 v0.81.0 就有的取舍，别改成 `if (resolved.url)`。
   */
  if (resolved.reason === 'ok' || resolved.reason === 'absolute') out.url = resolved.url;
  return out;
}

/**
 * 按 payload 把「接口数据」塞进 codegen 的 input（v0.63）。
 *
 * 三种来源，优先级从高到低：
 *   1. apiData —— OpenAPI 文件解析出来的单条（不查库）
 *   2. apiIds  —— 勾了多条接口记录：查库后放进 `input.apis`（多接口生成）
 *   3. apiId   —— 单条接口记录：查库后放进 `input.api`
 *
 * v0.81.0：从库里查出来的记录要先过 `withEnvUrl`（OpenAPI 解析出来的本来就是完整地址，不动）。
 *
 * @returns 出错时返回 { ok:false, message }，正常返回 null
 */
function attachApiInput(input, payload, store, ctx) {
  if (payload.apiData) {
    input.api = payload.apiData;
    return null;
  }
  const apiIds = Array.isArray(payload.apiIds)
    ? payload.apiIds.map((x) => String(x || '').trim()).filter(Boolean)
    : [];
  if (apiIds.length > 1) {
    const list = [];
    for (const id of apiIds) {
      const rec = store.get(id);
      if (rec && rec.data) list.push(withEnvRecord(rec.data, ctx));
    }
    if (list.length < 2) return { ok: false, message: '选中的接口记录不足 2 条（可能被删了），刷新后重选' };
    input.apis = list;
    return null;
  }
  const singleId = apiIds.length === 1 ? apiIds[0] : String(payload.apiId || '').trim();
  if (singleId) {
    const rec = store.get(singleId);
    if (!rec) return { ok: false, message: '接口记录不存在' };
    input.api = withEnvRecord(rec.data, ctx);
  }
  return null;
}

/**
 * 接口记录 / 环境站点记录的 data（本文件只读这几样）。
 *
 * 为什么在本地声明：这两个形状在库里是 JSON blob（store 存的是 data 字段），
 * 上游没有 .d.ts，`withEnvRecord` 原来只能写 `@param {object} data`，
 * 于是 `data.siteId` 和 `sites.find(r => r.id ...)` 里的属性全报「不存在 on type object」。
 * 这里按代码实际读取的字段补充，其余字段走索引访问。
 *
 * @typedef {object} ApiRecordData
 * @property {string} [id] 记录 id（站点记录也有）
 * @property {string} [siteId] 这条接口绑定的环境 id
 * @property {string} [url]
 * @property {string} [path] 接口相对路径
 * @property {string} [baseUrl] 环境站点的根地址
 * @property {string} [name]
 * @property {object[]} [envVars] 替换出来的变量（withEnvRecord 写回）
 * @property {string[]} [envVarsUsed] 这次真正用到的变量名（withEnvRecord 写回）
 */

/**
 * 注册本域的 IPC 通道。deps 的形状见 ./ipc-deps.js（main.js 的 registerIpc 注入）。
 *
 * @param {import('./ipc-deps').IpcDeps} deps
 */
function register(deps) {
  const { handle, dialog, store, fs, path, getWindow, getSettings, assertUnlocked, assertPathIn, rememberPicked } = deps;

  /**
   * v0.81.0：生成接口相关目标时需要的环境上下文。
   *
   * 只在生成接口相关目标时才用它（拿根地址拼完整 URL）。
   * 没选、或者选的那条已经被删了 → site 为 null，交给 resolveApiUrl 判 no-site；
   * 这里不兜、也不拿别的环境顶（静默换环境是最坏的错法）。
   *
   * sites 一起给出去，是因为「接口自己绑了环境」要看绑定那条 ——
   * 只给当前环境的话，绑定 prod 的接口会生成 test 的地址。
   */
  function envContext(targetKey) {
    const settings = typeof getSettings === 'function' ? getSettings() : null;
    const id = String((settings && settings.currentSiteId) || '').trim();
    const sites = store.list('sites') || [];
    return {
      sites,
      site: id ? sites.find((r) => String(r.id) === id) || null : null,
      /**
       * v0.82.0：密钥变量换成「读配置」时，写法要按目标语言分
       * （Java → System.getProperty，Python → os.environ）。
       * 这里只看前缀就够：本仓库的目标 key 只有 java-* / python-* 两族（含 playwright-java）。
       */
      kind: /python/.test(String(targetKey || '')) ? 'python' : 'java'
    };
  }

  /**
   * v0.65：每个生成目标上次保存到哪个目录（会话级）。
   * 不给记住的话，用户每次点「保存到文件」都要从 C:\ 一路翻，
   * 而且很容易把同名文件存到三四个不同目录，最后 `duplicate class`。
   */
  const lastDirByTarget = new Map();

  /**
   * 写文件并包一层统一的错误信息（覆盖确认里「另存到别的目录」分支也用它）
   *
   * @param {string} full 目标绝对路径
   * @param {string} code 文件内容
   * @param {string} filename 文件名（回执里带回去给界面显示）
   * @returns {{ok: boolean, file?: string, filename?: string, message?: string}}
   */
  function writeCodeFile(full, code, filename) {
    try {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, code, 'utf8');
      return { ok: true, file: full, filename };
    } catch (err) {
      return { ok: false, message: '写文件失败：' + (err && err.message) };
    }
  }

  /**
   * 把刚生成/刚写盘的代码记进「生成台账」（v0.74.0）。
   *
   * 为什么在这里记：testng.xml 需要「平台生成过哪些测试类」这个清单，
   * 而这里正好是唯一知道「刚产出了什么类」的地方。
   * 记不上不算失败（台账是辅助信息，不能因为它挡住用户拿到文件），只 warn。
   */
  function recordGenerated(code, filename, targetKey) {
    try {
      const text = String(code || '');
      const isPython = /\.py$/i.test(String(filename || ''));
      let fqn = '';
      let pkg = '';
      let cls = '';
      if (isPython) {
        // Python 侧只认「类名」就够了：testng.xml 用不到它，但引擎台账里能看到生成过什么
        const m = /\bclass\s+([A-Za-z_][\w]*)/.exec(text);
        if (m) {
          cls = m[1];
          fqn = cls;
        }
      } else {
        const pkgM = /\bpackage\s+([\w.]+)\s*;/.exec(text);
        pkg = pkgM ? pkgM[1] : '';
        const clsM =
          /\bpublic\s+(?:final\s+|abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(text) ||
          /\b(?:final\s+|abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(text);
        if (clsM) {
          cls = clsM[1];
          fqn = pkg ? pkg + '.' + cls : cls;
        }
      }
      if (!fqn) return;
      store.upsertCodegenOutputs([
        {
          fqn,
          className: cls,
          packageName: pkg,
          language: isPython ? 'python' : 'java',
          target: String(targetKey || ''),
          source: 'generated',
          sourceName: String(filename || '')
        }
      ]);
    } catch (e) {
      console.warn('[codegen] 生成台账写入失败（不影响本次生成）：' + ((e && e.message) || e));
    }
  }

  /**
   * 把刚落盘的配置文件记进「配置台账」（v10）。
   *
   * 为什么在这里记：代码生成页要能「下拉选择已有的配置」，而平台此前不知道自己
   * 生成过哪些 config.yaml —— config:save 只写盘、不记账，那个下拉就永远是空的。
   * 而这里正好是**唯一知道「刚写出去哪份配置」**的地方。
   *
   * 元数据全部可缺省：payload 可能只带 filename（甚至是被别处直接调用的），
   * 这时只记 filename + saved_path，不报错。
   * 和 recordGenerated 同一条底线：**台账是辅助信息，绝不能因为它挡住用户拿到文件**，
   * 所以整个函数包在 try/catch 里，失败只 warn。
   */
  function recordConfigSaved(payload, filename, fullPath) {
    try {
      const p = payload || {};
      // blockKeys 两种形状都收（数组 / 逗号串），归一化交给 store
      store.upsertConfigOutputs([
        {
          filename,
          envName: p.envName,
          language: p.language,
          blockKeys: p.blockKeys,
          savedPath: fullPath
        }
      ]);
    } catch (e) {
      console.warn('[config] 配置台账写入失败（不影响本次保存）：' + ((e && e.message) || e));
    }
  }

  /* ==================== 代码骨架生成 ==================== *
   * 从接口记录 / JSON / 页面元素生成 Java/Python 代码骨架。
   * 纯模板替换，不做 AST。
   * ---------------------------------------------------- */

  /** 可用的生成目标 */
  handle('codegen:targets', async () => {
    assertUnlocked();
    return { ok: true, targets: codegen.listTargets() };
  });

  /**
   * 生成代码（预览，不写文件）。
   *
   * payload:
   *   targetKey    生成目标（java-restassured / python-pytest / ...）
   *   apiId        接口记录 id（kind=api 用）
   *   page         页面信息（kind=page 用）
   *   json         JSON 文本（kind=model 用）
   *   className    类名（可选）
   *   packageName  Java 基包名（可选，M5）：空 = 该目标的老默认值
   */
  handle('codegen:preview', async (e, payload = {}) => {
    assertUnlocked();
    const targetKey = String(payload.targetKey || '').trim();
    if (!targetKey) return { ok: false, message: '缺少生成目标' };

    const input = {
      className: String(payload.className || '').trim(),
      page: payload.page,
      json: payload.json,
      sql: payload.sql,
      /**
       * M5 链路的最后一米：界面填的「基包名」必须原样传到生成器。
       *
       * 少这一行，页面对象还是会写 com.test.pages，而积木产物写
       * `<用户填的包>.pages` —— 同一个工程里两份文件必然编译不过，
       * 而且 javac 把「import 一个不存在的包」当缺依赖放过，门禁也抓不到。
       *
       * 这里**只 trim、不校验**：包名的合法性只有 shared/codegen.js 的
       * javaPackageOf 一份实现（非法时 generate 直接回 ok:false，界面照原样弹出来）。
       * 在这里再写一遍规则就是第三种口径，迟早漂。
       * 空串 / 没这个键 = 用该目标的老默认值（向后兼容已被断言钉住）。
       */
      packageName: String(payload.packageName || '').trim(),
      /**
       * v0.74.3：把界面上的「读取 config.yaml」开关转给生成器。
       *
       * 少这两行，开关就是个摆设：界面显示"关"，生成器却按自己的默认值出代码，
       * 用户永远对不上。默认 false（硬编码、与配置解耦），和 CodegenPage 的
       * useState(false) 必须保持一致。
       *
       * configFile 只在 useConfig 为真时才有意义；生成器那边会再过一次白名单，
       * 这里原样转发（校验只留一处，别在主进程再抄一份规则）。
       */
      useConfig: payload.useConfig === true,
      configFile: String(payload.configFile || '').trim()
    };

    // 接口数据来源：优先 apiData（OpenAPI 文件解析结果），其次 apiIds（多接口）/ apiId（单接口，查库）
    const apiErr = attachApiInput(input, payload, store, envContext(targetKey));
    if (apiErr) return apiErr;

    return codegen.generate(targetKey, input);
  });

  /**
   * 生成并保存到文件。
   *
   * payload: 同 codegen:preview，另加
   *   dir  保存目录（空 = 弹选择框）
   */
  handle('codegen:save', async (e, payload = {}) => {
    assertUnlocked();
    /**
     * 入参守卫（v0.50.0）：dir 是「往哪写」的入参，不校验就等于
     * 「渲染进程指定目录 → 主进程写文件」。放在生成之前：越界入参不该先跑生成。
     * 不传 dir 时走 dialog（用户明确选的目录，记进会话白名单）。
     */
    const wantDir = String(payload.dir || '').trim();
    if (wantDir) {
      const bad = assertPathIn(wantDir);
      if (bad) return bad;
    }
    const targetKey = String(payload.targetKey || '').trim();
    if (!targetKey) return { ok: false, message: '缺少生成目标' };

    /**
     * v0.60：积木视图的代码是**拼出来的**，不是从输入参数重新生成的，
     * 所以允许直接把 `code` 传进来写盘（以前这条链断着：面板只有「复制」）。
     * 文件名只收单段文件名（不含路径分隔符、不含 ..），扩展名限定在生成目标允许的范围内。
     */
    const inlineCode = typeof payload.code === 'string' ? payload.code : '';
    let inlineName = '';
    if (inlineCode) {
      const badName = checkInlineFilename(payload.filename, targetKey);
      if (badName) return badName;
      inlineName = String(payload.filename).trim();
    }

    const input = {
      className: String(payload.className || '').trim(),
      page: payload.page,
      json: payload.json,
      sql: payload.sql,
      /** 同 codegen:preview：只 trim 不校验，合法性归 shared/codegen.js 的 javaPackageOf */
      packageName: String(payload.packageName || '').trim(),
      /** v0.74.3：同 codegen:preview —— 保存走的也是同一条生成链路，开关必须一起带 */
      useConfig: payload.useConfig === true,
      configFile: String(payload.configFile || '').trim()
    };
    const apiErr = attachApiInput(input, payload, store, envContext(targetKey));
    if (apiErr) return apiErr;

    /**
     * 有现成代码就直接写它；没有才按输入参数重新生成。
     *
     * 为什么 inline 分支**不碰** packageName：
     * 走这条路的 code 是积木面板拼出来的「完整文件」，`package` 行已经在文本里了
     * （面板自己的包名输入框写进去的）。这时再按 input.packageName 去改，就是拿
     * 界面上的另一份包名覆盖用户眼前已经看到的 package —— 写盘内容必须和用户
     * 看到的一字不差，所以这个键在有 code 的情况下直接不用（也不报错，界面上
     * doSaveBricks 本来就不发它）。
     */
    /*
     * gen 是两条路的并集：inline 分支给的是 `{ok,code,filename}`（原样代码，没有变量替换），
     * generate() 给的是 GenerateResult（带 envVarsReceipt——「哪些变量没填」的回执）。
     * 下面两处 `gen.envVarsReceipt` 在 inline 分支本来就是 undefined，
     * 但联合类型里那个成员不存在，读它会报 TS2339。
     * 这里把 gen 收口成「两条路共有的字段 + 可选 envVarsReceipt」，与运行期完全一致。
     */
    /** @type {{ok: boolean, code?: string, filename?: string, message?: string, envVarsReceipt?: any}} */
    const gen = inlineCode ? { ok: true, code: inlineCode, filename: inlineName } : codegen.generate(targetKey, input);
    if (!gen.ok) return gen;

    /**
     * v0.65：**生成名的 filename 也要过一遍守卫**。
     *
     * v0.60 加 checkInlineFilename 时只守了 inline 分支，生成名分支一直没守 ——
     * 实测 className='../evil' 会让 filename 变成 '../evil.java'，
     * path.join(dir, ...) 直接把文件写到用户所选目录之外。
     * 现在 className 在 codegen 里已经会拦（isSafeIdent），这里是第二道防线。
     */
    const badGenName = checkInlineFilename(gen.filename, targetKey);
    if (badGenName) return badGenName;

    // 选目录：优先用上次给这个目标选过的目录（省得每次都翻）
    let dir = wantDir || lastDirByTarget.get(targetKey) || '';
    if (dir && wantDir) {
      // 显式传了 dir，照旧记一下，下次同一目标默认用它
      lastDirByTarget.set(targetKey, dir);
    }
    if (!dir) {
      const picked = await dialog.showOpenDialog(getWindow(), {
        title: '选择保存目录',
        properties: ['openDirectory']
      });
      if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
      dir = picked.filePaths[0];
      // 用户明确选过的目录 → 本会话可信根
      rememberPicked(dir);
    }
    lastDirByTarget.set(targetKey, dir);

    const full = path.join(dir, gen.filename);

    /**
     * v0.65：已存在就先问，别静默覆盖。
     *
     * 为什么必须问：模板注释和 README 都引导用户「改这两行」，也就是说
     * 这个文件**注定会被手改**；而「保存到文件」很可能又被点一次
     * （尤其目录被记住之后），writeFileSync 会无声地把用户改的内容抹掉。
     */
    if (fs.existsSync(full)) {
      const answer = await dialog.showMessageBox(getWindow(), {
        type: 'warning',
        title: '文件已存在',
        message: '这个目录里已经有 ' + gen.filename + ' 了',
        detail: full + '\n\n覆盖会丢掉你对这个文件做过的修改（比如改过 setHeadless / setSlowMo）。',
        buttons: ['覆盖', '另存到别的目录', '取消'],
        defaultId: 1,
        cancelId: 2,
        noLink: true
      });
      if (answer.response === 2) return { ok: false, canceled: true };
      if (answer.response === 1) {
        const picked = await dialog.showOpenDialog(getWindow(), {
          title: '另存为：选择目录',
          properties: ['openDirectory']
        });
        if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
        dir = picked.filePaths[0];
        rememberPicked(dir);
        lastDirByTarget.set(targetKey, dir);
        {
          const r = writeCodeFile(path.join(dir, gen.filename), gen.code, gen.filename);
          if (r.ok) recordGenerated(gen.code, gen.filename, targetKey);
          // v0.82.0：变量替换回执跟着结果一起回（preview 有、save 没有的话界面拿不到「谁没填」）
          return { ...r, envVarsReceipt: gen.envVarsReceipt };
        }
      }
      // response === 0：覆盖，往下走
    }

    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(full, gen.code, 'utf8');
      // v0.74.0：记进生成台账（供 testng.xml 选用）；失败不影响本次保存
      recordGenerated(gen.code, gen.filename, targetKey);
      // v0.82.0：变量替换回执跟着结果一起回（preview 有、save 没有的话界面拿不到「谁没填」）
      return { ok: true, file: full, filename: gen.filename, envVarsReceipt: gen.envVarsReceipt };
    } catch (err) {
      return { ok: false, message: '写文件失败：' + (err && err.message) };
    }
  });

  /* ==================== 代码生成台账（v0.74.0） ==================== *
   * testng.xml 需要「平台生成过哪些测试类」，此前没有这个事实源。
   * 生成时自动记（见 recordGenerated），这里再给两条读写通道 + 一条扫描。
   * -------------------------------------------------------------- */

  handle('codegen:outputs', async (e, payload = {}) => {
    assertUnlocked();
    const filter = {
      language: String(payload.language || '').trim(),
      source: String(payload.source || '').trim(),
      limit: Number(payload.limit) || 0
    };
    return { ok: true, items: store.listCodegenOutputs(filter) };
  });

  handle('codegen:outputs:remove', async (e, payload = {}) => {
    assertUnlocked();
    return { ok: true, ...store.removeCodegenOutput(payload.id || payload.fqn) };
  });

  /**
   * 扫描用户指定目录，把已有的 Java 测试类收进台账。
   *
   * 只读：不写用户的源码目录，只把「类名 + 包名」记进库。
   * 为什么需要：有些类是**用户自己在 IDE 里写的**（不是平台生成的），
   * testng.xml 也要能把它们排进去，否则每加一个手写用例就得手输一次类名。
   *
   * 安全：dir 必须已被信任（assertPathIn 与会话白名单），且有深度/数量上限，
   * 免得选到 C:\ 就开始全盘递归。
   */
  handle('codegen:scanJava', async (e, payload = {}) => {
    assertUnlocked();
    const wantDir = String(payload.dir || '').trim();
    let dir = wantDir;
    if (!dir) {
      const picked = await dialog.showOpenDialog(getWindow(), {
        title: '选择 Java 源码目录（扫 *Test.java）',
        properties: ['openDirectory']
      });
      if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
      dir = picked.filePaths[0];
      rememberPicked(dir);
    } else {
      const bad = assertPathIn(dir);
      if (bad) return bad;
    }

    // 边界值统一走 electron/limits.js（这三个值原来就写在这个 handler 里，现在搬出去共用）
    const found = [];
    const errors = [];
    let visited = 0;

    /** 与渲染层共用同一个解析器（避免主进程再写一份，两份必然漂移） */
    const parseJavaClass = require('../../shared/testngGen.js').parseJavaClass;

    function walk(dirPath, depth) {
      if (depth > MAX_DEPTH || visited >= MAX_FILES) return;
      let entries = [];
      try {
        entries = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch (err) {
        errors.push(String(dirPath) + '：' + ((err && err.message) || err));
        return;
      }
      for (const ent of entries) {
        if (visited >= MAX_FILES) return;
        const name = ent.name;
        // 跳过明显无关的重目录
        if (ent.isDirectory()) {
          if (['node_modules', '.git', 'target', 'build', 'out', 'dist', '.idea', '.gradle'].includes(name)) continue;
          walk(path.join(dirPath, name), depth + 1);
          continue;
        }
        if (!/\.java$/i.test(name)) continue;
        // 只收像测试的类：*Test.java / *Tests.java / Test*.java
        if (!/(Test|Tests|TestCase)s?\.java$/i.test(name) && !/^Test[\w]*\.java$/i.test(name)) continue;
        visited += 1;
        const full = path.join(dirPath, name);
        try {
          const st = fs.statSync(full);
          if (!st.isFile() || st.size > MAX_BYTES) continue;
          const src = fs.readFileSync(full, 'utf8');
          const parsed = parseJavaClass ? parseJavaClass(src) : null;
          if (parsed && parsed.fqn) {
            found.push({
              fqn: parsed.fqn,
              className: parsed.className,
              packageName: parsed.packageName,
              language: 'java',
              target: '',
              source: 'scanned',
              sourceName: full
            });
          }
        } catch (err) {
          errors.push(name + '：' + ((err && err.message) || err));
        }
      }
    }

    walk(dir, 0);

    let written = 0;
    let skipped = 0;
    if (found.length) {
      const r = store.upsertCodegenOutputs(found);
      written = r.written;
      skipped = r.skipped;
    }
    return {
      ok: true,
      dir,
      scanned: visited,
      found: found.length,
      written,
      skipped,
      truncated: visited >= MAX_FILES,
      errors: errors.slice(0, 5)
    };
  });

  /**
   * 保存配置文件（config.yaml / testng.xml）。
   *
   * 为什么不复用 codegen:save：
   *   那个通道按 targetKey 校验扩展名（java 只收 .java、python 只收 .py），
   *   而配置文件的扩展名是 .yaml / .xml —— 硬塞进去会撞在守卫上。
   *   另开一条通道比放宽那条守卫安全：后者会让「代码生成」也能写出任意后缀。
   *
   * payload:
   *   dir       保存目录（空 = 弹选择框）
   *   filename  单段文件名，扩展名必须 .yaml/.yml/.xml
   *   content   文件内容
   *   envName / language / blockKeys（选中了哪些配置块：数组或逗号串）—— 台账元数据，
   *             都可以缺省（v10）
   */
  handle('config:save', async (e, payload = {}) => {
    assertUnlocked();
    const name = String(payload.filename || '').trim();
    if (!name) return { ok: false, message: '缺少文件名' };
    if (/[\\/]/.test(name) || name.indexOf('..') >= 0 || name.startsWith('.')) {
      return { ok: false, message: '文件名只能是单段名字，不能带目录' };
    }
    const ext = name.slice(name.lastIndexOf('.')).toLowerCase();
    if (['.yaml', '.yml', '.xml'].indexOf(ext) < 0) {
      return { ok: false, message: '这个通道只写 .yaml / .yml / .xml（收到 ' + ext + '）' };
    }
    const content = typeof payload.content === 'string' ? payload.content : '';
    if (!content) return { ok: false, message: '内容为空，没有可写的东西' };

    let dir = String(payload.dir || '').trim();
    if (dir) {
      const bad = assertPathIn(dir);
      if (bad) return bad;
    } else {
      const picked = await dialog.showOpenDialog(getWindow(), {
        title: '选择保存目录',
        properties: ['openDirectory']
      });
      if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
      dir = picked.filePaths[0];
      rememberPicked(dir);
    }

    const full = path.join(dir, name);
    // 覆盖前问一句：配置文件常被手改（填真实地址/密码），静默覆盖会抹掉
    if (fs.existsSync(full)) {
      const answer = await dialog.showMessageBox(getWindow(), {
        type: 'warning',
        title: '文件已存在',
        message: '这个目录里已经有 ' + name + ' 了',
        detail: full + '\n\n覆盖会丢掉你在这个文件里做过的修改。',
        buttons: ['覆盖', '取消'],
        defaultId: 1,
        cancelId: 1,
        noLink: true
      });
      if (answer.response !== 0) return { ok: false, canceled: true };
    }

    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
      /**
       * v10：落盘成功之后记一条配置台账（供代码生成页「选择已有配置」）。
       * 顺序很关键：**先写文件、后记账**，而且记账失败不能影响返回值 ——
       * 用户要的是文件，台账只是辅助信息（见 recordConfigSaved 里的 try/catch）。
       */
      recordConfigSaved(payload, name, full);
      return { ok: true, file: full, filename: name };
    } catch (err) {
      return { ok: false, message: '写文件失败：' + (err && err.message) };
    }
  });

  /* ==================== 配置台账（v10） ==================== *
   * 照 codegen:outputs 的写法：只读列表 + 删除一条。
   * 写入不走这里 —— 由 config:save 落盘成功后自动记，界面没有「手工新增台账」的需求。
   * ------------------------------------------------------ */

  handle('config:outputs', async (e, payload = {}) => {
    assertUnlocked();
    const filter = {
      envName: String(payload.envName || '').trim(),
      language: String(payload.language || '').trim(),
      filename: String(payload.filename || '').trim(),
      limit: Number(payload.limit) || 0
    };
    return { ok: true, items: store.listConfigOutputs(filter) };
  });

  handle('config:outputs:remove', async (e, payload = {}) => {
    assertUnlocked();
    return { ok: true, ...store.removeConfigOutput(payload.id || payload.filename) };
  });

  /**
   * v0.63：为「选择已有类」挑一个页面对象类文件。
   *
   * 为什么要这个：以前这一档只能**手打类名**——打错了要到生成出来以后才发现
   * （生成器不知道你项目里有什么类）。选文件之后类名从文件内容里读出来，
   * 顺手还能确认「这个类真的存在」。
   *
   * 只读文件、不写库；读到的类名回给界面，由界面填进输入框（用户仍可改）。
   */
  handle('codegen:pickClass', async () => {
    assertUnlocked();
    const picked = await dialog.showOpenDialog(getWindow(), {
      title: '选择页面对象类文件',
      filters: [{ name: '类文件', extensions: ['java', 'py', 'kt'] }],
      properties: ['openFile']
    });
    if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
    const file = picked.filePaths[0];
    // 用户明确选过的文件 → 本会话可信根（后面若再读它不会越界）
    rememberPicked(file);

    let text = '';
    try {
      const stat = fs.statSync(file);
      // 只读前面一段：类声明一定在文件靠前的位置，没必要把整个大文件读进来
      const size = Math.min(stat.size, 200 * 1024);
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(size);
      fs.readSync(fd, buf, 0, size, 0);
      fs.closeSync(fd);
      text = buf.toString('utf8');
    } catch (err) {
      return { ok: false, message: '读文件失败：' + (err && err.message ? err.message : String(err)) };
    }

    const info = guessClassFromFile(file, text);
    return {
      ok: true,
      file,
      className: info.className,
      kind: info.kind,
      /** 'declared' = 在文件里找到了类声明；'filename' = 只用文件名推的（可能是工具类） */
      source: info.source,
      message: info.message
    };
  });

  /* ==================== MySQL 快照 / 清理 SQL ==================== *
   * 只生成 SQL，不连数据库、不执行。
   * ---------------------------------------------------------- */

  handle('sqlgen:snapshot', async (e, payload = {}) => {
    assertUnlocked();
    return sqlgen.genSnapshot(payload);
  });

  handle('sqlgen:cleanup', async (e, payload = {}) => {
    assertUnlocked();
    return sqlgen.genCleanup(payload);
  });

  handle('sqlgen:restore', async (e, payload = {}) => {
    assertUnlocked();
    return sqlgen.genRestore(payload);
  });

  handle('sqlgen:listBackups', async (e, { tables } = {}) => {
    assertUnlocked();
    return { ok: true, list: sqlgen.listBackupTables(tables) };
  });
}

module.exports = { register, checkInlineFilename, guessClassFromFile };