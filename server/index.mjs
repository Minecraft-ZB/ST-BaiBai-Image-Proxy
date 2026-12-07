import {
    isRunningInDocker,
    loadConfig,
    LOCAL_CONFIG_PATH,
    maskProxyCredentials,
    normalizeConfig,
    PLUGIN_ID,
    PLUGIN_VERSION,
    saveConfig,
    toPublicConfig,
} from './config.mjs';
import { forwardUpstream, pipeUpstreamResponse } from './transport.mjs';

const MAX_RAW_BODY_BYTES = 200 * 1024 * 1024;
const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);
const PASSTHROUGH_REQUEST_HEADERS = [
    'x-api-key',
    'x-goog-api-key',
    'api-key',
    'openai-organization',
    'x-openai-organization',
    'accept',
];

export const info = {
    id: PLUGIN_ID,
    name: 'ST Image Proxy (Multi-Channel)',
    description:
        'Multi-channel image generation backend proxy for SillyTavern (NovelAI, OpenAI, Gemini, Grok, ComfyUI, SD WebUI, custom endpoints) with BaiBai-Image & st-chatu8 compatibility.',
};

function firstHeader(value) {
    if (Array.isArray(value)) return String(value[0] ?? '');
    return typeof value === 'string' ? value : '';
}

/**
 * Extract upstream Authorization without ever leaking SillyTavern HTTP Basic Auth.
 */
export function extractUpstreamAuth(headers) {
    const custom =
        firstHeader(headers['x-stip-authorization']).trim() ||
        firstHeader(headers['x-nai-authorization']).trim();
    if (custom) return custom;

    const auth = firstHeader(headers['authorization']).trim();
    if (/^Bearer\s+\S+/i.test(auth)) return auth;

    return '';
}

/**
 * Resolve sub-path safely against a channel's baseUrl and optional pathPrefixes allowlist.
 * Prevents path traversal and host/origin overrides (SSRF protection).
 */
export function resolveChannelTargetUrl(channel, reqUrl) {
    if (!channel?.baseUrl || typeof reqUrl !== 'string' || !reqUrl.startsWith('/')) return null;
    if (reqUrl.includes('\\') || reqUrl.includes('..') || reqUrl.startsWith('//')) return null;

    let base;
    try {
        base = new URL(channel.baseUrl);
    } catch {
        return null;
    }

    const basePath = base.pathname.replace(/\/+$/, '');
    const combined = `${basePath}${reqUrl}`;

    let target;
    try {
        target = new URL(combined, base.origin);
    } catch {
        return null;
    }

    if (target.origin !== base.origin) return null;
    if (basePath && target.pathname !== basePath && !target.pathname.startsWith(`${basePath}/`)) {
        return null;
    }

    if (Array.isArray(channel.pathPrefixes) && channel.pathPrefixes.length > 0) {
        const relPath = basePath ? target.pathname.slice(basePath.length) || '/' : target.pathname;
        const allowed = channel.pathPrefixes.some((prefix) => relPath.startsWith(prefix));
        if (!allowed) return null;
    }

    return target;
}

/**
 * Collect request body as Buffer, supporting both Express pre-parsed JSON bodies
 * and raw binary streams (such as multipart/form-data tunneled as application/octet-stream).
 */
export async function readRequestBody(req) {
    if (req.method === 'GET' || req.method === 'HEAD') {
        return Buffer.alloc(0);
    }

    if (Buffer.isBuffer(req.body)) {
        return req.body;
    }

    if (typeof req.body === 'string') {
        return Buffer.from(req.body, 'utf8');
    }

    const incomingContentType = firstHeader(req.headers['content-type']).toLowerCase();
    const isRawTunnel =
        Boolean(firstHeader(req.headers['x-stip-content-type']).trim()) ||
        Boolean(firstHeader(req.headers['x-nai-content-type']).trim()) ||
        incomingContentType.startsWith('application/octet-stream');

    if (
        !isRawTunnel &&
        req.body !== undefined &&
        req.body !== null &&
        typeof req.body === 'object' &&
        (req.readableEnded || !req.readable || Object.keys(req.body).length > 0)
    ) {
        return Buffer.from(JSON.stringify(req.body), 'utf8');
    }

    if (req.readableEnded || !req.readable) {
        return Buffer.alloc(0);
    }

    const chunks = [];
    let totalBytes = 0;
    for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > MAX_RAW_BODY_BYTES) {
            const err = new Error(`Request payload exceeds ${MAX_RAW_BODY_BYTES} bytes limit`);
            err.statusCode = 413;
            throw err;
        }
        chunks.push(buf);
    }
    return Buffer.concat(chunks);
}

/**
 * Register all plugin routes on an Express router (mounted at /api/plugins/st-image-proxy).
 */
export function registerRoutes(router, options = {}) {
    const configPath = options.configPath ?? LOCAL_CONFIG_PATH;
    const inDocker = options.inDocker ?? isRunningInDocker();
    let liveConfig = options.initialConfig
        ? normalizeConfig(options.initialConfig, inDocker)
        : loadConfig(configPath, inDocker);

    const findChannel = (id) => liveConfig.channels.find((ch) => ch.id === id) ?? null;

    router.get('/health', (_req, res) => {
        const enabledChannels = liveConfig.channels.filter((ch) => ch.enabled);
        res.json({
            ok: true,
            id: PLUGIN_ID,
            version: PLUGIN_VERSION,
            inDocker,
            proxyConfigured: Boolean(liveConfig.proxyUrl),
            proxyUrl: maskProxyCredentials(liveConfig.proxyUrl),
            fallbackDirect: liveConfig.fallbackDirect,
            allowRemoteConfig: liveConfig.allowRemoteConfig,
            totalChannels: liveConfig.channels.length,
            enabledChannels: enabledChannels.length,
        });
    });

    router.get('/config', (_req, res) => {
        res.json({
            ok: true,
            version: PLUGIN_VERSION,
            inDocker,
            config: toPublicConfig(liveConfig),
        });
    });

    router.put('/config', async (req, res) => {
        if (!liveConfig.allowRemoteConfig) {
            res.status(403).json({
                ok: false,
                message: 'Remote config editing is disabled (allowRemoteConfig=false in config.local.json).',
            });
            return;
        }

        try {
            let incoming = req.body;
            if (!incoming || typeof incoming !== 'object' || (!req.readableEnded && Object.keys(incoming).length === 0)) {
                const rawBuf = await readRequestBody(req);
                incoming = rawBuf.length ? JSON.parse(rawBuf.toString('utf8')) : {};
            }

            // Preserve existing proxyUrl credentials if the UI submitted the masked placeholder unchanged.
            const nextInput = { ...incoming };
            if (
                typeof nextInput.proxyUrl === 'string' &&
                nextInput.proxyUrl.trim() === maskProxyCredentials(liveConfig.proxyUrl) &&
                liveConfig.proxyUrl
            ) {
                nextInput.proxyUrl = liveConfig.proxyUrl;
            }
            // Never let Web UI disable or enable allowRemoteConfig remotely.
            nextInput.allowRemoteConfig = liveConfig.allowRemoteConfig;

            const nextConfig = normalizeConfig(nextInput, inDocker);
            if (!options.disablePersistence) {
                saveConfig(nextConfig, configPath);
            }
            liveConfig = nextConfig;
            res.json({
                ok: true,
                config: toPublicConfig(liveConfig),
            });
        } catch (error) {
            res.status(400).json({
                ok: false,
                message: `Invalid config payload: ${error.message}`,
            });
        }
    });

    router.post('/test/:channelId', async (req, res) => {
        const channel = findChannel(String(req.params.channelId || '').trim().toLowerCase());
        if (!channel) {
            res.status(404).json({ ok: false, message: 'Channel not found' });
            return;
        }

        const ac = new AbortController();
        const onClose = () => {
            if (!res.writableEnded) ac.abort();
        };
        res.on('close', onClose);

        const startedAt = Date.now();
        try {
            const probeUrl = new URL(channel.baseUrl);
            const { response, via } = await forwardUpstream(
                {
                    targetUrl: probeUrl,
                    method: 'GET',
                    headers: {
                        Accept: '*/*',
                        'Accept-Encoding': 'identity',
                        'User-Agent': `SillyTavern-Image-Proxy/${PLUGIN_VERSION}`,
                    },
                    body: Buffer.alloc(0),
                    signal: ac.signal,
                },
                {
                    routeMode: channel.routeMode,
                    proxyUrl: liveConfig.proxyUrl,
                    fallbackDirect: liveConfig.fallbackDirect,
                    timeoutMs: Math.min(liveConfig.timeoutMs, 15_000),
                },
            );
            response.resume();
            res.json({
                ok: true,
                channelId: channel.id,
                status: response.statusCode,
                via,
                latencyMs: Date.now() - startedAt,
            });
        } catch (error) {
            if (!res.headersSent && !res.writableEnded) {
                res.status(502).json({
                    ok: false,
                    channelId: channel.id,
                    message: error.message,
                    latencyMs: Date.now() - startedAt,
                });
            }
        } finally {
            res.off('close', onClose);
        }
    });

    router.use('/c/:channelId', async (req, res) => {
        const channelId = String(req.params.channelId || '').trim().toLowerCase();
        const channel = findChannel(channelId);
        if (!channel) {
            res.status(404).json({ message: `Unknown proxy channel: ${channelId}` });
            return;
        }
        if (!channel.enabled) {
            res.status(403).json({ message: `Proxy channel "${channel.name}" is disabled` });
            return;
        }
        if (!ALLOWED_METHODS.has(req.method)) {
            res.status(405).json({ message: `Method ${req.method} not allowed` });
            return;
        }

        const targetUrl = resolveChannelTargetUrl(channel, req.url);
        if (!targetUrl) {
            res.status(400).json({ message: 'Invalid or disallowed target path for this channel' });
            return;
        }

        const ac = new AbortController();
        const onClientClose = () => {
            if (!res.writableEnded) ac.abort();
        };
        res.on('close', onClientClose);

        try {
            const body = await readRequestBody(req);
            const headers = {
                Accept: '*/*',
                'Accept-Encoding': 'identity',
                'User-Agent': `SillyTavern-Image-Proxy/${PLUGIN_VERSION}`,
            };

            const authorization = extractUpstreamAuth(req.headers);
            if (authorization) {
                headers.Authorization = authorization;
            }

            for (const headerName of PASSTHROUGH_REQUEST_HEADERS) {
                const value = firstHeader(req.headers[headerName]).trim();
                if (value) {
                    headers[headerName] = value;
                }
            }

            if (body.length > 0) {
                headers['Content-Type'] =
                    firstHeader(req.headers['x-stip-content-type']).trim() ||
                    firstHeader(req.headers['x-nai-content-type']).trim() ||
                    firstHeader(req.headers['content-type']) ||
                    'application/json';
                headers['Content-Length'] = String(body.length);
            }

            const transportCfg = {
                routeMode: channel.routeMode,
                proxyUrl: liveConfig.proxyUrl,
                fallbackDirect: liveConfig.fallbackDirect,
                timeoutMs: liveConfig.timeoutMs,
            };

            // Direct /user/subscription requests (e.g. st-chatu8 targeting api.novelai.net/user/subscription)
            // route straight to subscriptionFallbackOrigin when configured.
            let effectiveTarget = targetUrl;
            const isDirectSub =
                req.method === 'GET' &&
                targetUrl.pathname === '/user/subscription' &&
                Boolean(channel.subscriptionFallbackOrigin);
            if (isDirectSub) {
                effectiveTarget = new URL('/user/subscription', channel.subscriptionFallbackOrigin);
            }

            let { response: upstreamRes } = await forwardUpstream(
                { targetUrl: effectiveTarget, method: req.method, headers, body, signal: ac.signal },
                transportCfg,
            );

            // BaiBai-Image calls GET /ai/user/subscription on image.novelai.net; fallback to api.novelai.net on 404.
            const allowSubFallback = firstHeader(req.headers['x-stip-sub-fallback']).trim() !== '0';
            if (
                allowSubFallback &&
                !isDirectSub &&
                req.method === 'GET' &&
                targetUrl.pathname === '/ai/user/subscription' &&
                upstreamRes.statusCode === 404 &&
                channel.subscriptionFallbackOrigin
            ) {
                upstreamRes.resume();
                const fallbackUrl = new URL('/user/subscription', channel.subscriptionFallbackOrigin);
                try {
                    const fallback = await forwardUpstream(
                        {
                            targetUrl: fallbackUrl,
                            method: 'GET',
                            headers,
                            body: Buffer.alloc(0),
                            signal: ac.signal,
                        },
                        transportCfg,
                    );
                    upstreamRes = fallback.response;
                } catch {
                    if (!res.headersSent && !res.writableEnded) {
                        res.status(404).json({ message: 'Not Found' });
                    }
                    return;
                }
            }

            if (ac.signal.aborted || res.writableEnded) {
                upstreamRes.destroy();
                return;
            }

            await pipeUpstreamResponse(upstreamRes, res);
        } catch (error) {
            if (ac.signal.aborted || error?.name === 'AbortError' || res.writableEnded) {
                return;
            }
            console.error(`[${PLUGIN_ID}] Upstream error on channel "${channel.id}":`, error.message);
            if (!res.headersSent) {
                const status =
                    error?.statusCode === 413 ? 413 : error?.code === 'ETIMEDOUT' ? 504 : 502;
                res.status(status).json({
                    message: `Image proxy error (${channel.id}): ${error.message}`,
                });
            }
        } finally {
            res.off('close', onClientClose);
        }
    });

    return {
        getConfig: () => liveConfig,
    };
}

export async function init(router) {
    const { getConfig } = registerRoutes(router);
    const cfg = getConfig();
    const mode = cfg.proxyUrl
        ? `proxy=${maskProxyCredentials(cfg.proxyUrl)} (fallbackDirect=${cfg.fallbackDirect})`
        : 'direct/TUN';
    const enabledCount = cfg.channels.filter((c) => c.enabled).length;
    console.log(
        `[${PLUGIN_ID}] Ready v${PLUGIN_VERSION} at /api/plugins/${PLUGIN_ID} (${mode}, ${enabledCount}/${cfg.channels.length} channels enabled)`,
    );
}

export async function exit() {
    // Nothing persistent to clean up.
}
