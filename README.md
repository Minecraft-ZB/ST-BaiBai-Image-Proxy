# ST-BaiBai-Image-Proxy（SillyTavern 通用生图后端转发插件 · 单仓库双端合一）

让手机通过**内网穿透 / 局域网**访问电脑上的 SillyTavern（含 Luker 等分支）时，**无需在手机上挂梯子**，即可让各类生图扩展把出图请求经电脑端酒馆后端转发出去，同时兼容本地 ComfyUI / SD WebUI 与海外多渠道生图 API。

## 核心能力

- **单仓库双端合一、零外部依赖**：仅使用 Node.js 内置模块，无需 `npm install`；前端与后端共用同一个 Git 仓库链接，用户本地配置存放在 `.gitignore` 忽略的 `server/config.local.json`，后续 `git pull` 自动更新永不冲突。
- **多渠道生图转发（白名单机制，保障内网穿透安全）**：
  - **NovelAI 官方**（默认启用；支持普通 JSON、**精准参考 `multipart/form-data`**、Vibe 编码、订阅查询与 `Retry-After` 限流头）
  - **OpenAI 生图 API**（`api.openai.com/v1/images`）
  - **Google Gemini / Imagen**（`generativelanguage.googleapis.com`，保留 `x-goog-api-key` 与查询参数）
  - **xAI Grok 生图**（`api.x.ai/v1/images`）
  - **ComfyUI 本地 / 内网**（默认强制直连不走梯子，让外网手机也能调家里电脑的本地 ComfyUI）
  - **SD WebUI (A1111 / Forge) 本地 / 内网**（默认强制直连）
  - **无限自定义渠道**：在网页面板中自由增删第三方 NAI 兼容站、反代域名、远程 ComfyUI 节点，可逐条设置「走电脑代理 / 强制直连」并一键测速。
- **工具与底层兼容独立开关**：
  - 工具兼容开关：柏宝绘（`ST-BaiBai-Image`）、智绘姬（`st-chatu8`）、其他第三方生图插件 / 酒馆助手脚本、老插件 `XMLHttpRequest` / `jQuery $.ajax` 拦截兼容。
  - 特性开关：总开关、自动接管开关、Multipart 防 `multer` 500 隧道、酒馆 Basic Auth 认证隔离、移动端 CSRF 过期 403 自动刷新重试。
- **内网穿透安全设计**：
  - 不关闭 CSRF 防护（`disableCsrfProtection` 保持 `false`）；
  - 兼容 `basicAuthMode: true` 与 `enableUserAccounts: true`，绝不将酒馆密码泄漏给上游 API；
  - 严格限制仅转发白名单内已启用渠道，防范开放代理 / SSRF；如需在公网彻底锁定网页改配置，可在 `server/config.local.json` 中设置 `"allowRemoteConfig": false`。

---

## 安装方式（同一个 Git 链接装两端）

### 第 1 步：安装前端扩展（酒馆网页一键装）

1. 打开酒馆 → 顶部 **扩展（积木图标）** → **安装扩展**。
2. 粘贴以下 Git 链接，点击安装即可：
   ```text
   https://github.com/Minecraft-ZB/ST-BaiBai-Image-Proxy.git
   ```

### 第 2 步：安装服务端插件（电脑端 1 条命令）

> SillyTavern 出于安全机制不允许网页端安装 `plugins/` 服务端插件，因此后端只需在电脑上克隆一次同一仓库；开启 `enableServerPluginsAutoUpdate: true` 后，以后重启酒馆会自动 `git pull` 同步更新。

1. 进入酒馆的 `plugins` 目录（Docker 版即宿主机挂载的 `./plugins` 目录），执行：
   ```bash
   git clone https://github.com/Minecraft-ZB/ST-BaiBai-Image-Proxy.git
   ```
2. 确认酒馆 `config.yaml` 中已开启：
   ```yaml
   enableServerPlugins: true
   ```
3. **重启酒馆**（Docker 版执行 `docker restart <容器名>`），启动日志出现下面这行即成功：
   ```text
   [st-image-proxy] Ready v2.0.0 at /api/plugins/st-image-proxy (...)
   ```

### 第 3 步：在酒馆网页里配置与使用

刷新酒馆页面，在 **扩展 → ST 通用生图转发代理 (ST-BaiBai-Image-Proxy)** 中：
1. 确认顶部显示绿色 **`后端已连接`**；
2. 在 **后端网络代理配置** 中填入电脑代理地址（如 Clash Verge Rev 本地填 `http://127.0.0.1:7897`，Docker 容器填 `http://host.docker.internal:7897`，或**留空直接走 TUN 虚拟网卡**），点「保存网络配置」立即生效，**无需重启酒馆**；
3. 按需勾选 **工具兼容开关** 与 **生图转发渠道白名单**，点每条渠道旁的 **「测试」** 即可验证连通性。

---

## 本地自检测试

```bash
npm test
# 或
node --test test/st-image-proxy.test.mjs
```
