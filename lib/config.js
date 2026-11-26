'use strict';
const path = require('path');

function usage() {
  return `AgentPulse 本地 AI 任务进度监视器

用法: node server.js [选项]

选项:
  --port <n>          服务端口（默认 4520，环境变量 AP_PORT）
  --dir <path>        进度文件监听目录（默认 <项目>/data/tasks，环境变量 AP_DIR）
  --history <path>    历史记录目录（默认 <项目>/data/history）
  --stale <秒>        超过该秒数未更新视为"长时间未更新"（默认 900）
  --scan-interval <毫秒>  目录轮询兜底间隔（默认 2500）
  -h, --help          显示本帮助`;
}

function load(argv = process.argv) {
  const args = argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(usage());
    process.exit(0);
  }
  const get = (name, def) => {
    const i = args.indexOf(name);
    if (i !== -1 && i + 1 < args.length) return args[i + 1];
    return def;
  };
  const root = path.resolve(__dirname, '..');
  const port = Number(get('--port', process.env.AP_PORT || 4520));
  return {
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 4520,
    watchDir: path.resolve(get('--dir', process.env.AP_DIR || path.join(root, 'data', 'tasks'))),
    historyDir: path.resolve(get('--history', path.join(root, 'data', 'history'))),
    staleSeconds: Math.max(1, Number(get('--stale', process.env.AP_STALE || 900)) || 900),
    scanIntervalMs: Math.max(500, Number(get('--scan-interval', 2500)) || 2500),
  };
}

module.exports = { load, usage };
