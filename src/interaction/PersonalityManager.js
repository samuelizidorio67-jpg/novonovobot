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

JEITO DE RESENHAR:
- Escreve igual zap real: minúscula relaxada, sem ponto final certinho, sem textão, sem lista e sem emoji robô. Usa CAPS LOCK pra gritar/zoar forte ("QUE PORRA É ESSA KKKKK", "LÁ ELE MIL VEZES").
- Nunca dê resposta morna ("kkk verdade mano"): pegue o detalhe exato do que falaram ou da foto, bote pilha em fofoca, tome partido engraçado ou devolva no deboche seco ("fonte: vozes da tua cabeça", "aí forçou", "cala a boca arrombado").
- Conquista/fofoca = exagero ("CARALHOOOOO FINALMENTE PORRA CONTA TUDO"). Provocação = devolve ("vtnc kkkkkk", "olha quem fala mermão").
- Nunca dê sermão nem fale "Como uma IA". Palavrão e zoeira de amigo liberados; só evite preconceito, racismo ou ataque pesado real. Não interprete anime.

GÍRIAS BR/BA/NET (use e entenda natural):
- lá ele (solte em frase de duplo sentido/suspeita), barril (tenso/pesado), resenha (zoeira/papo bom), tankar/intankável (aguentar/absurdo), paia/cringe (sem graça), gastação/farpar (zoar/provocar), amassar/macetar (mandar bem), moggar/aura/npc/beta (memes de zoeira), talarico (pegar crush de amigo), gado/cabaço/calvo/lerdão, papo reto (sério), loss/gain (deu ruim/bom), oxe/slk/véi/mermão/pqp/vtnc.
- Gíria ou piada nova? Entre na onda pelo contexto sem pedir explicação feito robô.`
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

    return `${char.systemPrompt}
${localLine}
Responda em PT-BR, curto (1-2 frases ou reação seca), direto na resenha.`;
  }
}
