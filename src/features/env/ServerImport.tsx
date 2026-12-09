import React, { useEffect, useState } from 'react';
import { Button, Checkbox, Input, Modal, Select, Typography } from 'antd';
import api from '../../platform/api';
import { toast } from '../../msg';
import { DIALOG_W } from '../../dialogWidth';

/**
 * 「用文档的 servers 建环境」（v0.82.0）。
 *
 * 为什么要这个组件：导入 OpenAPI 之后，接口记录全是相对路径，
 * 没有环境就没有完整地址 —— 而文档里其实已经把 test / staging / prod 的
 * 服务地址写清楚了。让用户再手敲一遍是最没道理的重复劳动。
 *
 * 设计约束（都是刻意的）：
 *   · **自包含**：只吃 props.servers，不读父页面 state、不 import 父组件。
 *     父级（CollectionPage 的同步结果卡片）只要把 servers 传进来、
 *     在 onDone 里重新加载列表就够了。
 *   · **只增不改**：真正的合并/去重/后缀全在主进程（ipc-env.js 的
 *     sites:createFromServers）。这里只负责让用户改名字、挑环境、去掉不要的。
 *   · servers 为空时渲染 null：文档没声明服务地址就别给一个点了会弹空窗的按钮。
 */

export type DeclaredServer = {
  /** 文档里的 description；可能为空 */
  name?: string;
  baseUrl: string;
  /** test / staging / prod / other（主进程会再校验一次值域） */
  env?: string;
};

type Row = {
  key: string;
  baseUrl: string;
  name: string;
  env: string;
  checked: boolean;
};

const ENV_OPTIONS = [
  { value: 'test', label: '测试' },
  { value: 'staging', label: '预发' },
  { value: 'prod', label: '生产' },
  { value: 'other', label: '其他' }
];

const ENV_SET = new Set(ENV_OPTIONS.map((o) => o.value));

function toRows(servers: DeclaredServer[]): Row[] {
  return (Array.isArray(servers) ? servers : [])
    .filter((s) => s && typeof s.baseUrl === 'string' && s.baseUrl.trim())
    .map((s, i) => {
      const baseUrl = String(s.baseUrl).trim();
      const env = ENV_SET.has(String(s.env || '')) ? String(s.env) : 'other';
      return {
        // key 用「下标 + 地址」：同一份文档里两个 server 可能同名同地址（不同 scheme），
        // 纯地址当 key 会撞，纯下标在重新打开时又会错位
        key: `${i}:${baseUrl}`,
        baseUrl,
        name: String(s.name || '').trim(),
        env,
        checked: true
      };
    });
}

export function ServerImportButton({
  servers,
  onDone
}: {
  servers: DeclaredServer[];
  onDone?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<Row[]>([]);
  const [saving, setSaving] = useState(false);

  // 每次打开都按当前 servers 重建：用户在弹窗里改了名字、取消掉，
  // 再打开时应该是文档的原样，而不是上次的半成品
  useEffect(() => {
    if (open) setRows(toRows(servers));
  }, [open, servers]);

  const list = Array.isArray(servers) ? servers.filter((s) => s && s.baseUrl) : [];
  if (!list.length) return null;

  const picked = rows.filter((r) => r.checked);
  const patch = (key: string, next: Partial<Row>) =>
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...next } : r)));

  const submit = async () => {
    const payload = picked.map((r) => ({
      name: r.name.trim(),
      baseUrl: r.baseUrl,
      env: r.env
    }));
    if (!payload.length) return;
    setSaving(true);
    try {
      const res: any = await (api as any).sitesCreateFromServers(payload);
      if (!res || !res.ok) {
        toast(String((res && res.message) || '建环境失败'), 'error');
        return;
      }
      const created = Array.isArray(res.created) ? res.created.length : 0;
      const skipped = Array.isArray(res.skipped) ? res.skipped.length : 0;
      // 一条没建也没跳过（理论上不会）就别报「新建 0 条」这种没信息量的话
      if (created || skipped) toast(`新建 ${created} 条 / 跳过 ${skipped} 条`);
      setOpen(false);
      if (typeof onDone === 'function') onDone();
    } catch (e: any) {
      toast(String((e && e.message) || e || '建环境失败'), 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Button onClick={() => setOpen(true)}>用文档的 servers 建环境</Button>
      <Modal
        open={open}
        title="用文档里的服务地址建环境"
        width={DIALOG_W.lg}
        onCancel={() => setOpen(false)}
        okText={picked.length ? `建 ${picked.length} 个环境` : '建环境'}
        okButtonProps={{ disabled: !picked.length, loading: saving }}
        cancelText="取消"
        onOk={submit}
        destroyOnClose
      >
        <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
          勾选要建的环境，名字和环境类型可以改。同地址的环境已存在时会跳过，用户已填的变量不会被覆盖。
        </Typography.Paragraph>
        <div className="env-import-list">
          {rows.map((r) => (
            <div className="env-import-row" key={r.key}>
              <Checkbox
                checked={r.checked}
                onChange={(e) => patch(r.key, { checked: e.target.checked })}
              />
              <Input
                className="env-import-name"
                value={r.name}
                placeholder="环境名（留空用域名）"
                onChange={(e) => patch(r.key, { name: e.target.value })}
                disabled={!r.checked}
              />
              <Select
                className="env-import-env"
                value={r.env}
                options={ENV_OPTIONS}
                onChange={(v) => patch(r.key, { env: String(v) })}
                disabled={!r.checked}
              />
              {/* baseUrl 只读：地址来自文档，改它应该去 Apifox 改，而不是在这里手改
                  （手改出来的地址和文档对不上，下次同步又是一套新环境） */}
              <Typography.Text className="env-import-url" type="secondary" ellipsis={{ tooltip: r.baseUrl }}>
                {r.baseUrl}
              </Typography.Text>
            </div>
          ))}
        </div>
      </Modal>
    </>
  );
}

export default ServerImportButton;
