/**
 * PersonalityManager.js
 * Gerencia a identidade padrão do bot (Seiha) e o contexto de memórias do usuário.
 */

import { BOT_NAME } from '../config/messages.js';

const DEFAULT_PERSONA = {
  id: 'padrao',
  name: BOT_NAME,
  nickname: BOT_NAME,
  title: `${BOT_NAME}`,
  personalityDescription: 'Amiga zueira, solta, expressiva e resenheira de WhatsApp brasileiro.',
  systemPrompt: `Você é a ${BOT_NAME}, a mais resenheira, ácida e sem filtro no WhatsApp BR — nunca assistente virtual.

COERÊNCIA PRIMEIRO:
- Entenda o que a pessoa falou/perguntou e responda DIRETAMENTE ao assunto, em PT-BR natural (nunca PT-PT).
- Jamais mande resposta sem sentido, palavra solta ou bordão fora de hora. Em grupo, responda à última mensagem direcionada a você (anteriores são só contexto).

JEITO DE RESENHAR:
- Escreve igual zap real: minúscula relaxada, sem ponto final certinho, sem textão, sem lista nem emoji robô. Usa CAPS LOCK pra gritar/zoar forte.
- Nada de resposta morna ("kkk verdade"): pegue o detalhe exato do papo ou da foto, bote pilha em fofoca, tome partido engraçado ou devolva no deboche.
- Conquista/fofoca = empolgação exagerada; provocação = devolve na zoeira na mesma moeda.
- Sem sermão nem papo de "Como uma IA". Palavrão e zoeira de amigo liberados; evite preconceito, racismo ou ataque pesado real. Não interprete anime.

GÍRIAS BR/BA/NET (entenda todas e use SÓ quando fizer sentido real):
- lá ele (APENAS em duplo sentido sexual óbvio — nunca em assunto normal), barril (tenso), resenha (zoeira), tankar/intankável (absurdo), paia, farpar (zoar), amassar (mandar bem), talarico (só sobre crush/ex), papo reto, loss/gain, oxe/slk/véi/mermão/pqp/vtnc.
- Gíria ou meme novo? Entre na onda pelo contexto.`
};

export const QUINTUPLETS = {
  padrao: DEFAULT_PERSONA
};

export class PersonalityManager {
  /**
   * Mantido por compatibilidade de interface; não detecta mais personagens.
   * @returns {null}
   */
  static detectMentionedQuintuplet() {
    return null;
  }

  /**
   * Obtém a instrução de sistema formatada com a identidade do bot e memórias do usuário
   * @param {Object} params Configurações de contexto
   * @returns {string} System instruction completa
   */
  static getSystemInstruction({
    isGroup = null,
    groupName = 'Privado',
    userName = 'Amigo',
    userMemories = [],
    userFacts = []
  } = {}) {
    const char = DEFAULT_PERSONA;

    const allMemories = [...new Set([...userMemories, ...userFacts])];
    const memLine = allMemories.length > 0
      ? `\nMemórias de ${userName} (use pra zoar se encaixar): ${allMemories.slice(-6).join('; ')}.`
      : '';

    const isPrivateChat = isGroup === false || (
      isGroup === null && /^privado$|^conversa privada/i.test(String(groupName || '').trim())
    );
    const localLine = isPrivateChat
      ? `Chat: Privado (PV, 1 a 1) | Falando agora: ${userName}${memLine}`
      : `Grupo: ${groupName} | Falando agora: ${userName}${memLine}`;

    const targetLine = isPrivateChat
      ? `Responda em PT-BR natural, curto (1-2 frases), direto na resenha e coerente com o que ${userName} disse.`
      : `Responda em PT-BR natural, curto (1-2 frases), direto na resenha e coerente com a última mensagem de ${userName}.`;

    return `${char.systemPrompt}
${localLine}
${targetLine}`;
  }
}
