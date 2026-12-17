import React, { useEffect, useMemo, useState } from 'react';
import { Button, Checkbox, Input, Select, InputNumber, Switch, Tag, Tooltip, Empty, Space } from 'antd';
import CodeBlock from '../components/CodeBlock';
import { CopyOutlined, SaveOutlined, ReloadOutlined, ScanOutlined } from '@ant-design/icons';
import PageHeader from '../components/PageHeader';
import AiConfigCheckPanel from '../components/ai/AiConfigCheckPanel';
import api from '../api';
import { toast } from '../msg';
import { CONFIG_BLOCKS } from '../../shared/configBlocks';
import { generateConfig } from '../../shared/configGen';
import { generateTestNG } from '../../shared/testngGen';

/**
 * 测试配置页（v0.74.0 第一阶段）。
 *
 * ============================================================
 * 这个页面解决什么
 * ============================================================
 * 代码生成产出的 Java/Python 测试，跑起来还需要两样东西：
 *   1. 一份 `config.yaml` —— 环境地址、数据库、账号、浏览器参数；
 *   2. 一份 `testng.xml` —— 跑哪几个类、并行几条、参数怎么传。
 *
 * 这两样以前都得手写，手写就会：把 baseUrl 写死在代码里（换环境要改代码）、
 * 把包名打错一个字母（跑起来 ClassNotFound）。
 *
 * 这里用「积木」的方式拼：勾选需要的块 → 填值 → 预览 → 选目录落盘。
 *
 * ============================================================
 * 设计约束（和项目底线一致）
 * ============================================================
 * · **密码永远不出真实值**：configGen 里 secret 字段只输出 `${ENV_VAR}`，
 *   就算这里把明文传进去也会被忽略 —— 这一层是兜底，不依赖 UI 正确。
 * · 一切写盘都要用户先选目录（走 assertPathIn 白名单），不做「默认写某处」。
 * · 预览和生成用**同一个函数**（shared/configGen.js / shared/testngGen.js），
 *   不存在「预览对、落盘错」的第二套实现。
 */

/** 表单里的一块积木用 Record 存值 */
type BlockValues = Record<string, Record<string, any>>;

/** 从「网站管理」记录里摊平出来的一个可勾选账号 */
type SiteAccount = {
  /** 唯一键：站点记录 id + 账号在列表里的下标 */
  uid: string;
  siteName: string;
  /** 用途（如「管理员」「商家」）—— 就是账号行里的 label */
  label: string;
  account: string;
  isDefault: boolean;
};

/**
 * 一个账号选项的文案形状：「用途 · 账号」（v0.81.x）。
 *
 * 原来这里的概念里还有「角色」，选项文字按「用途 · 角色」拼 —— 可角色已经并进
 * 「标签」了（账号编辑器那一列的 role 删了），再拿它拼文案，用户看到的会是一段
 * 永远为空的尾巴。改成「用途 · 账号」：这两个字段才是单选一个账号时真正要看的东西。
 *
 * 单出一个纯函数是为了两件事：
 *   ① 界面上分三格排版（站点 / 用途 / 账号），但悬停和读屏需要**一句完整的话**；
 *   ② 测试能直接验形状，不用去渲染整页。
 *
 * @param a 账号（用途 / 账号都可能为空，全空时给破折号而不是空串）
 * @returns 如 `管理员 · 13456686126`；只有一项时就只有那一项
 */
export function accountOptionTextOf(a: { label?: string; account?: string } | null | undefined): string {
  const label = String((a && a.label) || '').trim();
  const account = String((a && a.account) || '').trim();
  return [label, account].filter(Boolean).join(' · ') || '—';
}

/**
 * 把一条 sites 记录的 accounts 字段读成数组。
 *
 * ⚠️ 必须同时吃两种形态：库里存的是**数组**（迁移 v5 时代的形态），
 * 而 AccountsEditor 内部用 JSON 字符串。v0.73.4 就在这上面栽过一次
 * （详情页 `String(raw)` 把数组变成 `"[object Object],..."`）。
 * 这里不碰密码字段 —— 配置里只留占位符，读明文既没必要也不安全。
 *
 * 也不读 role（v0.81.x）：角色已并入标签，配置产物和这里都用不上它。
 */
function readSiteAccounts(rec: any): SiteAccount[] {
  const data = (rec && rec.data) || {};
  let raw = data.accounts;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch (e) {
      raw = [];
    }
  }
  if (!Array.isArray(raw)) return [];
  const siteName = String(data.name || rec.title || '').trim() || '(未命名站点)';
  const out: SiteAccount[] = [];
  raw.forEach((a: any, i: number) => {
    if (!a || typeof a !== 'object') return;
    const account = String(a.account || '').trim();
    const label = String(a.label || '').trim();
    if (!account && !label) return;
    out.push({
      uid: String(rec.id || '') + '#' + i,
      siteName,
      label: label || account,
      account,
      isDefault: !!a.isDefault
    });
  });
  return out;
}

/** 可勾选的积木（必选的那块不允许取消） */
const OPTIONAL_KEYS = CONFIG_BLOCKS.filter((b) => !b.required).map((b) => b.key);

/**
 * @param version 平台版本号，写进生成物（config.yaml / testng.xml）的文件头。
 *
 * 为什么从外面传进来、不在这里写死：
 *   原来这两处硬编码 `'0.74.0'`，而 package.json 早就不是 0.74.0 了 ——
 *   用户生成出来的配置文件头一直写着「由 0.74.0 生成」，漂了六个版本没人发现，
 *   因为它不影响任何逻辑，只影响人读。版本号只能有 package.json 一个事实源，
 *   页面从 boot.version（主进程 app.getVersion() 读的就是它）拿。
 */
export default function ConfigPage({ version }: { version?: string } = {}) {
  /* ---------- 1. 勾选与填值 ---------- */
  const [picked, setPicked] = useState<string[]>(() => CONFIG_BLOCKS.filter((b) => b.required).map((b) => b.key));
  const [values, setValues] = useState<BlockValues>(() => {
    const init: BlockValues = {};
    for (const b of CONFIG_BLOCKS) {
      init[b.key] = {};
      for (const f of b.fields) {
        if (f.default !== undefined) init[b.key][f.key] = f.default;
      }
    }
    // 环境块给一份能看的默认值，省得一开始就是空表
    init.env = { name: 'test', baseUrl: '' };
    return init;
  });

  const setField = (blockKey: string, fieldKey: string, v: any) => {
    setValues((prev) => ({ ...prev, [blockKey]: { ...(prev[blockKey] || {}), [fieldKey]: v } }));
  };

  /* ---------- 1.5 账号自动带入（v0.74.1） ---------- */
  /**
   * 为什么要有：配置里的 accounts 段只有真正接上「网站管理」才有意义，
   * 否则用户还得手抄一遍账号名 —— 而账号名抄错和类名抄错一样，
   * 到跑测试时才炸。
   *
   * 只读 label / account，**不读密码**：配置里密码永远是占位符。
   */
  const [siteAccounts, setSiteAccounts] = useState<SiteAccount[]>([]);
  const [accountLoading, setAccountLoading] = useState(false);
  const [accountPick, setAccountPick] = useState<string[]>([]);

  const loadSiteAccounts = async () => {
    setAccountLoading(true);
    try {
      const res: any = await api.records('sites');
      const items = Array.isArray(res && res.items) ? res.items : [];
      const flat: SiteAccount[] = [];
      for (const rec of items) {
        for (const a of readSiteAccounts(rec)) flat.push(a);
      }
      setSiteAccounts(flat);
    } catch (e: any) {
      setSiteAccounts([]);
    } finally {
      setAccountLoading(false);
    }
  };

  useEffect(() => {
    loadSiteAccounts();
  }, []);

  /** 勾选变化 → 直接写回 values.accounts.items（configGen 只认 [{label, account}]） */
  useEffect(() => {
    const items = siteAccounts
      .filter((a) => accountPick.indexOf(a.uid) >= 0)
      .map((a) => ({ label: a.label, account: a.account }));
    setValues((prev) => ({ ...prev, accounts: { ...(prev.accounts || {}), items } }));
  }, [accountPick, siteAccounts]);

  /* ---------- 2. 生成物（预览即最终结果，同一个函数） ---------- */
  const pickedBlocks = useMemo(() => {
    const out: BlockValues = {};
    for (const k of picked) out[k] = values[k] || {};
    return out;
  }, [picked, values]);

  const yamlResult = useMemo(
    () => generateConfig({ blocks: pickedBlocks, toolVersion: String(version || '') }),
    [pickedBlocks, version]
  );

  /* ---------- 3. TestNG ---------- */
  const [outputs, setOutputs] = useState<any[]>([]);
  const [selectedFqn, setSelectedFqn] = useState<string[]>([]);
  const [suiteName, setSuiteName] = useState('test-tool-suite');
  const [parallel, setParallel] = useState<'none' | 'methods' | 'tests' | 'classes'>('none');
  const [threadCount, setThreadCount] = useState(2);
  const [allureListener, setAllureListener] = useState(true);
  const [scanning, setScanning] = useState(false);

  const loadOutputs = async () => {
    try {
      const res: any = await api.codegenOutputs({});
      setOutputs(Array.isArray(res && res.items) ? res.items : []);
    } catch (e: any) {
      setOutputs([]);
    }
  };

  useEffect(() => {
    loadOutputs();
  }, []);

  const testngResult = useMemo(
    () =>
      generateTestNG({
        suiteName,
        parallel,
        threadCount,
        allureListener,
        parameters: [
          { name: 'env', value: String((values.env && values.env.name) || 'test') },
          { name: 'configFile', value: yamlResult.ok ? yamlResult.filename : 'config.yaml' }
        ],
        tests: selectedFqn.length ? [{ name: '全部用例', classes: selectedFqn }] : [],
        toolVersion: String(version || '')
      }),
    [suiteName, parallel, threadCount, allureListener, selectedFqn, values.env, yamlResult, version]
  );

  /* ---------- 4. 动作 ---------- */
  const copy = async (text: string, what: string) => {
    if (!text) return;
    try {
      await (window as any).api.copy(text, false);
      toast(what + '已复制');
    } catch (e: any) {
      toast('复制失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  /**
   * 保存配置到磁盘（v0.74.3：顺带把元数据交给台账）。
   *
   * 为什么带上 envName / language / blockKeys：
   *   代码生成页的「选择已有配置」下拉要靠台账显示「config-test.yaml（test）」；
   *   只记文件名的话，两个环境各一份配置就分不出来谁是谁。
   *   台账是辅助信息 —— 主进程那边写台账失败不会影响文件落盘。
   */
  const save = async (filename: string, content: string) => {
    if (!content) {
      toast('还没有可保存的内容', 'warning');
      return;
    }
    try {
      const res: any = await api.configSave({
        filename,
        content,
        // 配置同时服务 Java 和 Python，所以语言是 both；
        // 环境名可能为空（用户没填），主进程会存成空串而不是 NULL。
        envName: String((values.env && values.env.name) || '').trim(),
        language: 'both',
        blockKeys: picked.join(',')
      });
      if (res && res.ok) toast('已保存到：' + res.file);
      else if (res && res.canceled) toast('已取消');
      else toast((res && res.message) || '保存失败', 'error');
    } catch (e: any) {
      toast('保存失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  const scanJava = async () => {
    setScanning(true);
    try {
      const res: any = await api.codegenScanJava({});
      if (res && res.ok) {
        toast(
          '扫描 ' + res.scanned + ' 个文件，收进台账 ' + res.written + ' 个类' + (res.truncated ? '（已达上限，先缩小目录）' : '')
        );
        loadOutputs();
      } else if (res && res.canceled) {
        toast('已取消');
      } else {
        toast((res && res.message) || '扫描失败', 'error');
      }
    } catch (e: any) {
      toast('扫描失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setScanning(false);
    }
  };

  /* ---------- 5. 渲染 ---------- */
  const toggleBlock = (key: string, on: boolean) => {
    setPicked((prev) => (on ? Array.from(new Set(prev.concat([key]))) : prev.filter((k) => k !== key)));
  };

  return (
    <div className="config-page">
      <PageHeader
        title="测试配置"
        desc="勾选需要的配置块，拼出 config.yaml 与 testng.xml；密码只出环境变量占位符"
        actions={
          <Space size={6}>
            <Button size="small" icon={<ReloadOutlined />} onClick={loadOutputs}>
              刷新台账
            </Button>
            <Button size="small" icon={<ScanOutlined />} loading={scanning} onClick={scanJava}>
              扫描 Java 目录
            </Button>
          </Space>
        }
      />

      {/*
        布局：左边填、右边看。两栏在同一屏，改一个值立刻能在右边看到变化，
        不用来回切页 —— 「预览」这件事的价值就在于即时。
      */}
      <div className="config-body">
        {/* ---------- 左：积木 ---------- */}
        <div className="config-left">
          <div className="config-section">
            <div className="config-section-title">
              配置块
              <Tooltip title="勾选会在 YAML 里出现的段落。「环境与地址」是必选，其余按需。">
                <span className="config-help">?</span>
              </Tooltip>
            </div>
            <div className="config-picks">
              {CONFIG_BLOCKS.map((b) => (
                <label key={b.key} className={'config-pick' + (picked.indexOf(b.key) >= 0 ? ' is-on' : '')}>
                  <Checkbox
                    checked={picked.indexOf(b.key) >= 0}
                    disabled={b.required}
                    onChange={(e) => toggleBlock(b.key, e.target.checked)}
                  />
                  <span className="config-pick-label">{b.label}</span>
                  {b.required ? <span className="config-required">必选</span> : null}
                </label>
              ))}
            </div>
          </div>

          {CONFIG_BLOCKS.filter((b) => picked.indexOf(b.key) >= 0).map((b) => (
            <div className="config-section" key={b.key}>
              <div className="config-section-title">
                {b.label}
                <span className="config-section-desc">{b.desc}</span>
              </div>
              <div className="config-fields">
                {b.fields.map((f: any) => (
                  <div
                    className={
                      'config-field' +
                      /* 列表 / 账号选择器 / 显式标了 wide 的字段占满整行（v0.74.2） */
                      (f.type === 'list' || f.type === 'accountRefs' || f.wide === true ? ' is-wide' : '')
                    }
                    key={f.key}
                  >
                    <label className="config-field-label">
                      {f.label}
                      {f.required ? <span className="config-required">*</span> : null}
                      {f.hint ? (
                        <Tooltip title={f.hint}>
                          <span className="config-help">?</span>
                        </Tooltip>
                      ) : null}
                    </label>
                    {f.type === 'bool' ? (
                      <Switch
                        size="small"
                        checked={values[b.key] && values[b.key][f.key] === true}
                        onChange={(v) => setField(b.key, f.key, v)}
                      />
                    ) : f.type === 'number' ? (
                      <InputNumber
                        size="small"
                        style={{ width: '100%' }}
                        placeholder={f.placeholder}
                        value={values[b.key] && values[b.key][f.key]}
                        onChange={(v) => setField(b.key, f.key, v)}
                      />
                    ) : f.type === 'list' ? (
                      <Input.TextArea
                        rows={3}
                        placeholder={f.placeholder}
                        value={values[b.key] && values[b.key][f.key]}
                        onChange={(e) => setField(b.key, f.key, e.target.value)}
                      />
                    ) : f.type === 'secret' ? (
                      <Input
                        size="small"
                        disabled
                        value={'${' + (f.envName || 'SECRET') + '}'}
                        addonAfter="环境变量"
                      />
                    ) : f.type === 'accountRefs' ? (
                      /*
                       * v0.74.1：接上「网站管理」的真实账号。
                       * 只展示 label/account/role，密码不读也不显示 ——
                       * 配置产物里它永远是 ${ACCOUNT_xxx} 占位符。
                       */
                      <div className="config-account-picker">
                        {accountLoading ? (
                          <div className="config-note">正在读「网站管理」…</div>
                        ) : siteAccounts.length ? (
                          <>
                            <div className="config-account-tools">
                              <Button
                                size="small"
                                type="link"
                                onClick={() => setAccountPick(siteAccounts.map((a) => a.uid))}
                              >
                                全选
                              </Button>
                              <Button size="small" type="link" onClick={() => setAccountPick([])}>
                                清空
                              </Button>
                              {accountPick.length ? (
                                <span className="config-note-inline">已选 {accountPick.length} 个</span>
                              ) : null}
                            </div>
                            <div className="config-account-list">
                              {siteAccounts.map((a) => (
                                <label
                                  key={a.uid}
                                  className={'config-account' + (accountPick.indexOf(a.uid) >= 0 ? ' is-on' : '')}
                                  /*
                                    悬停给一句完整的话「用途 · 账号」（v0.81.x）。
                                    界面上是三格并排（站点 / 用途 / 账号），窄窗口下会被
                                    ellipsis 截断，光看半截认不出是哪个账号 —— 而这正是
                                    勾错账号、把凭据跑进别的环境的入口。
                                    原来这里的概念里还有「角色」，随 role 一起删了。
                                  */
                                  title={accountOptionTextOf(a)}
                                >
                                  <Checkbox
                                    checked={accountPick.indexOf(a.uid) >= 0}
                                    onChange={(e) =>
                                      setAccountPick((prev) =>
                                        e.target.checked ? prev.concat([a.uid]) : prev.filter((x) => x !== a.uid)
                                      )
                                    }
                                  />
                                  <span className="config-account-site">{a.siteName}</span>
                                  <span className="config-account-label">{a.label}</span>
                                  <span className="config-account-name mono">{a.account || '—'}</span>
                                  {a.isDefault ? <span className="config-account-def">默认</span> : null}
                                </label>
                              ))}
                            </div>
                            <div className="config-note">
                              密码不会写进 YAML，只留 <code>{'${ACCOUNT_XXX}'}</code> 占位符。
                            </div>
                          </>
                        ) : (
                          <div className="config-note">
                            「网站管理」里还没有带账号的记录。先去「资产 → 网站管理」给站点添加账号，
                            或者这一块先不勾（配置里就不会有 accounts 段）。
                          </div>
                        )}
                      </div>
                    ) : (
                      <Input
                        size="small"
                        placeholder={f.placeholder}
                        value={values[b.key] && values[b.key][f.key]}
                        onChange={(e) => setField(b.key, f.key, e.target.value)}
                      />
                    )}
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>

        {/* ---------- 右：预览 ---------- */}
        <div className="config-right">
          {/* v1.6.0 只读 AI：拿现成的 config.yaml / testng.xml 原文让模型看一遍。只读，不改配置、不写库；开关没开时自己隐藏。 */}
          <AiConfigCheckPanel
            yaml={yamlResult.code}
            testng={testngResult.code}
            fileName={yamlResult.filename || 'config.yaml'}
          />
          <div className="config-preview-block">
            <div className="config-preview-head">
              <span className="mono">{yamlResult.filename}</span>
              <Space size={4}>
                <Button size="small" icon={<CopyOutlined />} onClick={() => copy(yamlResult.code, '配置')}>
                  复制
                </Button>
                <Button
                  size="small"
                  type="primary"
                  icon={<SaveOutlined />}
                  onClick={() => save(yamlResult.filename, yamlResult.code)}
                >
                  保存
                </Button>
              </Space>
            </div>
            {yamlResult.warnings.length ? (
              <div className="config-warn">
                {yamlResult.warnings.map((w, i) => (
                  <div key={i}>⚠ {w}</div>
                ))}
              </div>
            ) : null}
            {/*
  * v1.3.11：换成全站统一的 CodeBlock —— 带行号 + 语法高亮。
  * 原来这里是裸 pre（config-code），没高亮也没行号，
  * 而这个页面的产出是要照着改的配置（「第 12 行那个地址改一下」这类话会常说）。
  *
  * copyable={false}：上面已经有复制按钮了，不要叠两个。
  */}
              <CodeBlock code={yamlResult.code || '（先填「根地址」）'} lang="yaml" copyable={false} />
          </div>

          <div className="config-preview-block">
            <div className="config-preview-head">
              <span className="mono">testng.xml</span>
              <Space size={4}>
                <Button size="small" icon={<CopyOutlined />} onClick={() => copy(testngResult.code, '套件文件')}>
                  复制
                </Button>
                <Button
                  size="small"
                  type="primary"
                  icon={<SaveOutlined />}
                  disabled={!testngResult.ok}
                  onClick={() => save(testngResult.filename, testngResult.code)}
                >
                  保存
                </Button>
              </Space>
            </div>

            <div className="config-testng-controls">
              <div className="config-field">
                <label className="config-field-label">套件名</label>
                <Input size="small" value={suiteName} onChange={(e) => setSuiteName(e.target.value)} />
              </div>
              <div className="config-field">
                <label className="config-field-label">并行</label>
                <Select
                  size="small"
                  value={parallel}
                  onChange={(v) => setParallel(v)}
                  options={[
                    { value: 'none', label: '不并行' },
                    { value: 'methods', label: '按方法' },
                    { value: 'classes', label: '按类' },
                    { value: 'tests', label: '按 test 分组' }
                  ]}
                />
              </div>
              <div className="config-field">
                <label className="config-field-label">线程数</label>
                <InputNumber
                  size="small"
                  min={1}
                  max={64}
                  disabled={parallel === 'none'}
                  value={threadCount}
                  onChange={(v) => setThreadCount(Number(v) || 1)}
                />
              </div>
              <div className="config-field">
                <label className="config-field-label">Allure 监听器</label>
                <Switch size="small" checked={allureListener} onChange={setAllureListener} />
              </div>
            </div>

            <div className="config-field is-wide">
              <label className="config-field-label">
                测试类（来自生成台账 + 扫描结果）
                <Tooltip title="平台生成代码时会自动记一条；你自己写在 IDE 里的类，用右上角「扫描 Java 目录」收进来">
                  <span className="config-help">?</span>
                </Tooltip>
              </label>
              {outputs.length ? (
                <Select
                  mode="multiple"
                  size="small"
                  style={{ width: '100%' }}
                  placeholder="选要跑进这个套件的类"
                  value={selectedFqn}
                  onChange={(v) => setSelectedFqn(v as string[])}
                  options={outputs.map((o) => ({
                    value: o.fqn,
                    label: o.fqn + (o.source === 'scanned' ? '（扫描）' : '')
                  }))}
                />
              ) : (
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description="台账还是空的：先生成一次代码，或右上角扫描目录"
                />
              )}
            </div>

            {testngResult.warnings.length ? (
              <div className="config-warn">
                {testngResult.warnings.map((w, i) => (
                  <div key={i}>⚠ {w}</div>
                ))}
              </div>
            ) : null}
            <CodeBlock code={testngResult.code || '（先选几个测试类）'} lang="xml" copyable={false} />
          </div>
        </div>
      </div>
    </div>
  );
}
