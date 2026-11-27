const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');
const { test, before, after, afterEach } = require('node:test');

process.env.REDIS_URL = 'redis://127.0.0.1:1';
// .env fija NODE_ENV=production, que exige Redis para el bloqueo de idempotencia.
process.env.NODE_ENV = 'test';

// Polyfills que server.ts registra para la firma XAdES.
require('../dist/server');
const { emitirComprobanteRetencion } = require('../dist/emit');

const openssl = process.env.OPENSSL_BIN || 'openssl';
const password = 'test-password';
const NUMERIC_CODE = '12345678';

let workDirectory;
let p12Base64;
const originalRequest = https.request;

function accessKeyFor({ fecha, ruc, ambiente, serie, secuencial, numericCode, tipoEmision }) {
  const [d, m, y] = fecha.split('/');
  const base = `${d}${m}${y}07${ruc}${ambiente}${serie}${secuencial}${numericCode}${tipoEmision}`;
  const weights = [7, 6, 5, 4, 3, 2];
  let sum = 0;
  for (let i = 0; i < 48; i++) sum += Number(base[i]) * weights[i % 6];
  const check = 11 - (sum % 11);
  return base + String(check === 11 ? 0 : check === 10 ? 1 : check);
}

function retentionPayload(idempotencyKey) {
  const claveAcceso = accessKeyFor({
    fecha: '10/11/2026', ruc: '1792146739001', ambiente: '1', serie: '002001',
    secuencial: '000000123', numericCode: NUMERIC_CODE, tipoEmision: '1'
  });
  return {
    idempotency_key: idempotencyKey,
    env: 'test',
    numeric_code: NUMERIC_CODE,
    version: '2.0.0',
    certificate: { p12_base64: p12Base64, password },
    infoTributaria: {
      ambiente: '1', tipoEmision: '1', razonSocial: 'Distribuidora Suministros S.A.',
      nombreComercial: 'DSN', ruc: '1792146739001', claveAcceso, codDoc: '07',
      estab: '002', ptoEmi: '001', secuencial: '000000123', dirMatriz: 'Av. Galo Plaza Lasso',
      agenteRetencion: '1'
    },
    infoCompRetencion: {
      fechaEmision: '10/11/2026', dirEstablecimiento: 'Rodrigo Moreno S/N', obligadoContabilidad: 'SI',
      tipoIdentificacionSujetoRetenido: '04', parteRel: 'NO',
      razonSocialSujetoRetenido: 'Juan Pablo Chavez Nunez', identificacionSujetoRetenido: '1713328506001',
      periodoFiscal: '11/2026'
    },
    docsSustento: [{
      codSustento: '01', codDocSustento: '01', numDocSustento: '001001000000456',
      fechaEmisionDocSustento: '08/11/2026', fechaRegistroContable: '10/11/2026',
      numAutDocSustento: '0811202601171332850600110010010000004561234567811', pagoLocExt: '01',
      totalSinImpuestos: 100, importeTotal: 115,
      impuestosDocSustento: [{ codImpuestoDocSustento: '2', codigoPorcentaje: '4', baseImponible: 100, tarifa: 15, valorImpuesto: 15 }],
      retenciones: [
        { codigo: '1', codigoRetencion: '312', baseImponible: 100, porcentajeRetener: 1.75, valorRetenido: 1.75 },
        { codigo: '2', codigoRetencion: '1', baseImponible: 15, porcentajeRetener: 30, valorRetenido: 4.5 }
      ],
      pagos: [{ formaPago: '20', total: 115 }]
    }]
  };
}

function soap(body) {
  return `<?xml version="1.0" encoding="UTF-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>${body}</soap:Body></soap:Envelope>`;
}
const RECEPTION_RECEIVED = soap('<ns2:RespuestaRecepcionComprobante xmlns:ns2="http://ec.gob.sri.ws.recepcion"><estado>RECIBIDA</estado><comprobantes/></ns2:RespuestaRecepcionComprobante>');
const AUTH_PENDING = soap('<ns2:RespuestaAutorizacionComprobante xmlns:ns2="http://ec.gob.sri.ws.autorizacion"><claveAccesoConsultada>x</claveAccesoConsultada><numeroComprobantes>0</numeroComprobantes><autorizaciones/></ns2:RespuestaAutorizacionComprobante>');
const AUTH_OK = soap('<ns2:RespuestaAutorizacionComprobante xmlns:ns2="http://ec.gob.sri.ws.autorizacion"><numeroComprobantes>1</numeroComprobantes><autorizaciones><autorizacion><estado>AUTORIZADO</estado><numeroAutorizacion>1234567890</numeroAutorizacion><fechaAutorizacion>2026-11-10T10:00:00-05:00</fechaAutorizacion><comprobante><![CDATA[<x/>]]></comprobante></autorizacion></autorizaciones></ns2:RespuestaAutorizacionComprobante>');

// Sustituye https.request (usado por sri.ts) por un SRI simulado.
// handlers.recepcion / handlers.autorizacion devuelven { reset: true } o { body }.
function mockSri(handlers) {
  const calls = { recepcion: 0, autorizacion: 0 };
  https.request = (url, _options, callback) => {
    const operation = String(url).includes('Recepcion') ? 'recepcion' : 'autorizacion';
    const request = new EventEmitter();
    request.setTimeout = () => request;
    request.destroy = (error) => { if (error) setImmediate(() => request.emit('error', error)); };
    request.end = () => {
      calls[operation] += 1;
      const result = handlers[operation](calls[operation]);
      setImmediate(() => {
        if (result.reset) {
          request.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
          return;
        }
        const response = new EventEmitter();
        response.statusCode = 200;
        response.headers = {};
        callback(response);
        response.emit('data', Buffer.from(result.body, 'utf8'));
        response.emit('end');
      });
    };
    return request;
  };
  return calls;
}

before(async () => {
  workDirectory = await fsp.mkdtemp(path.join(os.tmpdir(), 'sri-processing-code-'));
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', path.join(workDirectory, 'key.pem'),
    '-out', path.join(workDirectory, 'cert.pem'), '-sha256', '-nodes', '-subj', '/CN=SRI test', '-days', '2'], { stdio: 'ignore' });
  const p12Path = path.join(workDirectory, 'certificate.p12');
  execFileSync(openssl, ['pkcs12', '-export', '-out', p12Path, '-inkey', path.join(workDirectory, 'key.pem'),
    '-in', path.join(workDirectory, 'cert.pem'), '-passout', `pass:${password}`], { stdio: 'ignore' });
  p12Base64 = (await fsp.readFile(p12Path)).toString('base64');
});

afterEach(() => { https.request = originalRequest; });

after(async () => {
  https.request = originalRequest;
  await fsp.rm(workDirectory, { recursive: true, force: true });
});

test('recepción con ECONNRESET y autorización PENDIENTE: PROCESSING con SRI_RECEPTION_UNCONFIRMED', async () => {
  const calls = mockSri({
    recepcion: () => ({ reset: true }),
    autorizacion: () => ({ body: AUTH_PENDING })
  });
  const result = await emitirComprobanteRetencion(retentionPayload('processing-code-unconfirmed-0001'));
  assert.equal(result.status, 'PROCESSING');
  assert.equal(result.code, 'SRI_RECEPTION_UNCONFIRMED');
  assert.equal(result.reception_confirmed, false);
  assert.equal(result.reception_status, 'UNKNOWN');
  assert.equal(result.authorization_status, 'PENDIENTE');
  assert.ok(calls.recepcion >= 1 && calls.autorizacion >= 1);
});

test('recepción RECIBIDA y autorización PENDIENTE: PROCESSING con SRI_RECEIVED', async () => {
  mockSri({
    recepcion: () => ({ body: RECEPTION_RECEIVED }),
    autorizacion: () => ({ body: AUTH_PENDING })
  });
  const result = await emitirComprobanteRetencion(retentionPayload('processing-code-received-0002'));
  assert.equal(result.status, 'PROCESSING');
  assert.equal(result.code, 'SRI_RECEIVED');
  assert.equal(result.reception_confirmed, true);
  assert.equal(result.reception_status, 'RECIBIDA');
  assert.equal(result.authorization_status, 'PENDIENTE');
});

test('recepción RECIBIDA y autorización AUTORIZADO sigue devolviendo SRI_AUTHORIZED', async () => {
  mockSri({
    recepcion: () => ({ body: RECEPTION_RECEIVED }),
    autorizacion: () => ({ body: AUTH_OK })
  });
  const result = await emitirComprobanteRetencion(retentionPayload('processing-code-authorized-0003'));
  assert.equal(result.status, 'AUTHORIZED');
  assert.equal(result.code, 'SRI_AUTHORIZED');
  assert.equal(result.reception_confirmed, true);
  assert.equal(result.authorization?.number, '1234567890');
});
