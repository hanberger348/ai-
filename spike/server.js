'use strict';
// AgentPulse 阶段一技术验证：最小文件监听 + SSE 推送 + 进度条页面。
// 仅使用 Node.js 标准库，无第三方依赖。
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const PROGRESS_DIR = path.join(ROOT, 'progress');
const PORT = Number(process.env.SPIKE_PORT || 4521);

const clients = new Set();

function readTasks() {
  let files = [];
  try {
    files = fs.readdirSync(PROGRESS_DIR).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const tasks = [];
  for (const f of files) {
    const p = path.join(PROGRESS_DIR, f);
    try {
      const data = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (!data || typeof data !== 'object' || !data.task_id || !data.status) continue;
      tasks.push({ ...data, file: f });
    } catch {
      // 文件暂时不可读或非法 JSON：本阶段先跳过，等待下次变更重试
    }
  }
  return tasks;
}

function broadcast(tasks) {
  const msg = `event: tasks\ndata: ${JSON.stringify(tasks)}\n\n`;
  for (const res of clients) {
    try {
      res.write(msg);
    } catch {
      clients.delete(res);
    }
  }
}

let pending = null;
function scheduleRescan() {
  if (pending) return;
  pending = setTimeout(() => {
    pending = null;
    broadcast(readTasks());
  }, 150);
}

fs.mkdirSync(PROGRESS_DIR, { recursive: true });
try {
  fs.watch(PROGRESS_DIR, { recursive: true }, () => scheduleRescan());
} catch (err) {
  console.error('[spike] fs.watch 不可用，回退为纯轮询:', err.message);
}
// 轮询兜底：防止 fs.watch 漏事件（部分平台/网络盘不可靠）
setInterval(() => {
  if (!pending) broadcast(readTasks());
}, 2000);

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname === '/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(`event: tasks\ndata: ${JSON.stringify(readTasks())}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (url.pathname === '/api/tasks') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(readTasks()));
    return;
  }
  if (url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    fs.createReadStream(path.join(ROOT, 'index.html')).pipe(res);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

server.listen(PORT, () => {
  console.log(`[spike] AgentPulse 技术验证服务: http://localhost:${PORT}`);
  console.log(`[spike] 监听目录: ${PROGRESS_DIR}`);
});
