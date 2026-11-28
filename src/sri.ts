import * as https from 'https';
import { isIP } from 'net';
import { DOMParser } from '@xmldom/xmldom';

export type SriOperation = 'recepcion' | 'autorizacion';

/**
 * The SOAP endpoint comes from our configuration. The WSDL query is removed
 * before the POST so it is never used as the submission endpoint.
 */
export function endpointFromWsdl(wsdlUrl: string): string {
  const url = new URL(wsdlUrl);

  if (url.protocol !== 'https:') {
    throw new Error(`La URL WSDL del SRI debe usar HTTPS: ${wsdlUrl}`);
  }
  if (isIP(url.hostname)) {
    throw new Error(`La URL WSDL del SRI debe usar un dominio, no una IP: ${wsdlUrl}`);
  }

  url.search = '';
  url.hash = '';
  return url.toString().replace(/\/$/, '');
}

export type SriErrorCode =
  | 'SRI_CONNECTION_RESET'
  | 'SRI_TIMEOUT'
  | 'SRI_HTTP_502'
  | 'SRI_HTTP_503'
  | 'SRI_HTTP_504'
  | 'SRI_CONNECTION_REFUSED'
  | 'SRI_PIPE'
  | 'SRI_TLS_ERROR'
  | 'SRI_CONNECTION_ERROR'
  | 'SRI_SOAP_FAULT'
  | 'SRI_HTTP_REDIRECT'
  | 'SRI_XML_INVALID'
  | 'SRI_REJECTED'
  | 'SRI_RECEIVED'
  | 'SRI_RECEPTION_UNCONFIRMED'
  | 'SRI_AUTHORIZATION_PENDING'
  | 'SRI_AUTHORIZED';

export class SriTransportError extends Error {
  readonly code: SriErrorCode;
  readonly attempts: number;
  readonly statusCode?: number;
  readonly phase?: 'connect' | 'read';

  constructor(code: SriErrorCode, message: string, attempts = 1, statusCode?: number, phase?: 'connect' | 'read') {
    super(message);
    this.name = 'SriTransportError';
    this.phase = phase;
    this.code = code;
    this.attempts = attempts;
    this.statusCode = statusCode;
  }
}

export class SriSoapFaultError extends Error {
  readonly code = 'SRI_SOAP_FAULT' as const;
  readonly statusCode?: number;

  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = 'SriSoapFaultError';
    this.statusCode = statusCode;
  }
}

export class SriHttpRedirectError extends Error {
  readonly code = 'SRI_HTTP_REDIRECT' as const;
  readonly statusCode: number;
  readonly location?: string;

  constructor(statusCode: number, location?: string) {
    super(`El endpoint SOAP del SRI respondió HTTP ${statusCode} en lugar de una respuesta SOAP.`);
    this.name = 'SriHttpRedirectError';
    this.statusCode = statusCode;
    this.location = location;
  }
}

export class SriXmlValidationError extends Error {
  readonly code = 'SRI_XML_INVALID' as const;
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'SriXmlValidationError';
  }
}

export type SoapHttpResponse = {
  body: string;
  statusCode: number;
  attempts: number;
  durationMs: number;
};

export type SoapRequestOptions = {
  timeoutMs?: number;
  connectionTimeoutMs?: number;
  readTimeoutMs?: number;
  maxAttempts?: number;
  backoffMs?: number;
  traceId?: string;
  documentType?: string;
};

export type SriAuthorizationPollingOptions = {
  maxAttempts?: number;
  intervalMs?: number;
  traceId?: string;
  documentType?: string;
};

const sriAgent = new https.Agent({
  keepAlive: false,
  maxSockets: 10,
  minVersion: 'TLSv1.2',
  rejectUnauthorized: true
});

function environmentFromWsdl(wsdlUrl: string): 'test' | 'prod' {
  return new URL(wsdlUrl).hostname.startsWith('celcer.') ? 'test' : 'prod';
}

export function maskAccessKey(accessKey?: string): string {
  if (!accessKey) return 'unknown';
  return accessKey.length > 14 ? `${accessKey.slice(0, 10)}...${accessKey.slice(-4)}` : 'invalid';
}

function transportCode(error: any): SriErrorCode {
  const code = String(error?.code || '').toUpperCase();
  if (code === 'ECONNRESET') return 'SRI_CONNECTION_RESET';
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') return 'SRI_TIMEOUT';
  if (code === 'ECONNREFUSED') return 'SRI_CONNECTION_REFUSED';
  if (code === 'EPIPE') return 'SRI_PIPE';
  if (code.startsWith('ERR_SSL') || code === 'EPROTO' || code.includes('TLS') || code.includes('CERT')) {
    return 'SRI_TLS_ERROR';
  }
  return 'SRI_CONNECTION_ERROR';
}

function transportMessage(code: SriErrorCode): string {
  switch (code) {
    case 'SRI_CONNECTION_RESET': return 'El SRI cerró la conexión durante la solicitud SOAP.';
    case 'SRI_TIMEOUT': return 'El SRI no respondió dentro del tiempo establecido.';
    case 'SRI_CONNECTION_REFUSED': return 'No se pudo establecer conexión con el SRI.';
    case 'SRI_HTTP_502': return 'El SRI devolvió HTTP 502 temporalmente.';
    case 'SRI_HTTP_503': return 'El SRI devolvió HTTP 503 temporalmente.';
    case 'SRI_HTTP_504': return 'El SRI devolvió HTTP 504 temporalmente.';
    case 'SRI_PIPE': return 'La conexión con el SRI se interrumpió durante la solicitud SOAP.';
    case 'SRI_TLS_ERROR': return 'No se pudo establecer una conexión TLS válida con el SRI.';
    default: return 'No se pudo completar la solicitud SOAP al SRI.';
  }
}

function logSoap(operation: SriOperation, wsdlUrl: string, accessKey: string | undefined, details: {
  attempt: number;
  durationMs: number;
  statusCode?: number;
  code?: string;
  phase?: 'connect' | 'read';
  traceId?: string;
  documentType?: string;
}) {
  const fields = [
    `environment=${environmentFromWsdl(wsdlUrl)}`,
    `endpoint=${endpointFromWsdl(wsdlUrl)}`,
    `method=${operation === 'recepcion' ? 'validarComprobante' : 'autorizacionComprobante'}`,
    `accessKey=${maskAccessKey(accessKey)}`,
    `attempt=${details.attempt}`,
    `durationMs=${details.durationMs}`
  ];
  if (details.traceId) fields.push(`traceId=${details.traceId}`);
  if (details.documentType) fields.push(`documentType=${details.documentType}`);
  if (details.phase) fields.push(`phase=${details.phase}`);
  if (details.statusCode !== undefined) fields.push(`statusHttp=${details.statusCode}`);
  if (details.code) fields.push(`code=${details.code}`);
  console.info(`[SRI SOAP] ${operation} ${details.code ? 'failed' : 'completed'} ${fields.join(' ')}`);
}

function redactDebugXml(xml: string): string {
  return xml
    .replace(/(<(?:[\w.-]+:)?X509Certificate\b[^>]*>)[\s\S]*?(<\/(?:[\w.-]+:)?X509Certificate>)/gi, '$1[REDACTED_CERTIFICATE]$2')
    .replace(/(<(?:[\w.-]+:)?(?:privateKey|PrivateKey|password|contraseña|p12_base64)\b[^>]*>)[\s\S]*?(<\/(?:[\w.-]+:)?(?:privateKey|PrivateKey|password|contraseña|p12_base64)>)/gi, '$1[REDACTED_SECRET]$2');
}

function escapeXml(value: string): string {
  return value.replace(/[<>&'\"]/g, (character) => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '\"': '&quot;'
  }[character] as string));
}

function soapEnvelope(operation: SriOperation, value: string): string {
  const namespace = operation === 'recepcion'
    ? 'http://ec.gob.sri.ws.recepcion'
    : 'http://ec.gob.sri.ws.autorizacion';
  const action = operation === 'recepcion' ? 'validarComprobante' : 'autorizacionComprobante';
  const body = operation === 'recepcion'
    ? `<ec:${action}><xml>${escapeXml(value)}</xml></ec:${action}>`
    : `<ec:${action}><claveAccesoComprobante>${escapeXml(value)}</claveAccesoComprobante></ec:${action}>`;
  return `<?xml version="1.0" encoding="UTF-8"?>` +
    `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ec="${namespace}">` +
    `<soapenv:Header/><soapenv:Body>${body}</soapenv:Body></soapenv:Envelope>`;
}

function httpRetryCode(statusCode: number): SriErrorCode | undefined {
  if (statusCode === 502) return 'SRI_HTTP_502';
  if (statusCode === 503) return 'SRI_HTTP_503';
  if (statusCode === 504) return 'SRI_HTTP_504';
  return undefined;
}

function postSoapOnce(endpoint: string, envelope: string, operation: SriOperation, accessKey: string | undefined, connectionTimeoutMs: number, readTimeoutMs: number, attempt: number, options: SoapRequestOptions): Promise<SoapHttpResponse> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const body = Buffer.from(envelope, 'utf8');
    let readTimer: NodeJS.Timeout | undefined;
    let connectionTimer: NodeJS.Timeout | undefined;
    const resetReadTimer = () => {
      clearTimeout(readTimer);
      readTimer = setTimeout(() => {
        request.destroy(Object.assign(new Error('SRI read timeout'), { code: 'ETIMEDOUT', phase: 'read' }));
      }, readTimeoutMs);
    };
    let settled = false;
    const fail = (error: any) => {
      if (settled) return;
      settled = true;
      const durationMs = Date.now() - startedAt;
      const code = transportCode(error);
      clearTimeout(connectionTimer);
      clearTimeout(readTimer);
      logSoap(operation, endpoint, accessKey, { attempt, durationMs, code, phase: error?.phase, traceId: options.traceId, documentType: options.documentType });
      reject(new SriTransportError(code, transportMessage(code), attempt, undefined, error?.phase));
    };
    const request = https.request(endpoint, {
      method: 'POST',
      agent: sriAgent,
      family: 4,
      minVersion: 'TLSv1.2',
      rejectUnauthorized: true,
      headers: {
        'Content-Type': 'text/xml;charset=UTF-8',
        'Content-Length': body.length,
        'SOAPAction': '""',
        'Accept': 'text/xml',
        'Accept-Encoding': 'identity',
        'Connection': 'close'
      }
    }, (response) => {
      clearTimeout(connectionTimer);
      resetReadTimer();
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buffer.length;
        if (size <= 10 * 1024 * 1024) chunks.push(buffer);
        resetReadTimer();
      });
      response.on('aborted', () => fail({ code: 'ECONNRESET' }));
      response.on('error', fail);
      response.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(connectionTimer);
        clearTimeout(readTimer);
        const durationMs = Date.now() - startedAt;
        const statusCode = response.statusCode || 0;
        logSoap(operation, endpoint, accessKey, { attempt, durationMs, statusCode, traceId: options.traceId, documentType: options.documentType });
        const retryCode = httpRetryCode(statusCode);
        if (retryCode) {
          logSoap(operation, endpoint, accessKey, { attempt, durationMs, statusCode, code: retryCode, traceId: options.traceId, documentType: options.documentType });
          reject(new SriTransportError(retryCode, transportMessage(retryCode), attempt, statusCode));
          return;
        }
        if (statusCode >= 300 && statusCode < 400) {
          const locationHeader = response.headers?.location;
          const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader;
          console.warn(
            `[SRI SOAP] ${operation} redirect ` +
            `accessKey=${maskAccessKey(accessKey)} attempt=${attempt} ` +
            `statusHttp=${statusCode} location=${location || 'none'}`
          );
          reject(new SriHttpRedirectError(statusCode, location));
          return;
        }
        if (size > 10 * 1024 * 1024) {
          reject(new SriSoapFaultError('La respuesta SOAP del SRI excede el tamaño permitido.', statusCode));
          return;
        }
        const responseBody = Buffer.concat(chunks).toString('utf8');
        console.info(
          `[SRI SOAP] ${operation} response ` +
          `accessKey=${maskAccessKey(accessKey)} attempt=${attempt} ` +
          `statusHttp=${statusCode} durationMs=${durationMs} responseBytes=${size} ` +
          `traceId=${options.traceId || 'none'} documentType=${options.documentType || 'unknown'}`
        );
        resolve({ body: responseBody, statusCode, attempts: 1, durationMs });
      });
    });
    if (typeof (request as any).setTimeout === 'function') {
      (request as any).setTimeout(readTimeoutMs, () => {
        request.destroy(Object.assign(new Error('SRI read timeout'), { code: 'ETIMEDOUT', phase: 'read' }));
      });
    }

    connectionTimer = setTimeout(() => {
      request.destroy(Object.assign(new Error('SRI connection timeout'), { code: 'ETIMEDOUT', phase: 'connect' }));
    }, connectionTimeoutMs);
    request.on('socket', (socket: any) => {
      const connected = () => {
        clearTimeout(connectionTimer);
        resetReadTimer();
      };
      if (socket.connecting) socket.once('connect', connected);
      else connected();
    });
    request.on('error', fail);
    request.end(body);
  });
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function postSoapWithRetry(wsdlUrl: string, envelope: string, operation: SriOperation, accessKey?: string, options: SoapRequestOptions = {}): Promise<SoapHttpResponse> {
  const endpoint = endpointFromWsdl(wsdlUrl);
  console.info(
    `[SRI SOAP] ${operation} request ` +
    `environment=${environmentFromWsdl(wsdlUrl)} ` +
    `wsdlUrl=${wsdlUrl} ` +
    `endpoint=${endpoint} ` +
    `method=${operation === 'recepcion' ? 'validarComprobante' : 'autorizacionComprobante'} ` +
    `traceId=${options.traceId || 'none'} documentType=${options.documentType || 'unknown'}`
  );
  const configuredReadTimeout = Number(options.readTimeoutMs ?? options.timeoutMs ?? process.env.SRI_READ_TIMEOUT_MS ?? 25000);
  const readTimeoutMs = Number.isFinite(configuredReadTimeout) ? Math.min(Math.max(configuredReadTimeout, 1000), 60000) : 25000;
  const configuredConnectionTimeout = Number(options.connectionTimeoutMs ?? process.env.SRI_CONNECTION_TIMEOUT_MS ?? 8000);
  const connectionTimeoutMs = Number.isFinite(configuredConnectionTimeout) ? Math.min(Math.max(configuredConnectionTimeout, 1000), 30000) : 8000;
  const configuredAttempts = Number(options.maxAttempts ?? process.env.SRI_MAX_ATTEMPTS ?? 3);
  const maxAttempts = Number.isFinite(configuredAttempts) ? Math.min(Math.max(configuredAttempts, 1), 3) : 3;
  const configuredBackoff = Number(options.backoffMs ?? 250);
  const backoffMs = Number.isFinite(configuredBackoff) ? Math.max(configuredBackoff, 0) : 250;
  let lastError: SriTransportError | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await postSoapOnce(endpoint, envelope, operation, accessKey, connectionTimeoutMs, readTimeoutMs, attempt, options);
      return { ...response, attempts: attempt };
    } catch (error) {
      if (!(error instanceof SriTransportError)) throw error;
      lastError = new SriTransportError(error.code, error.message, attempt, error.statusCode, error.phase);
      if (attempt >= maxAttempts) throw lastError;
      const waitMs = backoffMs * Math.pow(2, attempt - 1);
      console.info(
        `[SRI SOAP] ${operation} retry ` +
        `accessKey=${maskAccessKey(accessKey)} failedAttempt=${attempt} ` +
        `nextAttempt=${attempt + 1} waitMs=${waitMs} code=${error.code} ` +
        `traceId=${options.traceId || 'none'} documentType=${options.documentType || 'unknown'}`
      );
      await wait(waitMs);
    }
  }
  throw lastError || new SriTransportError('SRI_CONNECTION_ERROR', transportMessage('SRI_CONNECTION_ERROR'), maxAttempts);
}

function elementsByName(root: any, name: string): any[] {
  const nodes = [root, ...Array.from(root?.getElementsByTagName?.('*') || [])];
  return nodes.filter((node: any) => (node.localName || node.nodeName?.split(':').pop()) === name);
}

function firstElement(root: any, name: string): any | undefined {
  return elementsByName(root, name)[0];
}

function childText(root: any, name: string): string {
  const child = Array.from(root?.childNodes || []).find((node: any) =>
    node.nodeType === 1 && (node.localName || node.nodeName?.split(':').pop()) === name
  ) as any;
  return String(child?.textContent || '').trim();
}

/**
 * Validate a signed Ecuadorian electronic document before sending it to SRI.
 * The transport is shared by invoices and credit notes, but their document
 * roots and fiscal information blocks are different.
 */
export function validateSignedInvoiceXml(xml: string, expectedEnvironment?: 'test' | 'prod'): { accessKey: string; environment: 'test' | 'prod' } {
  const document = new DOMParser().parseFromString(xml, 'text/xml');
  if (firstElement(document, 'parsererror')) throw new SriXmlValidationError('El XML firmado no está bien formado.');
  const root = document.documentElement;
  const rootName = root && (root.localName || root.nodeName?.split(':').pop());
  const isInvoice = rootName === 'factura';
  const isCreditNote = rootName === 'notaCredito';
  const isDebitNote = rootName === 'notaDebito';
  const isRemissionGuide = rootName === 'guiaRemision';
  const isWithholding = rootName === 'comprobanteRetencion';
  const isPurchaseSettlement = rootName === 'liquidacionCompra';
  if (!root || (!isInvoice && !isCreditNote && !isDebitNote && !isRemissionGuide && !isWithholding && !isPurchaseSettlement)) {
    throw new SriXmlValidationError('El XML firmado no contiene una factura, nota de crédito, nota de débito, guía de remisión, comprobante de retención ni liquidación de compra válida.');
  }
  if (!firstElement(document, 'Signature')) throw new SriXmlValidationError('El XML no contiene una firma digital.');

  const requiredTributaria = ['ambiente', 'tipoEmision', 'razonSocial', 'ruc', 'claveAcceso', 'codDoc', 'estab', 'ptoEmi', 'secuencial', 'dirMatriz'];
  const infoTributaria = firstElement(document, 'infoTributaria');
  if (!infoTributaria || requiredTributaria.some((field) => !childText(infoTributaria, field))) {
    throw new SriXmlValidationError('La información tributaria del XML está incompleta.');
  }

  const documentInfoName = isInvoice
    ? 'infoFactura'
    : isCreditNote
      ? 'infoNotaCredito'
      : isDebitNote
        ? 'infoNotaDebito'
        : isWithholding
          ? 'infoCompRetencion'
          : isPurchaseSettlement
            ? 'infoLiquidacionCompra'
            : 'infoGuiaRemision';
  const documentInfo = firstElement(document, documentInfoName);
  const requiredDocumentFields = isInvoice
    ? ['fechaEmision', 'dirEstablecimiento', 'obligadoContabilidad', 'tipoIdentificacionComprador', 'razonSocialComprador', 'identificacionComprador', 'totalSinImpuestos', 'totalDescuento', 'propina', 'importeTotal', 'moneda']
    : isCreditNote
      ? ['fechaEmision', 'dirEstablecimiento', 'tipoIdentificacionComprador', 'razonSocialComprador', 'identificacionComprador', 'codDocModificado', 'numDocModificado', 'fechaEmisionDocSustento', 'totalSinImpuestos', 'valorModificacion', 'moneda', 'motivo']
      : isDebitNote
        ? ['fechaEmision', 'tipoIdentificacionComprador', 'razonSocialComprador', 'identificacionComprador', 'codDocModificado', 'numDocModificado', 'fechaEmisionDocSustento', 'totalSinImpuestos', 'valorTotal']
        : isWithholding
          ? ['fechaEmision', 'tipoIdentificacionSujetoRetenido', 'parteRel', 'razonSocialSujetoRetenido', 'identificacionSujetoRetenido', 'periodoFiscal']
          : isPurchaseSettlement
            ? ['fechaEmision', 'tipoIdentificacionProveedor', 'razonSocialProveedor', 'identificacionProveedor', 'totalSinImpuestos', 'totalDescuento', 'importeTotal']
            : ['dirPartida', 'razonSocialTransportista', 'tipoIdentificacionTransportista', 'rucTransportista', 'fechaIniTransporte', 'fechaFinTransporte', 'placa'];
  if (!documentInfo || requiredDocumentFields.some((field) => !childText(documentInfo, field))) {
    throw new SriXmlValidationError(
      isInvoice
        ? 'La información de factura del XML está incompleta.'
        : isCreditNote
          ? 'La información de nota de crédito del XML está incompleta.'
          : isDebitNote
            ? 'La información de nota de débito del XML está incompleta.'
            : isWithholding
              ? 'La información del comprobante de retención del XML está incompleta.'
              : isPurchaseSettlement
                ? 'La información de la liquidación de compra del XML está incompleta.'
                : 'La información de guía de remisión del XML está incompleta.'
    );
  }

  const accessKey = childText(infoTributaria, 'claveAcceso');
  const ambiente = childText(infoTributaria, 'ambiente');
  const ruc = childText(infoTributaria, 'ruc');
  const estab = childText(infoTributaria, 'estab');
  const ptoEmi = childText(infoTributaria, 'ptoEmi');
  const secuencial = childText(infoTributaria, 'secuencial');
  if (!/^\d{49}$/.test(accessKey)) throw new SriXmlValidationError('La clave de acceso debe tener 49 dígitos.');
  if (!/^\d{13}$/.test(ruc)) throw new SriXmlValidationError('El RUC debe tener 13 dígitos.');
  if (!/^\d{3}$/.test(estab) || !/^\d{3}$/.test(ptoEmi) || !/^\d{9}$/.test(secuencial)) {
    throw new SriXmlValidationError('Establecimiento, punto de emisión o secuencial inválido.');
  }
  if (!['1', '2'].includes(ambiente)) throw new SriXmlValidationError('El ambiente del XML es inválido.');
  if (ruc !== accessKey.slice(10, 23)) throw new SriXmlValidationError('El RUC no coincide con la clave de acceso.');

  const expectedDocumentCode = isInvoice ? '01' : isCreditNote ? '04' : isDebitNote ? '05' : isWithholding ? '07' : isPurchaseSettlement ? '03' : '06';
  if (childText(infoTributaria, 'codDoc') !== expectedDocumentCode) {
    const documentLabel = isInvoice ? 'una factura' : isCreditNote ? 'una nota de crédito' : isDebitNote ? 'una nota de débito' : isWithholding ? 'un comprobante de retención' : isPurchaseSettlement ? 'una liquidación de compra' : 'una guía de remisión';
    throw new SriXmlValidationError(`El código de documento no corresponde a ${documentLabel}.`);
  }

  const environment = ambiente === '2' ? 'prod' : 'test';
  if (expectedEnvironment && environment !== expectedEnvironment) {
    throw new SriXmlValidationError('El ambiente del XML no coincide con el ambiente configurado.');
  }

  if (isWithholding) {
    if (!/^(0[1-9]|1[012])\/20\d{2}$/.test(childText(documentInfo, 'periodoFiscal'))) {
      throw new SriXmlValidationError('El periodo fiscal del comprobante de retención debe tener el formato mm/aaaa.');
    }
    const supportDocuments = elementsByName(document, 'docSustento');
    if (!supportDocuments.length) {
      throw new SriXmlValidationError('El comprobante de retención debe contener al menos un documento sustento.');
    }
    for (const supportDocument of supportDocuments) {
      const requiredFields = ['codSustento', 'codDocSustento', 'numDocSustento', 'fechaEmisionDocSustento', 'pagoLocExt', 'totalSinImpuestos', 'importeTotal'];
      if (requiredFields.some((field) => !childText(supportDocument, field))) {
        throw new SriXmlValidationError('Un documento sustento del comprobante de retención está incompleto.');
      }
      const taxes = elementsByName(supportDocument, 'impuestoDocSustento');
      if (!taxes.length || taxes.some((tax) => ['codImpuestoDocSustento', 'codigoPorcentaje', 'baseImponible', 'tarifa', 'valorImpuesto'].some((field) => !childText(tax, field)))) {
        throw new SriXmlValidationError('Los impuestos del documento sustento de la retención están incompletos.');
      }
      const withholdings = elementsByName(supportDocument, 'retencion');
      if (!withholdings.length || withholdings.some((line) => ['codigo', 'codigoRetencion', 'baseImponible', 'porcentajeRetener', 'valorRetenido'].some((field) => !childText(line, field)))) {
        throw new SriXmlValidationError('El comprobante de retención debe contener retenciones válidas.');
      }
      const payments = elementsByName(supportDocument, 'pago');
      if (!payments.length || payments.some((payment) => !/^\d{2}$/.test(childText(payment, 'formaPago')) || !childText(payment, 'total'))) {
        throw new SriXmlValidationError('El documento sustento de la retención debe contener formas de pago válidas.');
      }
    }
  } else if (isPurchaseSettlement) {
    // En la liquidación de compra codigoPrincipal es opcional (LiquidacionCompra_V1.1.0.xsd).
    const totals = elementsByName(documentInfo, 'totalImpuesto');
    if (!totals.length || totals.some((tax) => ['codigo', 'codigoPorcentaje', 'baseImponible', 'valor'].some((field) => !childText(tax, field)))) {
      throw new SriXmlValidationError('Los totales de impuestos de la liquidación de compra están incompletos.');
    }
    const payments = elementsByName(documentInfo, 'pago');
    if (!payments.length || payments.some((payment) => !/^\d{2}$/.test(childText(payment, 'formaPago')) || !childText(payment, 'total'))) {
      throw new SriXmlValidationError('La liquidación de compra debe contener formas de pago válidas.');
    }
    const details = elementsByName(document, 'detalle');
    if (!details.length) throw new SriXmlValidationError('La liquidación de compra debe contener al menos un detalle.');
    for (const detail of details) {
      if (['descripcion', 'cantidad', 'precioUnitario', 'descuento', 'precioTotalSinImpuesto'].some((field) => !childText(detail, field))) {
        throw new SriXmlValidationError('Un detalle de la liquidación de compra está incompleto.');
      }
      const taxes = elementsByName(detail, 'impuesto');
      if (!taxes.length || taxes.some((tax) => ['codigo', 'codigoPorcentaje', 'tarifa', 'baseImponible', 'valor'].some((field) => !childText(tax, field)))) {
        throw new SriXmlValidationError('Un impuesto de la liquidación de compra está incompleto.');
      }
    }
  } else if (isRemissionGuide) {
    const recipients = elementsByName(document, 'destinatario');
    if (!recipients.length || recipients.some((recipient) => {
      const requiredFields = ['identificacionDestinatario', 'razonSocialDestinatario', 'dirDestinatario', 'motivoTraslado'];
      return requiredFields.some((field) => !childText(recipient, field)) || !elementsByName(recipient, 'detalle').length;
    })) {
      throw new SriXmlValidationError('La guía de remisión debe contener destinatarios con al menos un detalle.');
    }
    for (const detail of elementsByName(document, 'detalle')) {
      if (!childText(detail, 'descripcion') || !childText(detail, 'cantidad')) {
        throw new SriXmlValidationError('Un detalle de la guía de remisión está incompleto.');
      }
    }
  } else if (!isDebitNote) {
    const details = elementsByName(document, 'detalle');
    if (!details.length) throw new SriXmlValidationError('El comprobante debe contener al menos un detalle.');
    for (const detail of details) {
      const code = childText(detail, isInvoice ? 'codigoPrincipal' : 'codigoInterno') || childText(detail, 'codigoPrincipal');
      if (!code || ['descripcion', 'cantidad', 'precioUnitario', 'descuento', 'precioTotalSinImpuesto'].some((field) => !childText(detail, field))) {
        throw new SriXmlValidationError('Un detalle del comprobante está incompleto.');
      }
      const taxes = elementsByName(detail, 'impuesto');
      if (!taxes.length || taxes.some((tax) => ['codigo', 'codigoPorcentaje', 'tarifa', 'baseImponible', 'valor'].some((field) => !childText(tax, field)))) {
        throw new SriXmlValidationError('Un impuesto del comprobante está incompleto.');
      }
    }
  }

  if (isDebitNote) {
    const taxes = elementsByName(documentInfo, 'impuesto');
    if (!taxes.length || taxes.some((tax) => ['codigo', 'codigoPorcentaje', 'tarifa', 'baseImponible', 'valor'].some((field) => !childText(tax, field)))) {
      throw new SriXmlValidationError('La nota de débito debe contener impuestos válidos.');
    }
    const payments = elementsByName(documentInfo, 'pago');
    if (!payments.length || payments.some((payment) => !/^\d{2}$/.test(childText(payment, 'formaPago')) || !childText(payment, 'total'))) {
      throw new SriXmlValidationError('La nota de débito debe contener formas de pago válidas.');
    }
    const motives = elementsByName(document, 'motivo');
    if (!motives.length || motives.some((motive) => !childText(motive, 'razon') || !childText(motive, 'valor'))) {
      throw new SriXmlValidationError('La nota de débito debe contener motivos válidos.');
    }
  }
  if (isInvoice) {
    const payments = elementsByName(documentInfo, 'pago');
    if (!payments.length || payments.some((payment) => !/^\d{2}$/.test(childText(payment, 'formaPago')) || !childText(payment, 'total'))) {
      throw new SriXmlValidationError('La factura debe contener formas de pago válidas.');
    }
  }
  return { accessKey, environment };
}

export function buildSoapEnvelope(operation: SriOperation, value: string): string {
  return soapEnvelope(operation, value);
}

function parseSoapDocument(xml: string, statusCode: number): any {
  const document = new DOMParser().parseFromString(xml, 'text/xml');
  const parserError = firstElement(document, 'parsererror');
  if (parserError) throw new SriSoapFaultError('El SRI devolvió una respuesta SOAP mal formada.', statusCode);
  const fault = firstElement(document, 'Fault');
  if (fault) {
    const detail = childText(fault, 'faultstring') || childText(fault, 'Reason') || 'El SRI devolvió un SOAP Fault.';
    throw new SriSoapFaultError(`SOAP Fault del SRI: ${detail.slice(0, 300)}`, statusCode);
  }
  if (statusCode < 200 || statusCode >= 300) {
    throw new SriSoapFaultError(`El SRI respondió HTTP ${statusCode} sin un SOAP Fault válido.`, statusCode);
  }
  return document;
}

function parseRecepcionResponse(body: string, statusCode: number): any {
  const document = parseSoapDocument(body, statusCode);
  const root = firstElement(document, 'RespuestaRecepcionComprobante');
  const estado = childText(root || document, 'estado');

  if (!root || !estado) throw new SriSoapFaultError('La respuesta SOAP de recepción no contiene estado.', statusCode);

  const comprobante = firstElement(root, 'comprobante');
  const messageNodes = elementsByName(root, 'mensaje').filter((node) => childText(node, 'identificador'));
  const mensajes = messageNodes.map((node) => ({
    identificador: childText(node, 'identificador'),
    mensaje: childText(node, 'mensaje'),
    informacionAdicional: childText(node, 'informacionAdicional')
  }));
  return {
    RespuestaRecepcionComprobante: {
      estado,
      comprobantes: comprobante ? {
        comprobante: {
          mensajes: mensajes.length ? { mensaje: mensajes } : undefined
        }
      } : undefined
    }
  };
}

function parseAutorizacionResponse(body: string, statusCode: number): any {
  const document = parseSoapDocument(body, statusCode);
  const root = firstElement(document, 'RespuestaAutorizacionComprobante');
  if (!root) throw new SriSoapFaultError('La respuesta SOAP de autorización no tiene el nodo esperado.', statusCode);
  const authorization = firstElement(root, 'autorizacion');
  const messageNodes = authorization ? elementsByName(authorization, 'mensaje').filter((node) => childText(node, 'identificador')) : [];
  const mensajes = messageNodes.map((node) => ({
    identificador: childText(node, 'identificador'),
    mensaje: childText(node, 'mensaje'),
    informacionAdicional: childText(node, 'informacionAdicional')
  }));
  return {
    RespuestaAutorizacionComprobante: {
      numeroComprobantes: childText(root, 'numeroComprobantes'),
      autorizaciones: authorization ? {
        autorizacion: {
          estado: childText(authorization, 'estado'),
          numeroAutorizacion: childText(authorization, 'numeroAutorizacion'),
          fechaAutorizacion: childText(authorization, 'fechaAutorizacion'),
          comprobante: childText(authorization, 'comprobante'),
          mensajes: mensajes.length ? { mensaje: mensajes } : undefined
        }
      } : undefined
    }
  };

}
export function isRetryableSriError(error: unknown): boolean {
  return error instanceof SriTransportError &&
    ['SRI_TIMEOUT', 'SRI_CONNECTION_RESET', 'SRI_CONNECTION_REFUSED', 'SRI_PIPE', 'SRI_HTTP_502', 'SRI_HTTP_503', 'SRI_HTTP_504'].includes(error.code);
}

/**
 * SOAP Fault del servidor JBoss/WildFly del SRI cuando se está reiniciando
 * ("Invocation cannot proceed as component is shutting down"). El SRI lo
 * responde antes de procesar el comprobante, así que reenviar la misma clave
 * es seguro. Cualquier otro SOAP Fault se sigue devolviendo sin reintentar.
 */
export function isSriUnavailableFault(error: unknown): boolean {
  return error instanceof SriSoapFaultError &&
    /JBAS014559|WFLYEJB0421|component is shutting down/i.test(error.message);
}

function unavailableRetryDelayMs(attempt: number): number {
  const configured = Number(process.env.SRI_UNAVAILABLE_RETRY_MS ?? 10000);
  const base = Number.isFinite(configured) ? Math.min(Math.max(configured, 0), 20000) : 10000;
  return base * attempt;
}

export async function recepcion(wsdlUrl: string, xmlSigned: string, options: SoapRequestOptions = {}) {
  const accessKey = /<\s*claveAcceso\s*>\s*(\d{49})\s*<\s*\/\s*claveAcceso\s*>/i.exec(xmlSigned)?.[1];
  validateSignedInvoiceXml(xmlSigned, environmentFromWsdl(wsdlUrl));
  console.info(
    `[SRI SOAP] recepcion XML enviado ` +
    `environment=${environmentFromWsdl(wsdlUrl)} ` +
    `endpoint=${endpointFromWsdl(wsdlUrl)} accessKey=${maskAccessKey(accessKey)} xmlBytes=${Buffer.byteLength(xmlSigned, 'utf8')} ` +
    `traceId=${options.traceId || 'none'} documentType=${options.documentType || 'unknown'}`
  );
  const xmlB64 = Buffer.from(xmlSigned, 'utf8').toString('base64');
  const response = await postSoapWithRetry(wsdlUrl, soapEnvelope('recepcion', xmlB64), 'recepcion', accessKey, options);
  try {
    const parsed = parseRecepcionResponse(response.body, response.statusCode);
    const root = parsed?.RespuestaRecepcionComprobante;
    const messages = root?.comprobantes?.comprobante?.mensajes?.mensaje || [];
    console.info(
      `[SRI SOAP] recepcion estado=${root?.estado || 'DESCONOCIDO'} ` +
      `accessKey=${maskAccessKey(accessKey)} mensajes=${JSON.stringify(messages)} ` +
      `traceId=${options.traceId || 'none'} documentType=${options.documentType || 'unknown'}`
    );
    return parsed;
  } catch (error) {
    if (error instanceof SriSoapFaultError) {
      logSoap('recepcion', wsdlUrl, accessKey, { attempt: response.attempts, durationMs: response.durationMs, statusCode: response.statusCode, code: error.code });
    }
    throw error;
  }
}

export async function recepcionConVerificacion(
  recepcionWsdlUrl: string,
  autorizacionWsdlUrl: string,
  xmlSigned: string,
  options: SoapRequestOptions = {}
) {
  const accessKey = /<\s*claveAcceso\s*>\s*(\d{49})\s*<\s*\/\s*claveAcceso\s*>/i.exec(xmlSigned)?.[1];
  const maxAttempts = Math.min(Math.max(options.maxAttempts ?? 3, 1), 3);
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await recepcion(recepcionWsdlUrl, xmlSigned, { ...options, maxAttempts: 1 });
    } catch (error) {
      lastError = error;
      if (isSriUnavailableFault(error) && attempt < maxAttempts) {
        const waitMs = unavailableRetryDelayMs(attempt);
        console.warn(
          '[SRI RECEPCION] SRI fuera de servicio temporalmente; se reintenta la misma clave ' +
          'accessKey=' + maskAccessKey(accessKey) + ' failedAttempt=' + attempt +
          ' waitMs=' + waitMs +
          ' traceId=' + (options.traceId || 'none') +
          ' documentType=' + (options.documentType || 'unknown')
        );
        await wait(waitMs);
        continue;
      }
      if (!isRetryableSriError(error) || !accessKey) throw error;

      try {
        const authorizationResponse = await autorizacion(autorizacionWsdlUrl, accessKey, {
          ...options,
          maxAttempts: 1,
          connectionTimeoutMs: Math.min(options.connectionTimeoutMs ?? 5000, 5000),
          readTimeoutMs: Math.min(options.readTimeoutMs ?? 8000, 8000)
        });
        const authorization = parseAutorizacion(authorizationResponse);
        console.info(
          '[SRI RECEPCION VERIFY] accessKey=' + maskAccessKey(accessKey) +
          ' attempt=' + attempt + ' estado=' + authorization.estado +
          ' traceId=' + (options.traceId || 'none') +
          ' documentType=' + (options.documentType || 'unknown')
        );

        if (authorization.estado === 'AUTORIZADO' ||
            authorization.estado === 'PENDIENTE' ||
            authorization.estado === 'NO AUTORIZADO') {
          return {
            // La autorización confirma que el SRI conoce la clave, pero no es
            // una respuesta directa de RecepcionComprobantesOffline. Se marca
            // para que el pipeline no confunda inferencia con RECIBIDA real.
            __receptionConfirmed: false,
            RespuestaRecepcionComprobante: {
              estado: 'RECIBIDA',
              comprobantes: {
                comprobante: {
                  estado: 'RECIBIDA',
                  mensajes: {
                    mensaje: [{
                      identificador: 'SRI_RECEPCION_VERIFY',
                      mensaje: authorization.estado === 'AUTORIZADO'
                        ? 'El comprobante ya tiene autorización en el SRI.'
                        : 'La solicitud pudo haber sido recibida; se continuará consultando autorización.'
                    }]
                  }
                }
              }
            }
          };
        }
      } catch (verificationError) {
        const verificationCode = verificationError instanceof SriTransportError
          ? verificationError.code
          : 'SRI_VERIFY_ERROR';
        console.warn(
          '[SRI RECEPCION VERIFY] accessKey=' + maskAccessKey(accessKey) +
          ' attempt=' + attempt + ' code=' + verificationCode +
          ' traceId=' + (options.traceId || 'none') +
          ' documentType=' + (options.documentType || 'unknown')
        );
      }

      if (attempt >= maxAttempts) throw lastError;
      await wait((options.backoffMs ?? 250) * Math.pow(2, attempt - 1));
    }
  }

  throw lastError;
}

export async function autorizacion(wsdlUrl: string, accessKey: string, options: SoapRequestOptions = {}) {
  console.info(
    `[SRI SOAP] autorizacion consulta ` +
    `environment=${environmentFromWsdl(wsdlUrl)} ` +
    `endpoint=${endpointFromWsdl(wsdlUrl)} accessKey=${maskAccessKey(accessKey)} ` +
    `traceId=${options.traceId || 'none'} documentType=${options.documentType || 'unknown'}`
  );
  const response = await postSoapWithRetry(wsdlUrl, soapEnvelope('autorizacion', accessKey), 'autorizacion', accessKey, options);
  try {
    const parsed = parseAutorizacionResponse(response.body, response.statusCode);
    const authorization = parsed?.RespuestaAutorizacionComprobante?.autorizaciones?.autorizacion;
    const first = Array.isArray(authorization) ? authorization[0] : authorization;
    console.info(
      `[SRI SOAP] autorizacion resultado ` +
      `environment=${environmentFromWsdl(wsdlUrl)} accessKey=${maskAccessKey(accessKey)} ` +
      `attempts=${response.attempts} estado=${first?.estado || 'PENDIENTE'} ` +
      `numeroAutorizacion=${first?.numeroAutorizacion || 'none'} ` +
      `fechaAutorizacion=${first?.fechaAutorizacion || 'none'} ` +
      `mensaje=${first?.mensajes?.mensaje ? JSON.stringify(first.mensajes.mensaje) : 'none'} ` +
      `traceId=${options.traceId || 'none'} documentType=${options.documentType || 'unknown'}`
    );
    return parsed;
  } catch (error) {
    if (error instanceof SriSoapFaultError) {
      logSoap('autorizacion', wsdlUrl, accessKey, { attempt: response.attempts, durationMs: response.durationMs, statusCode: response.statusCode, code: error.code });
    }
    throw error;
  }
}

export async function autorizacionConPolling(
  wsdlUrl: string,
  accessKey: string,
  options: SriAuthorizationPollingOptions = {}
) {
  const maxAttempts = Math.min(Math.max(options.maxAttempts ?? 3, 1), 3);
  const intervalMs = Math.max(options.intervalMs ?? 5000, 0);
  let lastResponse: any;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const startedAt = Date.now();
    lastResponse = await autorizacion(wsdlUrl, accessKey, {
      maxAttempts: 1,
      traceId: options.traceId,
      documentType: options.documentType
    });
    const parsed = parseAutorizacion(lastResponse);
    console.info(
      `[SRI POLLING] accessKey=${maskAccessKey(accessKey)} attempt=${attempt} ` +
      `estado=${parsed.estado} durationMs=${Date.now() - startedAt} ` +
      `traceId=${options.traceId || 'none'} documentType=${options.documentType || 'unknown'}`
    );

    if (parsed.estado === 'AUTORIZADO' || parsed.estado === 'NO AUTORIZADO' || attempt >= maxAttempts) {
      return lastResponse;
    }

    await wait(intervalMs);
  }

  return lastResponse;
}

export function isRecibida(resp: any): boolean {
  const estado =
    resp?.respuestaRecepcionComprobante?.estado ??
    resp?.RespuestaRecepcionComprobante?.estado ??
    resp?.RespuestaRecepcionComprobante?.comprobantes?.comprobante?.estado;
  return String(estado || '').toUpperCase().trim() === 'RECIBIDA';
}

export type SriReceptionStatus = 'RECIBIDA' | 'DEVUELTA' | 'UNKNOWN';

/**
 * Obtiene el estado de recepción y distingue una respuesta SOAP directa de
 * la respuesta sintética usada cuando la recepción fue incierta pero una
 * consulta de autorización encontró la clave.
 */
export function getReceptionStatus(resp: any): SriReceptionStatus {
  if (resp?.__receptionConfirmed === false) return 'UNKNOWN';

  const root = resp?.respuestaRecepcionComprobante
    ?? resp?.RespuestaRecepcionComprobante
    ?? resp;
  const comprobante = root?.comprobantes?.comprobante;
  const first = Array.isArray(comprobante) ? comprobante[0] : comprobante;
  const mensajes = first?.mensajes?.mensaje;
  const listaMensajes = Array.isArray(mensajes) ? mensajes : mensajes ? [mensajes] : [];
  if (listaMensajes.some((message: any) => ['43', '70'].includes(String(message?.identificador ?? message?.codigo ?? '').trim()))) {
    return 'UNKNOWN';
  }
  const estado = String(root?.estado || '').toUpperCase().trim();
  if (estado === 'RECIBIDA') return 'RECIBIDA';
  if (estado === 'DEVUELTA') return 'DEVUELTA';
  return 'UNKNOWN';
}


// sri.ts
export type AutResult = {
  estado: 'AUTORIZADO' | 'NO AUTORIZADO' | 'PENDIENTE' | 'DESCONOCIDO';
  /** El SRI respondió numeroComprobantes=0: no tiene ningún registro de la clave. */
  notFound?: boolean;
  autorizado: boolean;
  number: string;
  date: string;
  xmlAut: string;
  errorMsg: string;
};

export function parseAutorizacion(resp: any): AutResult {
  const raiz = resp?.RespuestaAutorizacionComprobante ?? resp;

  const autRoot = raiz?.autorizaciones?.autorizacion;

  // <-- caso típico de "pendiente / no encontrado aún"
  if (!autRoot) {
    const notFound = String(raiz?.numeroComprobantes ?? '').trim() === '0';
    return {
      estado: 'PENDIENTE',
      notFound,
      autorizado: false,
      number: '',
      date: '',
      xmlAut: '',
      errorMsg: 'Sin autorización disponible (pendiente o no encontrado).'
    };
  }

  const first = Array.isArray(autRoot) ? autRoot[0] : autRoot;
  let estado = (first?.estado ?? '').toString().trim().toUpperCase() || 'DESCONOCIDO';

  let autorizado = estado === 'AUTORIZADO';
  let number = first?.numeroAutorizacion ?? '';
  let date   = first?.fechaAutorizacion ?? '';
  let xmlAut = '';
  let errorMsg = '';

  if (first?.comprobante) {
    const c = String(first.comprobante);
    const m = /<!\[CDATA\[([\s\S]*?)\]\]>/.exec(c);
    xmlAut = (m ? m[1] : c).trim();
  }

  if (estado === 'NO AUTORIZADO') {
    const mensajes = first?.mensajes?.mensaje;
    if (Array.isArray(mensajes)) {
      errorMsg = mensajes
        .map(m => [m?.identificador, m?.mensaje, m?.informacionAdicional].filter(Boolean).join(': '))
        .join(' | ');
    } else if (mensajes) {
      errorMsg = [mensajes?.identificador, mensajes?.mensaje, mensajes?.informacionAdicional]
        .filter(Boolean).join(': ');
    } else {
      errorMsg = 'No autorizado sin mensaje específico';
    }
  }

  return { estado: estado as AutResult['estado'], autorizado, number, date, xmlAut, errorMsg };
}
