'use strict';
// AgentPulse MCP Server（stdio 传输）：让支持 MCP 的 AI 助手通过工具调用上报进度。
// 与文件通道共用同一进度协议：工具调用最终写入 <监听目录>/<task_id>.json，
// 面板无需任何改动即可显示。零第三方依赖，仅使用 Node.js 标准库。
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const SERVER_NAME = 'agentpulse';
const SERVER_VERSION = '0.1.0';
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL = '2024-11-05';

const TASKS_DIR = path.resolve(process.env.AP_TASKS_DIR || path.join(__dirname, '..', 'data', 'tasks'));
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const STATUSES = ['planning', 'working', 'testing', 'waiting', 'blocked', 'completed', 'failed', 'unknown'];

function log(...args) {
  process.stderr.write('[agentpulse-mcp] ' + args.join(' ') + '\n');
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function err(req, code, message) {
  send({ jsonrpc: '2.0', id: req.id, error: { code, message } });
}

function taskFile(taskId) {
  return path.join(TASKS_DIR, `${taskId}.json`);
}

function nowIso() {
  return new Date().toISOString();
}

function readTask(taskId) {
  try {
    const raw = JSON.parse(fs.readFileSync(taskFile(taskId), 'utf8'));
    return raw && typeof raw === 'object' ? raw : null;
  } catch {
    return null;
  }
}

function writeTask(taskId, data) {
  fs.mkdirSync(TASKS_DIR, { recursive: true });
  fs.writeFileSync(taskFile(taskId), JSON.stringify(data, null, 2) + '\n');
}

function requireTaskId(args) {
  const id = typeof args.task_id === 'string' ? args.task_id.trim() : '';
  if (!TASK_ID_RE.test(id)) {
    throw new Error('task_id 必填且格式合法（字母数字与 . _ -，最长 128）');
  }
  return id;
}

function str(v, limit) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s ? s.slice(0, limit) : null;
}

function int(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

const TOOLS = [
  {
    name: 'start_task',
    description: '在 AgentPulse 监控面板登记一个新任务（写入进度文件，状态为 planning）。开始执行任务前调用一次。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: '任务唯一标识（字母数字与 . _ -，最长 128）' },
        task_name: { type: 'string', description: '任务名（可选）' },
        total_steps: { type: 'integer', description: '总子任务数（可选，不确定可省略）' },
        agent_id: { type: 'string', description: 'AI 标识（可选，默认 qoder-01）' },
        platform: { type: 'string', description: '平台名（可选，默认 Qoder）' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'update_progress',
    description: '更新任务进度：每完成一个子任务后立即调用。completed_steps 为已完成的子任务总数（不超过 total_steps）。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        status: { type: 'string', enum: STATUSES, description: '任务状态（可选，默认保持当前状态）' },
        completed_steps: { type: 'integer', description: '已完成子任务总数' },
        total_steps: { type: 'integer', description: '总子任务数（可选，可更新）' },
        step: { type: 'string', description: '当前子任务名（可选，不超过 200 字）' },
        message: { type: 'string', description: '附加说明（可选，不超过 500 字）' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'report_blocked',
    description: '报告任务受阻：遇到无法自行解决的阻碍、需要人工介入时调用，任务状态设为 blocked。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        message: { type: 'string', description: '受阻原因（可选，建议填写）' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'finish_task',
    description: '结束任务：全部完成后调用（状态 completed）；任务失败时传 status 为 failed。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        status: { type: 'string', enum: ['completed', 'failed'], description: 'completed（默认）或 failed' },
        message: { type: 'string', description: '结束说明（可选）' },
      },
      required: ['task_id'],
    },
  },
];

function callTool(name, args) {
  switch (name) {
    case 'start_task': {
      const id = requireTaskId(args);
      const existing = readTask(id);
      if (existing && existing.status && existing.status !== 'planning') {
        throw new Error(`任务 ${id} 已存在（状态 ${existing.status}），请勿重复 start_task`);
      }
      writeTask(id, {
        protocol_version: '1.0',
        agent_id: str(args.agent_id, 64) || (existing && existing.agent_id) || 'qoder-01',
        task_id: id,
        platform: str(args.platform, 64) || (existing && existing.platform) || 'Qoder',
        status: 'planning',
        total_steps: int(args.total_steps),
        completed_steps: 0,
        task_name: str(args.task_name, 200) || (existing && existing.task_name) || null,
        updated_at: nowIso(),
      });
      return `任务 ${id} 已登记：planning，0/${int(args.total_steps) || '?'} 个子任务`;
    }
    case 'update_progress': {
      const id = requireTaskId(args);
      const existing = readTask(id);
      if (!existing) throw new Error(`任务 ${id} 不存在，请先调用 start_task`);
      const total = args.total_steps !== undefined ? int(args.total_steps) : int(existing.total_steps);
      let done = args.completed_steps !== undefined ? int(args.completed_steps) : int(existing.completed_steps);
      if (total > 0 && done > total) done = total;
      const status = typeof args.status === 'string' && STATUSES.includes(args.status)
        ? args.status
        : (existing.status || 'working');
      const next = {
        ...existing,
        protocol_version: existing.protocol_version || '1.0',
        task_id: id,
        status,
        total_steps: total,
        completed_steps: done,
        updated_at: nowIso(),
      };
      if (args.step !== undefined) next.step = str(args.step, 200);
      if (args.message !== undefined) next.message = str(args.message, 500);
      writeTask(id, next);
      return `任务 ${id} 已更新：${status}，${done}/${total || '?'} 个子任务`;
    }
    case 'report_blocked': {
      const id = requireTaskId(args);
      const existing = readTask(id);
      if (!existing) throw new Error(`任务 ${id} 不存在，请先调用 start_task`);
      const next = { ...existing, status: 'blocked', updated_at: nowIso() };
      if (args.message !== undefined) next.message = str(args.message, 500);
      writeTask(id, next);
      return `任务 ${id} 已标记为 blocked`;
    }
    case 'finish_task': {
      const id = requireTaskId(args);
      const existing = readTask(id);
      if (!existing) throw new Error(`任务 ${id} 不存在，请先调用 start_task`);
      const status = args.status === 'failed' ? 'failed' : 'completed';
      const next = { ...existing, status, updated_at: nowIso() };
      if (status === 'completed' && int(next.total_steps) > 0) {
        next.completed_steps = int(next.total_steps);
      }
      if (args.message !== undefined) next.message = str(args.message, 500);
      writeTask(id, next);
      return `任务 ${id} 已结束：${status}`;
    }
    default:
      throw new Error(`未知工具: ${name}`);
  }
}

function handle(req) {
  if (!req || typeof req !== 'object' || req.jsonrpc !== '2.0') return;
  if (req.method === 'initialize') {
    const requested = req.params && req.params.protocolVersion;
    const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : DEFAULT_PROTOCOL;
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions: 'AgentPulse 进度上报工具：start_task / update_progress / report_blocked / finish_task',
      },
    });
    return;
  }
  if (req.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: req.id, result: { tools: TOOLS } });
    return;
  }
  if (req.method === 'tools/call') {
    const { name, arguments: args } = req.params || {};
    try {
      const text = callTool(name, args || {});
      send({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text }] } });
    } catch (e) {
      err(req, -32000, e.message);
    }
    return;
  }
  if (req.method === 'ping') {
    send({ jsonrpc: '2.0', id: req.id, result: {} });
    return;
  }
  // 其他请求返回空结果，通知一律忽略
  if (req.id !== undefined && !String(req.method).startsWith('notifications/')) {
    send({ jsonrpc: '2.0', id: req.id, result: {} });
  }
}

log(`MCP Server 已启动（stdio 传输），进度文件目录: ${TASKS_DIR}`);
const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  if (!line.trim()) return;
  try {
    handle(JSON.parse(line));
  } catch (e) {
    log('协议解析错误:', e.message);
  }
});
rl.on('close', () => {
  log('stdin 已关闭，退出');
  process.exit(0);
});
