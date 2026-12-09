import 'dotenv/config';
import fs from 'fs';
import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, makeCacheableSignalKeyStore } from '@whiskeysockets/baileys';
import qrcode from 'qrcode-terminal';
import QRCode from 'qrcode';
import http from 'http';
import { loadDatabase } from './src/database.js';
import { initSqlite } from './src/database/sqlite.js';
import { ensureDataDir, SESSION_DIR, IS_PERSISTENT, DATA_DIR } from './src/config/paths.js';
import {
  criarCacheDeTentativas,
  instalarFiltroDeRuidoDeSessao,
  criarRegistradorDeFalhas,
  resolverVersaoWaWeb,
  criarLoggerBaileys,
  criarMonitorDeSaudeDeSessao,
  extrairEnderecosDeSessaoParaReset
} from './src/utils/sessionTools.js';
import { ensureLatestYtDlp } from './src/utils/helpers.js';
import { recordIncomingViewOnce, recordUnavailableViewOnce, isAbsentContentStub, recordRawMessageNode, recordUpsertTrace } from './src/utils/viewOnceManager.js';
import { handleMessages } from './src/messageHandler.js';
import { startReminderScheduler } from './src/commands/seiha/lembrete.js';
import queueManager from './src/queue/QueueManager.js';

// Cache global de tentativas de retry para evitar loops de mensagens não descriptografadas.
const msgRetryCounterCache = criarCacheDeTentativas();

// Troca os stack traces de Bad MAC por um resumo periódico no log.
instalarFiltroDeRuidoDeSessao();

// Guarda as últimas mensagens por ID. O Baileys usa isso para reenviar/decifrar
// retries e para ler o voto de enquetes. Antes devolvíamos um texto falso.
const mensagensRecentes = new Map();
function guardarMensagem(chave, mensagem) {
  if (!chave?.id || !mensagem) return;
  mensagensRecentes.set(chave.id, mensagem);
  if (mensagensRecentes.size > 500) {
    mensagensRecentes.delete(mensagensRecentes.keys().next().value);
  }
}

// Marca o horário de início do bot e estado de conexão/saúde
global.botStartTime = Date.now();
let reconnectTimer = null;
let watchdogInterval = null;
let isStartingBot = false;
let botConnectionState = 'starting';
let activeHealthMonitor = null;

function limparWatchdogAtivo() {
  if (watchdogInterval) {
    clearInterval(watchdogInterval);
    watchdogInterval = null;
  }
}

function agendarReconexao(delayMs = 3000) {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startBot().catch((err) => {
      console.error('Erro ao reconectar o bot:', err);
      agendarReconexao(5000);
    });
  }, delayMs);
}

// Rede de segurança global: impede que rejeições internas do Baileys (ex.: 400 bad-request
// em retry/PDO ou socket fechado no meio de uma query) derrubem o processo inteiro.
process.on('unhandledRejection', (reason) => {
  const msg = reason?.message || String(reason);
  const code = reason?.data ?? reason?.output?.statusCode ?? reason?.code ?? '';
  console.error(`[PROCESS] ⚠️ Rejeição assíncrona não tratada${code ? ` (code=${code})` : ''}: ${msg}`);
  if (reason?.stack && !reason?.isBoom) {
    console.error(reason.stack);
  }
});

process.on('uncaughtException', (err) => {
  const msg = err?.message || String(err);
  const recuperavel = Boolean(
    err?.isBoom ||
    ['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'ECONNREFUSED'].includes(err?.code)
  );
  console.error(`[PROCESS] 🚨 Exceção não capturada: ${msg}`, err?.stack || '');
  if (!recuperavel) {
    process.exit(1);
  }
});

// Servidor HTTP leve para responder aos health-checks do Railway/Fly.io e servir o QR Code no navegador
const HTTP_PORT = process.env.PORT || 8080;
const server = http.createServer((req, res) => {
  if (req.url === '/qr' || req.url === '/qr.png') {
    if (fs.existsSync('./qrcode.png')) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return fs.createReadStream('./qrcode.png').pipe(res);
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<h3>Bot já conectado ou gerando QR Code... Recarregue em alguns segundos.</h3>');
    }
  }

  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({
    status: 'online',
    connection: botConnectionState,
    name: 'Seiha',
    uptime_seconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
    health: activeHealthMonitor ? activeHealthMonitor.getSnapshot() : null,
    qr_code_url: '/qr'
  }));
});

server.listen(HTTP_PORT, () => {
  console.log(`🌐 Servidor HTTP de monitoramento ativo na porta ${HTTP_PORT}`);
});

let inicializacaoPersistenteFeita = false;

async function startBot() {
  if (isStartingBot) return;
  isStartingBot = true;
  limparWatchdogAtivo();

  try {
    // Prepara diretório de dados e banco uma única vez (mantendo reconexões leves)
    if (!inicializacaoPersistenteFeita) {
      ensureDataDir();
      if (IS_PERSISTENT) console.log(`💾 Persistência em volume: ${DATA_DIR}`);
      ensureLatestYtDlp().catch(() => {});

      await loadDatabase();
      await initSqlite();
      inicializacaoPersistenteFeita = true;
    }

    const logger = criarLoggerBaileys();

    // Define diretório de sessão para salvar as credenciais de autenticação
    const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);

    // Obtém a versão mais recente do WhatsApp Web (evitando o 404/isLatest=false silencioso do Baileys 6.x)
    let version;
    const versaoInfo = await resolverVersaoWaWeb({
      fetchBaileysVersion: fetchLatestBaileysVersion
    });
    if (versaoInfo.isLatest && versaoInfo.version) {
      version = versaoInfo.version;
      console.log(`🌐 Usando a versão do WhatsApp Web: v${version.join('.')} (fonte: ${versaoInfo.fonte})`);
    } else {
      console.warn(`⚠️ Não foi possível buscar a versão mais recente do WA Web (${versaoInfo.erros.join(' | ') || 'sem detalhes'}). Usando padrão interno do Baileys.`);
    }

    // Chaves Signal com cache (usadas no socket e no reset de sessão)
    const keys = makeCacheableSignalKeyStore(state.keys, logger);

    // Quando uma conversa falha várias vezes seguidas, descarta as chaves Signal do remetente
    // para o WhatsApp renegociar a sessão na próxima mensagem.
    const registrarFalhaDeDescriptografia = criarRegistradorDeFalhas({
      aoExceder: async (jid, chave) => {
        const enderecos = extrairEnderecosDeSessaoParaReset(chave);
        if (enderecos.length === 0) return;
        const payload = {};
        for (const addr of enderecos) {
          payload[addr] = null;
        }
        await keys.set({ session: payload });
        console.warn(`♻️ [sessão] Chaves Signal de ${jid} (${enderecos.join(', ')}) descartadas para renegociar a sessão.`);
      }
    });

    // Inicializa o socket do Baileys com cache de chaves Signal, sem sync de histórico e tratamento de retries
    const rawSock = makeWASocket({
      ...(version ? { version } : {}),
      auth: {
        creds: state.creds,
        keys
      },
      logger,
      browser: ['Mac OS', 'Chrome', '10.15.7'], // Perfil de navegador compativel com WA Business
      markOnlineOnConnect: true,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      generateHighQualityLinkPreview: true,
      msgRetryCounterCache,
      getMessage: async (key) => mensagensRecentes.get(key.id)
    });

    const sock = queueManager.wrapSocket(rawSock);

    const monitorDeSaude = criarMonitorDeSaudeDeSessao({
      isBuffering: () => Boolean(rawSock?.ev?.isBuffering?.()),
      onForceFlush: ({ stuckMs }) => {
        console.warn(`⚠️ [watchdog] Buffer de eventos preso há ${Math.round(stuckMs / 1000)}s; forçando ev.flush().`);
        try {
          rawSock?.ev?.flush?.();
        } catch (err) {
          console.error('[watchdog] Erro ao forçar ev.flush():', err?.message || err);
        }
      },
      onDeafSession: ({ pendingRawMessages, elapsedMs }) => {
        console.error(
          `🚨 [watchdog] Sessão surda detectada (${pendingRawMessages} pacote(s) CB:message sem messages.upsert há ${Math.round(elapsedMs / 1000)}s). Forçando reconexão...`
        );
        try {
          rawSock?.ev?.flush?.();
        } catch (_) {}
        try {
          rawSock?.end?.(new Error('Deaf session detected by watchdog'));
        } catch (_) {
          try {
            rawSock?.ws?.close?.();
          } catch (__) {}
        }
      }
    });
    activeHealthMonitor = monitorDeSaude;

    // Inspeciona pacotes brutos do socket (somente leitura) para rastrear <unavailable>, fila offline e sessão surda
    if (rawSock?.ws?.on) {
      rawSock.ws.on('CB:ib,,offline_preview', () => {
        monitorDeSaude.recordOfflinePreview();
        console.log('📥 [sessão] Recebendo fila offline do WhatsApp...');
      });

      rawSock.ws.on('CB:ib,,offline', (node) => {
        monitorDeSaude.recordOfflineDone();
        const child = Array.isArray(node?.content) ? node.content.find((c) => c?.tag === 'offline') : null;
        const count = child?.attrs?.count ?? '?';
        console.log(`✅ [sessão] Fila offline sincronizada (count=${count}).`);
      });

      rawSock.ws.on('CB:message', (node) => {
        try {
          monitorDeSaude.recordRawMessage(node);
          recordRawMessageNode(node);
        } catch (_) {}
      });
    }

    // Atualiza as credenciais sempre que houver mudança (ex: conexão estabelecida)
    sock.ev.on('creds.update', saveCreds);

    // Monitora alterações na conexão
    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;
      if (connection) {
        botConnectionState = connection;
      }

      // Se o QR Code estiver disponível no update
      if (qr) {
        console.log('\n✨ ESCANEIE O QR CODE ABAIXO COM O WHATSAPP DO SEU CELULAR:');
        qrcode.generate(qr, { small: true });
        console.log('Dica: Abra o WhatsApp > Configurações/Três Pontinhos > Dispositivos Conectados > Conectar um Dispositivo.\n');
        
        // Salva o QR Code como arquivo de imagem para evitar problemas de visualização em telas pequenas ou desconfigurações do terminal
        QRCode.toFile('./qrcode.png', qr, (err) => {
          if (err) {
            console.error('Erro ao salvar o QR Code em arquivo de imagem:', err);
          } else {
            console.log('📂 Um arquivo chamado "qrcode.png" foi gerado na pasta do seu bot de WhatsApp.');
            console.log('Caso o QR Code acima esteja cortado ou muito grande na sua tela, abra o arquivo "qrcode.png" que está na pasta do seu bot e escaneie o QR Code pela imagem!\n');
          }
        });
      }

      if (connection === 'close') {
        limparWatchdogAtivo();
        // Determina se deve tentar reconectar
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const reasonText = lastDisconnect?.error?.message || 'desconhecido';
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
        
        console.log(`🔌 Conexão fechada. Código: ${statusCode ?? 'N/A'} (${reasonText}). Reconectando: ${shouldReconnect}`);
        
        if (shouldReconnect) {
          agendarReconexao(3000);
        } else {
          console.log('❌ A sessão antiga foi deslogada pelo WhatsApp. Limpando credenciais antigas para novo login...');
          try {
            if (fs.existsSync(SESSION_DIR)) {
              fs.rmSync(SESSION_DIR, { recursive: true, force: true });
            }
            fs.mkdirSync(SESSION_DIR, { recursive: true });
          } catch (e) {
            console.error('Erro ao limpar pasta session:', e.message);
          }
          agendarReconexao(3000);
        }
      } else if (connection === 'open') {
        console.log('\n╔════════════════════════════════════════╗');
        console.log('║ 🤖 SEIHA CONECTADO COM SUCESSO!         ║');
        console.log('║                                        ║');
        console.log('║ Digite os comandos no WhatsApp para    ║');
        console.log('║ interagir com o bot.                   ║');
        console.log('╚════════════════════════════════════════╝\n');

        startReminderScheduler(sock);

        limparWatchdogAtivo();
        watchdogInterval = setInterval(() => {
          try {
            monitorDeSaude.check();
          } catch (err) {
            console.error('[watchdog] Erro na verificação de saúde:', err?.message || err);
          }
        }, 15000);
        watchdogInterval.unref?.();
      }
    });

    // Escuta novas mensagens recebidas (suporte a mensagens de notificação e append no PV)
    sock.ev.on('messages.upsert', async (m) => {
      monitorDeSaude.recordMessageUpsert();

      if (m.type === 'notify' || m.type === 'append') {
        for (const msg of m.messages) {
          guardarMensagem(msg.key, msg.message);
          recordUpsertTrace(msg);

          // Sem conteúdo: pode ser view_once indisponível para dispositivo conectado, stub sem nó ou Bad MAC.
          if (!msg.message) {
            if (msg.key?.isViewOnce) {
              recordUnavailableViewOnce(msg, null, { reason: 'view_once' });
              console.warn(`⚠️ [ver] Mídia de visualização única indisponível para o dispositivo conectado (chat=${msg.key.remoteJid}, id=${msg.key.id}).`);
              continue;
            }
            if (isAbsentContentStub(msg)) {
              recordUnavailableViewOnce(msg, null, { onlyById: true, reason: 'absent_node' });
              console.warn(`⚠️ [ver] Mensagem recebida sem conteúdo do WhatsApp (Message absent from node | chat=${msg.key.remoteJid}, id=${msg.key.id}).`);
              continue;
            }
            registrarFalhaDeDescriptografia(msg.key);
            continue;
          }

          // Registra visualização única imediatamente antes de qualquer resolução assíncrona no handleMessages
          recordIncomingViewOnce(msg);

          try {
            await handleMessages(sock, msg);
          } catch (err) {
            console.error('Erro ao processar mensagem no loop principal:', err);
          }
        }
      }
    });

    // Captura atualizações de mensagens (ex: reenvio/descriptografia tardia de visualização única)
    sock.ev.on('messages.update', (updates) => {
      for (const item of updates || []) {
        if (item?.update?.message && item?.key) {
          const updatedMsg = { key: item.key, message: item.update.message };
          recordUpsertTrace(updatedMsg);
          recordIncomingViewOnce(updatedMsg);
        }
      }
    });
  } finally {
    isStartingBot = false;
  }
}

// Inicia o bot
startBot().catch(err => {
  console.error('Erro ao iniciar o bot:', err);
});
