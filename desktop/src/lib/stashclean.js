'use strict';
/**
 * 整理收纳目录：找出收纳文件夹里**该清掉的快捷方式**。
 *
 * 为什么需要（v2.0.30）：
 *   收纳是「搬家」。搬走之后卸载器就找不到那份快捷方式了（它只删桌面和开始菜单），
 *   所以卸载了软件、收纳目录里的 `.lnk` 还留着，成了打不开的死链；
 *   重装后再收纳撞名 → 攒出 `名字 (2).lnk` / `(3).lnk`。
 *   `pickName`（lib/stash.js）已经从源头止血，这里负责清理**历史遗留**。
 *
 * 两类可清理项：
 *   dead —— 目标是明确不存在的绝对路径（软件已卸载 / 装到了别的盘又拔掉了不算）。
 *   dup  —— 同一批里有多份指向**同一个目标 + 同一组参数**的快捷方式，
 *           且这一组里**存在不带编号的那份** —— 才清带编号的（保证清完还剩一个干净名字）。
 *           整组都是 `(2)`、`(3)`（原件已被删/已失效）就一条都不动：删下去只剩一个带编号的，
 *           既没变干净，又少了一个入口。
 *
 * ★★ 判据只认 `.lnk` / `.url`，别的一概不动：
 *   用户桌面上的文本文档、图片、自编译 exe 也可能撞名，但它们内容不同，
 *   合并就是丢数据。`pickName` 那边同理。
 * ★★ 解析不出目标的一律不动：UWP / Store 应用的 `.lnk` 目标是 AppUserModelID
 *   （`Microsoft.WindowsCalculator_8wekyb3d8bbwe!App`），不是路径；shell 命名空间
 *   （「控制面板」「此电脑」「回收站」）TargetPath 本来就是空的。追它们必误判。
 * ★ 纯函数，fs / 目标解析结果全部由调用方注入 —— 单测不用真建文件、也不 spawn PowerShell。
 */

const path = require('path');

/** 名字里带不带 `名字 (2)` 这种副本后缀。 */
const COPY_SUFFIX = /\s*[（(]\d+[)）]\s*(?=\.[^.]+$|$)/;

/** 该不该参与整理：只看快捷方式。 */
function isCleanable(name) {
  return /\.(lnk|url)$/i.test(String(name || ''));
}

/** `火绒 (2).lnk` → `火绒.lnk`（去掉副本编号，用于认「同一批」）。 */
function baseNameOf(name) {
  const s = String(name || '');
  const ext = path.extname(s);
  const stem = s.slice(0, s.length - ext.length);
  return stem.replace(COPY_SUFFIX, '').trim() + ext;
}

function normKey(s) {
  return String(s || '').replace(/\//g, '\\').replace(/\\+/g, '\\').toLowerCase().trim();
}

/** 一项的「身份」：同一个目标 + 同一组参数 = 同一个快捷方式。 */
function linkKey(target, args) {
  const t = normKey(target);
  if (!t) return '';
  return t + '|' + normKey(args);
}

/**
 * 目标是不是「明确已经不存在了」。
 * 三条同时满足才算：绝对路径 + statSync 明确 ENOENT/ENOTDIR + 所在盘当前在线。
 * 任何一条不满足都**不**判失效（宁可漏判，不可错删）。
 */
function isGone(target, statSync) {
  const p = String(target || '').trim().replace(/^"|"$/g, '');
  if (!p) return false;
  if (!(path.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p))) return false;   // AppUserModelID / 裸命令名
  if (/^\\\\/.test(p)) return false;                                      // 网络位置，连不上不代表没了
  const st = statSync || require('fs').statSync;
  const root = (p.match(/^([A-Za-z]):[\\/]/) || [])[1];
  if (root) {
    try { st(root.toUpperCase() + ':\\'); } catch { return false; }        // 盘没接入（U 盘拔了）
  }
  try { st(p); return false; } catch (e) {
    const code = (e && e.code) || '';
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

/**
 * 扫一遍。
 * @param {object} o
 * @param {Array<{name:string, target:string, args?:string}>} o.entries
 *        收纳目录里的条目。`target` 是解析出来的目标（解析不出传空串）。
 *        ★ 调用方应当只传 `isCleanable` 为真的项，少传了也只是少清。
 * @param {Function} [o.statSync]  注入的 stat
 * @returns {{
 *   dead: {name:string,target:string,reason:string}[],
 *   dup:  {name:string,target:string,keep:string}[],
 *   keep: string[]
 * }}
 */
function scan(entries, o = {}) {
  const st = o.statSync || require('fs').statSync;
  const list = (entries || []).filter(e => e && isCleanable(e.name));
  const dead = [];
  const dup = [];
  const keep = [];

  const alive = [];
  for (const e of list) {
    const target = String(e.target || '').trim();
    if (!target) { keep.push(e.name); continue; }        // 解析不出 → 绝不判失效，也绝不判重
    if (isGone(target, st)) {
      dead.push({ name: e.name, target, reason: '目标已不存在' });
      continue;
    }
    alive.push(e);
  }

  // 重复：按「目标 + 参数」分组。
  // ★★ 只有**这一组里存在不带编号的那份**时，才清带编号的 —— 保证清完还剩一个干净名字。
  //   整组都带编号（如 `星布谷地 (3).lnk` / `(4).lnk`，原件已失效被删）→ 一条都不动：
  //   删下去只能剩一个「带编号的」，既没变干净，又少了一个入口。
  //   干净名字之间若仍有多份（`WizTree.lnk` / `WizTree64.exe.lnk` 指向同一个 exe），
  //   照旧留一份、其余算重复。
  const groups = new Map();
  for (const e of alive) {
    const k = linkKey(e.target, e.args);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(e);
  }
  const pref = (n) => (COPY_SUFFIX.test(path.basename(String(n), path.extname(String(n)))) ? 1 : 0);
  for (const arr of groups.values()) {
    const clean = arr.filter(e => pref(e.name) === 0);
    if (!clean.length) { for (const e of arr) keep.push(e.name); continue; }

    const sortedClean = clean.slice().sort((a, b) =>
      (a.name.length - b.name.length) || (a.name < b.name ? -1 : 1));
    const best = sortedClean[0];
    keep.push(best.name);
    for (const d of sortedClean.slice(1)) dup.push({ name: d.name, target: d.target, keep: best.name });
    for (const e of arr) {
      if (pref(e.name) === 1) dup.push({ name: e.name, target: e.target, keep: best.name });
    }
  }

  return { dead, dup, keep };
}

/**
 * 拼一份给人看的清单。主进程按它渲染弹窗、也按它执行删除。
 * @returns {Array<{name, kind:'dead'|'dup', reason, keep?, level:'certain'}>}
 */
function toRows(result) {
  const rows = [];
  for (const d of (result && result.dead) || []) {
    rows.push({ name: d.name, kind: 'dead', reason: `目标已不存在：${d.target}`, level: 'certain' });
  }
  for (const d of (result && result.dup) || []) {
    rows.push({ name: d.name, kind: 'dup', reason: `与 ${d.keep} 指向同一个程序`, keep: d.keep, level: 'certain' });
  }
  return rows;
}

module.exports = { scan, toRows, isGone, isCleanable, baseNameOf, linkKey, COPY_SUFFIX };
