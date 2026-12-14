'use strict';

const path = require('node:path');

const PART_PREFIX = '.handoff-';

// 默认不屏蔽任何文件；排除规则由用户逐条添加。
const DEFAULT_EXCLUDES = [];

const globCache = new Map();

function globToRegExp(pattern) {
  if (globCache.has(pattern)) return globCache.get(pattern);
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  const regexp = new RegExp(`^${escaped}$`, process.platform === 'win32' ? 'i' : '');
  globCache.set(pattern, regexp);
  return regexp;
}

function normalizeRel(value) {
  if (!value) return '';
  const text = String(value).replace(/\\/g, '/').trim().replace(/^\/+|\/+$/g, '');
  const parts = [];
  for (const part of text.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') throw new Error('路径不能包含 ..');
    if (part.includes(':')) throw new Error('路径包含非法字符');
    if (part.startsWith(PART_PREFIX)) throw new Error('路径包含保留前缀');
    parts.push(part);
  }
  return parts.join('/');
}

function safeJoin(root, rel) {
  const rootPath = path.resolve(root);
  const normalized = normalizeRel(rel);
  if (!normalized) return rootPath;
  const target = path.resolve(rootPath, ...normalized.split('/'));
  const relative = path.relative(rootPath, target);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('路径越界');
  }
  return target;
}

function isInside(root, candidate) {
  const rootPath = path.resolve(root);
  const candidatePath = path.resolve(candidate);
  const relative = path.relative(rootPath, candidatePath);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function joinRel(prefix, rel) {
  const parts = [];
  for (const part of String(prefix || '').split('/')) if (part) parts.push(part);
  for (const part of String(rel || '').split('/')) if (part) parts.push(part);
  return parts.join('/');
}

function isExcluded(rel, patterns) {
  if (!patterns || !patterns.length) return false;
  const normalized = String(rel).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const segments = normalized.split('/');
  for (const rawPattern of patterns) {
    const pattern = String(rawPattern).trim().replace(/^\/+|\/+$/g, '');
    if (!pattern) continue;
    if (pattern.includes('/')) {
      const regexp = globToRegExp(pattern);
      if (regexp.test(normalized)) return true;
      if (normalized === pattern || normalized.startsWith(`${pattern}/`)) return true;
    } else {
      const regexp = globToRegExp(pattern);
      if (segments.some((segment) => regexp.test(segment))) return true;
    }
  }
  return false;
}

module.exports = {
  PART_PREFIX,
  DEFAULT_EXCLUDES,
  normalizeRel,
  safeJoin,
  isInside,
  joinRel,
  isExcluded,
};
