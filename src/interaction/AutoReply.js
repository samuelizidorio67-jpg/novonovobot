/**
 * AutoReply.js
 * Gerencia respostas automáticas em grupos (quando mencionado ou respondido)
 * e em conversas privadas (PV).
 */

import { jidNormalizedUser } from '@whiskeysockets/baileys';
import { conversationMemory } from './ConversationMemory.js';
import { ContextManager, getGroupMetadataCached } from './ContextManager.js';
import { AIService } from './AIService.js';
import { BOT_NAME } from '../config/messages.js';
import { extractContextInfo, unwrapMessageContent } from '../utils/viewOnceManager.js';
import { extractImageTarget, hasDirectImage, downloadImageAsDataUrl } from '../utils/visionHelper.js';
import { getGroupConfig } from '../database/sqlite.js';
import queueManager, { getBrazilianPhoneVariant } from '../queue/QueueManager.js';

const botLidsBySock = new WeakMap();
const PV_MAX_MESSAGE_AGE_MS = 10 * 60 * 1000; // Evita responder histórico antigo vindo via sync/append no PV

function normJid(jid) {
  if (!jid || typeof jid !== 'string') return '';
  try {
    return jidNormalizedUser(jid).toLowerCase();
  } catch (_) {
    return jid.split(':')[0].toLowerCase();
  }
}

function isPhoneJid(jid) {
  return typeof jid === 'string' && (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@c.us'));
}

function isPrivateChatJid(jid) {
  return typeof jid === 'string' && (
    jid.endsWith('@s.whatsapp.net') ||
    jid.endsWith('@c.us') ||
    jid.endsWith('@lid')
  );
}

function extractTimestampMs(rawTs) {
  if (rawTs === undefined || rawTs === null) return null;
  let num;
  if (typeof rawTs === 'number') {
    num = rawTs;
  } else if (typeof rawTs === 'bigint') {
    num = Number(rawTs);
  } else if (typeof rawTs === 'string') {
    num = Number(rawTs);
  } else if (typeof rawTs === 'object') {
    if (typeof rawTs.toNumber === 'function') {
      num = rawTs.toNumber();
    } else if (Number.isFinite(rawTs.low)) {
      num = rawTs.low;
    }
  }
  if (!Number.isFinite(num) || num <= 0) return null;
  return num > 1e12 ? num : num * 1000;
}

function getSockBotLids(sock) {
  if (!sock || typeof sock !== 'object') return new Set();
  const key = sock._rawSock || sock;
  let set = botLidsBySock.get(key);
  if (!set) {
    set = new Set();
    botLidsBySock.set(key, set);
  }
  return set;
}

function extractQuotedText(quotedMessage) {
  if (!quotedMessage || typeof quotedMessage !== 'object') return '';
  const { content } = unwrapMessageContent(quotedMessage);
  const target = content || quotedMessage;
  return (
    target?.conversation ||
    target?.extendedTextMessage?.text ||
    target?.imageMessage?.caption ||
    target?.videoMessage?.caption ||
    target?.documentMessage?.caption ||
    ''
  ).trim();
}

export class AutoReply {
  /**
   * Processa uma mensagem não-comando e decide se o bot deve responder.
   * @param {Object} sock Instância do Baileys
   * @param {Object} msg Objeto da mensagem Baileys
   * @param {string} text Texto limpo da mensagem
   * @param {Object} options Opções extras ({ chatJid, sender })
   * @returns {Promise<boolean>} True se respondeu, false caso contrário
   */
  static async processMessage(sock, msg, text, options = {}) {
    if (msg?.key?.fromMe) return false;
    if (msg?.key?.id && queueManager.isBotMessageId(msg.key.id)) return false;

    const hasText = Boolean(text && text.trim());
    const directImage = hasDirectImage(msg);
    if (!hasText && !directImage) return false;

    const from = options.chatJid || msg?.key?.remoteJid;
    if (!from) return false;

    const isGroup = from.endsWith('@g.us');
    const isPrivate = !isGroup && isPrivateChatJid(from);
    if (!isGroup && !isPrivate) return false;

    // Ignora mensagens muito antigas no PV (ex.: sincronização/append de histórico ao reconectar)
    if (isPrivate) {
      const tsMs = extractTimestampMs(msg?.messageTimestamp);
      if (tsMs !== null && Date.now() - tsMs > PV_MAX_MESSAGE_AGE_MS) {
        return false;
      }
    }

    // Respeita /ia off no grupo: o bot para de conversar e não responde menções/citações
    if (isGroup && getGroupConfig(from).ai_chat === 0) {
      return false;
    }

    const sender = options.sender || (isGroup ? (msg.key.participant || from) : from);
    const userName = msg.pushName || sender.split('@')[0];

    // Registra a mensagem no aprendizado de fatos (apenas quando há texto)
    if (hasText) {
      ContextManager.detectAndLearnFact(sender, text);
    }

    // Registra apenas texto leve no histórico (nunca guarda base64 de imagens na memória)
    const memoryText = directImage
      ? (hasText ? `[imagem] ${text.trim()}` : '[enviou uma imagem]')
      : text;
    conversationMemory.addMessage(from, {
      id: msg.key.id,
      sender,
      senderName: userName,
      text: memoryText,
      timestamp: msg.messageTimestamp,
      isBot: false
    });

    // Identificar JIDs do Bot (PN, variante brasileira do 9º dígito e LIDs conhecidos)
    const rawBotId = sock.user?.id || '';
    const botNum = rawBotId.split(':')[0].split('@')[0] || String(process.env.BOT_NUMERO || '').replace(/\D/g, '');
    const botJid = botNum ? normJid(`${botNum}@s.whatsapp.net`) : '';
    const botJidBrVariant = botJid ? normJid(getBrazilianPhoneVariant(botJid) || '') : '';
    const botPhoneNums = new Set([
      botNum,
      botJidBrVariant ? botJidBrVariant.split('@')[0] : ''
    ].filter(Boolean));

    const cachedLids = getSockBotLids(sock);
    const sockLid = normJid(sock.user?.lid || '');
    if (sockLid) cachedLids.add(sockLid);
    const botLids = new Set(cachedLids);

    const matchesBotJid = (jid) => {
      if (!jid) return false;
      if (botJid && jid === botJid) return true;
      if (botJidBrVariant && jid === botJidBrVariant) return true;
      if (botLids.has(jid)) return true;
      if (isPhoneJid(jid) && botPhoneNums.has(jid.split('@')[0])) return true;
      return false;
    };

    // Contexto de citação/menção
    const contextInfo = extractContextInfo(msg);
    const mentionedJids = (contextInfo?.mentionedJid || []).map(normJid).filter(Boolean);
    const quotedParticipant = normJid(contextInfo?.participant || '');
    const quotedStanzaId = contextInfo?.stanzaId || '';

    // 1. Menção direta ao bot (por tag @seiha ou @JID do bot — sem nomes de personagens)
    const safeText = hasText ? text : '';
    const isMentionedByName = /@(seiha|whatsappautomationbot|automationbot)\b/i.test(safeText);
    let isMentionedByJid = mentionedJids.some(matchesBotJid);

    // 2. Resposta direta (citando) a uma mensagem do Bot (por ID da mensagem enviada OU por participant PN/9º dígito/LID)
    const isQuotingKnownBotMsg = Boolean(
      quotedStanzaId && (
        queueManager.isBotMessageId(quotedStanzaId) ||
        conversationMemory.getRawHistory(from).some((m) => m.isBot && m.id === quotedStanzaId)
      )
    );
    let isReplyingToBot = isQuotingKnownBotMsg || matchesBotJid(quotedParticipant);

    // 3. Fallback LID: se o grupo usa @lid e sock.user.lid ainda não estava disponível
    // (ex.: resposta a uma mensagem pré-reinício do bot), resolve o LID do bot via groupMetadata (com cache).
    if (
      isGroup &&
      !isMentionedByName &&
      !isMentionedByJid &&
      !isReplyingToBot &&
      botPhoneNums.size > 0 &&
      (quotedParticipant.endsWith('@lid') || mentionedJids.some((j) => j.endsWith('@lid')))
    ) {
      const meta = await getGroupMetadataCached(sock, from);
      const participants = Array.isArray(meta?.participants) ? meta.participants : [];
      const botParticipant = participants.find((p) => {
        if (!p) return false;
        const phoneCandidates = [p.jid, p.id].map(normJid).filter(isPhoneJid);
        return phoneCandidates.some((cand) => matchesBotJid(cand));
      });

      if (botParticipant) {
        const discoveredLids = [botParticipant.lid, botParticipant.id]
          .map(normJid)
          .filter((j) => j.endsWith('@lid'));
        for (const lid of discoveredLids) {
          botLids.add(lid);
          cachedLids.add(lid);
        }
        isMentionedByJid = mentionedJids.some(matchesBotJid);
        isReplyingToBot = matchesBotJid(quotedParticipant);
      }
    }

    const isMentioned = isMentionedByName || isMentionedByJid;

    // Responde no PV diretamente, ou em grupos quando mencionado/citado
    if (isPrivate || (isGroup && (isMentioned || isReplyingToBot))) {
      let cleanPrompt = safeText
        .replace(/@(seiha|whatsappautomationbot|automationbot)\b/gi, '');
      for (const num of botPhoneNums) {
        cleanPrompt = cleanPrompt.replace(new RegExp(`@${num}\\b`, 'g'), '');
      }
      for (const lid of botLids) {
        const lidUser = lid.split('@')[0];
        if (lidUser) {
          cleanPrompt = cleanPrompt.replace(new RegExp(`@${lidUser}\\b`, 'g'), '');
        }
      }
      cleanPrompt = cleanPrompt.trim();

      await sock.sendPresenceUpdate?.('composing', from).catch(() => {});

      // Baixa e comprime a imagem (enviada ou citada) somente quando o bot foi de fato acionado
      let imageDataUrl = null;
      const imageTarget = extractImageTarget(msg);
      if (imageTarget?.imageMessage) {
        imageDataUrl = await downloadImageAsDataUrl(imageTarget.imageMessage);
      }

      const rawQuotedText = extractQuotedText(contextInfo?.quotedMessage);

      if (!cleanPrompt) {
        cleanPrompt = imageDataUrl
          ? (imageTarget?.source === 'quoted'
            ? 'Olha essa imagem que citaram e comenta!'
            : 'Olha essa imagem que eu mandei e comenta!')
          : (rawQuotedText
            ? 'Comenta essa mensagem que citaram!'
            : 'Olá!');
      }

      const quotedText = rawQuotedText;
      const context = await ContextManager.buildContext(sock, msg, null, {
        chatJid: from,
        sender,
        quotedText,
        quotedFromBot: isReplyingToBot,
        imageDataUrl
      });
      const replyText = await AIService.generateReply(context, cleanPrompt);

      if (replyText) {
        let sentMsg = null;
        try {
          sentMsg = await sock.sendMessage(from, { text: replyText }, { quoted: msg });
        } catch (sendErr) {
          console.warn(`⚠️ [AutoReply] Falha ao responder citando mensagem em ${from} (${sendErr?.message || sendErr}); tentando envio direto.`);
          try {
            sentMsg = await sock.sendMessage(from, { text: replyText });
          } catch (fallbackErr) {
            console.error(`❌ [AutoReply] Falha ao enviar resposta em ${from}:`, fallbackErr?.message || fallbackErr);
            await sock.sendPresenceUpdate?.('paused', from).catch(() => {});
            return false;
          }
        }

        if (sentMsg?.key?.id) {
          queueManager.recordBotMessageId(sentMsg.key.id);
          conversationMemory.addMessage(from, {
            id: sentMsg.key.id,
            sender: botJid || rawBotId,
            senderName: BOT_NAME,
            text: replyText,
            timestamp: Math.floor(Date.now() / 1000),
            isBot: true
          });
        }
        return true;
      }

      await sock.sendPresenceUpdate?.('paused', from).catch(() => {});
    }

    return false;
  }
}
