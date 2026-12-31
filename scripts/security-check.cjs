'use strict';
// lb-NewBridge 安全检查（可执行、机器可读结论）
// 用法：node scripts/security-check.cjs [--json]
// 退出码 0 = 全部通过；1 = 201 有未通过项（不要继续发布）

const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
}

function read(file) { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } }
function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}
const rel = (p) => path.relative(repoRoot, p).replace(/\\/g, '/');
const codeFiles = [
  ...walk(path.join(repoRoot, 'plugin')).filter((f) => /\.(c?js|mjs|html|css)$/.test(f)),
  ...walk(path.join(repoRoot, 'relay')).filter((f) => /\.(c?js|mjs|html|css)$/.test(f)),
];

// 1. 清单与权限
let manifest = null;
try { manifest = JSON.parse(read(path.join(repoRoot, 'plugin', 'plugin.json'))); } catch {}
const allowedPerm = new Set(['matches:read', 'storage', 'network', 'auth-window', 'notifications', 'events:in-game']);
const minimalPerm = new Set(['network', 'storage', 'events:in-game']);
check('plugin.json 可解析', !!manifest && manifest.id === 'lb-newbridge' && manifest.main === 'main.cjs');
check('插件权限为最小集合（network/storage/events:in-game）',
  !!manifest && Array.isArray(manifest.permissions) && manifest.permissions.every((p) => minimalPerm.has(p)) && manifest.permissions.every((p) => allowedPerm.has(p)),
  manifest && JSON.stringify(manifest.permissions));
check('插件 autoStart 开启', !!manifest && manifest.autoStart === true);

// 2. 危险代码
const dangerPatterns = [
  [/\beval\s*\(/, 'eval()'],
  [/new\s+Function\s*\(/, 'new Function()'],
  [/require\(\s*['"]node:vm['"]\s*\)|require\(\s*['"]vm['"]\s*\)/, 'vm 模块'],
  [/require\(\s*['"]node:child_process['"]\s*\)|require\(\s*['"]child_process['"]\s*\)/, 'child_process'],
  [/require\(\s*['"]node:net['"]\s*\)/, 'net 模块（原始 socket）'],
];
const dangerHits = [];
for (const f of codeFiles) {
  const text = read(f);
  for (const [re, label] of dangerPatterns) if (re.test(text)) dangerHits.push(`${rel(f)}: ${label}`);
}
// scripts/ 目录不做此检查（安装脚本本身用到 child_process 探测进程）
check('无 eval / new Function / vm / child_process / net 原始连接', dangerHits.length === 0, dangerHits.join('; '));

// 3. 硬编码密钥与凭据
const secretRe = /(sk-[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})/;
const secretHits = [];
for (const f of [...codeFiles, ...walk(path.join(repoRoot, 'scripts'))]) {
  if (secretRe.test(read(f))) secretHits.push(rel(f));
}
check('无硬编码密钥/令牌/私钥', secretHits.length === 0, secretHits.join('; '));

// 4. 运行时外联地址：只允许 127.0.0.1 / localhost / 占位示例
const externalUrls = [];
const urlRe = /https?:\/\/[A-Za-z0-9.-]+(?::\d+)?/g;
for (const f of codeFiles) {
  const text = read(f);
  let m;
  while ((m = urlRe.exec(text))) {
    const host = m[0].replace(/^https?:\/\//, '').split(/[/:]/)[0];
    if (host === '127.0.0.1' || host === 'localhost' || host.endsWith('workbuddy.link') || host.endsWith('w3.org')) continue;
    if (/\.(test|example|local)$/i.test(host)) continue;
    externalUrls.push(`${rel(f)}: ${m[0]}`);
  }
}
check('运行时无第三方外联域名（仅本地 127.0.0.1 / 发布后的 workbuddy 站点）', externalUrls.length === 0, externalUrls.join('; '));

// 5. 页面无外链资源（CSP 要求）
const cdnHits = [];
for (const f of codeFiles.filter((x) => /\.(html|css)$/.test(x))) {
  const text = read(f);
  if (/(src|href)\s*=\s*["']https?:\/\//i.test(text) || /@import\s+url\(\s*["']?https?:/i.test(text)) cdnHits.push(rel(f));
}
check('页面/CSS 无外链 CDN 资源', cdnHits.length === 0, cdnHits.join('; '));

// 6. relay 安全不变量
const relaySrc = read(path.join(repoRoot, 'relay', 'server.js'));
check('一机一码：MAX_DEVICES_PER_SESSION = 1', /MAX_DEVICES_PER_SESSION:\s*1\b/.test(relaySrc));
check('会话硬过期 8 小时', /SESSION_TTL_MS:\s*Number\(process\.env\.LB_SESSION_TTL_MS\)\s*\|\|\s*8\s*\*\s*60\s*\*\s*60\s*\*\s*1000/.test(relaySrc));
check('/bind 失败限流', /BIND_MAX_FAILS/.test(relaySrc) && /noteBindFail/.test(relaySrc) && /bindBlocked/.test(relaySrc));
check('观看/遥控/推送 token 三分离', ['x-view-token', 'x-control-token', 'x-push-token'].every((h) => relaySrc.includes(h)));
check('单活会话（新会话作废旧会话）', /expireSession\(old\)/.test(relaySrc));
check('/bind 设备数上限生效', /device_limit/.test(relaySrc));
check('remoteEnabled 关闭后撤销 controlToken', /remoteEnabled = body\.remoteEnabled/.test(relaySrc) && /controlToken = null/.test(relaySrc));

// 7. 依赖与体积
let pkg = null;
try { pkg = JSON.parse(read(path.join(repoRoot, 'relay', 'package.json'))); } catch {}
check('relay 零外部依赖', !!pkg && Object.keys(pkg.dependencies || {}).length === 0);
check('插件无 node_modules 依赖需求', !fs.existsSync(path.join(repoRoot, 'plugin', 'node_modules')));

// 8. 许可证
check('LICENSE 存在', fs.existsSync(path.join(repoRoot, 'LICENSE')));

// 9. 皮肤完整性
const skinDir = path.join(repoRoot, 'skins', 'leaguebuddy-standard');
check('标准皮肤完整（panel + viewer）', fs.existsSync(path.join(skinDir, 'panel', 'panel.html')) && fs.existsSync(path.join(skinDir, 'viewer', 'index.html')));

const failed = results.filter((r) => !r.ok);
if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ ok: failed.length === 0, total: results.length, passed: results.length - failed.length, failed: failed.length, results }, null, 2));
} else {
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? '  [' + r.detail + ']' : ''}`);
  console.log('');
  console.log(failed.length === 0
    ? `安全检查通过：共 ${results.length} 项，全部通过。`
    : `安全检查未通过：${failed.length} / ${results.length} 项失败，请修复后再发布。`);
}
process.exit(failed.length === 0 ? 0 : 1);
