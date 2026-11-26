'use strict';
// 任务状态与历史持久化：内存索引 + 每任务一个 JSONL 历史文件 + meta.json 记录首次出现时间。
// 重启后从磁盘恢复，满足"重启应用后正常恢复监控"。
const fs = require('fs');
const path = require('path');

const HISTORY_MAX = 500; // 每任务磁盘历史最多保留条数
const MEMORY_MAX = 200; // API 返回的最近条数上限

class Store {
  constructor({ historyDir, staleMs = 15 * 60 * 1000 }) {
    this.historyDir = historyDir;
    this.staleMs = staleMs;
    fs.mkdirSync(historyDir, { recursive: true });
    this.tasks = new Map(); // task_id -> { meta: {fp, record} | null, history: [] }
    this.firstSeen = new Map();
    this.metaFile = path.join(historyDir, 'meta.json');
    this._loadMeta();
    this._loadHistory();
  }

  _loadMeta() {
    try {
      const data = JSON.parse(fs.readFileSync(this.metaFile, 'utf8'));
      if (data && typeof data === 'object') this.firstSeen = new Map(Object.entries(data));
    } catch {
      /* 首次运行无 meta 文件 */
    }
  }

  _saveMeta() {
    try {
      fs.writeFileSync(this.metaFile, JSON.stringify(Object.fromEntries(this.firstSeen)));
    } catch (e) {
      console.error('[store] meta 写入失败:', e.message);
    }
  }

  _historyFile(taskId) {
    return path.join(this.historyDir, `${taskId}.jsonl`);
  }

  _loadHistory() {
    let files = [];
    try {
      files = fs.readdirSync(this.historyDir).filter((f) => f.endsWith('.jsonl'));
    } catch {
      return;
    }
    for (const f of files) {
      const taskId = f.slice(0, -'.jsonl'.length);
      let lines = [];
      try {
        lines = fs.readFileSync(path.join(this.historyDir, f), 'utf8').split('\n');
      } catch {
        continue;
      }
      const entries = [];
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          entries.push(JSON.parse(line));
        } catch {
          /* 跳过损坏的历史行 */
        }
      }
      entries.splice(0, Math.max(0, entries.length - HISTORY_MAX));
      this.tasks.set(taskId, { meta: null, history: entries });
    }
  }

  _ensureState(taskId, receivedAt) {
    let state = this.tasks.get(taskId);
    if (!state) {
      state = { meta: null, history: [] };
      this.tasks.set(taskId, state);
    }
    if (!this.firstSeen.has(taskId)) {
      this.firstSeen.set(taskId, receivedAt);
      this._saveMeta();
    }
    return state;
  }

  // 应用一次有效更新；内容与上次一致时去重（不广播、不写历史）
  applyUpdate(task, receivedAt) {
    const state = this._ensureState(task.task_id, receivedAt);
    const fp = JSON.stringify([
      task.status, task.total_steps, task.completed_steps, task.updated_at,
      task.task_name, task.step, task.message, task.agent_id, task.platform,
    ]);
    if (state.meta && state.meta.fp === fp) return { changed: false, previous: state.meta.record };
    // 重启恢复：内存索引为空但磁盘历史存在，若内容与最后一条历史一致则直接重建索引，
    // 不重复写入历史（历史条目缺少 agent_id/platform，只比对共有字段）
    const lastHist = state.history[state.history.length - 1];
    if (!state.meta && lastHist) {
      const fpHist = JSON.stringify([
        lastHist.status, lastHist.total_steps, lastHist.completed_steps, lastHist.updated_at,
        lastHist.task_name, lastHist.step, lastHist.message,
      ]);
      const fpTask = JSON.stringify([
        task.status, task.total_steps, task.completed_steps, task.updated_at,
        task.task_name, task.step, task.message,
      ]);
      if (fpHist === fpTask) {
        state.meta = {
          fp,
          record: {
            ...task,
            file: task.file,
            first_seen: this.firstSeen.get(task.task_id),
            last_received_at: receivedAt,
            read_error: null,
          },
        };
        return { changed: false, previous: null };
      }
    }
    const previous = state.meta ? state.meta.record : null;
    const record = {
      ...task,
      file: task.file,
      first_seen: this.firstSeen.get(task.task_id),
      last_received_at: receivedAt,
      read_error: null,
    };
    state.meta = { fp, record };
    state.history.push({
      received_at: new Date(receivedAt).toISOString(),
      updated_at: task.updated_at,
      status: task.status,
      total_steps: task.total_steps,
      completed_steps: task.completed_steps,
      task_name: task.task_name,
      step: task.step,
      message: task.message,
    });
    if (state.history.length > HISTORY_MAX) state.history.splice(0, state.history.length - HISTORY_MAX);
    this._appendHistory(task.task_id, state.history[state.history.length - 1]);
    return { changed: true, previous };
  }

  _appendHistory(taskId, entry) {
    try {
      fs.appendFileSync(this._historyFile(taskId), JSON.stringify(entry) + '\n');
    } catch (e) {
      console.error('[store] 历史写入失败:', e.message);
    }
  }

  // 文件读取失败（锁占用/非法 JSON）：保留最后已知数据，仅标记 read_error；
  // 状态变化时才返回 changed=true，避免轮询刷屏
  markReadError(taskId, errorType, receivedAt) {
    const state = this._ensureState(taskId, receivedAt);
    if (state.meta && state.meta.record && state.meta.record.read_error === errorType) {
      return { changed: false, record: state.meta.record };
    }
    let record;
    if (state.meta) {
      record = { ...state.meta.record, read_error: errorType, last_received_at: receivedAt };
    } else {
      record = {
        protocol_version: null, agent_id: null, task_id: taskId, platform: null,
        status: 'unknown', total_steps: 0, completed_steps: 0, updated_at: null,
        task_name: null, step: null, message: null,
        file: `${taskId}.json`,
        first_seen: this.firstSeen.get(taskId),
        last_received_at: receivedAt,
        read_error: errorType,
      };
    }
    state.meta = { fp: null, record };
    return { changed: true, record };
  }

  // 进度文件从监听目录消失：面板隐藏任务，但保留内存与磁盘历史（文件可能稍后重建）
  hide(taskId) {
    const state = this.tasks.get(taskId);
    if (state) state.meta = null;
  }

  _isStale(record) {
    return Date.now() - record.last_received_at > this.staleMs;
  }

  get(taskId) {
    const state = this.tasks.get(taskId);
    if (!state || !state.meta) return null;
    return { ...state.meta.record, stale: this._isStale(state.meta.record) };
  }

  list() {
    const out = [];
    for (const state of this.tasks.values()) {
      if (state.meta) out.push({ ...state.meta.record, stale: this._isStale(state.meta.record) });
    }
    return out;
  }

  history(taskId, limit = MEMORY_MAX) {
    const state = this.tasks.get(taskId);
    return state ? state.history.slice(-limit) : [];
  }

  // 删除任务及其全部历史
  remove(taskId) {
    this.tasks.delete(taskId);
    this.firstSeen.delete(taskId);
    this._saveMeta();
    try {
      fs.unlinkSync(this._historyFile(taskId));
    } catch {
      /* 历史文件可能本就不存在 */
    }
  }

  // 清除全部历史（任务本身保留）
  clearHistory() {
    for (const state of this.tasks.values()) state.history = [];
    try {
      for (const f of fs.readdirSync(this.historyDir)) {
        if (f.endsWith('.jsonl')) fs.unlinkSync(path.join(this.historyDir, f));
      }
    } catch (e) {
      console.error('[store] 清除历史失败:', e.message);
    }
  }
}

module.exports = { Store };
