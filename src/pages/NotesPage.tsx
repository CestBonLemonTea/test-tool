import React, { useEffect, useMemo, useState } from 'react';
import { Table, Input, Button, Tag, Drawer, Segmented, Tooltip, Modal, Radio, Alert } from 'antd';
import {
  ReloadOutlined,
  SearchOutlined,
  FolderOpenOutlined,
  FileTextOutlined,
  FolderOutlined,
  CopyOutlined,
  UnorderedListOutlined,
  ImportOutlined,
  WarningOutlined,
  ReadOutlined,
  CompressOutlined
} from '@ant-design/icons';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import api from '../api';
import { toast } from '../msg';
import StateEmpty from '../components/states/StateEmpty';
import { DIALOG_W } from '../dialogWidth';

/**
 * 可点击容器的键盘通道（Enter / Space 等同点击），和 Sidebar / CasePage 同一套最小配方。
 *
 * 为什么不直接换 `<button>`：侧栏目录（`.tag-item`）和抽屉目录（`.kb-toc-item` /
 * `.kb-toc-sub`）这三条规则只按 div 写过样式，没有按钮复位；styles.css 不归本文件改。
 * 换成 button 会立刻多出浏览器默认的灰底 + 2px 边框；用行内样式复位又会盖掉
 * `.tag-item:hover` / `.active` 的背景（行内永远赢过类）。
 * 所以先补「能聚焦 + 能用键盘激活」，语义和视觉都不动，样式侧以后可无痛换 button。
 */
function activateOnEnterSpace(e: React.KeyboardEvent, run: () => void) {
  if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
    // Space 不 preventDefault 会顺手把侧栏滚一格，视觉上像是「点了但没选中」
    e.preventDefault();
    run();
  }
}

const fmtTime = (ms: number) => {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

const fmtChars = (n: number) => (n >= 10000 ? `${(n / 10000).toFixed(1)} 万字` : `${n} 字`);

export default function NotesPage() {
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [keyword, setKeyword] = useState('');
  const [dirFilter, setDirFilter] = useState('');
  const [sortKey, setSortKey] = useState('updated_desc');
  const [detail, setDetail] = useState<any>(null);
  const [activeSection, setActiveSection] = useState('');
  /** 抽屉里那块内联目录开不开（原来是 hover 浮层，见 extra 里的注释） */
  const [tocOpen, setTocOpen] = useState(false);

  // 导入 md
  const [importOpen, setImportOpen] = useState(false);
  const [importItems, setImportItems] = useState<any[]>([]);
  const [importRoot, setImportRoot] = useState('');
  const [conflictMode, setConflictMode] = useState('rename');
  const [importing, setImporting] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const res = await api.notesScan();
      setData(res);
      if (res && res.error) toast(res.error, 'warning');
    } catch (e: any) {
      toast('扫描失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const notes = (data && data.notes) || [];

  const dirs = useMemo(() => {
    const map = new Map<string, number>();
    for (const n of notes) {
      const key = n.dir || '（根目录）';
      map.set(key, (map.get(key) || 0) + 1);
    }
    return Array.from(map.entries()).sort((a, b) => b[1] - a[1]);
  }, [notes]);

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    let rows = notes;
    if (dirFilter) rows = rows.filter((n) => (n.dir || '（根目录）') === dirFilter);
    if (kw) {
      rows = rows.filter((n) => {
        const hay = [n.title, n.name, n.body, n.meta.updatedAt, (n.meta.tags || []).join(' ')]
          .join(' ')
          .toLowerCase();
        return hay.includes(kw);
      });
    }
    const sorted = rows.slice();
    if (sortKey === 'updated_asc') sorted.sort((a, b) => a.mtime - b.mtime);
    else if (sortKey === 'title_asc') sorted.sort((a, b) => String(a.title).localeCompare(String(b.title), 'zh-Hans-CN'));
    else if (sortKey === 'size_desc') sorted.sort((a, b) => b.chars - a.chars);
    else sorted.sort((a, b) => b.mtime - a.mtime);
    return sorted;
  }, [notes, keyword, dirFilter, sortKey]);

  const openDoc = (n: any) => {
    setDetail(n);
    setActiveSection(n.sections && n.sections.length ? 's0' : '');
    setTocOpen(false); // 换一本笔记，目录回到收起状态，免得看到一个不属于当前笔记的目录
  };

  const copyDoc = async (n: any) => {
    await api.copy(n.body);
    toast('已复制正文');
  };

  /** 选文件 → 弹确认框 */
  const pickImport = async () => {
    try {
      const res = await api.notesPickImport();
      if (res && res.ok) {
        setImportItems(res.items || []);
        setImportRoot(res.root || '');
        setConflictMode('rename');
        setImportOpen(true);
      } else if (res && res.message) {
        toast(res.message, 'warning');
      }
    } catch (e: any) {
      toast('选择失败：' + (e && e.message ? e.message : e), 'error');
    }
  };

  const doImport = async () => {
    setImporting(true);
    try {
      const files = importItems.map((i) => i.from);
      const res = await api.notesImport(files, conflictMode);
      if (res && res.ok) {
        const parts = [];
        if (res.moved.length) parts.push(`移入 ${res.moved.length} 个`);
        if (res.renamed.length) parts.push(`重命名 ${res.renamed.length} 个`);
        if (res.skipped.length) parts.push(`跳过 ${res.skipped.length} 个`);
        if (res.errors.length) parts.push(`失败 ${res.errors.length} 个`);
        toast(parts.join('，') || '没有文件被导入');
        setImportOpen(false);
        await load();
      } else {
        toast((res && res.message) || '导入失败', 'error');
      }
    } catch (e: any) {
      toast('导入失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setImporting(false);
    }
  };

  const columns: any[] = [
    {
      title: '笔记',
      dataIndex: 'title',
      width: '46%',
      render: (_: any, n: any) => (
        <div className="kb-title-cell">
          <div className="kb-title-line">
            <FileTextOutlined style={{ color: 'var(--primary)', fontSize: 13 }} />
            <span className="kb-title">{n.title}</span>
          </div>
          <div className="kb-title-meta">
            {n.meta.updatedAt ? <Tag className="kb-tag">更新 {n.meta.updatedAt}</Tag> : null}
            {(n.meta.tags || []).map((t: string) => (
              <Tag key={t} className="kb-tag">
                {t}
              </Tag>
            ))}
          </div>
        </div>
      )
    },
    {
      title: '章节',
      dataIndex: 'sections',
      width: '22%',
      render: (_: any, n: any) => {
        if (!n.sections.length) return <span className="muted">—</span>;
        return (
          <div className="kb-sections-cell">
            <span className="kb-section-count">{n.sections.length} 个章节</span>
            <span className="kb-section-first muted" title={n.sections[0].title}>
              {n.sections[0].title}
            </span>
          </div>
        );
      }
    },
    {
      title: '篇幅',
      dataIndex: 'chars',
      width: '14%',
      render: (v: number) => <span className="muted">{fmtChars(v)}</span>
    },
    {
      title: '修改时间',
      dataIndex: 'mtime',
      width: '14%',
      render: (v: number) => <span className="muted">{fmtTime(v)}</span>
    },
    {
      title: '',
      key: 'op',
      /*
       * 定额 72px，不用 4%（v0.81.1）：
       * 4% 在默认窗口下算出来只有 30px，两个图标按钮（各 24px 可点区域）挤成一团，
       * 点「打开源文件」经常点到旁边的「复制路径」。
       * 这一排图标的可点区域是定长的，本来就不该跟着窗口比例缩。
       */
      width: 72,
      render: (_: any, n: any) => (
        <div className="row-actions" onClick={(e) => e.stopPropagation()}>
          <Tooltip title="打开源文件">
            {/* 图标按钮必须有中文 aria-label：Tooltip 的 title 读屏读不到 */}
            <Button
              type="text"
              size="small"
              icon={<FileTextOutlined />}
              aria-label={'在编辑器里打开「' + (n.title || n.name || n.fullPath) + '」'}
              onClick={() => api.notesOpenFile(n.fullPath)}
            />
          </Tooltip>
        </div>
      )
    }
  ];

  const renderSection = (s: any) => {
    const html = DOMPurify.sanitize(marked.parse(s.text || '') as string);
    return <div className="kb-md" dangerouslySetInnerHTML={{ __html: html }} />;
  };

  const conflictCount = importItems.filter((i) => i.conflict).length;

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">测试笔记</h1>
          <div className="page-desc">
            只读索引 markdown 笔记（{data && data.root ? data.root : '未配置目录'}），用 Typora 等专业编辑器改，平台只读
          </div>
        </div>
        <div className="page-head-right">
          <Button icon={<ImportOutlined />} onClick={pickImport}>
            导入 md
          </Button>
          <Button icon={<FolderOpenOutlined />} onClick={() => api.notesReveal(data && data.root)}>
            打开目录
          </Button>
          <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
            重新扫描
          </Button>
        </div>
      </div>

      <div className="page-with-aside">
        <aside className="tag-panel">
          <div className="tag-panel-head">
            <span>
              <FolderOutlined /> 目录
            </span>
            <span className="tag-panel-count">{dirs.length}</span>
          </div>
          <div
            className={'tag-item' + (dirFilter === '' ? ' active' : '')}
            role="button"
            tabIndex={0}
            aria-pressed={dirFilter === ''}
            aria-label={`全部目录，共 ${notes.length} 篇笔记`}
            onClick={() => setDirFilter('')}
            onKeyDown={(e) => activateOnEnterSpace(e, () => setDirFilter(''))}
          >
            <span className="tag-dot" />
            <span className="tag-name">全部</span>
            <span className="tag-count">{notes.length}</span>
          </div>
          <div className="tag-divider" />
          {dirs.map(([name, count]) => (
            <div
              key={name}
              className={'tag-item' + (dirFilter === name ? ' active' : '')}
              title={name}
              role="button"
              tabIndex={0}
              aria-pressed={dirFilter === name}
              aria-label={`${name}，共 ${count} 篇`}
              onClick={() => setDirFilter(dirFilter === name ? '' : name)}
              onKeyDown={(e) => activateOnEnterSpace(e, () => setDirFilter(dirFilter === name ? '' : name))}
            >
              <span className="tag-dot" />
              <span className="tag-name">{name}</span>
              <span className="tag-count">{count}</span>
            </div>
          ))}
          {!dirs.length && !loading ? <div className="tag-empty">没有找到笔记</div> : null}
        </aside>

        <div className="page-main">
          <div className="panel">
            <div className="panel-head">
              <Input
                allowClear
                style={{ width: 300 }}
                prefix={<SearchOutlined style={{ color: 'var(--text-3)' }} />}
                placeholder="搜标题、正文、标签"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
              />
              <span className="spacer" />
              <span className="muted" style={{ fontSize: 12 }}>
                {filtered.length} / {notes.length} 篇
              </span>
              <Segmented
                size="small"
                value={sortKey}
                onChange={(v) => setSortKey(String(v))}
                options={[
                  { label: '最近修改', value: 'updated_desc' },
                  { label: '最早修改', value: 'updated_asc' },
                  { label: '名称', value: 'title_asc' },
                  { label: '篇幅', value: 'size_desc' }
                ]}
              />
            </div>
            {/*
              截断必须如实说（和集合页「显示 X / 共 N 条，没搜到不代表库里没有」一个语气）。
              笔记尤其要说：正文是整份回传给界面的，扫描有深度 / 文件数 / 单文件大小上限，
              不说清，用户会以为「笔记就这么多」，转头去别处找或者重新写一遍。
            */}
            {data && data.truncated ? (
              /* 复用 `.panel-slot-error` 的左右留白（就地错误条那条），不新造类：panel 本身没内边距，
                 裸放 Alert 会贴到边框上 */
              <div className="panel-slot-error">
                <Alert
                  type="warning"
                  showIcon
                  icon={<WarningOutlined />}
                  message={`只索引了前 ${notes.length} 篇笔记，结果可能不全`}
                  description={
                    <div style={{ fontSize: 12.5 }}>
                      {(data.reasons || []).join('；') || '达到扫描上限'}。
                      要看全：把笔记目录拆小一点，或先挪走那批超大 / 用不上的笔记再点「重新扫描」。
                    </div>
                  }
                />
              </div>
            ) : null}
            <Table
              dataSource={filtered}
              columns={columns}
              rowKey="relPath"
              size="middle"
              tableLayout="fixed"
              loading={loading}
              pagination={{ pageSize: 50, hideOnSinglePage: true, showSizeChanger: false, size: 'small' }}
              locale={{
                emptyText: data && data.error ? (
                  <StateEmpty
                    kind="failed"
                    object="笔记"
                    desc="到「设置 → 笔记」里改成你的目录，改完点「重新扫描」"
                    detail={data.error}
                    action={{ label: '重新扫描', onClick: load }}
                  />
                ) : keyword || dirFilter ? (
                  <StateEmpty
                    kind="no-match"
                    keyword={keyword || dirFilter}
                    desc="换个关键词，或点左侧「全部」清空筛选"
                    action={{
                      label: '清空筛选',
                      onClick: () => {
                        setKeyword('');
                        setDirFilter('');
                      }
                    }}
                  />
                ) : (
                  <StateEmpty
                    kind="no-data"
                    object="markdown 笔记"
                    desc="点右上角「导入 md」把外部笔记收进来，或直接把 md 放进这个目录"
                    action={{ label: '重新扫描', onClick: load }}
                    secondary={{ label: '导入 md', onClick: pickImport }}
                  />
                )
              }}
              onRow={(n: any) => ({ onClick: () => openDoc(n), style: { cursor: 'pointer' } })}
            />
          </div>
        </div>
      </div>

      <Drawer
        open={!!detail}
        onClose={() => setDetail(null)}
        width={860}
        title={
          detail ? (
            <div className="kb-drawer-title">
              <span>{detail.title}</span>
              {detail.meta.updatedAt ? <Tag>更新 {detail.meta.updatedAt}</Tag> : null}
            </div>
          ) : (
            ''
          )
        }
        extra={
          detail ? (
            <div className="drawer-extra">
              {detail.sections.length ? (
                /**
                 * 目录按钮只管开关抽屉里那块内联目录。
                 *
                 * 原来这里是 hover 触发的 Dropdown 浮层，纯键盘用户的路径是断的：
                 * 浮层默认挂到 document.body，而 Drawer 有焦点陷阱，Tab 只能在
                 * 「目录 / 复制正文 / 打开源文件 / 阅读全文 / 关闭」之间打转（实测连按 60 次）；
                 * 把浮层塞进抽屉里也没用，陷阱仍然不认它（Tab 卡在原地不动）。
                 * 于是改成抽屉内联的一块目录 —— 用的就是 styles.css 里早就有的 `.kb-toc`，
                 * 在同一个 Tab 顺序里，Enter / Space 天然能触发。
                 */
                <Button
                  size="small"
                  icon={<UnorderedListOutlined />}
                  aria-expanded={tocOpen}
                  aria-controls="kb-toc-panel"
                  onClick={() => setTocOpen((v) => !v)}
                >
                  {tocOpen ? '收起目录' : '目录'}
                </Button>
              ) : null}
              <Button size="small" icon={<CopyOutlined />} onClick={() => copyDoc(detail)}>
                复制正文
              </Button>
              <Button size="small" icon={<FileTextOutlined />} onClick={() => api.notesOpenFile(detail.fullPath)}>
                打开源文件
              </Button>
            </div>
          ) : null
        }
      >
        {detail ? (
          <div className="kb-detail">
            {tocOpen && detail.sections.length ? (
              <nav className="kb-toc" id="kb-toc-panel" aria-label="章节目录">
                <div className="kb-toc-head">目录 · {detail.sections.length} 章</div>
                {detail.sections.map((s: any, i: number) => (
                  <div key={i} className="kb-toc-group">
                    <div
                      className={'kb-toc-item' + (activeSection === `s${i}` ? ' active' : '')}
                      role="button"
                      tabIndex={0}
                      aria-pressed={activeSection === `s${i}`}
                      aria-label={`跳到章节：${s.title}`}
                      onClick={() => setActiveSection(`s${i}`)}
                      onKeyDown={(e) => activateOnEnterSpace(e, () => setActiveSection(`s${i}`))}
                    >
                      {s.title}
                    </div>
                    {s.children.length ? (
                      <div className="kb-toc-children">
                        {s.children.map((c: any, j: number) => (
                          <div
                            key={j}
                            className={'kb-toc-sub' + (activeSection === `s${i}-${j}` ? ' active' : '')}
                            role="button"
                            tabIndex={0}
                            aria-pressed={activeSection === `s${i}-${j}`}
                            aria-label={`跳到小节：${c.title}`}
                            onClick={() => setActiveSection(`s${i}-${j}`)}
                            onKeyDown={(e) => activateOnEnterSpace(e, () => setActiveSection(`s${i}-${j}`))}
                          >
                            {c.title}
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ))}
              </nav>
            ) : null}
            <div className="kb-detail-meta">
              <div>
                <span className="muted">文件</span>
                <a onClick={() => api.notesOpenFile(detail.fullPath)}>{detail.relPath}</a>
              </div>
              <div>
                <span className="muted">篇幅</span>
                <span>
                  {fmtChars(detail.chars)} · {detail.lines} 行 · {detail.sections.length} 个章节
                </span>
              </div>
            </div>

            {detail.sections.length ? (
              <div className="kb-readall">
                <Button
                  size="small"
                  type={activeSection === '' ? 'primary' : 'default'}
                  icon={activeSection === '' ? <CompressOutlined /> : <ReadOutlined />}
                  onClick={() => setActiveSection(activeSection === '' ? 's0' : '')}
                >
                  {activeSection === '' ? '折叠全文' : '阅读全文'}
                </Button>
                <span className="muted" style={{ fontSize: 12 }}>
                  {activeSection === ''
                    ? `正在显示全部 ${detail.sections.length} 章`
                    : '当前只显示一章，点这里展开全文'}
                </span>
              </div>
            ) : null}

            <div className="kb-content">
              {detail.sections.length ? (
                detail.sections.map((s: any, i: number) => {
                  const show = activeSection === '' || activeSection === `s${i}` || activeSection.startsWith(`s${i}-`);
                  if (!show) return null;
                  return (
                    <section className="kb-section" key={i}>
                      <h3>{s.title}</h3>
                      {s.text ? renderSection(s) : null}
                      {s.children.map((c: any, j: number) => {
                        const showSub =
                          activeSection === '' || activeSection === `s${i}` || activeSection === `s${i}-${j}`;
                        if (!showSub) return null;
                        return (
                          <div className="kb-subsection" key={j}>
                            <h4>{c.title}</h4>
                            {c.text ? renderSection(c) : null}
                          </div>
                        );
                      })}
                    </section>
                  );
                })
              ) : (
                <div className="kb-md" dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(marked.parse(detail.body) as string) }} />
              )}
            </div>
          </div>
        ) : null}
      </Drawer>

      <Modal
        open={importOpen}
        title="导入 markdown 到笔记目录"
        onCancel={() => setImportOpen(false)}
        onOk={doImport}
        okText={`移动 ${importItems.length} 个文件`}
        cancelText="取消"
        confirmLoading={importing}
        width={DIALOG_W.md}
        maskClosable={false}
      >
        <Alert
          type="warning"
          showIcon
          icon={<WarningOutlined />}
          style={{ marginBottom: 12 }}
          message="这些文件会被移动到笔记目录，原位置不再保留"
          description={
            <div style={{ fontSize: 12.5 }}>
              目标目录：<span className="mono">{importRoot || '未配置'}</span>
            </div>
          }
        />

        <div className="import-list">
          {importItems.map((it, i) => (
            <div className="import-row" key={i}>
              <span className="import-name mono">{it.name}</span>
              {it.samePlace ? (
                <Tag color="default">已在目录里</Tag>
              ) : it.conflict ? (
                <Tag color="gold">同名冲突</Tag>
              ) : (
                <Tag color="green">新增</Tag>
              )}
            </div>
          ))}
        </div>

        {conflictCount ? (
          <div style={{ marginTop: 14 }}>
            <div className="kv-label">有 {conflictCount} 个同名文件，怎么处理？</div>
            <Radio.Group value={conflictMode} onChange={(e) => setConflictMode(e.target.value)}>
              <Radio value="rename">重命名（加 -1 后缀）</Radio>
              <Radio value="skip">跳过</Radio>
              <Radio value="overwrite">覆盖</Radio>
            </Radio.Group>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
