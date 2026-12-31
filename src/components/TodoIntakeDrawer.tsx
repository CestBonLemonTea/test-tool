/**
 * 识别建待办抽屉（挂在需求待办看板页头「新建待办」上）
 *
 * 流程：粘贴群聊 / 聊天记录 → 点「识别」（纯本地规则，src/utils/todoIntake.ts，不联网、不调模型）
 *   → 每条消息出一张草稿卡（默认全部勾选）→ 逐条核对 / 改字段 / 不要了 / 再拆一条
 *   → 点「保存勾选的」才真正落库（走通用 api.saveRecord，进入「待办」列）。
 *
 * 约定：
 *   · 识别只是草稿：不点保存，什么都不会写进看板；保存全部成功或关闭窗口后草稿清空（没勾的也一并清掉）。
 *   · 确认添加（保存全部成功）后清空粘贴内容与草稿；关闭本抽屉（关闭按钮 / 右上角 X / 遮罩 / ESC）也清空，
 *     下次打开「新建待办」是干净的空窗口。有失败项时保留草稿和文本，方便改完重试。
 *   · 左下角「手动创建」切到原来的空白表单；那里点「返回识别」回到本抽屉，同一轮新建里已粘贴的文本还在
 *     （本组件始终保持挂载，只用 open 控制显隐）；手动新建表单保存或关闭时由看板发 resetSignal 清空本抽屉。
 *   · 保存时逐条独立：某条失败不影响其他条，最后汇总成功几条、失败几条和最后一条错误。
 *   · 草稿的 status 恒为「待办」，保存后可在看板上拖拽 / 改状态下发。
 */
import React, { useEffect, useMemo, useState } from 'react';
import { Button, Drawer, Empty, Input, Select, Tooltip } from 'antd';
import { DeleteOutlined, ScissorOutlined, ThunderboltOutlined } from '@ant-design/icons';
import api from '../api';
import { toast } from '../msg';
import { DEFAULT_DAY_END, parseChatText, resolveDayEnd, type IntakeBasis, type IntakeDraft, type IntakeTodoData } from '../utils/todoIntake';
import { classifySaveResult } from '../utils/saveOutcome';

type Draft = {
  id: string;
  raw: string;
  checked: boolean;
  data: IntakeTodoData;
  basis: IntakeBasis;
};

const KINDS = ['需求', '测试任务', '其他工作'];
const PRIORITIES = ['高', '中', '低'];

const BLANK: IntakeTodoData = {
  title: '',
  kind: '需求',
  status: '待办',
  priority: '中',
  dueAt: '',
  project: '',
  requester: '',
  link: '',
  note: ''
};

let seq = 0;
const nextId = () => `ui-draft-${++seq}`;

const fromParsed = (d: IntakeDraft): Draft => ({
  id: nextId(),
  raw: d.raw,
  checked: true,
  data: { ...d.data },
  basis: { ...d.basis }
});

export type TodoIntakeDrawerProps = {
  open: boolean;
  onClose: () => void;
  /** 切去空白表单手动创建 */
  onManualCreate: () => void;
  /** 有草稿成功落库后通知看板重读 */
  onSaved: () => void | Promise<void>;
  /** 看板递增此值 → 清空本抽屉已粘贴的文本 / 草稿 / 提示（手动新建表单保存或关闭时触发） */
  resetSignal?: number;
  /** 设置里的「下班时间」HH:mm：识别到日期但没提时刻时按它补，也是「下班前」的含义（缺省 18:00） */
  dayEnd?: string;
};

/** 存的截止时间（YYYY-MM-DD HH:mm）→ <input type="datetime-local"> 的 value（YYYY-MM-DDTHH:mm） */
function toLocalInput(v: string, dayEnd: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})(?: (\d{2}:\d{2}))?$/.exec(String(v || '').trim());
  if (!m) return '';
  return m[1] + 'T' + (m[2] || dayEnd);
}

export default function TodoIntakeDrawer({ open, onClose, onManualCreate, onSaved, resetSignal = 0, dayEnd = DEFAULT_DAY_END }: TodoIntakeDrawerProps) {
  const endClock = resolveDayEnd(dayEnd);
  const [text, setText] = useState('');
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [notice, setNotice] = useState('');
  const [saving, setSaving] = useState(false);

  const checkedCount = useMemo(() => drafts.filter((d) => d.checked).length, [drafts]);

  const clearAll = () => {
    setText('');
    setDrafts([]);
    setNotice('');
  };

  // 看板侧要求重置（手动新建保存成功 / 关闭手动新建窗口）：下一次打开识别抽屉是空白的
  useEffect(() => {
    clearAll();
  }, [resetSignal]);

  /** 关闭新建窗口：先清空已输入信息（粘贴文本 / 草稿 / 提示），再通知父级收起 */
  const handleClose = () => {
    if (saving) return;
    clearAll();
    onClose();
  };

  const recognize = () => {
    if (!text.trim()) {
      toast('先粘贴聊天记录，再点识别', 'warning');
      return;
    }
    const list = parseChatText(text, undefined, { dayEnd: endClock });
    setDrafts(list.map(fromParsed));
    setNotice(
      list.length
        ? `识别到 ${list.length} 条消息，已全部勾选。核对 / 改完点「保存勾选的」；不想建的取消勾选或删掉。`
        : '没从这段文字里认出可建待办的消息（可能只贴了字段行 / 链接行，或者根本没内容）。补一句正文再试，或点左下角「手动创建」。'
    );
  };

  const patch = (id: string, changes: Partial<IntakeTodoData>) => {
    setDrafts((ds) => ds.map((d) => (d.id === id ? { ...d, data: { ...d.data, ...changes } } : d)));
  };

  const toggle = (id: string) => {
    setDrafts((ds) => ds.map((d) => (d.id === id ? { ...d, checked: !d.checked } : d)));
  };

  const remove = (id: string) => {
    setDrafts((ds) => ds.filter((d) => d.id !== id));
  };

  /**
   * 再拆一条：这句里不止一件事时，按标点从中间切成两段各自再识别一遍；
   * 切不出两条（只有一句话 / 某半段认不出）就复制一份空标题草稿，其余字段照抄，让用户自己补。
   * 原草稿会被拆出来的结果替换。
   */
  const splitOne = (id: string) => {
    setDrafts((ds) => {
      const i = ds.findIndex((d) => d.id === id);
      if (i < 0) return ds;
      const d = ds[i];
      const raw = d.raw;
      const marks: number[] = [];
      const re = /[，,。；;！!？?\n]/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(raw))) {
        const p = m.index + m[0].length;
        if (p >= 4 && p <= raw.length - 4) marks.push(p);
      }
      let added: Draft[] = [];
      if (marks.length) {
        const cut = marks[Math.floor((marks.length - 1) / 2)];
        const pa = parseChatText(raw.slice(0, cut), undefined, { dayEnd: endClock });
        const pb = parseChatText(raw.slice(cut), undefined, { dayEnd: endClock });
        if (pa.length && pb.length) added = [...pa, ...pb].map(fromParsed);
      }
      if (!added.length) {
        added = [
          {
            ...d,
            id: nextId(),
            checked: true,
            raw,
            data: { ...d.data, title: '' },
            basis: { ...d.basis, title: '手动拆分：请补一条标题', note: '手动拆分' }
          }
        ];
      }
      return [...ds.slice(0, i), ...added, ...ds.slice(i + 1)];
    });
  };

  const saveChecked = async () => {
    const picked = drafts.filter((d) => d.checked);
    if (!picked.length) {
      toast('先勾选要保存的草稿', 'warning');
      return;
    }
    const noTitle = picked.find((d) => !d.data.title.trim());
    if (noTitle) {
      toast('有勾选的草稿还没填标题，补上再保存', 'warning');
      return;
    }
    setSaving(true);
    let ok = 0;
    let fail = 0;
    let lastErr = '';
    let diskErr = '';
    const savedIds: string[] = [];
    for (const d of picked) {
      try {
        const res: any = await api.saveRecord({
          collection: 'todos',
          data: { ...d.data, title: d.data.title.trim(), status: '待办' }
        });
        const out = classifySaveResult(res);
        if (!out.saved) {
          fail += 1;
          lastErr = out.message;
        } else {
          ok += 1;
          savedIds.push(d.id);
          // 真机刚保存完 persisted 常为 false：那是 400ms 防抖还没写盘（pending=true, ok=true），不是失败。
          // 只有 persistState.ok === false 才是写盘失败；记录已入库，算保存成功但必须提醒。
          if (out.diskFailed) diskErr = out.message;
        }
      } catch (e: any) {
        fail += 1;
        lastErr = (e && e.message) || String(e);
      }
    }
    setDrafts((ds) => ds.filter((d) => !savedIds.includes(d.id)));
    if (ok > 0) {
      try {
        await onSaved();
      } catch {
        /* 看板自己会提示读取失败；这里不因为刷新失败把已保存的草稿又放回去 */
      }
    }
    if (fail === 0) {
      // 确认添加成功：清空已输入信息（文本 / 草稿 / 提示），抽屉保持打开，可继续粘贴下一段
      clearAll();
      if (diskErr) toast(`已保存 ${ok} 条待办，但写盘失败：${diskErr}（程序会自动重试，先别关软件）`, 'warning');
      else toast(`已保存 ${ok} 条待办`, 'success');
    } else {
      setNotice(`保存成功 ${ok} 条，${fail} 条没存上。剩下的草稿和文本先留着，改完再试。`);
      toast(`保存成功 ${ok} 条，${fail} 条没存上：${lastErr}${diskErr ? `；另有写盘失败：${diskErr}` : ''}`, 'error');
    }
    setSaving(false);
  };

  const footer = (
    <div className="todo-drawer-foot todo-intake-foot">
      <Button type="link" className="todo-manual-btn" onClick={onManualCreate} disabled={saving}>
        手动创建
      </Button>
      <div className="todo-drawer-foot-right">
        <Button onClick={handleClose} disabled={saving}>
          关闭
        </Button>
        <Button type="primary" loading={saving} disabled={!checkedCount} onClick={saveChecked}>
          {checkedCount ? `保存勾选的（${checkedCount}）` : '保存勾选的'}
        </Button>
      </div>
    </div>
  );

  return (
    <Drawer
      open={open}
      onClose={handleClose}
      width={560}
      footer={footer}
      className="todo-drawer todo-intake-drawer"
      title={
        <span className="todo-drawer-title">
          <span>识别建待办</span>
          <span className="todo-mode-pill">本地识别</span>
        </span>
      }
    >
      <div className="todo-intake">
        <section className="todo-intake-paste" aria-label="粘贴聊天记录">
          <div className="todo-intake-label">把群聊 / 聊天记录粘进来</div>
          <Input.TextArea
            className="todo-intake-input"
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={6}
            aria-label="聊天记录"
            placeholder={'例如：\n@小瑟 购物车券叠加已经发到测试环境了，27年1月10日前要验完\n退款流程有空帮忙测一下'}
          />
          <div className="todo-intake-row">
            <Button type="primary" icon={<ThunderboltOutlined />} onClick={recognize}>
              识别
            </Button>
            <span className="todo-intake-hint">按行拆消息；日期以今天为基准换算；认不出的字段留空，不瞎编</span>
          </div>
        </section>

        {notice ? (
          <div className="todo-intake-notice" role="status">
            {notice}
          </div>
        ) : null}

        <div className="todo-intake-list">
          {drafts.length === 0 ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有草稿：粘一段聊天记录，点「识别」" />
          ) : (
            drafts.map((d, idx) => (
              <article key={d.id} className={'todo-intake-card' + (d.checked ? '' : ' is-off')}>
                <header className="todo-intake-card-head">
                  <label className="todo-check">
                    <input type="checkbox" checked={d.checked} onChange={() => toggle(d.id)} />
                    <span>保存这条</span>
                  </label>
                  <span className="todo-intake-no">草稿 {idx + 1}</span>
                  <span className="todo-intake-acts">
                    <Tooltip title="这句里不止一件事？按句子再拆成两条，拆完可改">
                      <Button type="link" size="small" icon={<ScissorOutlined />} onClick={() => splitOne(d.id)}>
                        再拆一条
                      </Button>
                    </Tooltip>
                    <Button type="link" size="small" danger icon={<DeleteOutlined />} onClick={() => remove(d.id)}>
                      不要了
                    </Button>
                  </span>
                </header>

                <div className="todo-intake-fields">
                  <div className="todo-intake-field todo-intake-field--full">
                    <span>标题</span>
                    <Input
                      value={d.data.title}
                      maxLength={200}
                      status={d.data.title.trim() ? '' : 'error'}
                      aria-label="草稿标题"
                      onChange={(e) => patch(d.id, { title: e.target.value })}
                    />
                  </div>
                  <div className="todo-intake-field">
                    <span>类型</span>
                    <Select
                      value={d.data.kind}
                      aria-label="草稿类型"
                      options={KINDS.map((k) => ({ value: k, label: k }))}
                      onChange={(v) => patch(d.id, { kind: String(v) })}
                    />
                  </div>
                  <div className="todo-intake-field">
                    <span>优先级</span>
                    <Select
                      value={d.data.priority}
                      aria-label="草稿优先级"
                      options={PRIORITIES.map((p) => ({ value: p, label: p }))}
                      onChange={(v) => patch(d.id, { priority: String(v) })}
                    />
                  </div>
                  <div className="todo-intake-field">
                    <span>截止时间</span>
                    <Input
                      type="datetime-local"
                      value={toLocalInput(d.data.dueAt, endClock)}
                      aria-label="草稿截止时间"
                      onChange={(e) => patch(d.id, { dueAt: String(e.target.value || '').replace('T', ' ') })}
                    />
                  </div>
                  <div className="todo-intake-field">
                    <span>所属项目 / 业务线</span>
                    <Input
                      value={d.data.project}
                      maxLength={60}
                      aria-label="草稿所属项目"
                      onChange={(e) => patch(d.id, { project: e.target.value })}
                    />
                  </div>
                  <div className="todo-intake-field todo-intake-field--full">
                    <span>需求方 / 对接人</span>
                    <Input
                      value={d.data.requester}
                      maxLength={60}
                      aria-label="草稿对接人"
                      onChange={(e) => patch(d.id, { requester: e.target.value })}
                    />
                  </div>
                  <div className="todo-intake-field todo-intake-field--full">
                    <span>参考链接</span>
                    <Input.TextArea
                      value={d.data.link}
                      rows={2}
                      maxLength={2000}
                      placeholder="每行一条链接，聊天里带的 URL 会一起认出来（选填）"
                      aria-label="草稿参考链接"
                      onChange={(e) => patch(d.id, { link: e.target.value })}
                    />
                  </div>
                  <div className="todo-intake-field todo-intake-field--full">
                    <span>说明 / 备注</span>
                    <Input.TextArea
                      value={d.data.note}
                      rows={2}
                      maxLength={2000}
                      aria-label="草稿说明"
                      onChange={(e) => patch(d.id, { note: e.target.value })}
                    />
                  </div>
                </div>

                <details className="todo-intake-basis">
                  <summary>识别依据 · 灰色字仅供参考，保存以你改后的为准</summary>
                  <ul>
                    <li>标题：{d.basis.title}</li>
                    <li>类型：{d.basis.kind}</li>
                    <li>优先级：{d.basis.priority}</li>
                    <li>截止时间：{d.basis.dueAt}</li>
                    {d.basis.link ? <li>参考链接：{d.basis.link}</li> : null}
                    <li>说明：{d.basis.note}</li>
                  </ul>
                  <div className="todo-intake-origin">原话：{d.raw}</div>
                </details>
              </article>
            ))
          )}
        </div>
      </div>
    </Drawer>
  );
}
