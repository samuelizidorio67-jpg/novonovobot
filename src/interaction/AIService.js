/**
 * AIService.js
 * Módulo de interação com a Inteligência Artificial do Seiha.
 */

import { askAiChat } from '../utils/aiService.js';
import { PersonalityManager, QUINTUPLETS } from './PersonalityManager.js';
import { conversationMemory } from './ConversationMemory.js';
import { BOT_NAME } from '../config/messages.js';

export class AIService {
  /**
   * Gera uma resposta contextualizada e inteligente para a conversa com memória
   * @param {Object} context Objeto retornado pelo ContextManager.buildContext
   * @param {string} userPrompt Mensagem enviada pelo usuário
   * @returns {Promise<string|null>} Resposta gerada pela IA
   */
  static async generateReply(context, userPrompt) {
    try {
      const charInfo = QUINTUPLETS.padrao;

      const systemInstruction = PersonalityManager.getSystemInstruction({
        isGroup: context.isGroup,
        groupName: context.groupName,
        userName: context.userName,
        userFacts: context.userFacts
      });

      let effectivePrompt = userPrompt;
      if (context.quotedText) {
        const rawHistory = conversationMemory.getRawHistory(context.chatJid);
        const lastBotMsg = [...rawHistory].reverse().find((m) => m.isBot);
        const quotedSnippet = context.quotedText.slice(0, 140).trim();
        const alreadyLastBotMsg = context.quotedFromBot !== false &&
          Boolean(lastBotMsg && lastBotMsg.text.includes(quotedSnippet.slice(0, 40)));
        if (quotedSnippet && !alreadyLastBotMsg) {
          const quotePrefix = context.quotedFromBot === false
            ? `(citando a mensagem "${quotedSnippet}")`
            : `(respondendo à sua mensagem "${quotedSnippet}")`;
          effectivePrompt = `${quotePrefix} ${userPrompt}`;
        }
      }

      const messages = conversationMemory.getMultiTurnMessages(
        context.chatJid,
        systemInstruction,
        effectivePrompt,
        6,
        {
          currentMessageId: context.messageId,
          maxEntryChars: 180,
          imageDataUrl: context.imageDataUrl || null
        }
      );

      const response = await askAiChat(messages, {
        temperature: 0.7,
        top_p: 0.8,
        presence_penalty: 0.8,
        max_tokens: context.imageDataUrl ? 220 : 160
      });

      if (!response) {
        return 'oxi deu branco aqui kkkkk fala de novo';
      }

      const cleaned = response
        .replace(new RegExp(`^${BOT_NAME}:\\s*`, 'i'), '')
        .replace(new RegExp(`^\\[${BOT_NAME}\\]:\\s*`, 'i'), '')
        .replace(new RegExp(`^${charInfo.nickname}:\\s*`, 'i'), '')
        .replace(/^WhatsApp Automation Bot:\s*/i, '')
        .replace(/^\[WhatsApp Automation Bot\]:\\s*/i, '')
        .replace(/^Bot:\s*/i, '')
        .replace(/([a-zA-ZÀ-ÿ])\1{8,}/gu, (_, ch) => ch.repeat(8))
        .trim();

      return cleaned || 'oxi deu branco aqui kkkkk fala de novo';
    } catch (err) {
      console.error(`Erro ao gerar resposta na IA de interação (status=${err?.status ?? 'N/A'}):`, err.message);
      return null;
    }
  }
}
