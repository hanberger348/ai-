# 阶段一技术验证报告（spike）

日期：2026-11-26

## 验证目标

确认以下链路可行：AI 主动写入进度 JSON 文件 → 本地服务监听文件变化 → 网页进度条自动更新（无需手动刷新）。

## 验证环境

- Node.js v26.13.1（仅标准库，零第三方依赖）
- Windows 11（10.0.26200）
- 浏览器：Qoder 内置浏览器（DOM 快照验证）

## 实现内容

| 文件 | 说明 |
|------|------|
| spike/server.js | HTTP 服务：`fs.watch`(recursive) + 2 秒轮询兜底监听 progress/ 目录，SSE 推送 `/events`，查询接口 `/api/tasks` |
| spike/index.html | 单页进度条：EventSource 订阅，任务卡片 + 状态徽章 + 进度条 + 完成数 |
| spike/real-project/ | 真实测试项目 demo-agent（5 个子任务） |

## 验证过程（真实 AI 任务，非定时器模拟）

由 Qoder（AI 助手）真实开发 demo-agent 随机句子生成器，每完成一个子任务即主动写入
`spike/progress/qoder-001.json`：

| 时间(UTC) | 真实动作 | status | 进度 |
|-----------|----------|--------|------|
| 08:08:28 | 登记任务 | planning | 0/5 |
| 08:08:43 | 完成子任务1：项目脚手架（package.json + plan.md） | working | 1/5 |
| 08:08:51 | 完成子任务2：单词库模块 lib/words.js | working | 2/5 |
| 08:08:59 | 完成子任务3：句子生成模块 lib/generate.js | working | 3/5 |
| 08:09:28 | 完成子任务4：CLI 入口 index.js | testing | 4/5 |
| 08:10:27 | 完成子任务5：README.md | completed | 5/5 |

每个进度值都对应真实完成的工作产物，无任何定时器或脚本模拟进度。

## 验证结果

1. 进度文件写入后，服务端 1 秒内感知并推送（fs.watch 触发，150ms 防抖）。
2. 页面在 3/5（60%）与 5/5（100%）两个节点均自动更新，无需手动刷新。
3. 状态徽章正确变化：执行中 → 测试中 → 已完成。
4. demo-agent CLI 实际运行通过（输出 5 句随机句子）。

## 结论

**验证通过。** 采用 Node.js 标准库（fs.watch + SSE）实现轻量文件监听完全可行，
可进入第二阶段正式产品开发。与建议技术栈（Python/FastAPI）的差异理由：
零依赖、零安装步骤，评委开箱即跑，且 SSE 与文件监听均为 Node 内置能力。
