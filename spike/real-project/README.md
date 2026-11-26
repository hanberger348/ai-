# demo-agent 随机句子生成器

AgentPulse 阶段一「真实 AI 接入测试」项目。本项目由 Qoder（AI 编程助手）真实开发，
共 5 个子任务，每完成一个子任务即向进度文件写入最新状态，
用于验证「AI 主动上报进度 → 监控页面自动更新」的完整链路。

## 运行方法

```bash
node index.js        # 输出 5 句
node index.js 10     # 输出 10 句
```

## 项目结构

- `package.json` — 项目脚手架
- `lib/words.js` — 单词库模块（主语/动词/宾语/副词）
- `lib/generate.js` — 随机句子生成模块
- `index.js` — CLI 入口
- `plan.md` — 开发计划（5 个子任务定义）

## AgentPulse 协议接入说明

本项目的开发过程即一次完整的协议接入演示：

1. 任务开始前，AI 在进度文件中登记任务（`status: planning`）。
2. 每完成一个子任务，AI 立即更新 `completed_steps` 与 `updated_at`。
3. 进入验证阶段时更新 `status: testing`。
4. 全部完成后更新 `status: completed`。

进度文件位置：`spike/progress/qoder-001.json`（与项目源码分离，AI 只写这一个文件）。
