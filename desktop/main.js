// Rotaz desktop: o mesmo gateway e o mesmo painel da versão de terminal, empacotados com janela e bandeja.
// O servidor roda no processo principal; a janela só abre o painel em 127.0.0.1, sem acesso ao Node.
import { app, BrowserWindow, Tray, Menu, nativeImage, nativeTheme, shell, dialog, safeStorage, Notification, ipcMain } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import updaterPkg from 'electron-updater'; // MIT, do mesmo projeto do electron-builder

const { autoUpdater } = updaterPkg;

const here = path.dirname(fileURLToPath(import.meta.url));
// Empacotado, o servidor é copiado para ./server; em desenvolvimento, usa o repositório (pasta acima).
const serverRoot = app.isPackaged ? path.join(here, 'server') : path.join(here, '..');
const assets = path.join(here, 'assets');

if (process.env.ROTAZ_USER_DATA) app.setPath('userData', process.env.ROTAZ_USER_DATA); // isolamento em testes
const dataDir = process.env.ROTAZ_DATA ?? path.join(app.getPath('userData'), 'data');
const startHidden = process.argv.includes('--hidden') || app.getLoginItemSettings().wasOpenedAsHidden;

// Iniciar com o sistema. Windows e macOS: registro nativo do Electron. Linux: o Electron não tem esse registro,
// então o app grava um atalho XDG em ~/.config/autostart (o padrão do GNOME, KDE, XFCE e outros).
const linuxAutostart = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'autostart', 'rotaz.desktop');
function setLoginItem(enabled) {
  if (process.platform !== 'linux') { app.setLoginItemSettings({ openAtLogin: enabled, openAsHidden: true, args: ['--hidden'] }); return; }
  try {
    if (!enabled) { fs.rmSync(linuxAutostart, { force: true }); return; }
    // No AppImage, o executável real muda a cada abertura; APPIMAGE aponta para o arquivo que a pessoa baixou.
    // Dentro das aspas do Exec, a especificação XDG pede barra invertida antes de " ` $ e \.
    const exe = (process.env.APPIMAGE || process.execPath).replace(/(["`$\\])/g, '\\$1');
    fs.mkdirSync(path.dirname(linuxAutostart), { recursive: true });
    const entry = ['[Desktop Entry]', 'Type=Application', 'Name=Rotaz', `Exec="${exe}" --hidden`, 'X-GNOME-Autostart-enabled=true', 'Terminal=false', ''];
    fs.writeFileSync(linuxAutostart, entry.join('\n'));
  } catch { /* sem permissão na pasta: a opção fica desligada */ }
}
const loginItemOn = () => (process.platform === 'linux' ? fs.existsSync(linuxAutostart) : app.getLoginItemSettings().openAtLogin);

let win = null;
let tray = null;
let gateway = null;      // instância própria do servidor
let panelUrl = null;     // URL do painel (própria ou de um Rotaz já rodando)
let quitting = false;
let i18n = null;        // src/i18n.js do servidor: mesmos dicionários do painel
/** Língua da bandeja e dos avisos: a escolhida no painel; no automático, a do sistema. */
const lang = () => (i18n ? i18n.resolveLang(gateway?.store.ui.lang ?? 'auto') : 'pt-BR');
/** Traduz um texto (com {0}, {1}… para os argumentos). Sem os dicionários carregados, fica em português. */
const T = (key, ...args) => (i18n ? i18n.tr(lang(), new i18n.LocalError(key, ...args)) : key.replace(/\{(\d+)\}/g, (m, i) => args[i] ?? m));

// Segunda cópia: só avisa a primeira (second-instance) e sai, sem subir gateway, bandeja nem janela.
const primary = app.requestSingleInstanceLock();
if (!primary) app.quit();

// ---------- um Rotaz por vez ----------
/**
 * Trava entre todos os apps Rotaz desta conta do sistema. A trava acima é do Electron e vale por app: o Rotaz e o
 * Rotaz Teste são apps diferentes para ele e abriam juntos, brigando pelo mesmo endereço e pela mesma porta (e, ao
 * achar a porta ocupada, um abria o painel do outro). Esta é um canal local, um pipe no Windows e um socket nos
 * outros sistemas: só um app consegue abrir, e ele some sozinho quando o app fecha, sem arquivo esquecido.
 * Execuções isoladas de teste (ROTAZ_USER_DATA, com dados e porta próprios) ficam de fora.
 */
const APP_LOCK = process.platform === 'win32'
  ? `\\\\.\\pipe\\rotaz-desktop-${os.userInfo().username}`
  : path.join(os.tmpdir(), `rotaz-desktop-${os.userInfo().uid}.sock`);
let appLock = null; // fica aberto enquanto o app roda

/** Pergunta ao Rotaz que segura a trava quem ele é ('who') ou pede que mostre a janela ('show'). */
function askLockHolder(cmd) {
  return new Promise((resolve) => {
    const c = net.connect(APP_LOCK);
    let reply = '';
    c.setEncoding('utf8');
    c.setTimeout(2000, () => { c.destroy(); resolve(null); });
    c.on('connect', () => c.write(`${cmd}\n`));
    c.on('data', (d) => { reply += d; });
    c.on('end', () => { try { resolve(JSON.parse(reply).product || 'Rotaz'); } catch { resolve('Rotaz'); } });
    c.on('error', () => resolve(null));
  });
}

/** Pega a trava. Devolve null quando conseguiu (ou quando não há como travar) e o nome do outro app quando ele já está aberto. */
async function holdAppLock() {
  if (process.env.ROTAZ_USER_DATA) return null;
  const listen = () => new Promise((resolve, reject) => {
    const srv = net.createServer((sock) => {
      sock.setEncoding('utf8');
      sock.on('error', () => {});
      sock.once('data', (msg) => {
        if (String(msg).trim() === 'show') {
          showWindow();
          // O pedido vem de outro processo, e o Windows só faria a janela piscar na barra: sobe-a um instante acima das outras.
          if (win) {
            win.setAlwaysOnTop(true); win.moveTop(); win.focus();
            setTimeout(() => { if (win && !win.isDestroyed()) win.setAlwaysOnTop(false); }, 800);
          }
        }
        sock.end(JSON.stringify({ product: app.getName() }));
      });
    });
    srv.once('error', reject);
    srv.listen(APP_LOCK, () => { srv.removeListener('error', reject); resolve(srv); });
  });
  try { appLock = await listen(); return null; } catch (e) {
    if (e.code !== 'EADDRINUSE') return null; // sem como travar, o app segue como antes
    const other = await askLockHolder('who');
    if (other) return other;
    // socket esquecido por um app encerrado à força (macOS e Linux): apaga e pega a trava
    if (process.platform !== 'win32') { try { fs.rmSync(APP_LOCK, { force: true }); appLock = await listen(); } catch { /* segue sem trava */ } }
    return null;
  }
}

/** Outro Rotaz já está aberto: explica, oferece mostrar a janela dele e sai sem subir nada. */
async function blockedBy(other) {
  await loadI18n();
  const me = app.getName();
  const { response } = await dialog.showMessageBox({
    type: 'info', title: me, noLink: true, defaultId: 0, cancelId: 1,
    message: T('O {0} já está aberto', other),
    detail: T('Feche o {0} antes de abrir o {1}. Os dois usam o mesmo endereço e a mesma porta, e abertos juntos um atrapalharia o outro.', other, me),
    buttons: [T('Mostrar o {0}', other), T('Fechar')],
  });
  if (response === 0) await askLockHolder('show');
  app.exit(0);
}
/**
 * Identidade do app no Windows (AppUserModelID): decide o ícone da barra de tarefas, o agrupamento das janelas e de
 * quem são os avisos. Tem de ser igual ao `appId` do build, que o instalador grava nos atalhos. Cada build leva a sua
 * em package.json (`appUserModelId`; o Rotaz Teste troca por `-c.extraMetadata.appUserModelId=dev.rotaz.teste`).
 * Sem compilar, quem roda é o electron.exe: usa outra identidade, para o Windows não guardar o ícone do Electron
 * na identidade do app de verdade (era isso que deixava o átomo do Electron na barra de tarefas).
 */
const APP_META = (() => { try { return JSON.parse(fs.readFileSync(path.join(here, 'package.json'), 'utf8')); } catch { return {}; } })();
const APP_ID = app.isPackaged ? (APP_META.appUserModelId ?? 'dev.rotaz.app') : 'dev.rotaz.dev';
if (process.platform === 'win32') app.setAppUserModelId(APP_ID); // identidade dos avisos no Windows

/**
 * O Windows só mostra um aviso (inclusive o balão da bandeja, que vira notificação no Windows 10 e 11)
 * se houver um atalho no menu Iniciar com o mesmo AppUserModelID do processo. Sem isso, descarta em
 * silêncio. Atualizações por cima de uma instalação antiga mantêm o atalho antigo, que pode ter outro
 * ID (ex.: electron.app.Rotaz): aqui o app confere e corrige o próprio atalho.
 */
function repairStartMenuShortcut() {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  // o nome do produto (Rotaz ou Rotaz Teste) é o do atalho e o do executável
  const name = app.getName();
  const lnk = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', `${name}.lnk`);
  try {
    if (!fs.existsSync(lnk)) return;
    const s = shell.readShortcutLink(lnk);
    if (path.basename(s.target).toLowerCase() !== `${name}.exe`.toLowerCase() || s.appUserModelId === APP_ID) return;
    shell.writeShortcutLink(lnk, 'update', { appUserModelId: APP_ID });
  } catch { /* atalho ilegível: os avisos podem não aparecer, mas o app segue */ }
}
app.on('second-instance', () => showWindow());

/**
 * No Windows, o cofre do Electron guarda a própria chave em userData/Local State, e o Chromium só grava esse
 * arquivo alguns segundos depois (ou ao sair). Até lá, master.safe.pending marca que a chave mestra ainda não é
 * durável: se o app for encerrado à força nesse intervalo (queda de energia, por exemplo), a próxima abertura
 * recomeça com uma chave nova em vez de ficar sem abrir.
 */
function confirmVaultOnDisk(pending) {
  const durable = () => { try { return !!JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'Local State'), 'utf8')).os_crypt?.encrypted_key; } catch { return false; } };
  const check = () => { if (!durable()) return false; fs.rmSync(pending, { force: true }); return true; };
  if (check()) return;
  const t = setInterval(() => { if (check()) clearInterval(t); }, 2000);
  t.unref();
}
/**
 * Chave mestra. No Windows usa o DPAPI, como a versão de terminal (assim a pasta de dados é a mesma
 * para os dois). No macOS e no Linux, uma chave aleatória guardada pelo cofre do sistema (safeStorage).
 *
 * O DPAPI da versão de terminal passa pelo PowerShell, que em alguns computadores não roda (antivírus, política
 * da empresa, PATH estragado). Nesse caso, e só quando ainda não existe chave (`force`, na primeira abertura), o
 * Windows também usa o cofre do Electron, que chama o DPAPI direto, sem PowerShell. Nas aberturas seguintes o
 * arquivo master.safe indica essa escolha.
 */
function prepareMasterKey({ force = false } = {}) {
  if (process.env.GATEWAY_MASTER_KEY) return undefined;
  const file = path.join(dataDir, 'master.safe'), pending = `${file}.pending`;
  if (process.platform === 'win32' && !force && (fs.existsSync(path.join(dataDir, 'master.dpapi')) || !fs.existsSync(file))) return undefined;
  if (!safeStorage.isEncryptionAvailable()) return undefined; // cai no arquivo 0600 da versão de terminal
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  let key = null;
  if (fs.existsSync(file)) {
    try { key = safeStorage.decryptString(fs.readFileSync(file)); }
    catch {
      if (!fs.existsSync(pending)) throw new i18n.LocalError('O cofre do sistema não decifrou a chave mestra desta pasta de dados: ela foi criada por outro usuário ou em outro computador. Nada foi alterado.');
      // A chave do cofre nunca chegou ao disco (ver confirmVaultOnDisk): nada cifrado com ela pode ser lido, e só
      // existia o que foi criado naqueles segundos. Recomeça, deixando a configuração antiga de lado.
      const cfg = path.join(dataDir, 'config.json');
      if (fs.existsSync(cfg)) fs.renameSync(cfg, path.join(dataDir, `config.ilegivel-${Date.now()}.json`));
      fs.rmSync(file, { force: true });
    }
  }
  if (!key) {
    key = crypto.randomBytes(32).toString('base64');
    if (process.platform === 'win32') fs.writeFileSync(pending, '', { mode: 0o600 }); // antes da chave: nunca há chave sem a marca
    fs.writeFileSync(file, safeStorage.encryptString(key), { mode: 0o600 });
  }
  if (fs.existsSync(pending)) confirmVaultOnDisk(pending);
  process.env.GATEWAY_MASTER_KEY = key; // só existe dentro deste processo
  return 'keychain';
}

const probe = (port) => new Promise((resolve) => {
  const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 1500 }, (res) => {
    let s = '';
    res.on('data', (c) => { s += c; });
    res.on('end', () => resolve(res.statusCode === 200 && s.includes('"ok"')));
  });
  req.on('error', () => resolve(false));
  req.on('timeout', () => { req.destroy(); resolve(false); });
});

/** Dicionários do servidor para a bandeja e os avisos. "Automático" = idioma do sistema, como o Windows ou o macOS informam. */
async function loadI18n() {
  if (i18n) return;
  i18n = await import(pathToFileURL(path.join(serverRoot, 'src', 'i18n.js')).href);
  if (!process.env.ROTAZ_LANG) process.env.ROTAZ_LANG = i18n.detect([...(app.getPreferredSystemLanguages?.() ?? []), app.getLocale()]);
}

async function startGateway() {
  const { createServer } = await import(pathToFileURL(path.join(serverRoot, 'src', 'index.js')).href);
  await loadI18n();
  process.env.ROTAZ_VERSION = app.getVersion(); // a tela Sobre e os backups mostram a versão do app
  const { setAutoStartHandler } = await import(pathToFileURL(path.join(serverRoot, 'src', 'autostart.js')).href);
  setAutoStartHandler({
    label: 'Iniciar com o sistema',
    set: (enabled) => { setLoginItem(enabled); buildTrayMenu(); },
  });
  let keySourceName = prepareMasterKey();
  const port = process.env.ROTAZ_PORT !== undefined ? Number(process.env.ROTAZ_PORT) : undefined;
  const open = () => createServer({ dataDir, port, quiet: true, desktop: true, keySourceName });
  let instance;
  try { instance = open(); } catch (e) {
    // Windows onde o PowerShell não roda: na criação da chave (nada gravado ainda), ela vai para o cofre do Electron.
    // Com a chave já criada pelo DPAPI (Unprotect), não há troca possível: o erro explica o motivo.
    if (e.code !== 'DPAPI_UNAVAILABLE' || e.op !== 'Protect') throw e;
    keySourceName = prepareMasterKey({ force: true });
    if (!keySourceName) throw e;
    instance = open();
    instance.log.warn(`DPAPI pelo PowerShell indisponível (${e.why}${e.tech ? `: ${e.tech}` : ''}); chave mestra guardada no cofre do app`);
  }
  try {
    await instance.listen();
  } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e;
    const p = instance.store.server.port;
    await instance.close();
    // Outro app Rotaz não chega aqui (a trava acima o barra antes); sobra a versão de terminal (npm start) nesta
    // porta: o app abre esse painel em vez de brigar por ela.
    if (await probe(p)) { panelUrl = `http://127.0.0.1:${p}/`; return; }
    throw new i18n.LocalError('A porta {0} está ocupada por outro programa. Feche-o ou troque a porta do Rotaz.', p);
  }
  gateway = instance;
  // Versões anteriores guardavam a ação ao fechar na configuração do gateway: migra uma vez.
  if (prefs.closeAction === undefined && ['tray', 'quit'].includes(instance.store.server.closeAction)) savePrefs({ closeAction: instance.store.server.closeAction });
  // Qualquer mudança gravada (iniciar com o sistema, idioma, atualizações) reflete na hora na bandeja.
  instance.store.on('change', () => { buildTrayMenu(); autoUpdater.autoInstallOnAppQuit = updatesEnabled(); });
  // Orçamento: avisa uma vez por período ao chegar perto do limite e ao atingi-lo.
  instance.budget.onAlert(({ period, level, spent, limit, currency, action }) => {
    const fmt = (v) => new Intl.NumberFormat(lang(), { style: 'currency', currency }).format(v);
    const amount = period === 'day' ? T('Hoje: {0} de {1}.', fmt(spent), fmt(limit)) : T('Este mês: {0} de {1}.', fmt(spent), fmt(limit));
    if (level === 'warn') return showNotice(T('Gasto perto do limite'), amount);
    const what = action === 'block' ? T('Os pedidos do Claude Code estão sendo recusados até o fim do período.')
      : action === 'switch' ? T('Os pedidos estão indo para o modelo de reserva até o fim do período.')
      : T('Os pedidos continuam normalmente; só o aviso está ativo.');
    showNotice(T('Limite de gastos atingido'), `${amount} ${what}`);
  });
  const { port: actual } = instance.store.server;
  panelUrl = `http://127.0.0.1:${actual}/`;
  // O registro de inicialização segue o que está salvo no painel.
  setLoginItem(!!instance.store.server.autoStart);
}

function createWindow() {
  const mac = process.platform === 'darwin';
  win = new BrowserWindow({
    width: 1400, height: 900, minWidth: 980, minHeight: 640,
    title: 'Rotaz', show: false, autoHideMenuBar: true,
    // A barra de título é desenhada pelo painel. No macOS ficam os botões nativos, embutidos na barra.
    frame: mac,
    ...(mac && { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 13 } }),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#121110' : '#f3f1ec',
    icon: path.join(assets, 'icon.png'),
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false, preload: path.join(here, 'preload.cjs') },
  });
  const sendMax = () => win.webContents.send('rotaz:maximized', win.isMaximized());
  win.on('maximize', sendMax);
  win.on('unmaximize', sendMax);
  Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]) : null);
  const origin = new URL(panelUrl).origin;
  // A janela só navega dentro do painel; links externos abrem no navegador padrão.
  win.webContents.on('will-navigate', (e, url) => { if (new URL(url).origin !== origin) { e.preventDefault(); openExternal(url); } });
  win.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' }; });
  win.on('close', (e) => {
    if (quitting) return;
    // O que fazer ao fechar é escolha do usuário (Configurações → Sistema e segurança).
    // Encerrar: o ícone da bandeja manteria o processo vivo sem janelas, então o app sai explicitamente
    // (will-quit fecha o gateway antes).
    // O quit é adiado: chamado dentro deste mesmo evento (já cancelado), o Electron entenderia que a
    // janela recusou fechar e abortaria o encerramento.
    if (closeAction() === 'quit') { e.preventDefault(); quitting = true; setImmediate(() => app.quit()); return; }
    e.preventDefault();
    win.hide();
    trayNotice();
  });
  win.once('ready-to-show', () => { if (!startHidden) showWindow(); });
  const first = gateway?.setupToken ? `#setup=${gateway.setupToken}` : '';
  win.loadURL(panelUrl + first);
}

// Controles da janela pedidos pela barra de título do painel. Só aceita a janela do app e o painel local.
const fromPanel = (e) => win && e.sender === win.webContents && panelUrl && !!e.senderFrame && new URL(e.senderFrame.url).origin === new URL(panelUrl).origin;
ipcMain.on('rotaz:window', (e, action) => {
  if (!fromPanel(e)) return;
  if (action === 'minimize') win.minimize();
  else if (action === 'toggle-maximize') { if (win.isMaximized()) win.unmaximize(); else win.maximize(); }
  else if (action === 'close') win.close(); // o handler de close manda para a bandeja
});
ipcMain.handle('rotaz:is-maximized', (e) => (fromPanel(e) ? win.isMaximized() : false));

function openExternal(url) {
  try { if (/^https?:$/.test(new URL(url).protocol)) shell.openExternal(url); } catch { /* URL inválida: ignora */ }
}

// A janela abre sempre maximizada na primeira vez que aparece (também quando o app começou escondido na bandeja).
let shownOnce = false;
function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  if (!shownOnce) { shownOnce = true; win.maximize(); }
  win.show();
  win.focus();
}

/**
 * Preferências do próprio app (não do gateway): ficam em userData/desktop.json. Assim valem também quando
 * o app abre um Rotaz que já estava rodando, como a versão de terminal.
 */
const prefsFile = path.join(app.getPath('userData'), 'desktop.json');
let prefs = (() => {
  try { return JSON.parse(fs.readFileSync(prefsFile, 'utf8')) ?? {}; } catch { return {}; }
})();
function savePrefs(patch) {
  const next = { ...prefs, ...patch };
  fs.mkdirSync(path.dirname(prefsFile), { recursive: true });
  const tmp = `${prefsFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  fs.renameSync(tmp, prefsFile);
  prefs = next;
  buildTrayMenu();
}
const closeAction = () => (prefs.closeAction === 'quit' ? 'quit' : 'tray');
function setCloseAction(value) {
  if (!['tray', 'quit'].includes(value)) throw new Error('Ação ao fechar inválida.');
  savePrefs({ closeAction: value });
}
// Abertura animada: só na primeira vez que o app abre. ROTAZ_SPLASH=always mostra sempre (para testar).
ipcMain.handle('rotaz:splash', (e, seen) => {
  if (!fromPanel(e)) throw new Error('Origem não autorizada.');
  if (seen === true) { savePrefs({ splashSeen: true }); return false; }
  return process.env.ROTAZ_SPLASH === 'always' || !prefs.splashSeen;
});
/**
 * Exportar perfil. O download de um blob pelo Chromium abria uma janela "Salvar como" sem dono, com o endereço
 * blob: no título, que ficava atrás do Rotaz maximizado: parecia que nada acontecia. Aqui a janela de salvar é
 * do sistema, presa à do Rotaz, e só o arquivo escolhido nela é gravado. O conteúdo tem de ser um backup do Rotaz.
 */
const MAX_BACKUP_BYTES = 50 * 1024 * 1024;
ipcMain.handle('rotaz:save-profile', async (e, text, name) => {
  if (!fromPanel(e)) throw new Error('Origem não autorizada.');
  if (typeof text !== 'string' || !text || Buffer.byteLength(text) > MAX_BACKUP_BYTES) throw new Error(T('Este arquivo não é um backup do Rotaz.'));
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  if (parsed?.kind !== 'rotaz-backup') throw new Error(T('Este arquivo não é um backup do Rotaz.'));
  const base = String(name ?? '').replace(/[^\w.-]/g, '').replace(/^\.+/, '').slice(0, 80).replace(/\.json$/i, '') || 'rotaz-perfil';
  const dir = prefs.exportDir && fs.existsSync(prefs.exportDir) ? prefs.exportDir : app.getPath('documents');
  const opts = { title: T('Salvar o perfil do Rotaz'), defaultPath: path.join(dir, `${base}.json`), buttonLabel: T('Salvar'),
    filters: [{ name: T('Backup do Rotaz'), extensions: ['json'] }], properties: ['showOverwriteConfirmation', 'createDirectory'] };
  const r = win && !win.isDestroyed() ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
  if (r.canceled || !r.filePath) return { saved: false };
  const file = /\.json$/i.test(r.filePath) ? r.filePath : `${r.filePath}.json`;
  const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 }); // pode levar as chaves cifradas: só o dono lê
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    gateway?.log.warn(`exportar perfil: não foi possível gravar (${err.code ?? err.message})`);
    throw new Error(T('Não foi possível salvar o arquivo nessa pasta. Escolha outra.'));
  }
  try { savePrefs({ exportDir: path.dirname(file) }); } catch { /* só a lembrança da pasta */ }
  return { saved: true, name: path.basename(file) };
});

ipcMain.handle('rotaz:close-action', (e, value) => {
  if (!fromPanel(e)) throw new Error('Origem não autorizada.');
  if (value !== undefined) setCloseAction(value);
  return closeAction();
});

/**
 * Aviso que sai do ícone da bandeja ao fechar a janela: o app continua aberto e o gateway funcionando.
 * No Windows é o balão da própria bandeja; no macOS e no Linux, uma notificação do sistema.
 */
// O aviso é esporádico: no primeiro fechamento e depois no máximo uma vez a cada 7 dias.
// A data fica em desktop.json, então vale entre reinícios do app. ROTAZ_NOTICE_EVERY_MS ajusta o intervalo em testes.
const NOTICE_EVERY_MS = Number(process.env.ROTAZ_NOTICE_EVERY_MS) || 7 * 24 * 60 * 60 * 1000;
function trayNotice() {
  let last = Number(prefs.lastTrayNoticeAt) || 0;
  if (last > Date.now()) last = 0; // relógio ajustado para trás: não silencia o aviso para sempre
  if (Date.now() - last < NOTICE_EVERY_MS) { debug('aviso omitido: já mostrado recentemente'); return; }
  savePrefs({ lastTrayNoticeAt: Date.now() });
  const title = T('O Rotaz continua aberto');
  const content = gateway?.store.server.gatewayEnabled === false
    ? T('O app segue na bandeja, com o gateway desligado. Clique no ícone para abrir ou use Sair do Rotaz para encerrar.')
    : T('O gateway segue funcionando na bandeja. Clique no ícone para abrir ou use Sair do Rotaz para encerrar.');
  showNotice(title, content);
}

/** Notificação do sistema com o ícone do Rotaz; se o sistema recusar, o balão da bandeja (Windows). */
function showNotice(title, content) {
  const icon = nativeImage.createFromPath(path.join(assets, 'icon.png'));
  const balloon = () => { if (process.platform === 'win32' && tray) tray.displayBalloon({ title, content, icon, largeIcon: false, noSound: true }); };
  if (!Notification.isSupported()) { debug('notificação não suportada: balão'); balloon(); return; }
  // Notificação nativa (no Windows, um aviso com o ícone e o nome do Rotaz). Se o sistema recusar, cai no balão.
  const n = new Notification({ title, body: content, icon, silent: true });
  n.on('show', () => debug('notificação exibida'));
  n.on('failed', (_e, err) => { debug(`notificação recusada: ${err}`); balloon(); });
  n.on('click', showWindow);
  n.show();
  debug(`notificação enviada (AUMID ${APP_ID})`);
}

// Diagnóstico dos avisos: ROTAZ_DEBUG_NOTICE=1 grava em userData/notice-debug.log. Sem dados sensíveis.
function debug(msg) {
  if (!process.env.ROTAZ_DEBUG_NOTICE) return;
  try { fs.appendFileSync(path.join(app.getPath('userData'), 'notice-debug.log'), `${new Date().toISOString()} ${msg}\n`); } catch { /* ignora */ }
}

// ---------- atualização automática ----------
// No Windows, o app instalado baixa a versão nova das Releases do GitHub em segundo plano e instala ao reiniciar
// (o instalador confere o sha512 publicado com a Release). No macOS, sem assinatura da Apple, não há instalação
// automática: o painel só avisa (src/updates.js). Tudo respeita a opção "Atualizações" em Configurações.
const upd = { mode: 'none', status: 'idle', current: app.getVersion(), version: null, percent: 0, error: null, checkedAt: null };
const updatesEnabled = () => (gateway ? gateway.store.server.updateCheck !== false : true);
function setUpd(patch) {
  Object.assign(upd, patch);
  if (win && !win.isDestroyed()) win.webContents.send('rotaz:update', { ...upd });
}
function checkUpdates() {
  if (upd.mode !== 'auto' || !updatesEnabled() || ['checking', 'downloading', 'ready'].includes(upd.status)) return;
  autoUpdater.checkForUpdates().catch(() => { /* o evento 'error' já registra */ });
}
function setupUpdater() {
  if (process.platform !== 'win32' || !app.isPackaged || process.env.ROTAZ_NO_UPDATER) return;
  upd.mode = 'auto';
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = updatesEnabled();
  autoUpdater.logger = null;
  autoUpdater.on('checking-for-update', () => setUpd({ status: 'checking', error: null }));
  autoUpdater.on('update-not-available', () => setUpd({ status: 'none', checkedAt: Date.now() }));
  autoUpdater.on('update-available', (info) => setUpd({ status: 'downloading', version: info.version, percent: 0, checkedAt: Date.now() }));
  autoUpdater.on('download-progress', (p) => setUpd({ status: 'downloading', percent: Math.round(p.percent) }));
  autoUpdater.on('update-downloaded', (info) => {
    setUpd({ status: 'ready', version: info.version, percent: 100 });
    buildTrayMenu();
    showNotice(T('Atualização pronta'), T('O Rotaz {0} foi baixado. Reinicie para usar a versão nova.', info.version));
  });
  autoUpdater.on('error', (e) => {
    // Release publicada sem os arquivos da atualização (feita à mão ou antes dela existir): não há o que instalar.
    if (/latest[\w-]*\.yml/.test(String(e?.message)) && /404/.test(String(e?.message))) { setUpd({ status: 'none', error: null, checkedAt: Date.now() }); return; }
    setUpd({ status: 'error', error: String(e?.message ?? e).slice(0, 200), checkedAt: Date.now() });
    gateway?.log.warn(`atualização automática falhou: ${upd.error}`);
  });
  setTimeout(checkUpdates, 15000);
  setInterval(checkUpdates, 6 * 3600 * 1000).unref();
}
function installUpdate() {
  if (upd.status !== 'ready') return;
  quitting = true;
  autoUpdater.quitAndInstall(true, true); // instalação silenciosa e o app abre de novo em seguida
}
ipcMain.handle('rotaz:update', (e, action) => {
  if (!fromPanel(e)) return null;
  if (action === 'check') checkUpdates();
  if (action === 'install') installUpdate();
  return { ...upd, enabled: updatesEnabled() };
});

function buildTrayMenu() {
  if (!tray) return;
  const running = gateway ? T('Gateway ativo em {0}', new URL(panelUrl).host) : T('Conectado ao Rotaz em {0}', new URL(panelUrl).host);
  tray.setContextMenu(Menu.buildFromTemplate([
    upd.status === 'ready' && { label: T('Reiniciar e atualizar para {0}', upd.version), click: installUpdate },
    upd.status === 'ready' && { type: 'separator' },
    { label: T('Abrir Rotaz'), click: showWindow },
    { label: running, enabled: false },
    { type: 'separator' },
    { label: T('Iniciar com o sistema'), type: 'checkbox', checked: loginItemOn(), enabled: !!gateway,
      // Registro primeiro: a mudança gravada redesenha a bandeja, e a marcação lê o registro (loginItemOn).
      click: (item) => { setLoginItem(item.checked); gateway.store.updateServer({ autoStart: item.checked }); } },
    { label: T('Ao fechar a janela'), submenu: [
      { label: T('Manter na bandeja'), type: 'radio', checked: closeAction() === 'tray', click: () => setCloseAction('tray') },
      { label: T('Encerrar o Rotaz'), type: 'radio', checked: closeAction() === 'quit', click: () => setCloseAction('quit') },
    ] },
    { label: T('Abrir pasta de dados'), enabled: !!gateway, click: () => shell.openPath(dataDir) },
    { label: T('Redefinir a senha do painel…'), enabled: !!gateway, click: resetPanelPassword },
    { type: 'separator' },
    { label: T('Sair do Rotaz'), click: () => { quitting = true; app.quit(); } },
  ].filter(Boolean)));
}

/**
 * Esqueci a senha. Só pelo menu da bandeja, que é de quem usa esta máquina (quem abre a bandeja já poderia
 * editar a pasta de dados). Pede confirmação, apaga a senha, encerra as sessões e abre a tela de criar a nova,
 * já com o código de primeiro acesso. Provedores, chaves, rotas e o token do gateway não mudam.
 */
let resetting = false;
async function resetPanelPassword() {
  if (!gateway || resetting) return;
  resetting = true;
  try {
    showWindow();
    const opts = {
      type: 'warning', title: T('Redefinir a senha do painel'),
      message: T('Criar uma senha nova para o painel?'),
      detail: T('A senha atual deixa de valer e quem estiver com o painel aberto precisa entrar de novo. Provedores, chaves de API, rotas e o token do gateway continuam como estão: o Claude Code e os outros apps seguem funcionando.'),
      buttons: [T('Redefinir a senha'), T('Cancelar')], defaultId: 1, cancelId: 1, noLink: true,
    };
    const { response } = win && !win.isDestroyed() ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
    if (response !== 0 || !gateway) return;
    const token = gateway.resetPassword();
    // Só muda o fragmento, então não se espera o carregamento (o painel recarrega sozinho ao receber #setup=).
    if (win && !win.isDestroyed()) { win.loadURL(`${panelUrl}#setup=${token}`).catch(() => {}); showWindow(); }
  } catch (e) {
    dialog.showErrorBox(T('Redefinir a senha do painel'), i18n ? i18n.tr(lang(), e) : e.message);
  } finally { resetting = false; }
}

function createTray() {
  const file = process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png';
  const img = nativeImage.createFromPath(path.join(assets, file));
  if (process.platform === 'darwin') img.setTemplateImage(true);
  tray = new Tray(img);
  tray.setToolTip('Rotaz');
  tray.on('click', showWindow);
  buildTrayMenu();
}

app.whenReady().then(async () => {
  if (!primary) return;
  const other = await holdAppLock();
  if (other) { await blockedBy(other); return; }
  repairStartMenuShortcut();
  try { await startGateway(); } catch (e) {
    // `tech` (só nos erros da chave mestra) é o detalhe para quem for pedir ajuda; não contém segredos.
    dialog.showErrorBox(T('Rotaz não conseguiu iniciar'), (i18n ? i18n.tr(lang(), e) : e.message) + (e.tech ? `\n\n${e.tech}` : ''));
    app.exit(1);
    return;
  }
  createTray();
  createWindow();
  setupUpdater();
  app.on('activate', showWindow); // macOS: clique no ícone do Dock
});

app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', () => { /* continua na bandeja */ });
app.on('will-quit', async (e) => {
  if (!gateway) return;
  e.preventDefault();
  const g = gateway;
  gateway = null;
  try { await g.close(); } finally { app.exit(0); }
});
