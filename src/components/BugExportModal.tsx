import React, { useEffect, useMemo, useState } from 'react';
import { Modal, Button } from 'antd';
import { CopyOutlined, DownloadOutlined } from '@ant-design/icons';
import api from '../api';
import { toast } from '../msg';
import { DIALOG_W } from '../dialogWidth';
import {
  buildBugMarkdown,
  buildBugCsv,
  bugExportFileName,
  selectBugs
} from '../../shared/bugExport';

type Props = {
  open: boolean;
  /** 整批缺陷记录（{id,data,tags,...}）；范围过滤交给 shared/bugExport 的 builder */
  records: any[];
  /** id → 标题：siteId / apiRef / runRef 在导出里显示可读名字，而不是 id */
  linkMap: Record<string, string>;
  onClose: () => void;
};

type Scope = 'open' | 'all';
type Format = 'md' | 'generic' | 'jira';

const SCOPE_LABEL: Record<Scope, string> = { open: '未关闭', all: '全部' };
const FORMAT_LABEL: Record<Format, string> = { md: 'Markdown 清单', generic: '通用 CSV', jira: 'Jira CSV' };

/**
 * 导出缺陷清单（v1.16.0）—— 只对 bugs 集合出现（入口在 CollectionPage 页头动作区）。
 *
 * 三件事在这里收口：
 *   1. 范围：未关闭（默认；状态不是 已关闭 / 不修）/ 全部；
 *   2. 格式：Markdown 清单（默认，可附「详情」附录）/ 通用 CSV / Jira CSV —— 不做禅道；
 *   3. 预览 = 实际导出文本（同一个 builder、同一份入参，预览不另拼一份）；
 *      复制走 api.copy（纯文本，不带 BOM）；保存走 api.exportBugsFile（CSV 由主进程写 UTF-8 BOM）。
 *
 * 导出纯本地：不发请求、不写库。全量 JSON 备份仍走「⋯ → 导出」。
 */
export default function BugExportModal({ open, records, linkMap, onClose }: Props) {
  const [scope, setScope] = useState<Scope>('open');
  const [format, setFormat] = useState<Format>('md');
  const [details, setDetails] = useState(true);
  const [busy, setBusy] = useState(false);

  // 每次重新打开都回到默认口径（未关闭 / Markdown / 附详情），不记住上次的选择
  useEffect(() => {
    if (!open) return;
    setScope('open');
    setFormat('md');
    setDetails(true);
    setBusy(false);
  }, [open]);

  const all = Array.isArray(records) ? records : [];
  const openCount = useMemo(() => selectBugs(all, 'open').length, [all]);
  const allCount = all.length;
  const shownCount = scope === 'open' ? openCount : allCount;

  /** 预览文本 = 实际导出文本（复制 / 保存用的都是它） */
  const text = useMemo(() => {
    if (format === 'md') return buildBugMarkdown(all, { scope, linkMap, details });
    return buildBugCsv(all, { platform: format, scope, linkMap });
  }, [all, scope, format, details, linkMap]);

  const isCsv = format !== 'md';

  const handleCopy = async () => {
    try {
      await api.copy(text, false);
      toast(isCsv ? '已复制 CSV' : '已复制 Markdown');
    } catch (e: any) {
      toast('复制失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  const handleSave = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const filename = bugExportFileName({ platform: format, scope });
      // CSV 的 BOM 由主进程按 bom:true 写（\uFEFF 前缀）；预览 / 复制里看不到它
      const res: any = await api.exportBugsFile({ filename, content: text, bom: isCsv });
      if (res && res.ok) {
        const saved = res.file ? String(res.file).split(/[\\/]/).pop() : filename;
        toast('清单已保存：' + saved);
      } else if (res && res.canceled) {
        /* 用户在保存框点了取消：不打扰 */
      } else {
        toast((res && res.message) || '保存失败', 'warning');
      }
    } catch (e: any) {
      toast('保存失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      title="导出缺陷清单"
      width={DIALOG_W.xl}
      onCancel={onClose}
      destroyOnClose
      footer={
        <div className="bug-export-foot">
          <Button onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button icon={<DownloadOutlined />} loading={busy} onClick={handleSave}>
            {isCsv ? '保存 .csv' : '保存 .md'}
          </Button>
          <Button type="primary" icon={<CopyOutlined />} onClick={handleCopy} disabled={busy}>
            {isCsv ? '复制 CSV' : '复制 Markdown'}
          </Button>
        </div>
      }
    >
      <div className="bug-export">
        <div className="bug-export-row">
          <span className="bug-export-label">范围</span>
          <div className="bug-export-pills" role="group" aria-label="导出范围">
            <button
              type="button"
              className={'bug-export-pill' + (scope === 'open' ? ' is-on' : '')}
              aria-pressed={scope === 'open'}
              onClick={() => setScope('open')}
            >
              未关闭（{openCount} 条）
            </button>
            <button
              type="button"
              className={'bug-export-pill' + (scope === 'all' ? ' is-on' : '')}
              aria-pressed={scope === 'all'}
              onClick={() => setScope('all')}
            >
              全部（{allCount} 条）
            </button>
          </div>
          <span className="bug-export-note">未关闭 = 不是「已关闭」也不是「不修」</span>
        </div>

        <div className="bug-export-row">
          <span className="bug-export-label">格式</span>
          <div className="bug-export-pills" role="group" aria-label="导出格式">
            {(['md', 'generic', 'jira'] as Format[]).map((f) => (
              <button
                key={f}
                type="button"
                className={'bug-export-pill' + (format === f ? ' is-on' : '')}
                aria-pressed={format === f}
                onClick={() => setFormat(f)}
              >
                {FORMAT_LABEL[f]}
              </button>
            ))}
          </div>
        </div>

        {format === 'md' ? (
          <label className="bug-export-check">
            <input type="checkbox" checked={details} onChange={(e) => setDetails(e.target.checked)} />
            <span>附「详情」附录（复现步骤 + 预期，每条一屏）</span>
          </label>
        ) : (
          <div className="bug-export-note bug-export-note-line">
            CSV 保存为 UTF-8 带 BOM（Excel 打开中文不乱码）；复制的是不带 BOM 的纯文本。
          </div>
        )}

        {format === 'jira' ? (
          <div className="bug-export-map">
            严重级 → Priority：致命=Highest · 严重=High · 一般=Medium · 轻微=Low · 建议=Lowest
          </div>
        ) : null}

        <div className="bug-export-tip">
          导出 {SCOPE_LABEL[scope]} · {FORMAT_LABEL[format]} · 共 {shownCount} 条 —— 下面是实际导出文本
        </div>
        <pre className="bug-export-preview" tabIndex={0} aria-label="导出预览">
          {text}
        </pre>
      </div>
    </Modal>
  );
}
