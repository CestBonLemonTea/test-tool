import React, { useEffect, useState } from 'react';
import { Alert, Button, Input, InputNumber, Select, Switch, Tag } from 'antd';
import api from '../api';
import { toast } from '../msg';
import { CAPABILITIES, providerInfo } from '../../shared/aiConfig';
import { broadcastAiConfigChanged } from './ai/aiCapabilityEvents';
import { buildAiSummary, isLevel2Visible, level2NoticeOf, toneLabelOf } from './ai/aiAccessView';

/**
 * 「AI 接入」配置卡片（v0.83 起；v1.12.0 改一、二级布局）。
 *
 * 这一块**默认什么也不做**：开关关着时平台一个网络请求都不发，
 * 行为和没这功能时完全一样。三件事要一起做对：
 *
 * 1. 密钥只进不出 —— 读接口只回 hasKey，输入框永远空着，
 *    placeholder 写「已填写（不在这里显示）」；想换就重新填，想删点「清除」。
 * 2. 网络请求只在点「测试连接」时发一次，单次带超时、不重试。
 * 3. 和 MCP 不冲突：这里是「平台自己调模型」用的地址；
 *    Claude Code / DSH 那些 MCP 客户端自带模型，不走这里，两边可以同时开。
 *
 * v1.12.0 布局（参照设置页「目录配置」的 1 级 / 2 级竖线缩进）：
 *   · 1 级（始终可见）：标题、说明、启用 Switch + 状态 Tag、当前配置摘要、「展开配置」入口；
 *   · 2 级（连接配置：协议 / 服务地址 / 模型名 / API Key / 测试连接；以及 9 条能力开关）：
 *     总开关开着时始终展示；关着时默认收起，点「展开配置」可展开并预先填（只保存、不生效、不发请求），
 *     展开后顶部有一句「未启用」提示。收起只是不渲染，已保存的值（含加密的密钥）都还在，
 *     重新打开开关或再次展开即可看到。
 * 规则（何时展示 2 级 / 摘要文案 / 提示语）在 ./ai/aiAccessView.ts，有单测。
 */
export default function AiAccessCard() {
  const [cfg, setCfg] = useState<any>(null);
  const [enabled, setEnabled] = useState(false);
  const [provider, setProvider] = useState('openai');
  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [keyInput, setKeyInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<any>(null);
  /** 每条能力：{ [key]: { enabled, timeoutMs } }。timeoutMs 留空 = 用全局默认 */
  const [caps, setCaps] = useState<Record<string, { enabled: boolean; timeoutMs: number | null }>>({});
  /** 总开关未启用时，用户是否点了「展开配置」把 2 级展开（只影响展示；不持久化） */
  const [expandedByUser, setExpandedByUser] = useState(false);

  const apply = (c: any) => {
    if (!c) return;
    setCfg(c);
    setEnabled(!!c.enabled);
    setProvider(c.provider || 'openai');
    setBaseUrl(c.baseUrl || '');
    setModel(c.model || '');
    setKeyInput('');
    /* 服务端回的是 normalize 过的能力表：没写的 key 一律按「开」显示 */
    const nextCaps: Record<string, { enabled: boolean; timeoutMs: number | null }> = {};
    const got = (c && c.capabilities) || {};
    for (const item of CAPABILITIES) {
      const raw = got[item.key] && typeof got[item.key] === 'object' ? got[item.key] : {};
      nextCaps[item.key] = {
        enabled: raw.enabled !== false,
        timeoutMs: raw.timeoutMs === undefined || raw.timeoutMs === null ? null : Number(raw.timeoutMs)
      };
    }
    setCaps(nextCaps);
  };

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const c = await api.aiConfig();
        if (alive) apply(c);
      } catch (e) {
        // 读不到配置不该让整个设置页炸：按「没配过」显示
        if (alive) apply({ enabled: false, provider: 'openai', baseUrl: '', model: '', hasKey: false, state: null });
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const providers: any[] = (cfg && cfg.providers) || [];
  const cur = providers.find((p) => p.value === provider) || providers[0] || {};
  const state = (cfg && cfg.state) || { tone: 'off', text: '' };

  /** silent=true：随手保存（失焦/切开关）不弹提示，免得填个表单弹一串「已保存」 */
  const save = async (patch: any = {}, silent = false) => {
    setBusy(true);
    try {
      const r = await api.aiSave({
        enabled,
        provider,
        baseUrl,
        model,
        ...patch
      });
      if (r && r.config) apply(r.config);
      if (r && r.ok === false) toast(r.error || '保存没成功', 'error');
      else {
        // v1.5.1：保存（含能力开关）成功后广播一次，已经开着的 AI 面板立刻重判开关、被关就收起
        broadcastAiConfigChanged();
        if (!silent) toast('已保存');
      }
      return r;
    } catch (e: any) {
      toast(e && e.message ? e.message : '保存失败', 'error');
      return null;
    } finally {
      setBusy(false);
    }
  };

  const test = async () => {
    // 先存再测：用户刚改成新地址就点测试，测的必须是他眼前这份
    const saved = await save({});
    if (saved && saved.ok === false) return;
    setTesting(true);
    setTestResult(null);
    try {
      const r = await api.aiTest();
      setTestResult(r);
    } catch (e: any) {
      setTestResult({ ok: false, code: 'exception', message: e && e.message ? e.message : '测试失败' });
    } finally {
      setTesting(false);
    }
  };

  const toneColor: Record<string, string> = { off: 'default', warn: 'orange', ok: 'green' };

  /**
   * 改一条能力（开关 / 超时）。
   * 只有真的改到了东西才保存；单条能力用 partial patch 发过去，
   * 后端会把它和已有能力表合并（不会把别的能力的设置冲掉）。
   */
  const updateCap = (key: string, patch: { enabled?: boolean; timeoutMs?: number | null }) => {
    setCaps((prev) => {
      const cur = prev[key] || { enabled: true, timeoutMs: null };
      return { ...prev, [key]: { ...cur, ...patch } };
    });
    save({ capabilities: { [key]: { ...(caps[key] || { enabled: true, timeoutMs: null }), ...patch } } }, true);
  };

  /* ---- 一、二级展示规则（纯逻辑在 ./ai/aiAccessView.ts） ---- */
  const level2Visible = isLevel2Visible(enabled, expandedByUser);
  const notice = level2NoticeOf(enabled);
  const provMeta = providerInfo(provider);
  const summary = buildAiSummary({
    providerLabel: cur.label || provMeta.label || provider,
    baseUrl,
    model,
    hasKey: !!(cfg && cfg.hasKey),
    needsKey: cur.needsKey !== undefined ? cur.needsKey !== false : provMeta.needsKey !== false
  });

  return (
    <div id="sec-ai" className="tool-card" style={{ marginBottom: 14 }}>
      <div className="tool-card-title">AI 接入（可选，默认关闭）</div>

      <Alert
        type={enabled ? 'warning' : 'success'}
        showIcon
        style={{ marginBottom: 12 }}
        message={enabled ? '已开启：平台会连你下面填的那个地址' : '当前是纯本地模式：平台不发任何网络请求'}
        description={
          <span>
            开关关着时，这一页填了什么都不会生效，平台和以前完全一样，<b>一行网络请求都不发</b>。
            这里配的是「平台自己调模型」用的地址；<b>与 MCP 不冲突</b>——Claude Code / DSH 这类客户端自带模型，
            走的是另一条路，两边可以同时开，也可以都不开。
          </span>
        }
      />

      {/* ===== 1 级：启用开关 + 状态 + 配置摘要（始终可见） ===== */}
      <div className="dir-level-1">
        <div className="dir-level-badge">1 级</div>

        <div className="dir-row" style={{ borderTop: 'none' }}>
          <div className="dir-row-label">启用</div>
          <Switch
            checked={enabled}
            aria-label="启用 AI 接入"
            onChange={(v) => {
              setEnabled(v);
              // 切换总开关时把「手动展开」复位：关掉总开关 → 2 级回到默认收起；再打开 → 有总开关兜着本来就会展开
              setExpandedByUser(false);
              save({ enabled: v }, true);
            }}
          />
          <Tag color={toneColor[state.tone] || 'default'} style={{ marginInlineStart: 4 }}>
            {toneLabelOf(state.tone, enabled)}
          </Tag>
          <span className="muted" style={{ fontSize: 12, flex: 1, minWidth: 160 }}>
            {state.text || (enabled ? '已开启' : '未启用')}
          </span>
        </div>

        <div className="dir-row-hint ai-level-summary" title={summary}>
          {summary}
        </div>

        {enabled ? (
          <div className="dir-row-hint muted">
            下面 2 级的连接配置与能力开关已展开；关掉总开关后它们会收起（已保存的值不会丢）。
          </div>
        ) : (
          <div className="ai-level-toggle">
            <Button
              type="link"
              size="small"
              aria-expanded={level2Visible}
              aria-controls="ai-access-level-2"
              onClick={() => setExpandedByUser((v) => !v)}
            >
              {level2Visible ? '收起配置' : '展开配置'}
            </Button>
            <span className="muted" style={{ fontSize: 12 }}>
              {level2Visible
                ? '2 级已展开：可以预先填连接项；总开关未启用时只保存、不生效，也不会发请求。'
                : '未启用时 2 级默认收起。要先准备服务地址 / 模型名 / 密钥，可以先展开来填，开了总开关才生效。'}
            </span>
          </div>
        )}
      </div>

      {/* ===== 2 级：连接配置 + 能力开关（未启用时默认收起，可展开编辑） ===== */}
      {level2Visible ? (
        <div id="ai-access-level-2" className="dir-level-2">
          <div className="dir-level-badge">2 级</div>
          <div className="dir-level-title muted">
            连接配置{enabled ? '' : '（总开关未启用：改了只保存、不生效）'}
          </div>

          {notice ? (
            <div className="ai-level-notice" role="note">
              {notice}
            </div>
          ) : null}

          <div className="dir-row dir-sub-row" style={{ borderTop: 'none' }}>
            <div className="dir-row-label">协议</div>
            <Select
              style={{ width: 200 }}
              aria-label="AI 协议"
              value={provider}
              onChange={(v) => {
                setProvider(v);
                const p = providers.find((x) => x.value === v);
                // 换协议时地址还是空的，就顺手填上这个协议的默认地址（填过的不动）
                const nextBase = baseUrl || (p && p.defaultBaseUrl) || '';
                setBaseUrl(nextBase);
                save({ provider: v, baseUrl: nextBase }, true);
              }}
              options={providers.map((p) => ({ value: p.value, label: p.label }))}
            />
            <span className="muted" style={{ fontSize: 12 }}>{cur.hint || provMeta.hint || ''}</span>
          </div>

          <div className="dir-row dir-sub-row">
            <div className="dir-row-label">服务地址</div>
            <Input
              style={{ flex: 1, maxWidth: 620 }}
              aria-label="服务地址"
              value={baseUrl}
              placeholder={(cur && cur.defaultBaseUrl) || 'https://api.deepseek.com/v1'}
              onChange={(e) => setBaseUrl(e.target.value)}
              onBlur={() => save({ baseUrl }, true)}
            />
            <span className="muted" style={{ fontSize: 12 }}>只填到 /v1 这一层，不要带 ? 查询串</span>
          </div>

          <div className="dir-row dir-sub-row">
            <div className="dir-row-label">模型名</div>
            <Input
              style={{ maxWidth: 320 }}
              aria-label="模型名"
              value={model}
              placeholder="如 deepseek-chat / qwen2.5:7b"
              onChange={(e) => setModel(e.target.value)}
              onBlur={() => save({ model }, true)}
            />
          </div>

          <div className="dir-row dir-sub-row">
            <div className="dir-row-label">API Key</div>
            <Input.Password
              style={{ maxWidth: 460 }}
              aria-label="API Key"
              value={keyInput}
              placeholder={cfg && cfg.hasKey ? '已填写（不在这里显示）' : cur.needsKey === false ? '这个协议不需要密钥' : '粘贴密钥，保存后加密存'}
              disabled={cur.needsKey === false}
              onChange={(e) => setKeyInput(e.target.value)}
              onBlur={() => {
                if (keyInput.trim()) {
                  save({ apiKey: keyInput.trim() });
                  setKeyInput('');
                }
              }}
            />
            {cfg && cfg.hasKey ? (
              <Button
                size="small"
                danger
                onClick={() => save({ clearKey: true })}
                disabled={busy}
              >
                清除密钥
              </Button>
            ) : null}
          </div>
          <div className="dir-row-hint muted">
            密钥用 Windows 系统加密（safeStorage，绑当前账户）存在本机库里，和密码库同一套机制；
            界面和接口都只回「有没有」，不回值，导出数据里也不含它。
            {cfg && cfg.secureAvailable === false ? (
              <b style={{ color: '#d4380d' }}>（这台机器系统加密不可用，密钥不会被保存，也不会退回明文存储）</b>
            ) : null}
          </div>

          <div className="dir-row dir-sub-row">
            <div className="dir-row-label">连接测试</div>
            <Button onClick={test} loading={testing} disabled={!enabled || !baseUrl}>
              测试连接
            </Button>
            <span className="muted" style={{ fontSize: 12 }}>
              单次请求、8 秒超时、不重试；没开总开关点不动。
            </span>
          </div>

          {testResult ? (
            <div style={{ marginTop: 4, marginBottom: 4 }}>
              <Alert
                type={testResult.ok ? 'success' : 'error'}
                showIcon
                message={testResult.ok ? '连接正常' : '连不上'}
                description={
                  <span>
                    {testResult.message}
                    {testResult.ok && testResult.models && testResult.models.length ? (
                      <div style={{ marginTop: 6, fontSize: 12 }}>
                        可用模型：{testResult.models.slice(0, 8).join('、')}
                      </div>
                    ) : null}
                  </span>
                }
              />
            </div>
          ) : null}

          {/* ---- 能力开关（v1.5.0）：9 条 AI 能力各管各的，关掉的那条在任何页面都不出现 ---- */}
          <div className="ai-level-caps">
            <div className="tool-card-title" style={{ fontSize: 13 }}>
              能力开关
            </div>
            <div className="muted" style={{ fontSize: 12, marginBottom: 8 }}>
              总开关开着时，下面的能力才会生效；关掉某一条，它对应的按钮和面板都不出现，也不会发那次请求。
              超时留空 = 跟随全局 8 秒（每条能力 1~60 秒）。{enabled ? '' : '（总开关未启用：这里的改动只保存、不生效。）'}
            </div>
            {CAPABILITIES.map((item) => {
              const c = caps[item.key] || { enabled: true, timeoutMs: null };
              return (
                <div
                  key={item.key}
                  style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}
                >
                  <span style={{ minWidth: 110 }}>{item.label}</span>
                  <Switch
                    checked={c.enabled}
                    onChange={(v) => updateCap(item.key, { enabled: v })}
                    aria-label={item.label}
                  />
                  <span className="muted" style={{ fontSize: 12, flex: 1 }}>
                    {item.hint}
                  </span>
                  <span className="muted" style={{ fontSize: 12 }}>
                    超时
                  </span>
                  <InputNumber
                    size="small"
                    min={1}
                    max={60}
                    step={1}
                    style={{ width: 84 }}
                    value={c.timeoutMs === null ? undefined : c.timeoutMs}
                    placeholder="8"
                    onChange={(v) => updateCap(item.key, { timeoutMs: v === null ? null : Number(v) })}
                  />
                  <span className="muted" style={{ fontSize: 12 }}>
                    秒
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}
