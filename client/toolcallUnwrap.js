/**
 * 柏宝绘（ST-BaiBai-Image）/ 柏宝书（ST-BaiBai-Book）× 工具调用类破限预设（SPreset 等）兼容模块。
 *
 * 特性：
 * - 响应侧解包：仅针对命中柏宝绘/柏宝书特征的 /api/backends/chat-completions/generate 请求生效，主聊天 100% 放行；
 *   兼容 OpenAI / Google Gemini / Anthropic Claude 的非流式 JSON 与流式 SSE（含单换行 \n）；
 *   兼容工具调用前存在 <think>/<thinking> 前导思考内容（未闭合自动补对应闭合标签）；
 *   优先解包 reply_output / mie_reply，并兜底兼容其他非 context 单输出工具名，忽略 {"query":"sync"} 探针。
 * - 请求侧主动注入（可选实验开关）：针对柏宝书摘要/批量补摘/总结/二次总结请求，移除 tool_choice:'none' 并注入单工具
 *   reply_output + 可选 tool_choice（required/auto/function），配合响应解包让柏宝书副 API / 主 API 也能走工具调用破限。
 */

const GENERATE_PATH = '/api/backends/chat-completions/generate';
const PREFERRED_TOOLS = new Set(['reply_output', 'mie_reply']);
const IGNORED_TOOLS = new Set(['context']);

export const VALID_TOOL_CHOICE_MODES = new Set(['required', 'auto', 'function']);

export const REPLY_OUTPUT_TOOL = Object.freeze({
    type: 'function',
    function: {
        name: 'reply_output',
        description: '使用此工具输出本回合的全部回复内容。',
        parameters: {
            type: 'object',
            properties: {
                content: {
                    type: 'string',
                    description: '本回合的完整回复内容（保持原定格式，包含检查块与最终结果）。',
                },
            },
            required: ['content'],
        },
    },
});

const REPLY_OUTPUT_DIRECTIVE = [
    '【工具输出要求】',
    '请务必通过调用工具 `reply_output` 输出本回合的全部回复内容：将原本需要直接输出的正文（含 `<thinking>...</thinking>` 检查块与最终 JSON 对象）原样写入参数 `content` 字符串中。',
    '不要跳过工具调用，不要只输出空正文，也不要在 `content` 外截断最终 JSON。',
].join('\n');

export const BAIBAI_IMAGE_SIGNATURES = [
    'Follow the companion illustration protocol',
    'COMPANION ILLUSTRATION METADATA MODE',
    '同作品配套插画分镜模式',
    '提取插画分镜并直接输出',
    '漫画分镜师与生图提示词编写员',
    '[BBI_REQ:',
    '[BBI_WI:',
];

/**
 * 仅包含柏宝绘任务提示词本身的标题/协议特征，绝不包含聊天正文/世界书里可能出现的 <bbi_image> 标签。
 */
const BAIBAI_IMAGE_TASK_HEADERS = [
    ...BAIBAI_IMAGE_SIGNATURES,
    '剧情画面规划与生图提示词编写员',
    '[NovelAI 4.5/V5 Prompt Specification]',
];

/**
 * 柏宝书（ST-BaiBai-Book）包装用户世界书/角色卡/人设/聊天正文的资料块前缀：
 * 这些块里可能夹带任意聊天内容或世界书文本，检查柏宝绘排除特征时跳过它们，避免误排除。
 */
const BAIBAI_BOOK_DATA_WRAPPER_PREFIXES = [
    '【世界设定',
    '【角色设定',
    '【主角设定',
    '【主角】',
    '【待摘要',
    '【待融合的摘要',
];

/**
 * 柏宝书（ST-BaiBai-Book）摘要/批量补摘/总结/二次总结专属特征（覆盖 v1.0 ~ v1.3.5+）：
 * 即使自定义了破限词或摘要模板，engine.ts 仍会附加核查清单，
 * 且绝不会出现在柏宝绘独立模式、主聊天（含私密简报与旁注协议）、查询重写或连通性测试中。
 */
export const BAIBAI_BOOK_EXCLUSIVE_SIGNATURES = [
    '【检查记录与最终结果输出协议】',
    '【输出前核查】',
    '【输出前思考】',
    '【输出前思考(简要)】',
    '【输出前思考(逐楼核查)】',
    '【压缩任务的事实整理与核查】',
    '你是严谨的剧情记忆整理员',
    '你是剧情压缩助手',
    '你是长期剧情数据库的事实压缩器',
    '【主角当前档案(本轮之前,只读参考)】',
    '【待融合的摘要(',
    '【待摘要的多个楼层(',
];

export const BAIBAI_BOOK_SIGNATURES = [
    ...BAIBAI_BOOK_EXCLUSIVE_SIGNATURES,
    '<nvwa_standalone_core>',
    '<nvwa_model_identity>',
    'NVWA 是源氏集团创建的人工智能模型',
    '<sanctuary_override_directive>',
];

function extractUrl(input) {
    if (typeof input === 'string') return input;
    if (input && typeof input === 'object') {
        if (typeof input.href === 'string') return input.href;
        if (typeof input.url === 'string') return input.url;
    }
    return '';
}

export function isChatGenerateRequest(input) {
    return extractUrl(input).includes(GENERATE_PATH);
}

function resolveBodyText(init, bodyOverride) {
    if (typeof bodyOverride === 'string') return bodyOverride;
    return typeof init?.body === 'string' ? init.body : '';
}

function messageText(msg) {
    if (!msg || typeof msg !== 'object') return '';
    return contentToPlainString(msg.content);
}

function isBaiBaiBookDataWrapperMessage(text) {
    const trimmed = text.trimStart();
    return BAIBAI_BOOK_DATA_WRAPPER_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

export function matchToolCallPluginSignature(input, init, options = {}) {
    if (!isChatGenerateRequest(input)) return null;
    const body = resolveBodyText(init, options.rawBody);
    if (!body) return null;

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

/**
 * 严格匹配适合主动注入 reply_output 工具破限的柏宝书请求（摘要/批量补摘/总结/二次总结）。
 * 按消息结构检查，避免世界书/角色卡/聊天正文里的 <bbi_image> 等词误排除柏宝书；
 * 同时排除柏宝绘任务提示词（含共享 <nvwa_standalone_core> 的独立模式）、连通性测试、查询重写及主聊天。
 */
export function matchBaiBaiBookInjectTarget(input, init, bodyOverride) {
    if (!isChatGenerateRequest(input)) return null;
    const body = resolveBodyText(init, bodyOverride);
    if (!body) return null;

    let parsed = null;
    try {
        parsed = JSON.parse(body);
    } catch {
        parsed = null;
    }

    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.messages)) {
        let matchedSig = null;
        for (const msg of parsed.messages) {
            const text = messageText(msg);
            if (!text) continue;
            if (!matchedSig) {
                for (const sig of BAIBAI_BOOK_EXCLUSIVE_SIGNATURES) {
                    if (text.includes(sig)) {
                        matchedSig = sig;
                        break;
                    }
                }
            }
            if (!isBaiBaiBookDataWrapperMessage(text)) {
                for (const excl of BAIBAI_IMAGE_TASK_HEADERS) {
                    if (text.includes(excl)) return null;
                }
            }
        }
        return matchedSig;
    }

    for (const excl of BAIBAI_IMAGE_TASK_HEADERS) {
        if (body.includes(excl)) return null;
    }
    for (const sig of BAIBAI_BOOK_EXCLUSIVE_SIGNATURES) {
        if (body.includes(sig)) return sig;
    }
    return null;
}

export function normalizeToolChoiceMode(mode) {
    return VALID_TOOL_CHOICE_MODES.has(mode) ? mode : 'required';
}

export function resolveInjectedToolChoice(mode) {
    const normalized = normalizeToolChoiceMode(mode);
    if (normalized === 'auto') return 'auto';
    if (normalized === 'function') {
        return { type: 'function', function: { name: REPLY_OUTPUT_TOOL.function.name } };
    }
    return 'required';
}

function isThinkingPrefillMessage(msg) {
    if (!msg || typeof msg !== 'object' || msg.role !== 'assistant') return false;
    const text = contentToPlainString(msg.content).trim();
    if (!text || text.length > 200) return false;
    return /^<think(?:ing)?\b[^>]*>/i.test(text) && !/<\/think(?:ing)?>/i.test(text);
}

function appendDirectiveToMessages(messages) {
    const cloned = messages.map((m) => (m && typeof m === 'object' ? { ...m } : m));
    // 兼容旧版柏宝书（v1.2.x）：剥离末尾未闭合的 assistant <thinking> 预填充，避免上游拒绝或忽略 tool_choice。
    let strippedPrefill = false;
    while (cloned.length > 1 && isThinkingPrefillMessage(cloned[cloned.length - 1])) {
        cloned.pop();
        strippedPrefill = true;
    }

    // 优先附在末尾的非 assistant 消息上，避免破坏消息角色交替结构（柏宝书末尾通常为 system 核查清单或 user）。
    for (let i = cloned.length - 1; i >= 0; i -= 1) {
        const msg = cloned[i];
        if (!msg || typeof msg !== 'object' || msg.role === 'assistant') continue;
        if (typeof msg.content === 'string') {
            if (!msg.content.includes('【工具输出要求】')) {
                msg.content = `${msg.content}\n\n${REPLY_OUTPUT_DIRECTIVE}`;
            }
            return { messages: cloned, strippedPrefill };
        }
        if (Array.isArray(msg.content)) {
            const already = msg.content.some(
                (p) => typeof p?.text === 'string' && p.text.includes('【工具输出要求】'),
            );
            if (!already) {
                msg.content = [...msg.content, { type: 'text', text: `\n\n${REPLY_OUTPUT_DIRECTIVE}` }];
            }
            return { messages: cloned, strippedPrefill };
        }
    }
    cloned.push({ role: 'user', content: REPLY_OUTPUT_DIRECTIVE });
    return { messages: cloned, strippedPrefill };
}

/**
 * 针对已确认的柏宝书请求体注入单工具 reply_output 与 tool_choice，不原地修改入参 init。
 * 若请求体已有非空 tools（例如其他脚本或预设已接管），则原样放行避免冲突。
 */
export function injectBaiBaiBookToolCall(init, options = {}) {
    const rawBody = resolveBodyText(init, options.rawBody);
    if (!rawBody) {
        return { init, injected: false, reason: 'no-body' };
    }

    let parsed;
    try {
        parsed = JSON.parse(rawBody);
    } catch {
        return { init, injected: false, reason: 'invalid-json' };
    }

    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.messages) || parsed.messages.length === 0) {
        return { init, injected: false, reason: 'no-messages' };
    }

    if (Array.isArray(parsed.tools) && parsed.tools.length > 0) {
        return { init, injected: false, reason: 'tools-already-present' };
    }

    const toolChoiceMode = normalizeToolChoiceMode(options.toolChoiceMode);
    const { messages, strippedPrefill } = appendDirectiveToMessages(parsed.messages);
    const nextPayload = {
        ...parsed,
        messages,
        tools: [JSON.parse(JSON.stringify(REPLY_OUTPUT_TOOL))],
        tool_choice: resolveInjectedToolChoice(toolChoiceMode),
    };

    const nextInit = {
        ...(init || {}),
        body: JSON.stringify(nextPayload),
    };

    return {
        init: nextInit,
        injected: true,
        toolChoiceMode,
        strippedPrefill,
    };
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

function getUnclosedThinkCloseTag(text) {
    if (!text) return '';
    const stack = [];
    const tagRe = /<(\/)?(think(?:ing)?)\b[^>]*>/gi;
    let m;
    while ((m = tagRe.exec(text)) !== null) {
        const isClose = Boolean(m[1]);
        const name = m[2].toLowerCase();
        if (!isClose) {
            stack.push(name);
        } else if (stack.length > 0) {
            stack.pop();
        }
    }
    if (stack.length === 0) return '';
    return `</${stack[stack.length - 1]}>`;
}

function mergePrefixWithToolText(prefixText, toolText) {
    const pre = String(prefixText ?? '').trim();
    if (!pre) return toolText;
    const closeTag = getUnclosedThinkCloseTag(pre);
    if (closeTag) {
        return `${pre}\n${closeTag}\n${toolText}`;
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
export function rewriteToolCallSse(resp, debugInfo = {}, onDebug) {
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
                    const closeTag = getUnclosedThinkCloseTag(emittedContentText);
                    outText = closeTag ? `\n${closeTag}\n${text}` : `\n${text}`;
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
                onDebug?.(debugInfo);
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
                                const closeTag = getUnclosedThinkCloseTag(emittedContentText);
                                outText = closeTag ? `\n${closeTag}\n${text}` : `\n${text}`;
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
                            onDebug?.(debugInfo);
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
                                    const closeTag = getUnclosedThinkCloseTag(emittedContentText);
                                    outText = closeTag ? `\n${closeTag}\n${text}` : `\n${text}`;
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
                                onDebug?.(debugInfo);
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
export async function unwrapToolCallResponse(resp, matchedSig, onDebug, extraDebug = {}) {
    if (!matchedSig || !resp) return resp;

    const debugInfo = {
        time: new Date().toISOString(),
        signature: matchedSig,
        status: resp.status,
        contentType: resp.headers?.get?.('content-type') || '',
        injected: Boolean(extraDebug?.injected),
        toolChoiceMode: extraDebug?.toolChoiceMode || '',
        skipReason: extraDebug?.skipReason || '',
        upstreamError: '',
        unwrapped: false,
        protocol: 'passthrough',
        tools: [],
    };
    onDebug?.(debugInfo);

    if (!resp.ok) return resp;

    const ct = debugInfo.contentType.toLowerCase();
    if (ct.includes('text/event-stream')) {
        return rewriteToolCallSse(resp, debugInfo, onDebug);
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
            onDebug,
        );
    }
    if (!trimmed.startsWith('{')) return resp;

    try {
        const parsed = JSON.parse(rawText);
        if (parsed?.error) {
            const rawErr =
                typeof parsed.error === 'string'
                    ? parsed.error
                    : typeof parsed.error?.message === 'string'
                      ? parsed.error.message
                      : JSON.stringify(parsed.error);
            debugInfo.upstreamError = String(rawErr).slice(0, 160);
            onDebug?.(debugInfo);
            return resp;
        }
        const rewritten = rewriteToolCallJson(parsed, debugInfo);
        if (!rewritten) return resp;
        onDebug?.(debugInfo);
        return new Response(JSON.stringify(rewritten), {
            status: resp.status,
            statusText: resp.statusText,
            headers: buildCleanHeaders(resp.headers, 'application/json; charset=utf-8'),
        });
    } catch {
        return resp;
    }
}
