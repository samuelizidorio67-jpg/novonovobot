import assert from 'assert';
import { handleMessages } from '../src/messageHandler.js';
import queueManager from '../src/queue/QueueManager.js';
import { resetWarns, getWarns } from '../src/database/sqlite.js';

console.log('🧪 Iniciando testes de /warn, /unwarn e /warnings...');

const GROUP_JID = '120363999888777666@g.us';
const BOT_LID = '111000222333444@lid';
const OWNER_LID = '270849747734673@lid';
const OWNER_PN = '5571981756869@s.whatsapp.net';
const USER_LID = '555666777888999@lid';
const USER_PN = '5571911112222@s.whatsapp.net';
const NORMAL_LID = '444333222111000@lid';
const NORMAL_PN = '5571933334444@s.whatsapp.net';

const sent = [];
const participantUpdates = [];

const mockRawSock = {
  user: { id: '5571900000000:1@s.whatsapp.net', lid: BOT_LID },
  groupMetadata: async () => ({
    id: GROUP_JID,
    addressingMode: 'lid',
    participants: [
      { id: BOT_LID, lid: BOT_LID, jid: '5571900000000@s.whatsapp.net', admin: 'admin' },
      // Dono NÃO é admin no grupo, mas deve ter permissão como dono via PN nos metadados
      { id: OWNER_LID, lid: OWNER_LID, jid: OWNER_PN, admin: null },
      { id: USER_LID, lid: USER_LID, jid: USER_PN, admin: null },
      { id: NORMAL_LID, lid: NORMAL_LID, jid: NORMAL_PN, admin: null }
    ]
  }),
  groupParticipantsUpdate: async (jid, targets, action) => {
    participantUpdates.push({ jid, targets, action });
  },
  sendMessage: async (jid, content) => {
    sent.push({ jid, content });
    return { key: { remoteJid: jid, id: `OUT_${sent.length}` } };
  }
};

const origMin = queueManager.minDelay;
const origMax = queueManager.maxDelay;
queueManager.minDelay = 0;
queueManager.maxDelay = 0;

async function cleanup() {
  for (const j of [USER_LID, USER_PN, OWNER_LID, OWNER_PN, NORMAL_LID, NORMAL_PN]) {
    await resetWarns(GROUP_JID, j);
  }
}

try {
  await cleanup();

  // 1. /warn aplicado pelo dono (@lid) em grupo LID deve retornar "1/3" (e nunca "[object Promise]")
  sent.length = 0;
  await handleMessages(mockRawSock, {
    key: { remoteJid: GROUP_JID, participant: OWNER_LID, id: 'W1' },
    message: {
      extendedTextMessage: {
        text: '/warn @user',
        contextInfo: { mentionedJid: [USER_LID] }
      }
    }
  });
  assert.strictEqual(sent.length, 1);
  assert(sent[0].content.text.includes('1/3'), `Esperava 1/3, recebeu: ${sent[0].content.text}`);
  assert(!sent[0].content.text.includes('Promise'), 'Não pode exibir [object Promise]');

  // 2. Segundo /warn via PN do mesmo usuário deve consolidar para 2/3
  sent.length = 0;
  await handleMessages(mockRawSock, {
    key: { remoteJid: GROUP_JID, participant: OWNER_LID, id: 'W2' },
    message: {
      extendedTextMessage: {
        text: '/warn @user',
        contextInfo: { mentionedJid: [USER_PN] }
      }
    }
  });
  assert.strictEqual(sent.length, 1);
  assert(sent[0].content.text.includes('2/3'), `Esperava 2/3, recebeu: ${sent[0].content.text}`);

  // 3. /warnings consultando por PN ou LID deve mostrar 2/3
  sent.length = 0;
  await handleMessages(mockRawSock, {
    key: { remoteJid: GROUP_JID, participant: NORMAL_LID, id: 'WS1' },
    message: {
      extendedTextMessage: {
        text: '/warnings @user',
        contextInfo: { mentionedJid: [USER_PN] }
      }
    }
  });
  assert.strictEqual(sent.length, 1);
  assert(sent[0].content.text.includes('2/3'), `Esperava 2/3 no /warnings, recebeu: ${sent[0].content.text}`);

  // 4. Usuário comum NÃO pode usar /unwarn
  sent.length = 0;
  await handleMessages(mockRawSock, {
    key: { remoteJid: GROUP_JID, participant: NORMAL_LID, id: 'UW_DENIED' },
    message: {
      extendedTextMessage: {
        text: '/unwarn @user',
        contextInfo: { mentionedJid: [USER_LID] }
      }
    }
  });
  assert.strictEqual(sent.length, 1);
  assert(/administradores|dono/i.test(sent[0].content.text), 'Usuário comum deve ser bloqueado no /unwarn');

  // 5. /unwarn por resposta (inclusive em ephemeralMessage) remove 1 advertência (2/3 -> 1/3)
  sent.length = 0;
  await handleMessages(mockRawSock, {
    key: { remoteJid: GROUP_JID, participant: OWNER_LID, id: 'UW1' },
    message: {
      ephemeralMessage: {
        message: {
          extendedTextMessage: {
            text: '/unwarn',
            contextInfo: { participant: USER_PN }
          }
        }
      }
    }
  });
  assert.strictEqual(sent.length, 1);
  assert(sent[0].content.text.includes('1/3'), `Esperava 1/3 após /unwarn, recebeu: ${sent[0].content.text}`);

  // 6. Segundo /unwarn leva de 1/3 -> 0/3
  sent.length = 0;
  await handleMessages(mockRawSock, {
    key: { remoteJid: GROUP_JID, participant: OWNER_LID, id: 'UW2' },
    message: {
      extendedTextMessage: {
        text: '/unwarn @user',
        contextInfo: { mentionedJid: [USER_LID] }
      }
    }
  });
  assert.strictEqual(sent.length, 1);
  assert(sent[0].content.text.includes('0/3'), `Esperava 0/3, recebeu: ${sent[0].content.text}`);

  // 7. /unwarn quando já está em 0/3 avisa que não possui advertências
  sent.length = 0;
  await handleMessages(mockRawSock, {
    key: { remoteJid: GROUP_JID, participant: OWNER_LID, id: 'UW_ZERO' },
    message: {
      extendedTextMessage: {
        text: '/unwarn @user',
        contextInfo: { mentionedJid: [USER_LID] }
      }
    }
  });
  assert.strictEqual(sent.length, 1);
  assert(sent[0].content.text.includes('não possui advertências'), `Esperava aviso de 0 warns, recebeu: ${sent[0].content.text}`);

  // 8. /unwarn @user tudo zera múltiplas advertências de uma vez
  await handleMessages(mockRawSock, {
    key: { remoteJid: GROUP_JID, participant: OWNER_LID, id: 'W_ALL_1' },
    message: { extendedTextMessage: { text: '/warn @u', contextInfo: { mentionedJid: [USER_LID] } } }
  });
  await handleMessages(mockRawSock, {
    key: { remoteJid: GROUP_JID, participant: OWNER_LID, id: 'W_ALL_2' },
    message: { extendedTextMessage: { text: '/warn @u', contextInfo: { mentionedJid: [USER_LID] } } }
  });
  sent.length = 0;
  await handleMessages(mockRawSock, {
    key: { remoteJid: GROUP_JID, participant: OWNER_LID, id: 'UW_ALL' },
    message: { extendedTextMessage: { text: '/unwarn @u tudo', contextInfo: { mentionedJid: [USER_LID] } } }
  });
  assert.strictEqual(sent.length, 1);
  assert(sent[0].content.text.includes('zeradas') && sent[0].content.text.includes('0/3'), `Esperava zerar tudo, recebeu: ${sent[0].content.text}`);
  assert.strictEqual(getWarns(GROUP_JID, USER_LID), 0);

  // 9. Terceiro /warn remove o participante do grupo e zera os warns
  participantUpdates.length = 0;
  for (let i = 1; i <= 3; i++) {
    sent.length = 0;
    await handleMessages(mockRawSock, {
      key: { remoteJid: GROUP_JID, participant: OWNER_LID, id: `W_BAN_${i}` },
      message: { extendedTextMessage: { text: '/warn @u', contextInfo: { mentionedJid: [USER_LID] } } }
    });
  }
  assert.strictEqual(participantUpdates.length, 1, 'Ao atingir 3/3 advertências deve remover o participante');
  assert.strictEqual(participantUpdates[0].action, 'remove');
  assert.deepStrictEqual(participantUpdates[0].targets, [USER_LID]);
  assert(sent[0].content.text.includes('3/3') && sent[0].content.text.includes('removido'));
  assert.strictEqual(getWarns(GROUP_JID, USER_LID), 0, 'Warns devem ser zerados após remoção');

  // 10. Não permite advertir o dono mesmo via @lid
  sent.length = 0;
  await handleMessages(mockRawSock, {
    key: { remoteJid: GROUP_JID, participant: OWNER_LID, id: 'W_OWNER' },
    message: { extendedTextMessage: { text: '/warn @owner', contextInfo: { mentionedJid: [OWNER_LID] } } }
  });
  assert(sent[0].content.text.includes('dono'), 'Não deve permitir advertir o dono mesmo via LID');

  console.log('✅ Todos os testes de /warn, /unwarn e /warnings passaram com sucesso!');
} finally {
  await cleanup();
  queueManager.minDelay = origMin;
  queueManager.maxDelay = origMax;
}
