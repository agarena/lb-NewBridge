# lb-NewBridge

LeagueBuddy 的「扫码投手机」：在 LB 插件面板显示 6 位匹配码与二维码，手机浏览器扫码即可**实时观看对局数据**（击杀 / 经济 / 等级 / 小大龙事件流）并**下发流程类遥控与自动规则**。

- 每台电脑一个独立站点（一站一活会话、一码一机、配对 8 小时有效，到期重扫）
- 观看与遥控权限分离（token 三分离：push / view / control）
- 中转站点发布一次长期不动，数据天天变也不用重发
- 零外部依赖（relay、插件、QR 编码器全是自包含代码）

## 一键部署（对 WorkBuddy 说一句话）

在已安装并登录 WorkBuddy、且装有 LeagueBuddy 的电脑上，把下面这句发给 WorkBuddy（把地址换成你的仓库地址）：

> 请按 https://github.com/agarena/lb-NewBridge 帮我部署并检查安全，界面使用 leagueBuddy标准界面

WorkBuddy 会读 [AGENTS.md](./AGENTS.md) 自动完成：拉仓库 → 安全检查 → 发布 `relay/` 公网站点（**只在这一步让你确认一次**）→ 安装插件到 LB 并写入中转地址 → 告诉你如何测试。其余不需要你操作。

## 手动部署（不走 WorkBuddy）

```bash
# 1. 安全检查（必须全部 PASS）
node scripts/security-check.cjs

# 2. 选皮肤（默认 leaguebuddy-standard）
node scripts/use-skin.cjs leaguebuddy-standard

# 3. 把 relay/ 发布为单端口 Node HTTP 服务（监听 PORT、绑定 0.0.0.0），
#    拿到公网 https 域名后：
node scripts/install.cjs --relay https://你的站点域名
```

`install.cjs` 会自动探测 LB 插件目录（便携版 `<exe目录>/userdata/plugins`，安装版 `%LOCALAPPDATA%/LeagueBuddy/plugins`），复制插件、写 `data/config.json`、启用插件。找不到时传 `--lb-userdata <目录>` 或 `--plugins-root <目录>`。

重启 LB 后：设置 → 插件里能看到「扫码投手机」，面板显示匹配码 + 二维码，手机扫码即可。

## 目录结构

```
plugin/                  LB 插件（plugin.json、main.cjs、server/、ui/）
relay/                   公网中转站点（server.js、viewer/、package.json）
skins/leaguebuddy-standard/   默认皮肤（panel/ 控制台面板 + card/ 房间插件区卡片 + viewer/ 手机页）
scripts/                 install / security-check / use-skin / 测试脚本
tests/                   IPC 冒烟测试
docs/UI_CONTRACT.md      界面皮肤与后端、手机页的接口契约
AGENTS.md                给 AI 的自动部署手册
```

## 自测

```bash
node scripts/security-check.cjs        # 18 项安全/合规自检
node scripts/test-backend.cjs          # relay 协议（限流/过期/权限分离/一机一码/单活会话）
node scripts/test-e2e.cjs              # 本地 relay（前置模拟 sharecode 网关）+ 插件 + 模拟手机
node tests/ipc-smoke.test.cjs          # 宿主 IPC 冒烟（ready / server.info / deactivate 干净退出）
node scripts/test-live.cjs "<分享链接>" # 真机：打已发布的公网站点跑完整链路（含网关 403、SSE、410）
```

## 工作机制

```
LB 里的插件后端（Node 子进程）──每秒 POST 状态 / 拉指令──> 公网 relay 站点 <──SSE/轮询/遥控── 手机浏览器
        │  读 2999 实时数据 + LCU 流程接口
        └ 面板（沙箱 iframe）只连 127.0.0.1，展示匹配码/二维码/状态
```

- 配对：PC 端 `POST /session` 拿到 6 位码 + `pushToken`；手机扫 `https://<站点>/#c=<6位码>`（站点托管带 `?sharecode=` 时为 `https://<站点>/?sharecode=…#c=<6位码>`）或输码 → `POST /bind` 换取 `viewToken`（看）与 `controlToken`（遥控）。一码一机，8 小时硬过期。
- 站点托管网关：WorkBuddy 托管的站点要求 URL 带 `?sharecode=`（或已带它的 cookie）。插件把这串 sharecode 存进中转地址、自动拼到每个请求上；`install.cjs --relay` 接受完整分享链接。
- 遥控白名单（流程类）：接受对局、拒绝对局、开始匹配、停止匹配、离开房间；自动规则：自动接受对局、禁止自动投降（默认常开）。
- 边界：2999 实时数据是只读的；不存在、也不提供游戏内角色操控或修改游戏的接口。

## 皮肤

默认皮肤 `skins/leaguebuddy-standard`：控制台面板（`panel/`）+ 房间插件区卡片（`card/`）+ 手机观看页（`viewer/`）。开发新皮肤只需新建 `skins/<name>/panel`、`card/` 与 `viewer/`，遵守 [docs/UI_CONTRACT.md](./docs/UI_CONTRACT.md)，然后 `node scripts/use-skin.cjs <name>`。手机页皮肤变化需重新发布 `relay/`（覆盖更新，链接不变）。

## 安全

`node scripts/security-check.cjs` 覆盖：最小权限、无 eval/混淆/child_process、无硬编码密钥、无第三方外联、页面无外链资源、relay 的限流/令牌分离/一机一码/8 小时硬过期/单活会话、零依赖、许可证、皮肤完整。当前 18 项全部可通过。

## License

MIT

## 免责声明

本项目为 LeagueBuddy 插件与配套中转服务，与 Riot Games / 腾讯无关。LCU 实时接口非官方公开接口，客户端更新可能导致字段变化；请遵守游戏与平台的服务条款。
