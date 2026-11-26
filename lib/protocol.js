'use strict';
// 统一进度通信协议（与 AI 厂商无关）：校验并规范化进度 JSON。
// 所有字符串字段限长，数值钳制，异常状态归一，保证非法数据不会导致程序崩溃。

const STATUSES = [
  'planning', 'working', 'testing', 'waiting',
  'blocked', 'completed', 'failed', 'unknown',
];

const LIMITS = {
  task_id: 128,
  agent_id: 64,
  platform: 64,
  task_name: 200,
  step: 200,
  message: 500,
  protocol_version: 16,
};

const MAX_STEPS = 1000000;
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function invalid(reason) {
  const e = new Error(reason);
  e.code = 'INVALID_PROTOCOL';
  return e;
}

// 仅接受字符串，去首尾空白，限长；否则返回 null
function str(v, limit) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s ? s.slice(0, limit) : null;
}

function toInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

// raw: AI 写入的 JSON 对象；fallbackFilename: 文件名（用于 task_id 缺失时回退）
// 成功返回规范化任务对象；失败抛出 code=INVALID_PROTOCOL 的错误
function normalize(raw, fallbackFilename = '') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw invalid('进度数据不是 JSON 对象');
  }

  let taskId = typeof raw.task_id === 'string' ? raw.task_id.trim() : '';
  if (!taskId) {
    taskId = String(fallbackFilename).replace(/\.json$/i, '');
  }
  if (!TASK_ID_RE.test(taskId)) {
    throw invalid('task_id 缺失或格式非法（允许字母数字与 . _ -，最长 128）');
  }

  const status = str(raw.status, 32);
  if (!status) throw invalid('status 字段缺失');
  const statusKey = status.toLowerCase();
  // 未知状态值归一为 unknown，不丢弃数据
  const normalizedStatus = STATUSES.includes(statusKey) ? statusKey : 'unknown';

  let total = Math.min(toInt(raw.total_steps), MAX_STEPS);
  let done = Math.min(toInt(raw.completed_steps), MAX_STEPS);
  if (total > 0 && done > total) done = total; // 钳制，避免进度超过 100%

  let updatedAt = null;
  if (typeof raw.updated_at === 'string') {
    const d = new Date(raw.updated_at);
    if (!Number.isNaN(d.getTime())) updatedAt = d.toISOString();
  }

  return {
    protocol_version: str(raw.protocol_version, LIMITS.protocol_version),
    agent_id: str(raw.agent_id, LIMITS.agent_id),
    task_id: taskId,
    platform: str(raw.platform, LIMITS.platform),
    status: normalizedStatus,
    total_steps: total,
    completed_steps: done,
    updated_at: updatedAt,
    task_name: str(raw.task_name, LIMITS.task_name),
    step: str(raw.step, LIMITS.step),
    message: str(raw.message, LIMITS.message),
  };
}

module.exports = { STATUSES, LIMITS, normalize };
