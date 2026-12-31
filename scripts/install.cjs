'use strict';
// 把 lb-newbridge 插件安装到 LeagueBuddy 插件目录，并写入中转地址配置。
// 用法：
//   node scripts/install.cjs --relay https://xxx.workbuddy.link
//   node scripts/install.cjs --relay <url> --plugins-root <LB userData>/plugins
// 探测顺序：--plugins-root > --lb-userdata > LEAGUEBUDDY_USERDATA > 运行中的 LeagueBuddy.exe 同级 userdata/ > %LOCALAPPDATA%/LeagueBuddy

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const repoRoot = path.join(__dirname, '..');
const pluginSrc = path.join(repoRoot, 'plugin');
const PLUGIN_ID = 'lb-newbridge';

function arg(name) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : '';
}
function flag(name) { return process.argv.includes('--' + name); }

function runningExeDir() {
  if (process.platform !== 'win32') return '';
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-Command',
      "(Get-Process LeagueBuddy -ErrorAction SilentlyContinue | Select-Object -First 1).Path"], { timeout: 4000 }).toString().trim();
    return out ? path.dirname(out) : '';
  } catch { return ''; }
}

function detectPluginsRoot() {
  const explicit = arg('plugins-root');
  if (explicit) return { root: path.resolve(explicit), source: '--plugins-root' };
  const userdata = arg('lb-userdata') || process.env.LEAGUEBUDDY_USERDATA;
  if (userdata) return { root: path.join(path.resolve(userdata), 'plugins'), source: 'userdata' };
  const exeDir = runningExeDir();
  if (exeDir) {
    const portable = path.join(exeDir, 'userdata', 'plugins');
    return { root: portable, source: 'portable-exe' };
  }
  const local = process.env.LOCALAPPDATA || process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return { root: path.join(local, 'LeagueBuddy', 'plugins'), source: 'localappdata' };
}

function copyDir(src, dst, skip = new Set()) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(s, d, skip);
    else fs.copyFileSync(s, d);
  }
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function main() {
  const relayRaw = arg('relay') || process.env.LB_RELAY_URL || '';
  let relayBaseUrl = relayRaw.trim().replace(/\/+$/, '');
  let relayWarn = '';
  if (relayBaseUrl) {
    let u = null;
    try { u = new URL(relayBaseUrl); } catch {}
    if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:')) {
      console.error('中转地址无效，应为 https://...');
      process.exit(1);
    }
    const local = /^(127\.0\.0\.1|localhost)$/i.test(u.hostname);
    if (u.protocol !== 'https:' && !local) relayWarn = '中转地址不是 HTTPS，公网部署请使用 HTTPS';
  }
  if (!fs.existsSync(path.join(pluginSrc, 'plugin.json'))) {
    console.error('找不到 plugin/plugin.json，请在仓库根目录运行');
    process.exit(1);
  }

  const { root: pluginsRoot, source } = detectPluginsRoot();
  const targetDir = path.join(pluginsRoot, PLUGIN_ID);
  const dry = flag('dry-run');

  // 升级保留 data/、cache/
  copyDir(pluginSrc, targetDir, new Set(['data', 'cache', 'tests', 'node_modules']));

  const dataDir = path.join(targetDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const configFile = path.join(dataDir, 'config.json');
  const cfg = readJson(configFile, {});
  if (relayBaseUrl) cfg.relayBaseUrl = relayBaseUrl;
  if (!cfg.autoRules) cfg.autoRules = { autoAccept: false, autoSurrenderOff: true };
  fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2) + '\n', 'utf8');

  // 在宿主 state.json 中启用本插件（保留其它插件状态）
  const stateFile = path.join(pluginsRoot, 'state.json');
  const state = readJson(stateFile, { version: 1, plugins: {} });
  if (!state.plugins || typeof state.plugins !== 'object') state.plugins = {};
  const prev = state.plugins[PLUGIN_ID] || {};
  state.plugins[PLUGIN_ID] = { ...prev, enabled: true };
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2) + '\n', 'utf8');

  const result = {
    ok: true,
    dryRun: dry,
    pluginId: PLUGIN_ID,
    installedTo: targetDir,
    pluginsRoot,
    detectedBy: source,
    relayBaseUrl: cfg.relayBaseUrl || '',
    configured: !!cfg.relayBaseUrl,
    stateFile,
    hints: [
      cfg.relayBaseUrl ? '' : '未提供中转地址，请重新运行并加 --relay <https://域名>',
      relayWarn,
      '插件已写入并启用；LB 重启后生效并按配置自动开始推流',
    ].filter(Boolean),
  };
  console.log(JSON.stringify(result, null, 2));
}

main();
