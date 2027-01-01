export type UnifiedAiFetchResponse = {
  ok: boolean;
  status: number;
  text(): Promise<string>;
};

export type UnifiedAiFetchImpl = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  }
) => Promise<UnifiedAiFetchResponse>;

export interface AiProviderPreset {
  id: AiProviderId;
  name: string;
  protocol: 'openai' | 'gemini';
  defaultBaseUrl: string;
  defaultChatModel: string;
  defaultVisionModel: string;
  supportsVision: boolean;
  requiresApiKey: boolean;
  domesticDirect: boolean;
  hint: string;
}

export const AI_PROVIDER_PRESETS: Record<AiProviderId, AiProviderPreset> = {
  zhipu: {
    id: 'zhipu',
    name: '智谱清言 BigModel（免费首选）',
    protocol: 'openai',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultChatModel: 'glm-4-flash',
    defaultVisionModel: 'glm-4v-flash',
    supportsVision: true,
    requiresApiKey: true,
    domesticDirect: true,
    hint: '国内直连免代理，注册即享 glm-4-flash / glm-4v-flash 免费额度（支持问答+识课表）',
  },
  dashscope: {
    id: 'dashscope',
    name: '阿里云百炼 / 通义千问',
    protocol: 'openai',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultChatModel: 'qwen-plus',
    defaultVisionModel: 'qwen-vl-plus',
    supportsVision: true,
    requiresApiKey: true,
    domesticDirect: true,
    hint: '国内直连，新用户赠百万 Token，qwen-vl-plus 中文课表表格识别极准',
  },
  siliconflow: {
    id: 'siliconflow',
    name: '硅基流动 SiliconFlow',
    protocol: 'openai',
    defaultBaseUrl: 'https://api.siliconflow.cn/v1',
    defaultChatModel: 'Qwen/Qwen2.5-7B-Instruct',
    defaultVisionModel: 'Qwen/Qwen2.5-VL-72B-Instruct',
    supportsVision: true,
    requiresApiKey: true,
    domesticDirect: true,
    hint: '国内直连，内置多款免费 Qwen / GLM 模型池',
  },
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek 官方（纯问答）',
    protocol: 'openai',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultChatModel: 'deepseek-chat',
    defaultVisionModel: '',
    supportsVision: false,
    requiresApiKey: true,
    domesticDirect: true,
    hint: '国内直连，中文问答与排错极强（暂不支持视觉识图）',
  },
  ollama: {
    id: 'ollama',
    name: '本机 Ollama（0 Key 离线）',
    protocol: 'openai',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    defaultChatModel: 'qwen2.5:7b',
    defaultVisionModel: 'qwen2.5vl:7b',
    supportsVision: true,
    requiresApiKey: false,
    domesticDirect: true,
    hint: '纯本机运行，0 Key 0 费用 0 联网（需本机已启动 Ollama 服务）',
  },
  custom: {
    id: 'custom',
    name: '自定义 OpenAI 兼容接口',
    protocol: 'openai',
    defaultBaseUrl: '',
    defaultChatModel: 'gpt-4o-mini',
    defaultVisionModel: 'gpt-4o-mini',
    supportsVision: true,
    requiresApiKey: true,
    domesticDirect: true,
    hint: '支持任意兼容 /chat/completions 协议的中转或自建服务',
  },
  gemini: {
    id: 'gemini',
    name: 'Google Gemini（兼容旧配置）',
    protocol: 'gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultChatModel: 'gemini-2.5-flash',
    defaultVisionModel: 'gemini-2.5-flash',
    supportsVision: true,
    requiresApiKey: true,
    domesticDirect: false,
    hint: '向后兼容 v7.0 Gemini Key（需可访问 generativelanguage.googleapis.com）',
  },
};

export const AI_PROVIDER_LIST: AiProviderPreset[] = [
  AI_PROVIDER_PRESETS.zhipu,
  AI_PROVIDER_PRESETS.dashscope,
  AI_PROVIDER_PRESETS.siliconflow,
  AI_PROVIDER_PRESETS.deepseek,
  AI_PROVIDER_PRESETS.ollama,
  AI_PROVIDER_PRESETS.custom,
  AI_PROVIDER_PRESETS.gemini,
];

export function normalizeAiProviderId(raw?: string | null): AiProviderId | null {
  const key = String(raw || '').trim().toLowerCase();
  if (
    key === 'zhipu' ||
    key === 'dashscope' ||
    key === 'siliconflow' ||
    key === 'deepseek' ||
    key === 'ollama' ||
    key === 'custom' ||
    key === 'gemini'
  ) {
    return key;
  }
  return null;
}

export interface EffectiveAiRuntimeConfig {
  provider: AiProviderId;
  preset: AiProviderPreset;
  protocol: 'openai' | 'gemini';
  baseUrl: string;
  apiKey: string;
  apiKeySource: 'config' | 'env' | 'none';
  chatModel: string;
  visionModel: string;
  readyForChat: boolean;
  readyForVision: boolean;
}

function readProviderEnvKey(provider: AiProviderId, env: NodeJS.ProcessEnv): string {
  switch (provider) {
    case 'zhipu':
      return String(env.ZHIPU_API_KEY || '').trim();
    case 'dashscope':
      return String(env.DASHSCOPE_API_KEY || '').trim();
    case 'siliconflow':
      return String(env.SILICONFLOW_API_KEY || '').trim();
    case 'deepseek':
      return String(env.DEEPSEEK_API_KEY || '').trim();
    case 'gemini':
      return String(env.GEMINI_API_KEY || '').trim();
    case 'custom':
      return String(env.OPENAI_API_KEY || '').trim();
    case 'ollama':
      return '';
  }
}

export function resolveEffectiveAiConfig(
  aiCfg?: AiConfig | null,
  env: NodeJS.ProcessEnv = process.env
): EffectiveAiRuntimeConfig {
  const cfg = aiCfg || {};
  const explicitProvider = normalizeAiProviderId(cfg.provider);
  const legacyGeminiKey = String(cfg.geminiApiKey || '').trim();
  const configApiKey = String(cfg.apiKey || '').trim();

  let provider: AiProviderId;
  if (explicitProvider) {
    provider = explicitProvider;
  } else if (configApiKey) {
    provider = 'zhipu';
  } else if (legacyGeminiKey || String(env.GEMINI_API_KEY || '').trim()) {
    provider = 'gemini';
  } else {
    provider = 'zhipu';
  }

  const preset = AI_PROVIDER_PRESETS[provider];
  const baseUrl = String(cfg.baseUrl || preset.defaultBaseUrl || '')
    .trim()
    .replace(/\/+$/, '');

  let apiKey = '';
  let apiKeySource: 'config' | 'env' | 'none' = 'none';
  if (provider === 'gemini') {
    if (configApiKey) {
      apiKey = configApiKey;
      apiKeySource = 'config';
    } else if (legacyGeminiKey) {
      apiKey = legacyGeminiKey;
      apiKeySource = 'config';
    } else {
      const envKey = readProviderEnvKey('gemini', env);
      if (envKey) {
        apiKey = envKey;
        apiKeySource = 'env';
      }
    }
  } else {
    if (configApiKey) {
      apiKey = configApiKey;
      apiKeySource = 'config';
    } else {
      const envKey = readProviderEnvKey(provider, env);
      if (envKey) {
        apiKey = envKey;
        apiKeySource = 'env';
      }
    }
  }

  const chatModel =
    String(
      cfg.chatModel ||
        (provider === 'gemini' ? cfg.geminiModel : '') ||
        preset.defaultChatModel ||
        ''
    ).trim();

  const visionModel =
    String(
      cfg.visionModel ||
        (provider === 'gemini' ? cfg.geminiModel : '') ||
        preset.defaultVisionModel ||
        ''
    ).trim();

  const hasValidBaseUrl = /^https?:\/\/.+/i.test(baseUrl);
  const hasAuth = !preset.requiresApiKey || Boolean(apiKey);
  // Ollama 只有在用户显式选择 provider='ollama' 时才视为就绪，避免未配置时误连 127.0.0.1:11434
  const ollamaExplicit = provider !== 'ollama' || explicitProvider === 'ollama';

  const readyForChat = Boolean(hasValidBaseUrl && hasAuth && ollamaExplicit && chatModel);
  const readyForVision = Boolean(
    hasValidBaseUrl && hasAuth && ollamaExplicit && preset.supportsVision && visionModel
  );

  return {
    provider,
    preset,
    protocol: preset.protocol,
    baseUrl,
    apiKey,
    apiKeySource,
    chatModel,
    visionModel,
    readyForChat,
    readyForVision,
  };
}

export interface UnifiedAiCallRequest {
  aiConfig?: AiConfig | null;
  systemPrompt?: string;
  userPrompt: string;
  image?: {
    mimeType: string;
    base64: string;
  };
  temperature?: number;
  maxTokens?: number;
  expectJson?: boolean;
  timeoutMs?: number;
  fetchImpl?: UnifiedAiFetchImpl;
}

export interface UnifiedAiCallResult {
  ok: boolean;
  text: string;
  provider: AiProviderId;
  model: string;
  errorMessage?: string;
  statusCode?: number;
}

function buildOpenAiChatUrl(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(clean)) {
    return clean;
  }
  return `${clean}/chat/completions`;
}

function extractErrorSnippet(rawText: string, status: number): string {
  let errHint = `HTTP ${status}`;
  try {
    const parsed = JSON.parse(rawText);
    const msg = parsed?.error?.message || parsed?.message || parsed?.msg;
    if (msg) {
      errHint = `${errHint}: ${String(msg).slice(0, 140)}`;
    }
  } catch {
    // 忽略非 JSON 错误体
  }
  return errHint;
}

export async function callUnifiedAi(req: UnifiedAiCallRequest): Promise<UnifiedAiCallResult> {
  const resolved = resolveEffectiveAiConfig(req.aiConfig);
  const isVision = Boolean(req.image);
  const model = isVision ? resolved.visionModel : resolved.chatModel;

  if (isVision && !resolved.preset.supportsVision) {
    return {
      ok: false,
      text: '',
      provider: resolved.provider,
      model: model || resolved.chatModel,
      errorMessage: `当前所选厂商「${resolved.preset.name}」暂不支持视觉识图，请在设置中切换为智谱清言（免费 glm-4v-flash）或阿里云百炼（qwen-vl-plus）`,
    };
  }

  if (!resolved.baseUrl || !/^https?:\/\/.+/i.test(resolved.baseUrl)) {
    return {
      ok: false,
      text: '',
      provider: resolved.provider,
      model,
      errorMessage: 'AI 接口地址无效，请在「设置 -> AI 助手与识课表」中检查 Base URL',
    };
  }

  if (resolved.preset.requiresApiKey && !resolved.apiKey) {
    return {
      ok: false,
      text: '',
      provider: resolved.provider,
      model,
      errorMessage: `尚未配置 ${resolved.preset.name} 的 API Key，请先在「设置 -> AI 助手与识课表」中填写（推荐使用国内免代理的免费智谱清言 glm-4-flash / glm-4v-flash）`,
    };
  }

  if (!model) {
    return {
      ok: false,
      text: '',
      provider: resolved.provider,
      model: '',
      errorMessage: `尚未配置${isVision ? '视觉' : '对话'}模型名称`,
    };
  }

  const fetchFn: UnifiedAiFetchImpl =
    req.fetchImpl || ((url, init) => (globalThis as any).fetch(url, init));
  const timeoutMs = Math.max(5000, Math.min(60000, req.timeoutMs || 35000));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref();

  try {
    if (resolved.protocol === 'gemini') {
      const endpoint = `${resolved.baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
      const parts: Array<Record<string, any>> = [];
      const fullText = req.systemPrompt
        ? `${req.systemPrompt}\n\n${req.userPrompt}`
        : req.userPrompt;
      parts.push({ text: fullText });
      if (req.image) {
        parts.push({
          inline_data: {
            mime_type: req.image.mimeType,
            data: req.image.base64,
          },
        });
      }
      const payload: Record<string, any> = {
        contents: [{ role: 'user', parts }],
        generationConfig: {
          temperature: req.temperature ?? 0.2,
          ...(req.maxTokens ? { maxOutputTokens: req.maxTokens } : {}),
          ...(req.expectJson ? { responseMimeType: 'application/json' } : {}),
        },
      };

      const resp = await fetchFn(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': resolved.apiKey,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const raw = await resp.text();
      if (!resp.ok) {
        return {
          ok: false,
          text: '',
          provider: resolved.provider,
          model,
          statusCode: resp.status,
          errorMessage: `Gemini 接口调用失败（${extractErrorSnippet(raw, resp.status)}），请确认 Key 有效且当前网络可达`,
        };
      }
      let outText = raw;
      try {
        const parsed = JSON.parse(raw);
        const outParts = parsed?.candidates?.[0]?.content?.parts;
        if (Array.isArray(outParts)) {
          const joined = outParts
            .map((p: any) => (typeof p?.text === 'string' ? p.text : ''))
            .filter(Boolean)
            .join('\n');
          if (joined) outText = joined;
        }
      } catch {
        // 保留原文
      }
      return {
        ok: true,
        text: outText.trim(),
        provider: resolved.provider,
        model,
        statusCode: resp.status,
      };
    }

    // OpenAI 兼容协议（智谱清言 / 阿里云百炼 / 硅基流动 / DeepSeek / Ollama / 自定义）
    const endpoint = buildOpenAiChatUrl(resolved.baseUrl);
    const messages: Array<Record<string, any>> = [];
    if (req.systemPrompt && req.systemPrompt.trim()) {
      messages.push({ role: 'system', content: req.systemPrompt.trim() });
    }
    if (req.image) {
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: req.userPrompt },
          {
            type: 'image_url',
            image_url: {
              url: `data:${req.image.mimeType};base64,${req.image.base64}`,
            },
          },
        ],
      });
    } else {
      messages.push({ role: 'user', content: req.userPrompt });
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (resolved.apiKey) {
      headers.Authorization = `Bearer ${resolved.apiKey}`;
    }

    const payload: Record<string, any> = {
      model,
      messages,
      temperature: req.temperature ?? 0.2,
      ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
    };

    const resp = await fetchFn(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const raw = await resp.text();
    if (!resp.ok) {
      return {
        ok: false,
        text: '',
        provider: resolved.provider,
        model,
        statusCode: resp.status,
        errorMessage: `${resolved.preset.name} 接口调用失败（${extractErrorSnippet(raw, resp.status)}）`,
      };
    }

    let outText = raw;
    try {
      const parsed = JSON.parse(raw);
      const choiceContent = parsed?.choices?.[0]?.message?.content;
      if (typeof choiceContent === 'string') {
        outText = choiceContent;
      } else if (Array.isArray(choiceContent)) {
        outText = choiceContent
          .map((item: any) => (typeof item?.text === 'string' ? item.text : ''))
          .filter(Boolean)
          .join('\n');
      }
    } catch {
      // 保留原文
    }

    return {
      ok: true,
      text: outText.trim(),
      provider: resolved.provider,
      model,
      statusCode: resp.status,
    };
  } catch (err: any) {
    const isAbort = err?.name === 'AbortError';
    return {
      ok: false,
      text: '',
      provider: resolved.provider,
      model,
      errorMessage: isAbort
        ? `${resolved.preset.name} 请求超时，请稍后重试`
        : `${resolved.preset.name} 网络异常：${String(err?.message || err).slice(0, 120)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}
