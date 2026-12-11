import { useMemo } from 'react';
import { parseMarkdown } from '../../shared/markdown';

/**
 * markdown → React 元素（自研解析器 + 纯 JSX 渲染）。
 *
 * ============================================================
 * 这里为什么不需要任何「直接塞 HTML」的逃生口
 * ============================================================
 * 原来三个页面（知识库 / 测试笔记 / 记录详情）是
 * `marked.parse → DOMPurify.sanitize → 把 HTML 字符串塞进 div 的 innerHTML`：
 * 只要中间那一环被绕过（新加一处忘了消毒 / 有人改了 options），
 * 正文里的 `<img src=x onerror=...>` 就能拿到注入权，而这个窗口握着 window.api。
 *
 * 现在把「生成 HTML 字符串」这一步整个去掉：shared/markdown.js 只产出树，
 * 这里把树逐个映射成 React 元素，所有文本都通过 children 进去 ——
 * React 按文本节点转义，`<script>alert(1)</script>` 只会**显示**成这串字符。
 * 链接更是在解析阶段就过了协议白名单（只有 http/https/mailto 才是 <a>），
 * 所以 DOMPurify 在这个链路上已经没有需要它做的事了。
 * scripts/test-md-render.cjs 里有一条断言盯着本文件：这个文件名下不许出现那个逃生口。
 *
 * ============================================================
 * 容器 class 为什么是参数
 * ============================================================
 * 三个页面的外层 div 各自有样式：知识库 / 笔记是 `.kb-md`（styles.css:2711 起），
 * 详情抽屉是 `.markdown-body`（styles.css:1155 起）。
 * 类名一换样式就塌（表格没边线、代码块没底色），
 * 所以这里不自己发明类名，交给调用方按原样传进来，默认 `.kb-md`。
 *
 * 另外保留了原来那处 useMemo（原 MarkdownBlock 的 F12 结论）：
 * 字节数一样的 text 不重新解析 —— 详情抽屉里父级任何一次 setState
 * （展开密码 / 每 2.5s 轮询）都会重渲染，几千字的正文不该每次重解析一遍。
 */

/** 表格对齐 → 行内样式（用行内样式而不是新类名：对齐有 4 种，写死成类名会让 styles.css 多 4 条规则） */
function alignStyle(align: string | null | undefined) {
  return align === 'center' || align === 'right' || align === 'left' ? { textAlign: align } : undefined;
}

/** 行内节点 → React 节点（text 走字符串 children，React 自己转义） */
function inlineNodes(nodes: any[], keyPrefix: string): any {
  return (nodes || []).map((n: any, i: number) => {
    const key = keyPrefix + '.' + i;
    switch (n && n.type) {
      case 'text':
        return n.value;
      case 'br':
        return <br key={key} />;
      case 'code':
        return <code key={key}>{n.value}</code>;
      case 'strong':
        return <strong key={key}>{inlineNodes(n.children, key)}</strong>;
      case 'em':
        return <em key={key}>{inlineNodes(n.children, key)}</em>;
      case 'del':
        return <del key={key}>{inlineNodes(n.children, key)}</del>;
      case 'link':
        // rel 一起给：这类链接会被主进程转给系统浏览器（electron/main.js 的 will-navigate），
        // 带上 noopener/noreferrer 保证新窗口拿不到 window.opener
        return (
          <a key={key} href={n.href} rel="noreferrer noopener">
            {inlineNodes(n.children, key)}
          </a>
        );
      default:
        return null;
    }
  });
}

/** 块级节点 → React 节点 */
function blockNodes(blocks: any[], keyPrefix: string): any {
  return (blocks || []).map((b: any, i: number) => {
    const key = keyPrefix + '.' + i;
    switch (b && b.type) {
      case 'heading': {
        // # → h1 … ###### → h6（marked 的口径一致；h1/h2/h3 在 .markdown-body 里有专门字号）
        const Tag = ('h' + b.level) as any;
        return <Tag key={key}>{inlineNodes(b.children, key)}</Tag>;
      }
      case 'paragraph':
        return <p key={key}>{inlineNodes(b.children, key)}</p>;
      case 'code':
        // class 用 language-xxx：和 marked 生成的完全一致，styles.css 的 pre code 规则不用改
        return (
          <pre key={key}>
            <code className={b.lang ? 'language-' + b.lang : undefined}>{b.code}</code>
          </pre>
        );
      case 'list': {
        const Tag = (b.ordered ? 'ol' : 'ul') as any;
        // start 只在「不是从 1 开始」时才写，否则会多一个 start="1" 属性
        const startProps = b.ordered && b.start !== 1 ? { start: b.start } : {};
        return (
          <Tag key={key} {...startProps}>
            {(b.items || []).map((item: any, k: number) => (
              <li key={key + '.' + k}>
                {inlineNodes(item.inlines, key + '.' + k)}
                {/* 嵌套列表（以及列表项里更深的段落）作为 li 的子块，和 marked 的结构一致 */}
                {item.children && item.children.length ? blockNodes(item.children, key + '.' + k) : null}
              </li>
            ))}
          </Tag>
        );
      }
      case 'table':
        // md-table：显式标记「这是 markdown 内容表格」——
        // 它不该挂 .jmx-table（那套是应用自己的数据表：只有下边框 + 行悬停，
        // 而 styles.css 里 .jmx-table 写在 .markdown-body th/td 之后，挂上去会把
        // 详情抽屉里 markdown 表格的 1px 全边框盖成只剩底线）。
        // scripts/test-table-hover.cjs 认 md-table 这个白名单。
        return (
          <table key={key} className="md-table">
            <thead>
              <tr>
                {(b.header || []).map((cell: any[], k: number) => (
                  <th key={key + '.h' + k} style={alignStyle(b.align && b.align[k])}>
                    {inlineNodes(cell, key + '.h' + k)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {(b.rows || []).map((row: any[], r: number) => (
                <tr key={key + '.r' + r}>
                  {row.map((cell: any[], c: number) => (
                    <td key={key + '.r' + r + '.' + c} style={alignStyle(b.align && b.align[c])}>
                      {inlineNodes(cell, key + '.r' + r + '.' + c)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        );
      case 'blockquote':
        return <blockquote key={key}>{blockNodes(b.children, key)}</blockquote>;
      case 'hr':
        return <hr key={key} />;
      default:
        return null;
    }
  });
}

/**
 * @param text      markdown 原文（null / undefined / 数字都行，解析器不抛）
 * @param className 外层容器的类名，必须用调用方原来的那个（.kb-md / .markdown-body）
 */
export default function Markdown({ text, className }: { text?: any; className?: string }) {
  const blocks = useMemo(() => parseMarkdown(text).blocks, [text]);
  return <div className={className || 'kb-md'}>{blockNodes(blocks, 'b')}</div>;
}
