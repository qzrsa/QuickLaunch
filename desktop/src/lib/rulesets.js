'use strict';
/**
 * 分类规则表管理（纯函数，零 electron 依赖，方便单测）。
 *
 * v2.0.34 起「分类规则」不再是写死的单一云端 classify.json，而是一张**规则表列表**：
 *   - 官方表（id = official，kind = github，地址指向仓库 main 分支的 classify.json）：默认启用、永远排第一、不可移除（可关闭）
 *   - 第三方表（kind = url 网络地址 / file 本地 JSON 文件）：用户手动添加，逐张启用或关闭
 *
 * 合并语义：**启用的表按列表顺序**把各自 rules 拼在一起，交给 classify 引擎按顺序匹配，
 * 命中第一个就停 —— 所以排在前面的表优先（官方表永远最先）。
 * ★ 表项只存元数据；规则内容缓存在 `data/rules/<id>.json`（由主进程读写，见 main.js）。
 */

const classify = require('./classify');

const OFFICIAL_ID = 'official';
const OFFICIAL_NAME = '官方规则表（GitHub）';
const MAX_TABLES = 20;
const MAX_NAME = 60;

const KIND_LABEL = { github: '官方 GitHub', url: '网络', file: '本地' };

/** 去掉首尾空白并截断到 60 字。 */
function cleanName(n) {
  return String(n == null ? '' : n).trim().slice(0, MAX_NAME);
}

/** 按来源给未命名的新表起个默认名：本地用文件名、网络用域名或文件名。 */
function tableNameFromSource(kind, source) {
  const s = String(source || '').trim();
  if (kind === 'file') {
    const base = s.replace(/\\/g, '/').split('/').filter(Boolean).pop() || '';
    return cleanName(base.replace(/\.json$/i, '')) || '本地规则表';
  }
  try {
    const u = new URL(s);
    const file = (u.pathname || '').split('/').filter(Boolean).pop() || '';
    if (file && /\.json$/i.test(file)) return cleanName(file.replace(/\.json$/i, '')) || '网络规则表';
    return cleanName(u.hostname) || '网络规则表';
  } catch {
    return '网络规则表';
  }
}

/** 官方表条目的标准形态。 */
function officialTable(officialUrl) {
  return {
    id: OFFICIAL_ID,
    name: OFFICIAL_NAME,
    kind: 'github',
    source: String(officialUrl || '').trim(),
    enabled: true,
  };
}

/**
 * 归一化规则表列表：
 *   - 官方表永远存在、永远排第一；保留用户改过的名字 / 开关 / 来源（来源空则补官方地址）
 *   - 第三方只允许 kind = url / file；source 必填（url 必须 http/https）；非法项丢弃
 *   - id 去重；enabled 非 false 即开
 * 不修改入参。
 */
function normalizeTables(list, officialUrl) {
  const arr = Array.isArray(list) ? list : [];
  let found = null;
  for (const t of arr) {
    if (t && typeof t === 'object' && t.id === OFFICIAL_ID) { found = t; break; }
  }
  const off = officialTable(found && found.source ? found.source : officialUrl);
  if (found) {
    off.name = cleanName(found.name) || OFFICIAL_NAME;
    off.enabled = found.enabled !== false;
  }
  const out = [off];
  const seen = new Set([OFFICIAL_ID]);
  for (const t of arr) {
    if (!t || typeof t !== 'object') continue;
    const id = String(t.id || '').trim();
    if (!id || seen.has(id)) continue;
    let kind = '';
    if (t.kind === 'file') kind = 'file';
    else if (t.kind === 'url') kind = 'url';
    if (!kind) continue;                      // 第三方表只能是 url / file（github 专属官方）
    const source = String(t.source || '').trim();
    if (!source) continue;
    if (kind === 'url' && !/^https?:\/\//i.test(source)) continue;
    seen.add(id);
    out.push({
      id,
      name: cleanName(t.name) || tableNameFromSource(kind, source),
      kind,
      source,
      enabled: t.enabled !== false,
    });
  }
  return out;
}

/** 校验新表的来源（添加时用）。 */
function validateSource(kind, source) {
  const s = String(source || '').trim();
  if (!s) return { ok: false, msg: kind === 'file' ? '请选择本地规则表文件' : '请填写规则表地址' };
  if (kind === 'file') return { ok: true };
  if (!/^https?:\/\//i.test(s)) return { ok: false, msg: '网络规则表地址要以 http:// 或 https:// 开头' };
  try { new URL(s); } catch { return { ok: false, msg: '网络规则表地址不合法' }; }
  return { ok: true };
}

/** 生成不撞车的第三方表 id（纯函数：now 由调用方传，测试可固定）。 */
function makeTableId(existing, now) {
  const used = new Set((existing || []).map(t => t && t.id));
  const base = 't-' + (Number(now) || 0).toString(36);
  let id = base;
  let n = 2;
  while (used.has(id)) id = base + '-' + (n++);
  return id;
}

/** 解析一张规则表内容（复用 classify.parseRules 的唯一实现）。 */
function parseTable(text) {
  return classify.parseRules(text);
}

/** 单张表内容的统计（给列表显示「N 组 / M 个关键词」）。 */
function statsOf(parsed) {
  const rules = (parsed && Array.isArray(parsed.rules)) ? parsed.rules : [];
  const groups = new Set();
  let terms = 0;
  for (const r of rules) {
    if (!r) continue;
    groups.add(r.group);
    if (Array.isArray(r.match)) terms += r.match.length;
  }
  return { groupCount: groups.size, termCount: terms };
}

/**
 * 合并若干张已解析的表 → 一张 classify 引擎能吃的规则表。
 * ★ 顺序就是优先级：靠前的表先匹配（调用方按列表顺序传 parts）。
 * 空表/坏表跳过；全部没有内容时返回 { version: 0, rules: [] }（引擎照常只走确定性规则）。
 */
function mergeRules(parts) {
  const rules = [];
  let version = 0;
  for (const p of (parts || [])) {
    if (!p || !Array.isArray(p.rules)) continue;
    const v = Number(p.version) || 0;
    if (v > version) version = v;
    for (const r of p.rules) {
      if (!r || typeof r.group !== 'string' || !Array.isArray(r.match) || !r.match.length) continue;
      rules.push({ group: r.group, icon: r.icon || '📦', match: r.match.slice() });
    }
  }
  return { version, rules };
}

module.exports = {
  OFFICIAL_ID, OFFICIAL_NAME, MAX_TABLES, MAX_NAME, KIND_LABEL,
  cleanName, tableNameFromSource, officialTable, normalizeTables,
  validateSource, makeTableId, parseTable, statsOf, mergeRules,
};
