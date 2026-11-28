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
process.env.SRI_UNAVAILABLE_RETRY_MS = '0';

// Polyfills que server.ts registra para la firma XAdES.
require('../dist/server');
const { emitirFactura } = require('../dist/emit');

const openssl = process.env.OPENSSL_BIN || 'openssl';
const password = 'test-password';

let workDirectory;
let p12Base64;
const originalRequest = https.request;

function accessKeyFor({ fecha, ruc, ambiente, serie, secuencial, numericCode, tipoEmision, codDoc = '07' }) {
  const [d, m, y] = fecha.split('/');
  const base = `${d}${m}${y}${codDoc}${ruc}${ambiente}${serie}${secuencial}${numericCode}${tipoEmision}`;
  const weights = [7, 6, 5, 4, 3, 2];
  let sum = 0;
  for (let i = 0; i < 48; i++) sum += Number(base[i]) * weights[i % 6];
  const check = 11 - (sum % 11);
  return base + String(check === 11 ? 0 : check === 10 ? 1 : check);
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
        response.statusCode = result.status || 200;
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


const RUC = '1792146739001';

function invoicePayload(idempotencyKey, numericCode, options = {}) {
  const claveAcceso = accessKeyFor({
    fecha: '10/11/2026', ruc: RUC, ambiente: '1', serie: '001001',
    secuencial: '000000321', numericCode, tipoEmision: '1', codDoc: '01'
  });
  const payload = {
    idempotency_key: idempotencyKey,
    env: 'test',
    numeric_code: numericCode,
    version: '2.1.0',
    certificate: { p12_base64: p12Base64, password },
    infoTributaria: {
      ambiente: '1', tipoEmision: '1', razonSocial: 'EMPRESA DE PRUEBA S.A.', nombreComercial: 'PRUEBAS',
      ruc: RUC, codDoc: '01', estab: '001', ptoEmi: '001', secuencial: '000000321',
      dirMatriz: 'AV. AMAZONAS Y NACIONES UNIDAS. QUITO'
    },
    infoFactura: {
      fechaEmision: '10/11/2026', dirEstablecimiento: 'AV. AMAZONAS Y NACIONES UNIDAS. QUITO',
      obligadoContabilidad: 'SI', tipoIdentificacionComprador: '05', razonSocialComprador: 'JUAN DEL PUEBLO',
      identificacionComprador: '0602045759', direccionComprador: 'QUITO',
      totalSinImpuestos: 100, totalDescuento: 0,
      totalConImpuestos: [{ codigo: '2', codigoPorcentaje: '4', baseImponible: 100, valor: 15 }],
      propina: 0, importeTotal: 115, moneda: 'DOLAR', pagos: [{ formaPago: '01', total: 115 }]
    },
    detalles: [{
      codigoPrincipal: 'PROD-001', descripcion: 'Servicio', cantidad: 1, precioUnitario: 100, descuento: 0,
      precioTotalSinImpuesto: 100,
      impuestos: [{ codigo: '2', codigoPorcentaje: '4', tarifa: 15, baseImponible: 100, valor: 15 }]
    }]
  };
  if (options.claveAcceso !== null) payload.infoTributaria.claveAcceso = options.claveAcceso || claveAcceso;
  return payload;
}

const DEVUELTA_43 = soap('<ns2:RespuestaRecepcionComprobante xmlns:ns2="http://ec.gob.sri.ws.recepcion"><estado>DEVUELTA</estado><comprobantes><comprobante><claveAcceso>x</claveAcceso><mensajes><mensaje><identificador>43</identificador><mensaje>CLAVE ACCESO REGISTRADA</mensaje><tipo>ERROR</tipo></mensaje></mensajes></comprobante></comprobantes></ns2:RespuestaRecepcionComprobante>');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SKIP_MESSAGE = 'No se reenvió: el comprobante ya tiene un estado del SRI.';
const K_UNCONFIRMED = 'resend-unconfirmed-0001';
const K_DEVUELTA43 = 'resend-unconfirmed-0043';
const K_AUTHORIZED = 'resend-authorized-0002';
const CODE_A = '11111111';
const CODE_E = '22222222';
const CODE_C = '33333333';

before(async () => {
  workDirectory = await fsp.mkdtemp(path.join(os.tmpdir(), 'sri-resend-'));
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

test('siembra: dos facturas con recepción incierta y una autorizada quedan en caché', async () => {
  const calls = mockSri({
    recepcion: () => ({ reset: true }),
    autorizacion: () => ({ body: AUTH_PENDING })
  });
  const [a, e] = await Promise.all([
    emitirFactura(invoicePayload(K_UNCONFIRMED, CODE_A)),
    emitirFactura(invoicePayload(K_DEVUELTA43, CODE_E))
  ]);
  for (const r of [a, e]) {
    assert.equal(r.status, 'PROCESSING');
    assert.equal(r.code, 'SRI_RECEPTION_UNCONFIRMED');
    assert.equal(r.reception_confirmed, false);
  }
  assert.ok(calls.recepcion >= 2);
  // Deja terminar el polling en segundo plano para que no use los mocks siguientes.
  await sleep(14000);

  mockSri({ recepcion: () => ({ body: RECEPTION_RECEIVED }), autorizacion: () => ({ body: AUTH_OK }) });
  const c = await emitirFactura(invoicePayload(K_AUTHORIZED, CODE_C));
  assert.equal(c.status, 'AUTHORIZED');
});

test('(b) sin la marca, la respuesta en caché se devuelve y no se llama al SRI', async () => {
  const calls = mockSri({ recepcion: () => ({ reset: true }), autorizacion: () => ({ body: AUTH_PENDING }) });
  const result = await emitirFactura(invoicePayload(K_UNCONFIRMED, CODE_A));
  assert.equal(result.status, 'PROCESSING');
  assert.equal(result.code, 'SRI_RECEPTION_UNCONFIRMED');
  assert.equal(calls.recepcion + calls.autorizacion, 0);
});

test('(c) resend_same_key con factura AUTHORIZED en caché: no se llama al SRI y se avisa', async () => {
  const calls = mockSri({ recepcion: () => ({ body: RECEPTION_RECEIVED }), autorizacion: () => ({ body: AUTH_OK }) });
  const result = await emitirFactura({ ...invoicePayload(K_AUTHORIZED, CODE_C), resend_same_key: true });
  assert.equal(result.status, 'AUTHORIZED');
  assert.equal(calls.recepcion + calls.autorizacion, 0);
  assert.ok(result.messages.includes(SKIP_MESSAGE));
  assert.equal(result.resend_skipped, true);
  // No se mutó la caché: sin la marca no aparece el aviso.
  const again = await emitirFactura(invoicePayload(K_AUTHORIZED, CODE_C));
  assert.ok(!(again.messages || []).includes(SKIP_MESSAGE));
});

// Sin caché previa la marca solo activa la verificación; con caché, una clave distinta ya cambia el hash (conflicto de idempotencia).
test('(d) resend_same_key con clave de acceso distinta o ausente: error antes de llamar al SRI', async () => {
  const calls = mockSri({ recepcion: () => ({ body: RECEPTION_RECEIVED }), autorizacion: () => ({ body: AUTH_OK }) });
  const other = accessKeyFor({
    fecha: '10/11/2026', ruc: RUC, ambiente: '1', serie: '001001',
    secuencial: '000000321', numericCode: '99999999', tipoEmision: '1', codDoc: '01'
  });
  await assert.rejects(
    emitirFactura({ ...invoicePayload('resend-mismatch-0004', CODE_A, { claveAcceso: other }), resend_same_key: true }),
    /El reenvío exige la misma clave de acceso\./
  );
  await assert.rejects(
    emitirFactura({ ...invoicePayload('resend-nokey-0005', CODE_A, { claveAcceso: null }), resend_same_key: true }),
    /El reenvío exige la misma clave de acceso\./
  );
  assert.equal(calls.recepcion + calls.autorizacion, 0);
});

test('(a) resend_same_key con PROCESSING sin recepción confirmada: vuelve a contactar al SRI y actualiza la caché', async () => {
  const calls = mockSri({ recepcion: () => ({ body: RECEPTION_RECEIVED }), autorizacion: () => ({ body: AUTH_OK }) });
  const result = await emitirFactura({ ...invoicePayload(K_UNCONFIRMED, CODE_A), resend_same_key: true });
  assert.ok(calls.recepcion >= 1, 'debe haber llamado a recepción');
  assert.equal(result.status, 'AUTHORIZED');
  assert.equal(result.reception_confirmed, true);
  // La caché quedó con el resultado nuevo (misma clave de acceso).
  const before = calls.recepcion;
  const cached = await emitirFactura(invoicePayload(K_UNCONFIRMED, CODE_A));
  assert.equal(cached.status, 'AUTHORIZED');
  assert.equal(cached.accessKey, result.accessKey);
  assert.equal(calls.recepcion, before);
});

test('(e) reenvío donde la recepción responde DEVUELTA 43: queda pendiente de consulta, sin reemitir', async () => {
  const calls = mockSri({ recepcion: () => ({ body: DEVUELTA_43 }), autorizacion: () => ({ body: AUTH_PENDING }) });
  const result = await emitirFactura({ ...invoicePayload(K_DEVUELTA43, CODE_E), resend_same_key: true });
  console.log('[resend 43]', JSON.stringify({ status: result.status, code: result.code, reception_status: result.reception_status, reception_confirmed: result.reception_confirmed, authorization_status: result.authorization_status }));
  assert.ok(calls.recepcion >= 1);
  assert.equal(result.status, 'PROCESSING');
  assert.equal(result.code, 'SRI_RECEPTION_UNCONFIRMED');
  assert.equal(result.reception_status, 'UNKNOWN');
  assert.equal(result.reception_confirmed, false);
  await sleep(14000);
});

const SHUTDOWN_FAULT = soap('<soap:Fault><faultcode>soap:Server</faultcode><faultstring>JBAS014559: Invocation cannot proceed as component is shutting down</faultstring></soap:Fault>');
const K_SOAP_FAULT = 'resend-soap-fault-0006';
const CODE_F = '44444444';

test('(f) SRI apagándose: se reintenta 3 veces, queda ERROR SRI_SOAP_FAULT y el reenvío con la misma clave sí sale', async () => {
  const seed = mockSri({ recepcion: () => ({ status: 500, body: SHUTDOWN_FAULT }), autorizacion: () => ({ body: AUTH_PENDING }) });
  const failed = await emitirFactura(invoicePayload(K_SOAP_FAULT, CODE_F));
  assert.equal(failed.status, 'ERROR');
  assert.equal(failed.code, 'SRI_SOAP_FAULT');
  assert.equal(seed.recepcion, 3, 'tres intentos de recepción ante JBAS014559');

  const calls = mockSri({ recepcion: () => ({ body: RECEPTION_RECEIVED }), autorizacion: () => ({ body: AUTH_OK }) });
  const result = await emitirFactura({ ...invoicePayload(K_SOAP_FAULT, CODE_F), resend_same_key: true });
  assert.ok(calls.recepcion >= 1, 'el reenvío debe llamar a recepción');
  assert.equal(result.status, 'AUTHORIZED');
  assert.equal(result.accessKey, failed.accessKey);
  assert.ok(!(result.messages || []).includes(SKIP_MESSAGE));
  assert.notEqual(result.resend_skipped, true);
});
