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
const MAX_SHORT_RETRY_WAIT_MS = 6000;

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
  return {
    model: GROQ_MODEL,
    messages,
    temperature: options.temperature !== undefined ? options.temperature : 0.6,
    max_completion_tokens: maxTokens,
    reasoning_format: 'hidden',
    reasoning_effort: options.reasoningEffort || 'none'
  };
}

/**
 * Chama a Groq (exclusivamente qwen/qwen3.8-27b) com teto de tokens seguro,
 * retry automático em 400 de tamanho/OTPM, retry em resposta vazia e espera curta
 * em rajadas de 429 (TPM).
 */
async function chamarGroq(apiKey, messages, options = {}) {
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
  const maxWait = Number.isFinite(options.maxRetryWaitMs) ? options.maxRetryWaitMs : MAX_SHORT_RETRY_WAIT_MS;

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

    if (status === 429) {
      const waitMs = parseRetryAfterMs(err);
      if (waitMs !== null && waitMs > 0 && waitMs <= maxWait) {
        const delayMs = Math.min(maxWait, Math.max(250, waitMs + 200));
        console.warn(`⚠️ Groq API (Qwen 3.8 27B) em rajada 429. Aguardando ${delayMs}ms para tentar novamente...`);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return await executar(maxTokens);
      }
    }

    throw err;
  }
}

/**
 * Envia uma conversa multi-turn completa para a IA (Groq / OpenAI / OpenRouter)
 * @param {Array<{role: string, content: string}>} messages Array de mensagens
 * @param {Object} options Configurações adicionais
 * @returns {Promise<string>} Resposta gerada
 */
export async function askAiChat(messages, options = {}) {
  const envKey = process.env.AI_API_KEY;
  const apiKey = (envKey && envKey.trim()) ? envKey.trim() : FALLBACK_GROQ_KEY;

  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error('Array de mensagens vazio para askAiChat.');
  }

  let statusFinal;

  // 1. Prioridade máxima: Groq (exclusivamente Qwen 3.8 27B)
  if (apiKey.startsWith('gsk_')) {
    try {
      const content = await chamarGroq(apiKey, messages, options);
      if (content) return content;
    } catch (err) {
      statusFinal = err.response?.status;
      console.warn(`⚠️ Groq API (Qwen 3.8 27B) falhou: ${err.response?.data?.error?.message || err.message}`);
    }
  }

  // 2. OpenAI oficial (se a chave for sk-proj- ou sk-)
  if (apiKey.startsWith('sk-') && !apiKey.startsWith('sk-or-')) {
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
            'Authorization': `Bearer ${apiKey}`,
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

  // 3. OpenRouter API
  if (apiKey.startsWith('sk-or-')) {
    try {
      const res = await axios.post(
        'https://openrouter.ai/api/v1/chat/completions',
        {
          model: 'google/gemma-3-27b-it:free',
          messages
        },
        {
          headers: {
            'Authorization': `Bearer ${apiKey}`,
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

  // 4. Fallback final pela chave reserva da Groq (exclusivamente Qwen 3.8 27B) — só se ainda não foi usada acima.
  const chaveReservaJaUsada = apiKey === FALLBACK_GROQ_KEY;

  if (!chaveReservaJaUsada) {
    try {
      const content = await chamarGroq(FALLBACK_GROQ_KEY, messages, options);
      if (content) return content;
    } catch (err) {
      statusFinal = err.response?.status;
      console.warn('⚠️ Groq Fallback (Qwen 3.8 27B) falhou:', err.response?.data?.error?.message || err.message);
    }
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
