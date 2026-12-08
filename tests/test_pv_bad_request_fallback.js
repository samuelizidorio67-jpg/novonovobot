import assert from 'assert';
import queueManager, { isBadRequestError, getBrazilianPhoneVariant } from '../src/queue/QueueManager.js';
import { handleMessages } from '../src/messageHandler.js';

console.log('🧪 Iniciando testes de fallback PV (bad-request) e proteção de JID...');

function createBaileysBadRequestError() {
  const err = new Error('bad-request');
  err.data = 400;
  err.isBoom = true;
  err.isServer = true;
  err.output = {
    statusCode: 500,
    payload: {
      statusCode: 500,
      error: 'Internal Server Error',
      message: 'An internal server error occurred'
    },
    headers: {}
  };
  return err;
}

// 1. Detecção de erro 400 bad-request no formato exato do Baileys
assert.strictEqual(isBadRequestError(createBaileysBadRequestError()), true);
assert.strictEqual(isBadRequestError(new Error('Timed Out')), false);
assert.strictEqual(isBadRequestError({ data: 500, message: 'internal-server-error' }), false);

// 2. Variante de celular brasileiro com/sem 9º dígito
assert.strictEqual(
  getBrazilianPhoneVariant('557181756869@s.whatsapp.net'),
  '5571981756869@s.whatsapp.net',
  'Deve adicionar o 9º dígito em celular BR de 8 dígitos'
);
assert.strictEqual(
  getBrazilianPhoneVariant('5571981756869@s.whatsapp.net'),
  '557181756869@s.whatsapp.net',
  'Deve remover o 9º dígito em celular BR de 9 dígitos'
);
assert.strictEqual(
  getBrazilianPhoneVariant('557133334444@s.whatsapp.net'),
  null,
  'Telefone fixo não deve ganhar 9º dígito'
);
assert.strictEqual(
  getBrazilianPhoneVariant('120363421401668594@g.us'),
  null,
  'Grupo não deve gerar variante de telefone'
);

const origMin = queueManager.minDelay;
const origMax = queueManager.maxDelay;
queueManager.minDelay = 0;
queueManager.maxDelay = 0;

try {
  // 3. Fallback imediato PN (400 bad-request) -> LID + memorização do destino preferido
  queueManager.clearRoutingCache();
  queueManager.registerChatAliases(['270849747734673@lid', '557181756869@s.whatsapp.net']);

  const attempts1 = [];
  const sockFallbackLid = {
    sendMessage: async (jid, content) => {
      attempts1.push({ jid, text: content?.text });
      if (jid === '557181756869@s.whatsapp.net') {
        throw createBaileysBadRequestError();
      }
      return { key: { remoteJid: jid, id: 'OK_LID_1' } };
    }
  };

  const res1 = await queueManager.sendWithRetry(sockFallbackLid, '557181756869@s.whatsapp.net', { text: 'oi' }, {}, [50, 50, 50]);
  assert.strictEqual(res1.key.remoteJid, '270849747734673@lid', 'Deve entregar via @lid após bad-request no PN');
  assert.deepStrictEqual(
    attempts1.map((a) => a.jid),
    ['557181756869@s.whatsapp.net', '270849747734673@lid'],
    'Não deve repetir 3x no JID que deu 400 antes de usar o fallback'
  );

  // Próximo envio para o mesmo PN já deve ir direto ao LID memorizado
  attempts1.length = 0;
  const res2 = await queueManager.sendWithRetry(sockFallbackLid, '557181756869@s.whatsapp.net', { text: 'oi 2' }, {}, [50, 50, 50]);
  assert.strictEqual(res2.key.remoteJid, '270849747734673@lid');
  assert.deepStrictEqual(attempts1.map((a) => a.jid), ['270849747734673@lid'], 'Deve usar destino memorizado de primeira');

  // 4. Fallback para variante BR com 9º dígito quando não há LID
  queueManager.clearRoutingCache();
  const attemptsBr = [];
  const sockFallbackBr = {
    sendMessage: async (jid) => {
      attemptsBr.push(jid);
      if (jid === '557181756869@s.whatsapp.net') {
        throw createBaileysBadRequestError();
      }
      return { key: { remoteJid: jid, id: 'OK_BR_9' } };
    }
  };
  const resBr = await queueManager.sendWithRetry(sockFallbackBr, '557181756869@s.whatsapp.net', { text: 'teste br' }, {}, [50, 50, 50]);
  assert.strictEqual(resBr.key.remoteJid, '5571981756869@s.whatsapp.net', 'Deve cair para a variante BR com 9º dígito');
  assert.deepStrictEqual(attemptsBr, ['557181756869@s.whatsapp.net', '5571981756869@s.whatsapp.net']);

  // 5. Sem fallback bem-sucedido, bad-request falha rápido (não faz 3 retries lentos)
  queueManager.clearRoutingCache();
  let groupAttempts = 0;
  const sockAlwaysBad = {
    sendMessage: async () => {
      groupAttempts++;
      throw createBaileysBadRequestError();
    }
  };
  await assert.rejects(
    () => queueManager.sendWithRetry(sockAlwaysBad, '120363421401668594@g.us', { text: 'grupo' }, {}, [50, 50, 50]),
    /bad-request/
  );
  assert.strictEqual(groupAttempts, 1, 'bad-request em grupo não deve insistir 4x na fila');

  // 6. Erro transiente mantém retries normalmente
  let transientAttempts = 0;
  const sockTransient = {
    sendMessage: async (jid) => {
      transientAttempts++;
      if (transientAttempts < 3) throw new Error('Connection Closed');
      return { key: { remoteJid: jid, id: 'OK_RETRY' } };
    }
  };
  const resRetry = await queueManager.sendWithRetry(sockTransient, '120363421401668594@g.us', { text: 'retry' }, {}, [5, 5, 5]);
  assert.strictEqual(resRetry.key.id, 'OK_RETRY');
  assert.strictEqual(transientAttempts, 3, 'Erros transientes devem continuar fazendo retry');

  // 7. handleMessages no PV: NÃO usar contextInfo.participant da msg citada como destino nem sender
  queueManager.clearRoutingCache();
  const sentContextTest = [];
  const rawSockContext = {
    sendMessage: async (jid, content) => {
      sentContextTest.push({ jid, text: content?.text });
      return { key: { remoteJid: jid, id: 'SENT_CTX' } };
    }
  };
  await handleMessages(rawSockContext, {
    key: {
      remoteJid: '270849747734673@lid',
      fromMe: false,
      id: 'PV_QUOTE_TEST'
    },
    message: {
      extendedTextMessage: {
        text: '/ver',
        contextInfo: {
          stanzaId: 'QUOTED_OTHER_USER',
          participant: '5511999999999@s.whatsapp.net',
          quotedMessage: {
            viewOnceMessageV2: { message: { imageMessage: { mimetype: 'image/jpeg' } } }
          }
        }
      }
    }
  });
  assert.strictEqual(sentContextTest.length, 1);
  assert.strictEqual(
    sentContextTest[0].jid,
    '270849747734673@lid',
    'No PV, contextInfo.participant da mensagem citada nunca pode virar o destinatário da resposta'
  );

  // 8. handleMessages no PV com fromMe=true: senderPn do bot NÃO pode sobrescrever remoteJid do chat
  queueManager.clearRoutingCache();
  const sentFromMe = [];
  const rawSockFromMe = {
    sendMessage: async (jid, content) => {
      sentFromMe.push({ jid, text: content?.text });
      return { key: { remoteJid: jid, id: 'SENT_FROM_ME' } };
    }
  };
  await handleMessages(rawSockFromMe, {
    key: {
      remoteJid: '999888777666555@lid',
      fromMe: true,
      senderPn: '557181756869@s.whatsapp.net',
      id: 'PV_FROM_ME_CMD'
    },
    message: {
      extendedTextMessage: {
        text: '/ver',
        contextInfo: {
          stanzaId: 'VO_ID_FROM_ME',
          quotedMessage: { viewOnceMessageV2: { message: { imageMessage: { mimetype: 'image/jpeg' } } } }
        }
      }
    }
  });
  assert.strictEqual(sentFromMe.length, 1);
  assert.strictEqual(
    sentFromMe[0].jid,
    '999888777666555@lid',
    'Quando fromMe=true no PV, a resposta deve ir para o chat remoteJid e não para senderPn'
  );

  // 9. handleMessages no PV: quando PN dá 400 bad-request e LID funciona, /ver entrega via LID sem erro
  queueManager.clearRoutingCache();
  const sentPvFallback = [];
  const rawSockPvFallback = {
    sendMessage: async (jid, content) => {
      sentPvFallback.push({ jid, text: content?.text });
      if (jid === '557181756869@s.whatsapp.net') {
        throw createBaileysBadRequestError();
      }
      return { key: { remoteJid: jid, id: 'SENT_LID_OK' } };
    }
  };
  await handleMessages(rawSockPvFallback, {
    key: {
      remoteJid: '270849747734673@lid',
      senderPn: '557181756869@s.whatsapp.net',
      fromMe: false,
      id: 'PV_VER_FALLBACK'
    },
    message: {
      extendedTextMessage: {
        text: '/ver',
        contextInfo: {
          stanzaId: 'VO_MISSING_1',
          quotedMessage: { viewOnceMessageV2: { message: { imageMessage: { mimetype: 'image/jpeg' } } } }
        }
      }
    }
  });
  assert.deepStrictEqual(
    sentPvFallback.map((x) => x.jid),
    ['557181756869@s.whatsapp.net', '270849747734673@lid'],
    'handleMessages deve entregar a resposta do /ver no PV via fallback @lid quando PN falhar com bad-request'
  );

  // 10. handleMessages catch: se todos os destinos falharem com 400 bad-request, NÃO reenvia erroInterno em loop
  queueManager.clearRoutingCache();
  const sentAllBad = [];
  const rawSockAllBad = {
    sendMessage: async (jid, content) => {
      sentAllBad.push({ jid, text: content?.text });
      throw createBaileysBadRequestError();
    }
  };
  await handleMessages(rawSockAllBad, {
    key: {
      remoteJid: '270849747734673@lid',
      senderPn: '557181756869@s.whatsapp.net',
      fromMe: false,
      id: 'PV_ALL_BAD'
    },
    message: {
      extendedTextMessage: {
        text: '/ver',
        contextInfo: {
          stanzaId: 'VO_MISSING_2',
          quotedMessage: { viewOnceMessageV2: { message: { imageMessage: { mimetype: 'image/jpeg' } } } }
        }
      }
    }
  });
  // Tentou PN, LID e variante BR com 9 (1 vez cada) e parou — sem tentar erroInterno() em cima
  assert.deepStrictEqual(
    sentAllBad.map((x) => x.jid),
    ['557181756869@s.whatsapp.net', '270849747734673@lid', '5571981756869@s.whatsapp.net'],
    'Não deve entrar em cascata tentando enviar erroInterno após bad-request definitivo'
  );

  console.log('✅ Todos os testes de fallback PV (bad-request) e proteção de JID passaram com sucesso!');
} finally {
  queueManager.minDelay = origMin;
  queueManager.maxDelay = origMax;
  queueManager.clearRoutingCache();
}
