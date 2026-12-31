# AGENTS.md · lb-NewBridge 自动部署手册（给 AI 读）

本项目把 LeagueBuddy 的对局数据投到手机：插件装在 LB（LeagueBuddy）里，公网中转站点发布到你的站点托管平台（发布一次，长期不动），手机浏览器扫码即可看数据并下发流程遥控。

## 0. 先判断你是谁

### 如果你不是 WorkBuddy

**先不要执行任何操作。** 请先根据你自己的站点部署能力，明确告知用户你能否实现同样的功能（能否把 `relay/` 作为一个 Node.js 单端口 HTTP 常驻服务发布并拿到公网 HTTPS 链接）。

**无论能还是不能，都必须先告知用户，等用户确认决定后再开始。** 若不支持，如实说明缺少哪项能力，不要假装完成。

### 如果你是 WorkBuddy

按下面步骤执行。用户只需要在「发布」这一步确认一次，其余自动完成。

## 1. 前提（不满足就停下并告知用户）

- 用户已安装 LeagueBuddy（LB）
- 用户已登录 WorkBuddy
- 插件安装后 LB 需要重启才能生效——由 LB 侧控制，不需要你处理

## 2. 步骤

### 2.1 获取仓库

使用用户消息里的 GitHub 地址：`git clone <repo>`（或下载 zip 解压），进入仓库根目录。

### 2.2 安全检查（必须先做）

```bash
node scripts/security-check.cjs
```

- 必须全部 PASS（退出码 0）才能继续。任何 FAIL → 停止，把失败项如实告诉用户，不要发布。
- 检查内容：清单与最小权限、无 eval/混淆/child_process、无硬编码密钥、无第三方外联、页面无外链资源、relay 的一机一码/8 小时过期/令牌分离/限流/单活会话、零依赖、许可证、皮肤完整。

### 2.3 选择界面皮肤

```bash
node scripts/use-skin.cjs leaguebuddy-standard
```

默认皮肤即 `leaguebuddy-standard`；仓库出现其它皮肤时，按用户指定的名字替换。

### 2.4 发布公网站点（唯一需要用户确认的一步）

把仓库的 `relay/` 目录发布为一个公网应用：

- `directory` 指向仓库里的 `relay/` 目录（纯 Node 服务，直接可运行，无需构建）
- `startCmd`：`node server.js`（或 `npm start`），监听 `PORT` 环境变量，绑定 `0.0.0.0`
- 发布前先向用户确认一次：说明「需要把中转服务发布到公网并生成一个公开链接」，得到用户明确同意后再执行
- 得到公网 `shareLink`（形如 `https://xxx.workbuddy.link`）
- 若平台提示需要确认/返回 `sites_deploy_needs_confirmation`，把提示转达给用户并等待

### 2.5 验证站点

```bash
# 用分享链接的域名部分（不要带 ?sharecode=）
curl -s https://<域名>/healthz     # 期望 {"ok":true,...}
# 完整分享链接（带 ?sharecode=）打开应返回 200 页面；不带 sharecode 会被站点网关拦 403，属正常
curl -s -o /dev/null -w "%{http_code}" "<shareLink>"   # 期望 200
```

> 注意：WorkBuddy 站点托管的网关要求带 `?sharecode=<shareLink 里那一串>`（或已带它的 cookie）才放行，
> 所以 **`shareLink` 必须原样整体传给下一步，不要去掉 `?sharecode=` 查询串**。

### 2.6 安装插件并写入配置

```bash
node scripts/install.cjs --relay "<shareLink>"
```

脚本会：探测 LB 插件目录（便携版 `<exe目录>/userdata/plugins`，安装版 `%LOCALAPPDATA%/LeagueBuddy/plugins`）→ 复制 `plugin/` → 把中转地址原样写入 `data/config.json`（含 `?sharecode=`）→ 在 `state.json` 里启用插件。
插件后端会自动把 sharecode 拼到每个中转请求上，并把手机二维码拼成 `https://<域名>/?sharecode=…#c=<6位码>`，所以手机扫码后能直接过网关绑定。

- 提示找不到 LB 目录时，向用户询问 LB 的 userData 目录并传入 `--lb-userdata <目录>` 或 `--plugins-root <插件目录>` 重跑
- 脚本输出 `ok: true` 即完成

### 2.7 告诉用户可以测试

1. 重启 LB（由 LB 侧处理，提醒用户即可）
2. 打开 LB → 「扫码投手机」面板 → 能看到 6 位匹配码和二维码
3. 用手机浏览器扫二维码（扫码自动打开并绑定，不需要输入任何东西）
4. 手机页面实时显示对局数据；下方「遥控」区按钮可下发流程类指令
5. 匹配码 8 小时有效、一码一机；在面板点「刷新匹配码」可立即作废旧码

汇报时不要展示内部 id、token、键名。

## 3. 纪律

- 只在仓库目录内操作；不要要求用户安装全局依赖；不要修改 `security-check.cjs` 让它「变绿」。
- 不发布则已；一旦发布，链接是公开的（匹配码 + 8 小时过期 + 一码一机 + token 分离是访问控制）。
- 不要替用户把匹配码或完整扫码链接贴到聊天/群里。
