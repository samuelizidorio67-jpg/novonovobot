/**
 * Utilitários de sessão do WhatsApp.
 *
 * - Resolução da versão mais recente do WhatsApp Web com fallbacks (sw.js ->
 *   monorepo oficial do Baileys -> fetchLatestBaileysVersion quando isLatest=true).
 * - Cache de tentativas de retry no formato que o Baileys espera (get/set/del).
 * - Filtro do ruído de "Bad MAC": o libsignal imprime o stack trace inteiro a
 *   cada mensagem que não consegue descriptografar, o que inunda o log.
 * - Diagnóstico por conversa, com reset automático da sessão quando a mesma
 *   conversa falha várias vezes seguidas (a sessão fica dessincronizada e a
 *   conversa só volta depois de renegociar as chaves).
 */

import axios from 'axios';

export const WA_WEB_SW_URL = 'https://web.whatsapp.com/sw.js';
export const BAILEYS_MONOREPO_VERSION_URL =
  'https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/packages/baileys/src/Defaults/baileys-version.json';

const WA_WEB_DEFAULT_HEADERS = {
  'sec-fetch-site': 'none',
  'user-agent':
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
};
const REGEX_CLIENT_REVISION = /\\?"client_revision\\?":\s*(\d+)/;

function ehTuplaDeVersaoValida(version) {
  return (
    Array.isArray(version) &&
    version.length === 3 &&
    version.every((n) => Number.isInteger(n) && n > 0)
  );
}

/**
 * Busca a versão mais recente do WhatsApp Web evitando o fallback obsoleto do
 * Baileys 6.x quando `fetchLatestBaileysVersion` recebe 404 (isLatest=false).
 */
export async function resolverVersaoWaWeb({
  httpGet = axios.get,
  fetchBaileysVersion,
  timeout = 10000
} = {}) {
  const erros = [];

  try {
    const res = await httpGet(WA_WEB_SW_URL, {
      timeout,
      responseType: 'text',
      headers: WA_WEB_DEFAULT_HEADERS
    });
    const body = typeof res?.data === 'string' ? res.data : '';
    const match = body.match(REGEX_CLIENT_REVISION);
    const revision = match?.[1] ? Number.parseInt(match[1], 10) : NaN;
    const version = [2, 3000, revision];
    if (ehTuplaDeVersaoValida(version)) {
      return { version, isLatest: true, fonte: 'wa-web', erros };
    }
    erros.push('wa-web: client_revision não encontrado em sw.js');
  } catch (err) {
    erros.push(`wa-web: ${err?.message || err}`);
  }

  try {
    const res = await httpGet(BAILEYS_MONOREPO_VERSION_URL, {
      timeout,
      responseType: 'json'
    });
    const payload = typeof res?.data === 'string' ? JSON.parse(res.data) : res?.data;
    if (ehTuplaDeVersaoValida(payload?.version)) {
      return { version: payload.version, isLatest: true, fonte: 'baileys-github', erros };
    }
    erros.push('baileys-github: campo version ausente ou inválido');
  } catch (err) {
    erros.push(`baileys-github: ${err?.message || err}`);
  }

  if (typeof fetchBaileysVersion === 'function') {
    try {
      const latest = await fetchBaileysVersion({ timeout });
      if (latest?.isLatest === true && ehTuplaDeVersaoValida(latest.version)) {
        return { version: latest.version, isLatest: true, fonte: 'baileys', erros };
      }
      const detalhe = latest?.error?.message || 'versão retornada não é a mais recente (isLatest=false)';
      erros.push(`baileys: ${detalhe}`);
    } catch (err) {
      erros.push(`baileys: ${err?.message || err}`);
    }
  }

  return { version: undefined, isLatest: false, fonte: 'padrao-interno', erros };
}

/** O Baileys usa get/set/del; um Map simples quebra o limite de tentativas. */
export function criarCacheDeTentativas(ttlMs = 60 * 60 * 1000) {
  const itens = new Map();

  return {
    get: (chave) => {
      const item = itens.get(chave);
      if (!item) return undefined;
      if (Date.now() > item.expira) {
        itens.delete(chave);
        return undefined;
      }
      return item.valor;
    },
    set: (chave, valor) => itens.set(chave, { valor, expira: Date.now() + ttlMs }),
    del: (chave) => itens.delete(chave),
    flushAll: () => itens.clear()
  };
}

const RUIDO_DE_SESSAO = /Bad MAC|Session error:|Failed to decrypt message with any known session|verifyMAC|doDecryptWhisperMessage/;
const INTERVALO_RESUMO_MS = 5 * 60 * 1000;

/**
 * Substitui console.error por uma versão que troca os stack traces de Bad MAC
 * por um resumo a cada 5 minutos. Qualquer outro erro passa intacto.
 */
export function instalarFiltroDeRuidoDeSessao() {
  const consoleErrorOriginal = console.error.bind(console);
  let mensagensIlegiveis = 0;
  let ultimoResumo = Date.now();

  console.error = (...args) => {
    const texto = args.map((a) => (typeof a === 'string' ? a : '')).join(' ');

    if (!RUIDO_DE_SESSAO.test(texto)) return consoleErrorOriginal(...args);

    mensagensIlegiveis++;
    const agora = Date.now();

    if (agora - ultimoResumo >= INTERVALO_RESUMO_MS) {
      consoleErrorOriginal(`⚠️ [sessão] ${mensagensIlegiveis} mensagem(ns) não puderam ser descriptografadas (Bad MAC).`);
      mensagensIlegiveis = 0;
      ultimoResumo = agora;
    }
  };
}

/** Identifica a conversa de forma legível (PN quando o WhatsApp usa LID). */
function identificarConversa(chave) {
  const jid = chave?.remoteJid || 'desconhecido';
  const pn = chave?.senderPn || chave?.participantPn;
  return pn && pn !== jid ? `${jid} (número ${pn.split('@')[0]})` : jid;
}

/**
 * Cria um registrador de falhas de descriptografia por conversa.
 *
 * - 3ª falha: avisa no log.
 * - `limite` falhas dentro da janela: chama `aoExceder(jid)` uma vez, para
 *   descartar as chaves daquela conversa e forçar a renegociação.
 * - `cooldownMs`: evita repetir o reset na mesma conversa.
 */
export function criarRegistradorDeFalhas({
  aoExceder,
  limite = 6,
  janelaMs = 3 * 60 * 1000,
  cooldownMs = 30 * 60 * 1000
} = {}) {
  const falhas = new Map();

  return function registrar(chave) {
    const jid = chave?.remoteJid || 'desconhecido';
    const agora = Date.now();
    const registro = falhas.get(jid) || { total: 0, desde: agora, ultimoReset: 0 };

    if (agora - registro.desde > janelaMs) {
      registro.total = 0;
      registro.desde = agora;
    }

    registro.total++;
    falhas.set(jid, registro);

    if (registro.total === 3) {
      console.warn(`⚠️ [sessão] Mensagens de ${identificarConversa(chave)} não estão sendo descriptografadas (Bad MAC). Tentando recuperar...`);
    }

    if (
      registro.total >= limite &&
      typeof aoExceder === 'function' &&
      agora - registro.ultimoReset > cooldownMs
    ) {
      registro.ultimoReset = agora;
      registro.total = 0;

      Promise.resolve()
        .then(() => aoExceder(jid, chave))
        .catch((err) => {
          console.warn('⚠️ [sessão] Não foi possível resetar a sessão:', err?.message || err);
        });
    }
  };
}
