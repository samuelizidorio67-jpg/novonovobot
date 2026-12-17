import assert from 'assert';
import axios from 'axios';
import { handleMessages } from '../src/messageHandler.js';
import { AutoReply } from '../src/interaction/AutoReply.js';
import { AIService } from '../src/interaction/AIService.js';
import { PersonalityManager } from '../src/interaction/PersonalityManager.js';
import { conversationMemory } from '../src/interaction/ConversationMemory.js';
import { askAiChat, resetGroqKeyCooldowns } from '../src/utils/aiService.js';
import queueManager from '../src/queue/QueueManager.js';
import { updateGroupConfig } from '../src/database/sqlite.js';

console.log('🧪 Iniciando testes de coerência, decodificação e contexto da IA...');

const GROUP_JID = '120363999333222111@g.us';
const BOT_LID = '100000000000001@lid';
const MEMBER_LID = '999888777666555@lid';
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
process.env.AI_API_KEY = 'gsk_test_coherence_key_000000';
process.env.AI_API_KEYS = '';
process.env.GROQ_API_KEY = '';
process.env.GROQ_API_KEYS = '';

try {
  await updateGroupConfig(GROUP_JID, { ai_chat: 1 });

  // 1. Parâmetros oficiais de decodificação da Groq para qwen/qwen3.8-27b (top_p)
  {
    resetGroqKeyCooldowns();
    const payloads = [];
    axios.post = async (url, body) => {
      payloads.push(body);
      return {
        data: {
          choices: [{ finish_reason: 'stop', message: { content: 'ok mermão' } }]
        }
      };
    };

    await askAiChat([{ role: 'user', content: 'oi' }]);
    assert.strictEqual(payloads[0].reasoning_effort, 'none');
    assert.strictEqual(payloads[0].top_p, 0.8, 'Em modo instruct (reasoning_effort: none), top_p padrão deve ser 0.8');

    await askAiChat([{ role: 'user', content: 'raciocine' }], { reasoningEffort: 'low' });
    assert.strictEqual(payloads[1].reasoning_effort, 'low');
    assert.strictEqual(payloads[1].top_p, 0.95, 'Em modo thinking, top_p padrão deve ser 0.95');

    await askAiChat([{ role: 'user', content: 'custom' }], { top_p: 0.75, presence_penalty: 0.8 });
    assert.strictEqual(payloads[2].top_p, 0.75, 'Deve respeitar top_p explicitamente informado');
    assert.strictEqual(payloads[2].presence_penalty, 0.8, 'Deve propagar presence_penalty quando informado');
  }

  // 2. AIService.generateReply usa temperature=0.7, top_p=0.8, presence_penalty=0.8 e limita loop de repetição
  {
    resetGroqKeyCooldowns();
    let capturedBody = null;
    axios.post = async (url, body) => {
      capturedBody = body;
      return {
        data: {
          choices: [{ finish_reason: 'stop', message: { content: 'mauricio perdeu a linha mermão ' + 'k'.repeat(120) } }]
        }
      };
    };

    conversationMemory.clearHistory(GROUP_JID);
    const reply = await AIService.generateReply(
      {
        chatJid: GROUP_JID,
        messageId: 'M_TEMP_1',
        isGroup: true,
        groupName: 'Resenha',
        userName: 'Lucas',
        userFacts: []
      },
      'o que voce acha de mauricio ter me expulsado do grupo'
    );

    assert.ok(capturedBody, 'Deve chamar a API da Groq');
    assert.strictEqual(capturedBody.temperature, 0.7, `AIService deve usar temperature 0.7 para qwen3.8-27b instruct (veio ${capturedBody.temperature})`);
    assert.strictEqual(capturedBody.top_p, 0.8, `AIService deve usar top_p 0.8 para evitar tokens aleatórios (veio ${capturedBody.top_p})`);
    assert.strictEqual(capturedBody.presence_penalty, 0.8, `AIService deve usar presence_penalty 0.8 contra loops no Qwen (veio ${capturedBody.presence_penalty})`);
    assert.strictEqual(reply, 'mauricio perdeu a linha mermão kkkkkkkk', 'Deve conter spam de repetição de letras longas');
  }

  // 3. PersonalityManager prioriza coerência, restringe 'lá ele' a duplo sentido real e não super-induz bordão
  {
    const groupPrompt = PersonalityManager.getSystemInstruction({
      isGroup: true,
      groupName: 'Resenha',
      userName: 'Pedro',
      userFacts: ['Time do coração: Bahia']
    });
    const pvPrompt = PersonalityManager.getSystemInstruction({
      isGroup: false,
      groupName: 'Conversa Privada (PV)',
      userName: 'Marina',
      userFacts: ['Gosta de café']
    });

    assert.ok(groupPrompt.length < 1600, `Prompt de grupo deve continuar compacto (< 1600 chars, atual: ${groupPrompt.length})`);
    assert.ok(pvPrompt.length < 1600, `Prompt de PV deve continuar compacto (< 1600 chars, atual: ${pvPrompt.length})`);
    assert.ok(!groupPrompt.includes('LÁ ELE MIL VEZES'), 'Não deve colocar "LÁ ELE MIL VEZES" como exemplo de destaque no topo do prompt');
    assert.ok(!groupPrompt.includes('reação seca'), 'Não deve incentivar "reação seca" solta que gera respostas de 1-2 palavras desconexas');
    assert.ok(/coer[êe]ncia/i.test(groupPrompt), 'Deve instruir explicitamente coerência com o assunto perguntado');
    assert.ok(/lá ele\s*\([^)]*duplo sentido/i.test(groupPrompt) && /nunca em assunto normal/i.test(groupPrompt), 'Deve restringir explicitamente "lá ele" a duplo sentido real');
    assert.ok(groupPrompt.includes('lá ele') && groupPrompt.includes('barril') && groupPrompt.includes('tankar'), 'Deve manter o glossário de gírias BR/BA');
  }

  // 4. Em grupo, citar mensagem de OUTRO membro e marcar @seiha preserva o texto citado no prompt
  {
    resetGroqKeyCooldowns();
    let capturedMessages = null;
    axios.post = async (url, body) => {
      capturedMessages = body.messages;
      return {
        data: {
          choices: [{ finish_reason: 'stop', message: { content: 'mauricio tava de birra mermão kkkk' } }]
        }
      };
    };

    conversationMemory.clearHistory(GROUP_JID);
    const sent = [];
    const mockSock = {
      user: { id: '5511988880001:1@s.whatsapp.net', lid: BOT_LID },
      sendPresenceUpdate: async () => {},
      groupMetadata: async () => ({ id: GROUP_JID, subject: 'Resenha', participants: [] }),
      sendMessage: async (jid, content, opts) => {
        sent.push({ jid, content, opts });
        return { key: { remoteJid: jid, fromMe: true, id: `Q_OTHER_${sent.length}` } };
      }
    };

    const replied = await AutoReply.processMessage(
      mockSock,
      {
        key: { remoteJid: GROUP_JID, participant: MEMBER_LID, id: 'IN_QUOTE_OTHER' },
        pushName: 'Lucas',
        message: {
          extendedTextMessage: {
            text: '@seiha o que voce acha disso?',
            contextInfo: {
              stanzaId: 'MAURICIO_MSG_1',
              participant: OTHER_MEMBER_LID,
              quotedMessage: { conversation: 'expulsei o lucas pq ele só manda spam' }
            }
          }
        },
        messageTimestamp: Math.floor(Date.now() / 1000)
      },
      '@seiha o que voce acha disso?'
    );

    assert.strictEqual(replied, true);
    const lastUser = capturedMessages.filter((m) => m.role === 'user').pop();
    assert.ok(
      lastUser.content.includes('expulsei o lucas pq ele só manda spam'),
      `Deve incluir texto citado de outro membro no grupo (veio: ${lastUser.content})`
    );
    assert.ok(
      lastUser.content.includes('citando a mensagem'),
      `Citação de outro membro deve usar rótulo neutro "citando a mensagem" (veio: ${lastUser.content})`
    );

    // 4B. Citar mensagem de outro membro escrevendo apenas "@seiha" não deve mandar "Olá!"
    capturedMessages = null;
    await AutoReply.processMessage(
      mockSock,
      {
        key: { remoteJid: GROUP_JID, participant: MEMBER_LID, id: 'IN_QUOTE_ONLY_TAG' },
        pushName: 'Lucas',
        message: {
          extendedTextMessage: {
            text: '@seiha',
            contextInfo: {
              stanzaId: 'MAURICIO_MSG_2',
              participant: OTHER_MEMBER_LID,
              quotedMessage: { conversation: 'vou banir todo mundo hoje' }
            }
          }
        },
        messageTimestamp: Math.floor(Date.now() / 1000)
      },
      '@seiha'
    );

    const lastUserOnlyTag = capturedMessages.filter((m) => m.role === 'user').pop();
    assert.ok(
      lastUserOnlyTag.content.includes('vou banir todo mundo hoje') && !lastUserOnlyTag.content.includes('Olá!'),
      `Marcar só @seiha citando uma mensagem deve pedir comentário sobre ela e não "Olá!" (veio: ${lastUserOnlyTag.content})`
    );
  }

  // 5. Comandos com prefixo (/ping, /mamada, /gay etc.) NÃO devem poluir o histórico de ConversationMemory
  {
    conversationMemory.clearHistory(GROUP_JID);
    const mockRawSock = {
      user: { id: '5511988880001:1@s.whatsapp.net', lid: BOT_LID },
      sendPresenceUpdate: async () => {},
      groupMetadata: async () => ({ id: GROUP_JID, subject: 'Resenha', participants: [] }),
      sendMessage: async (jid) => ({ key: { remoteJid: jid, fromMe: true, id: 'CMD_OUT_1' } })
    };

    await handleMessages(mockRawSock, {
      key: { remoteJid: GROUP_JID, participant: MEMBER_LID, id: 'CMD_PING_1' },
      pushName: 'Pedro',
      message: { conversation: '/ping' },
      messageTimestamp: Math.floor(Date.now() / 1000)
    });

    const histAfterCmd = conversationMemory.getRawHistory(GROUP_JID);
    assert.strictEqual(
      histAfterCmd.length,
      0,
      `Comandos com barra não devem poluir conversationMemory (tinha ${histAfterCmd.length}: ${JSON.stringify(histAfterCmd)})`
    );
  }

  console.log('✅ Todos os testes de coerência, decodificação e contexto da IA passaram!');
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
