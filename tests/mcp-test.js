'use strict';
// MCP Server 协议级测试：通过 stdio 完成握手并调用全部工具，验证进度文件写入。
// 使用独立临时目录，与真实任务数据隔离。
// 运行：node tests/mcp-test.js
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const ROOT = path.resolve(__dirname, '..');
const TASKS_DIR = path.join(__dirname, '.tmp-mcp');
fs.rmSync(TASKS_DIR, { recursive: true, force: true });

const proc = spawn(process.execPath, [path.join(ROOT, 'mcp', 'server.js')], {
  cwd: ROOT,
  env: { ...process.env, AP_TASKS_DIR: TASKS_DIR },
  stdio: ['pipe', 'pipe', 'inherit'],
});

let nextId = 1;
const pending = new Map();

const rl = readline.createInterface({ input: proc.stdout });
rl.on('line', (l) => {
  let msg;
  try {
    msg = JSON.parse(l);
  } catch {
    return;
  }
  if (msg.id !== undefined && pending.has(msg.id)) {
    const resolve = pending.get(msg.id);
    pending.delete(msg.id);
    resolve(msg);
  }
});

function request(method, params) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, (msg) => {
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

function notify(method, params) {
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || '断言失败');
}

function readFile(taskId) {
  return JSON.parse(fs.readFileSync(path.join(TASKS_DIR, `${taskId}.json`), 'utf8'));
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  PASS  ${name}`);
  } catch (e) {
    results.push({ name, ok: false, note: e.message });
    console.log(`  FAIL  ${name} -> ${e.message}`);
  }
}

async function main() {
  console.log('AgentPulse MCP Server 协议测试\n');

  await test('initialize 握手（协议 2025-06-18）', async () => {
    const r = await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'mcp-test', version: '0.0.1' },
    });
    assert(r.protocolVersion === '2025-06-18', '协议版本协商错误');
    assert(r.serverInfo && r.serverInfo.name === 'agentpulse', 'serverInfo 错误');
    assert(r.capabilities && r.capabilities.tools, '工具能力未声明');
    notify('notifications/initialized', {});
  });

  await test('tools/list 返回 4 个工具', async () => {
    const r = await request('tools/list', {});
    const names = r.tools.map((t) => t.name).sort();
    assert(
      JSON.stringify(names) === JSON.stringify(['finish_task', 'report_blocked', 'start_task', 'update_progress']),
      `工具列表错误: ${names.join(',')}`,
    );
  });

  await test('start_task 创建登记文件（planning 0/5）', async () => {
    const r = await request('tools/call', {
      name: 'start_task',
      arguments: { task_id: 'mcp-001', task_name: 'MCP 协议测试任务', total_steps: 5, agent_id: 'mcp-test', platform: 'Qoder' },
    });
    assert(r.content && r.content[0].type === 'text', '返回格式错误');
    const f = readFile('mcp-001');
    assert(f.status === 'planning' && f.completed_steps === 0 && f.total_steps === 5 && f.task_name === 'MCP 协议测试任务', '登记文件内容错误');
  });

  await test('update_progress 更新进度（working 2/5）', async () => {
    await request('tools/call', {
      name: 'update_progress',
      arguments: { task_id: 'mcp-001', status: 'working', completed_steps: 2, step: '子任务二' },
    });
    const f = readFile('mcp-001');
    assert(f.status === 'working' && f.completed_steps === 2 && f.step === '子任务二', '进度更新错误');
    assert(f.updated_at !== undefined && !Number.isNaN(new Date(f.updated_at).getTime()), 'updated_at 未刷新');
  });

  await test('report_blocked 标记受阻并保留进度', async () => {
    await request('tools/call', {
      name: 'report_blocked',
      arguments: { task_id: 'mcp-001', message: '缺少测试数据' },
    });
    const f = readFile('mcp-001');
    assert(f.status === 'blocked' && f.completed_steps === 2 && f.message === '缺少测试数据', 'blocked 状态错误');
  });

  await test('update_progress 恢复 working（3/5）', async () => {
    await request('tools/call', {
      name: 'update_progress',
      arguments: { task_id: 'mcp-001', status: 'working', completed_steps: 3 },
    });
    const f = readFile('mcp-001');
    assert(f.status === 'working' && f.completed_steps === 3, '恢复更新错误');
  });

  await test('finish_task completed 自动补全 completed_steps', async () => {
    await request('tools/call', {
      name: 'finish_task',
      arguments: { task_id: 'mcp-001' },
    });
    const f = readFile('mcp-001');
    assert(f.status === 'completed' && f.completed_steps === 5, `结束状态错误: ${f.status} ${f.completed_steps}`);
  });

  await test('finish_task failed 状态', async () => {
    await request('tools/call', {
      name: 'start_task',
      arguments: { task_id: 'mcp-002' },
    });
    await request('tools/call', {
      name: 'finish_task',
      arguments: { task_id: 'mcp-002', status: 'failed', message: '环境问题' },
    });
    const f = readFile('mcp-002');
    assert(f.status === 'failed' && f.message === '环境问题', 'failed 状态错误');
  });

  await test('对不存在的任务调用 update_progress 返回错误', async () => {
    let threw = false;
    try {
      await request('tools/call', { name: 'update_progress', arguments: { task_id: 'ghost-01' } });
    } catch {
      threw = true;
    }
    assert(threw, '应返回错误');
  });

  await test('重复 start_task（已完成任务）被拒绝', async () => {
    let threw = false;
    try {
      await request('tools/call', { name: 'start_task', arguments: { task_id: 'mcp-001' } });
    } catch {
      threw = true;
    }
    assert(threw, '应拒绝重复登记');
  });

  await test('数值钳制：completed_steps 不超过 total_steps', async () => {
    await request('tools/call', {
      name: 'start_task',
      arguments: { task_id: 'mcp-003', total_steps: 3 },
    });
    await request('tools/call', {
      name: 'update_progress',
      arguments: { task_id: 'mcp-003', completed_steps: 99 },
    });
    const f = readFile('mcp-003');
    assert(f.completed_steps === 3, `应钳制为 3，实际 ${f.completed_steps}`);
  });

  await test('ping 请求', async () => {
    const r = await request('ping', {});
    assert(r !== undefined, 'ping 无响应');
  });

  console.log(`\n结果: ${results.filter((r) => r.ok).length}/${results.length} 通过`);
  for (const r of results) {
    console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : ' — ' + r.note}`);
  }
  proc.kill();
  fs.rmSync(TASKS_DIR, { recursive: true, force: true });
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}

main().catch((e) => {
  console.error('测试异常:', e);
  proc.kill();
  fs.rmSync(TASKS_DIR, { recursive: true, force: true });
  process.exit(1);
});
