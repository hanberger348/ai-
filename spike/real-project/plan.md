# demo-agent 开发计划

本项目用于验证 AgentPulse 进度协议：由 Qoder（AI 助手）真实执行 5 个子任务，
每完成一个子任务即向 `spike/progress/qoder-001.json` 写入最新进度。

| # | 子任务 | 产物 | 验收标准 |
|---|--------|------|----------|
| 1 | 项目脚手架 | package.json、plan.md | 目录结构完整，`npm start` 脚本可用 |
| 2 | 单词库模块 | lib/words.js | 导出 4 个词表数组，可直接 require |
| 3 | 句子生成模块 | lib/generate.js | 可生成随机句子，可批量生成 |
| 4 | CLI 入口 | index.js | `node index.js 5` 输出 5 句句子 |
| 5 | 使用说明 | README.md | 含运行方法与 AgentPulse 协议接入说明 |

进度上报规则：每个子任务完成后立即更新进度文件（status / completed_steps / updated_at）。
