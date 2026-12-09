import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const baileysDir = path.join(rootDir, 'node_modules', '@whiskeysockets', 'baileys', 'lib');

console.log('🧪 Iniciando testes de resiliência do Baileys (crash bad-request + sessão surda)...');

// 1. Verifica os 4 fixes críticos em messages-recv.js (Baileys 6.7.x)
const messagesRecvPath = path.join(baileysDir, 'Socket', 'messages-recv.js');
const messagesRecvSrc = fs.readFileSync(messagesRecvPath, 'utf8');

// 1A: sendRetryRequest deve envolver requestPlaceholderResend em try/catch para não abortar o retry receipt
assert(
  /try\s*\{\s*const msgId = await requestPlaceholderResend\(msgKey\);[\s\S]*?\}\s*catch\s*\(/.test(messagesRecvSrc),
  'messages-recv.js: sendRetryRequest precisa capturar erros de requestPlaceholderResend para não abortar sendNode(receipt)'
);

// 1B: handleMessage não pode bloquear nem lançar exceção em <unavailable type="view_once"/>
assert(
  messagesRecvSrc.includes("unavailableType === 'view_once'") &&
  messagesRecvSrc.includes('requestPlaceholderResend(key).catch('),
  'messages-recv.js: handleMessage precisa ignorar PDO para view_once e chamar requestPlaceholderResend sem bloquear/lançar erro'
);

// 1C: retryMutex.mutex precisa ter .catch(...) para nunca gerar UnhandledPromiseRejection
assert(
  /retryMutex\.mutex\(async \(\) => \{[\s\S]*?\}\)\.catch\(/.test(messagesRecvSrc),
  'messages-recv.js: retryMutex.mutex precisa tratar rejeições com .catch()'
);

// 1D: makeOfflineNodeProcessor precisa capturar erro por nó e resetar isProcessing em finally
assert(
  /await nodeProcessor\(node\)\.catch\(/.test(messagesRecvSrc) &&
  /finally\s*\{\s*isProcessing = false;\s*\}/.test(messagesRecvSrc),
  'messages-recv.js: makeOfflineNodeProcessor precisa capturar erros por nó e resetar isProcessing em finally'
);

// 2. Verifica paginação contínua de offline_batch em socket.js (evita servidor segurar live stanzas após 100 offline)
const socketPath = path.join(baileysDir, 'Socket', 'socket.js');
const socketSrc = fs.readFileSync(socketPath, 'utf8');

assert(
  socketSrc.includes('requestOfflineBatch') &&
  socketSrc.includes('noteOfflineStanza') &&
  socketSrc.includes('stopOfflineCatchUp'),
  'socket.js: precisa implementar catch-up contínuo de offline_batch (requestOfflineBatch / noteOfflineStanza / stopOfflineCatchUp)'
);

// 3. Verifica auto-flush de segurança em event-buffer.js
const eventBufferPath = path.join(baileysDir, 'Utils', 'event-buffer.js');
const eventBufferSrc = fs.readFileSync(eventBufferPath, 'utf8');

assert(
  eventBufferSrc.includes('BUFFER_TIMEOUT_MS') &&
  eventBufferSrc.includes('Buffer timeout reached, auto-flushing'),
  'event-buffer.js: precisa ter timeout de auto-flush para não prender messages.upsert indefinidamente'
);

// 4. Verifica carregamento completo do @whiskeysockets/baileys após o patch + comportamento do makeEventBuffer
const baileysPkg = await import('@whiskeysockets/baileys');
assert.strictEqual(typeof baileysPkg.default, 'function', 'makeWASocket deve carregar sem erros após o patch');

const { makeEventBuffer } = await import('../node_modules/@whiskeysockets/baileys/lib/Utils/event-buffer.js');
{
  const fakeLogger = { debug() {}, trace() {}, warn() {}, error() {}, info() {} };
  const ev = makeEventBuffer(fakeLogger);
  let flushedEvents = 0;
  ev.on('messages.upsert', () => { flushedEvents++; });
  ev.buffer();
  assert.strictEqual(ev.isBuffering(), true, 'ev.buffer() deve ativar isBuffering');
  ev.emit('messages.upsert', { messages: [{ key: { remoteJid: '1@g.us', id: 'M1', fromMe: false } }], type: 'notify' });
  assert.strictEqual(flushedEvents, 0, 'enquanto em buffer, evento não deve disparar antes do flush');
  ev.flush();
  assert.strictEqual(ev.isBuffering(), false, 'ev.flush() deve desativar isBuffering');
  assert.strictEqual(flushedEvents, 1, 'ev.flush() deve liberar messages.upsert');
}

// 4B. Verifica idempotência de scripts/patch-baileys.js (2ª execução não deve falhar nem alterar arquivos)
const { patchBaileys } = await import('../scripts/patch-baileys.js');
assert.strictEqual(patchBaileys(), false, 'patchBaileys() deve ser idempotente quando já aplicado');

// 5. Verifica utilitários de resiliência em src/utils/sessionTools.js
const sessionTools = await import('../src/utils/sessionTools.js');

assert.strictEqual(
  typeof sessionTools.criarLoggerBaileys,
  'function',
  'sessionTools deve exportar criarLoggerBaileys'
);
assert.strictEqual(
  typeof sessionTools.criarMonitorDeSaudeDeSessao,
  'function',
  'sessionTools deve exportar criarMonitorDeSaudeDeSessao'
);
assert.strictEqual(
  typeof sessionTools.extrairEnderecosDeSessaoParaReset,
  'function',
  'sessionTools deve exportar extrairEnderecosDeSessaoParaReset'
);

// 5A: Logger do Baileys deve filtrar Bad MAC ruidoso mas encaminhar erros operacionais críticos
{
  const captured = [];
  const logger = sessionTools.criarLoggerBaileys({
    onWarn: (msg) => captured.push(['warn', msg]),
    onError: (msg) => captured.push(['error', msg])
  });

  // Deve suportar .child() como o Pino exige internamente no Baileys
  const child = logger.child({ class: 'baileys' });
  assert.strictEqual(typeof child.error, 'function', 'logger.child deve retornar logger Pino válido');

  child.error({ err: new Error('Bad MAC') }, 'failed to decrypt message');
  child.error({ err: new Error('bad-request') }, "unexpected error in 'processing offline nodes'");
  child.warn('Buffer timeout reached, auto-flushing');

  assert(
    !captured.some(([, m]) => m.includes('Bad MAC')),
    'criarLoggerBaileys deve suprimir ruído imediato de Bad MAC'
  );
  assert(
    captured.some(([lvl, m]) => lvl === 'error' && m.includes('processing offline nodes')),
    'criarLoggerBaileys deve exibir erros críticos do Baileys como processing offline nodes'
  );
  assert(
    captured.some(([lvl, m]) => lvl === 'warn' && m.includes('Buffer timeout reached')),
    'criarLoggerBaileys deve exibir avisos críticos do Baileys como Buffer timeout reached'
  );
}

// 5B: Watchdog de sessão surda (CB:message chega, mas messages.upsert nunca dispara)
{
  let now = 1_000_000;
  let flushCalls = 0;
  let reconnectCalls = 0;
  let buffering = true;

  const monitor = sessionTools.criarMonitorDeSaudeDeSessao({
    now: () => now,
    maxBufferMs: 20_000,
    deafThresholdMs: 30_000,
    minRawMessagesForDeaf: 2,
    isBuffering: () => buffering,
    onForceFlush: () => {
      flushCalls++;
      buffering = false;
    },
    onDeafSession: () => {
      reconnectCalls++;
    }
  });

  // 1) Buffer preso por mais de maxBufferMs -> força flush
  monitor.check(); // marca início do buffer preso em t=1_000_000
  assert.strictEqual(flushCalls, 0);
  now += 25_000;
  monitor.check();
  assert.strictEqual(flushCalls, 1, 'watchdog deve forçar flush quando buffer ficar preso além do limite');

  // 2) Mensagens brutas chegam sem gerar upsert -> detecta sessão surda e pede reconexão
  monitor.recordRawMessage({ attrs: { from: '120363419640526599@g.us', id: 'RAW_1' }, content: [{ tag: 'enc', attrs: { type: 'skmsg' } }] });
  monitor.recordRawMessage({ attrs: { from: '120363419640526599@g.us', id: 'RAW_2' }, content: [{ tag: 'enc', attrs: { type: 'skmsg' } }] });
  now += 10_000;
  monitor.check();
  assert.strictEqual(reconnectCalls, 0, 'não deve reconectar antes de deafThresholdMs');

  now += 25_000;
  monitor.check();
  assert.strictEqual(reconnectCalls, 1, 'deve detectar sessão surda e acionar onDeafSession');

  // 3) Se um upsert chega normalmente, reseta contador e NÃO reconecta
  monitor.recordRawMessage({ attrs: { from: '120363419640526599@g.us', id: 'RAW_3' }, content: [{ tag: 'enc', attrs: { type: 'skmsg' } }] });
  monitor.recordRawMessage({ attrs: { from: '120363419640526599@g.us', id: 'RAW_4' }, content: [{ tag: 'enc', attrs: { type: 'skmsg' } }] });
  monitor.recordMessageUpsert();
  now += 60_000;
  monitor.check();
  assert.strictEqual(reconnectCalls, 1, 'upsert normal deve zerar pendência e impedir falso positivo');

  // 4) status@broadcast e msmsg não devem disparar falso positivo de sessão surda
  monitor.recordRawMessage({ attrs: { from: 'status@broadcast', id: 'ST_1' }, content: [{ tag: 'enc', attrs: { type: 'skmsg' } }] });
  monitor.recordRawMessage({ attrs: { from: '120363419640526599@g.us', id: 'MS_1' }, content: [{ tag: 'enc', attrs: { type: 'msmsg' } }] });
  now += 60_000;
  monitor.check();
  assert.strictEqual(reconnectCalls, 1, 'status@broadcast e msmsg devem ser ignorados pelo watchdog');
}

// 5C: Extração correta de endereços Signal para reset de sessão (em grupo usa participant, não @g.us)
{
  const groupAddrs = sessionTools.extrairEnderecosDeSessaoParaReset({
    remoteJid: '120363419640526599@g.us',
    participant: '270849747734673@lid',
    participantPn: '5571981756869@s.whatsapp.net'
  });
  assert(groupAddrs.includes('270849747734673.0'), 'deve gerar endereço Signal .0 para participant LID');
  assert(groupAddrs.includes('5571981756869.0'), 'deve gerar endereço Signal .0 para participantPn');
  assert(!groupAddrs.some((a) => a.includes('@g.us')), 'nunca deve tentar resetar @g.us como session Signal 1:1');

  const pvAddrs = sessionTools.extrairEnderecosDeSessaoParaReset({
    remoteJid: '5571981756869:12@s.whatsapp.net'
  });
  assert(pvAddrs.includes('5571981756869.12'), 'deve preservar device ID quando presente');
  assert(pvAddrs.includes('5571981756869.0'), 'deve incluir device .0 no reset de PV');
}

// 6. Verifica proteções essenciais em index.js e package.json/Dockerfile
const indexSrc = fs.readFileSync(path.join(rootDir, 'index.js'), 'utf8');
assert(indexSrc.includes("process.on('unhandledRejection'"), 'index.js precisa registrar process.on("unhandledRejection")');
assert(indexSrc.includes('shouldSyncHistoryMessage'), 'index.js precisa desativar shouldSyncHistoryMessage para evitar trava de sync inicial');
assert(indexSrc.includes('criarLoggerBaileys'), 'index.js precisa usar criarLoggerBaileys em vez de pino silent');
assert(indexSrc.includes('criarMonitorDeSaudeDeSessao'), 'index.js precisa instalar o watchdog de sessão surda');

const pkgJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
assert(
  String(pkgJson.scripts?.postinstall || '').includes('patch-baileys.js'),
  'package.json precisa executar scripts/patch-baileys.js no postinstall'
);
assert(
  String(pkgJson.scripts?.prestart || '').includes('patch-baileys.js'),
  'package.json precisa executar scripts/patch-baileys.js no prestart'
);

const dockerfileSrc = fs.readFileSync(path.join(rootDir, 'Dockerfile'), 'utf8');
assert(
  dockerfileSrc.indexOf('COPY scripts') !== -1 &&
  dockerfileSrc.indexOf('COPY scripts') < dockerfileSrc.indexOf('RUN npm install'),
  'Dockerfile precisa copiar scripts/ antes de RUN npm install para o postinstall funcionar no build'
);

console.log('✅ Todos os testes de resiliência do Baileys passaram com sucesso!');
