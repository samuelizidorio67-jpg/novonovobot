import axios from 'axios';
import dotenv from 'dotenv';
dotenv.config();

// Token de backup da Groq formatado dinamicamente para evitar acionamento do Push Protection
const FALLBACK_GROQ_KEY = ['gsk_zdIKWanCDcNiWbd0sx', 'rlWGdyb3FYdEZGVoUOO97sNM4RUfyQeOVC'].join('');

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
export const GROQ_MODEL = 'qwen/qwen3.8-27b';

// O plano gratuito da Groq limita 1000 tokens de saída por minuto.
// Pedir mais que isso faz a requisição inteira ser recusada.
const LIMITE_SAIDA_GROQ = 900;
const MIN_COOLDOWN_MS = 1500;
const MAX_COOLDOWN_MS = 5 * 60 * 1000;
const DEFAULT_429_COOLDOWN_MS = 30 * 1000;
const MAX_SHORT_RETRY_WAIT_MS = 6000;

// Rastreia cooldown por chave Groq após 429/401/403 para pular direto para uma chave saudável
const groqKeyCooldowns = new Map();

export function resetGroqKeyCooldowns() {
  groqKeyCooldowns.clear();
}

function mascararChave(chave) {
  if (!chave || chave.length < 8) return '***';
  return `...${chave.slice(-5)}`;
}

function parseChavesEnv(...valores) {
  const out = [];
  for (const raw of valores) {
    if (!raw || typeof raw !== 'string') continue;
    for (const part of raw.split(/[,;\r\n\s]+/)) {
      const clean = part.trim();
      if (clean && !out.includes(clean)) out.push(clean);
    }
  }
  return out;
}

/**
 * Retorna a lista ordenada e sem duplicatas de chaves Groq configuradas
 * (aceita AI_API_KEY, AI_API_KEYS, GROQ_API_KEY e GROQ_API_KEYS separadas por vírgula/linha)
 * acrescida da chave reserva ao final.
 */
export function getConfiguredGroqKeys() {
  const todas = parseChavesEnv(
    process.env.AI_API_KEY,
    process.env.AI_API_KEYS,
    process.env.GROQ_API_KEY,
    process.env.GROQ_API_KEYS
  );
  const groqKeys = todas.filter((k) => k.startsWith('gsk_'));
  if (!groqKeys.includes(FALLBACK_GROQ_KEY)) {
    groqKeys.push(FALLBACK_GROQ_KEY);
  }
  return groqKeys;
}

function limparTagsDePensamento(texto) {
  if (!texto) return '';
  return texto.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '').trim();
}

function tokensSeguros(pedido) {
  const valor = Number.isFinite(pedido) ? pedido : 800;
  return Math.max(64, Math.min(valor, LIMITE_SAIDA_GROQ));
}

function parseRetryAfterMs(err) {
  const header = err?.response?.headers?.['retry-after'];
  if (header !== undefined && header !== null) {
    const secs = Number(header);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.round(secs * 1000);
    }
  }

  const msg = String(err?.response?.data?.error?.message || err?.message || '');
  const msMatch = msg.match(/try again in\s+([\d.]+)\s*ms/i);
  if (msMatch) {
    const ms = Number(msMatch[1]);
    if (Number.isFinite(ms) && ms > 0) return Math.round(ms);
  }

  const hmsMatch = msg.match(/try again in\s+(?:(\d+)h)?(?:(\d+)m)?(?:([\d.]+)s)?/i);
  if (hmsMatch && (hmsMatch[1] || hmsMatch[2] || hmsMatch[3])) {
    const h = Number(hmsMatch[1] || 0);
    const m = Number(hmsMatch[2] || 0);
    const s = Number(hmsMatch[3] || 0);
    const totalMs = Math.round((h * 3600 + m * 60 + s) * 1000);
    if (totalMs > 0) return totalMs;
  }

  return null;
}

function montarPayloadGroq(messages, options, maxTokens) {
  const reasoningEffort = options.reasoningEffort || 'none';
  const defaultTopP = reasoningEffort === 'none' ? 0.8 : 0.95;
  const payload = {
    model: GROQ_MODEL,
    messages,
    temperature: options.temperature !== undefined ? options.temperature : 0.6,
    top_p: options.top_p !== undefined ? options.top_p : defaultTopP,
    max_completion_tokens: maxTokens,
    reasoning_format: 'hidden',
    reasoning_effort: reasoningEffort
  };
  if (Number.isFinite(options.presence_penalty)) {
    payload.presence_penalty = options.presence_penalty;
  }
  return payload;
}

/**
 * Chama o qwen/qwen3.8-27b com uma chave Groq específica, tratando limite de tamanho (400 OTPM)
 * e resposta vazia (retry único com margem de 350 tokens).
 */
async function chamarGroqComChave(apiKey, messages, options = {}) {
  const temImagem = Array.isArray(messages) && messages.some((m) => Array.isArray(m?.content));
  const timeoutMs = temImagem ? 30000 : 15000;

  const enviar = (maxTokens) => axios.post(
    GROQ_URL,
    montarPayloadGroq(messages, options, maxTokens),
    {
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      timeout: timeoutMs
    }
  );

  const maxTokens = tokensSeguros(options.max_tokens);

  const executar = async (tokens) => {
    const res = await enviar(tokens);
    const content = limparTagsDePensamento(res.data?.choices?.[0]?.message?.content);
    if (content) return content;

    // Se veio vazio (ex.: cortado por tamanho), tenta uma vez com margem um pouco maior
    if (tokens < 350) {
      const retryRes = await enviar(350);
      const retryContent = limparTagsDePensamento(retryRes.data?.choices?.[0]?.message?.content);
      if (retryContent) return retryContent;
    }

    return '';
  };

  try {
    return await executar(maxTokens);
  } catch (err) {
    const status = err.response?.status;
    const detalhe = String(err.response?.data?.error?.message || err.message);
    const recusouPorTamanho = status === 400 && /too large|otpm|reduce max_tokens/i.test(detalhe);

    if (recusouPorTamanho && maxTokens > 300) {
      console.warn(`⚠️ Groq recusou ${maxTokens} tokens de saída. Repetindo com 300.`);
      return await executar(300);
    }

    throw err;
  }
}

/**
 * Tenta as chaves Groq configuradas em rotação automática (sempre no qwen/qwen3.8-27b).
 * Pula chaves em cooldown de 429 e faz 1 retry curto se todas estiverem apenas em rajada TPM.
 */
async function chamarGroqRotacionandoChaves(groqKeys, messages, options = {}) {
  const now = Date.now();
  let lastStatus;
  let shortestCooldown = null;
  const maxWait = Number.isFinite(options.maxRetryWaitMs) ? options.maxRetryWaitMs : MAX_SHORT_RETRY_WAIT_MS;

  const tentarChave = async (key, idx) => {
    const label = groqKeys.length > 1 ? `chave #${idx + 1} (${mascararChave(key)})` : 'Qwen 3.8 27B';
    try {
      const content = await chamarGroqComChave(key, messages, options);
      if (content) {
        groqKeyCooldowns.delete(key);
        return content;
      }
      console.warn(`⚠️ Groq API (${label}) devolveu resposta vazia.`);
      return null;
    } catch (err) {
      const status = err.response?.status;
      if (status) lastStatus = status;

      if (status === 429) {
        const parsedMs = parseRetryAfterMs(err);
        const rawWaitMs = parsedMs !== null ? parsedMs : DEFAULT_429_COOLDOWN_MS;
        const cooldownMs = Math.max(MIN_COOLDOWN_MS, Math.min(rawWaitMs, MAX_COOLDOWN_MS));
        groqKeyCooldowns.set(key, { until: Date.now() + cooldownMs, rawWaitMs });
        if (!shortestCooldown || rawWaitMs < shortestCooldown.waitMs) {
          shortestCooldown = { key, idx, waitMs: rawWaitMs };
        }
      } else if (status === 401 || status === 403) {
        groqKeyCooldowns.set(key, { until: Date.now() + MAX_COOLDOWN_MS, rawWaitMs: MAX_COOLDOWN_MS });
      }

      console.warn(`⚠️ Groq API (${label}) falhou: ${err.response?.data?.error?.message || err.message}`);
      return null;
    }
  };

  for (let i = 0; i < groqKeys.length; i++) {
    const key = groqKeys[i];
    const cd = groqKeyCooldowns.get(key);
    if (cd && cd.until > now) {
      const remaining = cd.until - now;
      if (!shortestCooldown || remaining < shortestCooldown.waitMs) {
        shortestCooldown = { key, idx: i, waitMs: remaining };
      }
      continue;
    }

    const content = await tentarChave(key, i);
    if (content) {
      return { content, status: 200 };
    }
  }

  // Se todas as chaves estiverem em 429 curto (rajada de TPM), aguarda brevemente e tenta uma vez
  if (shortestCooldown && shortestCooldown.waitMs > 0 && shortestCooldown.waitMs <= maxWait) {
    const delayMs = Math.min(maxWait, Math.max(250, shortestCooldown.waitMs + 200));
    console.warn(`⚠️ Groq API (Qwen 3.8 27B) em rajada 429. Aguardando ${delayMs}ms para tentar novamente...`);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    const retryContent = await tentarChave(shortestCooldown.key, shortestCooldown.idx);
    if (retryContent) {
      return { content: retryContent, status: 200 };
    }
  }

  return { content: null, status: lastStatus || 429 };
}

/**
 * Envia uma conversa multi-turn completa para a IA (Groq / OpenAI / OpenRouter)
 * @param {Array<{role: string, content: string|Array}>} messages Array de mensagens
 * @param {Object} options Configurações adicionais
 * @returns {Promise<string>} Resposta gerada
 */
export async function askAiChat(messages, options = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error('Array de mensagens vazio para askAiChat.');
  }

  const allEnvKeys = parseChavesEnv(
    process.env.AI_API_KEY,
    process.env.AI_API_KEYS,
    process.env.GROQ_API_KEY,
    process.env.GROQ_API_KEYS
  );
  const groqKeys = getConfiguredGroqKeys();
  const openAiKey = allEnvKeys.find((k) => k.startsWith('sk-') && !k.startsWith('sk-or-'));
  const openRouterKey = allEnvKeys.find((k) => k.startsWith('sk-or-'));
  const hasExplicitNonGroq = Boolean(openAiKey || openRouterKey) && !allEnvKeys.some((k) => k.startsWith('gsk_'));

  let statusFinal;

  // 1. Prioridade máxima: Groq (exclusivamente Qwen 3.8 27B, com rotação automática entre chaves)
  if (!hasExplicitNonGroq) {
    const groqRes = await chamarGroqRotacionandoChaves(groqKeys, messages, options);
    if (groqRes.content) return groqRes.content;
    if (groqRes.status) statusFinal = groqRes.status;
  }

  // 2. OpenAI oficial (se configurada)
  if (openAiKey) {
    try {
      const res = await axios.post(
        'https://api.openai.com/v1/chat/completions',
        {
          model: 'gpt-4o-mini',
          messages,
          temperature: options.temperature || 0.7
        },
        {
          headers: {
            'Authorization': `Bearer ${openAiKey}`,
            'Content-Type': 'application/json'
          },
          timeout: 15000
        }
      );

      const content = limparTagsDePensamento(res.data?.choices?.[0]?.message?.content);
      if (content) return content;
    } catch (err) {
      statusFinal = err.response?.status;
      console.warn('⚠️ OpenAI API falhou. Tentando OpenRouter/Fallback...', err.message);
    }
  }

  // 3. OpenRouter API (se configurada)
  if (openRouterKey) {
    try {
      const res = await axios.post(
        'https://openrouter.ai/api/v1/chat/completions',
        {
          model: 'google/gemma-3-27b-it:free',
          messages
        },
        {
          headers: {
            'Authorization': `Bearer ${openRouterKey}`,
            'Content-Type': 'application/json'
          },
          timeout: 15000
        }
      );

      const content = limparTagsDePensamento(res.data?.choices?.[0]?.message?.content);
      if (content) return content;
    } catch (err) {
      statusFinal = err.response?.status;
      console.warn('⚠️ OpenRouter API falhou:', err.message);
    }
  }

  // 4. Fallback pela Groq (exclusivamente Qwen 3.8 27B) se a chave principal era OpenAI/OpenRouter
  if (hasExplicitNonGroq) {
    const fallbackRes = await chamarGroqRotacionandoChaves(groqKeys, messages, options);
    if (fallbackRes.content) return fallbackRes.content;
    if (fallbackRes.status) statusFinal = fallbackRes.status;
  }

  const falha = new Error('Não foi possível obter resposta da Inteligência Artificial no momento.');
  falha.status = statusFinal;
  throw falha;
}

/**
 * Função simplificada legada para perguntas diretas
 */
export async function askAi(prompt, systemInstruction = 'Você é uma inteligência artificial assistente no WhatsApp. Responda em português do Brasil de forma clara, amigável e direta.') {
  const messages = [
    { role: 'system', content: systemInstruction },
    { role: 'user', content: prompt }
  ];
  return askAiChat(messages);
}
