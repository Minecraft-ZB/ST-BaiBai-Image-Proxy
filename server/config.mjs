import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ID = 'st-image-proxy';
export const PLUGIN_VERSION = '2.2.1';
export const DEFAULT_TIMEOUT_MS = 180_000;
export const MAX_CHANNELS = 40;

const CHANNEL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const ALLOWED_CATEGORIES = new Set(['nai', 'openai', 'gemini', 'grok', 'comfyui', 'webui', 'custom']);
const ALLOWED_ROUTE_MODES = new Set(['proxy', 'direct']);

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
export const LOCAL_CONFIG_PATH = path.join(SERVER_DIR, 'config.local.json');
export const LEGACY_CONFIG_PATH = path.join(SERVER_DIR, 'config.json');

export function isRunningInDocker() {
    try {
        return fs.existsSync('/.dockerenv');
    } catch {
        return false;
    }
}

export function createDefaultChannels(inDocker = isRunningInDocker()) {
    const localHost = inDocker ? 'host.docker.internal' : '127.0.0.1';
    return [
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
            subscriptionFallbackOrigin: 'https://api.novelai.net',
        },
        {
            id: 'openai-images',
            name: 'OpenAI 生图',
            category: 'openai',
            enabled: false,
            baseUrl: 'https://api.openai.com',
            matchUrls: ['https://api.openai.com/v1/images'],
            pathPrefixes: ['/v1/images', '/v1/models'],
            routeMode: 'proxy',
            builtin: true,
            subscriptionFallbackOrigin: '',
        },
        {
            id: 'gemini-images',
            name: 'Google Gemini / Imagen',
            category: 'gemini',
            enabled: false,
            baseUrl: 'https://generativelanguage.googleapis.com',
            matchUrls: ['https://generativelanguage.googleapis.com'],
            pathPrefixes: ['/v1beta/', '/v1/'],
            routeMode: 'proxy',
            builtin: true,
            subscriptionFallbackOrigin: '',
        },
        {
            id: 'grok-images',
            name: 'xAI Grok 生图',
            category: 'grok',
            enabled: false,
            baseUrl: 'https://api.x.ai',
            matchUrls: ['https://api.x.ai/v1/images'],
            pathPrefixes: ['/v1/images', '/v1/models'],
            routeMode: 'proxy',
            builtin: true,
            subscriptionFallbackOrigin: '',
        },
        {
            id: 'comfyui-local',
            name: 'ComfyUI（电脑本地）',
            category: 'comfyui',
            enabled: false,
            baseUrl: `http://${localHost}:8188`,
            matchUrls: ['http://127.0.0.1:8188', 'http://localhost:8188'],
            pathPrefixes: [],
            routeMode: 'direct',
            builtin: true,
            subscriptionFallbackOrigin: '',
        },
        {
            id: 'webui-local',
            name: 'SD WebUI（电脑本地）',
            category: 'webui',
            enabled: false,
            baseUrl: `http://${localHost}:7860`,
            matchUrls: ['http://127.0.0.1:7860', 'http://localhost:7860'],
            pathPrefixes: [],
            routeMode: 'direct',
            builtin: true,
            subscriptionFallbackOrigin: '',
        },
    ];
}

export function createDefaultConfig(inDocker = isRunningInDocker()) {
    return {
        proxyUrl: inDocker ? 'http://host.docker.internal:7897' : 'http://127.0.0.1:7897',
        fallbackDirect: true,
        timeoutMs: DEFAULT_TIMEOUT_MS,
        allowRemoteConfig: true,
        channels: createDefaultChannels(inDocker),
    };
}

export function sanitizeHttpUrl(raw) {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim().replace(/\/+$/, '');
    if (!trimmed) return '';
    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        return '';
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (!parsed.hostname) return '';
    return parsed.toString().replace(/\/+$/, '');
}

export function sanitizeProxyUrl(raw) {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        return '';
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (!parsed.hostname) return '';
    return parsed.toString().replace(/\/+$/, '');
}

export function maskProxyCredentials(rawUrl) {
    if (!rawUrl) return '';
    try {
        const u = new URL(rawUrl);
        if (u.username || u.password) {
            u.username = '***';
            u.password = '***';
        }
        return u.toString().replace(/\/+$/, '');
    } catch {
        return '';
    }
}

function sanitizeStringArray(raw, mapper) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
        const mapped = mapper(item);
        if (!mapped || seen.has(mapped)) continue;
        seen.add(mapped);
        out.push(mapped);
    }
    return out;
}

function sanitizePathPrefix(raw) {
    if (typeof raw !== 'string') return '';
    const t = raw.trim();
    if (!t || !t.startsWith('/') || t.includes('..') || t.includes('\\')) return '';
    return t;
}

export function normalizeChannel(raw, builtinFallback = null) {
    if (!raw || typeof raw !== 'object') return null;

    const id = builtinFallback
        ? builtinFallback.id
        : typeof raw.id === 'string'
          ? raw.id.trim().toLowerCase()
          : '';
    if (!CHANNEL_ID_RE.test(id)) return null;

    const baseUrl = sanitizeHttpUrl(raw.baseUrl ?? builtinFallback?.baseUrl ?? '');
    if (!baseUrl) return null;

    const name =
        typeof raw.name === 'string' && raw.name.trim()
            ? raw.name.trim().slice(0, 64)
            : (builtinFallback?.name ?? id);

    const rawCategory = typeof raw.category === 'string' ? raw.category.trim().toLowerCase() : '';
    const category = ALLOWED_CATEGORIES.has(rawCategory)
        ? rawCategory
        : (builtinFallback?.category ?? 'custom');

    const rawRouteMode = typeof raw.routeMode === 'string' ? raw.routeMode.trim().toLowerCase() : '';
    const routeMode = ALLOWED_ROUTE_MODES.has(rawRouteMode)
        ? rawRouteMode
        : (builtinFallback?.routeMode ?? 'proxy');

    const enabled =
        typeof raw.enabled === 'boolean' ? raw.enabled : (builtinFallback?.enabled ?? true);

    const matchUrls = sanitizeStringArray(
        Array.isArray(raw.matchUrls) ? raw.matchUrls : (builtinFallback?.matchUrls ?? [baseUrl]),
        sanitizeHttpUrl,
    );
    if (!matchUrls.length) {
        matchUrls.push(baseUrl);
    }

    const pathPrefixes = sanitizeStringArray(
        Array.isArray(raw.pathPrefixes) ? raw.pathPrefixes : (builtinFallback?.pathPrefixes ?? []),
        sanitizePathPrefix,
    );

    const subFallback =
        typeof raw.subscriptionFallbackOrigin === 'string'
            ? raw.subscriptionFallbackOrigin.trim() === ''
                ? ''
                : sanitizeHttpUrl(raw.subscriptionFallbackOrigin)
            : (builtinFallback?.subscriptionFallbackOrigin ?? '');

    return {
        id,
        name,
        category,
        enabled,
        baseUrl,
        matchUrls,
        pathPrefixes,
        routeMode,
        builtin: Boolean(builtinFallback),
        subscriptionFallbackOrigin: subFallback,
    };
}

export function normalizeConfig(raw, inDocker = isRunningInDocker()) {
    const defaults = createDefaultConfig(inDocker);
    const o = raw && typeof raw === 'object' ? raw : {};

    const envProxy = process.env.ST_IMAGE_PROXY_URL ?? process.env.NAI_PROXY_URL;
    const rawProxy = envProxy !== undefined ? envProxy : (o.proxyUrl ?? defaults.proxyUrl);
    const proxyUrl = rawProxy === '' ? '' : sanitizeProxyUrl(rawProxy);

    const fallbackDirect =
        typeof o.fallbackDirect === 'boolean' ? o.fallbackDirect : defaults.fallbackDirect;

    const rawTimeout = Number(o.timeoutMs);
    const timeoutMs =
        Number.isFinite(rawTimeout) && rawTimeout >= 5_000 && rawTimeout <= 600_000
            ? Math.floor(rawTimeout)
            : defaults.timeoutMs;

    const allowRemoteConfig =
        typeof o.allowRemoteConfig === 'boolean' ? o.allowRemoteConfig : defaults.allowRemoteConfig;

    const builtinById = new Map(defaults.channels.map((c) => [c.id, c]));
    const merged = [];
    const seen = new Set();

    const rawChannels = Array.isArray(o.channels) ? o.channels : [];
    for (const item of rawChannels) {
        if (merged.length >= MAX_CHANNELS) break;
        const itemId = typeof item?.id === 'string' ? item.id.trim().toLowerCase() : '';
        if (!itemId || seen.has(itemId)) continue;
        const normalized = normalizeChannel(item, builtinById.get(itemId) ?? null);
        if (!normalized) continue;
        seen.add(normalized.id);
        merged.push(normalized);
    }

    // Ensure every built-in channel always exists.
    for (const defCh of defaults.channels) {
        if (!seen.has(defCh.id)) {
            seen.add(defCh.id);
            merged.push(defCh);
        }
    }

    return {
        proxyUrl,
        fallbackDirect,
        timeoutMs,
        allowRemoteConfig,
        channels: merged,
    };
}

export function loadConfig(configPath = LOCAL_CONFIG_PATH, inDocker = isRunningInDocker()) {
    const candidates = [configPath];
    if (configPath === LOCAL_CONFIG_PATH && !fs.existsSync(LOCAL_CONFIG_PATH) && fs.existsSync(LEGACY_CONFIG_PATH)) {
        candidates.unshift(LEGACY_CONFIG_PATH);
    }

    for (const filePath of candidates) {
        try {
            if (fs.existsSync(filePath)) {
                const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
                return normalizeConfig(parsed, inDocker);
            }
        } catch (error) {
            console.warn(`[${PLUGIN_ID}] Failed to read ${filePath}, using defaults:`, error.message);
        }
    }

    return normalizeConfig({}, inDocker);
}

export function saveConfig(config, configPath = LOCAL_CONFIG_PATH) {
    const dir = path.dirname(configPath);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

/**
 * Strip sensitive proxy credentials before returning config to the frontend UI.
 */
export function toPublicConfig(config) {
    return {
        proxyUrl: maskProxyCredentials(config.proxyUrl),
        fallbackDirect: config.fallbackDirect,
        timeoutMs: config.timeoutMs,
        allowRemoteConfig: config.allowRemoteConfig,
        channels: config.channels.map((ch) => ({ ...ch })),
    };
}
