# agent-autoloop-wecom

把 [agent-autoloop](https://github.com/KKKKhazix/agent-autoloop) 的卡片发到**企业微信智能机器人**（长连接 API 模式），在企微里**点按钮拍板**，或直接发消息交给 Agent 对话。

零运行时依赖，Node 24 直接跑 `channel.ts`。长连接用内置的最小 WebSocket 客户端（`src/wsclient.ts`，原始 `node:https` upgrade）——Node 原生 undici WebSocket 与企微 openws 端点握手会失败（close 1006），故不用它。协议依据企微官方[长连接文档](https://developer.work.weixin.qq.com/document/path/101833)与官方 SDK [@wecom/aibot-node-sdk](https://github.com/WecomTeam/aibot-node-sdk)。

## 它和群机器人 Webhook 的区别

| | 智能机器人长连接（本插件） | 群机器人 Webhook（内置 webhook） |
|---|---|---|
| 发卡片 | ✅ 按钮交互卡片 / Markdown | ✅ 纯文字 |
| 在企微里拍板 | ✅ 点按钮，或回序号 | ❌ 只能点链接跳浏览器 |
| 自由对话（发消息给 Agent） | ✅ | ❌ |
| 公网地址 | 不要（长连接） | 要（手机能打开的 publicUrl） |
| 保活 | 不要（心跳/重连自动） | 不要 |

## 前提

- Node.js 24+，已装好 agent-autoloop。
- 你是企微管理员，能创建智能机器人。
- **同一机器人同一时间只能有一处长连接**，通道只在一台电脑跑。
- 主动推送要求你**先在企微里给机器人发过一条消息**（一次性前提，不是 24 小时滚动窗口）。

## 安装

```bash
agent-autoloop add https://github.com/xuanyuanli/agent-autoloop-wecom.git
```

`add` 只克隆、不装依赖（运行时零依赖）。插件名即 `agent-autoloop-wecom`。

## 配置

### 1. 创建机器人拿凭证

企微管理后台 → 安全与管理 → 管理工具 → 智能机器人 → 创建机器人 → 手动创建 → 底部切「API 模式创建」；可见范围设你自己；API 配置 → 连接方式选「使用长连接」；点 Secret 的「点击获取」拿 **BotID** 和 **Secret**；保存。

### 2. 生成通道密钥并写 config.json

```bash
agent-autoloop key new channel wecom
```

`~/.agent-autoloop/config.json` 的 `channels` 加：

```json
"wecom": {
  "use": "agent-autoloop-wecom",
  "key": "刚生成的通道密钥",
  "botId": "机器人的 BotID",
  "secret": "长连接 Secret",
  "user": "你的企微 userid"
}
```

`user` 是你的企微 userid（管理后台通讯录里你的账号），用来过滤消息（只处理你发的）和确定单聊会话。

可选参数：`wsUrl`（默认 `wss://openws.work.weixin.qq.com`）、`hubUrl`、`sourceKey`（默认读 config.json 的 `source.key`）、`mediaDir`、`state`（状态文件路径）、`cards`（`auto`/`buttons`/`text`，默认 auto）。

### 3. rules.json 登记通道

```json
"channels": {
  "wecom": { "name": "企微", "answerers": ["你的企微 userid"] }
}
```

自由对话需要一条规则接 `wecom.message` 事件（`when.types: ["wecom.message"]`、`channels: ["wecom"]`、`resume: true`）。来源 `local` 要登记，`config.json` 顶层要有 `source.key`（通道用它投递对话事件）。

### 4. 重启并验收

```bash
agent-autoloop check
agent-autoloop service install
agent-autoloop doctor
```

先在企微里给机器人发一句话（开通主动推送），再触发一张卡片验收。

## 交互

- **决策卡（ask）**：内容短时装成按钮交互卡片；企微按钮只渲染约 4 字符，故按钮放序号，完整选项列在按钮上方编号列表里，点按钮拍板，卡片原地更新成「你选了…」。内容长（标题>26 字、正文>500 字、选项>6 个或过长）时降级成完整 Markdown + 编号选项，回序号拍板。两种形式都接受序号回复。建议规则要求选项里含「不处理」（搁置结案）。
- **序号回复**：纯数字 `2`（只开着一张卡时）、`#12 2`、`#12 2 补充说明`。整句刚好是某选项原文也行。`2 补充说明` 这种没有 `#` 的是聊天，卡还留着。
- **通知卡（notice）与日常对话分开**：日常对话规则（默认 `企微对话` / `微信对话`，可通过 `chatRule` / `chatRules` 覆盖）直接发自然对话正文，不带 `#序号` 和规则名头；自动化任务的汇报/通知自动带 `> 📋 **规则名** · #序号` 头部与加粗标题，在同一个企微窗口里一眼区分日常聊天和后台自动化报告。
- **决策卡与跟进带序号**：交互卡片副标题注明来源规则与 `#序号`，Markdown 决策卡带 `> ⚖️ **规则名** · 待拍板` 与 `**#序号 标题**`，结果/跟进消息前缀 `#序号 标题 · 已执行：…`，便于追溯和用 `#序号` 回复。
- **自由对话**：你发的普通文字转成 `wecom.message` 事件交给对话规则。图片/文件/视频先下载解密存到本机 `wecom-media/`，回「等待后续文字指令」，下一条文字到来时把本机路径一起交给 Agent。语音直接用转写文本。
- **拍板后**：卡片更新或跟进消息告诉你「已执行：…」。

## 开发与测试

```bash
npm install
npm run typecheck
npm test
```

测试零真实凭证：假中台（HTTP）+ 假企微长连接服务端（`ws`，仅 devDependency）验证收发/拍板/卡片更新/媒体解密；另有 render / media 纯函数单测。CI 在 ubuntu + windows、Node 24 跑 typecheck + test。

## 状态与媒体

- `~/.agent-autoloop/wecom-state.json`：开着的卡片（重启后序号回复仍能匹配）、暂存媒体、已见 msgid 去重。
- `~/.agent-autoloop/wecom-media/`：收到的媒体，自动清理 7 天前文件。

## License

MIT
