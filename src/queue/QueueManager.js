import { jidNormalizedUser } from '@whiskeysockets/baileys';

export const Priority = {
  HIGH: 1,    // Erros, confirmações, avisos, QR code, logins
  NORMAL: 2,  // Mensagens comuns, IA, figurinhas, OCR
  LOW: 3      // Heavy downloads (/play, /video, etc.)
};

const PREFERRED_JID_TTL_MS = 30 * 60 * 1000; // 30 minutos
const MAX_ROUTING_CACHE_SIZE = 500;
const MAX_BOT_SENT_IDS = 2000;

export function isBadRequestError(err) {
  if (!err) return false;
  const code = Number(err?.data);
  const outputCode = Number(err?.output?.statusCode);
  const msg = String(err?.message || '').toLowerCase();
  return code === 400 || outputCode === 400 || msg === 'bad-request' || msg.includes('bad-request');
}

function isPrivateChatJid(jid) {
  return (
    typeof jid === 'string' &&
    (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@c.us') || jid.endsWith('@lid'))
  );
}

function normalizeJidSimple(jid) {
  if (!jid || typeof jid !== 'string') return '';
  try {
    return jidNormalizedUser(jid);
  } catch (_) {
    return jid.split(':')[0];
  }
}

export function getBrazilianPhoneVariant(jid) {
  const norm = normalizeJidSimple(jid);
  if (!norm.endsWith('@s.whatsapp.net')) return null;

  // Celular brasileiro sem o 9º dígito (55 + DD + [6-9]XXXXXXX) -> adiciona 9
  const match8 = norm.match(/^55(\d{2})([6-9]\d{7})@s\.whatsapp\.net$/);
  if (match8) {
    return `55${match8[1]}9${match8[2]}@s.whatsapp.net`;
  }

  // Celular brasileiro com o 9º dígito (55 + DD + 9 + [6-9]XXXXXXX) -> remove 9
  const match9 = norm.match(/^55(\d{2})9([6-9]\d{7})@s\.whatsapp\.net$/);
  if (match9) {
    return `55${match9[1]}${match9[2]}@s.whatsapp.net`;
  }

  return null;
}

class QueueManager {
  constructor() {
    // Fila Única Global de Envio de Mensagens (sock.sendMessage)
    this.globalMessageQueue = [];
    this.isProcessingGlobalMessage = false;

    // Fila de Comandos Pesados (/play, /video, /ia, /tts, /ocr) por Chat JID: Map<chatJid, Array<HeavyTask>>
    this.heavyQueues = new Map();
    this.isProcessingHeavyMap = new Map();

    // Mapeia aliases de chats privados (@lid <-> @s.whatsapp.net) e JID preferido após fallback de bad-request
    this.chatAliases = new Map();
    this.preferredJidCache = new Map();

    // Rastreia IDs das mensagens enviadas pelo próprio bot para reconhecer citações com 100% de precisão
    this.botSentMessageIds = new Set();

    // Configuração de delay humanizado (2000ms a 3000ms, 2.0s a 3.0s)
    this.minDelay = 2000;
    this.maxDelay = 3000;

    // Métricas estatísticas
    this.stats = {
      messagesQueued: 0,
      downloadsQueued: 0,
      iaQueued: 0,
      completedTasks: 0,
      totalDelayMs: 0,
      delaySamples: 0
    };
  }

  registerChatAliases(jids = []) {
    const clean = [];
    for (const raw of jids) {
      if (!isPrivateChatJid(raw)) continue;
      const norm = normalizeJidSimple(raw);
      if (norm && !clean.includes(norm)) clean.push(norm);
    }
    if (clean.length < 2) return;

    const merged = new Set(clean);
    for (const jid of clean) {
      const existing = this.chatAliases.get(jid);
      if (existing) {
        for (const alias of existing) merged.add(alias);
      }
    }

    const mergedList = Array.from(merged);
    for (const jid of mergedList) {
      this.chatAliases.set(jid, mergedList);
      if (this.chatAliases.size > MAX_ROUTING_CACHE_SIZE) {
        this.chatAliases.delete(this.chatAliases.keys().next().value);
      }
    }
  }

  getPreferredJid(jid) {
    const norm = normalizeJidSimple(jid);
    if (!norm) return null;
    const entry = this.preferredJidCache.get(norm);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.preferredJidCache.delete(norm);
      return null;
    }
    return entry.jid;
  }

  setPreferredJid(fromJid, targetJid) {
    const normFrom = normalizeJidSimple(fromJid);
    const normTarget = normalizeJidSimple(targetJid);
    if (!normFrom || !normTarget || normFrom === normTarget) return;
    this.preferredJidCache.set(normFrom, {
      jid: normTarget,
      expiresAt: Date.now() + PREFERRED_JID_TTL_MS
    });
    if (this.preferredJidCache.size > MAX_ROUTING_CACHE_SIZE) {
      this.preferredJidCache.delete(this.preferredJidCache.keys().next().value);
    }
  }

  clearRoutingCache() {
    this.chatAliases.clear();
    this.preferredJidCache.clear();
  }

  recordBotMessageId(id) {
    if (!id || typeof id !== 'string') return;
    if (this.botSentMessageIds.has(id)) return;
    this.botSentMessageIds.add(id);
    if (this.botSentMessageIds.size > MAX_BOT_SENT_IDS) {
      const oldest = this.botSentMessageIds.values().next().value;
      this.botSentMessageIds.delete(oldest);
    }
  }

  isBotMessageId(id) {
    if (!id || typeof id !== 'string') return false;
    return this.botSentMessageIds.has(id);
  }

  clearBotMessageIds() {
    this.botSentMessageIds.clear();
  }

  collectFallbackJids(primaryJid, originalJid, options = {}) {
    if (!isPrivateChatJid(primaryJid) && !isPrivateChatJid(originalJid)) {
      return [];
    }

    const normPrimary = normalizeJidSimple(primaryJid);
    const normOriginal = normalizeJidSimple(originalJid);
    const candidates = [];
    const addCandidate = (cand) => {
      if (!isPrivateChatJid(cand)) return;
      const norm = normalizeJidSimple(cand);
      if (!norm || norm === normPrimary || candidates.includes(norm)) return;
      candidates.push(norm);
    };

    // Se estávamos usando um JID memorizado diferente do original, tenta o original de volta
    if (normOriginal && normOriginal !== normPrimary) {
      addCandidate(normOriginal);
    }

    // 1. Aliases diretos presentes na mensagem citada (apenas para PV)
    const quotedKey = options?.quoted?.key;
    if (quotedKey && !String(quotedKey.remoteJid || '').endsWith('@g.us')) {
      addCandidate(quotedKey.remoteJid);
      addCandidate(quotedKey.remoteJidAlt);
      if (!quotedKey.fromMe) {
        addCandidate(quotedKey.senderLid);
        addCandidate(quotedKey.senderPn);
        addCandidate(quotedKey.participantLid);
        addCandidate(quotedKey.participantPn);
        addCandidate(quotedKey.participantAlt);
      }
    }

    // 2. Aliases conhecidos da conversa registrados no messageHandler
    for (const key of [normOriginal, normPrimary]) {
      const known = this.chatAliases.get(key);
      if (known) {
        for (const alias of known) addCandidate(alias);
      }
    }

    // 3. Variante brasileira com/sem 9º dígito (ex: 557181756869 <-> 5571981756869)
    const pnSources = [normPrimary, normOriginal, ...candidates];
    for (const src of pnSources) {
      const variant = getBrazilianPhoneVariant(src);
      if (variant) addCandidate(variant);
    }

    return candidates;
  }

  log(msg) {
    console.log(`[QUEUE] ${msg}`);
  }

  logErr(msg, err) {
    console.error(`[QUEUE ERROR] ${msg}`, err || '');
  }

  // Obtém intervalo humanizado aleatório entre 2000ms e 3000ms
  getRandomHumanDelay() {
    const min = Math.max(0, this.minDelay);
    const max = Math.max(min, this.maxDelay);
    const delay = Math.floor(Math.random() * (max - min + 1)) + min;
    this.stats.totalDelayMs += delay;
    this.stats.delaySamples += 1;
    return delay;
  }

  // --- FILA GLOBAL DE MENSAGENS (sock.sendMessage) ---
  enqueueMessage(chatJid, sendFn, priority = Priority.NORMAL) {
    const taskItem = {
      id: Date.now() + Math.random(),
      chatJid: chatJid || 'global',
      sendFn,
      priority,
      addedAt: Date.now()
    };

    this.stats.messagesQueued++;
    this.log('Mensagem adicionada');

    // Insere mantendo a ordem FIFO e a prioridade se necessário
    let inserted = false;
    for (let i = 0; i < this.globalMessageQueue.length; i++) {
      if (taskItem.priority < this.globalMessageQueue[i].priority) {
        this.globalMessageQueue.splice(i, 0, taskItem);
        inserted = true;
        break;
      }
    }
    if (!inserted) {
      this.globalMessageQueue.push(taskItem);
    }

    this.processGlobalQueue();
  }

  async processGlobalQueue() {
    if (this.isProcessingGlobalMessage) {
      return;
    }

    this.isProcessingGlobalMessage = true;

    while (this.globalMessageQueue.length > 0) {
      const currentTask = this.globalMessageQueue.shift();

      const delay = this.getRandomHumanDelay();
      this.log(`Aguardando ${delay}ms`);
      if (delay > 0) {
        await new Promise(resolve => setTimeout(resolve, delay));
      }

      try {
        await currentTask.sendFn();
        this.stats.completedTasks++;
        this.log('Mensagem enviada');
      } catch (err) {
        this.logErr('Erro ao enviar mensagem', err);
      }
    }

    this.isProcessingGlobalMessage = false;
  }

  // --- FILA SEPARADA DE COMANDOS PESADOS (/play, /video, /ia, /tts, /ocr) ---
  enqueueHeavyCommand(chatJid, commandName, taskFn) {
    if (!chatJid) chatJid = 'global';

    const lowerCmd = (commandName || '').toLowerCase();
    if (['play', 'video', 'tiktok', 'ttvideo', 'tiktokaudio', 'ig', 'insta', 'igvideo', 'igaudio'].includes(lowerCmd)) {
      this.stats.downloadsQueued++;
    } else if (['ia', 'tts', 'ocr', 'traduzir', 'resumir', 'explicar'].includes(lowerCmd)) {
      this.stats.iaQueued++;
    }

    if (!this.heavyQueues.has(chatJid)) {
      this.heavyQueues.set(chatJid, []);
    }

    const queue = this.heavyQueues.get(chatJid);

    return new Promise((resolve, reject) => {
      queue.push({
        commandName,
        taskFn,
        resolve,
        reject
      });

      this.log(`Comando pesado /${commandName} adicionado para execução.`);
      this.processNextHeavy(chatJid);
    });
  }

  async processNextHeavy(chatJid) {
    if (this.isProcessingHeavyMap.get(chatJid)) {
      return;
    }

    const queue = this.heavyQueues.get(chatJid);
    if (!queue || queue.length === 0) {
      this.heavyQueues.delete(chatJid);
      this.isProcessingHeavyMap.delete(chatJid);
      return;
    }

    this.isProcessingHeavyMap.set(chatJid, true);

    while (queue.length > 0) {
      const item = queue.shift();
      try {
        const result = await item.taskFn();
        item.resolve(result);
      } catch (err) {
        this.logErr(`Erro ao processar comando pesado /${item.commandName}:`, err);
        item.reject(err);
      }
    }

    this.isProcessingHeavyMap.set(chatJid, false);
    this.heavyQueues.delete(chatJid);
  }

  // --- RETRY DE MENSAGENS BAILEYS ---
  async sendWithRetry(sock, jid, content, options, customDelays = [2000, 4000, 8000]) {
    const rawSock = sock._rawSock || sock;
    const delays = customDelays;
    const normOriginal = normalizeJidSimple(jid);
    const preferredJid = isPrivateChatJid(jid) ? this.getPreferredJid(jid) : null;
    const activeJid = preferredJid || jid;
    let attempt = 0;

    while (attempt <= delays.length) {
      try {
        const result = await rawSock.sendMessage(activeJid, content, options);
        if (result?.key?.id) this.recordBotMessageId(result.key.id);
        return result;
      } catch (err) {
        if (isBadRequestError(err)) {
          if (preferredJid) {
            this.preferredJidCache.delete(normOriginal);
          }

          const fallbacks = this.collectFallbackJids(activeJid, jid, options);
          let lastErr = err;

          for (const altJid of fallbacks) {
            try {
              const result = await rawSock.sendMessage(altJid, content, options);
              if (result?.key?.id) this.recordBotMessageId(result.key.id);
              this.setPreferredJid(jid, altJid);
              console.warn(`[QUEUE FALLBACK] Envio para ${activeJid} falhou com bad-request; entregue via ${altJid}.`);
              return result;
            } catch (altErr) {
              lastErr = altErr;
              if (!isBadRequestError(altErr)) {
                break;
              }
            }
          }

          this.logErr(`Falha definitiva ao enviar mensagem (bad-request para ${activeJid}).`, lastErr);
          throw lastErr;
        }

        attempt++;
        if (attempt <= delays.length) {
          const retryDelay = delays[attempt - 1];
          console.warn(`[QUEUE RETRY] Falha no envio para ${activeJid}. Tentativa ${attempt}/${delays.length}. Aguardando ${retryDelay / 1000}s...`);
          await new Promise(resolve => setTimeout(resolve, retryDelay));
        } else {
          this.logErr('Falha definitiva ao enviar mensagem.', err);
          throw err;
        }
      }
    }
  }

  sendMessage(sock, jid, content, options = {}, priority = null) {
    // Respostas de erro/aviso furam a fila: o usuário precisa do retorno na hora.
    const texto = content?.text || '';
    const prio = priority || (/^[❌⚠️]/.test(texto) || texto.includes('erro') ? Priority.HIGH : Priority.NORMAL);
    return new Promise((resolve, reject) => {
      this.enqueueMessage(
        jid,
        async () => {
          try {
            const res = await this.sendWithRetry(sock, jid, content, options);
            resolve(res);
          } catch (err) {
            reject(err);
          }
        },
        prio
      );
    });
  }

  wrapSocket(sock) {
    if (!sock) return sock;
    if (sock._isQueueWrapped) return sock;

    const self = this;
    const wrapped = Object.create(sock);
    const rawSock = sock._rawSock || sock;

    wrapped.sendMessage = function (jid, content, options = {}) {
      return self.sendMessage(rawSock, jid, content, options);
    };

    wrapped._isQueueWrapped = true;
    wrapped._rawSock = rawSock;
    return wrapped;
  }

  getStats() {
    const avgDelay = this.stats.delaySamples > 0 
      ? (this.stats.totalDelayMs / this.stats.delaySamples / 1000).toFixed(1)
      : '2.5';

    return {
      messagesQueued: this.stats.messagesQueued,
      downloadsQueued: this.stats.downloadsQueued,
      iaQueued: this.stats.iaQueued,
      pendingMessages: this.globalMessageQueue.length,
      avgDelay: `${avgDelay}s`,
      isActive: true
    };
  }
}

export const queueManager = new QueueManager();
export default queueManager;
