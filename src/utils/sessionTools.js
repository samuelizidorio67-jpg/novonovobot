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
import pino from 'pino';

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

const RUIDO_DE_SESSAO = /Bad MAC|Session error:|Failed to decrypt message|No matching sessions found|MessageCounterError|verifyMAC|doDecryptWhisperMessage/i;
const INTERVALO_RESUMO_MS = 5 * 60 * 1000;

/**
 * Cria um logger Pino para o Baileys que suprime o ruído de Bad MAC,
 * mas exibe avisos e erros operacionais críticos (ex.: falha na fila offline,
 * stream errored, retry, auto-flush do buffer) em vez de silenciar tudo.
 */
export function criarLoggerBaileys({
  onWarn = (msg) => console.warn(msg),
  onError = (msg) => console.error(msg)
} = {}) {
  const destino = {
    write(linha) {
      let parsed;
      try {
        parsed = JSON.parse(linha);
      } catch (_) {
        return;
      }

      const level = Number(parsed?.level || 0);
      const msg = typeof parsed?.msg === 'string' ? parsed.msg : '';
      const errObj = parsed?.err || parsed?.error;
      const errMsg = typeof errObj?.message === 'string'
        ? errObj.message
        : (typeof errObj === 'string' ? errObj : '');
      const combinado = `${msg} ${errMsg}`.trim();

      if (!combinado || RUIDO_DE_SESSAO.test(combinado)) {
        return;
      }

      const texto = errMsg && msg && !msg.includes(errMsg)
        ? `${msg} (${errMsg})`
        : (msg || errMsg);

      if (level >= 50) {
        onError(`[baileys] ❌ ${texto}`);
      } else if (level >= 40) {
        onWarn(`[baileys] ⚠️ ${texto}`);
      }
    }
  };

  return pino(
    {
      level: 'warn',
      serializers: {
        err: pino.stdSerializers.err,
        error: pino.stdSerializers.err
      }
    },
    destino
  );
}

/**
 * Converte a chave de uma mensagem que falhou ao descriptografar nos endereços
 * Signal (`<user>.<device>`) armazenados em `session-<addr>.json`.
 * Em grupos, o alvo da sessão 1:1 é o participante (nunca o `@g.us`).
 */
export function extrairEnderecosDeSessaoParaReset(chave) {
  if (!chave || typeof chave !== 'object') return [];

  const remoteJid = String(chave.remoteJid || '');
  const isGroup = remoteJid.endsWith('@g.us');
  const candidatos = isGroup
    ? [chave.participant, chave.participantLid, chave.participantPn, chave.participantAlt]
    : [chave.remoteJid, chave.senderLid, chave.senderPn, chave.remoteJidAlt];

  const enderecos = [];
  const add = (addr) => {
    if (addr && !enderecos.includes(addr)) enderecos.push(addr);
  };

  for (const jid of candidatos) {
    if (!jid || typeof jid !== 'string' || jid.endsWith('@g.us') || jid === 'status@broadcast') {
      continue;
    }
    const localPart = jid.split('@')[0];
    if (!localPart) continue;

    const [user, deviceRaw] = localPart.split(':');
    if (!user) continue;

    const device = Number.parseInt(deviceRaw, 10);
    if (Number.isInteger(device) && device > 0) {
      add(`${user}.${device}`);
    }
    add(`${user}.0`);
  }

  return enderecos;
}

/**
 * Watchdog de saúde da sessão do Baileys:
 *  - Detecta event-buffer preso (isBuffering() === true além de maxBufferMs) e força flush.
 *  - Detecta "sessão surda" (CB:message entrando no WebSocket sem gerar messages.upsert
 *    por mais de deafThresholdMs) e dispara reconexão limpa.
 */
export function criarMonitorDeSaudeDeSessao({
  now = () => Date.now(),
  maxBufferMs = 25 * 1000,
  deafThresholdMs = 45 * 1000,
  minRawMessagesForDeaf = 2,
  isBuffering = () => false,
  onForceFlush = () => {},
  onDeafSession = () => {}
} = {}) {
  let bufferStuckSince = null;
  let pendingRawMessages = 0;
  let firstPendingRawAt = null;
  let lastRawMessageAt = null;
  let lastUpsertAt = null;
  let offlineCatchUpActive = false;
  let offlineCatchUpCompletedAt = null;
  let deafTriggered = false;

  function shouldTrackRawNode(node) {
    const from = String(node?.attrs?.from || '');
    if (!from || from === 'status@broadcast' || from.endsWith('@newsletter')) {
      return false;
    }
    const children = Array.isArray(node?.content) ? node.content : [];
    const isMsmsg = children.some((c) => c?.tag === 'enc' && c?.attrs?.type === 'msmsg');
    if (isMsmsg) {
      return false;
    }
    return true;
  }

  return {
    recordOfflinePreview() {
      offlineCatchUpActive = true;
    },
    recordOfflineDone() {
      offlineCatchUpActive = false;
      offlineCatchUpCompletedAt = now();
    },
    recordRawMessage(node) {
      if (!shouldTrackRawNode(node)) return;
      const t = now();
      lastRawMessageAt = t;
      pendingRawMessages += 1;
      if (firstPendingRawAt === null) {
        firstPendingRawAt = t;
      }
    },
    recordMessageUpsert() {
      lastUpsertAt = now();
      pendingRawMessages = 0;
      firstPendingRawAt = null;
      deafTriggered = false;
    },
    check() {
      const t = now();

      if (typeof isBuffering === 'function' && isBuffering()) {
        if (bufferStuckSince === null) {
          bufferStuckSince = t;
        } else if (t - bufferStuckSince >= maxBufferMs) {
          const stuckMs = t - bufferStuckSince;
          bufferStuckSince = null;
          onForceFlush({ stuckMs });
        }
      } else {
        bufferStuckSince = null;
      }

      if (
        !deafTriggered &&
        pendingRawMessages >= minRawMessagesForDeaf &&
        firstPendingRawAt !== null &&
        t - firstPendingRawAt >= deafThresholdMs
      ) {
        deafTriggered = true;
        onDeafSession({
          pendingRawMessages,
          elapsedMs: t - firstPendingRawAt,
          offlineCatchUpActive
        });
      }
    },
    getSnapshot() {
      return {
        pendingRawMessages,
        lastRawMessageAt,
        lastUpsertAt,
        offlineCatchUpActive,
        offlineCatchUpCompletedAt,
        isBuffering: Boolean(typeof isBuffering === 'function' && isBuffering())
      };
    }
  };
}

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
