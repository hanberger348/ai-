'use strict';
// SSE 广播：所有已连接浏览器客户端实时收到任务状态事件。
class SseHub {
  constructor() {
    this.clients = new Set();
  }

  add(res) {
    this.clients.add(res);
    res.on('close', () => this.clients.delete(res));
    // 客户端异常断开时 response 会发出 error 事件，必须消费，否则进程崩溃
    res.on('error', () => this.clients.delete(res));
  }

  send(event, data) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of this.clients) {
      try {
        res.write(msg);
      } catch {
        this.clients.delete(res);
      }
    }
  }

  count() {
    return this.clients.size;
  }
}

module.exports = { SseHub };
