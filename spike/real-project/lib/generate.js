'use strict';
// 句子生成模块：从单词库随机组合生成句子
const { SUBJECTS, VERBS, OBJECTS, ADVERBS } = require('./words');

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

function sentence() {
  return `${pick(SUBJECTS)}${pick(ADVERBS)}${pick(VERBS)}${pick(OBJECTS)}。`;
}

function sentences(n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(sentence());
  return out;
}

module.exports = { sentence, sentences };
