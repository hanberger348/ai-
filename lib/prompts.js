'use strict';
// 接入提示词生成：任何具备写文件能力的 AI 助手粘贴该提示词即可接入，无需安装任何插件。
// 提供两种场景：新任务（对话开始前接入）与进行中的任务（对话中途接入）。
const crypto = require('crypto');

function newTaskId() {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  let s = '';
  for (let i = 0; i < 8; i++) s += chars[crypto.randomInt(chars.length)];
  return `ap-${s}`;
}

const COMMON_RULES = `规则：
1. status 只能取以下值之一：planning（规划中）、working（执行中）、testing（测试中）、waiting（等待用户操作）、blocked（遇到阻碍）、completed（已完成）、failed（失败）、unknown（未知）。
2. 需要用户确认或提供信息时写 waiting；遇到自己无法解决的阻碍时写 blocked，并可在 message 字段简短说明（不超过 500 字）。
3. 若总子任务数暂时无法确定，total_steps 写 0，确定后再更新；completed_steps 不超过 total_steps。
4. 可选字段：task_name（任务名，不超过 200 字）、step（当前子任务名）、message（附加说明）。不要写入敏感信息、代码内容或与任务无关的数据。
5. 只写入上述这一个文件；不要读取、修改或删除该目录下的其他文件。`;

function example({ agent_id, task_id, platform, total_steps, task_name }) {
  const total = total_steps > 0 ? total_steps : 0;
  const nameLine = task_name ? `  "task_name": ${JSON.stringify(task_name)},\n` : '';
  return `{
  "protocol_version": "1.0",
  "agent_id": ${JSON.stringify(agent_id)},
  "task_id": ${JSON.stringify(task_id)},
  "platform": ${JSON.stringify(platform)},
  "status": "working",
${nameLine}  "total_steps": ${total},
  "completed_steps": 3,
  "updated_at": "当前 ISO-8601 时间，如 2026-11-26T08:00:00.000Z"
}`;
}

// 场景一：新任务，对话开始前接入
function buildPrompt({ task_id, agent_id, platform, total_steps, task_name, file_path }) {
  return `请以 AgentPulse 进度协议配合本地监控面板工作。你正在执行一个用户交给你的任务，请在执行过程中，每完成一个子任务，就立即把最新进度写入下面的 JSON 文件（整文件覆盖写入，保持合法 JSON 格式）：

文件路径（绝对路径，不要改动）：${file_path}

JSON 格式（示例）：
${example({ agent_id, task_id, platform, total_steps, task_name })}

执行方式：
1. 任务开始时先写一次，status 为 "planning"；若总子任务数尚未确定，先规划出子任务清单再开始。
2. 每完成一个子任务立即更新 completed_steps 与 updated_at，不要等全部完成才写。
3. 全部完成后写 status 为 "completed"；失败则写 "failed"。

${COMMON_RULES}`;
}

// 场景二：进行中的任务，对话中途接入
function buildMidTaskPrompt({ task_id, agent_id, platform, total_steps, task_name, file_path }) {
  return `请以 AgentPulse 进度协议配合本地监控面板工作。你目前正在执行一个用户交给你的任务：不要重新开始任务，也不要复述任务内容，继续做你正在做的事，并按下述方式持续上报进度。

文件路径（绝对路径，不要改动）：${file_path}

JSON 格式（示例）：
${example({ agent_id, task_id, platform, total_steps, task_name })}

执行方式：
1. 先立即按当前实际进度写入一次快照：completed_steps 填你已完成（且已验证/交付）的子任务总数；若任务还没拆分子任务，先把它拆成清晰的子任务清单，total_steps 填子任务总数。
2. 之后每完成一个子任务，立即更新该文件中的 completed_steps 与 updated_at，不要等全部完成才写。
3. 全部完成后写 status 为 "completed"；失败则写 "failed"。

${COMMON_RULES}`;
}

module.exports = { newTaskId, buildPrompt, buildMidTaskPrompt };
