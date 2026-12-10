/**
 * ConversationMemory.js
 * Gerencia a memória de conversas em segundo plano por grupo/chat.
 */

import { buildMultimodalContent } from '../utils/visionHelper.js';

class ConversationMemory {
  constructor(limit = 30) {
    this.limit = limit;
    // Estrutura: { [chatJid]: Array<MessageEntry> }
    this.memory = new Map();
  }

  /**
   * Adiciona uma mensagem ao histórico do chat
   * @param {string} chatJid JID do grupo/chat
   * @param {Object} msgData Dados simplificados da mensagem
   */
  addMessage(chatJid, { id, sender, senderName, text, timestamp, isBot = false }) {
    if (!chatJid || !text || !text.trim()) return;

    if (!this.memory.has(chatJid)) {
      this.memory.set(chatJid, []);
    }

    const history = this.memory.get(chatJid);

    // Evita duplicatas pelo ID da mensagem
    if (id && history.some(m => m.id === id)) return;

    const timeString = new Date(timestamp ? timestamp * 1000 : Date.now()).toLocaleTimeString('pt-BR', {
      hour: '2-digit',
      minute: '2-digit'
    });

    history.push({
      id: id || Date.now().toString(),
      sender: sender || 'desconhecido',
      senderName: senderName || (isBot ? 'WhatsApp Automation Bot' : 'Membro'),
      text: text.trim(),
      timeString,
      isBot
    });

    // Mantém o tamanho do histórico dentro do limite
    if (history.length > this.limit) {
      history.shift();
    }
  }

  /**
   * Obtém o histórico no formato multi-turn ideal para APIs de LLM
   * [ { role: 'system', content: ... }, { role: 'user', content: ... }, { role: 'assistant', content: ... }, ... ]
   * @param {string} chatJid JID da conversa
   * @param {string} systemInstruction Instrução de sistema
   * @param {string} currentPrompt Prompt da mensagem atual
   * @param {number} maxTurns Máximo de mensagens anteriores
   * @param {Object} options Opções extras ({ currentMessageId, maxEntryChars })
   * @returns {Array<{role: string, content: string}>}
   */
  getMultiTurnMessages(chatJid, systemInstruction, currentPrompt, maxTurns = 12, options = {}) {
    const rawHistory = this.memory.get(chatJid) || [];
    const recent = rawHistory.slice(-maxTurns);
    const maxEntryChars = Number.isFinite(options.maxEntryChars) ? options.maxEntryChars : 280;
    const currentMessageId = options.currentMessageId || null;
    const imageDataUrl = options.imageDataUrl || null;

    const truncate = (str) => {
      const s = String(str || '').trim();
      if (s.length <= maxEntryChars) return s;
      return `${s.slice(0, Math.max(0, maxEntryChars - 1)).trimEnd()}…`;
    };

    const messages = [
      { role: 'system', content: systemInstruction }
    ];

    const isGroup = chatJid.endsWith('@g.us');
    const cleanCurrent = typeof currentPrompt === 'string' ? currentPrompt.trim() : '';
    let lastWasCurrent = false;

    for (let i = 0; i < recent.length; i++) {
      const msg = recent[i];
      const isLast = i === recent.length - 1;

      if (msg.isBot) {
        messages.push({
          role: 'assistant',
          content: truncate(msg.text)
        });
      } else {
        const prefix = isGroup ? `[${msg.senderName}]: ` : '';
        const matchesCurrent = isLast && Boolean(
          (currentMessageId && msg.id === currentMessageId) ||
          (cleanCurrent && msg.text.trim() === cleanCurrent)
        );

        if (matchesCurrent && cleanCurrent) {
          lastWasCurrent = true;
          messages.push({
            role: 'user',
            content: buildMultimodalContent(`${prefix}${cleanCurrent}`, imageDataUrl)
          });
        } else {
          messages.push({
            role: 'user',
            content: `${prefix}${truncate(msg.text)}`
          });
        }
      }
    }

    // Adiciona a mensagem atual se ainda não estiver representada no último turno
    if (cleanCurrent && !lastWasCurrent && (messages.length === 1 || messages[messages.length - 1].content !== cleanCurrent)) {
      messages.push({
        role: 'user',
        content: buildMultimodalContent(cleanCurrent, imageDataUrl)
      });
    }

    return messages;
  }

  /**
   * Obtém o histórico recente formatado como string para a IA
   * @param {string} chatJid JID do grupo/chat
   * @returns {string} Histórico formatado
   */
  getFormattedHistory(chatJid) {
    const history = this.memory.get(chatJid) || [];
    if (history.length === 0) return 'Nenhuma mensagem recente no histórico.';

    return history
      .map(m => `[${m.timeString}] ${m.senderName}: ${m.text}`)
      .join('\n');
  }

  /**
   * Obtém os objetos brutos do histórico recente
   * @param {string} chatJid JID do grupo/chat
   * @returns {Array} Mensagens recentes
   */
  getRawHistory(chatJid) {
    return this.memory.get(chatJid) || [];
  }

  /**
   * Limpa o histórico de um grupo específico
   * @param {string} chatJid JID do chat
   */
  clearHistory(chatJid) {
    this.memory.delete(chatJid);
  }
}

export const conversationMemory = new ConversationMemory();
