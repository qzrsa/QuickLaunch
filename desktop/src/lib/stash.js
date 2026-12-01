'use strict';
/**
 * 桌面收纳：把桌面上的图标整批挪进一个专用文件夹，桌面就干净了。
 *
 * 为什么不是「隐藏桌面图标」（注册表 HideDesktopIcons）：
 *   那样文件还在桌面，只是看不见；从启动器启动没问题，但用户想找其中某个文件时
 *   得先去关掉隐藏，等于把麻烦转嫁出去。挪进文件夹则是**真的搬家**，随时能打开
 *   那个文件夹翻，也能一键还原。
 *
 * 设计约束（都是踩出来 / 想清楚的）：
 *   - 只搬，不删。任何一步失败都只跳过那一项，不半途删东西。
 *   - 目标重名 → 自动 `名字 (2).ext`，绝不覆盖已有文件。
 *   - 跨盘符（桌面在 D:、收纳目录在 C:）时 `rename` 会 EXDEV → 退回复制 + 删源。
 *   - 跳过 desktop.ini / thumbs.db / 以 . 或 ~$ 开头的（隐藏项、Office 临时文件），
 *     搬它们只会让资源管理器行为变怪。
 *
 * 本文件是纯逻辑（fs 可注入），主进程与 smoke 共用。
 */

const path = require('path');

const SKIP_NAMES = new Set(['desktop.ini', 'thumbs.db']);

/** 收纳目录的默认位置：用户主目录下的「桌面收纳」。不放在程序目录里 ——
 *  卸载安装版会连 data\ 一起删，桌面图标就真丢了。 */
function defaultDir(home) {
  return path.join(home, '桌面收纳');
}

/** 这个桌面条目值不值得搬。 */
function shouldStash(name) {
  if (!name) return false;
  const low = String(name).toLowerCase();
  if (SKIP_NAMES.has(low)) return false;
  if (name.startsWith('.') || name.startsWith('~$')) return false;   // 隐藏项 / Office 临时锁
  if (/\.tmp$/i.test(name)) return false;
  return true;
}

/** 列出待搬的名字（不含 desktop.ini 之类）。目录不存在 → 空数组。 */
function listEntries(dir, fs) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.filter(shouldStash);
}

/** 'a.txt' → ['a', '.txt']；没有扩展名 → [name, '']。 */
function splitName(name) {
  const i = name.lastIndexOf('.');
  if (i <= 0) return [name, ''];
  return [name.slice(0, i), name.slice(i)];
}

/** 在 dir 里给 name 找一个不撞车的名字。 */
function uniqueIn(dir, name, fs) {
  if (!fs.existsSync(path.join(dir, name))) return name;
  const [base, ext] = splitName(name);
  for (let n = 2; n < 1000; n++) {
    const cand = `${base} (${n})${ext}`;
    if (!fs.existsSync(path.join(dir, cand))) return cand;
  }
  const cand = `${base} (${Date.now()})${ext}`;
  return cand;
}

function copyDir(src, dst, fs) {
  fs.mkdirSync(dst, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    const s = path.join(src, name);
    const d = path.join(dst, name);
    const st = fs.statSync(s);
    if (st.isDirectory()) copyDir(s, d, fs);
    else fs.copyFileSync(s, d);
  }
}

/** rename；跨盘 / 权限挡住时退回复制 + 删源。返回 'rename' 或 'copy'。 */
function moveOne(src, dst, fs) {
  try {
    fs.renameSync(src, dst);
    return 'rename';
  } catch (e) {
    const code = (e && e.code) || '';
    if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'EACCES' && code !== 'EINVAL') throw e;
    const st = fs.statSync(src);
    if (st.isDirectory()) copyDir(src, dst, fs);
    else fs.copyFileSync(src, dst);
    if (st.isDirectory()) fs.rmSync(src, { recursive: true, force: true });
    else fs.unlinkSync(src);
    return 'copy';
  }
}

/**
 * 把 fromDir 里指定的名字搬到 toDir。
 * @param {object} [opts]
 * @param {object} [opts.fs]      注入的 fs（smoke 用假实现）
 * @param {(i:number,name:string,total:number)=>void} [opts.onEach]  每搬完一项回调一次（进度条用）
 * @returns {{ moved: {name:string,to:string}[], failed: {name:string,reason:string}[], toDir:string }}
 */
function moveEntries(fromDir, toDir, names, opts = {}) {
  const fs = opts.fs || require('fs');
  const onEach = typeof opts.onEach === 'function' ? opts.onEach : null;
  const out = { moved: [], failed: [], toDir };
  const list = (names || []).filter(Boolean);
  if (!list.length) return out;
  try { fs.mkdirSync(toDir, { recursive: true }); }
  catch (e) {
    for (const name of list) out.failed.push({ name, reason: (e && e.message) || String(e) });
    return out;
  }
  for (let i = 0; i < list.length; i++) {
    const name = list[i];
    const src = path.join(fromDir, name);
    const target = uniqueIn(toDir, name, fs);
    const dst = path.join(toDir, target);
    try {
      moveOne(src, dst, fs);
      out.moved.push({ name, to: dst });
    } catch (e) {
      out.failed.push({ name, reason: (e && e.message) || String(e) });
    }
    if (onEach) { try { onEach(i + 1, name, list.length); } catch { /* 进度回调出错不影响搬家 */ } }
  }
  return out;
}

/**
 * 收纳计划：桌面要不要搬、搬哪些。
 * @returns {{ names: string[], skipped: string[] }}
 */
function plan(desktopDir, fs) {
  let all;
  try { all = fs.readdirSync(desktopDir); } catch { all = []; }
  const names = all.filter(shouldStash);
  return { names, skipped: all.filter(n => !shouldStash(n)) };
}

module.exports = {
  defaultDir, shouldStash, listEntries, plan, moveEntries, uniqueIn, splitName, SKIP_NAMES,
};
