import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';

import { PLUGIN_ID } from './config.mjs';

const CONNECT_TIMEOUT_MS = 15_000;
const FORWARDED_RESPONSE_HEADERS = [
    'content-type',
    'content-length',
    'content-disposition',
    'retry-after',
    'cache-control',
    'etag',
];

export class ProxyConnectError extends Error {
    constructor(message, cause) {
        super(message);
        this.name = 'ProxyConnectError';
        this.isProxyConnectError = true;
        if (cause) this.cause = cause;
    }
}

export function makeAbortError() {
    const err = new Error('Request aborted by client');
    err.name = 'AbortError';
    return err;
}

/**
 * Open an HTTP CONNECT tunnel through a local HTTP/HTTPS proxy (e.g. Clash Verge Rev)
 * and upgrade to TLS when the upstream target uses HTTPS.
 */
function openViaProxy(targetUrl, proxyUrl, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(makeAbortError());
            return;
        }

        let proxy;
        try {
            proxy = new URL(proxyUrl);
        } catch (error) {
            reject(new ProxyConnectError(`Invalid proxyUrl: ${proxyUrl}`, error));
            return;
        }

        const isHttpsProxy = proxy.protocol === 'https:';
        const proxyTransport = isHttpsProxy ? https : http;
        const proxyPort = Number(proxy.port) || (isHttpsProxy ? 443 : 80);
        const targetPort = Number(targetUrl.port) || (targetUrl.protocol === 'http:' ? 80 : 443);
        const authority = `${targetUrl.hostname}:${targetPort}`;

        const headers = { Host: authority };
        if (proxy.username || proxy.password) {
            const cred = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
            headers['Proxy-Authorization'] = `Basic ${Buffer.from(cred).toString('base64')}`;
        }

        let settled = false;
        let rawSocket = null;
        let tlsSocket = null;

        const cleanupAbort = () => {
            signal?.removeEventListener('abort', onAbort);
        };

        const finishReject = (err) => {
            if (settled) return;
            settled = true;
            cleanupAbort();
            proxyReq.destroy();
            tlsSocket?.destroy();
            rawSocket?.destroy();
            reject(err);
        };

        const onAbort = () => finishReject(makeAbortError());
        signal?.addEventListener('abort', onAbort, { once: true });

        const proxyReq = proxyTransport.request({
            hostname: proxy.hostname,
            port: proxyPort,
            method: 'CONNECT',
            path: authority,
            headers,
            timeout: Math.min(timeoutMs, CONNECT_TIMEOUT_MS),
        });

        proxyReq.on('timeout', () => {
            finishReject(new ProxyConnectError(`Proxy CONNECT timeout (${proxy.host})`));
        });

        proxyReq.on('error', (err) => {
            finishReject(new ProxyConnectError(`Proxy connection failed (${proxy.host}): ${err.message}`, err));
        });

        proxyReq.on('connect', (proxyRes, socket, head) => {
            rawSocket = socket;
            socket.on('error', (err) => {
                finishReject(new ProxyConnectError(`Proxy tunnel socket error: ${err.message}`, err));
            });

            if (proxyRes.statusCode !== 200) {
                finishReject(new ProxyConnectError(`Proxy CONNECT rejected with HTTP ${proxyRes.statusCode}`));
                return;
            }

            if (head && head.length > 0) {
                socket.unshift(head);
            }

            if (targetUrl.protocol === 'http:') {
                if (settled) return;
                settled = true;
                cleanupAbort();
                resolve(socket);
                return;
            }

            tlsSocket = tls.connect({
                socket,
                servername: targetUrl.hostname,
            });

            tlsSocket.on('error', (err) => {
                finishReject(new ProxyConnectError(`TLS handshake through proxy failed: ${err.message}`, err));
            });

            tlsSocket.once('secureConnect', () => {
                if (settled) return;
                settled = true;
                cleanupAbort();
                resolve(tlsSocket);
            });
        });

        proxyReq.end();
    });
}

async function sendUpstreamOnce({ targetUrl, method, headers, body, proxyUrl, timeoutMs, signal }) {
    let tunnelSocket = null;
    if (proxyUrl) {
        tunnelSocket = await openViaProxy(targetUrl, proxyUrl, timeoutMs, signal);
    }

    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            tunnelSocket?.destroy();
            reject(makeAbortError());
            return;
        }

        const isHttps = targetUrl.protocol === 'https:';
        const transport = isHttps ? https : http;
        const port = Number(targetUrl.port) || (isHttps ? 443 : 80);

        let settled = false;
        let upstreamRes = null;

        const onAbort = () => {
            upstreamReq.destroy();
            tunnelSocket?.destroy();
            upstreamRes?.destroy();
            if (!settled) {
                settled = true;
                reject(makeAbortError());
            }
        };

        signal?.addEventListener('abort', onAbort, { once: true });

        const reqOptions = {
            protocol: targetUrl.protocol,
            hostname: targetUrl.hostname,
            port,
            path: `${targetUrl.pathname}${targetUrl.search}`,
            method,
            headers: { ...headers, Connection: 'close' },
            agent: false,
            timeout: timeoutMs,
        };

        if (tunnelSocket) {
            reqOptions.createConnection = () => tunnelSocket;
        }

        const upstreamReq = transport.request(reqOptions, (res) => {
            upstreamRes = res;
            if (settled) {
                res.destroy();
                tunnelSocket?.destroy();
                return;
            }
            settled = true;
            res.once('close', () => {
                signal?.removeEventListener('abort', onAbort);
                tunnelSocket?.destroy();
            });
            resolve(res);
        });

        upstreamReq.on('timeout', () => {
            const err = new Error(`Upstream request timed out after ${timeoutMs}ms`);
            err.code = 'ETIMEDOUT';
            upstreamReq.destroy(err);
        });

        upstreamReq.on('error', (err) => {
            signal?.removeEventListener('abort', onAbort);
            tunnelSocket?.destroy();
            if (!settled) {
                settled = true;
                reject(err);
            }
        });

        if (body.length > 0) {
            upstreamReq.write(body);
        }
        upstreamReq.end();
    });
}

/**
 * Forward a request using channel routeMode ('proxy' | 'direct') and global proxy settings.
 * Returns `{ response, via }`.
 */
export async function forwardUpstream(options, { routeMode, proxyUrl, fallbackDirect, timeoutMs }) {
    const useProxy = routeMode !== 'direct' && Boolean(proxyUrl);
    if (useProxy) {
        try {
            const response = await sendUpstreamOnce({ ...options, proxyUrl, timeoutMs });
            return { response, via: 'proxy' };
        } catch (error) {
            if (!fallbackDirect || !error?.isProxyConnectError || options.signal?.aborted) {
                throw error;
            }
            console.warn(
                `[${PLUGIN_ID}] Proxy unavailable (${error.message}), falling back to direct/TUN.`,
            );
        }
    }
    const response = await sendUpstreamOnce({ ...options, proxyUrl: '', timeoutMs });
    return { response, via: 'direct' };
}

export function pipeUpstreamResponse(upstreamRes, res) {
    return new Promise((resolve) => {
        res.status(upstreamRes.statusCode || 502);
        for (const name of FORWARDED_RESPONSE_HEADERS) {
            const value = upstreamRes.headers[name];
            if (value !== undefined) {
                res.setHeader(name, value);
            }
        }
        const done = () => resolve();
        res.once('finish', done);
        res.once('close', done);
        upstreamRes.once('error', (err) => {
            if (!res.headersSent) {
                res.status(502).json({ message: `Upstream stream error: ${err.message}` });
            } else if (!res.writableEnded) {
                res.end();
            }
            done();
        });
        upstreamRes.pipe(res);
    });
}
