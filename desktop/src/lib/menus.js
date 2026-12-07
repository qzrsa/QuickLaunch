'use strict';
/**
 * 原生右键菜单模板（纯数据，不依赖 electron，便于单测）。
 * click 返回「动作名」字符串，由主进程 popupMenu 回传给渲染层执行。
 *
 * 卡片动作： launch | elevate | folder | copy | fav | edit | multiselect | del
 * 分组动作： new | newgroup | rename | color:#rrggbb | del
 * 空白动作： new | newgroup | multiselect | scan | prune | settings
 */

const DEFAULT_COLORS = [
  { name: '蓝', value: '#3b6cf6' }, { name: '紫', value: '#7c5cff' },
  { name: '绿', value: '#12b886' }, { name: '橙', value: '#ff8a3d' },
  { name: '红', value: '#f2506e' }, { name: '青', value: '#14b8c4' },
  { name: '黄', value: '#f0b429' }, { name: '灰', value: '#8b8f9a' },
];

function cardMenuTemplate(item) {
  const t = (item && item.type) || 'app';
  const p = String((item && item.path) || '');
  const isUrl = t === 'url';
  const canFolder = !isUrl && !!p && !/^https?:/i.test(p) && t !== 'cmd';
  const canElevate = !isUrl && ['app', 'cmd', 'script'].includes(t);
  const missing = item && item._exists === false;

  const tpl = [{ label: missing ? '启动（路径可能不存在）' : '启动', click: () => 'launch' }];
  if (canElevate) tpl.push({ label: '以管理员身份运行', click: () => 'elevate' });
  tpl.push({ type: 'separator' });
  if (canFolder) tpl.push({ label: '打开所在位置', click: () => 'folder' });
  tpl.push({ label: '复制路径', click: () => 'copy' });
  tpl.push({ label: (item && item.favorite) ? '取消收藏' : '加入收藏', click: () => 'fav' });
  tpl.push({ label: '编辑…', click: () => 'edit' });
  tpl.push({ label: '多选编辑…', click: () => 'multiselect' });
  // ★ v2.0.27：桌面收纳组的项不给「删除」—— 文件是收纳搬进来的，删启动项会变孤儿，
  //   统一走「还原」。groupId 由渲染层 `Object.assign({}, f.i, { groupId: f.g.id })` 带进来。
  // ★★ v2.0.28：在「最近使用」里删除 = 只清这条记录（图标留在原分组），所以哪怕是收纳组的项，
  //   右键也得给「从最近使用移除」（inRecent 由渲染层带进来），否则用户清不掉这类记录。
  // ★★ v2.0.33：收纳项的真实归属已是分类组（groupId 不再等于 'stash'），
  //   所以渲染层额外带 `inStash`（来源=收纳 / 正停在收纳视图），两者任一命中都不给删除。
  const inRecent = !!(item && item.inRecent);
  const inStash = !!(item && (item.inStash || item.groupId === 'stash'));
  if (!(inStash && !inRecent)) {
    tpl.push({ type: 'separator' });
    tpl.push({ label: inRecent ? '从最近使用移除' : '删除', click: () => 'del' });
  }
  return tpl;
}

function groupMenuTemplate(info) {
  info = info || {};
  const colors = Array.isArray(info.colors) && info.colors.length ? info.colors : DEFAULT_COLORS;
  return [
    { label: `${info.icon || '📦'}  ${info.name || '分组'}`, enabled: false },
    { type: 'separator' },
    { label: '在此分组新建启动项', click: () => 'new' },
    { type: 'separator' },
    { label: '新建分组…', click: () => 'newgroup' },
    { label: '重命名分组…', click: () => 'rename' },
    {
      label: '更换颜色',
      submenu: colors.map(c => ({
        label: c.name,
        type: 'radio',
        checked: c.value === info.color,
        click: () => 'color:' + c.value,
      })),
    },
    { type: 'separator' },
    { label: `删除分组（含 ${info.count || 0} 项）`, click: () => 'del' },
  ];
}

function blankMenuTemplate() {
  return [
    { label: '新建启动项', click: () => 'new' },
    { label: '新建分组…', click: () => 'newgroup' },
    { type: 'separator' },
    { label: '多选编辑…', click: () => 'multiselect' },
    { type: 'separator' },
    { label: '扫描本机软件…', click: () => 'scan' },
    { label: '清理无效项…', click: () => 'prune' },
    { type: 'separator' },
    { label: '设置…', click: () => 'settings' },
  ];
}

module.exports = { cardMenuTemplate, groupMenuTemplate, blankMenuTemplate, DEFAULT_COLORS };
