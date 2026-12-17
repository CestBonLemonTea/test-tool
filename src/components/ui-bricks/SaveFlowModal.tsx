import React from 'react';
import { Button, Input, Modal } from 'antd';
import { DIALOG_W } from '../../dialogWidth';

/**
 * 「保存为流程」弹窗。
 *
 * 只收两样东西：流程名 + 备注。步骤 / POM 配置 / 页面都是当前拼装状态的快照，
 * 由积木区自己写进 flows 记录 —— 让用户手填 JSON 是反人类的。
 *
 * 和 ActionParamModal 一样刻意不写 hooks（状态在 BricksPanel 手里），
 * 这样测试可以直接把组件函数当纯函数调用。
 */
type Props = {
  open: boolean;
  name: string;
  note: string;
  /** 当前要保存几步（弹窗里说清楚「存的是什么」） */
  stepCount: number;
  error: string;
  /**
   * v1.8.0：create = 新建一条；update = 覆盖已载入的那条（说明和按钮文案跟着变）。
   * 不传按 create 处理，老调用方不用改。
   */
  mode?: 'create' | 'update';
  /** update 模式下要覆盖的流程名（弹窗里写清楚改的是谁） */
  targetName?: string;
  onNameChange: (v: string) => void;
  onNoteChange: (v: string) => void;
  onCancel: () => void;
  onOk: () => void;
  /** update 模式下「另存为新流程」：不改原来的那条 */
  onSaveAsNew?: () => void;
};

const LABEL: React.CSSProperties = {
  fontSize: 12,
  fontWeight: 600,
  color: '#4a5165',
  marginBottom: 3
};

export default function SaveFlowModal(props: Props) {
  const { open, name, note, stepCount, error, onNameChange, onNoteChange, onCancel, onOk } = props;
  const isUpdate = props.mode === 'update';
  const target = String(props.targetName || '').trim();
  const saveAsNew = props.onSaveAsNew;

  return (
    <Modal
      open={open}
      title="保存为流程"
      okText={isUpdate ? '更新保存' : '保存'}
      cancelText="取消"
      onOk={onOk}
      onCancel={onCancel}
      footer={
        isUpdate ? (
          <>
            <Button onClick={saveAsNew} style={{ float: 'left' }}>
              另存为新流程
            </Button>
            <Button onClick={onCancel}>取消</Button>
            <Button type="primary" onClick={onOk}>
              更新保存
            </Button>
          </>
        ) : undefined
      }
      width={DIALOG_W.sm}
    >
      <div className="muted" style={{ fontSize: 12, marginBottom: 10, lineHeight: 1.7 }}>
        {isUpdate
          ? '当前 ' +
            stepCount +
            ' 步连同页面、POM 配置会覆盖已有流程' +
            (target ? '「' + target + '」' : '') +
            '。想保留原流程就点「另存为新流程」。'
          : '把当前 ' +
            stepCount +
            ' 步连同页面、POM 配置一起存进「流程模板」，下次用工具条上的「载入流程」直接接着拼。'}
      </div>

      <div style={LABEL}>
        流程名<span style={{ color: 'var(--danger)' }}> *</span>
      </div>
      <Input
        value={name}
        placeholder="如：登录页流程-1125"
        allowClear
        onChange={(e) => onNameChange(e.target.value)}
        onPressEnter={onOk}
      />

      <div style={{ ...LABEL, marginTop: 10 }}>备注</div>
      <Input.TextArea
        value={note}
        rows={3}
        placeholder="这个流程测什么、前置条件、跑的时候要注意什么…（选填）"
        onChange={(e) => onNoteChange(e.target.value)}
      />

      {error ? (
        <div style={{ color: 'var(--danger)', fontSize: 12, marginTop: 6 }}>{error}</div>
      ) : null}
    </Modal>
  );
}
