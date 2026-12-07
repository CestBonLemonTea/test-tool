import React, { useRef, useState } from 'react';
import { Tooltip } from 'antd';

/**
 * 「放不下才提示」的悬停气泡（v0.76.4）。
 *
 * 背景：用户要求「网站管理列表那种 hover 气泡，其他列表也加上」
 * （页面元素、SQL 片段……）。那些表格的单元格本来就是 `text-overflow: ellipsis`，
 * 但只有浏览器原生 `title` —— 又慢又没样式、多行文本还看不全。
 *
 * 为什么不无脑给每个格子套 Tooltip：
 *   表格里绝大多数值是短的（几字的状态、几十字符的地址），
 *   鼠标扫过整张表会一路弹气泡，反而挡视线。所以这里在 mouseenter 时
 *   量一次 scrollWidth / clientWidth，**真的被截断了才弹**。
 *
 * 为什么不用 antd 的 `open` + 条件渲染两套写法：
 *   受控 open 才能做到「量完再决定」，非受控会先弹再收，闪一下。
 *   受控后 antd 不再自己开关，所以 mouseleave 必须自己关（onLeave）。
 *
 * 注意：要能判断截断，传进来的 className 必须带 `overflow: hidden`
 * （本项目是 `.ellipsis` / `.t`），否则 scrollWidth 永远等于 clientWidth。
 */
type Props = {
  /** 提示里显示的完整文本 */
  text?: string;
  /** 单元格自身的 class（通常带 .ellipsis） */
  className?: string;
  /** 气泡最大宽度，默认 460px（够放一条完整 SQL，又不至于横穿屏幕） */
  maxWidth?: number;
  children?: React.ReactNode;
};

export function OverflowTip({ text, className, maxWidth = 460, children }: Props) {
  const boxRef = useRef<HTMLSpanElement | null>(null);
  const [open, setOpen] = useState(false);
  const body = text == null ? '' : String(text);

  const onEnter = () => {
    const el = boxRef.current;
    if (!el || !body) return;
    // +1 容忍亚像素取整误差，不然贴着边缘的短文本会误判成截断
    if (el.scrollWidth > el.clientWidth + 1) setOpen(true);
  };
  const onLeave = () => setOpen(false);

  return (
    <Tooltip
      open={open}
      title={<span style={{ whiteSpace: 'pre-line', wordBreak: 'break-word' }}>{body}</span>}
      overlayStyle={{ maxWidth }}
    >
      <span ref={boxRef} className={className} onMouseEnter={onEnter} onMouseLeave={onLeave}>
        {children == null ? body : children}
      </span>
    </Tooltip>
  );
}

export default OverflowTip;
