import assert from 'assert';
import axios from 'axios';
import { handleMessages } from '../src/messageHandler.js';
import { AutoReply } from '../src/interaction/AutoReply.js';
import { AIService } from '../src/interaction/AIService.js';
import { conversationMemory } from '../src/interaction/ConversationMemory.js';
import { askAiChat, GROQ_MODEL, resetGroqKeyCooldowns, getConfiguredGroqKeys } from '../src/utils/aiService.js';
import { PersonalityManager } from '../src/interaction/PersonalityManager.js';
import queueManager from '../src/queue/QueueManager.js';
import { updateGroupConfig } from '../src/database/sqlite.js';

console.log('🧪 Iniciando testes de confiabilidade de AutoReply e fallback da IA...');

const GROUP_JID = '120363999111222333@g.us';
const BOT_PN_WITH_9 = '5571981756869@s.whatsapp.net';
const BOT_PN_WITHOUT_9 = '557181756869@s.whatsapp.net';
const BOT_LID = '270849747734673@lid';
const MEMBER_LID = '999888777666555@lid';
const MEMBER_PN = '5571944445555@s.whatsapp.net';
const OTHER_MEMBER_LID = '444333222111000@lid';

const origPost = axios.post;
const origMin = queueManager.minDelay;
const origMax = queueManager.maxDelay;
const origApiKey = process.env.AI_API_KEY;
const origApiKeys = process.env.AI_API_KEYS;
const origGroqKey = process.env.GROQ_API_KEY;
const origGroqKeys = process.env.GROQ_API_KEYS;

queueManager.minDelay = 0;
queueManager.maxDelay = 0;
process.env.AI_API_KEY = '';
process.env.AI_API_KEYS = '';
process.env.GROQ_API_KEY = '';
process.env.GROQ_API_KEYS = '';

try {
  await updateGroupConfig(GROUP_JID, { ai_chat: 1 });

  // =========================================================================
  // 1. GROQ EXCLUSIVAMENTE NO QWEN 3.8 27B (SEM TROCAR DE MODELO)
  //    + reasoning_effort: 'none', retry em resposta vazia e retry curto de TPM
  // =========================================================================
  {
    assert.strictEqual(GROQ_MODEL, 'qwen/qwen3.8-27b');

    // 1A. Em 429 longo (TPD), não deve chamar nenhum outro modelo (mantém só qwen/qwen3.8-27b)
    const calledModels = [];
    const payloads = [];
    axios.post = async (url, body) => {
      calledModels.push(body.model);
      payloads.push(body);
      const err = new Error('Request failed with status code 429');
      err.response = {
        status: 429,
        headers: {},
        data: {
          error: {
            message: 'Rate limit reached for model `qwen/qwen3.8-27b` on tokens per day (TPD): Limit 200000, Used 199800, Requested 900. Please try again in 3m57s.',
            code: 'rate_limit_exceeded'
          }
        }
      };
      throw err;
    };

    await assert.rejects(
      () => askAiChat([{ role: 'user', content: 'oi' }], { temperature: 0.9, max_tokens: 160 }),
      (err) => err.status === 429
    );
    assert.deepStrictEqual(calledModels, ['qwen/qwen3.8-27b'], 'Deve usar exclusivamente qwen/qwen3.8-27b sem cair para outros modelos');
    assert.strictEqual(payloads[0].reasoning_effort, 'none', 'qwen/qwen3.8-27b deve usar reasoning_effort: none para não desperdiçar tokens');
    resetGroqKeyCooldowns();
  }

  // 1A-bis. Rotação automática entre múltiplas chaves Groq (AI_API_KEY separadas por vírgula)
  //         sempre no qwen/qwen3.8-27b, pulando chave em cooldown de 429!
  {
    resetGroqKeyCooldowns();
    process.env.AI_API_KEY = 'gsk_chave_primaria_111111, gsk_chave_secundaria_222222';
    const keysList = getConfiguredGroqKeys();
    assert.strictEqual(keysList[0], 'gsk_chave_primaria_111111');
    assert.strictEqual(keysList[1], 'gsk_chave_secundaria_222222');
    assert.ok(keysList.length >= 3, 'Deve incluir as chaves configuradas + chave reserva sem duplicar');

    const usedAuths = [];
    axios.post = async (url, body, config) => {
      assert.strictEqual(body.model, 'qwen/qwen3.8-27b', 'Rotação deve manter exclusivamente qwen/qwen3.8-27b');
      const auth = config?.headers?.Authorization || '';
      usedAuths.push(auth);

      if (auth.includes('gsk_chave_primaria_111111')) {
        const err = new Error('Request failed with status code 429');
        err.response = {
          status: 429,
          headers: {},
          data: {
            error: {
              message: 'Rate limit reached for model `qwen/qwen3.8-27b` on tokens per day (TPD). Please try again in 5m10s.',
              code: 'rate_limit_exceeded'
            }
          }
        };
        throw err;
      }

      return {
        data: {
          choices: [{ finish_reason: 'stop', message: { content: 'fala mermão, chave 2 na área kkk' } }]
        }
      };
    };

    const r1 = await askAiChat([{ role: 'user', content: 'salve' }], { temperature: 0.9, max_tokens: 160 });
    assert.strictEqual(r1, 'fala mermão, chave 2 na área kkk', 'Deve rotacionar automaticamente para a 2ª chave Groq quando a 1ª bater 429');
    assert.deepStrictEqual(usedAuths, [
      'Bearer gsk_chave_primaria_111111',
      'Bearer gsk_chave_secundaria_222222'
    ]);

    // Próxima chamada enquanto chave 1 está em cooldown deve ir direto para chave 2 sem desperdiçar chamada na chave 1
    usedAuths.length = 0;
    const r2 = await askAiChat([{ role: 'user', content: 'e ai' }], { temperature: 0.9, max_tokens: 160 });
    assert.strictEqual(r2, 'fala mermão, chave 2 na área kkk');
    assert.deepStrictEqual(usedAuths, ['Bearer gsk_chave_secundaria_222222'], 'Deve pular chave em cooldown 429 direto para a chave saudável');

    process.env.AI_API_KEY = '';
    resetGroqKeyCooldowns();
  }

  // 1A-ter. Prompt da personalidade deve manter glossário de gírias e continuar compacto (< 1600 chars)
  {
    const sysPrompt = PersonalityManager.getSystemInstruction({
      groupName: 'Resenha',
      userName: 'Pedro',
      userFacts: ['Time do coração: Bahia']
    });
    assert.ok(sysPrompt.length < 1600, `System prompt deve continuar enxuto para economizar tokens (atual: ${sysPrompt.length} chars)`);
    assert.ok(sysPrompt.includes('Seiha') && sysPrompt.includes('Pedro') && sysPrompt.includes('Bahia'));
    assert.ok(sysPrompt.includes('lá ele') && sysPrompt.includes('barril') && sysPrompt.includes('tankar'), 'Deve conter glossário de gírias BR/BA/internet');
  }

  // 1B. Se qwen/qwen3.8-27b devolver content vazio em 220 tokens, tenta 1x com 350 tokens no mesmo modelo
  {
    const calledModels = [];
    const tokenCaps = [];
    let attempt = 0;
    axios.post = async (url, body) => {
      attempt++;
      calledModels.push(body.model);
      tokenCaps.push(body.max_completion_tokens);
      if (attempt === 1) {
        return {
          data: {
            choices: [{ finish_reason: 'length', message: { content: '' } }]
          }
        };
      }
      return {
        data: {
          choices: [{ finish_reason: 'stop', message: { content: 'oxe fala direito mermão kkk' } }]
        }
      };
    };

    const reply = await askAiChat([{ role: 'user', content: 'e ai' }], { temperature: 0.9, max_tokens: 220 });
    assert.strictEqual(reply, 'oxe fala direito mermão kkk', 'Deve repetir com 350 tokens no qwen/qwen3.8-27b se vier vazio');
    assert.deepStrictEqual(calledModels, ['qwen/qwen3.8-27b', 'qwen/qwen3.8-27b']);
    assert.deepStrictEqual(tokenCaps, [220, 350]);
  }

  // 1C. Em 429 curto (rajada TPM <= 6s), aguarda brevemente e tenta novamente no qwen/qwen3.8-27b
  {
    resetGroqKeyCooldowns();
    let totalCalls = 0;
    axios.post = async (url, body) => {
      totalCalls++;
      assert.strictEqual(body.model, 'qwen/qwen3.8-27b');
      if (totalCalls === 1) {
        const err = new Error('Request failed with status code 429');
        err.response = {
          status: 429,
          headers: {},
          data: {
            error: {
              message: 'Rate limit reached for model `qwen/qwen3.8-27b` on tokens per minute (TPM). Please try again in 50ms.',
              code: 'rate_limit_exceeded'
            }
          }
        };
        throw err;
      }
      return {
        data: {
          choices: [{ finish_reason: 'stop', message: { content: 'voltei mermão kkk' } }]
        }
      };
    };

    const reply = await askAiChat([{ role: 'user', content: 'alo?' }], { temperature: 0.9, max_tokens: 220 });
    assert.strictEqual(reply, 'voltei mermão kkk', 'Deve esperar o retry-after curto e responder em rajada TPM');
    assert.strictEqual(totalCalls, 2);
  }

  // 1D. Fluxo ponta a ponta: AutoReply -> AIService -> askAiChat com quotedText e paused quando falha
  {
    resetGroqKeyCooldowns();
    let capturedMessages = null;
    axios.post = async (url, body) => {
      assert.strictEqual(body.model, 'qwen/qwen3.8-27b');
      capturedMessages = body.messages;
      return {
        data: {
          choices: [{ finish_reason: 'stop', message: { content: 'claro q fui eu mermão kkkk' } }]
        }
      };
    };

    conversationMemory.clearHistory(GROUP_JID);
    const sent = [];
    const presences = [];
    const mockSock = {
      user: { id: '5571981756869:1@s.whatsapp.net', lid: BOT_LID },
      sendPresenceUpdate: async (state) => { presences.push(state); },
      groupMetadata: async () => ({ id: GROUP_JID, subject: 'Resenha', participants: [] }),
      sendMessage: async (jid, content, opts) => {
        sent.push({ jid, content, opts });
        return { key: { remoteJid: jid, fromMe: true, id: `E2E_${sent.length}` } };
      }
    };

    const ok = await AutoReply.processMessage(
      mockSock,
      {
        key: { remoteJid: GROUP_JID, participant: MEMBER_LID, id: 'IN_E2E_1' },
        pushName: 'Ana',
        message: {
          extendedTextMessage: {
            text: 'foi vc que disse isso?',
            contextInfo: {
              stanzaId: 'OLD_CMD_MSG',
              participant: BOT_LID,
              quotedMessage: { conversation: 'Você é 98% corno hoje!' }
            }
          }
        },
        messageTimestamp: Math.floor(Date.now() / 1000)
      },
      'foi vc que disse isso?'
    );

    assert.strictEqual(ok, true, 'Fluxo ponta a ponta deve responder');
    assert.strictEqual(sent[0].content.text, 'claro q fui eu mermão kkkk');
    const lastUserMsg = capturedMessages.filter((m) => m.role === 'user').pop();
    assert.ok(lastUserMsg.content.includes('98% corno'), 'Deve incluir o texto citado quando a msg do bot não estava no histórico recente');

    // Quando a API falha, deve limpar presença ('paused') e não travar em 'composing'
    resetGroqKeyCooldowns();
    presences.length = 0;
    axios.post = async () => {
      const err = new Error('503 Service Unavailable');
      err.response = { status: 503, data: { error: { message: 'overloaded' } } };
      throw err;
    };

    const failed = await AutoReply.processMessage(
      mockSock,
      {
        key: { remoteJid: GROUP_JID, participant: MEMBER_LID, id: 'IN_E2E_FAIL' },
        pushName: 'Ana',
        message: {
          extendedTextMessage: {
            text: 'responde ai',
            contextInfo: { stanzaId: 'E2E_1', participant: BOT_LID }
          }
        },
        messageTimestamp: Math.floor(Date.now() / 1000)
      },
      'responde ai'
    );
    assert.strictEqual(failed, false);
    assert.deepStrictEqual(presences, ['composing', 'paused'], 'Deve enviar paused se a IA falhar após composing');
  }

  // =========================================================================
  // 2. CONVERSATION MEMORY NÃO DUPLICA MENSAGEM ATUAL EM GRUPOS E LIMITA TAMANHO
  // =========================================================================
  {
    conversationMemory.clearHistory(GROUP_JID);
    const hugeText = 'a'.repeat(1200);
    conversationMemory.addMessage(GROUP_JID, {
      id: 'HUGE_1',
      sender: MEMBER_PN,
      senderName: 'Joao',
      text: hugeText,
      isBot: false
    });
    conversationMemory.addMessage(GROUP_JID, {
      id: 'CUR_1',
      sender: MEMBER_PN,
      senderName: 'Joao',
      text: 'cala a boca @seiha',
      isBot: false
    });

    const turns = conversationMemory.getMultiTurnMessages(
      GROUP_JID,
      'SYS',
      'cala a boca',
      10,
      { currentMessageId: 'CUR_1' }
    );

    const userTurns = turns.filter((t) => t.role === 'user');
    assert.strictEqual(userTurns.length, 2, `Não deve duplicar a mensagem atual no histórico do grupo (veio ${userTurns.length}: ${JSON.stringify(userTurns)})`);
    assert.ok(userTurns[0].content.length <= 320, `Mensagem antiga gigante deve ser truncada para economizar tokens (veio ${userTurns[0].content.length})`);
    assert.ok(userTurns[1].content.includes('cala a boca'), 'Última mensagem deve preservar o prompt limpo');
  }

  // =========================================================================
  // 3. DETECÇÃO DE RESPOSTA AO BOT EM TODOS OS CENÁRIOS REAIS DE WHATSAPP
  // =========================================================================
  const origGenReply = AIService.generateReply;
  let aiCallCount = 0;
  AIService.generateReply = async () => {
    aiCallCount++;
    return `resenha #${aiCallCount}`;
  };

  try {
    // 3A. Diferença do 9º dígito brasileiro (bot logado sem 9, citação veio com 9)
    {
      const sent = [];
      const mockSock = {
        user: { id: '557181756869:12@s.whatsapp.net' },
        sendPresenceUpdate: async () => {},
        groupMetadata: async () => ({ id: GROUP_JID, subject: 'Resenha', participants: [] }),
        sendMessage: async (jid, content, opts) => {
          sent.push({ jid, content, opts });
          return { key: { remoteJid: jid, fromMe: true, id: `OUT_BR9_${sent.length}` } };
        }
      };

      const replied = await AutoReply.processMessage(
        mockSock,
        {
          key: { remoteJid: GROUP_JID, participant: MEMBER_PN, id: 'IN_BR9' },
          pushName: 'Pedro',
          message: {
            extendedTextMessage: {
              text: 'duvido kkkk',
              contextInfo: {
                stanzaId: 'OLD_BOT_MSG_BR9',
                participant: BOT_PN_WITH_9
              }
            }
          },
          messageTimestamp: Math.floor(Date.now() / 1000)
        },
        'duvido kkkk'
      );

      assert.strictEqual(replied, true, 'Deve responder quando a citação tiver o 9º dígito brasileiro diferente do sock.user.id');
      assert.strictEqual(sent.length, 1);
    }

    // 3B. sock.user.lid AUSENTE + citação veio com @lid + stanzaId de mensagem antiga (pré-reinício) -> resolve via groupMetadata (com cache!)
    {
      const sent = [];
      let metadataCalls = 0;
      const mockSock = {
        user: { id: '557181756869:12@s.whatsapp.net' }, // sem lid!
        sendPresenceUpdate: async () => {},
        groupMetadata: async () => {
          metadataCalls++;
          return {
            id: GROUP_JID,
            subject: 'Grupo LID',
            addressingMode: 'lid',
            participants: [
              { id: BOT_LID, lid: BOT_LID, jid: BOT_PN_WITH_9, admin: null },
              { id: MEMBER_LID, lid: MEMBER_LID, jid: MEMBER_PN, admin: null },
              { id: OTHER_MEMBER_LID, lid: OTHER_MEMBER_LID, jid: '5571911112222@s.whatsapp.net', admin: null }
            ]
          };
        },
        sendMessage: async (jid, content, opts) => {
          sent.push({ jid, content, opts });
          return { key: { remoteJid: jid, fromMe: true, id: `OUT_LID_${sent.length}` } };
        }
      };

      // Primeiro: resposta a outro membro (NÃO bot) não deve acionar, mas resolve e cacheia o LID do bot
      const repliedOther = await AutoReply.processMessage(
        mockSock,
        {
          key: { remoteJid: GROUP_JID, participant: MEMBER_LID, id: 'IN_OTHER_LID' },
          pushName: 'Pedro',
          message: {
            extendedTextMessage: {
              text: 'e ai mano',
              contextInfo: { stanzaId: 'OTHER_MSG_1', participant: OTHER_MEMBER_LID }
            }
          },
          messageTimestamp: Math.floor(Date.now() / 1000)
        },
        'e ai mano'
      );
      assert.strictEqual(repliedOther, false, 'Não deve responder quando o usuário cita outro membro do grupo');

      // Segundo: resposta ao bot via @lid com stanzaId desconhecido (pré-reinício)
      const repliedBotLid = await AutoReply.processMessage(
        mockSock,
        {
          key: { remoteJid: GROUP_JID, participant: MEMBER_LID, id: 'IN_BOT_LID' },
          pushName: 'Pedro',
          message: {
            extendedTextMessage: {
              text: 'fala tu seiha',
              contextInfo: { stanzaId: 'PRE_RESTART_BOT_MSG', participant: BOT_LID }
            }
          },
          messageTimestamp: Math.floor(Date.now() / 1000)
        },
        'fala tu seiha'
      );
      assert.strictEqual(repliedBotLid, true, 'Deve responder citação em grupo @lid mesmo sem sock.user.lid preenchido');
      assert.strictEqual(sent.length, 1);
      assert.strictEqual(metadataCalls, 1, `groupMetadata deve ser cacheado (foi chamado ${metadataCalls} vezes)`);
    }

    // 3C. contextInfo.participant AUSENTE ou estranho, mas stanzaId é de uma mensagem enviada pelo bot (via QueueManager)
    {
      const sent = [];
      const rawSock = {
        user: { id: '5571981756869:1@s.whatsapp.net' },
        sendPresenceUpdate: async () => {},
        groupMetadata: async () => ({ id: GROUP_JID, subject: 'Resenha', participants: [] }),
        sendMessage: async (jid, content, opts) => {
          sent.push({ jid, content, opts });
          return { key: { remoteJid: jid, fromMe: true, id: `BOT_CMD_MSG_${sent.length}` } };
        }
      };
      const wrappedSock = queueManager.wrapSocket(rawSock);

      // Simula qualquer comando (/ship, /gay, /ia, etc.) enviando uma mensagem no grupo
      const cmdSent = await wrappedSock.sendMessage(GROUP_JID, { text: 'resultado do comando' });
      assert.strictEqual(cmdSent.key.id, 'BOT_CMD_MSG_1');

      // Agora alguém responde a essa mensagem, mas sem contextInfo.participant
      const repliedByStanza = await AutoReply.processMessage(
        wrappedSock,
        {
          key: { remoteJid: GROUP_JID, participant: MEMBER_PN, id: 'IN_STANZA_ONLY' },
          pushName: 'Ana',
          message: {
            extendedTextMessage: {
              text: 'mentira kkkk',
              contextInfo: { stanzaId: 'BOT_CMD_MSG_1' }
            }
          },
          messageTimestamp: Math.floor(Date.now() / 1000)
        },
        'mentira kkkk'
      );
      assert.strictEqual(repliedByStanza, true, 'Deve reconhecer citação a qualquer mensagem enviada pelo bot usando stanzaId');
      assert.strictEqual(sent.length, 2);
    }

    // 3D. Mensagem embrulhada em groupMentionedMessage passando por handleMessages
    {
      const sent = [];
      const mockRawSock = {
        user: { id: '5571981756869:1@s.whatsapp.net', lid: BOT_LID },
        sendPresenceUpdate: async () => {},
        groupMetadata: async () => ({ id: GROUP_JID, subject: 'Resenha', participants: [] }),
        sendMessage: async (jid, content, opts) => {
          sent.push({ jid, content, opts });
          return { key: { remoteJid: jid, fromMe: true, id: `OUT_WRAP_${sent.length}` } };
        }
      };

      await handleMessages(mockRawSock, {
        key: { remoteJid: GROUP_JID, participant: MEMBER_LID, id: 'IN_WRAPPED' },
        pushName: 'Lucas',
        message: {
          groupMentionedMessage: {
            message: {
              extendedTextMessage: {
                text: 'olha isso aqui kkkk',
                contextInfo: { stanzaId: 'SOME_BOT_ID', participant: BOT_LID }
              }
            }
          }
        },
        messageTimestamp: Math.floor(Date.now() / 1000)
      });

      assert.strictEqual(sent.length, 1, 'handleMessages deve desembrulhar groupMentionedMessage e acionar o AutoReply');
    }

    // 3E. Fallback de envio sem { quoted } caso sendMessage com quoted falhe
    {
      const sent = [];
      let attempts = 0;
      const mockSock = {
        user: { id: '5571981756869:1@s.whatsapp.net', lid: BOT_LID },
        sendPresenceUpdate: async () => {},
        groupMetadata: async () => ({ id: GROUP_JID, subject: 'Resenha', participants: [] }),
        sendMessage: async (jid, content, opts = {}) => {
          attempts++;
          if (opts.quoted) {
            throw new Error('bad-request');
          }
          sent.push({ jid, content, opts });
          return { key: { remoteJid: jid, fromMe: true, id: `OUT_FALLBACK_${sent.length}` } };
        }
      };

      const replied = await AutoReply.processMessage(
        mockSock,
        {
          key: { remoteJid: GROUP_JID, participant: MEMBER_LID, id: 'IN_QUOTE_FAIL' },
          pushName: 'Lucas',
          message: {
            extendedTextMessage: {
              text: 'responde ai',
              contextInfo: { stanzaId: 'X1', participant: BOT_LID }
            }
          },
          messageTimestamp: Math.floor(Date.now() / 1000)
        },
        'responde ai'
      );

      assert.strictEqual(replied, true, 'Deve enviar resposta sem quoted se o envio com quoted falhar');
      assert.strictEqual(attempts, 2);
      assert.strictEqual(sent.length, 1);
    }
  } finally {
    AIService.generateReply = origGenReply;
  }

  console.log('✅ Todos os testes de confiabilidade de AutoReply e fallback da IA passaram!');
} finally {
  axios.post = origPost;
  queueManager.minDelay = origMin;
  queueManager.maxDelay = origMax;
  process.env.AI_API_KEY = origApiKey;
  process.env.AI_API_KEYS = origApiKeys;
  process.env.GROQ_API_KEY = origGroqKey;
  process.env.GROQ_API_KEYS = origGroqKeys;
  resetGroqKeyCooldowns();
  await updateGroupConfig(GROUP_JID, { ai_chat: 1 });
}
