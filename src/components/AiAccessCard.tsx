import React, { useEffect, useState } from 'react';
import { Alert, Button, Input, Select, Switch, Tag } from 'antd';
import api from '../api';
import { toast } from '../msg';

/**
 * 「AI 接入」配置卡片（v0.83 起）。
 *
 * 这一块**默认什么也不做**：开关关着时平台一个网络请求都不发，
 * 行为和没这功能时完全一样。三件事要一起做对：
 *
 * 1. 密钥只进不出 —— 读接口只回 hasKey，输入框永远空着，
 *    placeholder 写「已填写（不在这里显示）」；想换就重新填，想删点「清除」。
 * 2. 网络请求只在点「测试连接」时发一次，单次带超时、不重试。
 * 3. 和 MCP 不冲突：这里是「平台自己调模型」用的地址；
 *    Claude Code / DSH 那些 MCP 客户端自带模型，不走这里，两边可以同时开。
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

  const apply = (c: any) => {
    if (!c) return;
    setCfg(c);
    setEnabled(!!c.enabled);
    setProvider(c.provider || 'openai');
    setBaseUrl(c.baseUrl || '');
    setModel(c.model || '');
    setKeyInput('');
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
      else if (!silent) toast('已保存');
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

      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
        <span style={{ minWidth: 76 }}>启用</span>
        <Switch
          checked={enabled}
          onChange={(v) => {
            setEnabled(v);
            save({ enabled: v }, true);
          }}
        />
        <Tag color={toneColor[state.tone] || 'default'} style={{ marginInlineStart: 4 }}>
          {state.text || (enabled ? '已开启' : '未启用')}
        </Tag>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
        <span style={{ minWidth: 76 }}>协议</span>
        <Select
          style={{ width: 200 }}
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
        <span className="muted" style={{ fontSize: 12 }}>{cur.hint || ''}</span>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
        <span style={{ minWidth: 76 }}>服务地址</span>
        <Input
          style={{ maxWidth: 460 }}
          value={baseUrl}
          placeholder={(cur && cur.defaultBaseUrl) || 'https://api.deepseek.com/v1'}
          onChange={(e) => setBaseUrl(e.target.value)}
          onBlur={() => save({ baseUrl }, true)}
        />
        <span className="muted" style={{ fontSize: 12 }}>只填到 /v1 这一层，不要带 ? 查询串</span>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
        <span style={{ minWidth: 76 }}>模型名</span>
        <Input
          style={{ maxWidth: 320 }}
          value={model}
          placeholder="如 deepseek-chat / qwen2.5:7b"
          onChange={(e) => setModel(e.target.value)}
          onBlur={() => save({ model }, true)}
        />
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}>
        <span style={{ minWidth: 76 }}>API Key</span>
        <Input.Password
          style={{ maxWidth: 460 }}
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
      <div className="muted" style={{ fontSize: 12, marginBottom: 12 }}>
        密钥用 Windows 系统加密（safeStorage，绑当前账户）存在本机库里，和密码库同一套机制；
        界面和接口都只回「有没有」，不回值，导出数据里也不含它。
        {cfg && cfg.secureAvailable === false ? (
          <b style={{ color: '#d4380d' }}>（这台机器系统加密不可用，密钥不会被保存，也不会退回明文存储）</b>
        ) : null}
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <Button onClick={test} loading={testing} disabled={!enabled || !baseUrl}>
          测试连接
        </Button>
        <span className="muted" style={{ fontSize: 12 }}>
          单次请求、8 秒超时、不重试；没开开关点不动。
        </span>
      </div>

      {testResult ? (
        <div style={{ marginTop: 10 }}>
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
    </div>
  );
}
