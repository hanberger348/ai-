'use strict';
// CLI 入口：node index.js [数量]，默认输出 5 句随机句子
const { sentences } = require('./lib/generate');

const n = Math.max(1, Number(process.argv[2]) || 5);
console.log(`demo-agent 输出 ${n} 句：`);
for (const s of sentences(n)) console.log(`  ${s}`);
