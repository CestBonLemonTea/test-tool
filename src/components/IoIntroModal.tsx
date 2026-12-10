import React from 'react';
import { Modal } from 'antd';
import { DIALOG_W } from '../dialogWidth';

/**
 * 导入 / 下载模板 / 导出 的「点击之后」说明弹窗（v0.81.3）。
 *
 * 为什么要有它：这三件事的实现细节（只认 json、别名跨环境复用、档名带集合名和日期、
 * 导出不含密码…）原来全写在「⋯」菜单项里，一个下拉被撑得比表格还宽，
 * 而真正需要这些信息的那一刻是**点下去之后**。所以：
 *   · 菜单里只留一句话（≤12 字，见 headerActionText.ts）；
 *   · 细节搬到这里 —— 第一屏就是「这次会发生什么」。
 *
 * 说明正文由调用方（集合页）提供：它才知道集合名和条数，这里只管壳。
 */
export type IoIntroKind = 'import' | 'template' | 'export' | '';

const TITLE: Record<string, string> = {
  import: '导入备份',
  template: '下载导入模板',
  export: '导出记录'
};

const CONFIRM: Record<string, string> = {
  import: '选择文件…',
  template: '保存模板…',
  export: '开始导出'
};

export default function IoIntroModal({
  kind,
  busy,
  onConfirm,
  onCancel,
  children
}: {
  kind: IoIntroKind;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  children?: React.ReactNode;
}) {
  return (
    <Modal
      open={!!kind}
      title={TITLE[kind as string] || ''}
      width={DIALOG_W.sm}
      okText={CONFIRM[kind as string] || '继续'}
      cancelText="取消"
      confirmLoading={!!busy}
      onOk={onConfirm}
      onCancel={onCancel}
      destroyOnClose
    >
      <div className="io-intro">{children}</div>
    </Modal>
  );
}
