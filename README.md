# Trae CN 提供商 · 版本自适应

把字节的 **Trae CN** 接成 Agent2API 的原生提供商。和现有两个 Trae 插件最大的区别：
**客户端版本号从本机安装的 Trae CN 里读，不写死**。

- 协议：Agent2API 脚本插件（magpie / OpenCode v1 auth provider）
- provider id：`trae-cn-ide`（不叫 `trae` / `trae-cn`，那两个已被现有插件占用）
- 形态：纯 ESM，无依赖，不需要编译，不需要 node_modules

## 为什么需要它

Trae 用「客户端版本号」决定一个客户端能做什么。版本号写死会出两类问题：
1. **丢模型**。模型目录按客户端版本下发。`0.1.69` 拿到的目录比当前版本少：
   `solo_agent` 少了 `deepseek-v4.1-flash-350K/400K/450K/500K`、`search_agent_dpsk_v4.1_flash`、`glm-5.3_advisor`。
2. **被判「版本过低」**。Trae 的 `product.json` 里有这张表：

   ```
   authInvalidConfig.templateMap["20125"] = { zh-cn: "版本过低", en: "Version Outdated" }
   ```

   而 Trae 客户端把 `20125` 和另外几个码一起当作**强制登出**处理：

   ```js
   dL = ["20324","20101","20315","20125","20126","20401","20403"]
   ```

   所以上游一旦回 20125，客户端就把登录态判死并显示「版本过低」——这正是「能登录、登录后报版本过低」的成因。

本插件启动时读本机 `product.json` 的 `appVersion` / `traeVersionCode`，用真实版本号出站；
找不到安装才退回内置值，并在日志里说明来源（不会静默用旧值）。

## 版本号有两个，别混用

| 用途 | 字段 | 来源 |
|---|---|---|
| IDE 自称（`GetUserInfo` / `CheckLogin` / `ExchangeToken` 的 `IDEVersion`、授权页 `x_app_version`） | `ideVersion` / `ideVersionCode` | 本机 `product.json` 的 `appVersion`（当前 `3.4.25`） |
| 告诉**模型主机**它在服务谁（`x-ide-version` / `x-app-version`） | `clientVersion` / `clientVersionCode` | agent 自己的版本（`0.1.69 / 20260917`） |

这两个是**不同的字符串**。用一个值套两处，就会一边像老客户端、一边像新客户端。

## 实测过的上游行为

用真实账号打过（见 `test/live.mjs`）：

- `GetUserInfo`、`CheckLogin`、`GenerateTempToken`、`ide_user_ent_usage`、`checkin_credits/status`
  在 `0.0.1` / `0.1.69` / `3.3.65` / `3.4.25` / `3.5.51` 下**都回 200**，不报 20125
- 授权页用旧版本号渲染**完全正常**（会跳到豆包/飞书登录），不报版本过低
- `batch_get_detail_param` 的目录**随版本变化**（见上「丢模型」）
- `llm_utils_chat` 在 `0.1.69` 与 `3.4.25` 下都能出流

结论：20125 是**转发链路上游**的闸门，不是登录闸门。把版本号换成真实值是最直接的修法。

## 踩过的三个坑（都写进代码注释了）

1. **`tools[].function.parameters` 必须是 JSON 字符串**，不能是对象。
   传对象会得到：`4001 bad request: json: cannot unmarshal object into Go struct field
   FunctionDefinition.tools.function.parameters of type string`。
2. **`response` / `reasoning_content` 是增量**，不是快照。当成快照会把整段回答重复 N 遍。
3. **Max 档位不是独立模型**。目录里一个条目带两个 detail：`X__dev`（普通）和 `X__max`（长上下文）。
   插件要为后者派生出 `<config>-max`，对话时仍然用 `config_name` + `model_name: X__max`。
   不派生的话，目录里所有 Max 模型都会消失——用户看到的就是「我在用的模型不见了」。

## 登录方式

三种，覆盖个人版和企业版：

| 方式 | 起点 | 回调带回 |
|---|---|---|
| 登录 Trae CN | `www.trae.cn/authorization` | `authCode` 或 `refreshToken` |
| 登录 Trae 企业版 | `console.enterprise.trae.cn/authorization` | `userJwt`（含 Token/RefreshToken）、`userInfo`、`host` |
| 粘贴凭据 JSON | — | `{access, refresh, expires}` |

**企业版必须从企业控制台起手**：2026 年底起 `www.trae.cn` 会把未登录的浏览器直接送到
`accounts.doubao.com`，那条路走不到企业席位。企业控制台页面用同样的参数和同样的回调，
只是把令牌放在 `userJwt` 里，所以 `parseCallback` 把两种页面归一化成同一组字段。

### 授权 URL 的参数一个字都不能差

这张表来自 IDE 自己的 `buildLoginUrl`（`out/main.js` 的 `Xpe` 类）。任何一项错了，
表现是「授权走完了，然后被拒」，而不是参数错误：

| 参数 | 正确值 | 错成什么会怎样 |
|---|---|---|
| `auth_from` | `trae` | 写 `solo` → web bundle 把产品映射成 `TraeWork`，而这个产品已停用：登录成功后弹「**无法登录 / TraeWork 已升级为全新的 TRAE，请前往 TRAE 官网下载中心获取最新版本**」 |
| `client_id` | `ono9krqynydwx5` | 写 `en1oxy7wnw8j9n`（SOLO 应用）→ 与 `auth_from=trae` 不配套，同上 |
| `plugin_version` | `tronBuildVersion`（`2.3.108162`） | 随意编一个 → 版本校验失败 |
| `code_challenge` + `code_challenge_method=S256` | 必须在 URL 里 | 漏掉 → 回调的 code 绑不到我们的 verifier，换证失败 |
| `loginScope` / `doubao_passport` | 个人 `toc` + `1`；企业 `tob` | 个人版漏 `doubao_passport=1` → 落到错误的登录页 |
| `hide_saas_login` | **只在 solo 请求里发** | 给 IDE 请求发 → 登录页少一个入口 |

`test/urlshape.mjs` 会把我们生成的 URL 和按 IDE 公式重建的 URL 逐参数比对，
要求参数名、值、顺序差异全为 0。

回调地址的形状同样是死的：授权页把 `auth_callback_url` 正则校验成
`^http://127.0.0.1:<port>/authorize$`，别的 host 或路径会在登录 UI 出现**之前**就报「登录失败」。

个人版登录兼容直接回调、`url=` 包装的本机回调，以及 IDE 的 `authCodeInfo` JSON / 双层编码。
回调后换证和账号校验共限时 2 分钟；失败会显示真实原因，不会只停留在「认证中」。
登录会生成 P-256 设备密钥，刷新令牌换证携带与 IDE 一致的 `DeviceProof` 签名。
个人版网页令牌会在登录时立即做一次设备绑定续期，最终用于模型请求的是绑定后的令牌。
设备公私钥随账号保存；旧账号缺少设备私钥时需要重新登录，以免错误换绑设备。
每台电脑独立生成 15 位设备 ID 和 64 位十六进制机器 ID；不读取或复制其他电脑的设备信息。
授权与换证始终使用登录绑定的设备；仅历史 16 位数字 ID + 32 位机器 ID 的旧账号，聊天遇到 4011 时
才使用本地派生的稳定 15/64 设备形态兼容。账号风控或限流不能靠反复登录绕过。
企业控制台直接签发的 `userJwt` 不提前按个人 IDE 协议换证，账号身份优先使用回调中的 `userInfo`。
企业登录不依赖个人版 `GetUserInfo`；个人接口返回 20315 不应阻断已成功的企业控制台授权。

## 个人版积分校验

`usage` 调用个人 IDE 的 `ide_user_ent_usage`（`req_source: 1`），并校验 `balance_summary` 和
`total_balance`。返回总积分、Trae / 豆包来源余额；字段缺失或业务错误会明确报错，不会当成 0 积分。
返回宿主所需的 `balance`，因此已认证的零积分账号可触发额度不足检查。企业版不使用此接口。

## 安装

这是一个 **script 插件**（`package.json` + `.mjs`，由 Agent2API 自带的 Bun 运行时加载）。
**不要**把 zip 拖进「插件」页——那个入口只认 `pack.json` + `.wasm` 的二进制包，
脚本插件拖进去会报「插件包文件不完整、超限或存在路径歧义」。

### 方式一：从 GitHub 安装（推荐，以后更新也在同一处）

在 Agent2API 的「脚本插件」安装框里填仓库地址：

```
https://github.com/msyml/agent2api-trae-cn
```

安装框只接受来源标识：npm 包名、GitHub 地址或 `magpie:包名`，不接受本地文件。
宿主会拉仓库的 tar.gz，在本机找根目录的 `package.json`，然后用 Bun 加载。

### 方式二：解压后跑脚本（离线、现在就能用）

```powershell
powershell -ExecutionPolicy Bypass -File install.ps1
```

脚本只做三件事：把包放进 `%USERPROFILE%\.agent2api\script-plugins\packages\`、
在 `registry.json` 登记、备份 registry（`registry.json.bak-trae-cn`）。
不经过 UI，也不经过任何校验器。装完**重启 Agent2API**（宿主在启动时扫描注册表）。

### 方式三：npm

包名 `agent2api-trae-cn`，发布后在安装框填包名即可。

### 卸载

```powershell
powershell -ExecutionPolicy Bypass -File install.ps1 -Uninstall
```

### 打包

```powershell
powershell -ExecutionPolicy Bypass -File build.ps1      # zip（解压跑脚本）+ tgz（npm / GitHub 用）
powershell -ExecutionPolicy Bypass -File build.ps1 -NoTgz
```

产物在 `dist/`。zip 用 .NET `ZipArchive` 打包并自检头部一致性——Windows PowerShell 5.1 的
`Compress-Archive` 会在本地文件头写反斜杠、中央目录写正斜杠，严格的读取器会拒绝。

## 测试

```bash
node test/translate.mjs   # 离线：流翻译 / 工具调用 / 登录与设备证明 / 个人积分校验（64 项）
node test/host.mjs        # 宿主加载：包形状、登录方式、loader 契约（13 项）
node test/live.mjs        # 真实上游：目录、对话、Max 路由、工具调用、余额（7 项，需本机已登录账号）
```

`test/live.mjs` 从 `../trae-probe/acct-*.json` 读一个已解密的凭据。那个目录是调研时留下的，
不需要的话可以整个删掉，`translate.mjs` 会在缺少抓包时自动跳过对应的两项。

## 边界

- 只做 Trae **CN**。国际版（`trae.ai`）的主机、client id、目录都不同，没有实现。
- 企业版的用量页（席位池、人民币计费）没有实现；`usage` 读的是个人版积分页。
  企业席位可能在那里回一个不适用于它的数字。
- 签到（`checkin`）走的是 `checkin_credits/status` + `/claim`。若上游回 9074（当日参与人数过多），
  这里如实报失败，不重试。
- 图片输入按 `multimodal` 标记透传；没有做压缩或转码。
