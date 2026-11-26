'use strict';
// AgentPulse 自动化验收测试：零依赖测试套件。
// 使用独立的临时目录与端口，测试数据与真实任务数据完全隔离。
// 运行：node tests/run-tests.js
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TMP = path.join(__dirname, '.tmp');
const TASKS_DIR = path.join(TMP, 'tasks');
const HISTORY_DIR = path.join(TMP, 'history');
const PORT = 4532;
const BASE = `http://localhost:${PORT}`;

const results = [];
let serverProc = null;

function log(msg) {
  console.log(msg);
}

async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, note: `${Date.now() - t0}ms` });
    log(`  PASS  ${name}`);
  } catch (e) {
    results.push({ name, ok: false, note: e.message });
    log(`  FAIL  ${name} -> ${e.message}`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || '断言失败');
}

function writeTask(file, data) {
  const p = path.join(TASKS_DIR, file);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, typeof data === 'string' ? data : JSON.stringify(data));
}

async function api(pathname, opts = {}) {
  const res = await fetch(BASE + pathname, opts);
  return res.json();
}

async function waitFor(cond, timeoutMs = 6000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('等待超时');
}

async function startServer() {
  const errBuf = [];
  serverProc = spawn(process.execPath, [
    path.join(ROOT, 'server.js'),
    '--port', String(PORT),
    '--dir', TASKS_DIR,
    '--history', HISTORY_DIR,
    '--stale', '3',
    '--scan-interval', '400',
  ], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  serverProc.stdout.on('data', () => {});
  serverProc.stderr.on('data', (d) => errBuf.push(String(d)));
  serverProc.on('exit', (code) => {
    if (serverProc && code !== null && code !== 0) {
      log(`[server] 异常退出 code=${code}\n${errBuf.join('')}`);
    }
    serverProc = null;
  });
  await waitFor(async () => {
    try {
      const r = await api('/api/tasks');
      return r && r.ok;
    } catch {
      return false;
    }
  }, 8000);
}

function stopServer() {
  return new Promise((resolve) => {
    if (!serverProc) return resolve();
    const proc = serverProc;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(forceKill);
      resolve();
    };
    const forceKill = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* 已退出 */ }
    }, 2000);
    proc.once('exit', finish);
    proc.kill();
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function openSse() {
  const ac = new AbortController();
  const res = await fetch(BASE + '/events', { signal: ac.signal });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  return {
    async nextEvent(name, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const marker = `event: ${name}\ndata:`;
        const idx = buf.indexOf(marker);
        if (idx !== -1) {
          const dataStart = idx + marker.length;
          const end = buf.indexOf('\n\n', dataStart);
          if (end !== -1) {
            const data = buf.slice(dataStart, end).trim();
            buf = buf.slice(end + 2);
            return JSON.parse(data);
          }
        }
        const { value, done } = await reader.read();
        if (done) throw new Error('SSE 流已关闭');
        buf += dec.decode(value, { stream: true });
      }
      throw new Error('等待事件超时: ' + name);
    },
    close() { ac.abort(); },
  };
}

function currentTasks() {
  return api('/api/tasks').then((r) => r.tasks);
}

async function main() {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TASKS_DIR, { recursive: true });
  fs.mkdirSync(HISTORY_DIR, { recursive: true });

  log('AgentPulse 自动化验收测试');
  log(`临时目录: ${TMP}（与真实数据隔离）`);
  log(`服务端口: ${PORT}，未更新阈值: 3 秒\n`);

  log('启动测试服务…');
  await startServer();
  log('服务已就绪\n');

  await test('T1 多个任务独立显示、互不干扰', async () => {
    writeTask('task-a.json', {
      protocol_version: '1.0', agent_id: 'agent-a', task_id: 'task-a', platform: 'Qoder',
      status: 'working', total_steps: 3, completed_steps: 1, updated_at: new Date().toISOString(),
    });
    writeTask('task-b.json', {
      protocol_version: '1.0', agent_id: 'agent-b', task_id: 'task-b', platform: 'Qoder',
      status: 'working', total_steps: 5, completed_steps: 2, updated_at: new Date().toISOString(),
    });
    await waitFor(async () => (await currentTasks()).length === 2);
    let tasks = await currentTasks();
    assert(tasks.some((t) => t.task_id === 'task-a' && t.completed_steps === 1 && t.total_steps === 3), 'A 数据错误');
    assert(tasks.some((t) => t.task_id === 'task-b' && t.completed_steps === 2 && t.total_steps === 5), 'B 数据错误');
    // 只更新 A，B 应保持不变
    writeTask('task-a.json', {
      protocol_version: '1.0', agent_id: 'agent-a', task_id: 'task-a', platform: 'Qoder',
      status: 'testing', total_steps: 3, completed_steps: 2, updated_at: new Date().toISOString(),
    });
    await waitFor(async () => {
      const t = (await currentTasks()).find((x) => x.task_id === 'task-a');
      return t && t.completed_steps === 2 && t.status === 'testing';
    });
    tasks = await currentTasks();
    const b = tasks.find((t) => t.task_id === 'task-b');
    assert(b && b.completed_steps === 2 && b.status === 'working', 'B 被意外影响');
  });

  await test('T2 非法 JSON 不导致崩溃，且可自动恢复', async () => {
    writeTask('bad.json', '{ 这不是合法 JSON !!!');
    await waitFor(async () => {
      const t = (await currentTasks()).find((x) => x.task_id === 'bad');
      return t && t.read_error === 'invalid';
    });
    const r = await api('/api/tasks');
    assert(r.ok, '服务已崩溃或接口异常');
    writeTask('bad.json', {
      task_id: 'bad', status: 'working', total_steps: 2, completed_steps: 1,
      updated_at: new Date().toISOString(),
    });
    await waitFor(async () => {
      const t = (await currentTasks()).find((x) => x.task_id === 'bad');
      return t && !t.read_error && t.completed_steps === 1;
    });
  });

  await test('T3 进度文件暂时无法读取时能够恢复', async () => {
    // 用同名目录制造读取失败（EISDIR），模拟文件被锁/不可读
    const p = path.join(TASKS_DIR, 'locked.json');
    fs.mkdirSync(p);
    await waitFor(async () => {
      const t = (await currentTasks()).find((x) => x.task_id === 'locked');
      return t && t.read_error === 'unreadable';
    });
    fs.rmdirSync(p);
    writeTask('locked.json', {
      task_id: 'locked', status: 'planning', total_steps: 4, completed_steps: 0,
      updated_at: new Date().toISOString(),
    });
    await waitFor(async () => {
      const t = (await currentTasks()).find((x) => x.task_id === 'locked');
      return t && !t.read_error && t.status === 'planning';
    });
  });

  await test('T4 长时间未更新正确提示（不误判为停止）', async () => {
    writeTask('stale-01.json', {
      task_id: 'stale-01', status: 'working', total_steps: 6, completed_steps: 3,
      updated_at: new Date().toISOString(),
    });
    await waitFor(async () => {
      const t = (await currentTasks()).find((x) => x.task_id === 'stale-01');
      return t && !t.stale;
    });
    await sleep(4200); // 超过 3 秒阈值
    const t = (await currentTasks()).find((x) => x.task_id === 'stale-01');
    assert(t.stale === true, 'stale 应为 true');
    assert(t.status === 'working' && t.completed_steps === 3, '状态被错误修改，不应直接认定停止');
  });

  await test('T5 删除任务及其历史数据', async () => {
    const r = await api('/api/tasks/task-b', { method: 'DELETE' });
    assert(r.ok, '删除接口失败');
    await waitFor(async () => {
      const tasks = await currentTasks();
      return !tasks.some((t) => t.task_id === 'task-b');
    });
    assert(!fs.existsSync(path.join(TASKS_DIR, 'task-b.json')), '进度文件未删除');
    assert(!fs.existsSync(path.join(HISTORY_DIR, 'task-b.jsonl')), '历史文件未删除');
  });

  await test('T6 重启应用后正常恢复监控', async () => {
    const before = (await currentTasks()).find((t) => t.task_id === 'task-a');
    const histBefore = (await api('/api/tasks/task-a/history')).history.length;
    assert(before && histBefore >= 2, '前置条件不满足');
    await stopServer();
    await startServer();
    const after = (await currentTasks()).find((t) => t.task_id === 'task-a');
    assert(after, '重启后任务丢失');
    assert(after.first_seen === before.first_seen, '首次出现时间未保持');
    assert(after.completed_steps === before.completed_steps, '进度未恢复');
    const histAfter = (await api('/api/tasks/task-a/history')).history.length;
    assert(histAfter === histBefore, `历史未恢复: ${histBefore} -> ${histAfter}`);
  });

  await test('T7 重复事件去重（不重复写入历史）', async () => {
    const t = (await currentTasks()).find((x) => x.task_id === 'task-a');
    const n0 = (await api('/api/tasks/task-a/history')).history.length;
    const payload = {
      protocol_version: '1.0', agent_id: 'agent-a', task_id: 'task-a', platform: 'Qoder',
      status: t.status, total_steps: t.total_steps, completed_steps: t.completed_steps,
      updated_at: t.updated_at,
    };
    writeTask('task-a.json', payload);
    writeTask('task-a.json', payload); // 连续两次完全相同
    await sleep(1200);
    const n1 = (await api('/api/tasks/task-a/history')).history.length;
    assert(n1 === n0, `历史被重复写入: ${n0} -> ${n1}`);
  });

  await test('T8 非法数值与超长字段被钳制/截断', async () => {
    writeTask('clamp-01.json', {
      task_id: 'clamp-01', status: 'flying', total_steps: 5, completed_steps: 99,
      message: 'x'.repeat(2000), updated_at: 'not-a-date',
    });
    await waitFor(async () => (await currentTasks()).some((x) => x.task_id === 'clamp-01'));
    const t = (await currentTasks()).find((x) => x.task_id === 'clamp-01');
    assert(t.status === 'unknown', `未知状态应归一为 unknown，实际 ${t.status}`);
    assert(t.completed_steps === 5, `completed 应钳制到 5，实际 ${t.completed_steps}`);
    assert(t.message && t.message.length === 500, `message 应截断到 500，实际 ${t.message ? t.message.length : 'null'}`);
    assert(t.updated_at === null, '非法时间应归一为 null');
    writeTask('clamp-02.json', { task_id: 'clamp-02', status: 'working', total_steps: 'abc' });
    await waitFor(async () => (await currentTasks()).some((x) => x.task_id === 'clamp-02'));
    const t2 = (await currentTasks()).find((x) => x.task_id === 'clamp-02');
    assert(t2.total_steps === 0, '非数字 total 应为 0');
    assert(t2.status === 'working', '状态解析错误');
  });

  await test('T9 task_id 缺失时回退使用文件名', async () => {
    writeTask('no-id.json', { status: 'working', total_steps: 3, completed_steps: 1 });
    await waitFor(async () => (await currentTasks()).some((x) => x.task_id === 'no-id'));
    const t = (await currentTasks()).find((x) => x.task_id === 'no-id');
    assert(t.completed_steps === 1 && t.total_steps === 3, '回退任务数据错误');
  });

  await test('T10 SSE 实时推送更新事件', async () => {
    const sse = await openSse();
    try {
      await sse.nextEvent('init');
      writeTask('sse-01.json', {
        task_id: 'sse-01', status: 'working', total_steps: 2, completed_steps: 1,
        updated_at: new Date().toISOString(),
      });
      const evt = await sse.nextEvent('update');
      assert(evt.task_id === 'sse-01' && evt.completed_steps === 1, '收到的事件内容错误');
    } finally {
      sse.close();
    }
  });

  await test('T11 进度文件被移除后任务隐藏，重建后恢复', async () => {
    const fileA = path.join(TASKS_DIR, 'task-a.json');
    fs.unlinkSync(fileA);
    await waitFor(async () => !(await currentTasks()).some((t) => t.task_id === 'task-a'));
    assert(fs.existsSync(path.join(HISTORY_DIR, 'task-a.jsonl')), '移除文件时历史应保留');
    writeTask('task-a.json', {
      protocol_version: '1.0', agent_id: 'agent-a', task_id: 'task-a', platform: 'Qoder',
      status: 'working', total_steps: 3, completed_steps: 2, updated_at: new Date().toISOString(),
    });
    await waitFor(async () => (await currentTasks()).some((t) => t.task_id === 'task-a'));
    const n = (await api('/api/tasks/task-a/history')).history.length;
    assert(n >= 3, `重建后历史应保留（至少 3 条），实际 ${n}`);
  });

  await test('T12 清除全部历史（任务保留）', async () => {
    const r = await api('/api/history', { method: 'DELETE' });
    assert(r.ok, '清除接口失败');
    const tasks = await currentTasks();
    assert(tasks.length >= 3, '清除历史不应删除任务');
    const n = (await api('/api/tasks/task-a/history')).history.length;
    assert(n === 0, '历史应被清空');
  });

  await test('T13 提示词生成接口创建登记文件', async () => {
    const r = await api('/api/prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: 'test-agent', platform: 'Qoder', task_name: '接口测试', total_steps: 4 }),
    });
    assert(r.ok && r.task_id && r.file_path && r.prompt.includes(r.task_id), '返回内容不完整');
    assert(fs.existsSync(r.file_path), '登记文件未创建');
    await waitFor(async () => (await currentTasks()).some((t) => t.task_id === r.task_id));
    const t = (await currentTasks()).find((x) => x.task_id === r.task_id);
    assert(t.status === 'planning' && t.total_steps === 4, '登记文件内容错误');
  });

  await test('T14 进度计算不超过 100%（API 返回钳制后数据）', async () => {
    writeTask('pct-01.json', {
      task_id: 'pct-01', status: 'working', total_steps: 4, completed_steps: 4,
      updated_at: new Date().toISOString(),
    });
    await waitFor(async () => (await currentTasks()).some((x) => x.task_id === 'pct-01'));
    const t = (await currentTasks()).find((x) => x.task_id === 'pct-01');
    const pct = Math.round((t.completed_steps / t.total_steps) * 100);
    assert(pct === 100, `进度应为 100%，实际 ${pct}%`);
  });

  await test('T15 中途接入模式：登记为 unknown 并生成快照提示词', async () => {
    const r = await api('/api/prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'ongoing', agent_id: 'mid-agent', task_name: '中途接入测试' }),
    });
    assert(r.ok && r.mode === 'ongoing', 'mode 未按 ongoing 返回');
    assert(r.prompt.includes('不要重新开始') && r.prompt.includes('快照'), '提示词缺少中途接入关键指令');
    assert(fs.existsSync(r.file_path), '登记文件未创建');
    await waitFor(async () => (await currentTasks()).some((t) => t.task_id === r.task_id));
    const t = (await currentTasks()).find((x) => x.task_id === r.task_id);
    assert(t.status === 'unknown', `中途接入初始状态应为 unknown，实际 ${t.status}`);
    // 清理本测试创建的任务，避免混入其他测试
    await api('/api/tasks/' + r.task_id, { method: 'DELETE' });
    await waitFor(async () => !(await currentTasks()).some((x) => x.task_id === r.task_id));
  });

  log('\n停止测试服务…');
  await stopServer();
  fs.rmSync(TMP, { recursive: true, force: true });

  const passed = results.filter((r) => r.ok).length;
  log(`\n结果: ${passed}/${results.length} 通过`);
  for (const r of results) {
    log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : ' — ' + r.note}`);
  }
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error('测试套件异常:', e);
  stopServer().finally(() => process.exit(1));
});
