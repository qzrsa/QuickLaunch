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

/** 表的内容格式：rules（关键词表）｜steam（Steam 游戏库）｜steam-apps（Steam 非游戏应用库，v2.0.36）。 */
const STEAM_FORMAT = 'steam-games';
const STEAM_APPS_FORMAT = 'steam-apps';
/** 名字精确匹配时，归一化后短于这个长度的游戏名不参与（`V` / `140` / `Sin` 这类会误伤路径片段）。 */
const STEAM_NAME_MIN = 4;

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
    format: 'rules',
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
      format: (t.format === 'steam' || t.format === 'steam-apps') ? t.format : 'rules',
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

/**
 * 解析一张表内容（复用 classify.parseRules 解析关键词表；Steam 库 / 应用库单独解析）。
 * 支持三种格式：
 *   ① 关键词表：{ version?, rules: [{ group, icon?, match: [...] }] }
 *   ② Steam 游戏库：{ version?, updated?, games: { "appid": "游戏名", ... } }
 *      （带 "format":"steam-games" 或仅有 games 对象时按 Steam 游戏库识别）
 *   ③ Steam 应用库：{ version?, updated?, apps: { "appid": { name, type } | "应用名" } }
 *      （带 "format":"steam-apps" 或仅有 apps 对象时按 Steam 应用库识别）
 * 返回结果统一带 format = 'rules' | 'steam' | 'steam-apps'；Steam 两种库额外带
 * appids / names 两个 Set（已归一化，供 classify.matchSteam 做精确匹配）。不合法返回 null。
 */
function parseTable(text) {
  let o;
  try { o = JSON.parse(String(text || '')); } catch { return null; }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const noRules = !Array.isArray(o.rules);
  const looksSteam = o.format === STEAM_FORMAT
    || (noRules && o.games && typeof o.games === 'object' && !Array.isArray(o.games));
  if (looksSteam) return parseSteamObject(o);
  const looksApps = o.format === STEAM_APPS_FORMAT
    || (noRules && o.apps && typeof o.apps === 'object' && !Array.isArray(o.apps));
  if (looksApps) return parseSteamAppsObject(o);
  const r = classify.parseRules(String(text || ''));
  if (!r) return null;
  r.format = 'rules';
  return r;
}

/** 解析 Steam 游戏库（appid → 游戏名）。至少一条有效记录才算合法。 */
function parseSteamObject(o) {
  const games = o && o.games;
  if (!games || typeof games !== 'object' || Array.isArray(games)) return null;
  const entries = Object.entries(games);
  if (!entries.length) return null;
  const appids = new Set();
  const names = new Set();
  let count = 0;
  for (const [k, v] of entries) {
    const appid = String(k).trim();
    const label = String(v == null ? '' : v).trim();
    if (!/^\d+$/.test(appid) || !label) continue;
    count++;
    appids.add(appid);
    const norm = classify.normGameName(label);
    if (classify.usableGameName(label)) names.add(norm);
  }
  if (!count) return null;
  return {
    format: 'steam',
    version: Number(o.version) || 0,
    updated: typeof o.updated === 'string' ? o.updated.slice(0, 40) : '',
    count,
    appids,
    names,
  };
}

/** 解析 Steam 应用库（appid → { name, type }，兼容直接给字符串名称）。
 *  这些是**非游戏** Steam 条目（DLC / 演示 / 工具 / 原声 / 视频 / Wallpaper Engine / Blender…），
 *  命中后归「软件」而不是「游戏」。至少一条有效记录才算合法。 */
function parseSteamAppsObject(o) {
  const apps = o && o.apps;
  if (!apps || typeof apps !== 'object' || Array.isArray(apps)) return null;
  const entries = Object.entries(apps);
  if (!entries.length) return null;
  const appids = new Set();
  const names = new Set();
  let count = 0;
  for (const [k, v] of entries) {
    const appid = String(k).trim();
    if (!/^\d+$/.test(appid)) continue;
    let label = '';
    if (typeof v === 'string') label = v;
    else if (v && typeof v === 'object' && typeof v.name === 'string') label = v.name;
    label = label.trim();
    if (!label) continue;
    count++;
    appids.add(appid);
    if (classify.usableGameName(label)) names.add(classify.normGameName(label));
  }
  if (!count) return null;
  return {
    format: 'steam-apps',
    version: Number(o.version) || 0,
    updated: typeof o.updated === 'string' ? o.updated.slice(0, 40) : '',
    count,
    appids,
    names,
  };
}

/** 兼容旧调用：只解析关键词表（不识别 Steam 库）。 */
function parseRulesOnly(text) {
  return classify.parseRules(text);
}

/** 单张表内容的统计（给列表显示「N 组 / M 个关键词」「N 个游戏」或「N 个应用」）。 */
function statsOf(parsed) {
  if (parsed && parsed.format === 'steam') {
    return { groupCount: 0, termCount: 0, steamCount: Number(parsed.count) || 0, appCount: 0 };
  }
  if (parsed && parsed.format === 'steam-apps') {
    return { groupCount: 0, termCount: 0, steamCount: 0, appCount: Number(parsed.count) || 0 };
  }
  const rules = (parsed && Array.isArray(parsed.rules)) ? parsed.rules : [];
  const groups = new Set();
  let terms = 0;
  for (const r of rules) {
    if (!r) continue;
    groups.add(r.group);
    if (Array.isArray(r.match)) terms += r.match.length;
  }
  return { groupCount: groups.size, termCount: terms, steamCount: 0, appCount: 0 };
}

/**
 * 合并若干张已解析的表 → classify 引擎能吃的规则对象。
 *   - 关键词表：按传入顺序拼进 rules（顺序就是优先级，靠前的先命中）
 *   - Steam 游戏库表：合并成 steam 索引（命中归「游戏」）
 *   - Steam 应用库表：合并成 steamApps 索引（命中归「软件」，v2.0.36）
 *   - 空表/坏表跳过；全部没有内容时返回 { version: 0, rules: [] }
 */
function mergeRules(parts) {
  const rules = [];
  let version = 0;
  let steam = null;
  let steamApps = null;
  for (const p of (parts || [])) {
    if (!p) continue;
    if (p.format === 'steam' || p.format === 'steam-apps') {
      const key = p.format === 'steam' ? 'steam' : 'steamApps';
      let slot = key === 'steam' ? steam : steamApps;
      if (!slot) {
        slot = { appids: new Set(), names: new Set(), count: 0 };
        if (key === 'steam') steam = slot; else steamApps = slot;
      }
      for (const a of p.appids || []) slot.appids.add(a);
      for (const n of p.names || []) slot.names.add(n);
      slot.count += Number(p.count) || 0;
      const v = Number(p.version) || 0;
      if (v > version) version = v;
      continue;
    }
    if (!Array.isArray(p.rules)) continue;
    const v = Number(p.version) || 0;
    if (v > version) version = v;
    for (const r of p.rules) {
      if (!r || typeof r.group !== 'string' || !Array.isArray(r.match) || !r.match.length) continue;
      rules.push({ group: r.group, icon: r.icon || '📦', match: r.match.slice() });
    }
  }
  const out = { version, rules };
  if (steam) out.steam = steam;
  if (steamApps) out.steamApps = steamApps;
  return out;
}

module.exports = {
  OFFICIAL_ID, OFFICIAL_NAME, MAX_TABLES, MAX_NAME, KIND_LABEL,
  STEAM_FORMAT, STEAM_APPS_FORMAT, STEAM_NAME_MIN,
  cleanName, tableNameFromSource, officialTable, normalizeTables,
  validateSource, makeTableId, parseTable, parseRulesOnly, parseSteamObject, parseSteamAppsObject,
  statsOf, mergeRules,
};
