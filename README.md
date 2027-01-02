# pi-feishu

> npm 包名：`pi-feishu-gateway` · 安装后的命令：`pi-feishu`

把 [Pi](https://pi.dev) 编程智能体接到飞书 / Lark 的机器人网关。

在飞书里直接给机器人发任务，就能远程驱动本机的 Pi 写代码、改项目、跑命令；所有会话状态、工作目录和模型都可以在对话里通过**交互式卡片菜单**管理。

```text
飞书客户端  ⇄  长连接 WebSocket  ⇄  pi-feishu  ⇄  pi --mode rpc（每个会话一个子进程）
                                      │
                                      ├─ config.json / state.json（~/.pi/feishu）
                                      └─ 卡片菜单 · 流式卡片 · 会话调度
```

## 功能

- **一条链接创建飞书机器人**：`pi-feishu setup` 调用飞书官方 `registerApp` 一键创建流程，在终端打印创建链接和二维码；在飞书里确认后自动拿到 App ID / App Secret，自动预置机器人所需的权限、事件订阅（长连接）与卡片回调，无需手动配置开发者后台。
- **交互式卡片菜单**：控制台、会话列表、工作目录、模型选择、删除确认、帮助等全部是带按钮的飞书卡片，点击即时更新。
- **多会话管理**：每个飞书聊天可拥有多个独立会话，各自绑定工作目录、模型、Pi 会话文件；支持新建、切换、重命名、删除（二次确认）、分页列表；会话可同时在后台运行，切换不会打断正在执行的任务。
- **流式输出**：同一条消息卡片随 Pi 事件实时更新（文本增量、思考过程、工具调用/输出、重试、压缩），带停止按钮；完成后展示耗时与 token 用量；长回答可在原卡片内翻页。
- **处理中表情反馈（Hermes 风格）**：收到你的消息后，立即在**你发的这条原消息**上添加飞书 `Typing` 表情；整个流式回复期间持续保留，直到最终卡片和输出图片完全送达后才移除；运行失败时替换为 `CrossMark`，你主动 `/stop` 则只移除不报错。可用 `reactions: false` 关闭。
- **修改工作目录**：`/cwd <路径>` 或「工作目录」卡片；相对路径按当前会话目录解析；支持在「工作目录」卡片里**新建目录**（在当前工作目录下创建并立即切换）；空闲进程自动休眠，下次对话在新目录用 `--session` 恢复**同一个 Pi 会话**（上下文不丢）；运行中禁止修改。
- **切换默认模型**：`/model` 分页列出 Pi 的全部可用模型，点击即设为默认模型并应用到当前会话；支持 `/model <关键词>` 精确/模糊搜索、`/model auto` 自动选择；新会话自动继承默认模型。
- **图片输入**：支持直接发送图片（或图文消息），下载后作为 Pi 的图片输入传给模型。
- **图片输出**：Pi 运行中产生的图片（如 `read` 读取图片、codemode 生成图片、MCP 图片结果、扩展自定义消息中的 `image` 内容块）会在任务结束时作为飞书图片消息发到当前聊天；单次运行最多 6 张、每张 ≤ 8 MB，重复图片自动去重，发送失败会在聊天里提示。
- **访问控制**：`allowedOpenIds` 限制使用者，`allowedRoots` 限制可切换的目录范围；默认单聊开放、群聊必须 `@机器人`。

## 通过 Pi 安装（pi install）

如果本机已安装 Pi（`pi --version` 可用），可以直接把 `pi-feishu` 作为 Pi 包安装：

```bash
pi install npm:pi-feishu-gateway
# 或从 GitHub 安装最新主分支：
pi install git:github.com/ultrametis/pi-feishu
# 或：pi install https://github.com/ultrametis/pi-feishu
```

安装后 `pi-feishu` 会作为 Pi 扩展加载到 Pi 会话中：

- 运行 `pi` 进入 TUI：如果 `~/.pi/feishu/config.json` 已存在，**自动连接飞书机器人**并在底部状态栏显示 `Feishu: 在线`；尚未配置则显示 `Feishu: 未配置`
- 在 Pi 里输入 `/feishu` 管理机器人：

| 命令 | 作用 |
| --- | --- |
| `/feishu status` | 查看连接状态、机器人、App ID、默认目录/模型、日志与锁文件 |
| `/feishu setup` | 在 Pi 内通过一条链接创建机器人（自动打开授权页；`--force` 覆盖已有配置；`--no-open` 不自动开浏览器） |
| `/feishu setup --cancel` | 取消正在进行的创建流程 |
| `/feishu start` / `/feishu stop` | 手动启动 / 停止网关 |
| `/feishu open` | 在浏览器中打开机器人对话 |
| `/feishu logs [行数]` | 查看最近的网关日志（默认 20 行） |
| `/feishu help` | 命令与参数说明 |

启动参数与环境变量：

- `pi --no-feishu`：本次运行不自动连接（之后仍可 `/feishu start`）
- `pi --feishu`：即使 `PI_FEISHU_AUTOSTART=0` 也强制自动连接（需已配置）
- `PI_FEISHU_AUTOSTART=0`：默认不自动连接
- `PI_FEISHU_HOME`：自定义数据目录（与独立 CLI 共用）

说明：

- `pi install` 模式由当前 Pi TUI 进程托管网关：**退出 Pi 会停止机器人**；退出前会先停止其拉起的 Pi 会话并释放锁。需要长期后台常驻时，请使用下面的[一行命令安装](#一行命令安装)并运行 `pi-feishu start`。
- 两种方式共用同一份 `~/.pi/feishu` 配置/状态和 `gateway.lock` 单实例锁：独立 CLI 已在运行时，Pi 扩展会识别并显示 `Feishu: 其他进程运行中`，不会重复连接飞书。
- 网关拉起的 Pi RPC 子进程会带 `PI_FEISHU_CHILD=1`，扩展在其中保持休眠，避免递归启动。
- 更新 / 移除 / 查看：
  ```bash
  pi list
  pi update --extensions
  pi remove npm:pi-feishu-gateway
  # 如果是通过 git 来源安装的：pi remove git:github.com/ultrametis/pi-feishu
  ```
- 也可以不写入设置，单次体验：`pi -e npm:pi-feishu-gateway`。
- npm 安装由 npm 下载并安装 `dependencies`；git 来源由 Pi 克隆仓库并执行 `npm install --omit=dev`。扩展直接由 Pi 的 TypeScript 加载器加载，无需预先构建；`package.json` 已声明 `pi-package` 关键字与 `pi` 清单。

## 一行命令安装

支持 **Linux / macOS / Windows**（x64、arm64），无需手动克隆源码或全局安装。

**Linux / macOS：**

```bash
curl -fsSL https://raw.githubusercontent.com/ultrametis/pi-feishu/main/install.sh | sh
```

**Windows（PowerShell）：**

```powershell
irm https://raw.githubusercontent.com/ultrametis/pi-feishu/main/install.ps1 | iex
```

> 如果 `raw.githubusercontent.com` 访问不畅，可改用 jsDelivr 镜像（文件内容相同，分支缓存可能略有延迟）：
>
> ```bash
> curl -fsSL https://cdn.jsdelivr.net/gh/ultrametis/pi-feishu@main/install.sh | sh
> ```
>
> ```powershell
> irm https://cdn.jsdelivr.net/gh/ultrametis/pi-feishu@main/install.ps1 | iex
> ```

脚本会完成这些事：

- 检查 Node.js（要求 ≥ 22.19）；没有或版本过低时，自动下载独立的 Node.js 22 LTS 到用户目录，不需要 `sudo` / 管理员权限；
- 从 GitHub 下载源码、安装依赖、编译并安装 `pi-feishu`：
  - Linux / macOS：`~/.local/bin/pi-feishu`
  - Windows：`%LOCALAPPDATA%\Programs\pi-feishu\pi-feishu.cmd`
- 自动把安装目录写入 PATH（Linux/macOS 写入 shell rc，Windows 写入用户 PATH）；重新打开终端（或 `source` 对应 rc）后即可直接运行 `pi-feishu`；
- 安装结束后打印下一步命令：`pi-feishu setup`、`pi-feishu start`。

固定版本或使用国内镜像（可选）：

```bash
# Linux / macOS：固定标签 + npm / Node 镜像
curl -fsSL https://raw.githubusercontent.com/ultrametis/pi-feishu/main/install.sh | PI_FEISHU_REF=v0.0.1 PI_FEISHU_NPM_REGISTRY=https://registry.npmmirror.com PI_FEISHU_NODE_MIRROR=https://npmmirror.com/mirrors/node sh
# 或者传参数
curl -fsSL https://raw.githubusercontent.com/ultrametis/pi-feishu/main/install.sh | sh -s -- --ref v0.0.1 --prefix "$HOME/.local" --registry https://registry.npmmirror.com
```

```powershell
# Windows：固定标签 + npm / Node 镜像
$env:PI_FEISHU_REF='v0.0.1'; $env:PI_FEISHU_NPM_REGISTRY='https://registry.npmmirror.com'; $env:PI_FEISHU_NODE_MIRROR='https://npmmirror.com/mirrors/node'; irm https://raw.githubusercontent.com/ultrametis/pi-feishu/main/install.ps1 | iex
```

可配置项：

| 环境变量 | 说明 | 默认值 |
| --- | --- | --- |
| `PI_FEISHU_REF` | 要安装的 git 分支或标签 | `main` |
| `PI_FEISHU_PREFIX` | 安装目录（命令位于其下） | Linux/macOS `~/.local`；Windows `%LOCALAPPDATA%\Programs\pi-feishu` |
| `PI_FEISHU_NODE_DIR` | 缺少 Node 时独立 Node 的安装目录 | Linux/macOS `~/.local/share/pi-feishu/node`；Windows `%LOCALAPPDATA%\pi-feishu\node` |
| `PI_FEISHU_NODE_MIRROR` | Node.js 下载镜像 | `https://nodejs.org/dist` |
| `PI_FEISHU_NPM_REGISTRY` | npm registry | npm 自身配置 |
| `PI_FEISHU_TARBALL` | 本地路径或 URL 的源码 `.tar.gz`（替代 GitHub 下载） | 空 |
| `PI_FEISHU_NO_MODIFY_PATH` | 设为 `1` 时不修改 shell rc / 用户 PATH | `0` |

脚本内容就是仓库根目录的 [`install.sh`](install.sh) / [`install.ps1`](install.ps1)，可先打开审阅再执行。

## 前置条件

- **Node.js ≥ 22.19**（与 Pi 的要求一致；使用上面的安装脚本时，缺少 Node 会自动安装）
- **Pi CLI** 已安装并完成至少一个 provider 的登录/配置：
  ```bash
  # 安装 Pi（任选其一）
  curl -fsSL https://pi.dev/install.sh | sh
  npm install -g --ignore-scripts @earendil-works/pi-coding-agent

  # 先在终端里确认 Pi 可用，并登录模型
  pi --version
  pi            # 进入交互界面后执行 /login，或按 Pi 文档配置 API Key
  ```
  `pi-feishu` 通过 `pi --mode rpc` 驱动 Pi；如果 `pi` 不在 PATH，可在 `config.json` 的 `piCommand` 中填写绝对路径。
- 一个可使用飞书开放平台/机器人能力的飞书或 Lark 账号（创建机器人时需要扫码确认）。

## 快速开始

### 1. 安装

已有 Pi 时可用上面的[通过 Pi 安装](#通过-pi-安装pi-install)；不希望依赖 Pi 运行时，可用[一行命令安装](#一行命令安装)（独立 CLI，可后台常驻）。也可以从本地源码安装：

```bash
npm install -g pi-feishu-gateway
```

或者从源码安装：

```bash
git clone https://github.com/ultrametis/pi-feishu.git
cd pi-feishu
npm install
npm run build
npm link          # 或 npm install -g .
```

> 不想全局安装时，把下文的 `pi-feishu` 换成 `node dist/cli.js` 即可；也可以直接安装打包好的本地包：`npm install -g ./pi-feishu-gateway-0.0.1.tgz`。

### 2. 一条链接创建机器人

```bash
pi-feishu setup --name "Pi 助手" --open
```

终端会输出一条形如 `https://open.feishu.cn/page/launcher?user_code=XXXX-XXXX&from=sdk&source=node-sdk/pi-feishu&tp=sdk` 的创建链接（并打印二维码）。用飞书打开链接或扫码，在页面上确认创建应用后：

- 自动获取并校验 App ID / App Secret；
- 写入 `~/.pi/feishu/config.json`（权限 0600）；
- 打印机器人对话链接 `https://applink.feishu.cn/client/bot/open?appId=...`。

链接只能使用一次，有效期以终端显示的 `expireIn` 为准（飞书接口当前通常返回约 60 分钟，早期文档写的是 10 分钟）；过期或拒绝授权时重新运行 `pi-feishu setup` 即可（已存在的配置不会被覆盖，需覆盖请加 `--force`）。

常用参数：

| 参数 | 说明 |
| --- | --- |
| `--name <名称>` / `--desc <描述>` / `--avatar <URL>` | 预填创建页面上的机器人名称、描述、头像（用户仍可修改） |
| `--domain feishu\|lark` | 使用 Lark 时传 `lark`（扫码后也会根据租户自动识别） |
| `--open` | 同时在默认浏览器打开创建链接 |
| `--no-qr` | 只打印链接，不打印二维码 |
| `--allow-existing` | 允许在创建页面选择已有应用（默认只允许创建新应用，避免误改已有配置） |
| `--app-id <cli_xxx> --app-secret <secret>` | 不扫码，直接校验并保存已有应用的凭据 |
| `--default-cwd <目录>` | 新会话的初始工作目录（默认当前目录） |
| `--allow-open-id <open_id>` | 只允许指定 open_id 使用（可重复） |
| `--force` | 覆盖已有 `config.json` |

### 3. 启动

```bash
pi-feishu start
# 没有配置时会先自动进入扫码创建流程
# 调试日志：pi-feishu start --verbose
```

启动后通过飞书长连接接收消息和卡片回调。在飞书里打开机器人对话，发送 `/menu`（或 `菜单`）即可看到交互式控制台；直接发送任务文字就能让 Pi 开始干活。

> **创建后收不到消息？** 在飞书开发者后台确认应用已发布、你在应用可用范围内，并且「事件与回调」使用长连接；运行 `pi-feishu doctor` 可检查凭据、Pi 可执行文件和配置。

## 在飞书里使用

### 对话

- **单聊**：直接发消息，自动在当前会话中执行；没有会话时会自动创建一个。
- **群聊**：必须 `@机器人`；普通消息不会触发。多个成员共享该聊天的会话与菜单，但等待输入的提示（目录/名称）只接受发起人的回复。
- **任务运行中再发消息**。发送 `/menu`，在主菜单选择以下模式。设置按聊天保存，重启后保留，群内成员共享。切换模式本身不会停止任务，内置命令和菜单操作也不会触发替换。
  - **引导任务（默认）**。与 Pi 终端按 Enter 一致。通过 Pi 原生 `steer` 投递补充要求，在当前轮工具执行完后、下一轮模型调用前处理。不会停止正在执行的工具。
  - **排队等待**。新消息加入当前会话的后续队列，任务完成后继续处理。
  - **中断并执行（网关功能）**。收到新的任务消息时，网关依次调用 Pi 的 `abort`、`clear_queue` 和 `prompt`，停止当前会话正在执行的任务，清空尚未执行的引导和后续消息，保留会话历史，并用新卡片执行新任务。其他会话不受影响。若无法确认旧任务已停止，网关会提示失败，不会同时启动新任务。
- **图片**：可直接发送图片（最多 4 张，每张 ≤ 8 MB）；仅支持文字和图片，文件/音频等类型会收到提示。
- 以 `/` 开头但不属于内置命令的内容（如扩展命令、技能、提示模板）会原样交给 Pi。

### 内置命令

| 命令 | 中文别名 | 作用 |
| --- | --- | --- |
| `/menu`、`/start` | `菜单`、`控制台` | 打开交互式主菜单 |
| `/help` | `帮助` | 命令与用法说明 |
| `/new [名称]` | `新会话`、`新建会话` | 新建会话并切换 |
| `/sessions`、`/list` | `会话`、`会话列表` | 会话列表（切换/重命名/删除/分页） |
| `/switch <编号\|ID\|名称>` | `切换会话` | 切换当前会话 |
| `/rename [新名称]` | `重命名` | 重命名当前会话；不带名称时进入交互式输入 |
| `/delete [编号\|ID]` | `删除会话` | 删除会话（先弹出确认卡片） |
| `/cwd [路径]` | `目录`、`工作目录` | 查看或修改当前会话工作目录；不带路径时打开目录菜单 |
| `/model [关键词]` | `模型`、`默认模型` | 打开模型选择卡片；带关键词时唯一匹配直接切换，多个匹配展示筛选结果；`/model auto` 清除默认模型 |
| `/stop` | `停止`、`停止任务` | 中止当前会话正在运行的任务 |
| `/status` | `状态` | 查看当前状态（主菜单） |
| `/settings` | | 查看 Pi 当前模型、思考强度、自动压缩和队列投递方式 |
| `/model current [关键词]` | | 仅切换当前会话的模型。无参数时显示选择卡片 |
| `/model next` | | 按 Pi 模型轮换顺序切换当前模型，保留新会话默认设置 |
| `/thinking [档位或 next]` | | 显示当前模型可用档位，指定档位或轮换到下一档 |
| `/session` | | 查看消息、工具调用、累计 Token、缓存用量、费用与当前上下文占用 |
| `/queue`、`/queue clear` | | 查看或清空当前会话待处理的引导和后续消息，保留运行中的任务 |
| `/steer 内容`、`/follow-up 内容` | | 单次引导或排队，覆盖聊天默认模式。空闲时直接开始任务 |
| `/commands [关键词]` | | 从当前 Pi 会话读取并搜索扩展、技能与提示模板 |
| `/pi /命令 [参数]` | | 将与网关重名的斜杠命令交给 Pi，例如 `/pi /queue` |
| `/reload` | | 重启当前空闲会话的 Pi 子进程，重新加载资源并恢复会话 |
| `/name [名称]` | | 查看或修改当前会话名称 |
| `/resume [编号或名称]` | | 查看或恢复当前聊天管理的会话 |
| `/copy` | | 将最近一次有文字的助手回答重新发送到当前聊天 |
| `/compact [要求]` | `压缩`、`压缩上下文` | 压缩当前会话的上下文，可指定需要保留的内容 |
| `/cancel` | `取消` | 取消正在等待的目录/新建目录/会话名称输入 |

会话列表里的编号（`1..N`）按最近使用排序，可直接用于 `/switch 1`、`/delete 2`。

### 交互式菜单

主菜单（`/menu`）展示当前会话、工作目录、当前/默认模型、运行状态，按钮包括：

- **＋ 新建会话**、**会话列表**、**工作目录**、**默认模型**
- **停止任务**和**消息队列**仅在当前会话有可停止的任务时显示。任务开始时会刷新最近打开的主菜单，任务结束后自动隐藏停止按钮。停止请求发出后按钮隐藏，失败时可重试。旧按钮不会停止其他会话或后来启动的任务。
- **使用帮助**、**刷新菜单**
- **排队等待**、**引导任务**、**中断并执行**
- **Pi 设置**、**思考强度**、**会话统计**、**扩展命令**

子页面：

- **会话管理**：每个会话显示名称、ID、目录、模型、已对话轮数、运行标记；每行有「切换到 / 重命名 / 删除」按钮，底部分页、新建、返回。
- **工作目录**：当前目录、新会话目录、初始默认目录、允许范围；常用目录一键切换、手动输入路径、**新建目录**。修改后卡片就地反馈成功或错误（运行中、目录不存在、不在允许范围）。
- **默认模型**：分页列出 Pi 返回的可用模型，当前模型打 ✓；点击即更新默认模型并应用到当前会话；支持「自动选择（清除默认）」。当前会话空闲时会休眠，下次恢复历史并使用 Pi 自动选择的模型。运行中的会话保留原模型。
- **修改工作目录 / 新建目录 / 重命名会话**：点击后在聊天里发送路径/名称；「新建目录」会在当前工作目录下创建（支持 `a/b` 多层与 `~/...`，已存在则直接复用），并立即设为当前工作目录；发送 `/cancel` 或点取消退出；5 分钟过期；非法输入会保留等待并提示错误。

### Pi 会话控制

按 Pi 1.12.0 的 RPC 实现。首次打开 Pi 设置、统计、队列、思考或扩展卡片时，如果当前聊天没有会话，网关会创建一个会话并启动 Pi。查询这些信息不会向模型发送提示词。

- 在 **Pi 设置 → 当前模型** 中选择模型，或发送 `/model current provider/model`，只影响当前会话。原有 `/model provider/model` 仍会同时修改网关默认模型。
- 在 **思考强度** 中选择模型实际支持的档位，例如 `/thinking high`。模型不支持的档位不会被强行设置。卡片是否展示思考内容仍由 `showThinking` 控制。
- 在 **Pi 设置 → 消息队列** 中查看待处理数量。投递方式和自动压缩沿用本机 Pi 的设置，卡片只读展示。切换模型、调整思考强度和重载资源需要会话空闲。
- 在 **扩展命令** 中搜索并按卡片提示发送命令。扩展命令应在空闲时调用，技能和模板可以排队。扩展通知显示在运行卡片上。需要终端选择、确认或输入的扩展对话框仍会自动取消。
- `/session` 的累计用量与当前上下文占用来自 Pi 的不同统计字段。压缩后到下一次模型响应前，上下文占用可能暂不可用。

### 流式卡片

一次任务对应一张卡片（对原消息的回复）：

- 运行中显示状态（启动 / 思考 / 生成 / 调用工具 / 重试 / 压缩上下文）、工具调用摘要、提示与重试信息，以及「停止生成」按钮。
- 最终按结果变为 `Pi · 已完成`（绿）/ `Pi · 出错`（红）/ `Pi · 已停止`（灰），并显示耗时、token 用量、费用（若有）和会话 ID。
- 飞书侧是真正的**渐进式流式更新**：任务开始时先发送一张交互卡片，Pi 每产生新的文本增量/工具事件就调用 `im.message.patch` 原地更新同一张卡片（不是等全部生成完再一次性发结果）。
- 卡片更新按 `streamIntervalMs` 节流（默认 350ms，最小 150ms）；只保留最新状态，保证不刷屏、不丢最终结果。
- 并发更新按卡片串行、单飞执行；最终态强制刷新，若普通更新失败会自动重试并在收尾时再刷一次。`start --verbose` 会打印 `[stream] 卡片 ... 增量更新完成（第 N 次）` 与 `已定稿` 便于核对流式过程。
- 运行中优先显示最新一轮文字，最多预览最近 1000 个字符。完成后默认显示最后一页，结论在卡片顶部。此前的进度文字与最终回复分开分页，每页最多 5000 个字符。点击「上一页」「下一页」在原卡片内查看，不另发文字续篇。
- 命令和输出默认收起，完成后点击「工具详情」查看最近的调用和输出摘录。群聊里翻页或展开详情会更新所有成员看到的卡片。
- 网关在内存中保留最近 50 张可交互结果卡的分页与详情，重启后缓存清空。已显示的页面仍保留在飞书中。可在对应会话发送 `/copy` 重发最近的文字回答。
- `showThinking: true` 时同时展示思考过程（默认关闭）。

## 配置参考（`~/.pi/feishu/config.json`）

数据目录默认 `~/.pi/feishu`，可通过环境变量 `PI_FEISHU_HOME` 或 `--home <dir>` 覆盖。配置文件首次由 `setup` 生成，其余字段按需手动编辑（修改后重启 `pi-feishu start` 生效）。

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `appId` / `appSecret` | — | 飞书应用凭据（`setup` 写入） |
| `domain` | `"feishu"` | `feishu` 或 `lark`（决定开放平台域名与对话链接） |
| `botName` | — | 机器人名称，仅用于展示 |
| `defaultModel` | `null` | 默认模型 `{ "provider": "anthropic", "id": "claude-sonnet-..." }`；`null` 表示由 Pi 自动选择 |
| `defaultCwd` | 创建时的当前目录 | 新聊天 / 初始会话的工作目录 |
| `allowedOpenIds` | `[]` | 非空时只允许这些 open_id 使用（消息与卡片操作都会校验；未授权时会回复你的 open_id） |
| `allowedRoots` | `[]` | 非空时工作目录和回退目录都必须位于允许范围内（解析符号链接后判断）。所有根目录不可用时暂停启动 Pi |
| `piCommand` | `"pi"` | 启动 Pi 的可执行文件 |
| `piArgs` | `[]` | 追加在 `--mode rpc` 之前的额外参数（例如包装脚本参数） |
| `maxLiveSessions` | `4` | 最多同时保留的 Pi 子进程数；空闲最少使用的会话会被休眠，下次对话用 `--session <file>` 恢复 |
| `streamIntervalMs` | `350` | 同一张流式卡片的最小更新间隔（150–5000ms）；越小越平滑，过小会触达飞书更新频率限制 |
| `showThinking` | `false` | 是否在流式卡片展示思考过程 |
| `reactions` | `true` | 是否在用户原消息上添加 `Typing` 忙碌表情（完成移除、失败替换 `CrossMark`） |

其他运行文件：

- `~/.pi/feishu/state.json`：聊天、会话（名称、目录、模型、Pi 会话文件、已对话轮数）、等待中的输入；写入为原子替换；损坏时会备份为 `state.json.corrupt-<时间戳>` 并从空状态开始。
- Pi 自己的会话文件仍由 Pi 管理（默认在 Pi 的 agent 目录下的 `sessions/`），`pi-feishu` 只保存路径并用于恢复。

示例：只允许自己使用，并限制目录范围：

```json
{
  "allowedOpenIds": ["ou_xxxxxxxxxxxxxxxx"],
  "allowedRoots": ["C:\\work", "D:\\projects"]
}
```

## 架构与设计

`pi-feishu` 默认是独立网关进程（不侵入 Pi 代码），也可以通过 `pi install` 作为 Pi 扩展在 TUI 进程内托管；两种方式共用同一套 runtime，并完全基于 Pi 的 RPC 模式协议驱动 Pi：

```text
src/
  cli.ts                     setup / start / doctor 命令
  runtime.ts                 组装 transport + manager + gateway
  config.ts                  配置规范化、读写、原子写
  state.ts                   聊天/会话状态持久化
  pi/
    process.ts               PiRpcProcess：spawn `pi --mode rpc`、严格 JSONL、请求关联、取消/终止
    agent-manager.ts         会话 ↔ Pi 进程调度、LRU 休眠与 --session 恢复、prompt/follow-up/abort/compact
    run-state.ts             RunTracker：把 RPC 事件折叠成可渲染的运行快照
    types.ts                 RPC 命令/事件/模型类型（对齐 Pi 源码 rpc-types.ts）
  feishu/
    onboarding.ts            registerApp 一键创建、校验凭据、写配置
    lark-transport.ts        基于官方 SDK LarkChannel 的真实飞书传输（长连接、发消息、更新卡片、下载图片）
    gateway.ts               消息/卡片回调处理、命令解析、访问控制、模型缓存、按聊天串行
    cards.ts                 主菜单、会话列表、目录、模型、帮助等卡片
    run-card.ts / run-presenter.ts / stream.ts  流式卡片渲染、节流更新、长回答分页
    reactions.ts             消息级忙碌表情（Typing / CrossMark）生命周期，含 add/finish 竞态处理
    gateway-lock.ts          跨进程单实例锁（gateway.lock，含 PID 存活检测与过期锁回收）
    extension-host.ts        PiFeishuHost：加载配置、持锁、启动/停止 runtime 的统一生命周期
    commands.ts / transport.ts                  命令解析、传输抽象（测试用内存实现）
extensions/
  feishu.ts                  Pi 扩展入口：/feishu 命令、自动启动、状态栏、会话生命周期
```

关键实现点：

- **协议对齐 Pi 源码**：`PiRpcProcess` 只按 LF 切分 stdout（不用 `readline`，因为 U+2028/U+2029 是合法 JSON 字符）；通过请求 `id` 关联异步响应；`prompt` 返回的 `disposition` 区分 `started` / `queued` / `handled`，只有 `agent_settled` 才代表一次运行真正结束。
- **每会话一个 Pi 子进程**：按需启动；每个会话独立的工作目录、模型与会话文件。切换会话不打断其他会话的运行。超过 `maxLiveSessions` 时休眠最久未使用的**空闲**进程；恢复时使用 `--session <piSessionFile>`。
- **运行事件聚合**：`RunTracker` 处理 `message_start/update/end`（文本/思考增量与权威终态）、`tool_execution_*`、`auto_retry_*`、`compaction_*`、`agent_settled` 等，只在收到权威消息或终态时替换累积文本。
- **并发与顺序**：每个聊天一个 promise 队列串行处理消息/卡片操作，但 AI 运行本身异步流式进行，所以 `/stop`、后续消息、切换菜单不会被长任务阻塞；卡片更新节流且串行，最终态强制刷新。
- **表情生命周期**：`BusyReaction` 在入站消息上立即添加 `Typing`；快速命令若在添加完成前就结束，会等添加返回后再删除，避免残留；流式任务在最终卡片和输出图片送达后才结算（done → 移除，error → 移除并加 `CrossMark`，aborted → 仅移除）；排队中的 follow-up 消息把表情挂到当前运行上，随该运行一起结算。
- **飞书回调去重**：官方 `LarkChannel` 默认会把卡片点击缓存 12 小时并按按钮值前 128 字符去重，导致「返回再进入」「长路径按钮」等合法重复点击被吞掉；因此本实现关闭了 SDK 自带去重，改为在网关层按 `messageId` 对消息做 10 分钟去重，卡片点击只在处理中防并发。
- **扩展交互**：Pi 的扩展若通过 RPC 请求阻塞式对话框（`confirm`/`select`/`input`/`editor`），当前没有通用 UI 可回答，会**自动取消**（相当于拒绝）并在卡片上显示提示；`notify` 通知会展示在卡片备注里。`handled` 类型的扩展命令会立即结束本次卡片，不会等待 `agent_settled`。
- **两种托管方式与单实例锁**：独立 CLI 与 Pi 扩展都通过 `PiFeishuHost` 完成「读取配置 → 获取 `gateway.lock` → 启动 runtime」；锁包含 PID / token / 来源，进程异常退出留下的过期锁会自动回收，保证同一数据目录只有一个飞书长连接。Pi 扩展把宿主实例保存在 `globalThis` 中，切换/重载 Pi 会话不会打断网关，仅在退出 Pi 时停止；网关拉起的 Pi RPC 子进程通过 `PI_FEISHU_CHILD=1` 让扩展休眠。
- **安全边界**：机器人以运行 `pi-feishu` 的系统用户权限工作，能读写该用户可访问的文件并执行命令。`allowedOpenIds` 只限制谁能在飞书里驱动它；生产使用建议配合 `allowedRoots`、独立的系统账号/容器或专用机器。

## 开发与测试

```bash
npm run typecheck     # TypeScript 严格类型检查
npm test              # 单元/网关/子进程/扩展测试（真实 Pi 集成测试默认跳过）
npm run build         # 输出 dist/
```

测试覆盖：

- `RunTracker` 事件归约（增量/终态、工具、重试、中止、压缩、扩展提示）
- `AgentManager` 多会话、follow-up、中止、崩溃恢复、改目录后的 `--session` 恢复、模型切换与回滚、LRU 休眠、关闭清理
- `PiRpcProcess` 对真实子进程的 JSONL 通信（含 U+2028、扩展对话框自动取消、abort、坏行、启动失败）
- 网关端到端（内存传输 + 假 Pi）：菜单导航、流式卡片、多会话、目录/模型限制、长回答分页、图片、访问控制、去重、并发队列、Typing/CrossMark 表情生命周期与竞态
- `registerApp` 一键创建流程（成功、拒绝、过期、手动凭据、覆盖保护、Lark 域名、二维码/打印内容）
- 网关单实例锁与扩展宿主：获取/释放、存活持有者阻塞、过期/损坏锁回收、启动失败释放锁；扩展注册命令/参数、未配置状态、`--no-feishu`、其他进程占用提示、子进程休眠

### 真实 Pi 集成测试

仓库附带一个使用**真实 Pi CLI**（`@earendil-works/pi-coding-agent` 1.12.x）+ 本地 OpenAI 兼容 mock 模型服务器的端到端测试，不访问外网、不触碰你的 `~/.pi` 配置：

```bash
# 1) 在任意临时目录安装 Pi CLI（或用你已有的 Pi）
npm install --prefix /tmp/pi-real @earendil-works/pi-coding-agent@1.12.0

# 2) 指向其 dist/bundle/cli.js 运行
PI_REAL_CLI=/tmp/pi-real/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js \
  npx vitest run test/real-pi.integration.test.ts
```

已验证的场景：模型轮换与会话级切换、思考档位、会话统计、原生引导和清空队列、扩展通知与提示模板、真实流式文本增量与节流卡片更新、真实 `bash` 工具调用及结果回流、真实模型切换、真实修改工作目录后休眠/用 `--session` 恢复并保留历史、第二个独立会话、未设置默认模型时自动选择模型。Windows 路径示例：

```powershell
$env:PI_REAL_CLI = "C:\temp\pi-real\node_modules\@earendil-works\pi-coding-agent\dist\bundle\cli.js"
npx vitest run test/real-pi.integration.test.ts
```

## 故障排查

先运行：

```bash
pi-feishu doctor
```

| 现象 | 排查 |
| --- | --- |
| `setup` 链接过期 / 拒绝授权 | 重新运行 `pi-feishu setup`；已有配置时会提示先备份或加 `--force` |
| SSH / 无图形界面的 Linux 服务器上 `/feishu setup` 报 `spawn xdg-open EACCES` | 无 `DISPLAY` / `WAYLAND_DISPLAY` 时已自动跳过调用 `xdg-open`，直接复制打印出的创建链接到本地飞书或浏览器打开；也可用 `/feishu setup --no-open` 显式关闭自动开浏览器 |
| `start` 报启动失败 | 检查 App ID/Secret、应用是否启用「长连接」事件订阅、网络能否访问 `open.feishu.cn`（Lark 为 `open.larksuite.com`） |
| 飞书里发消息没反应 | 是否已发布应用且你在可用范围；群聊是否 `@机器人`；是否被 `allowedOpenIds` 拦截（日志会记录）；应用后台事件订阅是否为长连接 |
| 卡片显示「无法获取模型列表」 | 在终端运行 `pi` 确认已 `/login` 或配置 provider；`/model auto` 后可让 Pi 自动选择 |
| 卡片显示「无法使用模型 provider/id」 | 默认模型已失效或被删除；在「默认模型」中选择可用模型，或发 `/model auto` 清除 |
| 提示「工作目录不存在」 | 发 `/cwd <存在的目录>`（或点击「工作目录」手动输入）；若配置了 `allowedRoots`，目录必须位于范围内。若所有允许目录均不可用，请先恢复目录或修改配置 |
| 配置/状态里的旧工作目录被删除 | 运行时回退到第一个有效的允许根目录，未设置限制时回退到用户主目录（`~`），等待中的会话目录也会自动修正并写回 `state.json`；`config.json` 的 `defaultCwd` 会在下次 `setup` 或手动修改时更新 |
| 修改目录/模型提示「正在运行」 | 先 `/stop` 或点击卡片上的「停止生成」 |
| `pi-feishu start` 或 `/feishu start` 提示「已有 pi-feishu 实例正在运行」 | 同一数据目录只允许一个网关（CLI 与 Pi 扩展共享）。先停止已有 CLI/Pi 会话；若确认那个 PID 已不存在，可删除 `~/.pi/feishu/gateway.lock` 后重试 |
| `pi install npm:pi-feishu-gateway` 后在 Pi 里没有 `/feishu` | 用 `pi list` 确认包已在列表中、`pi --help` 应出现 `--feishu` / `--no-feishu`；运行 `/feishu logs` 或查看 `~/.pi/feishu/gateway.log` |
| Windows 上提示找不到 `pi` | 确认 `where pi` 能找到；或在 `config.json` 中把 `piCommand` 设为 `pi.cmd` / 可执行文件的绝对路径 |

## 已知边界

- 扩展的阻塞式交互对话框目前只会自动取消，不会在飞书卡片里让你选择「允许/拒绝」。
- `pi install` 模式由 Pi TUI 进程托管，退出 Pi 后机器人即下线；需要 7×24 常驻请使用独立 CLI（`pi-feishu start`）。Pi 包可通过 `npm:pi-feishu-gateway` 或 GitHub git 来源安装。
- 暂不支持把文件、音频、视频作为输入发送给 Pi；图片输入支持最多 4 张、每张 ≤ 8 MB；Pi 输出的图片会在任务结束时以独立图片消息发送（用户自己发送的提示图片不会回显）。
- 飞书控制台菜单是**消息内交互卡片**，不会修改输入框上方的机器人持久菜单。
- 每个活跃会话对应一个 Pi 子进程；同时运行大量会话（超过 `maxLiveSessions` 且都在执行）时会有相应的内存占用。
- 同一时间每个飞书聊天的输入/回调按顺序处理；不同聊天、不同会话可并行。
- 流式卡片采用「发送交互卡片 + `im.message.patch` 渐进更新」实现（单卡片内更新文本、工具、状态并保留按钮），不是飞书 CardKit 2.0 的原生打字机逐字渲染；若需要原生 typewriter 可后续增加可选模式。

## License

MIT
