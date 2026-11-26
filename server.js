'use strict';
// AgentPulse 主服务：目录监听 + 协议校验 + 历史持久化 + SSE 实时推送 + REST API。
// 仅使用 Node.js 标准库，默认不进行任何外部网络通信。
const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const config = require('./lib/config').load();
const { normalize } = require('./lib/protocol');
const { Store } = require('./lib/store');
const { SseHub } = require('./lib/sse');
const { newTaskId, buildPrompt, buildMidTaskPrompt } = require('./lib/prompts');

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const PROTOCOL_VERSION = '1.0';

fs.mkdirSync(config.watchDir, { recursive: true });
const store = new Store({ historyDir: config.historyDir, staleMs: config.staleSeconds * 1000 });
const sse = new SseHub();

// 非法/不可读文件无法解析 task_id 时，用文件名回退（做安全化处理）
function fileTaskId(filename) {
  const base = String(filename).replace(/\.json$/i, '');
  const sanitized = base.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+/, '');
  return (sanitized || 'task').slice(0, 128);
}

function markReadErrorFor(f, errorType, now) {
  const { changed, record } = store.markReadError(fileTaskId(f), errorType, now);
  if (changed) sse.send('update', record);
}

function processFile(f, now) {
  const p = path.join(config.watchDir, f);
  let raw;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch {
    markReadErrorFor(f, 'unreadable', now); // 文件被占用/权限问题等，稍后重试
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    markReadErrorFor(f, 'invalid', now);
    return;
  }
  let task;
  try {
    task = normalize(parsed, f);
  } catch {
    markReadErrorFor(f, 'invalid', now);
    return;
  }
  task.file = f;
  const { changed } = store.applyUpdate(task, now);
  if (changed) sse.send('update', store.get(task.task_id));
}

let scanning = false;
function scan() {
  if (scanning) return;
  scanning = true;
  try {
    let files = [];
    try {
      files = fs.readdirSync(config.watchDir).filter((f) => f.toLowerCase().endsWith('.json'));
    } catch (e) {
      console.error('[server] 扫描监听目录失败:', e.message);
    }
    const now = Date.now();
    const present = new Set(files);
    for (const f of files) processFile(f, now);
    // 进度文件被移除：面板隐藏该任务（历史保留，文件重建后自动恢复）
    for (const rec of store.list()) {
      if (!present.has(rec.file)) {
        store.hide(rec.task_id);
        sse.send('delete', { task_id: rec.task_id });
      }
    }
  } finally {
    scanning = false;
  }
}

let pending = null;
function scheduleScan() {
  if (pending) return;
  pending = setTimeout(() => {
    pending = null;
    scan();
  }, 150);
}

try {
  fs.watch(config.watchDir, { recursive: true }, () => scheduleScan());
} catch (e) {
  console.error('[server] fs.watch 不可用，仅使用轮询:', e.message);
}
// 轮询兜底：防止 fs.watch 漏事件；scan 内部有去重，不会重复广播
setInterval(scan, config.scanIntervalMs);
// SSE 心跳：防止代理/浏览器断链
setInterval(() => sse.send('ping', { t: Date.now() }), 25000);

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 65536) {
        req.destroy();
        resolve('');
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', () => resolve(''));
  });
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;
  try {
    if (p === '/events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`event: init\ndata: ${JSON.stringify({
        config: {
          stale_seconds: config.staleSeconds,
          protocol_version: PROTOCOL_VERSION,
          watch_dir: config.watchDir,
        },
        tasks: store.list(),
      })}\n\n`);
      sse.add(res);
      return;
    }
    if (p === '/api/tasks' && req.method === 'GET') {
      json(res, 200, { ok: true, tasks: store.list() });
      return;
    }
    if (p === '/api/config' && req.method === 'GET') {
      json(res, 200, {
        ok: true,
        config: {
          stale_seconds: config.staleSeconds,
          protocol_version: PROTOCOL_VERSION,
          watch_dir: config.watchDir,
        },
      });
      return;
    }
    const historyMatch = p.match(/^\/api\/tasks\/([^/]+)\/history$/);
    if (historyMatch && req.method === 'GET') {
      const id = decodeURIComponent(historyMatch[1]);
      json(res, 200, { ok: true, history: store.history(id) });
      return;
    }
    const taskMatch = p.match(/^\/api\/tasks\/([^/]+)$/);
    if (taskMatch && req.method === 'DELETE') {
      const id = decodeURIComponent(taskMatch[1]);
      const rec = store.get(id);
      if (rec) {
        try {
          fs.unlinkSync(path.join(config.watchDir, rec.file));
        } catch (e) {
          console.error('[server] 删除进度文件失败:', e.message);
        }
      }
      store.remove(id);
      sse.send('delete', { task_id: id });
      json(res, 200, { ok: true });
      return;
    }
    if (p === '/api/history' && req.method === 'DELETE') {
      store.clearHistory();
      sse.send('reset', { tasks: store.list() });
      json(res, 200, { ok: true });
      return;
    }
    if (p === '/api/prompt' && req.method === 'POST') {
      const body = await readBody(req);
      let input = {};
      try {
        input = JSON.parse(body || '{}');
      } catch {
        /* 空或非法请求体按默认处理 */
      }
      const mode = input.mode === 'ongoing' ? 'ongoing' : 'new';
      const taskId = newTaskId();
      const agentId = (typeof input.agent_id === 'string' ? input.agent_id : 'qoder-01').trim().slice(0, 64) || 'qoder-01';
      const platform = (typeof input.platform === 'string' ? input.platform : 'Qoder').trim().slice(0, 64) || 'Qoder';
      const total = Math.max(0, Math.min(1000000, Math.floor(Number(input.total_steps) || 0)));
      const taskName = typeof input.task_name === 'string' ? input.task_name.trim().slice(0, 200) : '';
      const filePath = path.join(config.watchDir, `${taskId}.json`);
      // 登记文件：仅用于在面板注册任务，不代表 AI 进度。
      // 新任务登记为 planning；中途接入面板不知道实际进度，登记为 unknown 更诚实。
      const initial = {
        protocol_version: PROTOCOL_VERSION,
        agent_id: agentId,
        task_id: taskId,
        platform,
        status: mode === 'ongoing' ? 'unknown' : 'planning',
        total_steps: total,
        completed_steps: 0,
        updated_at: new Date().toISOString(),
      };
      if (taskName) initial.task_name = taskName;
      try {
        fs.writeFileSync(filePath, JSON.stringify(initial, null, 2) + '\n');
      } catch (e) {
        json(res, 500, { ok: false, error: `创建进度文件失败: ${e.message}` });
        return;
      }
      scan();
      const prompt = mode === 'ongoing'
        ? buildMidTaskPrompt({
            task_id: taskId, agent_id: agentId, platform,
            total_steps: total, task_name: taskName, file_path: filePath,
          })
        : buildPrompt({
            task_id: taskId, agent_id: agentId, platform,
            total_steps: total, task_name: taskName, file_path: filePath,
          });
      json(res, 200, { ok: true, mode, task_id: taskId, file_path: filePath, prompt });
      return;
    }
    if (req.method === 'GET') {
      const fileMap = {
        '/': 'index.html',
        '/index.html': 'index.html',
        '/style.css': 'style.css',
        '/app.js': 'app.js',
        '/favicon.svg': 'favicon.svg',
      };
      const rel = fileMap[p];
      if (rel) {
        const fp = path.join(PUBLIC, rel);
        fs.stat(fp, (err) => {
          if (err) {
            res.writeHead(404);
            res.end('not found');
            return;
          }
          const types = {
            '.html': 'text/html; charset=utf-8',
            '.css': 'text/css; charset=utf-8',
            '.js': 'text/javascript; charset=utf-8',
            '.svg': 'image/svg+xml',
          };
          res.writeHead(200, {
            'Content-Type': types[path.extname(rel)] || 'application/octet-stream',
            'Cache-Control': 'no-store',
          });
          fs.createReadStream(fp).pipe(res);
        });
        return;
      }
    }
    json(res, 404, { ok: false, error: 'not found' });
  } catch (err) {
    console.error('[server] 请求处理错误:', err);
    try {
      json(res, 500, { ok: false, error: 'internal error' });
    } catch {
      /* 响应已损坏则放弃 */
    }
  }
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error('[server] 未捕获错误:', err);
  });
});

server.listen(config.port, () => {
  console.log('AgentPulse 已启动');
  console.log(`  面板地址:   http://localhost:${config.port}`);
  console.log(`  监听目录:   ${config.watchDir}`);
  console.log(`  历史目录:   ${config.historyDir}`);
  console.log(`  未更新阈值: ${config.staleSeconds} 秒`);
  scan();
});
