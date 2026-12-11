import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
    createFetchBridge,
    DEFAULT_CLIENT_PREFS,
    installManagedFetchBridge,
    installXhrBridge,
    mergeClientPrefs,
    resolveBridgeTarget,
} from '../client/bridge.js';
import { formatToolCallDiagnosis } from '../client/toolcallUnwrap.js';
import { createDefaultConfig, PLUGIN_ID } from '../server/config.mjs';
import {
    extractUpstreamAuth,
    info,
    registerRoutes,
    resolveChannelTargetUrl,
} from '../server/index.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Minimal Express-compatible harness simulating SillyTavern's global
 * bodyParser.json() + multer().single('avatar') + parameterized routes.
 */
function createMiniStServer(pluginOptions) {
    const routes = [];
    const router = {
        get(pattern, handler) {
            routes.push({ method: 'GET', pattern, exact: true, handler });
        },
        put(pattern, handler) {
            routes.push({ method: 'PUT', pattern, exact: true, handler });
        },
        post(pattern, handler) {
            routes.push({ method: 'POST', pattern, exact: true, handler });
        },
        use(pattern, handler) {
            routes.push({ method: null, pattern, exact: false, handler });
        },
    };

    registerRoutes(router, { disablePersistence: true, ...pluginOptions });

    function matchPattern(pattern, subUrl, exact) {
        const qIndex = subUrl.indexOf('?');
        const pathname = qIndex >= 0 ? subUrl.slice(0, qIndex) : subUrl;
        const search = qIndex >= 0 ? subUrl.slice(qIndex) : '';

        if (pattern.includes('/:')) {
            const [prefix, paramName] = pattern.split('/:');
            const fullPrefix = `${prefix}/`;
            if (!pathname.startsWith(fullPrefix)) return null;
            const after = pathname.slice(fullPrefix.length);
            const slash = after.indexOf('/');
            const paramVal = slash >= 0 ? after.slice(0, slash) : after;
            const restPath = slash >= 0 ? after.slice(slash) : '/';
            if (exact && slash >= 0) return null;
            return { params: { [paramName]: paramVal }, restUrl: `${restPath}${search}` };
        }

        if (exact) {
            return pathname === pattern ? { params: {}, restUrl: subUrl } : null;
        }
        if (pathname === pattern || pathname.startsWith(`${pattern}/`)) {
            const rest = pathname.slice(pattern.length) || '/';
            return { params: {}, restUrl: `${rest}${search}` };
        }
        return null;
    }

    const server = http.createServer(async (req, res) => {
        res.status = (code) => {
            res.statusCode = code;
            return res;
        };
        res.json = (obj) => {
            if (!res.headersSent) res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(obj));
            return res;
        };

        // Simulate SillyTavern's global multer().single('avatar') rejecting raw multipart/form-data.
        const ct = String(req.headers['content-type'] || '');
        if (ct.toLowerCase().startsWith('multipart/form-data')) {
            res.statusCode = 500;
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.end('<!DOCTYPE html><pre>MulterError: Unexpected field</pre>');
            return;
        }

        // Simulate SillyTavern's global bodyParser.json().
        if (req.method !== 'GET' && req.method !== 'HEAD' && ct.includes('application/json')) {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const text = Buffer.concat(chunks).toString('utf8');
            req.body = text ? JSON.parse(text) : {};
        } else {
            req.body = {};
        }

        const basePrefix = `/api/plugins/${PLUGIN_ID}`;
        if (!req.url?.startsWith(basePrefix)) {
            res.status(404).json({ message: 'Not mounted' });
            return;
        }
        const subUrl = req.url.slice(basePrefix.length) || '/';

        for (const r of routes) {
            if (r.method && r.method !== req.method) continue;
            const matched = matchPattern(r.pattern, subUrl, r.exact);
            if (matched) {
                req.params = matched.params;
                req.url = matched.restUrl;
                await r.handler(req, res);
                return;
            }
        }
        res.status(404).json({ message: 'Route not found' });
    });

    return server;
}

function listen(server) {
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve(`http://127.0.0.1:${addr.port}`);
        });
    });
}

function close(server) {
    return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
    });
}

test('dual-end repo manifests match SillyTavern UI extension and Server Plugin loaders', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'manifest.json'), 'utf8'));
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));

    assert.ok(manifest.js.startsWith('client/index.js'));
    assert.ok(manifest.css.startsWith('client/style.css'));
    assert.equal(pkg.main, 'server/index.mjs');
    assert.equal(pkg.type, 'module');
    assert.equal(info.id, PLUGIN_ID);
    assert.match(info.id, /^[a-z0-9_-]+$/);
});

test('resolveChannelTargetUrl preserves base paths, query strings, pathPrefixes, and blocks SSRF', () => {
    const naiChannel = {
        baseUrl: 'https://image.novelai.net',
        pathPrefixes: ['/ai/', '/user/subscription'],
    };
    assert.equal(
        resolveChannelTargetUrl(naiChannel, '/ai/generate-image')?.href,
        'https://image.novelai.net/ai/generate-image',
    );
    assert.equal(resolveChannelTargetUrl(naiChannel, '/admin/secret'), null);
    assert.equal(resolveChannelTargetUrl(naiChannel, '//evil.com/ai/generate-image'), null);
    assert.equal(resolveChannelTargetUrl(naiChannel, '/../ai/generate-image'), null);
    assert.equal(resolveChannelTargetUrl(naiChannel, '/ai/..\\secret'), null);

    const relayChannel = {
        baseUrl: 'https://relay.example.com/custom-prefix',
        pathPrefixes: [],
    };
    assert.equal(
        resolveChannelTargetUrl(relayChannel, '/ai/generate-image?mode=fast')?.href,
        'https://relay.example.com/custom-prefix/ai/generate-image?mode=fast',
    );
});

test('extractUpstreamAuth isolates API auth from SillyTavern Basic Auth', () => {
    assert.equal(
        extractUpstreamAuth({
            authorization: 'Basic c3QtdXNlcjpwYXNz',
            'x-stip-authorization': 'Bearer pst-secret',
        }),
        'Bearer pst-secret',
    );
    assert.equal(
        extractUpstreamAuth({
            authorization: 'Basic c3QtdXNlcjpwYXNz',
            'x-nai-authorization': 'Bearer pst-legacy',
        }),
        'Bearer pst-legacy',
    );
    assert.equal(extractUpstreamAuth({ authorization: 'Bearer sk-openai' }), 'Bearer sk-openai');
    assert.equal(extractUpstreamAuth({ authorization: 'Basic c3QtdXNlcjpwYXNz' }), '');
});

test('tool & feature switches accurately control URL resolution', () => {
    const origin = 'https://st.example.com';
    const channels = createDefaultConfig(false).channels.map((c) => ({ ...c, enabled: true }));

    // Master switch OFF disables everything including explicit channel routes.
    const masterOff = mergeClientPrefs({ masterEnabled: false });
    assert.equal(resolveBridgeTarget('https://image.novelai.net/ai/generate-image', origin, masterOff, channels), null);
    assert.equal(
        resolveBridgeTarget('/api/plugins/st-image-proxy/c/nai-official/ai/generate-image', origin, masterOff, channels),
        null,
    );

    // autoIntercept OFF still assists explicit manual relative URLs.
    const manualOnly = mergeClientPrefs({ autoIntercept: false });
    assert.equal(resolveBridgeTarget('https://image.novelai.net/ai/generate-image', origin, manualOnly, channels), null);
    assert.deepEqual(
        resolveBridgeTarget('/api/plugins/st-image-proxy/c/nai-official/ai/generate-image', origin, manualOnly, channels),
        {
            targetUrl: '/api/plugins/st-image-proxy/c/nai-official/ai/generate-image',
            matched: true,
            rewritten: false,
            channelId: 'nai-official',
        },
    );

    // chatu8 switch specifically gates api.novelai.net/user/subscription.
    const chatu8On = mergeClientPrefs({ tools: { chatu8: true } });
    const chatu8Off = mergeClientPrefs({ tools: { chatu8: false } });
    assert.equal(
        resolveBridgeTarget('https://api.novelai.net/user/subscription', origin, chatu8On, channels)?.targetUrl,
        '/api/plugins/st-image-proxy/c/nai-official/user/subscription',
    );
    assert.equal(resolveBridgeTarget('https://api.novelai.net/user/subscription', origin, chatu8Off, channels), null);

    // genericPlugins switch gates OpenAI/Gemini/WebUI while BaiBai-Image keeps ComfyUI/NAI.
    const genericOff = mergeClientPrefs({ tools: { baibaiImage: true, chatu8: false, genericPlugins: false } });
    assert.equal(
        resolveBridgeTarget('https://api.openai.com/v1/images/generations', origin, genericOff, channels),
        null,
    );
    assert.equal(
        resolveBridgeTarget('http://127.0.0.1:8188/prompt', origin, genericOff, channels)?.targetUrl,
        '/api/plugins/st-image-proxy/c/comfyui-local/prompt',
    );

    // OpenAI channel only intercepts /v1/images (not /v1/chat/completions).
    const allOn = mergeClientPrefs(DEFAULT_CLIENT_PREFS);
    assert.equal(
        resolveBridgeTarget('https://api.openai.com/v1/images/generations', origin, allOn, channels)?.targetUrl,
        '/api/plugins/st-image-proxy/c/openai-images/v1/images/generations',
    );
    assert.equal(resolveBridgeTarget('https://api.openai.com/v1/chat/completions', origin, allOn, channels), null);
});

test('end-to-end: multi-channel forwarding (NAI multipart, Gemini header+query, ComfyUI direct bypass, custom relay)', async () => {
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x07, 0x08]);
    const fakeZip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x11, 0x22, 0x33, 0x44]);

    const mockNai = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = Buffer.concat(chunks);
        if (req.url === '/ai/generate-image') {
            const ct = String(req.headers['content-type'] || '');
            assert.match(ct, /^multipart\/form-data;\s*boundary=/i);
            const parsed = await new Response(body, { headers: { 'content-type': ct } }).formData();
            assert.deepEqual(Buffer.from(await parsed.get('director_ref_0').arrayBuffer()), fakePng);
            assert.equal(req.headers.authorization, 'Bearer pst-nai-key');
            res.writeHead(200, { 'Content-Type': 'application/x-zip-compressed', 'Retry-After': '5' });
            res.end(fakeZip);
            return;
        }
        res.writeHead(404);
        res.end();
    });

    const mockNaiSub = http.createServer((req, res) => {
        if (req.url === '/user/subscription') {
            assert.equal(req.headers.authorization, 'Bearer pst-nai-key');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ tier: 3, active: true }));
            return;
        }
        res.writeHead(404);
        res.end();
    });

    const mockGemini = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
            JSON.stringify({
                url: req.url,
                googKey: req.headers['x-goog-api-key'] || '',
                body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
            }),
        );
    });

    const mockComfy = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ comfyPath: req.url }));
    });

    const [naiOrigin, naiSubOrigin, geminiOrigin, comfyOrigin] = await Promise.all([
        listen(mockNai),
        listen(mockNaiSub),
        listen(mockGemini),
        listen(mockComfy),
    ]);

    // Deliberately point proxyUrl to a dead port:
    // - routeMode:'direct' (ComfyUI) must bypass proxy completely without failing;
    // - routeMode:'proxy' with fallbackDirect:true falls back to direct seamlessly.
    const stServer = createMiniStServer({
        inDocker: false,
        initialConfig: {
            proxyUrl: 'http://127.0.0.1:1',
            fallbackDirect: true,
            timeoutMs: 10_000,
            channels: [
                {
                    id: 'nai-official',
                    name: 'NAI 官方',
                    category: 'nai',
                    enabled: true,
                    baseUrl: naiOrigin,
                    matchUrls: [naiOrigin, 'https://api.novelai.net/user/subscription'],
                    pathPrefixes: ['/ai/', '/user/subscription'],
                    routeMode: 'proxy',
                    subscriptionFallbackOrigin: naiSubOrigin,
                },
                {
                    id: 'gemini-images',
                    name: 'Gemini',
                    category: 'gemini',
                    enabled: true,
                    baseUrl: geminiOrigin,
                    matchUrls: [geminiOrigin],
                    pathPrefixes: ['/v1beta/'],
                    routeMode: 'proxy',
                },
                {
                    id: 'comfyui-local',
                    name: 'ComfyUI',
                    category: 'comfyui',
                    enabled: true,
                    baseUrl: comfyOrigin,
                    matchUrls: ['http://127.0.0.1:8188'],
                    pathPrefixes: [],
                    routeMode: 'direct',
                },
                {
                    id: 'custom_relay',
                    name: '自定义中转',
                    category: 'custom',
                    enabled: true,
                    baseUrl: `${comfyOrigin}/sub-prefix`,
                    matchUrls: [`${comfyOrigin}/sub-prefix`],
                    pathPrefixes: [],
                    routeMode: 'direct',
                },
            ],
        },
    });
    const stOrigin = await listen(stServer);

    try {
        const cfgResp = await fetch(`${stOrigin}/api/plugins/${PLUGIN_ID}/config`);
        const { config } = await cfgResp.json();

        const bridgedFetch = createFetchBridge({
            origFetch: (url, init) => {
                const target = typeof url === 'string' && url.startsWith('/') ? `${stOrigin}${url}` : url;
                return fetch(target, init);
            },
            getOrigin: () => stOrigin,
            getPrefs: () => mergeClientPrefs(DEFAULT_CLIENT_PREFS),
            getChannels: () => config.channels,
            ensureServerHealthy: async () => true,
            getContextHeaders: () => ({ 'X-CSRF-Token': 'tok-1' }),
        });

        // 1. NAI multipart Precise Reference
        const form = new FormData();
        form.append('director_ref_0', new Blob([fakePng], { type: 'image/png' }));
        form.append('request', new Blob([JSON.stringify({ input: '1girl' })], { type: 'application/json' }));
        const rNai = await bridgedFetch(`${naiOrigin}/ai/generate-image`, {
            method: 'POST',
            headers: { Authorization: 'Bearer pst-nai-key' },
            body: form,
        });
        assert.equal(rNai.status, 200);
        assert.deepEqual(Buffer.from(await rNai.arrayBuffer()), fakeZip);
        assert.equal(rNai.headers.get('retry-after'), '5');

        // 2. st-chatu8 direct subscription URL -> api.novelai.net/user/subscription
        const rSub = await bridgedFetch('https://api.novelai.net/user/subscription', {
            headers: { Authorization: 'Bearer pst-nai-key' },
        });
        assert.equal(rSub.status, 200);
        assert.deepEqual(await rSub.json(), { tier: 3, active: true });

        // 3. Gemini with x-goog-api-key + query string
        const rGem = await bridgedFetch(`${geminiOrigin}/v1beta/models/imagen-3:predict?key=qkey`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': 'hdr-key' },
            body: JSON.stringify({ prompt: 'sunset' }),
        });
        assert.equal(rGem.status, 200);
        assert.deepEqual(await rGem.json(), {
            url: '/v1beta/models/imagen-3:predict?key=qkey',
            googKey: 'hdr-key',
            body: { prompt: 'sunset' },
        });

        // 4. ComfyUI local direct rewrite (127.0.0.1:8188 -> mockComfy) with query string
        const rComfy = await bridgedFetch('http://127.0.0.1:8188/view?filename=out.png&type=output');
        assert.equal(rComfy.status, 200);
        assert.deepEqual(await rComfy.json(), { comfyPath: '/view?filename=out.png&type=output' });

        // 5. Custom relay with baseUrl subpath
        const rRelay = await bridgedFetch(`${comfyOrigin}/sub-prefix/ai/generate-image`);
        assert.equal(rRelay.status, 200);
        assert.deepEqual(await rRelay.json(), { comfyPath: '/sub-prefix/ai/generate-image' });
    } finally {
        await Promise.all([close(stServer), close(mockNai), close(mockNaiSub), close(mockGemini), close(mockComfy)]);
    }
});

test('end-to-end: live config PUT updates channels immediately and respects allowRemoteConfig=false', async () => {
    const upstream = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('probe-ok');
    });
    const upstreamOrigin = await listen(upstream);

    const editableServer = createMiniStServer({
        initialConfig: {
            proxyUrl: 'http://user:pass@127.0.0.1:7897',
            fallbackDirect: true,
            allowRemoteConfig: true,
        },
    });
    const editableOrigin = await listen(editableServer);

    const lockedServer = createMiniStServer({
        initialConfig: {
            proxyUrl: '',
            allowRemoteConfig: false,
        },
    });
    const lockedOrigin = await listen(lockedServer);

    try {
        // Masked proxyUrl in GET /config
        const get1 = await (await fetch(`${editableOrigin}/api/plugins/${PLUGIN_ID}/config`)).json();
        assert.equal(get1.config.proxyUrl, 'http://***:***@127.0.0.1:7897');

        // Add custom channel via PUT /config and probe it immediately via POST /test/:id
        const nextCfg = {
            ...get1.config,
            proxyUrl: '',
            channels: [
                ...get1.config.channels,
                {
                    id: 'custom_probe',
                    name: 'Test Custom',
                    category: 'custom',
                    enabled: true,
                    baseUrl: upstreamOrigin,
                    matchUrls: [upstreamOrigin],
                    pathPrefixes: [],
                    routeMode: 'direct',
                },
            ],
        };
        const putResp = await fetch(`${editableOrigin}/api/plugins/${PLUGIN_ID}/config`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(nextCfg),
        });
        assert.equal(putResp.status, 200);

        const probeResp = await fetch(`${editableOrigin}/api/plugins/${PLUGIN_ID}/test/custom_probe`, {
            method: 'POST',
        });
        assert.equal(probeResp.status, 200);
        const probeData = await probeResp.json();
        assert.equal(probeData.ok, true);
        assert.equal(probeData.via, 'direct');
        assert.equal(probeData.status, 200);

        // Locked server rejects remote PUT /config with 403
        const lockedPut = await fetch(`${lockedOrigin}/api/plugins/${PLUGIN_ID}/config`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ proxyUrl: 'http://127.0.0.1:9999' }),
        });
        assert.equal(lockedPut.status, 403);
    } finally {
        await Promise.all([close(editableServer), close(lockedServer), close(upstream)]);
    }
});

test('XHR bridge: respects xhrCompat toggle, rewrites URL, isolates Auth, and tunnels FormData', async () => {
    const sentRecords = [];

    class FakeXHR {
        constructor() {
            this.opened = null;
            this.headers = {};
            this.sentBody = null;
        }
        open(method, url, async = true) {
            this.opened = { method, url, async };
        }
        setRequestHeader(name, value) {
            this.headers[name] = value;
        }
        send(body) {
            this.sentBody = body;
            sentRecords.push({ opened: this.opened, headers: { ...this.headers }, body });
        }
        abort() {}
    }

    let xhrCompat = false;
    const channels = createDefaultConfig(false).channels;
    const restore = installXhrBridge({
        XHRClass: FakeXHR,
        getOrigin: () => 'https://st.example.com',
        getPrefs: () => mergeClientPrefs({ tools: { xhrCompat } }),
        getChannels: () => channels,
        isServerHealthySync: () => true,
        getContextHeaders: () => ({ 'X-CSRF-Token': 'xhr-csrf' }),
    });

    try {
        // 1. xhrCompat OFF -> untouched
        const x1 = new FakeXHR();
        x1.open('POST', 'https://image.novelai.net/ai/generate-image');
        x1.setRequestHeader('Authorization', 'Bearer pst-1');
        x1.send('{}');
        assert.equal(sentRecords[0].opened.url, 'https://image.novelai.net/ai/generate-image');
        assert.equal(sentRecords[0].headers.Authorization, 'Bearer pst-1');
        assert.equal(sentRecords[0].headers['X-CSRF-Token'], undefined);

        // 2. xhrCompat ON -> rewritten, auth isolated, CSRF added, FormData serialized to ArrayBuffer
        xhrCompat = true;
        const x2 = new FakeXHR();
        x2.open('POST', 'https://image.novelai.net/ai/generate-image', true);
        x2.setRequestHeader('Authorization', 'Bearer pst-2');
        const form = new FormData();
        form.append('request', new Blob(['{"a":1}'], { type: 'application/json' }));
        x2.send(form);

        await new Promise((r) => setTimeout(r, 40));
        assert.equal(sentRecords.length, 2);
        assert.equal(sentRecords[1].opened.url, '/api/plugins/st-image-proxy/c/nai-official/ai/generate-image');
        assert.equal(sentRecords[1].headers.Authorization, undefined);
        assert.equal(sentRecords[1].headers['X-STIP-Authorization'], 'Bearer pst-2');
        assert.equal(sentRecords[1].headers['X-CSRF-Token'], 'xhr-csrf');
        assert.equal(sentRecords[1].headers['Content-Type'], 'application/octet-stream');
        assert.match(sentRecords[1].headers['X-STIP-Content-Type'], /^multipart\/form-data;\s*boundary=/i);
        assert.ok(sentRecords[1].body instanceof ArrayBuffer);
    } finally {
        restore();
    }
});

test('end-to-end: HTTP CONNECT proxy tunnel + direct fallback + CSRF 403 single retry', async () => {
    const upstream = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('tunneled-ok');
    });
    const upstreamOrigin = await listen(upstream);

    let connectHits = 0;
    const proxyServer = http.createServer((_req, res) => {
        res.writeHead(405);
        res.end();
    });
    proxyServer.on('connect', (req, clientSocket, head) => {
        connectHits += 1;
        const [host, portStr] = req.url.split(':');
        const targetSocket = net.connect(Number(portStr), host, () => {
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head?.length) targetSocket.write(head);
            targetSocket.pipe(clientSocket);
            clientSocket.pipe(targetSocket);
        });
        targetSocket.on('error', () => clientSocket.destroy());
        clientSocket.on('error', () => targetSocket.destroy());
    });
    const proxyOrigin = await listen(proxyServer);

    const stServer = createMiniStServer({
        initialConfig: {
            proxyUrl: proxyOrigin,
            fallbackDirect: true,
            channels: [
                {
                    id: 'custom_t',
                    name: 'Tunnel Test',
                    category: 'custom',
                    enabled: true,
                    baseUrl: upstreamOrigin,
                    matchUrls: [upstreamOrigin],
                    pathPrefixes: [],
                    routeMode: 'proxy',
                },
            ],
        },
    });
    const stOrigin = await listen(stServer);

    try {
        const r1 = await fetch(`${stOrigin}/api/plugins/${PLUGIN_ID}/c/custom_t/ping`);
        assert.equal(r1.status, 200);
        assert.equal(await r1.text(), 'tunneled-ok');
        assert.equal(connectHits, 1);

        await close(proxyServer);
        const r2 = await fetch(`${stOrigin}/api/plugins/${PLUGIN_ID}/c/custom_t/ping`);
        assert.equal(r2.status, 200);
        assert.equal(await r2.text(), 'tunneled-ok');

        // Verify csrfAutoRetry switch ON vs OFF
        let attempts = 0;
        const mock403Fetch = async (url) => {
            if (url === '/csrf-token') return new Response(JSON.stringify({ token: 'fresh-tok' }), { status: 200 });
            attempts += 1;
            return attempts === 1 ? new Response('csrf', { status: 403 }) : new Response('ok', { status: 200 });
        };

        const bridgeRetryOn = createFetchBridge({
            origFetch: mock403Fetch,
            getOrigin: () => stOrigin,
            getPrefs: () => mergeClientPrefs({ features: { csrfAutoRetry: true } }),
            getChannels: () => [],
            ensureServerHealthy: async () => true,
            getContextHeaders: () => ({ 'X-CSRF-Token': 'old-tok' }),
        });
        const retryRes = await bridgeRetryOn(`/api/plugins/${PLUGIN_ID}/c/custom_t/ping`, { method: 'POST', body: '{}' });
        assert.equal(retryRes.status, 200);
        assert.equal(attempts, 2);

        attempts = 0;
        const bridgeRetryOff = createFetchBridge({
            origFetch: mock403Fetch,
            getOrigin: () => stOrigin,
            getPrefs: () => mergeClientPrefs({ features: { csrfAutoRetry: false } }),
            getChannels: () => [],
            ensureServerHealthy: async () => true,
            getContextHeaders: () => ({ 'X-CSRF-Token': 'old-tok' }),
        });
        const noRetryRes = await bridgeRetryOff(`/api/plugins/${PLUGIN_ID}/c/custom_t/ping`, { method: 'POST', body: '{}' });
        assert.equal(noRetryRes.status, 403);
        assert.equal(attempts, 1);
    } finally {
        await Promise.all([close(stServer), close(upstream)]);
    }
});

test('tool-call unwrap: unwraps OpenAI/Gemini/Claude JSON & SSE, closes <think>, respects switches & leaves main chat untouched', async () => {
    const bbiBody = JSON.stringify({
        messages: [{ role: 'system', content: '[COMPANION ILLUSTRATION METADATA MODE]' }],
    });
    const bbbBody = JSON.stringify({
        messages: [{ role: 'system', content: '<nvwa_standalone_core>' }],
    });
    const mainChatBody = JSON.stringify({
        messages: [{ role: 'user', content: 'Hello, just normal RP chat.' }],
    });

    // 1. OpenAI JSON with unclosed <think> prefix + reply_output tool_calls
    let lastDebug = null;
    const oaiBridge = createFetchBridge({
        origFetch: async () =>
            new Response(
                JSON.stringify({
                    id: 'cmpl-1',
                    choices: [
                        {
                            index: 0,
                            message: {
                                role: 'assistant',
                                content: '<think>checking framing...',
                                tool_calls: [
                                    { id: 'c0', function: { name: 'context', arguments: '{"query":"sync"}' } },
                                    {
                                        id: 'c1',
                                        function: {
                                            name: 'reply_output',
                                            arguments: JSON.stringify({ content: '{"images":[{"position":"P1"}],"changes":[]}' }),
                                        },
                                    },
                                ],
                            },
                            finish_reason: 'tool_calls',
                        },
                    ],
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        getOrigin: () => 'https://st.example.com',
        // Works even when image proxy masterEnabled is false!
        getPrefs: () => mergeClientPrefs({ masterEnabled: false, toolCallUnwrap: { enabled: true } }),
        getChannels: () => [],
        ensureServerHealthy: async () => false,
        getContextHeaders: () => ({}),
        onToolCallDebug: (d) => {
            lastDebug = d;
        },
    });

    const rOai = await oaiBridge('/api/backends/chat-completions/generate', { method: 'POST', body: bbiBody });
    const dOai = await rOai.json();
    assert.equal(dOai.choices[0].finish_reason, 'stop');
    assert.equal(dOai.choices[0].message.tool_calls, undefined);
    assert.equal(
        dOai.choices[0].message.content,
        '<think>checking framing...\n</think>\n{"images":[{"position":"P1"}],"changes":[]}',
    );
    assert.equal(lastDebug.unwrapped, true);
    assert.equal(lastDebug.protocol, 'openai-json');
    assert.deepEqual(lastDebug.tools, ['reply_output']);

    // 2. Main chat (no BaiBai signature) passes through 100% untouched
    const rMain = await oaiBridge('/api/backends/chat-completions/generate', { method: 'POST', body: mainChatBody });
    const dMain = await rMain.json();
    assert.equal(dMain.choices[0].finish_reason, 'tool_calls');
    assert.ok(Array.isArray(dMain.choices[0].message.tool_calls));

    // 3. Switch OFF or baibaiBook=false passes through untouched
    const bookOffBridge = createFetchBridge({
        origFetch: async () =>
            new Response(
                JSON.stringify({
                    choices: [
                        {
                            index: 0,
                            message: {
                                role: 'assistant',
                                content: '',
                                tool_calls: [{ function: { name: 'mie_reply', arguments: '{"content":"book summary"}' } }],
                            },
                            finish_reason: 'tool_calls',
                        },
                    ],
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        getOrigin: () => 'https://st.example.com',
        getPrefs: () => mergeClientPrefs({ toolCallUnwrap: { enabled: true, baibaiImage: true, baibaiBook: false } }),
        getChannels: () => [],
        ensureServerHealthy: async () => true,
        getContextHeaders: () => ({}),
    });
    const rBookOff = await bookOffBridge('/api/backends/chat-completions/generate', { method: 'POST', body: bbbBody });
    assert.equal((await rBookOff.json()).choices[0].finish_reason, 'tool_calls');

    // 4. OpenAI SSE streaming with single \n delimiters
    const sseBody = [
        `data: ${JSON.stringify({ id: 's1', model: 'm1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'mie_reply', arguments: '{"content":"' } }] }, finish_reason: null }] })}`,
        `data: ${JSON.stringify({ id: 's1', model: 'm1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{\\"images\\":[]}"}' } }] }, finish_reason: 'tool_calls' }] })}`,
        'data: [DONE]',
    ].join('\n');

    const sseBridge = createFetchBridge({
        origFetch: async () =>
            new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
        getOrigin: () => 'https://st.example.com',
        getPrefs: () => mergeClientPrefs({ toolCallUnwrap: { enabled: true } }),
        getChannels: () => [],
        ensureServerHealthy: async () => true,
        getContextHeaders: () => ({}),
    });

    const rSse = await sseBridge('/api/backends/chat-completions/generate', { method: 'POST', body: bbiBody });
    const sseText = await rSse.text();
    assert.ok(sseText.includes('"content":"{\\"images\\":[]}"'));
    assert.ok(sseText.includes('"finish_reason":"stop"'));
    assert.ok(sseText.includes('data: [DONE]'));

    // 5. Gemini JSON functionCall + Claude JSON tool_use
    const geminiBridge = createFetchBridge({
        origFetch: async () =>
            new Response(
                JSON.stringify({
                    candidates: [{ content: { parts: [{ functionCall: { name: 'reply_output', args: { content: 'gem-json' } } }] } }],
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        getOrigin: () => 'https://st.example.com',
        getPrefs: () => mergeClientPrefs({ toolCallUnwrap: { enabled: true } }),
        getChannels: () => [],
        ensureServerHealthy: async () => true,
        getContextHeaders: () => ({}),
    });
    const dGem = await (await geminiBridge('/api/backends/chat-completions/generate', { method: 'POST', body: bbiBody })).json();
    assert.deepEqual(dGem.candidates[0].content.parts, [{ text: 'gem-json' }]);

    const claudeBridge = createFetchBridge({
        origFetch: async () =>
            new Response(
                JSON.stringify({
                    stop_reason: 'tool_use',
                    content: [{ type: 'tool_use', name: 'reply_output', input: { content: 'claude-json' } }],
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        getOrigin: () => 'https://st.example.com',
        getPrefs: () => mergeClientPrefs({ toolCallUnwrap: { enabled: true } }),
        getChannels: () => [],
        ensureServerHealthy: async () => true,
        getContextHeaders: () => ({}),
    });
    const dClaude = await (await claudeBridge('/api/backends/chat-completions/generate', { method: 'POST', body: bbiBody })).json();
    assert.equal(dClaude.stop_reason, 'end_turn');
    assert.deepEqual(dClaude.content, [{ type: 'text', text: 'claude-json' }]);
});

test('BaiBai-Book active reply_output injection: respects default OFF, supports required/auto/function, unwraps JSON & SSE, and never false-triggers', async () => {
    assert.equal(DEFAULT_CLIENT_PREFS.toolCallUnwrap.baibaiBookInject, false);
    assert.equal(DEFAULT_CLIENT_PREFS.toolCallUnwrap.baibaiBookToolChoice, 'required');

    const makeBookSummaryBody = (extra = {}) =>
        JSON.stringify({
            chat_completion_source: 'openai',
            model: 'claude-sonnet',
            messages: [
                { role: 'system', content: '自定义破限词（无 nvwa 标签）' },
                { role: 'system', content: '你是严谨的剧情记忆整理员。' },
                { role: 'user', content: '【主角】主角A 【角色】角色B\n正文内容' },
                { role: 'system', content: '【输出前核查】\n【检查记录与最终结果输出协议】' },
            ],
            tool_choice: 'none',
            ...extra,
        });

    const bookResummaryBody = JSON.stringify({
        chat_completion_source: 'openai',
        messages: [
            { role: 'system', content: '你是剧情压缩助手。' },
            { role: 'user', content: '【待融合的摘要】...' },
            { role: 'system', content: '【压缩任务的事实整理与核查】\n【检查记录与最终结果输出协议】' },
        ],
        tool_choice: 'none',
    });

    // 1. Default OFF: request body must stay 100% untouched.
    const capturedOff = [];
    const offBridge = createFetchBridge({
        origFetch: async (_url, init) => {
            capturedOff.push(JSON.parse(init.body));
            return new Response(
                JSON.stringify({
                    choices: [{ index: 0, message: { role: 'assistant', content: '{"summary":"ok"}' }, finish_reason: 'stop' }],
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
            );
        },
        getOrigin: () => 'https://st.example.com',
        getPrefs: () => mergeClientPrefs(DEFAULT_CLIENT_PREFS),
        getChannels: () => [],
        ensureServerHealthy: async () => false,
        getContextHeaders: () => ({}),
    });

    await offBridge('/api/backends/chat-completions/generate', { method: 'POST', body: makeBookSummaryBody() });
    assert.equal(capturedOff[0].tool_choice, 'none');
    assert.equal(capturedOff[0].tools, undefined);

    // 2. Active ON (required / auto / function), even with passive baibaiBook=false -> injects + unwraps + closes </thinking>.
    const debugEvents = [];
    const capturedOn = [];
    let mode = 'required';
    const onBridge = createFetchBridge({
        origFetch: async (_url, init) => {
            const reqJson = JSON.parse(init.body);
            capturedOn.push(reqJson);
            if (reqJson.stream) {
                const sse = [
                    `data: ${JSON.stringify({ id: 'b1', model: 'm1', choices: [{ index: 0, delta: { content: '<thinking>核对楼层' }, finish_reason: null }] })}`,
                    `data: ${JSON.stringify({ id: 'b1', model: 'm1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'reply_output', arguments: '{"content":"{\\"summary\\":\\"流式摘要\\"}"}' } }] }, finish_reason: 'tool_calls' }] })}`,
                    'data: [DONE]',
                ].join('\n');
                return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
            }
            return new Response(
                JSON.stringify({
                    id: 'b0',
                    choices: [
                        {
                            index: 0,
                            message: {
                                role: 'assistant',
                                content: '<thinking>核查通过',
                                tool_calls: [
                                    {
                                        id: 'call_1',
                                        type: 'function',
                                        function: {
                                            name: 'reply_output',
                                            arguments: JSON.stringify({ content: '{"summary":"单楼摘要"}' }),
                                        },
                                    },
                                ],
                            },
                            finish_reason: 'tool_calls',
                        },
                    ],
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
            );
        },
        getOrigin: () => 'https://st.example.com',
        getPrefs: () =>
            mergeClientPrefs({
                masterEnabled: false,
                toolCallUnwrap: {
                    enabled: true,
                    baibaiBook: false, // passive off, active inject must STILL unwrap!
                    baibaiBookInject: true,
                    baibaiBookToolChoice: mode,
                },
            }),
        getChannels: () => [],
        ensureServerHealthy: async () => false,
        getContextHeaders: () => ({}),
        onToolCallDebug: (info) => {
            debugEvents.push({ ...info });
        },
    });

    const origInit = { method: 'POST', body: makeBookSummaryBody() };
    const rReq = await onBridge('/api/backends/chat-completions/generate', origInit);
    // Caller init was not mutated.
    assert.equal(JSON.parse(origInit.body).tool_choice, 'none');
    // Sent payload has reply_output tool + tool_choice:'required' + appended directive on last system msg.
    assert.equal(capturedOn[0].tool_choice, 'required');
    assert.equal(capturedOn[0].tools.length, 1);
    assert.equal(capturedOn[0].tools[0].function.name, 'reply_output');
    assert.equal(capturedOn[0].messages.length, 4);
    assert.equal(capturedOn[0].messages[3].role, 'system');
    assert.ok(capturedOn[0].messages[3].content.includes('【工具输出要求】'));
    // Unwrapped JSON closes <thinking> with matching </thinking>!
    const dReq = await rReq.json();
    assert.equal(dReq.choices[0].finish_reason, 'stop');
    assert.equal(dReq.choices[0].message.tool_calls, undefined);
    assert.equal(dReq.choices[0].message.content, '<thinking>核查通过\n</thinking>\n{"summary":"单楼摘要"}');
    const lastDbg = debugEvents.at(-1);
    assert.equal(lastDbg.injected, true);
    assert.equal(lastDbg.toolChoiceMode, 'required');
    assert.equal(lastDbg.unwrapped, true);
    assert.deepEqual(lastDbg.tools, ['reply_output']);

    // auto mode + SSE streaming
    mode = 'auto';
    const rStream = await onBridge('/api/backends/chat-completions/generate', {
        method: 'POST',
        body: makeBookSummaryBody({ stream: true }),
    });
    assert.equal(capturedOn[1].tool_choice, 'auto');
    const streamText = await rStream.text();
    assert.ok(streamText.includes('</thinking>'));
    assert.ok(streamText.includes('流式摘要'));
    assert.equal(debugEvents.at(-1).injected, true);
    assert.equal(debugEvents.at(-1).toolChoiceMode, 'auto');
    assert.equal(debugEvents.at(-1).protocol, 'openai-sse');

    // function mode + resummary
    mode = 'function';
    await onBridge('/api/backends/chat-completions/generate', { method: 'POST', body: bookResummaryBody });
    assert.deepEqual(capturedOn[2].tool_choice, { type: 'function', function: { name: 'reply_output' } });

    // 3. Strict exclusions: BaiBai-Image independent mode (shares <nvwa_standalone_core>!), connectivity test,
    //    query rewrite, main RP chat with BaiBai-Book memory briefing, and existing tools must NOT be overwritten.
    const nonInjectBodies = [
        // BaiBai-Image independent mode sharing <nvwa_standalone_core>
        JSON.stringify({
            messages: [
                { role: 'system', content: '<nvwa_standalone_core>...</nvwa_standalone_core>\n剧情画面规划与生图提示词编写员' },
            ],
            tool_choice: 'none',
        }),
        // BaiBai-Book connectivity test
        JSON.stringify({
            messages: [{ role: 'user', content: '回复"ok"两个字符即可。' }],
            tool_choice: 'none',
        }),
        // BaiBai-Book vector query rewrite
        JSON.stringify({
            messages: [
                { role: 'system', content: '<nvwa_standalone_core>...</nvwa_standalone_core>\n你是角色扮演续写场景中的上下文规划器。' },
                { role: 'user', content: '记住你的任务: 严格按格式输出:一行INTENT加恰好5行Q' },
            ],
            tool_choice: 'none',
        }),
        // Main RP chat with BaiBai-Book injected memory briefing + ledger protocol
        JSON.stringify({
            messages: [
                { role: 'system', content: '〔记忆系统私密简报｜仅你可见〕...\n【柏宝书旁注读取与正文分工】' },
                { role: 'user', content: '继续剧情' },
            ],
        }),
    ];

    const startIdx = capturedOn.length;
    for (const body of nonInjectBodies) {
        await onBridge('/api/backends/chat-completions/generate', { method: 'POST', body });
    }
    for (let i = startIdx; i < capturedOn.length; i += 1) {
        assert.equal(capturedOn[i].tools, undefined, `case ${i - startIdx} should not inject tools`);
    }

    // 4. Existing non-empty tools on a BaiBai-Book request must NOT be overwritten, while response still unwraps.
    const existingTool = { type: 'function', function: { name: 'custom_tool', parameters: { type: 'object', properties: {} } } };
    const rExisting = await onBridge('/api/backends/chat-completions/generate', {
        method: 'POST',
        body: makeBookSummaryBody({ tools: [existingTool], tool_choice: 'auto' }),
    });
    const sentExisting = capturedOn.at(-1);
    assert.deepEqual(sentExisting.tools, [existingTool]);
    assert.equal(sentExisting.tool_choice, 'auto');
    assert.equal(debugEvents.at(-1).injected, false);
    assert.equal(debugEvents.at(-1).skipReason, 'tools-already-present');
    assert.equal((await rExisting.json()).choices[0].finish_reason, 'stop');
});

test('regressions: <bbi_image> coexistence, legacy BaiBai-Book v1.2 prefill strip, Request input, HTTP 200 upstream error, and TauriTavern late fetch re-patch', async () => {
    // 1. Coexistence with BaiBai-Image (<bbi_image> in worldbook/chat) & legacy v1.2.x trailing <thinking> prefill
    const captured = [];
    const debugEvents = [];
    let nextResp = null;

    const bridge = createFetchBridge({
        origFetch: async (_url, init) => {
            captured.push(JSON.parse(init.body));
            return nextResp();
        },
        getOrigin: () => 'https://st.example.com',
        getPrefs: () =>
            mergeClientPrefs({
                masterEnabled: false,
                toolCallUnwrap: { enabled: true, baibaiBookInject: true, baibaiBookToolChoice: 'required' },
            }),
        getChannels: () => [],
        ensureServerHealthy: async () => false,
        getContextHeaders: () => ({}),
        onToolCallDebug: (d) => debugEvents.push({ ...d }),
    });

    const bookWithBbiTagAndLegacyPrefill = JSON.stringify({
        chat_completion_source: 'openai',
        messages: [
            { role: 'system', content: '<sanctuary_override_directive>' },
            { role: 'system', content: '【世界设定（背景资料）】\n条目提到 <bbi_image> 标签与 [NovelAI 4.5/V5 Prompt Specification] 说明' },
            { role: 'system', content: '你是严谨的剧情记忆整理员。' },
            { role: 'user', content: '【主角】主角A\n正文含 <bbi_image>残留</bbi_image>' },
            { role: 'system', content: '【输出前思考】\n1. 核对事实' },
            { role: 'assistant', content: '<thinking>\n' },
        ],
        tool_choice: 'none',
    });

    nextResp = () =>
        new Response(
            JSON.stringify({
                choices: [
                    {
                        index: 0,
                        message: {
                            role: 'assistant',
                            content: '',
                            tool_calls: [
                                {
                                    id: 'call_legacy',
                                    function: {
                                        name: 'submit_story_output',
                                        arguments: JSON.stringify({ content: '{"summary":"共存与旧版兼容通过"}' }),
                                    },
                                },
                            ],
                        },
                        finish_reason: 'tool_calls',
                    },
                ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
        );

    const r1 = await bridge('/api/backends/chat-completions/generate', {
        method: 'POST',
        body: bookWithBbiTagAndLegacyPrefill,
    });
    assert.equal(captured[0].tools.length, 1);
    assert.equal(captured[0].tools[0].function.name, 'reply_output');
    assert.equal(captured[0].tool_choice, 'required');
    // Trailing assistant <thinking> prefill MUST be stripped, directive appended to last system message.
    assert.equal(captured[0].messages.length, 5);
    assert.equal(captured[0].messages[4].role, 'system');
    assert.ok(captured[0].messages[4].content.includes('【工具输出要求】'));
    // Proxy-renamed tool (e.g. submit_story_output) still unwraps cleanly!
    const d1 = await r1.json();
    assert.equal(d1.choices[0].message.content, '{"summary":"共存与旧版兼容通过"}');
    assert.equal(debugEvents.at(-1).injected, true);
    assert.equal(debugEvents.at(-1).unwrapped, true);
    assert.deepEqual(debugEvents.at(-1).tools, ['submit_story_output']);

    // 2. Request-object input + HTTP 200 wrapped upstream { error } diagnostics
    nextResp = () =>
        new Response(
            JSON.stringify({ error: { message: 'unsupported tool_choice=required' } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
        );
    const reqObj = new Request('https://st.example.com/api/backends/chat-completions/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            messages: [
                { role: 'system', content: '你是严谨的剧情记忆整理员。' },
                { role: 'user', content: '【主角】A' },
                { role: 'system', content: '【输出前核查】\n【检查记录与最终结果输出协议】' },
            ],
            tool_choice: 'none',
        }),
    });
    const r2 = await bridge(reqObj);
    assert.equal(captured[1].tools[0].function.name, 'reply_output');
    assert.equal((await r2.json()).error.message, 'unsupported tool_choice=required');
    assert.equal(debugEvents.at(-1).upstreamError, 'unsupported tool_choice=required');

    // 3. TauriTavern late `interceptors.patchFetch()` simulation via installManagedFetchBridge
    let rustDirectHits = 0;
    let rustReceivedBody = null;
    let externalNativeHits = 0;
    let bridgeRunCount = 0;

    const fakeWindow = {
        fetch: async (url) => {
            externalNativeHits += 1;
            return new Response(`native:${url}`, { status: 200 });
        },
    };

    const manager = installManagedFetchBridge(fakeWindow, (downstream) => {
        const inner = createFetchBridge({
            origFetch: downstream,
            getOrigin: () => 'http://tauri.localhost',
            getPrefs: () =>
                mergeClientPrefs({
                    masterEnabled: false,
                    toolCallUnwrap: { enabled: true, baibaiBookInject: true, baibaiBookToolChoice: 'required' },
                }),
            getChannels: () => [],
            ensureServerHealthy: async () => false,
            getContextHeaders: () => ({}),
        });
        return async (input, init) => {
            bridgeRunCount += 1;
            return inner(input, init);
        };
    });

    assert.equal(manager.isOnTop(), true);
    assert.equal(manager.getGeneration(), 1);

    // Simulate TauriTavern's `initializeTauriIntegration` re-wrapping `window.fetch` on top of gen 1:
    // TT short-circuits `/api/*` directly to Rust (skipping delegateFetch!) and delegates non-`/api/*` back to delegateFetch.
    const ttDelegate = fakeWindow.fetch;
    fakeWindow.fetch = async (input, init) => {
        const u = typeof input === 'string' ? input : input?.url || '';
        if (u.includes('/api/backends/chat-completions/generate')) {
            rustDirectHits += 1;
            rustReceivedBody = JSON.parse(init.body);
            return new Response(
                JSON.stringify({
                    choices: [
                        {
                            index: 0,
                            message: {
                                role: 'assistant',
                                content: '',
                                tool_calls: [{ function: { name: 'reply_output', arguments: '{"content":"tt-unwrapped"}' } }],
                            },
                            finish_reason: 'tool_calls',
                        },
                    ],
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
            );
        }
        return ttDelegate(input, init);
    };

    assert.equal(manager.isOnTop(), false);
    // Re-pin on top after TT ready!
    assert.equal(manager.ensureOnTop(), true);
    assert.equal(manager.isOnTop(), true);
    assert.equal(manager.getGeneration(), 2);

    const ttResp = await fakeWindow.fetch('/api/backends/chat-completions/generate', {
        method: 'POST',
        body: JSON.stringify({
            messages: [
                { role: 'system', content: '你是严谨的剧情记忆整理员。' },
                { role: 'user', content: '【主角】A' },
                { role: 'system', content: '【输出前核查】' },
            ],
            tool_choice: 'none',
        }),
    });
    assert.equal(rustDirectHits, 1);
    assert.equal(bridgeRunCount, 1);
    assert.equal(rustReceivedBody.tools[0].function.name, 'reply_output');
    assert.equal(rustReceivedBody.tool_choice, 'required');
    assert.equal((await ttResp.json()).choices[0].message.content, 'tt-unwrapped');

    // External URL flows gen 2 -> TT -> gen 1 (superseded passthrough!) -> native fetch: bridgeRunCount must only increment by 1!
    const extResp = await fakeWindow.fetch('https://example.com/ping');
    assert.equal(await extResp.text(), 'native:https://example.com/ping');
    assert.equal(externalNativeHits, 1);
    assert.equal(bridgeRunCount, 2);
});

test('diagnostics: clearly reports content_filter, length, plain-text stop, external tool conflict, HTTP 400, and streaming progress', async () => {
    const makeBookReq = (extra = {}) =>
        JSON.stringify({
            model: 'global:deepseek-v4.1-flash',
            messages: [
                { role: 'system', content: '你是严谨的剧情记忆整理员。' },
                { role: 'user', content: '【主角】A' },
                { role: 'system', content: '【输出前核查】\n【检查记录与最终结果输出协议】' },
            ],
            tool_choice: 'none',
            ...extra,
        });

    // 1. SSE stream cut off by content_filter after reasoning_content (zero tool_calls)
    const events1 = [];
    const sseFilterBridge = createFetchBridge({
        origFetch: async () => {
            const sse = [
                `data: ${JSON.stringify({ model: 'deepseek-v4.1-flash', choices: [{ index: 0, delta: { reasoning_content: 'thinking...' }, finish_reason: null }] })}`,
                `data: ${JSON.stringify({ model: 'deepseek-v4.1-flash', choices: [{ index: 0, delta: {}, finish_reason: 'content_filter' }] })}`,
                'data: [DONE]',
            ].join('\n');
            return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        },
        getOrigin: () => 'https://st.example.com',
        getPrefs: () =>
            mergeClientPrefs({
                masterEnabled: false,
                toolCallUnwrap: { enabled: true, baibaiBookInject: true, baibaiBookToolChoice: 'required' },
            }),
        getChannels: () => [],
        ensureServerHealthy: async () => false,
        getContextHeaders: () => ({}),
        onToolCallDebug: (d) => events1.push({ ...d }),
    });

    const rFilter = await sseFilterBridge('/api/backends/chat-completions/generate', {
        method: 'POST',
        body: makeBookReq({ stream: true }),
    });
    // Must have emitted an active streaming=true state before completion
    const midStreamEvt = events1.find((e) => e.streaming === true);
    assert.ok(midStreamEvt);
    assert.equal(formatToolCallDiagnosis(midStreamEvt).level, 'pending');

    await rFilter.text();
    const finalFilter = events1.at(-1);
    assert.equal(finalFilter.streaming, false);
    assert.equal(finalFilter.finishReason, 'content_filter');
    assert.equal(finalFilter.hasReasoning, true);
    const diagFilter = formatToolCallDiagnosis(finalFilter, { hookOnTop: true });
    assert.equal(diagFilter.level, 'warn');
    assert.ok(diagFilter.summary.includes('上游内容审核拦截'));
    assert.ok(diagFilter.summary.includes('content_filter'));
    assert.ok(diagFilter.copyText.includes('finish=content_filter'));
    assert.ok(diagFilter.copyText.includes('model=global:deepseek-v4.1-flash'));

    // 2. External tool conflict (e.g. 双马尾 already attached submit_story_output) with plain-text response
    const events2 = [];
    const conflictBridge = createFetchBridge({
        origFetch: async () =>
            new Response(
                JSON.stringify({
                    choices: [{ index: 0, message: { role: 'assistant', content: '纯文本回复' }, finish_reason: 'stop' }],
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        getOrigin: () => 'https://st.example.com',
        getPrefs: () =>
            mergeClientPrefs({
                masterEnabled: false,
                toolCallUnwrap: { enabled: true, baibaiBookInject: true },
            }),
        getChannels: () => [],
        ensureServerHealthy: async () => false,
        getContextHeaders: () => ({}),
        onToolCallDebug: (d) => events2.push({ ...d }),
    });
    await conflictBridge('/api/backends/chat-completions/generate', {
        method: 'POST',
        body: makeBookReq({
            tools: [{ type: 'function', function: { name: 'submit_story_output', parameters: { type: 'object', properties: {} } } }],
        }),
    });
    const diagConflict = formatToolCallDiagnosis(events2.at(-1));
    assert.equal(diagConflict.level, 'warn');
    assert.ok(diagConflict.summary.includes('submit_story_output'));
    assert.ok(diagConflict.copyText.includes('existingTools=submit_story_output'));

    // 3. Plain-text stop, length truncation, HTTP 400 error, and success formatting
    const diagLength = formatToolCallDiagnosis({
        target: '柏宝书',
        injected: true,
        toolChoiceMode: 'required',
        status: 200,
        finishReason: 'length',
        hasReasoning: true,
        textLen: 0,
        unwrapped: false,
    });
    assert.equal(diagLength.level, 'warn');
    assert.ok(diagLength.summary.includes('输出超长被截断'));

    const diagPlain = formatToolCallDiagnosis({
        target: '柏宝书',
        injected: true,
        toolChoiceMode: 'required',
        status: 200,
        finishReason: 'stop',
        textLen: 120,
        unwrapped: false,
    });
    assert.equal(diagPlain.level, 'warn');
    assert.ok(diagPlain.summary.includes('直接输出了纯文本 120 字'));

    const diagErr = formatToolCallDiagnosis({
        target: '柏宝书',
        injected: true,
        toolChoiceMode: 'required',
        status: 400,
        upstreamError: 'tool_choice required is not supported',
        unwrapped: false,
    });
    assert.equal(diagErr.level, 'error');
    assert.ok(diagErr.summary.includes('自动模式 auto'));
    assert.ok(diagErr.detail.includes('tool_choice required is not supported'));

    const diagOk = formatToolCallDiagnosis({
        target: '柏宝书',
        injected: true,
        toolChoiceMode: 'required',
        status: 200,
        protocol: 'openai-sse',
        finishReason: 'tool_calls',
        tools: ['reply_output'],
        unwrapped: true,
        elapsedMs: 4200,
    });
    assert.equal(diagOk.level, 'ok');
    assert.ok(diagOk.summary.includes('正常生效'));
    assert.ok(diagOk.detail.includes('4.2s'));
});
