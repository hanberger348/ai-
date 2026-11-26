# 第三方依赖与许可证说明

## 结论

AgentPulse **核心代码零第三方运行时依赖**。全部功能基于 Node.js 标准库实现，
无需执行 `npm install` 或 `pip install` 即可运行。

## 依赖清单

| 依赖 | 用途 | 许可证 | 来源 |
|------|------|--------|------|
| Node.js（运行时，>= 20） | HTTP 服务、文件监听、SSE、JSON 处理等 | MIT | https://nodejs.org/ |

- 无第三方 npm 包（`package.json` 中 `dependencies` 为空，可验证）；
- 无第三方 Python 包；
- 前端无任何 CDN 资源、Web 字体或图标库：图标为项目内自绘 SVG
  （[public/favicon.svg](public/favicon.svg) 及内联图标），样式与脚本均为原创；
- 界面设计为原创的简洁监控面板风格，未复制任何现有 AI 监控产品的代码、品牌标识、
  专有素材或完整界面设计。

## 测试工具

自动化测试 [tests/run-tests.js](tests/run-tests.js) 仅使用 Node.js 标准库
（`child_process` 启动被测服务、内置 `fetch` 发起请求），同样无第三方依赖。

## 许可证合规

- Node.js 采用 MIT 许可证，允许自由使用与分发；本项目本身同样以 MIT 许可证发布（见 README）。
- 本项目未包含任何第三方源代码文件，因此无需附带第三方版权声明文本；
  若未来引入第三方依赖，将在本文件补充其许可证原文与出处。

## 自主开发声明

协议设计、文件监听管线、存储方案、前端界面与接入提示词均为本项目自主设计与编写；
开发过程记录见 [DEVLOG.md](DEVLOG.md)，完整 git 提交历史保留在仓库中。
