import { downloadContentFromMessage, jidNormalizedUser } from '@whiskeysockets/baileys';
import fs from 'fs';
import path from 'path';
import os from 'os';

// Cache em memória das últimas mídias de visualização única
// Chave: ID da mensagem (stanzaId)
// Valor: { id, from, sender, mediaType, hkdfType, content, key, rawMessage, timestamp }
const viewOnceCache = new Map();

// Mapeia o último ID de mensagem de visualização única por chat (qualquer alias de JID)
const lastViewOnceByChat = new Map();

// Registra mensagens de visualização única que chegaram com <unavailable type="view_once"/>
const unavailableViewOnceIds = new Map();
const lastUnavailableByChat = new Map();

// Guarda mensagens recentes e rastro leve por ID para diagnóstico e recuperação de wrappers novos
const rawMessageStore = new Map();
const messageTraceById = new Map();

const MAX_CACHE_SIZE = 150;
const MAX_UNAVAILABLE_SIZE = 150;
const MAX_RAW_STORE_SIZE = 300;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 horas
const UNAVAILABLE_TTL_MS = 15 * 60 * 1000; // 15 minutos

const WRAPPER_KEYS = [
  'ephemeralMessage',
  'documentWithCaptionMessage',
  'deviceSentMessage',
  'businessMessage',
  'botInvokeMessage',
  'associatedChildMessage',
  'groupMentionedMessage',
  'lottieStickerMessage',
  'groupStatusMentionMessage',
  'groupStatusMessage',
  'limitSharingMessage',
  'botTaskMessage',
  'questionMessage',
  'audioStickerMessage'
];

const VIEW_ONCE_WRAPPER_KEYS = [
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension'
];

export function toBuffer(val) {
  if (!val) return null;
  if (Buffer.isBuffer(val)) return val;
  if (val.type === 'Buffer' && Array.isArray(val.data)) return Buffer.from(val.data);
  if (val instanceof ArrayBuffer) return Buffer.from(val);
  if (ArrayBuffer.isView(val)) return Buffer.from(val.buffer, val.byteOffset, val.byteLength);
  if (Array.isArray(val)) return Buffer.from(val);
  if (typeof val === 'string') {
    const trimmed = val.trim().replace(/^data:[^;]*;base64,/i, '');
    if (!trimmed) return null;
    return Buffer.from(trimmed, 'base64');
  }
  if (typeof val === 'object') {
    const numKeys = Object.keys(val)
      .filter((k) => /^\d+$/.test(k))
      .sort((a, b) => Number(a) - Number(b));
    if (numKeys.length > 0) {
      return Buffer.from(numKeys.map((k) => Number(val[k])));
    }
  }
  return null;
}

export function hasValidMediaKey(mediaKey) {
  const buf = toBuffer(mediaKey);
  return Boolean(buf && buf.length > 0);
}

function normalizeChatKey(jid) {
  if (!jid || typeof jid !== 'string') return '';
  try {
    return jidNormalizedUser(jid);
  } catch (_) {
    return jid.split(':')[0];
  }
}

export function collectChatKeys(msg, resolvedFrom = null) {
  const rawRemote = msg?.key?.remoteJid || '';
  const isGroup = rawRemote.endsWith('@g.us') || String(resolvedFrom || '').endsWith('@g.us');
  const rawCandidates = [resolvedFrom, rawRemote];

  if (!isGroup) {
    rawCandidates.push(msg?.key?.remoteJidAlt);
    if (!msg?.key?.fromMe) {
      rawCandidates.push(
        msg?.key?.senderPn,
        msg?.key?.participantPn,
        msg?.key?.participantAlt,
        msg?.key?.senderLid,
        msg?.key?.participantLid
      );
    }
  }

  const out = [];
  for (const cand of rawCandidates) {
    if (!cand || typeof cand !== 'string') continue;
    const norm = normalizeChatKey(cand);
    if (norm && !out.includes(norm)) out.push(norm);
    if (!out.includes(cand)) out.push(cand);
  }
  return out;
}

/**
 * Desempacota todos os wrappers conhecidos do Baileys/WhatsApp mantendo
 * a informação de se a mensagem passou por algum wrapper de visualização única.
 */
export function unwrapMessageContent(messageObj) {
  if (!messageObj || typeof messageObj !== 'object') {
    return { content: null, isViewOnce: false };
  }

  let current = messageObj;
  let isViewOnce = false;

  for (let i = 0; i < 10; i++) {
    if (!current || typeof current !== 'object') break;

    let unwrapped = false;

    for (const key of VIEW_ONCE_WRAPPER_KEYS) {
      if (current[key]?.message) {
        current = current[key].message;
        isViewOnce = true;
        unwrapped = true;
        break;
      }
    }
    if (unwrapped) continue;

    for (const key of WRAPPER_KEYS) {
      if (current[key]?.message) {
        current = current[key].message;
        unwrapped = true;
        break;
      }
    }
    if (unwrapped) continue;

    if (current.editedMessage?.message?.protocolMessage?.editedMessage) {
      current = current.editedMessage.message.protocolMessage.editedMessage;
      continue;
    }
    if (current.editedMessage?.message) {
      current = current.editedMessage.message;
      continue;
    }

    break;
  }

  return { content: current, isViewOnce };
}

/**
 * Extrai o contextInfo da mensagem mesmo quando embrulhada em deviceSentMessage,
 * ephemeralMessage, businessMessage, botInvokeMessage ou editedMessage.
 */
export function extractContextInfo(msg) {
  if (!msg?.message || typeof msg.message !== 'object') return {};

  const { content: innerMsg } = unwrapMessageContent(msg.message);
  const preferredKeys = [
    'extendedTextMessage',
    'imageMessage',
    'videoMessage',
    'audioMessage',
    'documentMessage',
    'stickerMessage',
    'ptvMessage',
    'buttonsResponseMessage',
    'templateButtonReplyMessage',
    'interactiveResponseMessage',
    'listResponseMessage'
  ];

  for (const source of [innerMsg, msg.message]) {
    if (!source || typeof source !== 'object') continue;
    for (const k of preferredKeys) {
      if (source[k]?.contextInfo) return source[k].contextInfo;
    }
    for (const val of Object.values(source)) {
      if (val && typeof val === 'object' && val.contextInfo) {
        return val.contextInfo;
      }
    }
  }

  return {};
}

/**
 * Desempacota uma mensagem para encontrar conteúdo de visualização única.
 * Retorna { mediaType: 'image'|'video'|'audio'|'document', hkdfType: string, content: object } ou null
 */
export function extractViewOnce(messageObj, { allowUnwrappedMedia = false } = {}) {
  const { content: current, isViewOnce: isVO } = unwrapMessageContent(messageObj);
  if (!current || typeof current !== 'object') return null;

  const mediaCandidates = [
    ['imageMessage', 'image', 'image'],
    ['videoMessage', 'video', 'video'],
    ['ptvMessage', 'video', 'ptv'],
    ['audioMessage', 'audio', 'audio'],
    ['documentMessage', 'document', 'document']
  ];

  for (const [prop, mediaType, hkdfType] of mediaCandidates) {
    const media = current[prop];
    if (!media || typeof media !== 'object') continue;
    const isMediaVO = isVO || Boolean(media.viewOnce);
    const isStrippedQuotedMedia = allowUnwrappedMedia && prop !== 'documentMessage';
    if (isMediaVO || isStrippedQuotedMedia) {
      return { mediaType, hkdfType, content: media };
    }
  }

  // Fallback recursivo para wrappers novos/desconhecidos do WhatsApp (até profundidade 10)
  return findMediaRecursive(messageObj, { requireViewOnce: !allowUnwrappedMedia, allowDocument: !allowUnwrappedMedia });
}

const MEDIA_PROP_MAP = {
  imageMessage: ['image', 'image'],
  videoMessage: ['video', 'video'],
  ptvMessage: ['video', 'ptv'],
  audioMessage: ['audio', 'audio'],
  documentMessage: ['document', 'document']
};

/**
 * Busca recursivamente uma mídia dentro de qualquer árvore de wrappers do WhatsApp.
 * Quando requireViewOnce=true, exige que tenha passado por chave viewOnce* ou que media.viewOnce seja true.
 */
export function findMediaRecursive(obj, { requireViewOnce = false, requireValidKey = false, allowDocument = true } = {}, depth = 0, insideViewOnce = false, seen = new Set()) {
  if (!obj || typeof obj !== 'object' || depth > 10 || seen.has(obj)) return null;
  if (Buffer.isBuffer(obj) || ArrayBuffer.isView(obj)) return null;
  seen.add(obj);

  for (const [key, val] of Object.entries(obj)) {
    if (!val || typeof val !== 'object') continue;

    if (MEDIA_PROP_MAP[key]) {
      if (key === 'documentMessage' && !allowDocument) continue;
      const [mediaType, hkdfType] = MEDIA_PROP_MAP[key];
      const isVO = insideViewOnce || Boolean(val.viewOnce);
      if (requireViewOnce && !isVO) continue;
      if (requireValidKey && !hasValidMediaKey(val.mediaKey)) continue;
      return { mediaType, hkdfType, content: val };
    }

    // Não desce em contextInfo/quotedMessage ao inspecionar a mensagem principal
    if (key === 'contextInfo' || key === 'quotedMessage') continue;

    const childVO = insideViewOnce || /viewOnce/i.test(key);
    const found = findMediaRecursive(val, { requireViewOnce, requireValidKey, allowDocument }, depth + 1, childVO, seen);
    if (found) return found;
  }

  return null;
}

function upsertTrace(id, patch) {
  if (!id) return;
  const prev = messageTraceById.get(id) || { id, timestamp: Date.now() };
  messageTraceById.set(id, { ...prev, ...patch, timestamp: Date.now() });
  if (messageTraceById.size > MAX_RAW_STORE_SIZE) {
    messageTraceById.delete(messageTraceById.keys().next().value);
  }
}

/**
 * Inspeciona o pacote binário bruto (CB:message) antes do delay/requestPlaceholderResend do Baileys.
 * Detecta <unavailable> imediatamente e registra rastro leve por ID.
 */
export function recordRawMessageNode(node) {
  const id = node?.attrs?.id;
  if (!id) return;

  const chat = node?.attrs?.from || '';
  const participant = node?.attrs?.participant;
  const children = Array.isArray(node?.content) ? node.content : [];
  const rawTags = [];
  let unavailableChild = null;

  for (const child of children) {
    if (!child || typeof child !== 'object' || !child.tag) continue;
    const typeAttr = child.attrs?.type ? `:${child.attrs.type}` : '';
    const mediaAttr = child.attrs?.mediatype ? `(${child.attrs.mediatype})` : '';
    rawTags.push(`${child.tag}${typeAttr}${mediaAttr}`);
    if (child.tag === 'unavailable') {
      unavailableChild = child;
    }
  }

  upsertTrace(id, {
    chat,
    rawTags,
    unavailableType: unavailableChild ? (unavailableChild.attrs?.type || 'unknown') : undefined
  });

  if (unavailableChild) {
    const unavailType = unavailableChild.attrs?.type || 'unknown';
    const isExplicitViewOnce = /view_once/i.test(unavailType);
    recordUnavailableViewOnce(
      { key: { id, remoteJid: chat, participant, isViewOnce: isExplicitViewOnce } },
      null,
      { onlyById: !isExplicitViewOnce, reason: `raw_unavailable:${unavailType}` }
    );
    console.warn(`⚠️ [ver-raw] Pacote <unavailable> recebido do WhatsApp (chat=${chat}, id=${id}, type=${unavailType}, tags=${rawTags.join(',') || 'none'}).`);
  }
}

/**
 * Registra metadados e conteúdo bruto de qualquer mensagem que chegou em messages.upsert
 * para diagnóstico do /ver e recuperação de wrappers novos.
 */
export function recordUpsertTrace(msg) {
  const id = msg?.key?.id;
  if (!id) return;

  if (msg.message && typeof msg.message === 'object') {
    rawMessageStore.set(id, {
      id,
      key: msg.key,
      message: msg.message,
      timestamp: Date.now()
    });
    if (rawMessageStore.size > MAX_RAW_STORE_SIZE) {
      rawMessageStore.delete(rawMessageStore.keys().next().value);
    }

    upsertTrace(id, {
      chat: msg.key.remoteJid,
      upsertKeys: Object.keys(msg.message)
    });
  } else {
    upsertTrace(id, {
      chat: msg.key?.remoteJid,
      stubType: msg.messageStubType,
      stubParams: Array.isArray(msg.messageStubParameters) ? msg.messageStubParameters : undefined
    });
  }
}

export function getMessageTrace(id) {
  if (!id) return null;
  return messageTraceById.get(id) || null;
}

/**
 * Verifica se a mensagem chegou sem conteúdo por ausência no nó (ex: <unavailable type="view_once_unavailable_fanout"/>)
 */
export function isAbsentContentStub(msg) {
  if (!msg || msg.message) return false;
  if (msg.key?.isViewOnce) return true;
  const params = msg.messageStubParameters;
  if (Array.isArray(params)) {
    return params.some((p) => typeof p === 'string' && /message absent from node/i.test(p));
  }
  return false;
}

/**
 * Registra que uma visualização única chegou como indisponível (<unavailable type="view_once"/> ou sem mediaKey)
 */
export function recordUnavailableViewOnce(msg, resolvedFrom = null, { onlyById = false, reason = 'view_once' } = {}) {
  const id = msg?.key?.id;
  if (!id) return;
  const now = Date.now();

  unavailableViewOnceIds.set(id, { id, timestamp: now, reason });
  if (unavailableViewOnceIds.size > MAX_UNAVAILABLE_SIZE) {
    const oldestKey = unavailableViewOnceIds.keys().next().value;
    unavailableViewOnceIds.delete(oldestKey);
  }

  if (!onlyById) {
    for (const key of collectChatKeys(msg, resolvedFrom)) {
      lastUnavailableByChat.set(key, { id, timestamp: now, reason });
    }
  }
}

/**
 * Registra uma mensagem que chegou no WhatsApp no cache de View Once.
 * Retorna true se era visualização única com mediaKey válida e foi registrada.
 */
export function recordIncomingViewOnce(msg, resolvedFrom = null) {
  if (!msg?.message || !msg?.key?.id) return false;

  const vo = extractViewOnce(msg.message);
  if (!vo) return false;

  const id = msg.key.id;
  const chatKeys = collectChatKeys(msg, resolvedFrom);
  const from = chatKeys[0] || msg.key.remoteJid;
  const sender = msg.key.participant || msg.key.remoteJid;

  // Se já existe entrada válida no cache para este ID, apenas atualiza aliases de chat sem sobrescrever
  if (!hasValidMediaKey(vo.content?.mediaKey)) {
    if (viewOnceCache.has(id)) {
      for (const key of chatKeys) {
        lastViewOnceByChat.set(key, id);
      }
      return true;
    }

    const alreadyMarked = unavailableViewOnceIds.get(id)?.reason === 'empty_key';
    recordUnavailableViewOnce(msg, resolvedFrom, { onlyById: false, reason: 'empty_key' });
    if (!alreadyMarked) {
      console.warn(`⚠️ [ver] Mídia de visualização única chegou sem mediaKey (chat=${from}, id=${id}, tipo=${vo.mediaType}).`);
    }
    return false;
  }

  // Garante que o mediaKey seja mantido como Buffer intacto
  vo.content.mediaKey = toBuffer(vo.content.mediaKey) || vo.content.mediaKey;

  const now = Date.now();
  const alreadyCached = viewOnceCache.has(id);
  unavailableViewOnceIds.delete(id);

  viewOnceCache.set(id, {
    id,
    from,
    sender,
    mediaType: vo.mediaType,
    hkdfType: vo.hkdfType,
    content: vo.content,
    key: msg.key,
    rawMessage: msg.message,
    timestamp: now
  });

  for (const key of chatKeys) {
    lastViewOnceByChat.set(key, id);
    const unavail = lastUnavailableByChat.get(key);
    if (unavail && (unavail.id === id || unavail.timestamp <= now)) {
      lastUnavailableByChat.delete(key);
    }
  }

  // Limpa entradas antigas se passar do limite
  if (viewOnceCache.size > MAX_CACHE_SIZE) {
    const oldestKey = viewOnceCache.keys().next().value;
    viewOnceCache.delete(oldestKey);
  }

  if (!alreadyCached) {
    console.log(`👁️ [ver] Mídia de visualização única salva no cache (chat=${from}, id=${id}, tipo=${vo.mediaType}).`);
  }

  return true;
}

/**
 * Busca uma mídia de visualização única para o comando /ver:
 * 1. Pela mensagem citada (stanzaId no cache ou no quotedMessage)
 * 2. Pela própria mensagem se enviada como visualização única
 * 3. Pela última mídia de visualização única recebida no chat (quando não há citação)
 */
export function findViewOnce(msg, chatKeysOrFrom, contextInfo) {
  const stanzaId = contextInfo?.stanzaId;
  const quoted = contextInfo?.quotedMessage;

  // 1. Tenta pelo ID da mensagem citada no cache
  if (stanzaId && viewOnceCache.has(stanzaId)) {
    return viewOnceCache.get(stanzaId);
  }

  // 1.5 Fallback: se a mensagem original chegou em messages.upsert com wrapper novo/desconhecido
  if (stanzaId && rawMessageStore.has(stanzaId)) {
    const stored = rawMessageStore.get(stanzaId);
    const recovered = findMediaRecursive(stored.message, { requireViewOnce: false, requireValidKey: true, allowDocument: true });
    if (recovered && recovered.content) {
      const baseFrom = Array.isArray(chatKeysOrFrom) ? chatKeysOrFrom[0] : chatKeysOrFrom;
      return {
        id: stanzaId,
        from: baseFrom || stored.key?.remoteJid,
        sender: stored.key?.participant || stored.key?.remoteJid,
        mediaType: recovered.mediaType,
        hkdfType: recovered.hkdfType,
        content: recovered.content,
        key: stored.key,
        rawMessage: stored.message
      };
    }
  }

  // 2. Tenta extrair diretamente do quotedMessage recebido
  if (quoted) {
    const baseSender = contextInfo.participant || msg?.key?.remoteJid;
    const baseFrom = Array.isArray(chatKeysOrFrom) ? chatKeysOrFrom[0] : chatKeysOrFrom;
    const baseKey = { remoteJid: baseFrom || msg?.key?.remoteJid, id: stanzaId || msg?.key?.id, participant: contextInfo.participant };

    const voQuoted = extractViewOnce(quoted);
    if (voQuoted && voQuoted.content) {
      if (hasValidMediaKey(voQuoted.content.mediaKey)) {
        return {
          id: stanzaId || msg?.key?.id,
          from: baseFrom,
          sender: baseSender,
          mediaType: voQuoted.mediaType,
          hkdfType: voQuoted.hkdfType,
          content: voQuoted.content,
          key: baseKey,
          rawMessage: quoted
        };
      }
      // Citou explicitamente uma view-once mas veio sem mediaKey: não vazar mídia antiga do chat
      const unavailInfo = stanzaId ? unavailableViewOnceIds.get(stanzaId) : null;
      return {
        missingKey: true,
        unavailable: Boolean(unavailInfo),
        reason: unavailInfo?.reason || 'quoted_no_key',
        id: stanzaId
      };
    }

    // Fallback: Baileys/cliente pode ter removido o wrapper viewOnceMessageV2 ao citar
    const voStripped = extractViewOnce(quoted, { allowUnwrappedMedia: true });
    if (voStripped && voStripped.content && hasValidMediaKey(voStripped.content.mediaKey)) {
      return {
        id: stanzaId || msg?.key?.id,
        from: baseFrom,
        sender: baseSender,
        mediaType: voStripped.mediaType,
        hkdfType: voStripped.hkdfType,
        content: voStripped.content,
        key: baseKey,
        rawMessage: quoted
      };
    }
  }

  // 2.5 Se citou uma mensagem marcada como unavailable pelo WhatsApp
  if (stanzaId && unavailableViewOnceIds.has(stanzaId)) {
    const unavailInfo = unavailableViewOnceIds.get(stanzaId);
    return {
      missingKey: true,
      unavailable: true,
      reason: unavailInfo?.reason || 'view_once',
      id: stanzaId
    };
  }

  // 3. Se a própria mensagem for uma visualização única (ex: /ver na legenda)
  const directVO = extractViewOnce(msg?.message);
  if (directVO) {
    if (!hasValidMediaKey(directVO.content?.mediaKey)) {
      return {
        missingKey: true,
        unavailable: true,
        reason: 'direct_empty_key',
        id: msg?.key?.id
      };
    }
    const baseFrom = Array.isArray(chatKeysOrFrom) ? chatKeysOrFrom[0] : chatKeysOrFrom;
    return {
      id: msg?.key?.id,
      from: baseFrom,
      sender: msg?.key?.participant || baseFrom,
      mediaType: directVO.mediaType,
      hkdfType: directVO.hkdfType,
      content: directVO.content,
      key: msg?.key,
      rawMessage: msg?.message
    };
  }

  // 4. Fallback: só pega a última do chat se o usuário NÃO citou outra mensagem
  if (!stanzaId && !quoted) {
    const candidateKeys = [
      ...(Array.isArray(chatKeysOrFrom) ? chatKeysOrFrom : [chatKeysOrFrom]),
      ...collectChatKeys(msg)
    ].filter(Boolean);

    const seen = new Set();
    let bestCached = null;
    let bestUnavail = null;

    for (const rawKey of candidateKeys) {
      for (const k of [rawKey, normalizeChatKey(rawKey)]) {
        if (!k || seen.has(k)) continue;
        seen.add(k);

        if (lastViewOnceByChat.has(k)) {
          const lastId = lastViewOnceByChat.get(k);
          const cached = viewOnceCache.get(lastId);
          if (cached && (Date.now() - cached.timestamp < CACHE_TTL_MS)) {
            if (!bestCached || cached.timestamp > bestCached.timestamp) {
              bestCached = cached;
            }
          }
        }

        if (lastUnavailableByChat.has(k)) {
          const unavail = lastUnavailableByChat.get(k);
          if (unavail && (Date.now() - unavail.timestamp < UNAVAILABLE_TTL_MS)) {
            if (!bestUnavail || unavail.timestamp > bestUnavail.timestamp) {
              bestUnavail = unavail;
            }
          }
        }
      }
    }

    if (bestUnavail && (!bestCached || bestUnavail.timestamp > bestCached.timestamp)) {
      return {
        missingKey: true,
        unavailable: true,
        reason: bestUnavail.reason || 'view_once',
        id: bestUnavail.id
      };
    }

    if (bestCached) {
      return bestCached;
    }
  }

  return null;
}

function getExtensionForMedia(mediaType, content = {}) {
  const mime = String(content?.mimetype || '').toLowerCase();
  if (mediaType === 'image') {
    if (mime.includes('png')) return 'png';
    if (mime.includes('webp')) return 'webp';
    return 'jpg';
  }
  if (mediaType === 'video') return 'mp4';
  if (mediaType === 'audio') {
    if (mime.includes('mp4') || mime.includes('m4a') || mime.includes('aac')) return 'm4a';
    if (mime.includes('mpeg') || mime.includes('mp3')) return 'mp3';
    return 'ogg';
  }
  if (mediaType === 'document') {
    const ext = path.extname(String(content?.fileName || '')).replace('.', '');
    if (ext) return ext;
  }
  return 'bin';
}

async function writeStreamToTempFile(stream, ext) {
  const filePath = path.join(os.tmpdir(), `viewonce-${Date.now()}-${Math.floor(Math.random() * 1e6)}.${ext}`);
  const writeStream = fs.createWriteStream(filePath);
  let bytesWritten = 0;

  try {
    for await (const chunk of stream) {
      bytesWritten += chunk.length;
      if (!writeStream.write(chunk)) {
        await new Promise((resolve) => writeStream.once('drain', resolve));
      }
    }
    writeStream.end();
    await new Promise((resolve, reject) => {
      writeStream.on('finish', resolve);
      writeStream.on('error', reject);
    });

    if (bytesWritten === 0) {
      throw new Error('EMPTY_MEDIA_STREAM');
    }

    return filePath;
  } catch (err) {
    writeStream.destroy();
    try { fs.unlinkSync(filePath); } catch (_) {}
    throw err;
  }
}

function buildDownloadInput(mediaKey, content) {
  const url = typeof content?.url === 'string' && content.url.startsWith('https://') ? content.url : undefined;
  const directPath = typeof content?.directPath === 'string' && content.directPath.length > 0 ? content.directPath : undefined;
  return { mediaKey, url, directPath };
}

/**
 * Faz o download da mídia descriptografando diretamente, com fallback de directPath e reupload
 */
export async function downloadViewOnceFile(mediaType, content, { sock = null, voData = null } = {}) {
  const mediaKey = toBuffer(content?.mediaKey);
  if (!mediaKey || mediaKey.length === 0) {
    throw new Error('MISSING_MEDIA_KEY');
  }

  const hkdfType = voData?.hkdfType || mediaType;
  const ext = getExtensionForMedia(mediaType, content);

  const tryDownload = async (input) => {
    if (!input.url && !input.directPath) {
      throw new Error('MISSING_MEDIA_URL');
    }
    const stream = await downloadContentFromMessage(input, hkdfType);
    return await writeStreamToTempFile(stream, ext);
  };

  const primary = buildDownloadInput(mediaKey, content);

  try {
    return await tryDownload(primary);
  } catch (firstErr) {
    // 1. Se a URL completa expirou/falhou mas existe directPath, tenta direto via directPath
    if (primary.url && primary.directPath) {
      try {
        return await tryDownload({ mediaKey, directPath: primary.directPath });
      } catch (_) {}
    }

    // 2. Tenta pedir reupload ao celular principal via Baileys updateMediaMessage
    if (sock?.updateMediaMessage && voData?.key) {
      try {
        const msgProp = hkdfType === 'ptv' ? 'ptvMessage' : `${mediaType}Message`;
        const waMsg = {
          key: voData.key,
          message: voData.rawMessage || { [msgProp]: { ...content, mediaKey } }
        };
        const updated = await sock.updateMediaMessage(waMsg);
        const refreshed = extractViewOnce(updated?.message, { allowUnwrappedMedia: true })?.content || content;
        const refreshedInput = buildDownloadInput(mediaKey, refreshed);
        if (refreshedInput.url || refreshedInput.directPath) {
          return await tryDownload(refreshedInput);
        }
      } catch (reuploadErr) {
        console.warn('⚠️ Reupload de mídia view-once falhou:', reuploadErr?.message || reuploadErr);
      }
    }

    throw firstErr;
  }
}
