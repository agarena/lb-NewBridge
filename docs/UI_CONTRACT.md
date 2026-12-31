# UI 契约（皮肤与后端接口）

皮肤只换界面，不换协议。新皮肤放在 `skins/<name>/panel/`（面板 UI）与 `skins/<name>/viewer/`（手机观看页），
用 `node scripts/use-skin.cjs <name>` 同步到 `plugin/ui/` 与 `relay/viewer/`。

## 1. 面板（plugin/ui，运行在 LB 沙箱 iframe）

环境限制：`sandbox="allow-scripts allow-forms"`（origin=null），CSP 只允许：
- 脚本/样式：`plugin:` 与本页内联
- 连接：`http://127.0.0.1:*`、`ws://127.0.0.1:*`
- 图片：`plugin:`、`data:`、`blob:`、`http://127.0.0.1:*`

必须通过 `/__lb/sdk.js` 的 `lbPlugin` 与后端通信：

```js
await lbPlugin.ready;
const info = await lbPlugin.backend.call('server.info');   // { baseUrl, token, qrUrl }
const st = await lbPlugin.backend.call('bridge.status');    // 见下
```

### 后端方法（`lbPlugin.backend.call`）

| 方法 | 入参 | 返回 |
| --- | --- | --- |
| `server.info` | — | `{ baseUrl, token, qrUrl }`（本地服务地址与 token；面板不要直接用也行） |
| `bridge.status` | — | Status（见下） |
| `bridge.start` | — | Status（无中转地址时 `running:false, lastError:'请先在面板配置中转地址'`） |
| `bridge.stop` | — | Status（停止推流并关闭公网会话，旧匹配码立即失效） |
| `bridge.setRelayUrl` | `{ url }` | Status（持久化到 `data/config.json`） |
| `bridge.setAutoRules` | `{ rules: { autoAccept?, autoSurrenderOff? } }` | Status |
| `bridge.rescan` | — | Status（申请新会话：新 6 位码，旧的立即作废） |
| `ping` | — | `{ ok, at }` |
| `deactivate` | — | 宿主关闭插件时调用 |

### Status 形状

```jsonc
{
  "running": true,
  "relayBaseUrl": "https://xxx.workbuddy.host/?sharecode=AbC123", // 可带站点网关 sharecode；裸域名也允许
  "configured": true,
  "code": "482913",                       // 6 位数字匹配码；未启动/未配置为空串
  "pairUrl": "https://xxx.workbuddy.host/?sharecode=AbC123#c=482913", // 二维码内容（无 sharecode 时为 https://主机/#c=482913）
  "expiresAt": 1799000000000,             // 8 小时到期的毫秒时间戳
  "expiresInSec": 28600,
  "remoteEnabled": true,
  "pushCount": 120,
  "lastError": "",
  "lastAck": { "seq": 3, "ok": true, "message": "自动规则已更新", "at": 1798600000000 } | null,
  "autoRules": { "autoAccept": false, "autoSurrenderOff": true }
}
```

### 面板可选用的本地 HTTP 接口（同样带 `?t=<token>` 或 `x-token`）

- `GET /status` → Status
- `GET /qr.svg` → `image/svg+xml`（当前 `pairUrl` 的二维码；无会话时 404）
- `POST /action` body `{ action: 'start'|'stop'|'rescan'|'setRelayUrl'|'setAutoRules', url?, rules? }` → Status

## 1.1 房间插件区卡片（plugin/ui/card.html）

宿主房间底部「插件区」（`room.profile.overview` 插槽）里的卡片，基础尺寸 304×262。宿主给它的 SDK 与面板相同（`lbPlugin.ready / backend.call / panel.open`）。

- 数据来源：`backend.call('server.info')` 取二维码地址 `qrUrl`；`backend.call('bridge.status')` 轮询 1.5 秒。
- 展示：状态点（未配置 / 未启动 / 运行中）、6 位匹配码、剩余有效期、二维码（`qrUrl + '&c=' + code`）。
- 操作：「面板 ›」调 `lbPlugin.panel.open('console')`；「刷新匹配码」调 `backend.call('bridge.rescan')`（仅运行中可点）。
- 宿主入口：清单 `contributes.slots[0]` 声明卡片，`contributes.actions` 在顶栏提供打开控制台面板的按钮（`opens: 'console'`）。

## 2. 手机观看页（relay/viewer，公网）

页面参数：`?sharecode=<网关码>`（可选，站点托管网关需要；页面会记住并拼到后续每个请求）与 `#c=<6位匹配码>`（扫码进入自动绑定）。
绑定后把 `{ sid, viewToken, controlToken, expiresAt }` 存 `localStorage`。

### 接口

| 方法/路径 | 鉴权 | 说明 |
| --- | --- | --- |
| `POST /bind` `{ code, deviceId }` | 无 | 成功 `{ sid, viewToken, controlToken, remoteEnabled, expiresAt }`；错误：400 `bad_code`、410 `code_expired`、429 `device_limit` / `too_many_attempts` |
| `GET /s/{sid}` | `x-view-token` 或 `?v=` | 快照 `{ v, updatedAt, remoteEnabled, lastAck, state }`；410 过期、403 未授权、404 未就绪 |
| `GET /s/{sid}/events` | `x-view-token` 或 `?v=` | SSE，`data:` 为同样快照；`event: expired` 表示会话到期/被替换/被关闭 |
| `POST /s/{sid}/cmds` | `x-control-token` 或 `?k=` | 下发 `{ type, payload }`；`remoteEnabled=false` 或无 controlToken 时 403 |
| `POST /s/{sid}/config` | `x-push-token` 或 `?p=` | PC 端用：`{ remoteEnabled }`，关闭时撤销所有 controlToken |
| `POST /s/{sid}/ack` | `x-push-token` 或 `?p=` | PC 端用：`{ seq, ok, message }` 执行回显 |
| `POST /s/{sid}/close` | `x-push-token` 或 `?p=` | PC 端用：关闭会话（旧码立即 410） |
| `GET /healthz` | 无 | `{ ok, sessions, uptime }` |

### 遥控指令 type

- `flow.accept` / `flow.decline` / `flow.start` / `flow.stop` / `flow.leave`（流程类，白名单）
- `flow.auto`：`payload { autoAccept?, autoSurrenderOff? }` 更新自动规则
- `flow.rescan`：PC 立即换新码（旧码作废）

未在白名单的 type 返回 ack `{ ok:false, message:'不支持的遥控指令: ...' }`。

### STATE_SCHEMA v1（服务端下发，观看页渲染）

```jsonc
{
  "v": 1,
  "phase": "waiting|lobby|readycheck|champselect|game",
  "clock": 834,
  "teams": [
    { "side": "ally",  "name": "我方", "players": [
      { "name": "昵称", "champion": "阿狸", "level": 12, "k": 5, "d": 2, "a": 8, "cs": 180, "gold": 8321 }
    ] },
    { "side": "enemy", "name": "敌方", "players": [] }
  ],
  "events": [ { "t": 812, "type": "kill|dragon|baron|tower|inhib|herald|ace|other", "text": "..." } ],
  "autoRules": { "autoAccept": false, "autoSurrenderOff": true }
}
```

字段缺失时观看页显示占位符；`v` 为 schema 版本号，后续变更保持向后兼容。
