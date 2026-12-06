// Criptografia em repouso: AES-256-GCM com chave mestra de 32 bytes.
// A chave mestra vem, nesta ordem, de: GATEWAY_MASTER_KEY (env) -> DPAPI do Windows -> arquivo 0600.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { LocalError, K } from './i18n.js';

// O DPAPI do Windows é chamado pelo PowerShell. Primeiro pelo caminho do sistema (não depende do PATH, que
// instaladores e "otimizadores" às vezes estragam), depois pelo PATH e, por fim, pelo PowerShell 7.
const powershells = () => {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  return [path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), 'powershell.exe', 'pwsh.exe'];
};
// O motivo da falha sai como código de saída: as mensagens do PowerShell mudam com o idioma do Windows; os códigos, não.
// 3 = PowerShell em modo restrito (política da máquina); 5 = o próprio DPAPI recusou; 6 = outro erro.
const DPAPI = (op) => `$ErrorActionPreference='Stop'; if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { exit 3 }; ` +
  `try { Add-Type -AssemblyName System.Security } catch { }; $i=[Console]::In.ReadToEnd().Trim(); ` +
  `try { [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${op}([Convert]::FromBase64String($i),$null,'CurrentUser')) } ` +
  `catch { if ($_.Exception.GetBaseException() -is [Security.Cryptography.CryptographicException]) { exit 5 }; exit 6 }`;

const WHY = {
  missing: K('O Windows PowerShell não foi encontrado neste computador. O Rotaz precisa dele para proteger a chave mestra.'),
  timeout: K('O Windows PowerShell demorou demais para responder. Um antivírus pode estar segurando a execução. Tente abrir o Rotaz de novo.'),
  restricted: K('Uma política de segurança deste computador restringe o PowerShell e impede o Rotaz de proteger a chave mestra.'),
  refused: K('O Windows não decifrou a chave mestra desta pasta de dados: ela foi criada por outro usuário ou em outro computador. Nada foi alterado.'),
  failed: K('O Rotaz não conseguiu usar a proteção de chaves do Windows (erro {0}). Um antivírus ou uma política de segurança pode estar bloqueando o PowerShell.'),
};
/** Falha ao usar o DPAPI. `op` é Protect (criar a chave) ou Unprotect (ler); `why` diz o motivo; `tech` é o detalhe para suporte. */
export class DpapiError extends LocalError {
  constructor(op, why, detail, tech = '') {
    super(WHY[why], detail);
    this.code = 'DPAPI_UNAVAILABLE';
    this.op = op;
    this.why = why;
    this.tech = tech;
  }
}

/** Protege ou lê um valor (base64) com o DPAPI da conta do Windows. O valor só passa pela entrada padrão. */
export function dpapi(op, b64, exes = powershells()) {
  let last = { why: 'missing', detail: '', tech: '' };
  for (const exe of exes) {
    const r = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-Command', DPAPI(op)], { input: b64, encoding: 'utf8', windowsHide: true, timeout: 30000 });
    const out = r.stdout?.trim() ?? '';
    if (r.status === 0 && /^[A-Za-z0-9+/]+=*$/.test(out)) return out;
    if (r.error?.code === 'ENOENT') continue; // este PowerShell não existe aqui: tenta o próximo
    const detail = String(r.error?.code ?? r.signal ?? r.status);
    const tech = `${path.basename(exe)}: ${detail} ${String(r.stderr ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)}`.trim();
    if (r.error?.code === 'ETIMEDOUT') { last = { why: 'timeout', detail, tech }; break; }
    if (r.status === 3) { last = { why: 'restricted', detail, tech }; break; } // política da máquina: vale para qualquer PowerShell
    if (r.status === 5) { last = { why: op === 'Unprotect' ? 'refused' : 'failed', detail: 'DPAPI', tech }; break; }
    last = { why: 'failed', detail, tech };
  }
  throw new DpapiError(op, last.why, last.detail, last.tech);
}

/** Resolve a chave mestra sem nunca registrá-la. */
export function loadMasterKey(dataDir) {
  const salt = () => {
    const f = path.join(dataDir, 'master.salt');
    if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomBytes(16).toString('base64'), { mode: 0o600 });
    return Buffer.from(fs.readFileSync(f, 'utf8'), 'base64');
  };
  const env = process.env.GATEWAY_MASTER_KEY;
  if (env) {
    if (env.length < 32) throw new Error('GATEWAY_MASTER_KEY precisa ter ao menos 32 caracteres.');
    return { key: crypto.scryptSync(env, salt(), 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }), source: 'env' };
  }
  if (process.platform === 'win32') {
    const f = path.join(dataDir, 'master.dpapi');
    if (fs.existsSync(f)) return { key: Buffer.from(dpapi('Unprotect', fs.readFileSync(f, 'utf8').trim()), 'base64'), source: 'dpapi' };
    const key = crypto.randomBytes(32);
    fs.writeFileSync(f, dpapi('Protect', key.toString('base64')), { mode: 0o600 });
    return { key, source: 'dpapi' };
  }
  const f = path.join(dataDir, 'master.key');
  if (fs.existsSync(f)) return { key: Buffer.from(fs.readFileSync(f, 'utf8').trim(), 'base64'), source: 'file' };
  const key = crypto.randomBytes(32);
  fs.writeFileSync(f, key.toString('base64'), { mode: 0o600 });
  return { key, source: 'file' };
}

export class Vault {
  constructor(key) { this.key = key; }
  /** `aad` amarra o texto cifrado ao seu contexto: uma chave copiada para outro campo não decifra. */
  encrypt(plain, aad = '') {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    c.setAAD(Buffer.from(aad));
    const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
    return `v1.${iv.toString('base64')}.${c.getAuthTag().toString('base64')}.${ct.toString('base64')}`;
  }
  decrypt(blob, aad = '') {
    const [v, iv, tag, ct] = String(blob).split('.');
    if (v !== 'v1') throw new Error('formato de segredo desconhecido');
    const d = crypto.createDecipheriv('aes-256-gcm', this.key, Buffer.from(iv, 'base64'));
    d.setAAD(Buffer.from(aad));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
  }
}

const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return `s1.${salt.toString('base64')}.${crypto.scryptSync(pw, salt, 32, SCRYPT).toString('base64')}`;
}
export function verifyPassword(pw, stored) {
  const [v, salt, hash] = String(stored).split('.');
  if (v !== 's1') return false;
  const expect = Buffer.from(hash, 'base64');
  const got = crypto.scryptSync(String(pw), Buffer.from(salt, 'base64'), 32, SCRYPT);
  return expect.length === got.length && crypto.timingSafeEqual(expect, got);
}

export const sha256 = (s) => crypto.createHash('sha256').update(s).digest();
export const safeEqual = (a, b) => crypto.timingSafeEqual(sha256(String(a)), sha256(String(b)));
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
export const shortId = () => crypto.randomBytes(6).toString('hex');
