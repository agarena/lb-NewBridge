'use strict';
// 切换界面皮肤：把 skins/<name>/panel 与 card 同步到 plugin/ui，viewer 同步到 relay/viewer。
// 用法：node scripts/use-skin.cjs leaguebuddy-standard

const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const name = process.argv[2] || 'leaguebuddy-standard';
const skinDir = path.join(repoRoot, 'skins', name);

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

function cleanDir(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    fs.rmSync(path.join(dir, entry.name), { recursive: true, force: true });
  }
}

if (!fs.existsSync(skinDir)) {
  console.error(`皮肤不存在：${skinDir}`);
  console.error('可用皮肤：' + (fs.existsSync(path.join(repoRoot, 'skins'))
    ? fs.readdirSync(path.join(repoRoot, 'skins')).join(', ')
    : '无'));
  process.exit(1);
}

const panelSrc = path.join(skinDir, 'panel');
const viewerSrc = path.join(skinDir, 'viewer');
const cardSrc = path.join(skinDir, 'card');
const panelDst = path.join(repoRoot, 'plugin', 'ui');
const viewerDst = path.join(repoRoot, 'relay', 'viewer');

if (!fs.existsSync(panelSrc)) { console.error(`皮肤缺少 panel/：${panelSrc}`); process.exit(1); }
if (!fs.existsSync(viewerSrc)) { console.error(`皮肤缺少 viewer/：${viewerSrc}`); process.exit(1); }
if (!fs.existsSync(cardSrc)) { console.error(`皮肤缺少 card/：${cardSrc}`); process.exit(1); }

cleanDir(panelDst);
cleanDir(viewerDst);
copyDir(panelSrc, panelDst);
copyDir(cardSrc, panelDst);
copyDir(viewerSrc, viewerDst);
console.log(`已切换皮肤：${name} -> plugin/ui (panel + card), relay/viewer`);
