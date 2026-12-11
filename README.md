# ST-BaiBai-Image-Proxy（SillyTavern 通用生图后端转发插件 · 单仓库双端合一）

让手机通过 **内网穿透 / 局域网 / 公网域名** 访问电脑或服务器上的 SillyTavern（含官方版、整合包、Docker、Luker 等各版本）时，**无需在手机上挂梯子**，就能稳定使用 **柏宝绘（ST-BaiBai-Image）**、**智绘姬（st-chatu8）** 及其他生图插件调用海外 API 或电脑本地跑图工作台（ComfyUI / SD WebUI）。

---

## 核心特性

- **单仓库双端合一、零外部依赖**：仅使用 Node.js 内置模块，无需 `npm install`；前端扩展与后端插件共用同一个 Git 仓库，用户配置保存在 `server/config.local.json`（已被 `.gitignore` 忽略），后续自动更新不冲突。
- **多渠道生图转发（白名单机制，安全适配内网穿透）**：
  - **NovelAI 官方**（默认启用）：完整支持普通 JSON、**柏宝绘新版精准参考（`multipart/form-data`）**、Vibe 编码、订阅查询回退及 `Retry-After` 限流头。
  - **ComfyUI（本地 / 内网）**：默认强制直连不走代理，外网手机无需暴露 ComfyUI 端口即可完整使用全量模型/LoRA/CLIP 列表、排队进度、实时取消，且不会触发内网穿透长连接超时。
  - **SD WebUI (A1111 / Forge)**：本地/内网直连转发。
  - **OpenAI / Google Gemini (Imagen) / xAI Grok**：内置渠道开关，保留 `Authorization`、`x-goog-api-key`、查询参数等。
  - **自定义生图渠道**：可在酒馆扩展面板里自由增删任意第三方 NAI 兼容站、反代站、远程 ComfyUI，逐条设置「走电脑代理 / 强制直连」并一键测试连通性。
- **工具调用类破限预设兼容（独立纯前端开关，不装后端也能单用）**：
  - **响应侧解包**：完整整合 **柏宝绘（ST-BaiBai-Image）/ 柏宝书（ST-BaiBai-Book）× 工具调用破限（SPreset / 咩咩破限等）响应解包**，自动将 OpenAI / Gemini / Claude 的 `tool_calls` / `functionCall` / `tool_use` 解包为纯正文，支持非流式与流式 SSE（含单换行 `\n`）以及未闭合 `<think>` / `<thinking>` 自动补全；主聊天 100% 放行。
  - **柏宝书主动工具破限注入（实验性，默认关闭）**：针对柏宝书本身没有「预设模式」且默认带 `tool_choice: 'none'` 的特点，开启后可在柏宝书摘要 / 批量补摘 / 总结请求中主动注入单工具 `reply_output` 与可选 `tool_choice`（`required` / `auto` / `function`）并自动解包返回，让柏宝书副 API / 主 API 也能走工具调用破限，且不影响柏宝绘、查询重写、连通性测试与主聊天。
- **生图扩展转发与底层兼容独立开关**：
  - **扩展转发开关**：柏宝绘（`ST-BaiBai-Image`）、智绘姬（`st-chatu8`）、其他第三方生图插件 / 酒馆助手脚本、老插件 `XHR / jQuery $.ajax` 拦截兼容。
  - **底层特性**：总开关、自动接管开关、Multipart 防酒馆全局 `multer` 500 隧道、酒馆 Basic Auth 认证隔离、移动端 CSRF 过期 403 自动刷新重试。
- **公网安全加固**：
  - 无需关闭酒馆 CSRF 防护（`disableCsrfProtection` 保持 `false`）；
  - 兼容 `basicAuthMode: true` 与 `enableUserAccounts: true`，绝不泄漏酒馆账号密码；
  - 严格限制仅转发白名单内已启用渠道（防范 SSRF / 开放代理）；如需在公网彻底禁止网页修改配置，可在 `server/config.local.json` 中将 `allowRemoteConfig` 设为 `false`。

---

## 安装指南（适用于所有 SillyTavern 版本）

本插件由 **前端桥接扩展** 与 **服务端转发插件** 两部分组成，共用同一个 GitHub 仓库链接：

```text
https://github.com/Minecraft-ZB/ST-BaiBai-Image-Proxy.git
```

> ⚠️ **为什么不能只点「安装扩展」一步装完？**
> SillyTavern 出于安全机制，禁止网页端直接安装运行在 Node.js 后端的 `plugins` 插件；因此**前端**在酒馆网页里一键安装，**后端**需要放到酒馆根目录的 **`plugins` 文件夹（注意末尾有复数 `s`！）** 并开启 `enableServerPlugins: true`。
>
> ⚠️ **关于 TT 酒馆（TauriTavern）兼容性**：
> TT 酒馆的后端已从 Node.js 重写为 Rust（Tauri v2），官方不支持 SillyTavern 的 Node.js 服务端插件（`plugins/`），因此**多渠道生图后端转发功能不支持 TT 酒馆**。如果你只需要 **「工具调用类破限预设解包」** 与 **「柏宝书主动注入 `reply_output` 工具破限」**（纯前端功能），可直接在 TT 酒馆中仅安装前端扩展使用；本插件已适配 TT 酒馆启动后的 `fetch` 钩子自动重挂。

---

### 第 1 步：安装前端扩展（所有版本通用，网页一键安装）

1. 打开酒馆网页 → 点击顶部 **扩展（积木图标）** → 点击 **安装扩展**。
2. 在输入框粘贴本仓库地址并确认安装：
   ```text
   https://github.com/Minecraft-ZB/ST-BaiBai-Image-Proxy.git
   ```

---

### 第 2 步：安装服务端插件（按你的酒馆部署方式选择对应一项）

> 🔑 **先确认目录名**：后端必须装在酒馆根目录下的 **`plugins`** 文件夹（复数，带 **`s`**），最终目录应包含 `package.json` 和 `server/index.mjs`：
> ```text
> <酒馆根目录>/plugins/ST-BaiBai-Image-Proxy/
> ├── package.json
> ├── manifest.json
> ├── server/
> │   ├── index.mjs
> │   ├── config.mjs
> │   └── transport.mjs
> └── ...
> ```

#### 情况 A：普通本地酒馆（Windows / macOS / Linux 原生部署、一键整合包、启动器）

1. **放入后端代码**（以下两种方式任选其一）：
   - **方式 1（推荐，支持后续自动更新）**：在终端进入酒馆根目录的 `plugins` 文件夹（若没有该文件夹就先新建一个），执行：
     ```bash
     cd <你的SillyTavern根目录>/plugins
     git clone https://github.com/Minecraft-ZB/ST-BaiBai-Image-Proxy.git
     ```
   - **方式 2（不想敲命令，手动下载）**：点击本页面右上角绿色 **`Code` → `Download ZIP`**，解压后把文件夹重命名为 `ST-BaiBai-Image-Proxy`，放到 `<你的SillyTavern根目录>/plugins/` 下（确保里面直接能看到 `package.json` 和 `server` 文件夹，不要多套一层目录）。
2. **开启服务端插件开关**：用记事本/编辑器打开 `<你的SillyTavern根目录>/config.yaml`，找到并改为：
   ```yaml
   enableServerPlugins: true
   ```
   > 无需修改 `disableCsrfProtection`，保持 `false` 即可。
3. **重启酒馆**：关闭酒馆终端窗口，重新运行 `Start.bat`（Windows）或 `./start.sh`（macOS / Linux）。

---

#### 情况 B：Docker 部署（官方 SillyTavern Docker / Luker 等容器）

1. 确认你的 `docker-compose.yml` 已把宿主机 `plugins` 目录挂载进容器，例如：
   ```yaml
   volumes:
     - ./plugins:/home/node/app/plugins
     - ./config:/home/node/app/config
   ```
2. 在宿主机挂载的 `plugins` 目录里克隆本仓库（或手动下载 ZIP 解压放入）：
   ```bash
   cd <你的Docker目录>/plugins
   git clone https://github.com/Minecraft-ZB/ST-BaiBai-Image-Proxy.git
   ```
3. 打开宿主机挂载的 `config/config.yaml`，确认已开启：
   ```yaml
   enableServerPlugins: true
   ```
4. 重启容器并查看启动日志：
   ```bash
   docker restart <你的容器名>
   docker logs <你的容器名> --tail 30
   ```

---

#### 情况 C：手机 Termux（Android 本地酒馆）

1. 在 Termux 中进入酒馆的 `plugins` 目录克隆仓库：
   ```bash
   cd ~/SillyTavern/plugins
   git clone https://github.com/Minecraft-ZB/ST-BaiBai-Image-Proxy.git
   ```
2. 修改 `~/SillyTavern/config.yaml`，将 `enableServerPlugins` 改为 `true`。
3. 结束当前酒馆进程后重新启动即可。

---

#### 情况 D：云服务器 / VPS（Linux）

1. SSH 登录服务器，进入酒馆的 `plugins` 目录克隆仓库：
   ```bash
   cd /path/to/SillyTavern/plugins
   git clone https://github.com/Minecraft-ZB/ST-BaiBai-Image-Proxy.git
   ```
2. 修改酒馆根目录 `config.yaml`，开启 `enableServerPlugins: true`。
3. 重启酒馆进程（如 `pm2 restart` / `systemctl restart` / `docker restart`）。
4. 若服务器本身在海外、可直连 NAI / OpenAI 等接口，后面在网页里把「全局代理」留空直连即可。

---

### 第 3 步：验证安装成功

1. 查看酒馆启动日志，出现类似下面这行说明服务端已就绪：
   ```text
   [st-image-proxy] Ready v2.2.2 at /api/plugins/st-image-proxy (...)
   ```
2. 刷新酒馆网页（电脑和手机都刷新一次），打开顶部 **扩展 → ST 通用生图转发代理 (ST-BaiBai-Image-Proxy)**。
3. 顶部显示绿色 **`后端已连接`** 即安装成功！

---

## 快速配置指南

所有网络代理、渠道白名单和兼容开关都可以直接在酒馆扩展面板里修改，**点保存立即生效，无需重启酒馆**。

### 1. 手机免梯子用 NovelAI（适配柏宝绘、智绘姬等）

- **全局代理**：
  - 普通本地酒馆（Windows / macOS / Linux）：填你代理软件的本地端口（如 Clash Verge Rev 填 `http://127.0.0.1:7897`），或如果电脑开了 **TUN 模式** 也可以直接**留空**。
  - Docker 容器酒馆：填 `http://host.docker.internal:7897`（注意不要填 `127.0.0.1`），或直接**留空**走宿主机 TUN 模式。
  - 建议保持勾选 **「代理不可达时自动回退直连 / TUN」**。
- **渠道白名单**：`NovelAI 官方` 默认已启用，点旁边的 **「测试」** 确认可达即可。
- **柏宝绘设置**：保持使用内置的 **「官方」接入点**（无需修改地址），直接生图、编码 Vibe、使用精准参考均可自动走电脑转发。

### 2. 公网手机连接电脑本地 ComfyUI（以柏宝绘为例）

1. 在本插件面板的 **生图转发渠道白名单** 中勾选启用 **`ComfyUI（电脑本地）`**：
   - **目标地址**：原生本地酒馆用 `http://127.0.0.1:8188`，Docker 酒馆用 `http://host.docker.internal:8188`（端口按实际修改）。
   - **出站方式**：保持 **`强制直连`**（避免流量绕去梯子）。
   - 点 **「测试」** 确认绿色可达（若提示连接被拒，请在 ComfyUI / 启动器中开启允许局域网监听 `--listen 0.0.0.0` 并放行防火墙端口）。
2. 在柏宝绘「渠道 → ComfyUI」中：
   - 保持填写 `http://127.0.0.1:8188`（开启「自动接管」时自动走同源转发）；
   - 或直接点本插件卡片上的 **「复制路径」**，将 `/api/plugins/st-image-proxy/c/comfyui-local` 粘贴到柏宝绘的 ComfyUI 地址栏。

### 3. 添加其他生图渠道（第三方 NAI 站 / OpenAI / Gemini / Grok / SD WebUI）

- **内置渠道**：直接在白名单列表中勾选对应渠道（如 `OpenAI 生图`、`Google Gemini / Imagen`、`xAI Grok 生图`、`SD WebUI`），点 **「测试」** 即可。
- **第三方站 / 自定义反代**：点击 **「+ 添加自定义渠道」**，填写名称、目标 `http(s)://` 地址、选择「走电脑代理」或「强制直连」即可立即生效。

### 4. 工具调用类预设兼容开关（SPreset / 咩咩破限等）

- **纯前端生效**：即使你**只安装了前端扩展、未安装后端插件**（或关闭了生图转发总开关），该区域开关依然可以独立运行，开启后可直接移除酒馆助手里单独的「工具调用破限解包桥接」脚本。
- **开关说明**：
  - **启用工具调用破限响应解包**：总开关；
  - **兼容柏宝绘**：匹配柏宝绘预设模式、漫画、选段、重写请求特征，解包返回的工具调用内容；
  - **兼容柏宝书（响应解包兜底）**：若柏宝书请求返回了工具调用格式，自动解包回纯文本；
  - **柏宝书主动注入 `reply_output` 工具破限（实验性，默认关闭）**：由于柏宝书目前只支持自带提示词走副 API / 主 API（没有柏宝绘那种「预设模式」且副 API 请求体默认带 `tool_choice: 'none'`），勾选本项后，本插件会在柏宝书发起**单楼摘要 / 批量补摘 / 自动或手动总结**时，自动移除 `tool_choice: 'none'`、注入单工具 `reply_output` 并追加简短工具输出要求，再于返回侧自动解包还原为柏宝书所需的 `<thinking> + JSON` 文本。
    - **注入策略（`tool_choice`）**：默认 `required`（破限强制力最强）；若所用模型或中转站不支持 `tool_choice=required` 而报 400 错误，请切换为 **`auto`**（或尝试 `function`）。
    - **安全隔离**：按消息结构精准匹配柏宝书（含旧版 `v1.2.x` 并自动剥离末尾 `<thinking>` 预填充），即使同对话/世界书里同时使用柏宝绘（含 `<bbi_image>` 标签）也不会误排除；同时不会误触柏宝绘任务提示词、主聊天、柏宝书连通性测试或向量查询重写，也不会覆盖已有非空 `tools`。
    - **与第三方工具破限反代（如双马尾等）同用说明**：若你连接的上游反代本身也会强制改写/替换 `tools`（例如替换为 `submit_story_output`），最终模型看到的工具定义以上游反代覆盖结果为准；本插件返回侧仍会自动解包这些非 `context` 单输出工具名。
  - 面板下方配有彩色状态诊断卡片和 **「复制诊断」** 按钮：实时区分 `⏳ 流式接收中`、`✅ 正常生效`、`⚠️ 上游内容审核拦截 (content_filter)`、`⚠️ 输出超长截断 (length)`、`⚠️ 模型未走工具直接输出纯文本`、`⚠️ 已有外部工具冲突（如 submit_story_output）` 以及 `❌ HTTP / 上游报错`，且复制内容绝不含聊天正文或密钥，方便一眼自查或发给作者排查。

### 5. 生图扩展转发与底层开关说明

- **柏宝绘兼容**：支持 NAI 精准参考、订阅测试回退、ComfyUI 与自定义 NAI 接入点。
- **智绘姬兼容**：额外接管 `api.novelai.net/user/subscription` 与 NAI / 第三方站。
- **其他第三方生图插件 / 酒馆助手脚本兼容**：覆盖 OpenAI、Gemini、Grok、WebUI 与自定义渠道的 `fetch` 请求。
- **老插件 XHR / `jQuery $.ajax` 兼容**：如使用的老扩展走 `$.ajax` 而非 `fetch`，按需勾选。
- **Multipart 隧道**：绕过酒馆全局 `multer().single('avatar')` 拦截，解决柏宝绘精准参考 / 传图报 `500 Internal Server Error` 问题。

---

## 更新与卸载

- **更新**：
  - 前端：在酒馆 **扩展** 页面点击本扩展的更新按钮即可。
  - 后端：若 `config.yaml` 开启了 `enableServerPluginsAutoUpdate: true` 且通过 `git clone` 安装，重启酒馆会自动 `git pull` 更新；也可手动进入 `plugins/ST-BaiBai-Image-Proxy` 执行 `git pull` 后重启酒馆。
- **卸载**：在酒馆扩展页删除前端扩展，并删除 `<酒馆根目录>/plugins/ST-BaiBai-Image-Proxy` 后重启酒馆即可。

---

## 常见问题排查

| 现象 | 原因与解决方法 |
|---|---|
| 面板提示「后端未就绪 (HTTP 404)」 | 检查后端是否放进了复数目录 **`plugins/`**（不是 `plugin/`）、`config.yaml` 中是否开启 `enableServerPlugins: true`、以及是否已重启酒馆。 |
| 手动下载 ZIP 后后端没加载 | 检查解压是否多套了一层目录，确保 `plugins/ST-BaiBai-Image-Proxy/package.json` 直接位于该路径下。 |
| Docker 里点「测试」报 `ECONNREFUSED 127.0.0.1` | 容器内的 `127.0.0.1` 是容器自身而非宿主机，请改为 `http://host.docker.internal:端口`（或把代理留空走 TUN）。 |
| 精准参考或传图报 `500 Internal Server Error` | 确保本插件的 **「Multipart 隧道」** 开关已打开，并刷新页面确保前端已加载最新版本。 |
| 电脑能用 ComfyUI，但 Docker 测不通 `host.docker.internal:8188` | 在 ComfyUI 启动参数中加上 `--listen 0.0.0.0`，并检查系统防火墙是否放行 `8188` 端口。 |
| 开启「柏宝书主动注入 `reply_output`」后摘要报 400 或中转不支持 `tool_choice` | 在本插件面板把 **注入策略** 从 `required` 改选为 **`auto`**；若所用副 API 模型本身不支持工具调用（Function Calling），关闭该实验性开关即可恢复原样。 |

---

## 本地开发自检

```bash
npm test
# 或
node --test test/st-image-proxy.test.mjs
```
