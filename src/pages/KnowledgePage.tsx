import React, { useEffect, useMemo, useState } from 'react';
import { Table, Input, Button, Tag, Drawer, Segmented, Tooltip, Alert } from 'antd';
import {
  ReloadOutlined,
  SearchOutlined,
  FolderOpenOutlined,
  FileTextOutlined,
  FolderOutlined,
  CopyOutlined,
  BookOutlined,
  UnorderedListOutlined,
  ReadOutlined,
  CompressOutlined,
  WarningOutlined
} from '@ant-design/icons';
import api from '../api';
import { toast } from '../msg';
import StateEmpty from '../components/states/StateEmpty';
// markdown 渲染：自研解析器（shared/markdown.js）+ 纯 React 渲染，不再产 HTML 字符串
import Markdown from '../components/Markdown';

/**
 * 可点击容器的键盘通道（Enter / Space 等同点击），和 Sidebar / CasePage / NotesPage 同一套配方。
 *
 * 不换 `<button>` 的原因：`.tag-item` / `.kb-toc-item` / `.kb-toc-sub` 只按 div 写过样式
 * （没有按钮复位，styles.css 也不归本文件改）。换 button 会多出浏览器默认灰底 + 边框，
 * 行内复位又会盖掉 `:hover` / `.active` 的背景 —— 行内永远赢过类。先补键盘通道最稳。
 */
function activateOnEnterSpace(e: React.KeyboardEvent, run: () => void) {
  if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
    // Space 不 preventDefault 会顺手滚一格侧栏，像是「点了但没选中」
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

export default function KnowledgePage() {
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [keyword, setKeyword] = useState('');
  const [dirFilter, setDirFilter] = useState('');
  const [sortKey, setSortKey] = useState('updated_desc');
  const [detail, setDetail] = useState<any>(null);
  const [activeSection, setActiveSection] = useState('');
  /** 抽屉里那块内联目录开不开（原来是 hover 浮层，见 extra 里的注释） */
  const [tocOpen, setTocOpen] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const res = await api.kbScan();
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

  const docs = (data && data.docs) || [];

  const dirs = useMemo(() => {
    const map = new Map<string, number>();
    for (const d of docs) {
      const key = d.dir || '（根目录）';
      map.set(key, (map.get(key) || 0) + 1);
    }
    return Array.from(map.entries()).sort((a, b) => b[1] - a[1]);
  }, [docs]);

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    let rows = docs;
    if (dirFilter) rows = rows.filter((d) => (d.dir || '（根目录）') === dirFilter);
    if (kw) {
      rows = rows.filter((d) => {
        const hay = [d.title, d.name, d.body, d.meta.updatedAt, (d.meta.tags || []).join(' ')]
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
  }, [docs, keyword, dirFilter, sortKey]);

  const openDoc = (d: any) => {
    setDetail(d);
    // 默认显示第一章，不展开全文
    setActiveSection(d.sections && d.sections.length ? 's0' : '');
    setTocOpen(false); // 换一份文档，目录回到收起状态
  };

  const copyDoc = async (d: any) => {
    await api.copy(d.body);
    toast('已复制正文');
  };

  const columns: any[] = [
    {
      title: '文档',
      dataIndex: 'title',
      width: '46%',
      render: (_: any, d: any) => (
        <div className="kb-title-cell">
          <div className="kb-title-line">
            <BookOutlined style={{ color: 'var(--primary)', fontSize: 13 }} />
            <span className="kb-title">{d.title}</span>
          </div>
          <div className="kb-title-meta">
            {d.meta.updatedAt ? <Tag className="kb-tag">更新 {d.meta.updatedAt}</Tag> : null}
            {(d.meta.tags || []).map((t: string) => (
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
      render: (_: any, d: any) => {
        if (!d.sections.length) return <span className="muted">—</span>;
        return (
          <div className="kb-sections-cell">
            <span className="kb-section-count">{d.sections.length} 个章节</span>
            <span className="kb-section-first muted" title={d.sections[0].title}>
              {d.sections[0].title}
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
      width: '4%',
      render: (_: any, d: any) => (
        <div className="row-actions" onClick={(e) => e.stopPropagation()}>
          <Tooltip title="打开源文件">
            {/* 图标按钮必须有中文 aria-label：Tooltip 的 title 读屏读不到 */}
            <Button
              type="text"
              size="small"
              icon={<FileTextOutlined />}
              aria-label={'在编辑器里打开「' + (d.title || d.name || d.fullPath) + '」'}
              onClick={() => api.kbOpenFile(d.fullPath)}
            />
          </Tooltip>
        </div>
      )
    }
  ];

  // 详情里渲染 markdown（按章节切）
  const renderSection = (s: any) => <Markdown className="kb-md" text={s.text || ''} />;

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">知识库</h1>
          <div className="page-desc">
            只读索引业务规则文档（{data && data.root ? data.root : '未配置目录'}），不修改任何文件
          </div>
        </div>
        <div className="page-head-right">
          <Button icon={<FolderOpenOutlined />} onClick={() => api.kbReveal(data && data.root)}>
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
            aria-label={`全部目录，共 ${docs.length} 篇`}
            onClick={() => setDirFilter('')}
            onKeyDown={(e) => activateOnEnterSpace(e, () => setDirFilter(''))}
          >
            <span className="tag-dot" />
            <span className="tag-name">全部</span>
            <span className="tag-count">{docs.length}</span>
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
          {!dirs.length && !loading ? <div className="tag-empty">没有找到文档</div> : null}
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
                {filtered.length} / {docs.length} 篇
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
              截断必须如实说（和集合页「显示 X / 共 N 条，没搜到不代表库里没有」一个语气）：
              主进程扫描有深度 / 文件数 / 单文件大小上限，超出那部分根本没读进来。
              不说清，用户会以为「库里就这么多」，然后再把同一份规则文档写一遍。
            */}
            {data && data.truncated ? (
              /* 复用 `.panel-slot-error` 的左右留白（就地错误条那条），不新造类：panel 本身没内边距，
                 裸放 Alert 会贴到边框上 */
              <div className="panel-slot-error">
                <Alert
                  type="warning"
                  showIcon
                  icon={<WarningOutlined />}
                  message={`只索引了前 ${docs.length} 篇文档，结果可能不全`}
                  description={
                    <div style={{ fontSize: 12.5 }}>
                      {(data.reasons || []).join('；') || '达到扫描上限'}。
                      要看全：把目录拆小一点，或先挪走那批超大 / 用不上的文档再点「重新扫描」。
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
                    object="知识库文档"
                    desc="到「设置 → 目录配置 → 知识库」里改成你的目录，改完点「重新扫描」"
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
                    object="markdown 文档"
                    desc="把业务规则文档放到这个目录下，或点右上角「重新扫描」"
                    action={{ label: '重新扫描', onClick: load }}
                    secondary={{ label: '打开目录', onClick: () => api.kbReveal(data && data.root) }}
                  />
                )
              }}
              onRow={(d: any) => ({ onClick: () => openDoc(d), style: { cursor: 'pointer' } })}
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
                 * 目录按钮只开关抽屉里那块内联目录。
                 *
                 * 原来是 hover 触发的 Dropdown 浮层，纯键盘用户走不通：浮层默认挂 document.body，
                 * Drawer 的焦点陷阱会把 Tab 拦在抽屉里（实测只在「目录 / 复制正文 / 打开源文件 /
                 * 阅读全文 / 关闭」之间打转）；塞进抽屉内部也不行，陷阱不认这些节点（Tab 卡在原地）。
                 * 改成内联目录，复用 styles.css 里现成的 `.kb-toc`，和正文在同一个 Tab 顺序里。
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
              <Button size="small" icon={<FileTextOutlined />} onClick={() => api.kbOpenFile(detail.fullPath)}>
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
                <a onClick={() => api.kbOpenFile(detail.fullPath)}>{detail.relPath}</a>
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
                  // activeSection === '' → 显示全文；否则只显示选中的那一章
                  const show = activeSection === '' || activeSection === `s${i}` || activeSection.startsWith(`s${i}-`);
                  if (!show) return null;
                  return (
                    <section className="kb-section" key={i}>
                      <h3>{s.title}</h3>
                      {s.text ? renderSection(s) : null}
                      {s.children.map((c: any, j: number) => {
                        // 阅读全文 / 选中父章节 → 显示全部子章节；选中某个子章节 → 只显示那一个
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
                <Markdown className="kb-md" text={detail.body} />
              )}
            </div>
          </div>
        ) : null}
      </Drawer>
    </div>
  );
}
