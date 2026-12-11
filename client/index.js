import {
    CHANNEL_ROUTE_PREFIX,
    createFetchBridge,
    DEFAULT_CLIENT_PREFS,
    installManagedFetchBridge,
    installXhrBridge,
    mergeClientPrefs,
    PROXY_PREFIX,
} from './bridge.js';
import { formatToolCallDiagnosis } from './toolcallUnwrap.js';

const MODULE_KEY = 'st_image_proxy';
const PREFS_STORAGE_KEY = 'st_image_proxy.prefs.v2';
const CHANNELS_CACHE_KEY = 'st_image_proxy.channels_cache.v2';

const HEALTH_URL = `${PROXY_PREFIX}/health`;
const CONFIG_URL = `${PROXY_PREFIX}/config`;

const DEFAULT_FALLBACK_CHANNELS = [
    {
        id: 'nai-official',
        name: 'NovelAI 官方',
        category: 'nai',
        enabled: true,
        baseUrl: 'https://image.novelai.net',
        matchUrls: ['https://image.novelai.net', 'https://api.novelai.net/user/subscription'],
        pathPrefixes: ['/ai/', '/user/subscription'],
        routeMode: 'proxy',
        builtin: true,
    },
];

function readJsonStorage(key, fallback) {
    try {
        const raw = localStorage.getItem(key);
        if (!raw) return fallback;
        return JSON.parse(raw);
    } catch {
        return fallback;
    }
}

function writeJsonStorage(key, value) {
    try {
        localStorage.setItem(key, JSON.stringify(value));
    } catch {
        // Ignore restricted storage errors.
    }
}

function escapeHtml(text) {
    return String(text ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
}

function initBrowserPlugin() {
    if (globalThis.__ST_IMAGE_PROXY_INSTALLED__) return;
    globalThis.__ST_IMAGE_PROXY_INSTALLED__ = true;

    const isTauriTavern = () => Boolean(globalThis.__TAURITAVERN__ || globalThis.__TAURITAVERN_MAIN_READY__);
    const rawFetch = (url, init) => {
        const fn = fetchManager?.getDownstream?.() || origFetch;
        return fn(url, init);
    };

    const origFetch = globalThis.fetch.bind(globalThis);
    let fetchManager = null;

    const state = {
        prefs: mergeClientPrefs(readJsonStorage(PREFS_STORAGE_KEY, DEFAULT_CLIENT_PREFS)),
        serverStatus: 'checking', // 'checking' | 'ok' | 'unavailable'
        serverDetail: '正在检测酒馆服务端转发插件…',
        inDocker: false,
        allowRemoteConfig: true,
        serverConfig: {
            proxyUrl: '',
            fallbackDirect: true,
            timeoutMs: 180000,
            allowRemoteConfig: true,
            channels: readJsonStorage(CHANNELS_CACHE_KEY, DEFAULT_FALLBACK_CHANNELS),
        },
        saving: false,
        lastToolCallDebug: null,
    };

    let healthPromise = null;

    function getContext() {
        return globalThis.SillyTavern?.getContext?.() ?? null;
    }

    function getStHeaders(extra = {}) {
        const headers = new Headers(getContext()?.getRequestHeaders?.() || {});
        for (const [k, v] of Object.entries(extra)) {
            headers.set(k, v);
        }
        return headers;
    }

    async function stApiFetch(url, init = {}) {
        const headers = getStHeaders(init.headers || {});
        let resp = await rawFetch(url, { ...init, credentials: 'same-origin', headers });
        if (resp.status === 403) {
            const tokResp = await rawFetch('/csrf-token', { method: 'GET', credentials: 'same-origin' }).catch(
                () => null,
            );
            const tokData = tokResp?.ok ? await tokResp.json().catch(() => null) : null;
            if (typeof tokData?.token === 'string' && tokData.token) {
                const retryHeaders = new Headers(headers);
                retryHeaders.set('X-CSRF-Token', tokData.token);
                resp = await rawFetch(url, { ...init, credentials: 'same-origin', headers: retryHeaders });
            }
        }
        return resp;
    }

    function notify(type, message, title = 'ST 通用生图代理') {
        const toast = globalThis.toastr;
        if (toast && typeof toast[type] === 'function') {
            toast[type](message, title);
        } else {
            console.log(`[${title}] ${message}`);
        }
    }

    function saveClientPrefs() {
        writeJsonStorage(PREFS_STORAGE_KEY, state.prefs);
        const ctx = getContext();
        if (ctx?.extensionSettings) {
            ctx.extensionSettings[MODULE_KEY] = JSON.parse(JSON.stringify(state.prefs));
            ctx.saveSettingsDebounced?.();
        }
    }

    function syncPrefsFromContext() {
        const ctx = getContext();
        if (!ctx?.extensionSettings) return false;
        const saved = ctx.extensionSettings[MODULE_KEY];
        if (saved && typeof saved === 'object') {
            state.prefs = mergeClientPrefs(saved);
            writeJsonStorage(PREFS_STORAGE_KEY, state.prefs);
        } else {
            ctx.extensionSettings[MODULE_KEY] = JSON.parse(JSON.stringify(state.prefs));
        }
        renderPanel();
        return true;
    }

    async function loadServerConfig() {
        try {
            const resp = await rawFetch(CONFIG_URL, {
                method: 'GET',
                credentials: 'same-origin',
                cache: 'no-store',
            });
            if (!resp.ok) return false;
            const data = await resp.json().catch(() => null);
            if (!data?.ok || !data.config) return false;
            state.inDocker = Boolean(data.inDocker);
            state.serverConfig = data.config;
            state.allowRemoteConfig = data.config.allowRemoteConfig !== false;
            writeJsonStorage(CHANNELS_CACHE_KEY, data.config.channels || []);
            return true;
        } catch {
            return false;
        }
    }

    async function checkServerHealth(force = false) {
        if (!force && healthPromise) return healthPromise;
        state.serverStatus = 'checking';
        state.serverDetail = '正在检测服务端插件…';
        renderStatus();

        healthPromise = (async () => {
            try {
                const resp = await rawFetch(HEALTH_URL, {
                    method: 'GET',
                    credentials: 'same-origin',
                    cache: 'no-store',
                });
                if (!resp.ok) {
                    state.serverStatus = 'unavailable';
                    state.serverDetail = isTauriTavern()
                        ? '检测到 TT 酒馆（纯前端模式）：生图后端转发不可用，下方「工具调用类预设兼容 / 柏宝书主动注入」可独立运行'
                        : `后端未就绪 (HTTP ${resp.status})：请确认 plugins/ 已安装服务端插件并开启 enableServerPlugins: true`;
                    return false;
                }
                const data = await resp.json().catch(() => null);
                if (!data?.ok) {
                    state.serverStatus = 'unavailable';
                    state.serverDetail = isTauriTavern()
                        ? '检测到 TT 酒馆（纯前端模式）：生图后端转发不可用，下方「工具调用类预设兼容 / 柏宝书主动注入」可独立运行'
                        : '后端响应异常，请检查 plugins/ST-BaiBai-Image-Proxy';
                    return false;
                }
                state.inDocker = Boolean(data.inDocker);
                state.allowRemoteConfig = data.allowRemoteConfig !== false;
                await loadServerConfig();

                state.serverStatus = 'ok';
                const routeDesc = data.proxyConfigured
                    ? `代理 ${data.proxyUrl}${data.fallbackDirect ? ' (自动回退直连/TUN)' : ''}`
                    : '直连 / TUN 模式';
                state.serverDetail = `后端已连接 (v${data.version} · ${data.enabledChannels}/${data.totalChannels} 渠道已启用 · ${routeDesc})`;
                return true;
            } catch {
                state.serverStatus = 'unavailable';
                state.serverDetail = isTauriTavern()
                    ? '检测到 TT 酒馆（纯前端模式）：生图后端转发不可用，下方「工具调用类预设兼容 / 柏宝书主动注入」可独立运行'
                    : '无法连接服务端插件，请确认已重启酒馆';
                return false;
            } finally {
                renderPanel();
            }
        })();

        return healthPromise;
    }

    async function persistServerConfig(nextConfig) {
        if (state.saving) return false;
        state.saving = true;
        try {
            const resp = await stApiFetch(CONFIG_URL, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(nextConfig),
            });
            const data = await resp.json().catch(() => null);
            if (!resp.ok || !data?.ok) {
                notify('error', data?.message || `保存失败 (HTTP ${resp.status})`);
                return false;
            }
            state.serverConfig = data.config;
            writeJsonStorage(CHANNELS_CACHE_KEY, data.config.channels || []);
            await checkServerHealth(true);
            notify('success', '后端配置已保存并立即生效');
            return true;
        } catch (error) {
            notify('error', `保存失败：${error.message}`);
            return false;
        } finally {
            state.saving = false;
        }
    }

    async function testChannel(channelId, channelName) {
        try {
            const resp = await stApiFetch(`${PROXY_PREFIX}/test/${encodeURIComponent(channelId)}`, {
                method: 'POST',
            });
            const data = await resp.json().catch(() => null);
            if (resp.ok && data?.ok) {
                const viaText = data.via === 'proxy' ? '经电脑代理' : '直连/TUN';
                notify('success', `${channelName} 可达（HTTP ${data.status} · ${viaText} · ${data.latencyMs}ms）`);
            } else {
                notify('error', `${channelName} 不可达：${data?.message || `HTTP ${resp.status}`}`);
            }
        } catch (error) {
            notify('error', `${channelName} 测试出错：${error.message}`);
        }
    }

    // Install generation-guarded fetch bridge so late host re-patching (e.g. TauriTavern's initializeTauriIntegration)
    // can never bypass our /api/backends/chat-completions/generate interceptor.
    fetchManager = installManagedFetchBridge(globalThis, (downstream) =>
        createFetchBridge({
            origFetch: downstream,
            getOrigin: () => globalThis.location.origin,
            getPrefs: () => state.prefs,
            getChannels: () => state.serverConfig.channels || [],
            ensureServerHealthy: () => checkServerHealth(false),
            getContextHeaders: () => getContext()?.getRequestHeaders?.(),
            onToolCallDebug: (info) => {
                state.lastToolCallDebug = info;
                globalThis.__ST_IMAGE_PROXY_UNWRAP_DEBUG__ = info;
                renderToolCallDebug();
            },
        }),
    );

    const ensureBridgeTop = () => {
        if (fetchManager?.ensureOnTop?.()) {
            renderToolCallDebug();
        }
    };

    const ttReady = globalThis.__TAURITAVERN__?.ready || globalThis.__TAURITAVERN_MAIN_READY__;
    if (ttReady && typeof ttReady.then === 'function') {
        void ttReady.then(ensureBridgeTop, ensureBridgeTop);
    }

    installXhrBridge({
        XHRClass: globalThis.XMLHttpRequest,
        getOrigin: () => globalThis.location.origin,
        getPrefs: () => state.prefs,
        getChannels: () => state.serverConfig.channels || [],
        isServerHealthySync: () => state.serverStatus === 'ok',
        getContextHeaders: () => getContext()?.getRequestHeaders?.(),
    });

    void checkServerHealth(false);

    /* ============ Settings Panel UI ============ */

    function renderStatus() {
        const el = document.getElementById('stip_status_text');
        if (!el) return;
        el.textContent = state.serverDetail;
        el.className = `stip-status-text ${
            state.serverStatus === 'ok'
                ? 'stip-status-ok'
                : state.serverStatus === 'unavailable'
                  ? 'stip-status-err'
                  : ''
        }`;
    }

    function bindCheckbox(id, getter, setter) {
        const el = document.getElementById(id);
        if (!el) return;
        el.checked = Boolean(getter());
        el.onchange = () => {
            setter(el.checked);
            saveClientPrefs();
        };
    }

    function renderChannels() {
        const listEl = document.getElementById('stip_channel_list');
        if (!listEl) return;
        const channels = state.serverConfig.channels || [];
        const disabledAttr = !state.allowRemoteConfig || state.serverStatus !== 'ok' ? 'disabled' : '';

        listEl.innerHTML = channels
            .map((ch) => {
                const relPath = `${CHANNEL_ROUTE_PREFIX}${ch.id}`;
                return `
                    <div class="stip-channel-card" data-channel-id="${escapeHtml(ch.id)}">
                        <div class="stip-channel-head">
                            <label class="stip-channel-title">
                                <input type="checkbox" class="stip-ch-enabled" ${ch.enabled ? 'checked' : ''} ${disabledAttr} />
                                <span>${escapeHtml(ch.name)}</span>
                                <span class="stip-badge">${escapeHtml(ch.category)}</span>
                            </label>
                            <div class="stip-channel-actions">
                                <button type="button" class="menu_button stip-btn-sm stip-ch-test" ${state.serverStatus !== 'ok' ? 'disabled' : ''}>测试</button>
                                <button type="button" class="menu_button stip-btn-sm stip-ch-copy">复制路径</button>
                                ${
                                    ch.builtin
                                        ? ''
                                        : `<button type="button" class="menu_button stip-btn-sm stip-ch-del" ${disabledAttr}>删除</button>`
                                }
                            </div>
                        </div>
                        <div class="stip-channel-meta">
                            <div class="stip-field-row">
                                <label>目标地址</label>
                                <input type="text" class="text_pole stip-ch-url" value="${escapeHtml(ch.baseUrl)}" ${disabledAttr} />
                            </div>
                            <div class="stip-field-row">
                                <label>出站方式</label>
                                <select class="text_pole stip-ch-route" ${disabledAttr}>
                                    <option value="proxy" ${ch.routeMode === 'proxy' ? 'selected' : ''}>走电脑代理（失败可回退直连/TUN）</option>
                                    <option value="direct" ${ch.routeMode === 'direct' ? 'selected' : ''}>强制直连（不走代理，适合本地服务）</option>
                                </select>
                            </div>
                            <div class="stip-channel-rel">手动相对地址：<code>${escapeHtml(relPath)}</code></div>
                        </div>
                    </div>
                `;
            })
            .join('');

        for (const card of listEl.querySelectorAll('.stip-channel-card')) {
            const id = card.getAttribute('data-channel-id');
            const ch = channels.find((item) => item.id === id);
            if (!ch) continue;

            card.querySelector('.stip-ch-enabled')?.addEventListener('change', (e) => {
                ch.enabled = e.target.checked;
                void persistServerConfig(state.serverConfig);
            });
            card.querySelector('.stip-ch-url')?.addEventListener('change', (e) => {
                const nextUrl = e.target.value.trim();
                if (!nextUrl) return;
                const oldUrl = ch.baseUrl;
                ch.baseUrl = nextUrl;
                if (!ch.builtin) {
                    ch.matchUrls = [nextUrl];
                } else if (Array.isArray(ch.matchUrls) && ch.matchUrls.includes(oldUrl)) {
                    ch.matchUrls = ch.matchUrls.map((u) => (u === oldUrl ? nextUrl : u));
                }
                void persistServerConfig(state.serverConfig);
            });
            card.querySelector('.stip-ch-route')?.addEventListener('change', (e) => {
                ch.routeMode = e.target.value;
                void persistServerConfig(state.serverConfig);
            });
            card.querySelector('.stip-ch-test')?.addEventListener('click', () => {
                void testChannel(ch.id, ch.name);
            });
            card.querySelector('.stip-ch-copy')?.addEventListener('click', async () => {
                const rel = `${CHANNEL_ROUTE_PREFIX}${ch.id}`;
                try {
                    await navigator.clipboard.writeText(rel);
                    notify('success', `已复制：${rel}`);
                } catch {
                    window.prompt('请手动复制相对路径：', rel);
                }
            });
            card.querySelector('.stip-ch-del')?.addEventListener('click', () => {
                state.serverConfig.channels = state.serverConfig.channels.filter((item) => item.id !== id);
                void persistServerConfig(state.serverConfig);
            });
        }
    }

    function renderToolCallDebug() {
        const box = document.getElementById('stip_toolcall_debug_box');
        const sumEl = document.getElementById('stip_toolcall_summary');
        const detailEl = document.getElementById('stip_toolcall_debug');
        if (!sumEl || !detailEl) return;

        const diag = formatToolCallDiagnosis(state.lastToolCallDebug, {
            hookOnTop: Boolean(fetchManager?.isOnTop?.()),
        });
        state.lastToolCallCopyText = diag.copyText;
        sumEl.textContent = diag.summary;
        detailEl.textContent = diag.detail;
        if (box) {
            box.className = `stip-diag-box stip-diag-${diag.level}`;
        }
    }

    function syncToolCallControlStates() {
        const enabled = Boolean(state.prefs.toolCallUnwrap.enabled);
        const injectOn = Boolean(state.prefs.toolCallUnwrap.baibaiBookInject);
        const bbiEl = document.getElementById('stip_toolcall_bbi');
        const bbbEl = document.getElementById('stip_toolcall_bbb');
        const injectEl = document.getElementById('stip_toolcall_bbb_inject');
        const choiceEl = document.getElementById('stip_toolcall_bbb_choice');
        if (bbiEl) bbiEl.disabled = !enabled;
        if (bbbEl) bbbEl.disabled = !enabled;
        if (injectEl) injectEl.disabled = !enabled;
        if (choiceEl) {
            choiceEl.value = state.prefs.toolCallUnwrap.baibaiBookToolChoice || 'required';
            choiceEl.disabled = !enabled || !injectOn;
        }
    }

    function renderPanel() {
        renderStatus();
        renderToolCallDebug();

        bindCheckbox(
            'stip_toolcall_enabled',
            () => state.prefs.toolCallUnwrap.enabled,
            (v) => {
                state.prefs.toolCallUnwrap.enabled = v;
                syncToolCallControlStates();
            },
        );
        bindCheckbox(
            'stip_toolcall_bbi',
            () => state.prefs.toolCallUnwrap.baibaiImage,
            (v) => {
                state.prefs.toolCallUnwrap.baibaiImage = v;
            },
        );
        bindCheckbox(
            'stip_toolcall_bbb',
            () => state.prefs.toolCallUnwrap.baibaiBook,
            (v) => {
                state.prefs.toolCallUnwrap.baibaiBook = v;
            },
        );
        bindCheckbox(
            'stip_toolcall_bbb_inject',
            () => state.prefs.toolCallUnwrap.baibaiBookInject,
            (v) => {
                state.prefs.toolCallUnwrap.baibaiBookInject = v;
                ensureBridgeTop();
                syncToolCallControlStates();
            },
        );
        const choiceSelect = document.getElementById('stip_toolcall_bbb_choice');
        if (choiceSelect) {
            choiceSelect.value = state.prefs.toolCallUnwrap.baibaiBookToolChoice || 'required';
            choiceSelect.onchange = () => {
                state.prefs.toolCallUnwrap.baibaiBookToolChoice = choiceSelect.value;
                saveClientPrefs();
            };
        }
        syncToolCallControlStates();

        bindCheckbox(
            'stip_master_enabled',
            () => state.prefs.masterEnabled,
            (v) => {
                state.prefs.masterEnabled = v;
            },
        );
        bindCheckbox(
            'stip_auto_intercept',
            () => state.prefs.autoIntercept,
            (v) => {
                state.prefs.autoIntercept = v;
            },
        );
        bindCheckbox(
            'stip_tool_baibai',
            () => state.prefs.tools.baibaiImage,
            (v) => {
                state.prefs.tools.baibaiImage = v;
            },
        );
        bindCheckbox(
            'stip_tool_chatu8',
            () => state.prefs.tools.chatu8,
            (v) => {
                state.prefs.tools.chatu8 = v;
            },
        );
        bindCheckbox(
            'stip_tool_generic',
            () => state.prefs.tools.genericPlugins,
            (v) => {
                state.prefs.tools.genericPlugins = v;
            },
        );
        bindCheckbox(
            'stip_tool_xhr',
            () => state.prefs.tools.xhrCompat,
            (v) => {
                state.prefs.tools.xhrCompat = v;
            },
        );
        bindCheckbox(
            'stip_feat_multipart',
            () => state.prefs.features.multipartTunnel,
            (v) => {
                state.prefs.features.multipartTunnel = v;
            },
        );
        bindCheckbox(
            'stip_feat_auth',
            () => state.prefs.features.isolateAuth,
            (v) => {
                state.prefs.features.isolateAuth = v;
            },
        );
        bindCheckbox(
            'stip_feat_csrf',
            () => state.prefs.features.csrfAutoRetry,
            (v) => {
                state.prefs.features.csrfAutoRetry = v;
            },
        );

        const proxyInput = document.getElementById('stip_proxy_url');
        const fallbackCb = document.getElementById('stip_fallback_direct');
        const timeoutInput = document.getElementById('stip_timeout_sec');
        const saveProxyBtn = document.getElementById('stip_save_proxy');
        const dockerHint = document.getElementById('stip_docker_hint');

        const canEditServer = state.serverStatus === 'ok' && state.allowRemoteConfig;
        if (proxyInput) {
            proxyInput.value = state.serverConfig.proxyUrl || '';
            proxyInput.disabled = !canEditServer;
        }
        if (fallbackCb) {
            fallbackCb.checked = Boolean(state.serverConfig.fallbackDirect);
            fallbackCb.disabled = !canEditServer;
        }
        if (timeoutInput) {
            timeoutInput.value = String(Math.round((state.serverConfig.timeoutMs || 180000) / 1000));
            timeoutInput.disabled = !canEditServer;
        }
        if (saveProxyBtn) {
            saveProxyBtn.disabled = !canEditServer;
        }
        if (dockerHint) {
            dockerHint.textContent = state.inDocker
                ? '检测到运行在 Docker 容器中：填代理请用 http://host.docker.internal:7897，或留空直接走宿主机 TUN 模式。'
                : '运行在宿主机本地：填代理如 http://127.0.0.1:7897，或留空直接走系统 TUN 模式。';
        }

        renderChannels();
    }

    function mountSettingsPanel() {
        if (document.getElementById('stip_settings_root')) return true;
        const host =
            document.getElementById('extensions_settings2') ||
            document.getElementById('extensions_settings');
        if (!host) return false;

        const root = document.createElement('div');
        root.id = 'stip_settings_root';
        root.className = 'extension_container stip-panel';
        root.innerHTML = `
            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b>ST 通用生图转发代理 (ST-BaiBai-Image-Proxy)</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                    <div class="stip-status-row">
                        <span id="stip_status_text" class="stip-status-text">正在检测…</span>
                        <button id="stip_recheck_btn" type="button" class="menu_button stip-btn-sm">重新检测</button>
                    </div>

                    <div class="stip-switch-list">
                        <label class="stip-switch-item">
                            <input id="stip_master_enabled" type="checkbox" />
                            <span><b>总开关：启用生图后端转发桥接</b></span>
                        </label>
                        <label class="stip-switch-item">
                            <input id="stip_auto_intercept" type="checkbox" />
                            <span>
                                <b>自动接管已启用渠道的请求</b>
                                <small class="stip-switch-desc">开启后无需改动原插件地址；关闭后仅对手动填入相对路径的渠道生效。</small>
                            </span>
                        </label>
                    </div>

                    <div class="stip-section">
                        <div class="stip-section-title">工具调用类预设兼容（独立纯前端开关）</div>
                        <div class="stip-switch-list">
                            <label class="stip-switch-item">
                                <input id="stip_toolcall_enabled" type="checkbox" />
                                <span>
                                    <b>启用工具调用破限响应解包（SPreset / 咩咩破限等）</b>
                                    <small class="stip-switch-desc">自动把 OpenAI / Gemini / Claude 的 tool_calls / functionCall / tool_use 还原为纯正文，支持非流式与流式 SSE 及未闭合 &lt;think&gt; 自动补全；主聊天 100% 放行。开启后可移除酒馆助手里单独的解包桥接脚本。</small>
                                </span>
                            </label>
                            <label class="stip-switch-item">
                                <input id="stip_toolcall_bbi" type="checkbox" />
                                <span>兼容 柏宝绘（ST-BaiBai-Image：预设/漫画/选段/重写）</span>
                            </label>
                            <label class="stip-switch-item">
                                <input id="stip_toolcall_bbb" type="checkbox" />
                                <span>
                                    兼容 柏宝书（ST-BaiBai-Book：响应解包兜底）
                                    <small class="stip-switch-desc">若柏宝书请求返回了工具调用格式，自动解包回纯文本。</small>
                                </span>
                            </label>
                            <label class="stip-switch-item">
                                <input id="stip_toolcall_bbb_inject" type="checkbox" />
                                <span>
                                    <b>柏宝书主动注入 reply_output 工具破限（实验性）</b>
                                    <small class="stip-switch-desc">柏宝书本身没有预设模式且默认带 tool_choice: none。开启后会在柏宝书摘要/批量补摘/总结请求中主动注入单工具 reply_output 并自动解包，让副 API / 主 API 也能走工具破限（不影响柏宝绘、查询重写、连通测试与主聊天）。</small>
                                </span>
                            </label>
                            <div class="stip-field-row stip-sub-row">
                                <label for="stip_toolcall_bbb_choice">注入策略</label>
                                <select id="stip_toolcall_bbb_choice" class="text_pole">
                                    <option value="required">强制调用 (required，破限最强，推荐)</option>
                                    <option value="auto">自动模式 (auto，遇到中转报错时选此项)</option>
                                    <option value="function">指定函数名 (function: reply_output)</option>
                                </select>
                            </div>
                        </div>
                        <div id="stip_toolcall_debug_box" class="stip-diag-box stip-diag-idle">
                            <div class="stip-diag-head">
                                <span id="stip_toolcall_summary" class="stip-diag-summary">尚无解包 / 注入记录</span>
                                <button id="stip_copy_toolcall_debug" type="button" class="menu_button stip-btn-sm">复制诊断</button>
                            </div>
                            <small id="stip_toolcall_debug" class="stip-diag-detail"></small>
                        </div>
                    </div>

                    <div class="stip-section">
                        <div class="stip-section-title">生图扩展转发开关</div>
                        <div class="stip-switch-list">
                            <label class="stip-switch-item">
                                <input id="stip_tool_baibai" type="checkbox" />
                                <span>
                                    柏宝绘（ST-BaiBai-Image）兼容
                                    <small class="stip-switch-desc">NAI 精准参考、订阅接口回退、ComfyUI 与自定义 NAI 接入点</small>
                                </span>
                            </label>
                            <label class="stip-switch-item">
                                <input id="stip_tool_chatu8" type="checkbox" />
                                <span>
                                    智绘姬（st-chatu8）兼容
                                    <small class="stip-switch-desc">包含 api.novelai.net 订阅查询与 NAI / 自定义中转站转发</small>
                                </span>
                            </label>
                            <label class="stip-switch-item">
                                <input id="stip_tool_generic" type="checkbox" />
                                <span>
                                    其他第三方生图插件 / 酒馆助手脚本兼容
                                    <small class="stip-switch-desc">覆盖 OpenAI、Gemini、Grok、SD WebUI 及自定义生图接口</small>
                                </span>
                            </label>
                            <label class="stip-switch-item">
                                <input id="stip_tool_xhr" type="checkbox" />
                                <span>
                                    老插件 XHR / jQuery $.ajax 拦截兼容
                                    <small class="stip-switch-desc">若你用的生图扩展不走 fetch 而是走 $.ajax，打开此项</small>
                                </span>
                            </label>
                        </div>
                    </div>

                    <div class="stip-section">
                        <div class="stip-section-title">底层兼容特性开关</div>
                        <div class="stip-switch-list">
                            <label class="stip-switch-item">
                                <input id="stip_feat_multipart" type="checkbox" />
                                <span>
                                    Multipart 隧道（防酒馆 multer 500 报错）
                                    <small class="stip-switch-desc">柏宝绘精准参考、ComfyUI 传图、OpenAI 改图必需</small>
                                </span>
                            </label>
                            <label class="stip-switch-item">
                                <input id="stip_feat_auth" type="checkbox" />
                                <span>
                                    酒馆 Basic Auth 认证隔离
                                    <small class="stip-switch-desc">避免 API Key 与酒馆基础认证冲突或泄漏密码</small>
                                </span>
                            </label>
                            <label class="stip-switch-item">
                                <input id="stip_feat_csrf" type="checkbox" />
                                <span>
                                    移动端 CSRF 过期自动刷新重试（403 自愈）
                                    <small class="stip-switch-desc">手机切后台恢复时自动续期，无需开启 disableCsrfProtection</small>
                                </span>
                            </label>
                        </div>
                    </div>

                    <div class="stip-section">
                        <div class="stip-section-title">后端网络代理配置（立即生效，无需重启）</div>
                        <small id="stip_docker_hint" class="stip-hint"></small>
                        <div class="stip-field-row">
                            <label for="stip_proxy_url">全局代理</label>
                            <input id="stip_proxy_url" type="text" class="text_pole" placeholder="留空直连/TUN，或填 http://127.0.0.1:7897" />
                        </div>
                        <div class="stip-field-row">
                            <label for="stip_timeout_sec">超时(秒)</label>
                            <input id="stip_timeout_sec" type="number" class="text_pole" min="5" max="600" />
                        </div>
                        <label class="stip-switch-item" style="margin-bottom:6px;">
                            <input id="stip_fallback_direct" type="checkbox" />
                            <span>代理不可达时自动回退直连 / TUN</span>
                        </label>
                        <button id="stip_save_proxy" type="button" class="menu_button stip-btn-sm">保存网络配置</button>
                    </div>

                    <div class="stip-section">
                        <div class="stip-section-title">
                            <span>生图转发渠道白名单</span>
                            <button id="stip_toggle_add_btn" type="button" class="menu_button stip-btn-sm">+ 添加自定义渠道</button>
                        </div>
                        <small class="stip-hint">仅此处启用并在白名单内的渠道才会被服务端转发（保障内网穿透安全）。</small>

                        <div id="stip_add_form" class="stip-add-form" style="display:none;">
                            <div class="stip-field-row">
                                <label for="stip_new_name">渠道名称</label>
                                <input id="stip_new_name" type="text" class="text_pole" placeholder="如：第三方 NAI 站 / 自建 ComfyUI" />
                            </div>
                            <div class="stip-field-row">
                                <label for="stip_new_url">目标地址</label>
                                <input id="stip_new_url" type="text" class="text_pole" placeholder="https://example.com 或 http://host.docker.internal:8188" />
                            </div>
                            <div class="stip-field-row">
                                <label for="stip_new_route">出站方式</label>
                                <select id="stip_new_route" class="text_pole">
                                    <option value="proxy">走电脑代理（失败回退直连/TUN）</option>
                                    <option value="direct">强制直连（适合局域网/本地服务）</option>
                                </select>
                            </div>
                            <div style="display:flex;gap:6px;justify-content:flex-end;">
                                <button id="stip_cancel_add" type="button" class="menu_button stip-btn-sm">取消</button>
                                <button id="stip_confirm_add" type="button" class="menu_button stip-btn-sm">确认添加</button>
                            </div>
                        </div>

                        <div id="stip_channel_list" class="stip-channel-list"></div>
                    </div>
                </div>
            </div>
        `;
        host.appendChild(root);

        document.getElementById('stip_recheck_btn')?.addEventListener('click', () => {
            ensureBridgeTop();
            void checkServerHealth(true);
        });

        document.getElementById('stip_copy_toolcall_debug')?.addEventListener('click', async () => {
            const text =
                state.lastToolCallCopyText ||
                formatToolCallDiagnosis(state.lastToolCallDebug, {
                    hookOnTop: Boolean(fetchManager?.isOnTop?.()),
                }).copyText;
            try {
                await navigator.clipboard.writeText(text);
                notify('success', '诊断信息已复制（不含聊天正文与密钥）');
            } catch {
                window.prompt('请手动复制诊断信息：', text);
            }
        });

        document.getElementById('stip_save_proxy')?.addEventListener('click', () => {
            const proxyUrl = document.getElementById('stip_proxy_url')?.value?.trim() ?? '';
            const fallbackDirect = Boolean(document.getElementById('stip_fallback_direct')?.checked);
            const timeoutSec = Number(document.getElementById('stip_timeout_sec')?.value || 180);
            state.serverConfig.proxyUrl = proxyUrl;
            state.serverConfig.fallbackDirect = fallbackDirect;
            state.serverConfig.timeoutMs = Math.max(5, Math.min(600, Math.round(timeoutSec))) * 1000;
            void persistServerConfig(state.serverConfig);
        });

        const addForm = document.getElementById('stip_add_form');
        document.getElementById('stip_toggle_add_btn')?.addEventListener('click', () => {
            if (!addForm) return;
            addForm.style.display = addForm.style.display === 'none' ? 'flex' : 'none';
        });
        document.getElementById('stip_cancel_add')?.addEventListener('click', () => {
            if (addForm) addForm.style.display = 'none';
        });
        document.getElementById('stip_confirm_add')?.addEventListener('click', async () => {
            const nameEl = document.getElementById('stip_new_name');
            const urlEl = document.getElementById('stip_new_url');
            const routeEl = document.getElementById('stip_new_route');
            const name = nameEl?.value?.trim() || '';
            const baseUrl = urlEl?.value?.trim() || '';
            const routeMode = routeEl?.value === 'direct' ? 'direct' : 'proxy';
            if (!name || !/^https?:\/\/\S+/i.test(baseUrl)) {
                notify('warning', '请填写渠道名称和合法的 http(s):// 目标地址');
                return;
            }
            const id = `custom_${Date.now().toString(36)}`;
            state.serverConfig.channels.push({
                id,
                name,
                category: 'custom',
                enabled: true,
                baseUrl: baseUrl.replace(/\/+$/, ''),
                matchUrls: [baseUrl.replace(/\/+$/, '')],
                pathPrefixes: [],
                routeMode,
                builtin: false,
                subscriptionFallbackOrigin: '',
            });
            const ok = await persistServerConfig(state.serverConfig);
            if (ok) {
                if (nameEl) nameEl.value = '';
                if (urlEl) urlEl.value = '';
                if (addForm) addForm.style.display = 'none';
            }
        });

        renderPanel();
        return true;
    }

    let attempts = 0;
    let contextSynced = false;
    let uiMounted = false;
    let eventsHooked = false;
    const hookStEvents = () => {
        if (eventsHooked) return true;
        const ctx = getContext();
        const es = ctx?.eventSource;
        const types = ctx?.eventTypes || ctx?.event_types;
        if (!es || typeof es.on !== 'function') return false;
        eventsHooked = true;
        if (types?.APP_READY) es.on(types.APP_READY, ensureBridgeTop);
        if (types?.EXTENSIONS_FIRST_LOAD) es.on(types.EXTENSIONS_FIRST_LOAD, ensureBridgeTop);
        return true;
    };

    const timer = setInterval(() => {
        attempts += 1;
        ensureBridgeTop();
        if (!contextSynced) contextSynced = syncPrefsFromContext();
        if (!uiMounted) uiMounted = mountSettingsPanel();
        if (!eventsHooked) hookStEvents();
        if ((contextSynced && uiMounted && eventsHooked && attempts >= 6) || attempts >= 60) {
            clearInterval(timer);
        }
    }, 500);
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    initBrowserPlugin();
}
