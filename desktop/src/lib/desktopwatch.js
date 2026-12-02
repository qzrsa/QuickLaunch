'use strict';
/**
 * 桌面新增图标自动同步 —— 纯逻辑（可注入 fs，便于 smoke 离线单测）。
 *
 * 设计要点：
 * - 只做「检测新增」，不碰删除：删除交给「启动项维护 → 清理无效项」（手动）。
 * - 低频轮询（主进程 2.5s 一次）读桌面目录文件名集合、跟上次 diff，开销可忽略。
 * - 三档过滤（优先级从高到低）：
 *   ① `all`  = 「同步所有文件」开关 → 什么都不筛（desktop.ini 也收，这是它字面意思）
 *   ② `stash` = 「新图标直接收进收纳」开着时 → 用**收纳那套规则**（全格式、含文件夹，
 *      只跳 desktop.ini / Thumbs.db / 隐藏 / `~$` / `.tmp`）。
 *      ★★ 这一档必须有（v2.0.24）：桌面收纳的承诺是"桌面从此一直是空的"，而以前同步只认
 *      `.lnk/.url/.exe/.appref-ms` 四种 —— 桌面上的 txt / png / 文件夹永远留在那儿，
 *      与那句承诺直接矛盾。
 *   ③ 默认 → 只认桌面「图标/快捷方式」常见的扩展名，跳过隐藏/临时文件。
 *
 * ★★ 本模块**只负责"新出现的东西要不要收"**。"已经躺在桌面/收纳目录里、启动器却不知道"
 *   的漏网项由「补全未识别的项」负责（`lib/stashsync.js`）—— 轮询只能看见"变化"，
 *   程序没运行时放上去的东西它天生看不见，别再指望它去对账。
 */

const path = require('path');

/**
 * 默认（严格）模式下认的扩展名 —— 桌面「图标/快捷方式」的全集。
 * ★ v2.0.24 补齐 `.website` / `.pif` / `.scf` / `.cda`：它们同样是双击就能打开东西的
 *   shell 快捷方式（`.website` 是 IE 固定站点，`.pif` 是老式 DOS 快捷方式），
 *   以前白名单漏了它们 → 桌面上摆着、启动器里永远没有。
 */
const WATCH_EXT = ['.lnk', '.url', '.exe', '.appref-ms', '.website', '.pif', '.scf', '.cda'];

/** 系统垃圾文件（哪一档都不收，`all` 除外）。 */
const JUNK_NAMES = ['desktop.ini', 'thumbs.db', '.ds_store'];

/**
 * 是不是系统垃圾 / 隐藏 / 临时文件。`all` 模式不看这个。
 * @param {string} name
 * @param {boolean} isDir
 */
function isJunk(name, isDir) {
  const s = String(name || '');
  if (!s) return true;
  const low = s.toLowerCase();
  if (JUNK_NAMES.includes(low)) return true;
  if (s.startsWith('.') || s.startsWith('~')) return true;   // 隐藏项 / Office 临时锁文件
  if (!isDir && /\.(tmp|temp|part|crdownload)$/.test(low)) return true;
  return false;
}

/**
 * 判断一个新出现在桌面的条目是否该同步。
 * @param {string} name 文件名（不含目录）
 * @param {{all?: boolean, stash?: boolean, isDir?: boolean}} [opt]
 */
function shouldSync(name, opt = {}) {
  if (opt.all) return true;                       // ① 同步所有文件：字面意思，不筛
  const isDir = !!opt.isDir;
  if (isJunk(name, isDir)) return false;
  if (opt.stash) return true;                     // ② 接管桌面：与收纳同一套规则（全格式 + 文件夹）
  if (isDir) return false;                        // ③ 默认不自动收文件夹（可能一整个大目录）
  return WATCH_EXT.includes(path.extname(String(name)).toLowerCase());
}

/**
 * 读桌面目录，返回 `Map<文件名, 是否文件夹>`。
 * @param {string} dir 桌面目录绝对路径
 * @param {object} fs  fs 模块（可注入）
 * @returns {Map<string, boolean>}
 */
function snapshot(dir, fs) {
  const map = new Map();
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return map; }   // 目录读不到（被删/权限）就空，别让轮询炸掉
  for (const e of entries) {
    let isDir = false;
    try { isDir = e.isDirectory(); } catch { isDir = false; }
    map.set(e.name, isDir);
  }
  return map;
}

/**
 * 计算新增：新快照里有、旧快照里没有的名字。
 * @param {Map<string,boolean>|Set<string>} prev
 * @param {Map<string,boolean>|Set<string>} cur
 * @returns {string[]}
 */
function diffNew(prev, cur) {
  const added = [];
  for (const name of cur.keys()) if (!prev.has(name)) added.push(name);
  return added;
}

module.exports = { shouldSync, isJunk, snapshot, diffNew, WATCH_EXT, JUNK_NAMES };
