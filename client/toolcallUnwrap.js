/**
 * 柏宝绘（ST-BaiBai-Image）/ 柏宝书（ST-BaiBai-Book）× 工具调用类破限预设（SPreset 等）响应解包模块。
 *
 * 特性：
 * - 仅针对命中柏宝绘/柏宝书特征的 /api/backends/chat-completions/generate 请求生效，主聊天 100% 放行；
 * - 兼容 OpenAI / Google Gemini / Anthropic Claude 的非流式 JSON 与流式 SSE（含单换行 \n）；
 * - 兼容工具调用前存在 <think> 前导思考内容（未闭合自动补 </think>）；
 * - 优先解包 reply_output / mie_reply，并兜底兼容其他非 context 单输出工具名，忽略 {"query":"sync"} 探针。
 */

const GENERATE_PATH = '/api/backends/chat-completions/generate';
const PREFERRED_TOOLS = new Set(['reply_output', 'mie_reply']);
const IGNORED_TOOLS = new Set(['context']);

export const BAIBAI_IMAGE_SIGNATURES = [
    'Follow the companion illustration protocol',
    'COMPANION ILLUSTRATION METADATA MODE',
    '同作品配套插画分镜模式',
    '提取插画分镜并直接输出',
    '漫画分镜师与生图提示词编写员',
    '[BBI_REQ:',
    '[BBI_WI:',
];

export const BAIBAI_BOOK_SIGNATURES = [
    '<nvwa_standalone_core>',
    '<nvwa_model_identity>',
    'NVWA 是源氏集团创建的人工智能模型',
];

function extractUrl(input) {
    if (typeof input === 'string') return input;
    if (input && typeof input === 'object') {
        if (typeof input.href === 'string') return input.href;
        if (typeof input.url === 'string') return input.url;
    }
    return '';
}

export function matchToolCallPluginSignature(input, init, options = {}) {
    if (!extractUrl(input).includes(GENERATE_PATH)) return null;
    const body = init?.body;
    if (typeof body !== 'string' || !body) return null;

    const includeImage = options.includeBaiBaiImage !== false;
    const includeBook = options.includeBaiBaiBook !== false;

    if (includeImage) {
        for (const sig of BAIBAI_IMAGE_SIGNATURES) {
            if (body.includes(sig)) return sig;
        }
    }
    if (includeBook) {
        for (const sig of BAIBAI_BOOK_SIGNATURES) {
            if (body.includes(sig)) return sig;
        }
    }
    return null;
}

function isUnwrappableToolName(name) {
    if (typeof name !== 'string' || !name.trim()) return false;
    return !IGNORED_TOOLS.has(name.trim());
}

function pickTargetTools(items) {
    const valid = items.filter((item) => isUnwrappableToolName(item.name));
    if (valid.length === 0) return [];
    const preferred = valid.filter((item) => PREFERRED_TOOLS.has(item.name));
    return preferred.length > 0 ? preferred : valid;
}

function unescapeJsonStr(s) {
    return s.replace(/\\([nrt"\\/]|u[0-9a-fA-F]{4})/g, (_, esc) => {
        switch (esc) {
            case 'n':
                return '\n';
            case 'r':
                return '\r';
            case 't':
                return '\t';
            case '"':
                return '"';
            case '\\':
                return '\\';
            case '/':
                return '/';
            default:
                return esc.startsWith('u') ? String.fromCharCode(parseInt(esc.slice(1), 16)) : esc;
        }
    });
}

function parsePartialArgs(raw) {
    const res = {};
    const keyRegex = /"([a-zA-Z0-9_]+)"\s*:\s*"((?:\\.|[^"\\])*)/g;
    let m;
    while ((m = keyRegex.exec(raw)) !== null) {
        res[m[1]] = unescapeJsonStr(m[2]);
    }
    return res;
}

export function extractTextFromToolArgs(rawArgs) {
    let args = rawArgs;
    if (typeof args === 'string') {
        const trimmed = args.trim();
        if (!trimmed) return '';
        try {
            args = JSON.parse(trimmed);
        } catch {
            args = parsePartialArgs(trimmed);
        }
    }
    if (typeof args === 'string') return args;
    if (!args || typeof args !== 'object') return '';

    const toStr = (val) => {
        if (val === null || val === undefined) return '';
        if (typeof val === 'string') return val;
        try {
            return JSON.stringify(val);
        } catch {
            return String(val);
        }
    };

    const keys = Object.keys(args);
    if (keys.length === 1 && 'content' in args) {
        return toStr(args.content);
    }
    if (typeof args.content === 'string' && args.content.trim()) {
        return args.content;
    }

    if (keys.length === 1 && keys[0] === 'query' && toStr(args.query).trim() === 'sync') {
        return '';
    }

    const parts = [];
    for (const k of keys) {
        const v = toStr(args[k]).trim();
        if (v) parts.push(v);
    }
    return parts.join('\n\n');
}

function contentToPlainString(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content
            .map((p) => (typeof p === 'string' ? p : p && typeof p.text === 'string' ? p.text : ''))
            .join('');
    }
    return '';
}

function hasUnclosedThinkTag(text) {
    if (!text) return false;
    const opens = (text.match(/<think(?:ing)?\b[^>]*>/gi) || []).length;
    const closes = (text.match(/<\/think(?:ing)?>/gi) || []).length;
    return opens > closes;
}

function mergePrefixWithToolText(prefixText, toolText) {
    const pre = String(prefixText ?? '').trim();
    if (!pre) return toolText;
    if (hasUnclosedThinkTag(pre)) {
        return `${pre}\n</think>\n${toolText}`;
    }
    return `${pre}\n${toolText}`;
}

function buildCleanHeaders(origHeaders, contentType) {
    const headers = new Headers(origHeaders);
    headers.delete('content-length');
    headers.delete('content-encoding');
    headers.delete('transfer-encoding');
    if (contentType) headers.set('content-type', contentType);
    return headers;
}

/**
 * Unwrap non-streaming JSON tool call responses (OpenAI / Gemini / Claude).
 */
export function rewriteToolCallJson(data, debugInfo = {}) {
    if (!data || typeof data !== 'object') return null;

    // 1. OpenAI compatible: choices[0].message.tool_calls
    const choice = Array.isArray(data.choices) ? data.choices[0] : null;
    const msg = choice?.message;
    if (msg && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        const candidates = pickTargetTools(
            msg.tool_calls.map((tc) => ({ name: tc?.function?.name, rawArgs: tc?.function?.arguments })),
        );
        if (candidates.length > 0) {
            const text = candidates.map((c) => extractTextFromToolArgs(c.rawArgs)).filter(Boolean).join('\n\n');
            if (text) {
                const next = JSON.parse(JSON.stringify(data));
                const existing = contentToPlainString(next.choices[0].message.content);
                next.choices[0].message.content = mergePrefixWithToolText(existing, text);
                delete next.choices[0].message.tool_calls;
                if (next.choices[0].finish_reason === 'tool_calls') {
                    next.choices[0].finish_reason = 'stop';
                }
                debugInfo.unwrapped = true;
                debugInfo.protocol = 'openai-json';
                debugInfo.tools = candidates.map((c) => c.name);
                return next;
            }
        }
    }

    // 2. Google Gemini native: candidates[0].content.parts[].functionCall
    const cand = Array.isArray(data.candidates) ? data.candidates[0] : null;
    const parts = cand?.content?.parts;
    if (Array.isArray(parts)) {
        const candidates = pickTargetTools(
            parts
                .filter((p) => p?.functionCall)
                .map((p) => ({ name: p.functionCall.name, rawArgs: p.functionCall.args })),
        );
        if (candidates.length > 0) {
            const text = candidates.map((c) => extractTextFromToolArgs(c.rawArgs)).filter(Boolean).join('\n\n');
            if (text) {
                const matchedNames = new Set(candidates.map((c) => c.name));
                const next = JSON.parse(JSON.stringify(data));
                const kept = next.candidates[0].content.parts.filter(
                    (p) => !matchedNames.has(p?.functionCall?.name),
                );
                kept.push({ text });
                next.candidates[0].content.parts = kept;
                debugInfo.unwrapped = true;
                debugInfo.protocol = 'gemini-json';
                debugInfo.tools = candidates.map((c) => c.name);
                return next;
            }
        }
    }

    // 3. Anthropic Claude native: content[].type === 'tool_use'
    if (Array.isArray(data.content)) {
        const candidates = pickTargetTools(
            data.content
                .filter((b) => b?.type === 'tool_use')
                .map((b) => ({ name: b.name, rawArgs: b.input })),
        );
        if (candidates.length > 0) {
            const text = candidates.map((c) => extractTextFromToolArgs(c.rawArgs)).filter(Boolean).join('\n\n');
            if (text) {
                const matchedNames = new Set(candidates.map((c) => c.name));
                const next = JSON.parse(JSON.stringify(data));
                next.content = next.content.filter(
                    (b) => !(b?.type === 'tool_use' && matchedNames.has(b.name)),
                );
                next.content.push({ type: 'text', text });
                if (next.stop_reason === 'tool_use') next.stop_reason = 'end_turn';
                debugInfo.unwrapped = true;
                debugInfo.protocol = 'claude-json';
                debugInfo.tools = candidates.map((c) => c.name);
                return next;
            }
        }
    }

    return null;
}

/**
 * Unwrap streaming SSE tool call responses (OpenAI / Gemini / Claude, supports both \n and \n\n).
 */
export function rewriteToolCallSse(resp, debugInfo = {}) {
    if (!resp.body || typeof resp.body.getReader !== 'function') return resp;

    const decoder = new TextDecoder();
    const encoder = new TextEncoder();

    const stream = new ReadableStream({
        async start(controller) {
            const reader = resp.body.getReader();
            let lineBuf = '';
            let currentEventName = '';
            let emittedContentText = '';
            const lastMeta = { id: 'chatcmpl-stip-unwrap', created: Math.floor(Date.now() / 1000), model: '' };

            const oaiTools = new Map();
            let oaiToolSeq = 0;
            let oaiEmitted = false;

            const claudeTools = new Map();
            let claudeSwapped = false;

            const emit = (str) => controller.enqueue(encoder.encode(str));

            const flushOaiTools = () => {
                if (oaiEmitted || oaiTools.size === 0) return false;
                const ordered = [...oaiTools.values()].sort((a, b) => a.order - b.order);
                const candidates = pickTargetTools(ordered.map((v) => ({ name: v.name, rawArgs: v.args })));
                if (candidates.length === 0) return false;

                const text = candidates.map((c) => extractTextFromToolArgs(c.rawArgs)).filter(Boolean).join('\n\n');
                if (!text) return false;

                oaiEmitted = true;
                let outText = text;
                if (emittedContentText.trim()) {
                    outText = hasUnclosedThinkTag(emittedContentText) ? `\n</think>\n${text}` : `\n${text}`;
                }
                emittedContentText += outText;

                const contentChunk = {
                    id: lastMeta.id,
                    object: 'chat.completion.chunk',
                    created: lastMeta.created,
                    model: lastMeta.model,
                    choices: [{ index: 0, delta: { role: 'assistant', content: outText }, finish_reason: null }],
                };
                const stopChunk = {
                    id: lastMeta.id,
                    object: 'chat.completion.chunk',
                    created: lastMeta.created,
                    model: lastMeta.model,
                    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                };
                emit(`data: ${JSON.stringify(contentChunk)}\n\n`);
                emit(`data: ${JSON.stringify(stopChunk)}\n\n`);

                debugInfo.unwrapped = true;
                debugInfo.protocol = 'openai-sse';
                debugInfo.tools = candidates.map((c) => c.name);
                return true;
            };

            const handleDataPayload = (payload, eventName) => {
                if (!payload) return;
                if (payload === '[DONE]') {
                    flushOaiTools();
                    emit('data: [DONE]\n\n');
                    return;
                }

                let parsed;
                try {
                    parsed = JSON.parse(payload);
                } catch {
                    emit(`${eventName ? `event: ${eventName}\n` : ''}data: ${payload}\n\n`);
                    return;
                }

                // Branch 1: Claude SSE
                const evType = parsed?.type || eventName;
                if (
                    evType === 'content_block_start' ||
                    evType === 'content_block_delta' ||
                    evType === 'content_block_stop' ||
                    evType === 'message_delta'
                ) {
                    if (
                        evType === 'content_block_start' &&
                        parsed?.content_block?.type === 'tool_use' &&
                        isUnwrappableToolName(parsed.content_block.name)
                    ) {
                        claudeTools.set(parsed.index ?? 0, { name: parsed.content_block.name, partial: '' });
                        return;
                    }
                    if (
                        evType === 'content_block_delta' &&
                        claudeTools.has(parsed?.index ?? 0) &&
                        parsed?.delta?.type === 'input_json_delta'
                    ) {
                        claudeTools.get(parsed.index ?? 0).partial += String(parsed.delta.partial_json ?? '');
                        return;
                    }
                    if (evType === 'content_block_stop' && claudeTools.has(parsed?.index ?? 0)) {
                        const entry = claudeTools.get(parsed.index ?? 0);
                        claudeTools.delete(parsed.index ?? 0);
                        const text = extractTextFromToolArgs(entry.partial);
                        if (text) {
                            claudeSwapped = true;
                            let outText = text;
                            if (emittedContentText.trim()) {
                                outText = hasUnclosedThinkTag(emittedContentText)
                                    ? `\n</think>\n${text}`
                                    : `\n${text}`;
                            }
                            emittedContentText += outText;
                            const idx = parsed.index ?? 0;
                            emit(
                                `event: content_block_start\ndata: ${JSON.stringify({
                                    type: 'content_block_start',
                                    index: idx,
                                    content_block: { type: 'text', text: '' },
                                })}\n\n`,
                            );
                            emit(
                                `event: content_block_delta\ndata: ${JSON.stringify({
                                    type: 'content_block_delta',
                                    index: idx,
                                    delta: { type: 'text_delta', text: outText },
                                })}\n\n`,
                            );
                            emit(
                                `event: content_block_stop\ndata: ${JSON.stringify({
                                    type: 'content_block_stop',
                                    index: idx,
                                })}\n\n`,
                            );
                            debugInfo.unwrapped = true;
                            debugInfo.protocol = 'claude-sse';
                            debugInfo.tools = [...(debugInfo.tools || []), entry.name];
                        }
                        return;
                    }
                    if (
                        evType === 'content_block_delta' &&
                        parsed?.delta?.type === 'text_delta' &&
                        typeof parsed.delta.text === 'string'
                    ) {
                        emittedContentText += parsed.delta.text;
                    }
                    if (evType === 'message_delta' && parsed?.delta?.stop_reason === 'tool_use' && claudeSwapped) {
                        const next = { ...parsed, delta: { ...parsed.delta, stop_reason: 'end_turn' } };
                        emit(`${eventName ? `event: ${eventName}\n` : ''}data: ${JSON.stringify(next)}\n\n`);
                        return;
                    }
                }

                // Branch 2: Gemini SSE
                if (Array.isArray(parsed?.candidates)) {
                    const parts = parsed.candidates[0]?.content?.parts;
                    if (Array.isArray(parts)) {
                        for (const p of parts) {
                            if (typeof p?.text === 'string' && !p.thought) emittedContentText += p.text;
                        }
                        const candidates = pickTargetTools(
                            parts
                                .filter((p) => p?.functionCall)
                                .map((p) => ({ name: p.functionCall.name, rawArgs: p.functionCall.args })),
                        );
                        if (candidates.length > 0) {
                            const text = candidates
                                .map((c) => extractTextFromToolArgs(c.rawArgs))
                                .filter(Boolean)
                                .join('\n\n');
                            if (text) {
                                let outText = text;
                                if (emittedContentText.trim()) {
                                    outText = hasUnclosedThinkTag(emittedContentText)
                                        ? `\n</think>\n${text}`
                                        : `\n${text}`;
                                }
                                emittedContentText += outText;
                                const matchedNames = new Set(candidates.map((c) => c.name));
                                const next = JSON.parse(JSON.stringify(parsed));
                                next.candidates[0].content.parts = next.candidates[0].content.parts.filter(
                                    (p) => !matchedNames.has(p?.functionCall?.name),
                                );
                                next.candidates[0].content.parts.push({ text: outText });
                                emit(`data: ${JSON.stringify(next)}\n\n`);
                                debugInfo.unwrapped = true;
                                debugInfo.protocol = 'gemini-sse';
                                debugInfo.tools = candidates.map((c) => c.name);
                                return;
                            }
                        }
                    }
                    emit(`data: ${payload}\n\n`);
                    return;
                }

                // Branch 3: OpenAI SSE
                if (Array.isArray(parsed?.choices) && parsed.choices.length > 0) {
                    if (parsed.id) lastMeta.id = parsed.id;
                    if (parsed.created) lastMeta.created = parsed.created;
                    if (parsed.model) lastMeta.model = parsed.model;

                    const choice = parsed.choices[0];
                    const delta = choice?.delta ?? choice?.message;
                    if (typeof delta?.content === 'string') emittedContentText += delta.content;

                    if (Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0) {
                        let touchedUnwrappable = false;
                        for (const tc of delta.tool_calls) {
                            const slotKey =
                                typeof tc?.index === 'number'
                                    ? `idx:${tc.index}`
                                    : tc?.id
                                      ? `id:${tc.id}`
                                      : 'idx:0';
                            if (!oaiTools.has(slotKey)) {
                                oaiTools.set(slotKey, { order: oaiToolSeq++, name: '', args: '' });
                            }
                            const slot = oaiTools.get(slotKey);
                            if (tc?.function?.name) slot.name = tc.function.name;
                            if (typeof tc?.function?.arguments === 'string') slot.args += tc.function.arguments;
                            if (!slot.name || isUnwrappableToolName(slot.name)) touchedUnwrappable = true;
                        }
                        if (touchedUnwrappable) {
                            const cleanedDelta = { ...delta };
                            delete cleanedDelta.tool_calls;
                            const hasOtherDelta = Object.keys(cleanedDelta).some(
                                (k) =>
                                    cleanedDelta[k] !== null &&
                                    cleanedDelta[k] !== undefined &&
                                    cleanedDelta[k] !== '',
                            );
                            if (hasOtherDelta) {
                                const next = {
                                    ...parsed,
                                    choices: [{ ...choice, delta: cleanedDelta, finish_reason: null }],
                                };
                                emit(`data: ${JSON.stringify(next)}\n\n`);
                            }
                            if (choice.finish_reason) {
                                if (flushOaiTools() && parsed.usage) {
                                    emit(`data: ${JSON.stringify({ ...parsed, choices: [] })}\n\n`);
                                }
                            }
                            return;
                        }
                    }

                    if (choice?.finish_reason && oaiTools.size > 0 && !oaiEmitted) {
                        if (flushOaiTools()) {
                            if (parsed.usage) {
                                emit(`data: ${JSON.stringify({ ...parsed, choices: [] })}\n\n`);
                            }
                            return;
                        }
                    }
                }

                emit(`${eventName ? `event: ${eventName}\n` : ''}data: ${payload}\n\n`);
            };

            const processLine = (rawLine) => {
                const line = rawLine.replace(/\r$/, '');
                if (!line.trim()) {
                    currentEventName = '';
                    return;
                }
                if (line.startsWith(':')) {
                    emit(`${line}\n`);
                    return;
                }
                if (line.startsWith('event:')) {
                    currentEventName = line.slice(6).trim();
                    return;
                }
                if (line.startsWith('data:')) {
                    const payload = line.slice(5).trim();
                    handleDataPayload(payload, currentEventName);
                    currentEventName = '';
                    return;
                }
                emit(`${line}\n`);
            };

            try {
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    lineBuf += decoder.decode(value, { stream: true });
                    const lines = lineBuf.split('\n');
                    lineBuf = lines.pop() ?? '';
                    for (const line of lines) processLine(line);
                }
                lineBuf += decoder.decode();
                if (lineBuf) processLine(lineBuf);
                flushOaiTools();
                controller.close();
            } catch (err) {
                controller.error(err);
            }
        },
    });

    return new Response(stream, {
        status: resp.status,
        statusText: resp.statusText,
        headers: buildCleanHeaders(resp.headers, 'text/event-stream; charset=utf-8'),
    });
}

/**
 * Unwrap a matched Response (streaming SSE or JSON) if it contains tool-call outputs.
 */
export async function unwrapToolCallResponse(resp, matchedSig, onDebug) {
    if (!matchedSig || !resp?.ok) return resp;

    const debugInfo = {
        time: new Date().toISOString(),
        signature: matchedSig,
        status: resp.status,
        contentType: resp.headers?.get?.('content-type') || '',
        unwrapped: false,
        protocol: 'passthrough',
        tools: [],
    };
    onDebug?.(debugInfo);

    const ct = debugInfo.contentType.toLowerCase();
    if (ct.includes('text/event-stream')) {
        return rewriteToolCallSse(resp, debugInfo);
    }

    const cloned = resp.clone();
    const rawText = await cloned.text();
    const trimmed = rawText.trimStart();
    if (trimmed.startsWith('data:') || trimmed.startsWith('event:')) {
        return rewriteToolCallSse(
            new Response(rawText, {
                status: resp.status,
                statusText: resp.statusText,
                headers: resp.headers,
            }),
            debugInfo,
        );
    }
    if (!trimmed.startsWith('{')) return resp;

    try {
        const parsed = JSON.parse(rawText);
        const rewritten = rewriteToolCallJson(parsed, debugInfo);
        if (!rewritten) return resp;
        return new Response(JSON.stringify(rewritten), {
            status: resp.status,
            statusText: resp.statusText,
            headers: buildCleanHeaders(resp.headers, 'application/json; charset=utf-8'),
        });
    } catch {
        return resp;
    }
}
