import {
    extractRequestMeta,
    inferTargetLabel,
    injectBaiBaiBookToolCall,
    isChatGenerateRequest,
    matchBaiBaiBookInjectTarget,
    matchToolCallPluginSignature,
    normalizeToolChoiceMode,
    unwrapToolCallResponse,
} from './toolcallUnwrap.js';

export const PROXY_PREFIX = '/api/plugins/st-image-proxy';
export const CHANNEL_ROUTE_PREFIX = `${PROXY_PREFIX}/c/`;

export const DEFAULT_CLIENT_PREFS = {
    masterEnabled: true,
    autoIntercept: true,
    tools: {
        baibaiImage: true,
        chatu8: true,
        genericPlugins: true,
        xhrCompat: false,
    },
    features: {
        multipartTunnel: true,
        isolateAuth: true,
        csrfAutoRetry: true,
    },
    toolCallUnwrap: {
        enabled: true,
        baibaiImage: true,
        baibaiBook: true,
        baibaiBookInject: false,
        baibaiBookToolChoice: 'required',
    },
};

export function mergeClientPrefs(raw) {
    const o = raw && typeof raw === 'object' ? raw : {};
    const tools = o.tools && typeof o.tools === 'object' ? o.tools : {};
    const features = o.features && typeof o.features === 'object' ? o.features : {};
    const toolCallUnwrap = o.toolCallUnwrap && typeof o.toolCallUnwrap === 'object' ? o.toolCallUnwrap : {};
    return {
        masterEnabled: typeof o.masterEnabled === 'boolean' ? o.masterEnabled : DEFAULT_CLIENT_PREFS.masterEnabled,
        autoIntercept: typeof o.autoIntercept === 'boolean' ? o.autoIntercept : DEFAULT_CLIENT_PREFS.autoIntercept,
        tools: {
            baibaiImage:
                typeof tools.baibaiImage === 'boolean' ? tools.baibaiImage : DEFAULT_CLIENT_PREFS.tools.baibaiImage,
            chatu8: typeof tools.chatu8 === 'boolean' ? tools.chatu8 : DEFAULT_CLIENT_PREFS.tools.chatu8,
            genericPlugins:
                typeof tools.genericPlugins === 'boolean'
                    ? tools.genericPlugins
                    : DEFAULT_CLIENT_PREFS.tools.genericPlugins,
            xhrCompat:
                typeof tools.xhrCompat === 'boolean' ? tools.xhrCompat : DEFAULT_CLIENT_PREFS.tools.xhrCompat,
        },
        features: {
            multipartTunnel:
                typeof features.multipartTunnel === 'boolean'
                    ? features.multipartTunnel
                    : DEFAULT_CLIENT_PREFS.features.multipartTunnel,
            isolateAuth:
                typeof features.isolateAuth === 'boolean'
                    ? features.isolateAuth
                    : DEFAULT_CLIENT_PREFS.features.isolateAuth,
            csrfAutoRetry:
                typeof features.csrfAutoRetry === 'boolean'
                    ? features.csrfAutoRetry
                    : DEFAULT_CLIENT_PREFS.features.csrfAutoRetry,
        },
        toolCallUnwrap: {
            enabled:
                typeof toolCallUnwrap.enabled === 'boolean'
                    ? toolCallUnwrap.enabled
                    : DEFAULT_CLIENT_PREFS.toolCallUnwrap.enabled,
            baibaiImage:
                typeof toolCallUnwrap.baibaiImage === 'boolean'
                    ? toolCallUnwrap.baibaiImage
                    : DEFAULT_CLIENT_PREFS.toolCallUnwrap.baibaiImage,
            baibaiBook:
                typeof toolCallUnwrap.baibaiBook === 'boolean'
                    ? toolCallUnwrap.baibaiBook
                    : DEFAULT_CLIENT_PREFS.toolCallUnwrap.baibaiBook,
            baibaiBookInject:
                typeof toolCallUnwrap.baibaiBookInject === 'boolean'
                    ? toolCallUnwrap.baibaiBookInject
                    : DEFAULT_CLIENT_PREFS.toolCallUnwrap.baibaiBookInject,
            baibaiBookToolChoice: normalizeToolChoiceMode(
                toolCallUnwrap.baibaiBookToolChoice ?? DEFAULT_CLIENT_PREFS.toolCallUnwrap.baibaiBookToolChoice,
            ),
        },
    };
}

function channelAllowedByToolToggles(channel, matchUrl, tools) {
    if (matchUrl.startsWith('https://api.novelai.net/')) {
        return Boolean(tools.chatu8);
    }
    switch (channel.category) {
        case 'nai':
            return Boolean(tools.baibaiImage || tools.chatu8 || tools.genericPlugins);
        case 'comfyui':
            return Boolean(tools.baibaiImage || tools.genericPlugins);
        case 'custom':
            return Boolean(tools.baibaiImage || tools.chatu8 || tools.genericPlugins);
        default:
            return Boolean(tools.genericPlugins);
    }
}

function matchUrlAgainstChannel(parsed, channel, tools) {
    if (!channel?.enabled || !channel.id || !channel.baseUrl) return null;

    let baseParsed;
    try {
        baseParsed = new URL(channel.baseUrl);
    } catch {
        return null;
    }
    const basePath = baseParsed.pathname.replace(/\/+$/, '');
    const matchList =
        Array.isArray(channel.matchUrls) && channel.matchUrls.length ? channel.matchUrls : [channel.baseUrl];

    for (const rawMatch of matchList) {
        if (!channelAllowedByToolToggles(channel, rawMatch, tools)) continue;

        let matchParsed;
        try {
            matchParsed = new URL(rawMatch);
        } catch {
            continue;
        }
        if (parsed.origin !== matchParsed.origin) continue;

        const matchPath = matchParsed.pathname.replace(/\/+$/, '');
        if (matchPath && parsed.pathname !== matchPath && !parsed.pathname.startsWith(`${matchPath}/`)) {
            continue;
        }

        let subPath = parsed.pathname;
        if (basePath && (subPath === basePath || subPath.startsWith(`${basePath}/`))) {
            subPath = subPath.slice(basePath.length) || '/';
        } else if (
            parsed.origin !== baseParsed.origin &&
            matchPath &&
            basePath &&
            (subPath === matchPath || subPath.startsWith(`${matchPath}/`))
        ) {
            subPath = subPath.slice(matchPath.length) || '/';
        }

        if (Array.isArray(channel.pathPrefixes) && channel.pathPrefixes.length > 0) {
            const ok = channel.pathPrefixes.some((prefix) => subPath.startsWith(prefix));
            if (!ok) continue;
        }

        return {
            targetUrl: `${CHANNEL_ROUTE_PREFIX}${encodeURIComponent(channel.id)}${subPath}${parsed.search}`,
            matched: true,
            rewritten: true,
            channelId: channel.id,
        };
    }

    return null;
}

/**
 * Determine whether a URL should go through the ST-Image-Proxy bridge.
 */
export function resolveBridgeTarget(rawUrl, origin, prefs, channels) {
    if (!prefs?.masterEnabled || !rawUrl || typeof rawUrl !== 'string') return null;

    let parsed;
    try {
        parsed = new URL(rawUrl, origin);
    } catch {
        return null;
    }

    // 1. Explicit manual channel route: /api/plugins/st-image-proxy/c/<id>/...
    if (parsed.origin === origin && parsed.pathname.startsWith(CHANNEL_ROUTE_PREFIX)) {
        const rest = parsed.pathname.slice(CHANNEL_ROUTE_PREFIX.length);
        const channelId = rest.split('/')[0] || '';
        return {
            targetUrl: `${parsed.pathname}${parsed.search}`,
            matched: true,
            rewritten: false,
            channelId,
        };
    }

    // Ignore plugin management endpoints (/health, /config, /test/*).
    if (parsed.origin === origin && parsed.pathname.startsWith(`${PROXY_PREFIX}/`)) {
        return null;
    }

    // 2. Automatic interception of enabled channels.
    if (!prefs.autoIntercept || !Array.isArray(channels)) {
        return null;
    }

    for (const channel of channels) {
        const hit = matchUrlAgainstChannel(parsed, channel, prefs.tools || DEFAULT_CLIENT_PREFS.tools);
        if (hit) return hit;
    }

    return null;
}

function extractUrl(input) {
    if (typeof input === 'string') return input;
    if (input instanceof URL) return input.href;
    if (typeof Request !== 'undefined' && input instanceof Request) return input.url;
    return '';
}

function isReplayableBody(body) {
    if (body === undefined || body === null) return true;
    if (typeof body === 'string') return true;
    if (typeof ArrayBuffer !== 'undefined' && body instanceof ArrayBuffer) return true;
    if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(body)) return true;
    if (typeof Blob !== 'undefined' && body instanceof Blob) return true;
    if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return true;
    return false;
}

function readCsrfFromHeaders(rawHeaders) {
    if (!rawHeaders) return '';
    try {
        return new Headers(rawHeaders).get('x-csrf-token') || '';
    } catch {
        return '';
    }
}

async function readGenerateBodyText(input, init) {
    if (typeof init?.body === 'string') return init.body;
    if (typeof Request !== 'undefined' && input instanceof Request && init?.body === undefined) {
        try {
            return await input.clone().text();
        } catch {
            return '';
        }
    }
    return '';
}

/**
 * Generation-guarded top-layer fetch manager.
 * Survives late host re-patching (e.g., TauriTavern's `initializeTauriIntegration` re-calling `interceptors.patchFetch()`
 * or third-party extensions wrapping `window.fetch` after startup) without ever double-executing or creating recursion:
 * superseded generations automatically become transparent passthroughs.
 */
export function installManagedFetchBridge(targetWindow, createBridgeForDownstream) {
    let activeGen = 0;
    let currentDownstream =
        typeof targetWindow?.fetch === 'function' ? targetWindow.fetch.bind(targetWindow) : null;

    function ensureOnTop() {
        const current = targetWindow?.fetch;
        if (typeof current !== 'function') return false;
        if (current.__stipBridgeGen === activeGen && activeGen > 0) {
            return false;
        }
        const myGen = ++activeGen;
        const downstream = current.bind(targetWindow);
        currentDownstream = downstream;
        const coreBridge = createBridgeForDownstream(downstream);

        const wrapper = function stipManagedFetch(input, init) {
            if (myGen !== activeGen) {
                return downstream(input, init);
            }
            return coreBridge(input, init);
        };
        wrapper.__stipBridgeGen = myGen;
        targetWindow.fetch = wrapper;
        return true;
    }

    ensureOnTop();

    return {
        ensureOnTop,
        isOnTop: () => Boolean(activeGen > 0 && targetWindow?.fetch?.__stipBridgeGen === activeGen),
        getGeneration: () => activeGen,
        getDownstream: () => currentDownstream,
    };
}

/**
 * Create a wrapped fetch() that routes enabled channels through the SillyTavern backend plugin
 * while applying tool and compatibility switches cleanly.
 */
export function createFetchBridge({
    origFetch,
    getOrigin,
    getPrefs,
    getChannels,
    ensureServerHealthy,
    getContextHeaders,
    onToolCallDebug,
}) {
    async function fetchFreshCsrfToken() {
        try {
            const resp = await origFetch('/csrf-token', {
                method: 'GET',
                credentials: 'same-origin',
            });
            if (!resp.ok) return '';
            const data = await resp.json().catch(() => null);
            return typeof data?.token === 'string' ? data.token : '';
        } catch {
            return '';
        }
    }

    async function getCsrfToken() {
        const fromCtx = readCsrfFromHeaders(getContextHeaders?.());
        if (fromCtx) return fromCtx;
        return fetchFreshCsrfToken();
    }

    return async function bridgedFetch(input, init) {
        const prefs = getPrefs();

        // 1. Independent frontend compatibility:
        //    - Optional active `reply_output` tool injection for BaiBai-Book (experimental, default OFF);
        //    - Passive tool-call response unwrapping for BaiBai-Image / BaiBai-Book.
        if (prefs?.toolCallUnwrap?.enabled && isChatGenerateRequest(input)) {
            const rawBody = await readGenerateBodyText(input, init);
            if (rawBody) {
                const reqMeta = extractRequestMeta(rawBody);
                if (prefs.toolCallUnwrap.baibaiBookInject) {
                    const injectSig = matchBaiBaiBookInjectTarget(input, init, rawBody);
                    if (injectSig) {
                        const startedAt = Date.now();
                        const result = injectBaiBaiBookToolCall(init, {
                            rawBody,
                            toolChoiceMode: prefs.toolCallUnwrap.baibaiBookToolChoice,
                        });
                        const extra = {
                            target: '柏宝书',
                            model: result.model || reqMeta.model,
                            startedAt,
                            injected: result.injected,
                            toolChoiceMode: result.injected ? result.toolChoiceMode : '',
                            skipReason: result.injected ? '' : result.reason || '',
                            existingTools: result.existingTools || reqMeta.existingTools,
                        };
                        onToolCallDebug?.({
                            time: new Date().toISOString(),
                            signature: injectSig,
                            ...extra,
                            status: 0,
                            pending: true,
                            streaming: false,
                            upstreamError: '',
                            streamError: '',
                            finishReason: '',
                            hasReasoning: false,
                            textLen: 0,
                            unwrapped: false,
                            protocol: 'pending',
                            tools: result.injected ? ['reply_output'] : [],
                        });
                        const isReq = typeof Request !== 'undefined' && input instanceof Request;
                        const forwardInput = result.injected && isReq ? extractUrl(input) : input;
                        const forwardInit =
                            result.injected && isReq
                                ? {
                                      method: input.method,
                                      headers: input.headers,
                                      signal: input.signal,
                                      ...(init || {}),
                                      body: result.init.body,
                                  }
                                : result.init;
                        try {
                            const resp = await origFetch(forwardInput, forwardInit);
                            return unwrapToolCallResponse(resp, injectSig, onToolCallDebug, extra);
                        } catch (err) {
                            onToolCallDebug?.({
                                time: new Date().toISOString(),
                                signature: injectSig,
                                ...extra,
                                status: 0,
                                pending: false,
                                streaming: false,
                                upstreamError: '',
                                streamError: err instanceof Error ? err.message : String(err || '网络请求异常'),
                                finishReason: '',
                                hasReasoning: false,
                                textLen: 0,
                                elapsedMs: Math.max(0, Date.now() - startedAt),
                                unwrapped: false,
                                protocol: 'error',
                                tools: [],
                            });
                            throw err;
                        }
                    }
                }

                const matchedSig = matchToolCallPluginSignature(input, init, {
                    rawBody,
                    includeBaiBaiImage: prefs.toolCallUnwrap.baibaiImage,
                    includeBaiBaiBook: prefs.toolCallUnwrap.baibaiBook,
                });
                if (matchedSig) {
                    const startedAt = Date.now();
                    const target = inferTargetLabel(matchedSig);
                    const extra = {
                        target,
                        model: reqMeta.model,
                        startedAt,
                        injected: false,
                        toolChoiceMode: '',
                        skipReason: '',
                        existingTools: reqMeta.existingTools,
                    };
                    onToolCallDebug?.({
                        time: new Date().toISOString(),
                        signature: matchedSig,
                        ...extra,
                        status: 0,
                        pending: true,
                        streaming: false,
                        upstreamError: '',
                        streamError: '',
                        finishReason: '',
                        hasReasoning: false,
                        textLen: 0,
                        unwrapped: false,
                        protocol: 'pending',
                        tools: [],
                    });
                    try {
                        const resp = await origFetch(input, init);
                        return unwrapToolCallResponse(resp, matchedSig, onToolCallDebug, extra);
                    } catch (err) {
                        onToolCallDebug?.({
                            time: new Date().toISOString(),
                            signature: matchedSig,
                            ...extra,
                            status: 0,
                            pending: false,
                            streaming: false,
                            upstreamError: '',
                            streamError: err instanceof Error ? err.message : String(err || '网络请求异常'),
                            finishReason: '',
                            hasReasoning: false,
                            textLen: 0,
                            elapsedMs: Math.max(0, Date.now() - startedAt),
                            unwrapped: false,
                            protocol: 'error',
                            tools: [],
                        });
                        throw err;
                    }
                }
            }
        }

        // 2. Multi-channel image generation backend proxy.
        const rawUrl = extractUrl(input);
        const channels = getChannels();
        const resolved = resolveBridgeTarget(rawUrl, getOrigin(), prefs, channels);

        if (!resolved) {
            return origFetch(input, init);
        }

        if (resolved.rewritten) {
            const healthy = await ensureServerHealthy();
            if (!healthy) {
                return origFetch(input, init);
            }
        }

        const isReqObj = typeof Request !== 'undefined' && input instanceof Request;
        const baseHeaders = init?.headers ?? (isReqObj ? input.headers : undefined);
        const headers = new Headers(baseHeaders);

        if (prefs.features.isolateAuth) {
            const auth = headers.get('authorization');
            if (auth && !headers.has('x-stip-authorization')) {
                headers.set('X-STIP-Authorization', auth);
            }
            headers.delete('authorization');
        }

        if (!prefs.tools.baibaiImage) {
            headers.set('X-STIP-Sub-Fallback', '0');
        }

        const csrfToken = await getCsrfToken();
        if (csrfToken) {
            headers.set('X-CSRF-Token', csrfToken);
        }

        let nextBody = init?.body;
        if (prefs.features.multipartTunnel) {
            if (typeof FormData !== 'undefined' && nextBody instanceof FormData) {
                const serialized = new Response(nextBody);
                const multipartCt = serialized.headers.get('content-type');
                if (multipartCt) {
                    headers.set('X-STIP-Content-Type', multipartCt);
                }
                headers.set('Content-Type', 'application/octet-stream');
                nextBody = await serialized.arrayBuffer();
            } else {
                const ct = headers.get('content-type');
                if (ct && ct.toLowerCase().startsWith('multipart/form-data')) {
                    headers.set('X-STIP-Content-Type', ct);
                    headers.set('Content-Type', 'application/octet-stream');
                    if (isReqObj && nextBody === undefined) {
                        nextBody = await input.arrayBuffer();
                    }
                }
            }
        }

        const nextInit = {
            ...(isReqObj ? { method: input.method, signal: input.signal } : {}),
            ...(init || {}),
            ...(nextBody !== undefined ? { body: nextBody } : {}),
            headers,
            credentials: 'same-origin',
        };

        let response = await origFetch(resolved.targetUrl, nextInit);

        if (prefs.features.csrfAutoRetry && response.status === 403 && isReplayableBody(nextInit.body)) {
            const freshToken = await fetchFreshCsrfToken();
            if (freshToken && freshToken !== csrfToken) {
                const retryHeaders = new Headers(headers);
                retryHeaders.set('X-CSRF-Token', freshToken);
                response = await origFetch(resolved.targetUrl, {
                    ...nextInit,
                    headers: retryHeaders,
                });
            }
        }

        return response;
    };
}

/**
 * Optional XMLHttpRequest bridge for older extensions using jQuery $.ajax or XHR directly.
 * Only activates when prefs.masterEnabled && prefs.tools.xhrCompat are enabled.
 */
export function installXhrBridge({
    XHRClass,
    getOrigin,
    getPrefs,
    getChannels,
    isServerHealthySync,
    getContextHeaders,
}) {
    if (!XHRClass?.prototype || XHRClass.prototype.__stipXhrPatched) {
        return () => {};
    }

    const origOpen = XHRClass.prototype.open;
    const origSetRequestHeader = XHRClass.prototype.setRequestHeader;
    const origSend = XHRClass.prototype.send;
    const origAbort = XHRClass.prototype.abort;

    XHRClass.prototype.__stipXhrPatched = true;

    XHRClass.prototype.open = function stipOpen(method, url, async = true, user, password) {
        this.__stipState = null;
        const prefs = getPrefs();
        if (prefs.masterEnabled && prefs.tools.xhrCompat) {
            const rawUrl = typeof url === 'string' ? url : url instanceof URL ? url.href : String(url ?? '');
            const resolved = resolveBridgeTarget(rawUrl, getOrigin(), prefs, getChannels());
            if (resolved && (!resolved.rewritten || isServerHealthySync())) {
                this.__stipState = {
                    async: async !== false,
                    prefs,
                    aborted: false,
                    headersApplied: false,
                };
                return origOpen.call(this, method, resolved.targetUrl, async, user, password);
            }
        }
        return origOpen.call(this, method, url, async, user, password);
    };

    XHRClass.prototype.setRequestHeader = function stipSetHeader(name, value) {
        const st = this.__stipState;
        if (st) {
            const lower = String(name).toLowerCase();
            if (lower === 'authorization' && st.prefs.features.isolateAuth) {
                return origSetRequestHeader.call(this, 'X-STIP-Authorization', value);
            }
            if (lower === 'content-type' && st.prefs.features.multipartTunnel) {
                if (String(value).toLowerCase().startsWith('multipart/form-data')) {
                    origSetRequestHeader.call(this, 'X-STIP-Content-Type', value);
                    return origSetRequestHeader.call(this, 'Content-Type', 'application/octet-stream');
                }
            }
        }
        return origSetRequestHeader.call(this, name, value);
    };

    XHRClass.prototype.abort = function stipAbort() {
        if (this.__stipState) {
            this.__stipState.aborted = true;
        }
        return origAbort.call(this);
    };

    XHRClass.prototype.send = function stipSend(body) {
        const st = this.__stipState;
        if (!st) {
            return origSend.call(this, body);
        }

        if (!st.headersApplied) {
            st.headersApplied = true;
            const csrf = readCsrfFromHeaders(getContextHeaders?.());
            if (csrf) {
                try {
                    origSetRequestHeader.call(this, 'X-CSRF-Token', csrf);
                } catch {
                    // Ignore if state prevents header injection.
                }
            }
            if (!st.prefs.tools.baibaiImage) {
                try {
                    origSetRequestHeader.call(this, 'X-STIP-Sub-Fallback', '0');
                } catch {
                    // Ignore.
                }
            }
        }

        if (
            st.async &&
            st.prefs.features.multipartTunnel &&
            typeof FormData !== 'undefined' &&
            body instanceof FormData
        ) {
            const serialized = new Response(body);
            const multipartCt = serialized.headers.get('content-type');
            if (multipartCt) {
                origSetRequestHeader.call(this, 'X-STIP-Content-Type', multipartCt);
            }
            origSetRequestHeader.call(this, 'Content-Type', 'application/octet-stream');
            serialized
                .arrayBuffer()
                .then((buf) => {
                    if (!st.aborted) {
                        origSend.call(this, buf);
                    }
                })
                .catch(() => {
                    if (!st.aborted) {
                        origSend.call(this, body);
                    }
                });
            return;
        }

        return origSend.call(this, body);
    };

    return () => {
        XHRClass.prototype.open = origOpen;
        XHRClass.prototype.setRequestHeader = origSetRequestHeader;
        XHRClass.prototype.send = origSend;
        XHRClass.prototype.abort = origAbort;
        delete XHRClass.prototype.__stipXhrPatched;
    };
}
