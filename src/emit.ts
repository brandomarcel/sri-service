import { EmitInvoiceOutput, ReceptionStatus, AuthorizationStatus } from './types';
import { recepcionConVerificacion, autorizacion, autorizacionConPolling, isRecibida, getReceptionStatus, parseAutorizacion, isRetryableSriError, maskAccessKey, SriTransportError, SriSoapFaultError, SriHttpRedirectError, SriXmlValidationError } from './sri';
import * as dotenv from 'dotenv';
import {
  generateInvoiceXML,
  generateCreditNoteXML,
  generateDebitNoteXML,
  generateRemissionGuideXML,
  signXML,
  InvoiceVersion,
  Invoice
} from 'open-factura-ec';
import { createHash, randomUUID } from 'crypto';
import { createClient } from 'redis';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import { spawn } from 'child_process';
import * as os from 'os';
import * as path from 'path';
import { getSriUrls } from './sri-config';
import { generateWithholdingXML, WITHHOLDING_VERSION } from './withholding';
import { generatePurchaseSettlementXML, PURCHASE_SETTLEMENT_VERSION } from './purchase-settlement';

dotenv.config();

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const DEFAULT_VERSION: InvoiceVersion = "2.1.0";


function numeric8FromKey(key: string): string {
  // Derivar 8 dígitos decimales estables desde el hash
  const hex = createHash('md5').update(key).digest('hex');   // 32 hex
  const asInt = parseInt(hex.slice(0, 8), 16);               // 32 bits
  return (asInt % 100000000).toString().padStart(8, '0');    // 8 dígitos 0-9
}

const redisClient = createClient({
  url: REDIS_URL,
  socket: { reconnectStrategy: (retries) => retries >= 3 ? new Error('Redis unavailable') : Math.min(retries * 50, 2000) }
});
redisClient.on('error', (err) => console.error('Redis Client Error:', err instanceof Error ? err.message : 'unknown'));
let redisConnected = false;
(async () => {
  try { await redisClient.connect(); redisConnected = true; console.log('Conectado a Redis'); }
  catch (e) { console.error('Redis no disponible, usando memoria:', e instanceof Error ? e.message : 'unknown'); }
})();
type CachedResponse = EmitInvoiceOutput & { payload_hash?: string };
const memoryStore = new Map<string, { response: CachedResponse, timestamp: number }>();

function stateFields(
  receptionStatus: ReceptionStatus,
  authorizationStatus: AuthorizationStatus
): Pick<EmitInvoiceOutput, 'reception_status' | 'authorization_status' | 'reception_confirmed'> {
  return {
    reception_status: receptionStatus,
    authorization_status: authorizationStatus,
    reception_confirmed: receptionStatus === 'RECIBIDA'
  };
}

function receptionProcessingMessage(label: string, receptionStatus: ReceptionStatus): string {
  return receptionStatus === 'RECIBIDA'
    ? `${label} fue recibida. La autorización se está consultando en segundo plano.`
    : `${label} pudo haber llegado al SRI; la recepción no fue confirmada y la autorización se está consultando.`;
}

/**
 * Código de una respuesta PROCESSING. `SRI_RECEIVED` solo cuando el SRI
 * confirmó la recepción; si la recepción quedó incierta (corte, timeout) se
 * usa `SRI_RECEPTION_UNCONFIRMED`. Ambos son pendientes: solo se consulta,
 * nunca se reenvía con otra clave.
 */
function processingCode(receptionStatus: ReceptionStatus): 'SRI_RECEIVED' | 'SRI_RECEPTION_UNCONFIRMED' {
  return receptionStatus === 'RECIBIDA' ? 'SRI_RECEIVED' : 'SRI_RECEPTION_UNCONFIRMED';
}
type ResendOptions = { resend?: boolean };

/**
 * Errores guardados en los que el SRI nunca confirmó nada: falló el transporte
 * o el SRI respondió un SOAP Fault (p. ej. JBAS014559 «component is shutting
 * down»). Reenviar la misma clave es seguro. No incluye XML inválido ni
 * rechazos: reenviarlos daría el mismo resultado.
 */
const RESENDABLE_ERROR_CODES = new Set([
  'SRI_SOAP_FAULT', 'SRI_TIMEOUT', 'SRI_CONNECTION_RESET', 'SRI_CONNECTION_REFUSED', 'SRI_CONNECTION_ERROR',
  'SRI_PIPE', 'SRI_TLS_ERROR', 'SRI_HTTP_502', 'SRI_HTTP_503', 'SRI_HTTP_504', 'SRI_HTTP_REDIRECT'
]);

/**
 * Reenviar la misma clave solo si el SRI no confirmó la recepción: respuesta
 * guardada PROCESSING sin recepción, o ERROR de transporte/SOAP Fault.
 */
function isResendEligible(cached: CachedResponse): boolean {
  if (cached.reception_confirmed === true || cached.reception_status === 'RECIBIDA' || cached.reception_status === 'DEVUELTA') {
    return false;
  }
  if (cached.status === 'PROCESSING') return true;
  return cached.status === 'ERROR' && RESENDABLE_ERROR_CODES.has(String(cached.code || ''));
}

function logResend(environment: string, cached: CachedResponse, action: 'resend' | 'skipped'): void {
  console.info(
    `[SRI RESEND] misma clave environment=${environment} accessKey=${cached.accessKey ? maskAccessKey(cached.accessKey) : 'none'} ` +
    `previousStatus=${cached.status} previousCode=${cached.code || 'none'} action=${action}`
  );
}

const RESEND_SKIPPED_MESSAGE = 'No se reenvió: el comprobante ya tiene un estado del SRI.';

function resendSkippedResponse(cached: CachedResponse): CachedResponse {
  // `resend_skipped` permite al cliente no contar este intento como un reenvío real.
  return { ...normalizeCachedResponse(cached), resend_skipped: true, messages: [...(cached.messages || []), RESEND_SKIPPED_MESSAGE] };
}

const cacheCleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [k,v] of memoryStore.entries()) if (now - v.timestamp > 24*60*60*1000) memoryStore.delete(k);
}, 60*60*1000);
cacheCleanupTimer.unref();

function stableStringify(obj: any): string {
  const all = new Set<string>(); JSON.stringify(obj, (k,v)=> (all.add(k), v));
  return JSON.stringify(obj, Array.from(all).sort());
}
function payloadHash(payload: any): string {
  const c = { ...payload }; delete c.idempotency_key;
  delete c.trace_id;
  delete c.resend_same_key;
  return createHash('sha256').update(stableStringify(c)).digest('hex');
}

type PipelineContext = {
  traceId: string;
  documentType: string;
  environment: string;
  idempotencyKey: string;
  accessKey?: string;
};

function maskedIdempotencyKey(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

function logPipeline(
  level: 'info' | 'warn' | 'error',
  event: string,
  context: PipelineContext,
  details: Record<string, unknown> = {}
): void {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    service: 'api-facturacion',
    event,
    traceId: context.traceId,
    documentType: context.documentType,
    environment: context.environment,
    idempotencyKeyHash: maskedIdempotencyKey(context.idempotencyKey),
    ...(context.accessKey ? { accessKey: maskAccessKey(context.accessKey) } : {}),
    ...details
  };
  const line = `[SRI PIPELINE] ${JSON.stringify(entry)}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.info(line);
}

function pipelineContext(payload: any, documentType: string, environment: string, idempotencyKey: string): PipelineContext {
  const suppliedTraceId = typeof payload?.trace_id === 'string' ? payload.trace_id.trim() : '';
  return {
    traceId: suppliedTraceId && suppliedTraceId.length <= 128 ? suppliedTraceId : randomUUID(),
    documentType,
    environment,
    idempotencyKey
  };
}

function logPipelineError(error: unknown): Record<string, unknown> {
  const value = error as any;
  return {
    code: value?.code || 'UNEXPECTED_ERROR',
    statusHttp: value?.statusCode,
    phase: value?.phase,
    message: publicErrorMessage(error, 'No se pudo completar la etapa del flujo SRI.')
  };
}

async function getCachedResponse(key: string): Promise<CachedResponse | null> {
  try {
    if (redisConnected) { const raw = await redisClient.get(`idempotency:${key}`); return raw ? JSON.parse(raw) : null; }
    const m = memoryStore.get(key); return m ? m.response : null;
  } catch { return null; }
}
async function setCachedResponse(key: string, response: CachedResponse, ttlSec = 24*60*60, context?: PipelineContext) {
  try {
    if (redisConnected) await redisClient.setEx(`idempotency:${key}`, ttlSec, JSON.stringify(response));
    else memoryStore.set(key, { response, timestamp: Date.now() });
    if (context) {
      logPipeline('info', 'state.persisted', context, {
        status: response.status,
        code: response.code,
        stateStore: redisConnected ? 'redis' : 'memory',
        ttlSec
      });
    }
  } catch (e) {
    console.error('Cache set error:', e);
    if (context) logPipeline('error', 'state.persistence_failed', context, logPipelineError(e));
  }
}

type DistributedLockToken = {
  key: string;
  token: string;
};

export class SharedStateUnavailableError extends Error {
  readonly statusCode = 503;
  readonly code = 'SRI_STATE_UNAVAILABLE' as const;

  constructor() {
    super('El estado compartido de idempotencia no está disponible.');
    this.name = 'SharedStateUnavailableError';
  }
}

const localLocks = new Map<string, string>();

async function acquireDistributedLock(key: string, requestHash: string): Promise<DistributedLockToken | null> {
  const token = randomUUID();
  if (redisConnected) {
    const result = await redisClient.set('idempotency-lock:' + key, token + ':' + requestHash, {
      NX: true,
      EX: 180
    });
    return result === 'OK' ? { key, token } : null;
  }

  if (process.env.NODE_ENV === 'production') {
    throw new SharedStateUnavailableError();
  }

  if (localLocks.has(key)) return null;
  localLocks.set(key, token);
  return { key, token };
}

async function releaseDistributedLock(lock: DistributedLockToken): Promise<void> {
  if (redisConnected) {
    try {
      const current = await redisClient.get('idempotency-lock:' + lock.key);
      if (current?.startsWith(lock.token + ':')) {
        await redisClient.del('idempotency-lock:' + lock.key);
      }
    } catch (error) {
      console.error('[SRI IDEMPOTENCY] no se pudo liberar el lock compartido:', error instanceof Error ? error.message : 'unknown');
    }
    return;
  }
  if (localLocks.get(lock.key) === lock.token) localLocks.delete(lock.key);
}

async function withDistributedLock(
  payload: any,
  operation: () => Promise<EmitInvoiceOutput>,
  options: ResendOptions = {}
): Promise<EmitInvoiceOutput> {
  const normalizedPayload = withProviderRuc(payload);
  const key = documentIdempotencyKey(normalizedPayload);
  const requestHash = payloadHash(normalizedPayload);
  const cached = await getCachedResponse(key);
  if (cached) {
    if (cached.payload_hash !== requestHash) {
      throw new CertificateInputError('La idempotency_key ya está asociada a otro comprobante.');
    }
    if (!options.resend) return normalizeCachedResponse(cached);
    const environment = normalizedPayload.env || 'test';
    if (!isResendEligible(cached)) {
      logResend(environment, cached, 'skipped');
      return resendSkippedResponse(cached);
    }
    logResend(environment, cached, 'resend');
  }

  const lock = await acquireDistributedLock(key, requestHash);
  if (!lock) {
    const latest = await getCachedResponse(key);
    if (latest && latest.payload_hash === requestHash) return normalizeCachedResponse(latest);
    return {
      ok: true,
      status: 'PROCESSING',
      code: 'SRI_IN_PROGRESS',
      messages: ['El comprobante ya está siendo procesado por otra instancia.'],
      payload_hash: requestHash
    };
  }

  try {
    return await operation();
  } finally {
    await releaseDistributedLock(lock);
  }
}

async function fetchAsBase64(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https') ? https : http;
    lib.get(url, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return fetchAsBase64(res.headers.location).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('base64')));
    }).on('error', reject);
  });
}
async function readCertificateFile(filePath: string) {
  return fs.promises.readFile(filePath);
}

export class CertificateInputError extends Error {
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'CertificateInputError';
  }
}

function publicErrorMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : '';
  // Nunca devolver rutas temporales, detalles PKCS#12 ni mensajes que puedan
  // incluir material sensible de la librería de firma.
  if (/p12|pkcs|certificate|certificado|private key|password|contraseña|sri-p12-|\/tmp\//i.test(message)) {
    return fallback;
  }
  return message || fallback;
}

function sriErrorResponse(error: unknown, accessKey?: string, payloadHash?: string): EmitInvoiceOutput {
  const code = error instanceof SriTransportError || error instanceof SriSoapFaultError || error instanceof SriHttpRedirectError || error instanceof SriXmlValidationError
    ? error.code
    : 'SRI_CONNECTION_ERROR';
  const attempts = error instanceof SriTransportError ? error.attempts : undefined;
  return {
    ok: false,
    status: 'ERROR',
    code,
    attempts,
    accessKey,
    messages: [error instanceof SriTransportError || error instanceof SriSoapFaultError || error instanceof SriHttpRedirectError || error instanceof SriXmlValidationError
      ? error.message
      : publicErrorMessage(error, 'No se pudo completar la solicitud al SRI.')],
    payload_hash: payloadHash
  };
}

function normalizeCachedResponse(cached: CachedResponse): CachedResponse {
  if (cached.status === 'ERROR' || cached.status === 'NOT_AUTHORIZED') {
    return { ...cached, ok: false, code: cached.code || 'SRI_REJECTED' };
  }
  return cached;
}

type CertificateInput = {
  p12_base64?: string;
  p12_url?: string;
  p12_path?: string;
  urlFirma?: string;
};

function certificateAllowedDirectories(): string[] {
  const configured = process.env.SRI_CERTIFICATE_ALLOWED_DIR || process.env.SRI_CERTIFICATES_DIR;
  return configured
    ? configured.split(path.delimiter).filter(Boolean).map((dir) => path.resolve(dir))
    : [];
}

function isPathInside(childPath: string, parentPath: string): boolean {
  const relative = path.relative(parentPath, childPath);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function readControlledCertificateFile(filePath: string): Promise<Buffer> {
  if (!(filePath.startsWith('/') || filePath.startsWith('./') || path.isAbsolute(filePath))) {
    throw new CertificateInputError('La ruta heredada del certificado no tiene un formato permitido.');
  }

  const allowedDirectories = certificateAllowedDirectories();
  if (!allowedDirectories.length) {
    throw new CertificateInputError('La carpeta permitida para certificados no está configurada.');
  }

  try {
    const resolvedPath = path.resolve(process.cwd(), filePath);
    const realPath = await fs.promises.realpath(resolvedPath);
    const realAllowedDirectories = await Promise.all(
      allowedDirectories.map(async (directory) => {
        try { return await fs.promises.realpath(directory); } catch { return null; }
      })
    );

    if (!realAllowedDirectories.some((directory) => directory && isPathInside(realPath, directory))) {
      throw new CertificateInputError('La ruta del certificado está fuera de la carpeta permitida.');
    }

    const stat = await fs.promises.stat(realPath);
    if (!stat.isFile()) throw new CertificateInputError('El certificado indicado no es un archivo.');
    return await readCertificateFile(realPath);
  } catch (error) {
    if (error instanceof CertificateInputError) throw error;
    throw new CertificateInputError('No se encontró el archivo del certificado.');
  }
}

function extractBase64Payload(value: string): string {
  const trimmed = value.trim();
  const dataUri = /^data:[^,]*;base64,(.*)$/is.exec(trimmed);
  return (dataUri ? dataUri[1] : trimmed).replace(/\s+/g, '');
}

function isValidBase64(value: string): boolean {
  if (!value || value.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return false;
  const paddingIndex = value.indexOf('=');
  if (paddingIndex !== -1 && paddingIndex < value.length - 2) return false;
  const unpadded = value.replace(/=+$/, '');
  const decoded = Buffer.from(value, 'base64');
  if (!decoded.length) return false;
  return decoded.toString('base64').replace(/=+$/, '') === unpadded;
}

function decodeCertificateBase64(value: string): Buffer {
  const cleanBase64 = extractBase64Payload(value);
  if (!cleanBase64) throw new CertificateInputError('El Base64 del certificado está vacío.');
  if (!isValidBase64(cleanBase64)) throw new CertificateInputError('El Base64 del certificado no es válido.');

  const p12Buffer = Buffer.from(cleanBase64, 'base64');
  if (!p12Buffer.length) throw new CertificateInputError('El Buffer del certificado está vacío.');
  return p12Buffer;
}

async function readCertificateFromInput(input: CertificateInput): Promise<Buffer> {
  // Base64 real siempre tiene prioridad sobre las rutas heredadas.
  if (input.p12_base64 !== undefined) {
    const cleanBase64 = extractBase64Payload(input.p12_base64);
    const trimmed = input.p12_base64.trim();
    const isDataUri = /^data:/i.test(trimmed);
    if (isDataUri || isValidBase64(cleanBase64) || !(trimmed.startsWith('/') || trimmed.startsWith('./'))) {
      return decodeCertificateBase64(input.p12_base64);
    }
    return readControlledCertificateFile(trimmed);
  }

  const url = input.p12_url || input.urlFirma;
  if (url) return decodeCertificateBase64(await fetchAsBase64(url));
  if (input.p12_path !== undefined) {
    const trimmedPath = input.p12_path.trim();
    if (!trimmedPath) throw new CertificateInputError('No se proporcionó certificado (p12_base64 o p12_path).');
    return readControlledCertificateFile(trimmedPath);
  }
  throw new CertificateInputError('No se proporcionó certificado (p12_base64 o p12_path).');
}

// Exportadas para pruebas de integración y para mantener una única ruta de
// validación en cualquier consumidor interno del servicio.
export const resolveCertificateBuffer = readCertificateFromInput;

type OpenSslResult = { code: number | null; stdout: string; stderr: string };

function runOpenSsl(args: string[], input: string | Buffer): Promise<OpenSslResult> {
  return new Promise((resolve, reject) => {
    const executable = process.env.OPENSSL_BIN || (process.platform === 'win32' ? 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe' : 'openssl');
    const child = spawn(executable, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk) => stdout.push(Buffer.from(chunk)));
    child.stderr.on('data', (chunk) => stderr.push(Buffer.from(chunk)));
    child.on('error', reject);
    child.on('close', (code) => resolve({
      code,
      stdout: Buffer.concat(stdout).toString('utf8'),
      stderr: Buffer.concat(stderr).toString('utf8')
    }));
    child.stdin.end(input);
  });
}

async function validateP12File(filePath: string, password: string): Promise<void> {
  let result: OpenSslResult;
  try {
    result = await runOpenSsl(['pkcs12', '-in', filePath, '-passin', 'stdin', '-nodes'], password);
  } catch {
    throw new CertificateInputError('No se pudo validar el certificado P12.');
  }

  // OpenSSL 3 requiere -legacy para algunos P12 antiguos.
  if (result.code !== 0 && /unsupported|legacy|inner_evp_generic_fetch/i.test(result.stderr)) {
    try {
      result = await runOpenSsl(['pkcs12', '-legacy', '-in', filePath, '-passin', 'stdin', '-nodes'], password);
    } catch {
      throw new CertificateInputError('No se pudo validar el certificado P12.');
    }
  }

  if (result.code !== 0) {
    if (/mac verify|invalid password|bad decrypt|pkcs12 cipherfinal/i.test(result.stderr)) {
      throw new CertificateInputError('La contraseña del certificado es incorrecta.');
    }
    throw new CertificateInputError('El archivo no es un certificado P12 válido.');
  }

  const certificate = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(result.stdout)?.[0];
  if (!certificate) throw new CertificateInputError('El P12 no contiene un certificado digital.');
  if (!/-----BEGIN (?:PRIVATE KEY|RSA PRIVATE KEY|EC PRIVATE KEY)-----/.test(result.stdout)) {
    throw new CertificateInputError('El P12 no contiene una clave privada.');
  }

  const dates = await runOpenSsl(['x509', '-noout', '-startdate', '-enddate'], certificate);
  if (dates.code !== 0) throw new CertificateInputError('No se pudo leer la vigencia del certificado.');
  const notBefore = /^notBefore=(.+)$/im.exec(dates.stdout)?.[1];
  const notAfter = /^notAfter=(.+)$/im.exec(dates.stdout)?.[1];
  const start = notBefore ? Date.parse(notBefore) : NaN;
  const end = notAfter ? Date.parse(notAfter) : NaN;
  const now = Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    throw new CertificateInputError('No se pudo leer la vigencia del certificado.');
  }
  if (now < start) throw new CertificateInputError('El certificado todavía no está vigente.');
  if (now > end) throw new CertificateInputError('El certificado está vencido.');
}

async function withTemporaryCertificate<T>(p12Buffer: Buffer, password: string, callback: (filePath: string) => Promise<T>): Promise<T> {
  const tempDirectory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sri-p12-'));
  const tempPath = path.join(tempDirectory, 'certificate.p12');
  try {
    await fs.promises.writeFile(tempPath, p12Buffer, { mode: 0o600 });
    await fs.promises.chmod(tempPath, 0o600);
    await validateP12File(tempPath, password);
    return await callback(tempPath);
  } finally {
    await fs.promises.rm(tempPath, { force: true }).catch(() => undefined);
    await fs.promises.rm(tempDirectory, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function validateCertificateBuffer(p12Buffer: Buffer, password: string): Promise<void> {
  if (!p12Buffer.length) throw new CertificateInputError('El Buffer del certificado está vacío.');
  if (!password) throw new CertificateInputError('Falta la contraseña del certificado.');
  await withTemporaryCertificate(p12Buffer, password, async () => undefined);
}

// open-factura-ec todavía emite objetos de clave privada por console.log durante
// la firma. Se serializa esta sección para impedir que ese debug filtre secretos.
let signingTail = Promise.resolve();
async function signXmlWithCertificate(xml: string, input: CertificateInput, password: string): Promise<string> {
  const p12Buffer = await readCertificateFromInput(input);
  if (!p12Buffer.length) throw new CertificateInputError('El Buffer del certificado está vacío.');
  if (!password) throw new CertificateInputError('Falta la contraseña del certificado.');

  let release!: () => void;
  const previous = signingTail;
  signingTail = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  const originalLog = console.log;
  console.log = (...args: any[]) => {
    if (typeof args[0] === 'string' && /DEBUG (?:typeof )?privateKeyObj/i.test(args[0])) return;
    originalLog(...args);
  };
  try {
    return await withTemporaryCertificate(p12Buffer, password, (tempPath) => signXML(xml, tempPath, password));
  } finally {
    console.log = originalLog;
    release();
  }
}

function parseRecepcionMensajes(resp: any): string[] {
  try {
    const raiz = resp?.respuestaRecepcionComprobante ?? resp?.RespuestaRecepcionComprobante ?? resp;
    const comp = raiz?.comprobantes?.comprobante;
    const first = Array.isArray(comp) ? comp[0] : comp;
    const mensajes = first?.mensajes?.mensaje;
    const list = Array.isArray(mensajes) ? mensajes : mensajes ? [mensajes] : [];
    const textos = list.map((m: any) =>
      [m?.identificador, m?.mensaje, m?.informacionAdicional].filter(Boolean).join(': ')
    );
    const estado = String(raiz?.estado || '').toUpperCase();
    if (estado && !['RECIBIDA', ''].includes(estado)) textos.unshift(`Estado recepción: ${estado}`);
    return textos.length ? textos : ['Recepción SRI devuelta sin mensajes.'];
  } catch {
    return ['No se pudieron parsear los mensajes de recepción.'];
  }
}

function isSriProcessingReception(resp: any): boolean {
  if (isRecibida(resp)) return true;
  const raiz = resp?.respuestaRecepcionComprobante ?? resp?.RespuestaRecepcionComprobante ?? resp;
  const comp = raiz?.comprobantes?.comprobante;
  const first = Array.isArray(comp) ? comp[0] : comp;
  const mensajes = first?.mensajes?.mensaje;
  const list = Array.isArray(mensajes) ? mensajes : mensajes ? [mensajes] : [];
  return list.some((message: any) => {
    const code = String(message?.identificador ?? message?.codigo ?? '').trim();
    return code === '43' || code === '70';
  });
}


function extractFromXml(xml: string) {
  const key = /<\s*claveAcceso\s*>\s*(\d{49})\s*<\s*\/\s*claveAcceso\s*>/i.exec(xml)?.[1] ?? null;
  const amb = /<\s*ambiente\s*>\s*([12])\s*<\s*\/\s*ambiente\s*>/i.exec(xml)?.[1] ?? null;
  return { accessKey: key, ambiente: amb ? (amb === '2' ? 'prod' : 'test') : null };
}


type ElectronicDocumentPayload = {
  idempotency_key?: string;
  infoTributaria?: any;
  infoFactura?: any;
  infoNotaCredito?: any;
  infoNotaDebito?: any;
  infoGuiaRemision?: any;
  infoCompRetencion?: any;
  infoLiquidacionCompra?: any;
  proveedor_ruc?: string;
  infoAdicional?: { campos?: Array<{ nombre: string; valor: string }> };
  [key: string]: any;
};

function documentDate(payload: ElectronicDocumentPayload): string {
  return payload.infoFactura?.fechaEmision
    || payload.infoNotaCredito?.fechaEmision
    || payload.infoNotaDebito?.fechaEmision
    || payload.infoGuiaRemision?.fechaIniTransporte
    || payload.infoCompRetencion?.fechaEmision
    || payload.infoLiquidacionCompra?.fechaEmision
    || '';
}

function documentIdempotencyKey(payload: ElectronicDocumentPayload): string {
  return payload.idempotency_key
    || `${payload.infoTributaria?.ruc}-${payload.infoTributaria?.estab}-${payload.infoTributaria?.ptoEmi}-${payload.infoTributaria?.secuencial}-${documentDate(payload)}`;
}

/**
 * Anexo 26 de la ficha SRI 2.34: cuando la emisión se realiza mediante un
 * proveedor tecnológico, el RUC del proveedor debe viajar en infoAdicional.
 */
function withProviderRuc<T extends ElectronicDocumentPayload>(payload: T): T {
  const providerRuc = payload.proveedor_ruc || process.env.SRI_PROVEEDOR_RUC;
  if (!providerRuc) return payload;
  if (!/^\d{13}$/.test(providerRuc)) {
    throw new CertificateInputError('proveedor_ruc debe contener 13 dígitos numéricos.');
  }

  const configuredFields = payload.infoAdicional?.campos;
  const fields = Array.isArray(configuredFields) ? [...configuredFields] : [];
  const existing = fields.find((field) => field.nombre === 'RUC Proveedor');
  if (existing && existing.valor !== providerRuc) {
    throw new CertificateInputError('El RUC Proveedor del comprobante no coincide con la configuración de la API.');
  }
  if (!existing) fields.push({ nombre: 'RUC Proveedor', valor: providerRuc });

  return {
    ...payload,
    infoAdicional: { ...(payload.infoAdicional || {}), campos: fields }
  };
}

// ======================= FACTURA (JSON) =======================

const invoicesInFlight = new Map<string, { payloadHash: string; promise: Promise<EmitInvoiceOutput> }>();

function invoiceIdempotencyKey(payload: any): string {
  return documentIdempotencyKey(payload);
}

function validateCertificateRequest(payload: any): void {
  const certificate = payload?.certificate;
  if (!certificate) throw new CertificateInputError('Falta el certificado.');
  if (!certificate.password) throw new CertificateInputError('Falta la contraseña del certificado.');
  if (!certificate.p12_base64 && !certificate.p12_path && !certificate.p12_url) {
    throw new CertificateInputError('No se proporcionó certificado (p12_base64 o p12_path).');
  }
  if (certificate.p12_base64 !== undefined) {
    const value = String(certificate.p12_base64).trim();
    const cleanBase64 = extractBase64Payload(value);
    const isLegacyPath = (value.startsWith('/') || value.startsWith('./')) && !isValidBase64(cleanBase64);
    if (!isLegacyPath) decodeCertificateBase64(value);
  }
}

export async function emitirFactura(rawPayload: any): Promise<EmitInvoiceOutput> {
  // resend_same_key no forma parte de la identidad del comprobante: no entra a la clave de idempotencia ni al hash.
  const { resend_same_key: resendFlag, ...cleanPayload } = rawPayload || {};
  const resend = resendFlag === true;
  const payload = withProviderRuc(cleanPayload);
  validateCertificateRequest(payload);
  const idempotencyKey = invoiceIdempotencyKey(payload);
  const requestHash = payloadHash(payload);
  const inFlight = invoicesInFlight.get(idempotencyKey);
  if (inFlight) {
    if (inFlight.payloadHash !== requestHash) {
      throw new CertificateInputError('La idempotency_key ya está asociada a otro comprobante.');
    }
    return inFlight.promise;
  }

  const operation = withDistributedLock(payload, () => emitirFacturaInternal(payload, { resend }), { resend });
  invoicesInFlight.set(idempotencyKey, { payloadHash: requestHash, promise: operation });
  try {
    return await operation;
  } finally {
    if (invoicesInFlight.get(idempotencyKey)?.promise === operation) invoicesInFlight.delete(idempotencyKey);
  }
}

const authorizationJobs = new Map<string, Promise<CachedResponse>>();

function queueAuthorizationPolling(params: {
  idempotencyKey: string;
  authorizationUrl: string;
  accessKey: string;
  signedXml: string;
  payloadHash: string;
  environment: string;
  receptionStatus: ReceptionStatus;
  context?: PipelineContext;
}): Promise<CachedResponse> {
  const existingJob = authorizationJobs.get(params.idempotencyKey);
  if (existingJob) return existingJob;

  const job = (async () => {
    try {
      if (params.context) {
        logPipeline('info', 'authorization.polling.started', params.context, {
          maxAttempts: 3,
          intervalMs: 5000,
          receptionStatus: params.receptionStatus,
          receptionConfirmed: params.receptionStatus === 'RECIBIDA'
        });
      }
      const auth = await autorizacionConPolling(params.authorizationUrl, params.accessKey, {
        maxAttempts: 3,
        intervalMs: 5000,
        traceId: params.context?.traceId,
        documentType: params.context?.documentType
      });
      const parsed = parseAutorizacion(auth);
      if (params.context) {
        logPipeline('info', 'authorization.polling.completed', params.context, {
          status: parsed.estado,
          authorizationNumberPresent: Boolean(parsed.number),
          authorizationDatePresent: Boolean(parsed.date)
        });
      }

      if (parsed.estado === 'PENDIENTE' || parsed.estado === 'DESCONOCIDO') {
        const out: CachedResponse = {
          ok: true,
          status: 'PROCESSING',
          code: processingCode(params.receptionStatus),
          accessKey: params.accessKey,
          ...stateFields(params.receptionStatus, 'PENDIENTE'),
          trace_id: params.context?.traceId,
          xml_signed_base64: Buffer.from(params.signedXml).toString('base64'),
          messages: [parsed.errorMsg || (params.receptionStatus === 'RECIBIDA'
            ? 'Esperando autorización del SRI.'
            : 'Esperando autorización del SRI; recepción no confirmada.')],
          payload_hash: params.payloadHash
        };
        console.info(
          `[SRI ASYNC] autorización pendiente ` +
        `environment=${params.environment} accessKey=${maskAccessKey(params.accessKey)} ` +
          `status=PROCESSING message=${out.messages?.join(' | ') || 'none'}`
        );
        await setCachedResponse(params.idempotencyKey, out, 24 * 60 * 60, params.context);
        return out;
      }

      if (parsed.estado === 'NO AUTORIZADO') {
        const out: CachedResponse = {
          ok: false,
          status: 'NOT_AUTHORIZED',
          code: 'SRI_REJECTED',
          accessKey: params.accessKey,
          ...stateFields(params.receptionStatus, 'NO_AUTORIZADO'),
          trace_id: params.context?.traceId,
          xml_signed_base64: Buffer.from(params.signedXml).toString('base64'),
          messages: [parsed.errorMsg || 'El comprobante no fue autorizado.'],
          payload_hash: params.payloadHash
        };
        await setCachedResponse(params.idempotencyKey, out, 24 * 60 * 60, params.context);
        return out;
      }

      const out: CachedResponse = {
        ok: true,
        status: 'AUTHORIZED',
        code: 'SRI_AUTHORIZED',
        accessKey: params.accessKey,
        ...stateFields(params.receptionStatus, 'AUTORIZADO'),
        trace_id: params.context?.traceId,
        authorization: { number: parsed.number, date: parsed.date },
        xml_signed_base64: Buffer.from(params.signedXml).toString('base64'),
        xml_authorized_base64: parsed.xmlAut ? Buffer.from(parsed.xmlAut).toString('base64') : undefined,
        messages: [],
        payload_hash: params.payloadHash
      };
      await setCachedResponse(params.idempotencyKey, out, 24 * 60 * 60, params.context);
      return out;
    } catch (error) {
      const out: CachedResponse = isRetryableSriError(error) || error instanceof SriHttpRedirectError
        ? {
            ok: true,
            status: 'PROCESSING',
            code: error instanceof SriHttpRedirectError ? 'SRI_AUTHORIZATION_PENDING' : processingCode(params.receptionStatus),
            accessKey: params.accessKey,
            ...stateFields(params.receptionStatus, 'PENDIENTE'),
            trace_id: params.context?.traceId,
            xml_signed_base64: Buffer.from(params.signedXml).toString('base64'),
            messages: [
              error instanceof SriHttpRedirectError
                ? 'La autorización continúa pendiente. El SRI respondió temporalmente con una redirección.'
                : (params.receptionStatus === 'RECIBIDA'
                  ? 'La autorización continuará en segundo plano.'
                  : 'La solicitud pudo haber llegado al SRI; la recepción no fue confirmada.')
            ],
            payload_hash: params.payloadHash
          }
        : sriErrorResponse(error, params.accessKey, params.payloadHash) as CachedResponse;
      await setCachedResponse(params.idempotencyKey, out, 24 * 60 * 60, params.context);
      console.error(
        `[SRI ASYNC] autorización fallida ` +
        `environment=${params.environment} accessKey=${maskAccessKey(params.accessKey)} ` +
        `code=${out.code || 'SRI_CONNECTION_ERROR'}`
      );
      return out as CachedResponse;
    }
  })().finally(() => {
    authorizationJobs.delete(params.idempotencyKey);
  });

  authorizationJobs.set(params.idempotencyKey, job);
  return job;
}

async function emitirFacturaInternal(payload: any, options: ResendOptions = {}): Promise<EmitInvoiceOutput> {
  payload = withProviderRuc(payload);
  const idempotencyKey = documentIdempotencyKey(payload);
  const reqHash = payloadHash(payload);

  const env = payload.env || 'test';
  const { recepcion: recepcionUrl, autorizacion: autorizacionUrl } = getSriUrls(env);
  const context = pipelineContext(payload, 'factura', env, idempotencyKey);
  let stage = 'input';
  const startedAt = Date.now();
  logPipeline('info', 'pipeline.started', context, { status: 'STARTED' });

  const cached = await getCachedResponse(idempotencyKey);
  if (cached) {
    if (cached.payload_hash !== reqHash) {
      logPipeline('warn', 'idempotency.conflict', context, { status: 'ERROR', code: 'VALIDATION_ERROR' });
      throw new CertificateInputError('La idempotency_key ya está asociada a otro comprobante.');
    }
    if (options.resend && isResendEligible(cached)) {
      logPipeline('info', 'idempotency.resend_same_key', context, { status: cached.status, code: cached.code });
    } else {
      logPipeline('info', 'idempotency.cache_hit', context, { status: cached.status, code: cached.code });
      const base = options.resend ? resendSkippedResponse(cached) : normalizeCachedResponse(cached);
      return { ...base, trace_id: cached.trace_id || context.traceId };
    }
  }

  const { version = DEFAULT_VERSION, infoTributaria, infoFactura, detalles, infoAdicional, certificate } = payload;
  if (!infoTributaria || !infoFactura || !detalles || !certificate) {
    throw new CertificateInputError('Datos incompletos en el payload.');
  }
  if (!certificate.password) throw new CertificateInputError('Falta la contraseña del certificado.');

const numericCode =
  typeof payload.numeric_code === 'string' && /^\d{8}$/.test(payload.numeric_code)
    ? payload.numeric_code
    : numeric8FromKey(idempotencyKey);

  const sriInvoice: Invoice = { version: version as InvoiceVersion, infoTributaria, infoFactura, detalles, infoAdicional };
  let accessKey: string | undefined;
  let receptionStatus: ReceptionStatus = 'NOT_SENT';

  try {
    stage = 'generation';
    const generationStartedAt = Date.now();
    const { xml, accessKey: generatedAccessKey } = generateInvoiceXML(sriInvoice, numericCode);
    accessKey = generatedAccessKey;
    context.accessKey = accessKey;
    logPipeline('info', 'xml.generated', context, {
      durationMs: Date.now() - generationStartedAt,
      xmlBytes: Buffer.byteLength(xml, 'utf8'),
      numericCodeSource: payload.numeric_code ? 'request' : 'derived'
    });
    if (options.resend && String(infoTributaria?.claveAcceso ?? '') !== generatedAccessKey) {
      throw new CertificateInputError('El reenvío exige la misma clave de acceso.');
    }
    stage = 'signing';
    const signingStartedAt = Date.now();
    logPipeline('info', 'signature.started', context);
    const signedXml = await signXmlWithCertificate(xml, {
      p12_base64: certificate.p12_base64,
      p12_url: certificate.p12_url,
      p12_path: certificate.p12_path
    }, certificate.password);
    logPipeline('info', 'signature.completed', context, {
      durationMs: Date.now() - signingStartedAt,
      signedXmlBytes: Buffer.byteLength(signedXml, 'utf8')
    });

    stage = 'reception';
    const receptionStartedAt = Date.now();
    logPipeline('info', 'reception.started', context);
    const rec = await recepcionConVerificacion(recepcionUrl, autorizacionUrl, signedXml, {
      traceId: context.traceId,
      documentType: context.documentType
    });
    receptionStatus = getReceptionStatus(rec);
    logPipeline('info', 'reception.completed', context, {
      durationMs: Date.now() - receptionStartedAt,
      sriStatus: receptionStatus,
      receptionConfirmed: receptionStatus === 'RECIBIDA'
    });
    if (!isSriProcessingReception(rec)) {
      const msgs = parseRecepcionMensajes(rec);
      const out: CachedResponse = {
        ok: false,
        status: 'ERROR',
        code: 'SRI_REJECTED',
        accessKey,
        ...stateFields(receptionStatus === 'DEVUELTA' ? 'DEVUELTA' : receptionStatus, 'NOT_REQUESTED'),
        trace_id: context.traceId,
        xml_signed_base64: Buffer.from(signedXml).toString('base64'),
        messages: msgs,
        payload_hash: reqHash
      };
      logPipeline('warn', 'reception.rejected', context, { code: out.code, messages: msgs });
      await setCachedResponse(idempotencyKey, out, 24 * 60 * 60);
      return out;
    }
	
	

    const processing: CachedResponse = {
      ok: true,
      status: 'PROCESSING',
      code: processingCode(receptionStatus),
      accessKey,
      ...stateFields(receptionStatus, 'PENDIENTE'),
      trace_id: context.traceId,
      xml_signed_base64: Buffer.from(signedXml).toString('base64'),
      messages: [receptionProcessingMessage('El comprobante', receptionStatus)],
      payload_hash: reqHash
    };
    console.info(
      `[SRI SOAP] estado PROCESSING guardado ` +
      `environment=${env} endpoint=${autorizacionUrl} accessKey=${maskAccessKey(accessKey)} ` +
      `message=${processing.messages?.join(' | ') || 'none'}`
    );
    await setCachedResponse(idempotencyKey, processing, 24 * 60 * 60, context);
    logPipeline('info', 'authorization.queued', context, { status: processing.status, code: processing.code });
    const authorizationJob = queueAuthorizationPolling({
      idempotencyKey,
      authorizationUrl: autorizacionUrl,
      accessKey: accessKey!,
      signedXml,
      payloadHash: reqHash,
      environment: env,
      receptionStatus,
      context
    });

    // Dar una ventana corta para que Frappe reciba AUTORIZADO si el SRI ya
    // terminó el procesamiento; el polling continúa fuera de la petición.
    const completed = await Promise.race([
      authorizationJob,
      new Promise<CachedResponse | null>((resolve) => setTimeout(() => resolve(null), 7000))
    ]);
    if (completed && completed.status !== 'PROCESSING') {
      logPipeline('info', 'pipeline.completed', context, { status: completed.status, code: completed.code, elapsedMs: Date.now() - startedAt });
      return { ...completed, trace_id: completed.trace_id || context.traceId };
    }
    logPipeline('info', 'pipeline.processing', context, { status: processing.status, code: processing.code, elapsedMs: Date.now() - startedAt });
    return processing;

  } catch (error) {
    logPipeline(error instanceof CertificateInputError || error instanceof SriXmlValidationError ? 'warn' : 'error', 'pipeline.failed', context, {
      stage,
      durationMs: Date.now() - startedAt,
      ...logPipelineError(error)
    });
    if (error instanceof CertificateInputError || error instanceof SriXmlValidationError) throw error;
    const out: CachedResponse = isRetryableSriError(error)
      ? {
          ok: true,
          status: 'PROCESSING',
          code: processingCode(receptionStatus),
          accessKey,
          ...stateFields(
            receptionStatus === 'RECIBIDA'
              ? 'RECIBIDA'
              : (stage === 'reception' || stage === 'authorization' ? 'UNKNOWN' : 'NOT_SENT'),
            'PENDIENTE'
          ),
          messages: [receptionProcessingMessage('El comprobante',
            receptionStatus === 'RECIBIDA'
              ? 'RECIBIDA'
              : (stage === 'reception' || stage === 'authorization' ? 'UNKNOWN' : 'NOT_SENT'))],
          payload_hash: reqHash
        }
      : sriErrorResponse(error, accessKey, reqHash) as CachedResponse;
    if (error instanceof SriTransportError || error instanceof SriSoapFaultError) {
      out.trace_id = context.traceId;
      await setCachedResponse(idempotencyKey, out, 24 * 60 * 60, context);
    }
    return out;
  }
}

// ======================= FACTURA (XML crudo) =======================

export async function emitirFacturaDesdeXML(payload: {
  xml: string;
  env?: 'test' | 'prod';
  idempotency_key?: string;
  certificate?: { p12_base64?: string; p12_url?: string; p12_path?: string; password: string };
  urlFirma?: string; // compat
  clave?: string;    // compat
}): Promise<EmitInvoiceOutput> {
  const xml = (payload.xml || '').trim();
  if (!xml) return { status: 'ERROR', messages: ['Falta el campo xml'] };

  const { accessKey, ambiente } = extractFromXml(xml);
  if (!accessKey) return { status: 'ERROR', messages: ['No se encontró <claveAcceso> en el XML.'] };

  const idempotencyKey = payload.idempotency_key || accessKey;
  const reqHash = createHash('sha256').update(xml).digest('hex');

  const env:any = payload.env || ambiente || 'test';
  const { recepcion: recepcionUrl, autorizacion: autorizacionUrl } = getSriUrls(env);
  let receptionStatus: ReceptionStatus = 'NOT_SENT';

  const cached = await getCachedResponse(idempotencyKey);
  if (cached && cached.payload_hash === reqHash) return cached;

  const password = payload.certificate?.password || payload.clave;
  if (!password) throw new CertificateInputError('Falta la contraseña del certificado (password/clave).');

  try {
    const signedXml = await signXmlWithCertificate(xml, {
      p12_base64: payload.certificate?.p12_base64,
      p12_url: payload.certificate?.p12_url,
      p12_path: payload.certificate?.p12_path,
      urlFirma: payload.urlFirma
    }, password);

    const rec = await recepcionConVerificacion(recepcionUrl, autorizacionUrl, signedXml);
    receptionStatus = getReceptionStatus(rec);
    if (!isSriProcessingReception(rec)) {
      const msgs = parseRecepcionMensajes(rec);
      // ⛔ NO cachear transitorio
      return {
        status: 'ERROR',
        accessKey,
        ...stateFields(receptionStatus === 'DEVUELTA' ? 'DEVUELTA' : receptionStatus, 'NOT_REQUESTED'),
        xml_signed_base64: Buffer.from(signedXml).toString('base64'),
        messages: msgs,
        payload_hash: reqHash
      };
    }

    const auth = await autorizacion(autorizacionUrl, accessKey);
    const parsed = parseAutorizacion(auth);

    if (parsed.estado === 'PENDIENTE' || parsed.estado === 'DESCONOCIDO') {
      // ⛔ NO cachear transitorio
      return {
        status: 'PROCESSING',
        accessKey,
        ...stateFields(receptionStatus, 'PENDIENTE'),
        xml_signed_base64: Buffer.from(signedXml).toString('base64'),
        messages: [parsed.errorMsg || (receptionStatus === 'RECIBIDA'
          ? 'Esperando autorización del SRI.'
          : 'Esperando autorización del SRI; recepción no confirmada.')],
        payload_hash: reqHash
      };
    }
    if (parsed.estado === 'NO AUTORIZADO') {
      const out: CachedResponse = {
        status: 'NOT_AUTHORIZED',
        accessKey,
        ...stateFields(receptionStatus, 'NO_AUTORIZADO'),
        xml_signed_base64: Buffer.from(signedXml).toString('base64'),
        messages: [parsed.errorMsg || 'El comprobante no fue autorizado.'],
        payload_hash: reqHash
      };
      await setCachedResponse(idempotencyKey, out, 24 * 60 * 60);
      return out;
    }

    const ok: CachedResponse = {
      status: 'AUTHORIZED',
      accessKey,
      ...stateFields(receptionStatus, 'AUTORIZADO'),
      authorization: { number: parsed.number, date: parsed.date },
      xml_signed_base64: Buffer.from(signedXml).toString('base64'),
      xml_authorized_base64: parsed.xmlAut ? Buffer.from(parsed.xmlAut).toString('base64') : undefined,
      messages: [],
      payload_hash: reqHash
    };
    await setCachedResponse(idempotencyKey, ok, 24 * 60 * 60);
    return ok;

  } catch (err) {
    if (err instanceof CertificateInputError) throw err;
    return { status: 'ERROR', messages: [publicErrorMessage(err, 'No se pudo firmar o emitir el XML.')] };
  }
}

// ======================= NOTA DE CRÉDITO (JSON) =======================

async function emitirNotaCreditoInternal(payload: any): Promise<EmitInvoiceOutput> {
  payload = withProviderRuc(payload);
  const idempotencyKey = documentIdempotencyKey(payload);

  const reqHash = payloadHash(payload);
  const env = payload.env || 'test';
  const { recepcion: recepcionUrl, autorizacion: autorizacionUrl } = getSriUrls(env);
  const context = pipelineContext(payload, 'nota_credito', env, idempotencyKey);
  let stage = 'input';
  const startedAt = Date.now();
  logPipeline('info', 'pipeline.started', context, { status: 'STARTED' });

  const cached = await getCachedResponse(idempotencyKey);
  if (cached && cached.payload_hash === reqHash) {
    logPipeline('info', 'idempotency.cache_hit', context, { status: cached.status, code: cached.code });
    return { ...normalizeCachedResponse(cached), trace_id: cached.trace_id || context.traceId };
  }

  const { infoTributaria, infoNotaCredito, detalles, infoAdicional, certificate } = payload;
  if (!infoTributaria || !infoNotaCredito || !detalles || !certificate) {
    throw new CertificateInputError('Datos incompletos para nota de crédito.');
  }
  if (!certificate.password) throw new CertificateInputError('Falta la contraseña del certificado.');

  let accessKey: string | undefined;
  let receptionStatus: ReceptionStatus = 'NOT_SENT';
  try {
    stage = 'generation';
    const generationStartedAt = Date.now();
    const numericCode =
      typeof payload.numeric_code === 'string' && /^\d{8}$/.test(payload.numeric_code)
        ? payload.numeric_code
        : numeric8FromKey(idempotencyKey);

    const { xml, accessKey: generatedAccessKey } = generateCreditNoteXML(
      {
        version: (payload.version || '1.1.0'),
        infoTributaria,
        // The SRI credit-note totalImpuesto sequence does not allow tarifa;
        // it optionally allows valorDevolucionIva after valor.
        infoNotaCredito: {
          ...infoNotaCredito,
          totalConImpuestos: Array.isArray(infoNotaCredito.totalConImpuestos)
            ? infoNotaCredito.totalConImpuestos.map(({ tarifa, ...total }: any) => total)
            : infoNotaCredito.totalConImpuestos
        },
        detalles,
        infoAdicional
      } as any,
      numericCode
    );
    accessKey = generatedAccessKey;
    context.accessKey = accessKey;
    logPipeline('info', 'xml.generated', context, {
      durationMs: Date.now() - generationStartedAt,
      xmlBytes: Buffer.byteLength(xml, 'utf8'),
      numericCodeSource: payload.numeric_code ? 'request' : 'derived'
    });

    stage = 'signing';
    const signingStartedAt = Date.now();
    logPipeline('info', 'signature.started', context);
    const signedXml = await signXmlWithCertificate(xml, {
      p12_base64: certificate.p12_base64,
      p12_url: certificate.p12_url,
      p12_path: certificate.p12_path
    }, certificate.password);
    logPipeline('info', 'signature.completed', context, {
      durationMs: Date.now() - signingStartedAt,
      signedXmlBytes: Buffer.byteLength(signedXml, 'utf8')
    });

    stage = 'reception';
    const receptionStartedAt = Date.now();
    logPipeline('info', 'reception.started', context);
    const rec = await recepcionConVerificacion(recepcionUrl, autorizacionUrl, signedXml, {
      traceId: context.traceId,
      documentType: context.documentType
    });
    receptionStatus = getReceptionStatus(rec);
    logPipeline('info', 'reception.completed', context, {
      durationMs: Date.now() - receptionStartedAt,
      sriStatus: receptionStatus,
      receptionConfirmed: receptionStatus === 'RECIBIDA'
    });
    if (!isSriProcessingReception(rec)) {
      const msgs = parseRecepcionMensajes(rec);
      const out: CachedResponse = {
        ok: false,
        status: 'ERROR',
        code: 'SRI_REJECTED',
        accessKey,
        ...stateFields(receptionStatus === 'DEVUELTA' ? 'DEVUELTA' : receptionStatus, 'NOT_REQUESTED'),
        trace_id: context.traceId,
        xml_signed_base64: Buffer.from(signedXml).toString('base64'),
        messages: msgs,
        payload_hash: reqHash
      };
      logPipeline('warn', 'reception.rejected', context, { code: out.code, messages: msgs });
      return out;
    }

    stage = 'authorization';
    const authorizationStartedAt = Date.now();
    logPipeline('info', 'authorization.started', context);
    const auth = await autorizacion(autorizacionUrl, accessKey, {
      traceId: context.traceId,
      documentType: context.documentType
    });
    const parsed = parseAutorizacion(auth);
    logPipeline('info', 'authorization.completed', context, {
      durationMs: Date.now() - authorizationStartedAt,
      status: parsed.estado,
      authorizationNumberPresent: Boolean(parsed.number)
    });

    if (parsed.estado === 'PENDIENTE' || parsed.estado === 'DESCONOCIDO') {
      // ⛔ NO cachear transitorio
      return {
        ok: true,
        status: 'PROCESSING',
        code: processingCode(receptionStatus),
        accessKey,
        ...stateFields(receptionStatus, 'PENDIENTE'),
        trace_id: context.traceId,
        xml_signed_base64: Buffer.from(signedXml).toString('base64'),
        messages: [parsed.errorMsg || (receptionStatus === 'RECIBIDA'
          ? 'Esperando autorización del SRI.'
          : 'Esperando autorización del SRI; recepción no confirmada.')],
        payload_hash: reqHash
      };
    }
    if (parsed.estado === 'NO AUTORIZADO') {
      const out: CachedResponse = {
        ok: false,
        status: 'NOT_AUTHORIZED',
        code: 'SRI_REJECTED',
        accessKey,
        ...stateFields(receptionStatus, 'NO_AUTORIZADO'),
        trace_id: context.traceId,
        xml_signed_base64: Buffer.from(signedXml).toString('base64'),
        messages: [parsed.errorMsg || 'La nota de crédito no fue autorizada.'],
        payload_hash: reqHash
      };
      logPipeline('warn', 'authorization.rejected', context, { code: out.code, messages: out.messages });
      await setCachedResponse(idempotencyKey, out, 24 * 60 * 60, context);
      return out;
    }

    const ok: CachedResponse = {
      ok: true,
      status: 'AUTHORIZED',
      code: 'SRI_AUTHORIZED',
      accessKey,
      ...stateFields(receptionStatus, 'AUTORIZADO'),
      trace_id: context.traceId,
      authorization: { number: parsed.number, date: parsed.date },
      xml_signed_base64: Buffer.from(signedXml).toString('base64'),
      xml_authorized_base64: parsed.xmlAut ? Buffer.from(parsed.xmlAut).toString('base64') : undefined,
      messages: [],
      payload_hash: reqHash
    };
    await setCachedResponse(idempotencyKey, ok, 24 * 60 * 60, context);
    logPipeline('info', 'pipeline.completed', context, { status: ok.status, code: ok.code, elapsedMs: Date.now() - startedAt });
    return ok;

  } catch (err) {
    logPipeline(err instanceof CertificateInputError || err instanceof SriXmlValidationError ? 'warn' : 'error', 'pipeline.failed', context, {
      stage,
      durationMs: Date.now() - startedAt,
      ...logPipelineError(err)
    });
    if (err instanceof CertificateInputError || err instanceof SriXmlValidationError) throw err;
    const out = sriErrorResponse(err, accessKey, reqHash);
    Object.assign(out, stateFields(
      receptionStatus !== 'NOT_SENT'
        ? receptionStatus
        : (stage === 'reception' || stage === 'authorization' ? 'UNKNOWN' : 'NOT_SENT'),
      stage === 'authorization' ? 'PENDIENTE' : 'NOT_REQUESTED'
    ));
    if (err instanceof SriTransportError || err instanceof SriSoapFaultError) {
      out.trace_id = context.traceId;
      await setCachedResponse(idempotencyKey, out, 24 * 60 * 60, context);
    }
    return out;
  }
}



export async function emitirNotaCredito(payload: any): Promise<EmitInvoiceOutput> {
  const normalizedPayload = withProviderRuc(payload);
  return withDistributedLock(normalizedPayload, () => emitirNotaCreditoInternal(normalizedPayload));
}

// ======================= NOTA DE DÉBITO / GUÍA DE REMISIÓN =======================

type XmlDocumentGenerator = (document: any, numericCode: string) => { xml: string; accessKey: string };

async function emitirDocumentoGenerado(
  payload: any,
  generator: XmlDocumentGenerator,
  label: string
): Promise<EmitInvoiceOutput> {
  payload = withProviderRuc(payload);
  const idempotencyKey = documentIdempotencyKey(payload);
  const reqHash = payloadHash(payload);
  const env = payload.env || 'test';
  const { recepcion: recepcionUrl, autorizacion: autorizacionUrl } = getSriUrls(env);
  const context = pipelineContext(payload, label, env, idempotencyKey);
  let stage = 'input';
  const startedAt = Date.now();
  logPipeline('info', 'pipeline.started', context, { status: 'STARTED' });

  const cached = await getCachedResponse(idempotencyKey);
  if (cached) {
    if (cached.payload_hash === reqHash) {
      logPipeline('info', 'idempotency.cache_hit', context, { status: cached.status, code: cached.code });
      return { ...normalizeCachedResponse(cached), trace_id: cached.trace_id || context.traceId };
    }
    logPipeline('warn', 'idempotency.conflict', context, { status: 'ERROR', code: 'VALIDATION_ERROR' });
    throw new CertificateInputError('La idempotency_key ya está asociada a otro comprobante.');
  }

  const { infoTributaria, certificate } = payload;
  if (!infoTributaria || !certificate) {
    logPipeline('warn', 'validation.failed', context, { code: 'VALIDATION_ERROR', message: `Datos incompletos para ${label}.` });
    throw new CertificateInputError(`Datos incompletos para ${label}.`);
  }
  if (!certificate.password) {
    logPipeline('warn', 'validation.failed', context, { code: 'VALIDATION_ERROR', message: 'Falta la contraseña del certificado.' });
    throw new CertificateInputError('Falta la contraseña del certificado.');
  }

  const numericCode = typeof payload.numeric_code === 'string' && /^\d{8}$/.test(payload.numeric_code)
    ? payload.numeric_code
    : numeric8FromKey(idempotencyKey);
  let accessKey: string | undefined;
  let receptionStatus: ReceptionStatus = 'NOT_SENT';

  try {
    stage = 'generation';
    const generationStartedAt = Date.now();
    let generated: { xml: string; accessKey: string };
    try {
      generated = generator(payload, numericCode);
    } catch (error) {
      logPipeline('error', 'xml.generation_failed', context, { ...logPipelineError(error), durationMs: Date.now() - generationStartedAt });
      throw new CertificateInputError(publicErrorMessage(error, `Datos inválidos para ${label}.`));
    }
    accessKey = generated.accessKey;
    context.accessKey = accessKey;
    logPipeline('info', 'xml.generated', context, {
      durationMs: Date.now() - generationStartedAt,
      xmlBytes: Buffer.byteLength(generated.xml, 'utf8'),
      numericCodeSource: payload.numeric_code ? 'request' : 'derived'
    });

    stage = 'signing';
    const signingStartedAt = Date.now();
    logPipeline('info', 'signature.started', context);
    const signedXml = await signXmlWithCertificate(generated.xml, {
      p12_base64: certificate.p12_base64,
      p12_url: certificate.p12_url,
      p12_path: certificate.p12_path
    }, certificate.password);
    logPipeline('info', 'signature.completed', context, {
      durationMs: Date.now() - signingStartedAt,
      signedXmlBytes: Buffer.byteLength(signedXml, 'utf8')
    });

    stage = 'reception';
    const receptionStartedAt = Date.now();
    logPipeline('info', 'reception.started', context);
    const rec = await recepcionConVerificacion(recepcionUrl, autorizacionUrl, signedXml, {
      traceId: context.traceId,
      documentType: context.documentType
    });
    receptionStatus = getReceptionStatus(rec);
    logPipeline('info', 'reception.completed', context, {
      durationMs: Date.now() - receptionStartedAt,
      sriStatus: receptionStatus,
      receptionConfirmed: receptionStatus === 'RECIBIDA'
    });
    if (!isSriProcessingReception(rec)) {
      const messages = parseRecepcionMensajes(rec);
      const rejected: CachedResponse = {
        ok: false,
        status: 'ERROR',
        code: 'SRI_REJECTED',
        accessKey,
        ...stateFields(receptionStatus === 'DEVUELTA' ? 'DEVUELTA' : receptionStatus, 'NOT_REQUESTED'),
        trace_id: context.traceId,
        xml_signed_base64: Buffer.from(signedXml).toString('base64'),
        messages,
        payload_hash: reqHash
      };
      logPipeline('warn', 'reception.rejected', context, { code: rejected.code, messages });
      await setCachedResponse(idempotencyKey, rejected, 24 * 60 * 60, context);
      return rejected;
    }

    stage = 'state_processing';
    const processing: CachedResponse = {
      ok: true,
      status: 'PROCESSING',
      code: processingCode(receptionStatus),
      accessKey,
      ...stateFields(receptionStatus, 'PENDIENTE'),
      trace_id: context.traceId,
      xml_signed_base64: Buffer.from(signedXml).toString('base64'),
      messages: [receptionProcessingMessage(label, receptionStatus)],
      payload_hash: reqHash
    };
    await setCachedResponse(idempotencyKey, processing, 24 * 60 * 60, context);
    logPipeline('info', 'authorization.queued', context, {
      status: processing.status,
      code: processing.code,
      elapsedMs: Date.now() - startedAt
    });

    stage = 'authorization';
    const authorizationJob = queueAuthorizationPolling({
      idempotencyKey,
      authorizationUrl: autorizacionUrl,
      accessKey,
      signedXml,
      payloadHash: reqHash,
      environment: env,
      receptionStatus,
      context
    });

    // Se espera una ventana corta para obtener AUTORIZADO; si no termina,
    // el polling continúa y el consumidor consulta el estado.
    const completed = await Promise.race([
      authorizationJob,
      new Promise<CachedResponse | null>((resolve) => setTimeout(() => resolve(null), 7000))
    ]);
    if (completed && completed.status !== 'PROCESSING') {
      logPipeline('info', 'pipeline.completed', context, {
        status: completed.status,
        code: completed.code,
        elapsedMs: Date.now() - startedAt
      });
      return { ...completed, trace_id: completed.trace_id || context.traceId };
    }
    logPipeline('info', 'pipeline.processing', context, {
      status: processing.status,
      code: processing.code,
      elapsedMs: Date.now() - startedAt
    });
    return processing;
  } catch (error) {
    logPipeline(error instanceof CertificateInputError || error instanceof SriXmlValidationError ? 'warn' : 'error', 'pipeline.failed', context, {
      stage,
      durationMs: Date.now() - startedAt,
      ...logPipelineError(error)
    });
    if (error instanceof CertificateInputError || error instanceof SriXmlValidationError) throw error;
    const out = sriErrorResponse(error, accessKey, reqHash);
    Object.assign(out, stateFields(
      receptionStatus !== 'NOT_SENT'
        ? receptionStatus
        : (stage === 'reception' || stage === 'authorization' ? 'UNKNOWN' : 'NOT_SENT'),
      stage === 'authorization' ? 'PENDIENTE' : 'NOT_REQUESTED'
    ));
    if (error instanceof SriTransportError || error instanceof SriSoapFaultError) {
      out.trace_id = context.traceId;
      await setCachedResponse(idempotencyKey, out, 24 * 60 * 60, context);
    }
    return out;
  }
}

export async function emitirNotaDebito(payload: any): Promise<EmitInvoiceOutput> {
  const normalizedPayload = withProviderRuc(payload);
  validateCertificateRequest(normalizedPayload);
  return withDistributedLock(normalizedPayload, () => emitirDocumentoGenerado(
    normalizedPayload,
    (document, numericCode) => generateDebitNoteXML({
      version: document.version || '1.0.0',
      infoTributaria: document.infoTributaria,
      infoNotaDebito: document.infoNotaDebito,
      motivos: document.motivos,
      infoAdicional: document.infoAdicional
    }, numericCode),
    'la nota de débito'
  ));
}

export async function emitirGuiaRemision(payload: any): Promise<EmitInvoiceOutput> {
  const normalizedPayload = withProviderRuc(payload);
  validateCertificateRequest(normalizedPayload);
  return withDistributedLock(normalizedPayload, () => emitirDocumentoGenerado(
    normalizedPayload,
    (document, numericCode) => generateRemissionGuideXML({
      version: document.version || '1.1.0',
      infoTributaria: document.infoTributaria,
      infoGuiaRemision: document.infoGuiaRemision,
      destinatarios: document.destinatarios,
      infoAdicional: document.infoAdicional
    }, numericCode),
    'la guía de remisión'
  ));
}

export async function emitirComprobanteRetencion(payload: any): Promise<EmitInvoiceOutput> {
  const normalizedPayload = withProviderRuc(payload);
  validateCertificateRequest(normalizedPayload);
  return withDistributedLock(normalizedPayload, () => emitirDocumentoGenerado(
    normalizedPayload,
    (document, numericCode) => generateWithholdingXML({
      version: document.version || WITHHOLDING_VERSION,
      infoTributaria: document.infoTributaria,
      infoCompRetencion: document.infoCompRetencion,
      docsSustento: document.docsSustento,
      infoAdicional: document.infoAdicional
    }, numericCode),
    'la retención'
  ));
}

export async function emitirLiquidacionCompra(payload: any): Promise<EmitInvoiceOutput> {
  const normalizedPayload = withProviderRuc(payload);
  validateCertificateRequest(normalizedPayload);
  return withDistributedLock(normalizedPayload, () => emitirDocumentoGenerado(
    normalizedPayload,
    (document, numericCode) => generatePurchaseSettlementXML({
      version: document.version || PURCHASE_SETTLEMENT_VERSION,
      infoTributaria: document.infoTributaria,
      infoLiquidacionCompra: document.infoLiquidacionCompra,
      detalles: document.detalles,
      infoAdicional: document.infoAdicional
    }, numericCode),
    'la liquidación de compra'
  ));
}

// Utils de estado del servicio
export async function healthCheck(): Promise<{ status: string; redis: string; timestamp: string }> {
  return { status: 'OK', redis: redisConnected ? 'CONNECTED' : 'DISCONNECTED', timestamp: new Date().toISOString() };
}
export async function clearIdempotencyCache(): Promise<void> {
  if (redisConnected) {
    const keys = await redisClient.keys('idempotency:*');
    if (keys.length) await redisClient.del(keys);
  } else memoryStore.clear();
}
process.on('SIGINT', async () => { if (redisConnected) await redisClient.quit(); process.exit(0); });
process.on('SIGTERM', async () => { if (redisConnected) await redisClient.quit(); process.exit(0); });
