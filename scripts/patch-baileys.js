/**
 * Aplica correções cirúrgicas e idempotentes no @whiskeysockets/baileys 6.7.x
 * portadas do upstream (Baileys v7) para eliminar:
 *  1. Crash por UnhandledPromiseRejection em retryMutex/sendRetryRequest (400 bad-request no assertSessions/PDO)
 *  2. Bloqueio e erro em <unavailable type="view_once"/> dentro de handleMessage
 *  3. Trava permanente do offlineNodeProcessor (isProcessing preso em true após 1 erro)
 *  4. Sessão surda após >100 stanzas offline (falta de paginação contínua em offline_batch)
 *  5. Buffer de eventos preso sem timeout de auto-flush (event-buffer.js)
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const baileysLibDir = path.join(rootDir, 'node_modules', '@whiskeysockets', 'baileys', 'lib');

function normalizeEol(str) {
  return str.replace(/\r\n/g, '\n');
}

function applyHunks(filePath, hunks) {
  if (!fs.existsSync(filePath)) {
    console.warn(`[patch-baileys] ⚠️ Arquivo não encontrado (ignorado): ${filePath}`);
    return { changed: false, skipped: true };
  }

  const raw = fs.readFileSync(filePath, 'utf8');
  const hadCrlf = raw.includes('\r\n');
  let content = normalizeEol(raw);
  let appliedCount = 0;

  for (const hunk of hunks) {
    if (content.includes(hunk.marker)) {
      continue;
    }

    const target = normalizeEol(hunk.target);
    const replacement = normalizeEol(hunk.replacement);

    if (!content.includes(target)) {
      throw new Error(
        `[patch-baileys] Falha ao aplicar "${hunk.name}" em ${path.relative(rootDir, filePath)}: trecho esperado não encontrado.`
      );
    }

    content = content.replace(target, replacement);
    appliedCount++;
  }

  if (appliedCount > 0) {
    const finalContent = hadCrlf ? content.replace(/\n/g, '\r\n') : content;
    fs.writeFileSync(filePath, finalContent, 'utf8');
    console.log(`[patch-baileys] ✅ Aplicado(s) ${appliedCount} fix(es) em ${path.relative(rootDir, filePath)}`);
    return { changed: true, appliedCount };
  }

  return { changed: false, appliedCount: 0 };
}

export function patchBaileys(libDir = baileysLibDir) {
  if (!fs.existsSync(libDir)) {
    console.warn('[patch-baileys] ⚠️ @whiskeysockets/baileys ainda não instalado; pulando patch.');
    return false;
  }

  const results = [];

  // 1. messages-recv.js
  results.push(
    applyHunks(path.join(libDir, 'Socket', 'messages-recv.js'), [
      {
        name: 'sendRetryRequest-try-catch-placeholder-resend',
        marker: "sendRetryRequest: placeholder resend failed, continuing with retry receipt",
        target: `        if (retryCount === 1) {
            //request a resend via phone
            const msgId = await requestPlaceholderResend(msgKey);
            logger.debug(\`sendRetryRequest: requested placeholder resend for message \${msgId}\`);
        }`,
        replacement: `        if (retryCount === 1) {
            //request a resend via phone
            try {
                const msgId = await requestPlaceholderResend(msgKey);
                logger.debug(\`sendRetryRequest: requested placeholder resend for message \${msgId}\`);
            }
            catch (err) {
                logger.warn({ err, msgId }, 'sendRetryRequest: placeholder resend failed, continuing with retry receipt');
            }
        }`
      },
      {
        name: 'handleMessage-nonblocking-unavailable-view-once',
        marker: "unavailableType === 'view_once'",
        target: `        if (getBinaryNodeChild(node, 'unavailable') && !encNode) {
            await sendMessageAck(node);
            const { key } = decodeMessageNode(node, authState.creds.me.id, authState.creds.me.lid || '').fullMessage;
            response = await requestPlaceholderResend(key);
            if (response === 'RESOLVED') {
                return;
            }
            logger.debug('received unavailable message, acked and requested resend from phone');
        }`,
        replacement: `        const unavailableNode = getBinaryNodeChild(node, 'unavailable');
        if (unavailableNode && !encNode) {
            await sendMessageAck(node);
            const unavailableType = unavailableNode?.attrs?.type;
            const skipResend = unavailableType === 'view_once' ||
                unavailableType === 'view_once_unavailable_fanout' ||
                unavailableType === 'bot_unavailable_fanout' ||
                unavailableType === 'hosted_unavailable_fanout';
            if (!skipResend) {
                const { key } = decodeMessageNode(node, authState.creds.me.id, authState.creds.me.lid || '').fullMessage;
                requestPlaceholderResend(key).catch(err => {
                    logger.warn({ err, id: key?.id, unavailableType }, 'failed to request placeholder resend for unavailable message');
                });
                logger.debug('received unavailable message, acked and requested resend from phone');
            }
        }`
      },
      {
        name: 'handleMessage-retryMutex-catch',
        marker: "onUnexpectedError(err, 'sending retry request')",
        target: `                        retryMutex.mutex(async () => {
                            if (ws.isOpen) {
                                if (getBinaryNodeChild(node, 'unavailable')) {
                                    return;
                                }
                                const encNode = getBinaryNodeChild(node, 'enc');
                                await sendRetryRequest(node, !encNode);
                                if (retryRequestDelayMs) {
                                    await delay(retryRequestDelayMs);
                                }
                            }
                            else {
                                logger.debug({ node }, 'connection closed, ignoring retry req');
                            }
                        });`,
        replacement: `                        retryMutex.mutex(async () => {
                            if (ws.isOpen) {
                                if (getBinaryNodeChild(node, 'unavailable')) {
                                    return;
                                }
                                const encNode = getBinaryNodeChild(node, 'enc');
                                await sendRetryRequest(node, !encNode);
                                if (retryRequestDelayMs) {
                                    await delay(retryRequestDelayMs);
                                }
                            }
                            else {
                                logger.debug({ node }, 'connection closed, ignoring retry req');
                            }
                        }).catch(err => onUnexpectedError(err, 'sending retry request'));`
      },
      {
        name: 'offlineNodeProcessor-per-node-catch-and-finally',
        marker: 'await nodeProcessor(node).catch(err => onUnexpectedError(err, `processing offline ${type}`));',
        target: `            isProcessing = true;
            const promise = async () => {
                while (nodes.length && ws.isOpen) {
                    const { type, node } = nodes.shift();
                    const nodeProcessor = nodeProcessorMap.get(type);
                    if (!nodeProcessor) {
                        onUnexpectedError(new Error(\`unknown offline node type: \${type}\`), 'processing offline node');
                        continue;
                    }
                    await nodeProcessor(node);
                }
                isProcessing = false;
            };`,
        replacement: `            isProcessing = true;
            const promise = async () => {
                try {
                    while (nodes.length && ws.isOpen) {
                        const { type, node } = nodes.shift();
                        const nodeProcessor = nodeProcessorMap.get(type);
                        if (!nodeProcessor) {
                            onUnexpectedError(new Error(\`unknown offline node type: \${type}\`), 'processing offline node');
                            continue;
                        }
                        await nodeProcessor(node).catch(err => onUnexpectedError(err, \`processing offline \${type}\`));
                    }
                }
                finally {
                    isProcessing = false;
                }
            };`
      }
    ])
  );

  // 2. socket.js (paginação contínua de offline_batch, igual ao Baileys v7)
  results.push(
    applyHunks(path.join(libDir, 'Socket', 'socket.js'), [
      {
        name: 'socket-offline-batch-helpers',
        marker: 'const requestOfflineBatch = async () => {',
        target: `    const onMessageReceived = (data) => {`,
        replacement: `    let offlineCatchUpActive = false;
    let offlineStanzasSinceRequest = 0;
    let offlineBatchTimer;
    const requestOfflineBatch = async () => {
        offlineStanzasSinceRequest = 0;
        try {
            await sendNode({
                tag: 'ib',
                attrs: {},
                content: [{ tag: 'offline_batch', attrs: { count: '100' } }]
            });
        }
        catch (error) {
            logger.warn({ error }, 'failed to request offline batch');
            if (offlineCatchUpActive && !closed && ws.isOpen) {
                clearTimeout(offlineBatchTimer);
                offlineBatchTimer = setTimeout(() => {
                    offlineBatchTimer = undefined;
                    if (offlineCatchUpActive && !closed) {
                        void requestOfflineBatch();
                    }
                }, 100);
                offlineBatchTimer.unref?.();
            }
        }
    };
    const stopOfflineCatchUp = () => {
        offlineCatchUpActive = false;
        offlineStanzasSinceRequest = 0;
        clearTimeout(offlineBatchTimer);
        offlineBatchTimer = undefined;
    };
    const noteOfflineStanza = (frame) => {
        if (!offlineCatchUpActive || frame?.attrs?.offline === undefined) {
            return;
        }
        offlineStanzasSinceRequest += 1;
        clearTimeout(offlineBatchTimer);
        offlineBatchTimer = setTimeout(() => {
            offlineBatchTimer = undefined;
            if (closed || !offlineCatchUpActive || !offlineStanzasSinceRequest) {
                return;
            }
            logger.debug({ received: offlineStanzasSinceRequest }, 'requesting next offline batch');
            void requestOfflineBatch();
        }, 100);
        offlineBatchTimer.unref?.();
    };
    const onMessageReceived = (data) => {`
      },
      {
        name: 'socket-note-offline-stanza-in-onMessageReceived',
        marker: 'noteOfflineStanza(frame);',
        target: `            // if it's a binary node
            if (!(frame instanceof Uint8Array)) {
                const msgId = frame.attrs.id;`,
        replacement: `            // if it's a binary node
            if (!(frame instanceof Uint8Array)) {
                noteOfflineStanza(frame);
                const msgId = frame.attrs.id;`
      },
      {
        name: 'socket-stop-offline-catchup-on-end',
        marker: 'clearTimeout(qrTimer);\n        stopOfflineCatchUp();',
        target: `        clearInterval(keepAliveReq);
        clearTimeout(qrTimer);`,
        replacement: `        clearInterval(keepAliveReq);
        clearTimeout(qrTimer);
        stopOfflineCatchUp();`
      },
      {
        name: 'socket-offline-preview-starts-catchup',
        marker: 'offlineCatchUpActive = true;\n        void requestOfflineBatch();',
        target: `    ws.on('CB:ib,,offline_preview', (node) => {
        logger.info('offline preview received', JSON.stringify(node));
        sendNode({
            tag: 'ib',
            attrs: {},
            content: [{ tag: 'offline_batch', attrs: { count: '100' } }]
        });
    });`,
        replacement: `    ws.on('CB:ib,,offline_preview', (node) => {
        logger.info('offline preview received', JSON.stringify(node));
        stopOfflineCatchUp();
        offlineCatchUpActive = true;
        void requestOfflineBatch();
    });`
      },
      {
        name: 'socket-offline-end-stops-catchup',
        marker: "ws.on('CB:ib,,offline', (node) => {\n        stopOfflineCatchUp();",
        target: `    ws.on('CB:ib,,offline', (node) => {
        const child = getBinaryNodeChild(node, 'offline');`,
        replacement: `    ws.on('CB:ib,,offline', (node) => {
        stopOfflineCatchUp();
        const child = getBinaryNodeChild(node, 'offline');`
      }
    ])
  );

  // 3. event-buffer.js (timeout de auto-flush de segurança de 30s, igual ao Baileys v7)
  results.push(
    applyHunks(path.join(libDir, 'Utils', 'event-buffer.js'), [
      {
        name: 'event-buffer-auto-flush-timeout',
        marker: 'Buffer timeout reached, auto-flushing',
        target: `    let data = makeBufferData();
    let isBuffering = false;
    // take the generic event and fire it as a baileys event
    ev.on('event', (map) => {
        for (const event in map) {
            ev.emit(event, map[event]);
        }
    });
    function buffer() {
        if (!isBuffering) {
            logger.debug('Event buffer activated');
            isBuffering = true;
        }
    }
    function flush() {
        if (!isBuffering) {
            return false;
        }
        logger.debug('Flushing event buffer');
        isBuffering = false;`,
        replacement: `    let data = makeBufferData();
    let isBuffering = false;
    let bufferTimeout = null;
    const BUFFER_TIMEOUT_MS = 30000;
    // take the generic event and fire it as a baileys event
    ev.on('event', (map) => {
        for (const event in map) {
            ev.emit(event, map[event]);
        }
    });
    function buffer() {
        if (!isBuffering) {
            logger.debug('Event buffer activated');
            isBuffering = true;
            if (bufferTimeout) {
                clearTimeout(bufferTimeout);
            }
            bufferTimeout = setTimeout(() => {
                if (isBuffering) {
                    logger.warn('Buffer timeout reached, auto-flushing');
                    flush();
                }
            }, BUFFER_TIMEOUT_MS);
            bufferTimeout.unref?.();
        }
    }
    function flush() {
        if (!isBuffering) {
            return false;
        }
        logger.debug('Flushing event buffer');
        isBuffering = false;
        if (bufferTimeout) {
            clearTimeout(bufferTimeout);
            bufferTimeout = null;
        }`
      }
    ])
  );

  return results.some((r) => r.changed);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  patchBaileys();
}
