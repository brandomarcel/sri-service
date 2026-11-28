const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const https = require('node:https');
const { test } = require('node:test');

process.env.SRI_UNAVAILABLE_RETRY_MS = '0';

const {
  SriSoapFaultError,
  isSriUnavailableFault,
  parseAutorizacion,
  recepcionConVerificacion
} = require('../dist/sri');

const wsdl = 'https://celcer.sri.gob.ec/comprobantes-electronicos-ws/RecepcionComprobantesOffline?wsdl';
const authWsdl = 'https://celcer.sri.gob.ec/comprobantes-electronicos-ws/AutorizacionComprobantesOffline?wsdl';
const accessKey = '2026090201123456789012310010010000000010123456710';

function signedInvoice() {
  return `<factura><infoTributaria><ambiente>1</ambiente><tipoEmision>1</tipoEmision><razonSocial>Empresa</razonSocial><ruc>1234567890123</ruc><claveAcceso>${accessKey}</claveAcceso><codDoc>01</codDoc><estab>001</estab><ptoEmi>001</ptoEmi><secuencial>000000001</secuencial><dirMatriz>Matriz</dirMatriz></infoTributaria><infoFactura><fechaEmision>02/09/2026</fechaEmision><dirEstablecimiento>Establecimiento</dirEstablecimiento><obligadoContabilidad>SI</obligadoContabilidad><tipoIdentificacionComprador>05</tipoIdentificacionComprador><razonSocialComprador>Cliente</razonSocialComprador><identificacionComprador>0102030405</identificacionComprador><totalSinImpuestos>10.00</totalSinImpuestos><totalDescuento>0.00</totalDescuento><propina>0.00</propina><importeTotal>10.00</importeTotal><moneda>DOLAR</moneda><pagos><pago><formaPago>01</formaPago><total>10.00</total></pago></pagos></infoFactura><detalles><detalle><codigoPrincipal>A</codigoPrincipal><descripcion>Producto</descripcion><cantidad>1.00</cantidad><precioUnitario>10.00</precioUnitario><descuento>0.00</descuento><precioTotalSinImpuesto>10.00</precioTotalSinImpuesto><impuestos><impuesto><codigo>2</codigo><codigoPorcentaje>0</codigoPorcentaje><tarifa>0</tarifa><baseImponible>10.00</baseImponible><valor>0.00</valor></impuesto></impuestos></detalle></detalles><ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#"/></factura>`;
}

const SHUTDOWN_FAULT = '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><soap:Fault><faultcode>soap:Server</faultcode><faultstring>JBAS014559: Invocation cannot proceed as component is shutting down</faultstring></soap:Fault></soap:Body></soap:Envelope>';
const OTHER_FAULT = '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><soap:Fault><faultcode>soap:Server</faultcode><faultstring>Error interno de validacion</faultstring></soap:Fault></soap:Body></soap:Envelope>';
const RECIBIDA = '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><ns2:validarComprobanteResponse xmlns:ns2="http://ec.gob.sri.ws.recepcion"><RespuestaRecepcionComprobante><estado>RECIBIDA</estado><comprobantes/></RespuestaRecepcionComprobante></ns2:validarComprobanteResponse></soap:Body></soap:Envelope>';

function soapResponse(body, statusCode = 200) {
  const response = new EventEmitter();
  response.statusCode = statusCode;
  response.headers = {};
  process.nextTick(() => {
    response.emit('data', Buffer.from(body));
    response.emit('end');
  });
  return response;
}

function mockSequence(responses) {
  const calls = [];
  const original = https.request;
  https.request = (url, options, callback) => {
    const request = new EventEmitter();
    request.setTimeout = () => {};
    request.destroy = (error) => process.nextTick(() => request.emit('error', error));
    request.end = (body) => {
      calls.push({ url: String(url), body: Buffer.from(body || '').toString('utf8') });
      const [payload, status] = responses[Math.min(calls.length - 1, responses.length - 1)];
      callback(soapResponse(payload, status));
    };
    return request;
  };
  return { calls, restore: () => { https.request = original; } };
}

test('reconoce el SOAP Fault de SRI apagándose y no otros', () => {
  assert.equal(isSriUnavailableFault(new SriSoapFaultError('SOAP Fault del SRI: JBAS014559: Invocation cannot proceed as component is shutting down', 500)), true);
  assert.equal(isSriUnavailableFault(new SriSoapFaultError('SOAP Fault del SRI: WFLYEJB0421: Invocation cannot proceed as component is shutting down', 500)), true);
  assert.equal(isSriUnavailableFault(new SriSoapFaultError('SOAP Fault del SRI: Error interno de validacion', 500)), false);
  assert.equal(isSriUnavailableFault(new Error('JBAS014559')), false);
});

test('reintenta la recepción con la misma clave cuando el SRI se está apagando', async () => {
  const mock = mockSequence([[SHUTDOWN_FAULT, 500], [RECIBIDA, 200]]);
  try {
    const result = await recepcionConVerificacion(wsdl, authWsdl, signedInvoice(), { backoffMs: 0 });
    assert.equal(result.RespuestaRecepcionComprobante.estado, 'RECIBIDA');
    assert.equal(mock.calls.length, 2);
    assert.ok(mock.calls.every((call) => call.url.includes('RecepcionComprobantesOffline')));
    assert.equal(mock.calls[0].body, mock.calls[1].body, 'se reenvía exactamente el mismo XML');
  } finally {
    mock.restore();
  }
});

test('se rinde tras 3 intentos si el SRI sigue apagado', async () => {
  const mock = mockSequence([[SHUTDOWN_FAULT, 500]]);
  try {
    await assert.rejects(
      recepcionConVerificacion(wsdl, authWsdl, signedInvoice(), { backoffMs: 0 }),
      (error) => error instanceof SriSoapFaultError && /JBAS014559/.test(error.message)
    );
    assert.equal(mock.calls.length, 3);
  } finally {
    mock.restore();
  }
});

test('otro SOAP Fault no se reintenta', async () => {
  const mock = mockSequence([[OTHER_FAULT, 500], [RECIBIDA, 200]]);
  try {
    await assert.rejects(
      recepcionConVerificacion(wsdl, authWsdl, signedInvoice(), { backoffMs: 0 }),
      (error) => error instanceof SriSoapFaultError
    );
    assert.equal(mock.calls.length, 1);
  } finally {
    mock.restore();
  }
});

test('numeroComprobantes=0 marca que el SRI no tiene la clave', () => {
  const notFound = parseAutorizacion({ RespuestaAutorizacionComprobante: { numeroComprobantes: '0' } });
  assert.equal(notFound.estado, 'PENDIENTE');
  assert.equal(notFound.notFound, true);
  const unknownCount = parseAutorizacion({ RespuestaAutorizacionComprobante: { numeroComprobantes: '' } });
  assert.equal(unknownCount.estado, 'PENDIENTE');
  assert.equal(unknownCount.notFound, false);
});
