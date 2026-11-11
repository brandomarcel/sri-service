const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { test, before, after } = require('node:test');

process.env.REDIS_URL = 'redis://127.0.0.1:1';

// Polyfills que server.ts registra para la firma XAdES.
require('../dist/server');
const { purchaseSettlementSchema } = require('../dist/server');
const { generatePurchaseSettlementXML } = require('../dist/purchase-settlement');
const { generateWithholdingXML } = require('../dist/withholding');
const { validateSignedInvoiceXml, SriXmlValidationError } = require('../dist/sri');
const { signXML } = require('open-factura-ec');

const XSD = path.join(__dirname, 'fixtures', 'xsd', 'LiquidacionCompra_V1.1.0.xsd');
const XSD_HELPER = path.join(__dirname, 'helpers', 'validate-xsd.py');
const PYTHON = process.env.SRI_XSD_PYTHON || '/home/frappe/frappe-bench/env/bin/python';
const openssl = process.env.OPENSSL_BIN || (process.platform === 'win32' ? 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe' : 'openssl');
const password = 'test-password';
const NUMERIC_CODE = '87654321';

let workDirectory;
let p12Path;

function expectedAccessKey({ fecha, codDoc, ruc, ambiente, serie, secuencial, numericCode, tipoEmision }) {
  const [d, m, y] = fecha.split('/');
  const base = `${d}${m}${y}${codDoc}${ruc}${ambiente}${serie}${secuencial}${numericCode}${tipoEmision}`;
  const weights = [7, 6, 5, 4, 3, 2];
  let sum = 0;
  for (let i = 0; i < 48; i++) sum += Number(base[i]) * weights[i % 6];
  const check = 11 - (sum % 11);
  return base + String(check === 11 ? 0 : check === 10 ? 1 : check);
}

function samplePayload(overrides = {}) {
  const claveAcceso = expectedAccessKey({
    fecha: '10/11/2026', codDoc: '03', ruc: '1792146739001', ambiente: '1', serie: '001002',
    secuencial: '000000045', numericCode: NUMERIC_CODE, tipoEmision: '1'
  });
  return {
    idempotency_key: 'purchase-settlement-test-0001',
    env: 'test',
    numeric_code: NUMERIC_CODE,
    version: '1.1.0',
    certificate: { p12_base64: 'ZmFrZQ==', password },
    infoTributaria: {
      ambiente: '1', tipoEmision: '1', razonSocial: 'Comercial & Agrícola <Andina> S.A.',
      nombreComercial: 'Agro "Andina"', ruc: '1792146739001', claveAcceso, codDoc: '03',
      estab: '001', ptoEmi: '002', secuencial: '000000045', dirMatriz: 'Av. Amazonas\nN34-120',
      agenteRetencion: '1', contribuyenteRimpe: 'CONTRIBUYENTE RÉGIMEN RIMPE'
    },
    infoLiquidacionCompra: {
      fechaEmision: '10/11/2026', dirEstablecimiento: 'Sucursal Norte', obligadoContabilidad: 'SI',
      tipoIdentificacionProveedor: '05', razonSocialProveedor: 'María José Quishpe Núñez',
      identificacionProveedor: '1713328506', direccionProveedor: 'Comunidad San Pedro, Cayambe',
      totalSinImpuestos: 112.5, totalDescuento: 2.5,
      totalConImpuestos: [
        { codigo: '2', codigoPorcentaje: '4', baseImponible: 100, tarifa: 15, valor: 15 },
        { codigo: '2', codigoPorcentaje: '0', baseImponible: 12.5, valor: 0 }
      ],
      importeTotal: 127.5, moneda: 'DOLAR',
      pagos: [{ formaPago: '01', total: 127.5, plazo: 30, unidadTiempo: 'dias' }]
    },
    detalles: [
      {
        codigoPrincipal: 'SERV-01', descripcion: 'Servicio de cosecha\r\n(jornal)', unidadMedida: 'jornal',
        cantidad: 4, precioUnitario: 25.625, descuento: 2.5, precioTotalSinImpuesto: 100,
        impuestos: [{ codigo: '2', codigoPorcentaje: '4', tarifa: 15, baseImponible: 100, valor: 15 }]
      },
      {
        descripcion: 'Papa chola', cantidad: 2.123456, precioUnitario: 5.886700, descuento: 0, precioTotalSinImpuesto: 12.5,
        impuestos: [{ codigo: '2', codigoPorcentaje: '0', tarifa: 0, baseImponible: 12.5, valor: 0 }]
      }
    ],
    infoAdicional: { campos: [{ nombre: 'Email', valor: 'proveedor@example.com' }] },
    ...overrides
  };
}

function validateAgainstXsd(t, xml) {
  if (!fs.existsSync(PYTHON)) {
    t.skip(`No se encontró Python con lxml en ${PYTHON} (definir SRI_XSD_PYTHON).`);
    return null;
  }
  const file = path.join(workDirectory, `doc-${Date.now()}-${Math.random().toString(16).slice(2)}.xml`);
  fs.writeFileSync(file, xml, 'utf8');
  const result = spawnSync(PYTHON, ['-I', XSD_HELPER, XSD, file], { encoding: 'utf8' });
  if (result.status === 3) {
    t.skip('lxml no está disponible en el Python configurado.');
    return null;
  }
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

before(async () => {
  workDirectory = await fsp.mkdtemp(path.join(os.tmpdir(), 'sri-purchase-settlement-'));
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', path.join(workDirectory, 'key.pem'),
    '-out', path.join(workDirectory, 'cert.pem'), '-sha256', '-nodes', '-subj', '/CN=SRI test', '-days', '2'], { stdio: 'ignore' });
  p12Path = path.join(workDirectory, 'certificate.p12');
  execFileSync(openssl, ['pkcs12', '-export', '-out', p12Path, '-inkey', path.join(workDirectory, 'key.pem'),
    '-in', path.join(workDirectory, 'cert.pem'), '-passout', `pass:${password}`], { stdio: 'ignore' });
});

after(async () => {
  await fsp.rm(workDirectory, { recursive: true, force: true });
});

test('genera la liquidación de compra 1.1.0 con la clave de Frappe y el orden del XSD', () => {
  const payload = samplePayload();
  const { xml, accessKey } = generatePurchaseSettlementXML(payload, NUMERIC_CODE);
  assert.equal(accessKey, payload.infoTributaria.claveAcceso);
  assert.equal(accessKey.slice(8, 10), '03');
  assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<liquidacionCompra id="comprobante" version="1.1.0">/);
  assert.match(xml, /<codDoc>03<\/codDoc>/);
  assert.match(xml, /<razonSocial>Comercial &amp; Agrícola &lt;Andina&gt; S.A.<\/razonSocial>/);
  assert.match(xml, /<dirMatriz>Av. Amazonas N34-120<\/dirMatriz>/);
  assert.match(xml, /<descripcion>Servicio de cosecha \(jornal\)<\/descripcion>/);
  assert.match(xml, /<agenteRetencion>1<\/agenteRetencion>\s*<contribuyenteRimpe>/);
  assert.match(xml, /<cantidad>4.00<\/cantidad>/);
  assert.match(xml, /<precioUnitario>25.625<\/precioUnitario>/);
  assert.match(xml, /<cantidad>2.123456<\/cantidad>/);
  assert.match(xml, /<precioUnitario>5.8867<\/precioUnitario>/);
  assert.match(xml, /<totalSinImpuestos>112.50<\/totalSinImpuestos>/);
  assert.match(xml, /<plazo>30<\/plazo>/);
  // totalImpuesto: baseImponible, tarifa, valor. impuesto del detalle: tarifa, baseImponible, valor.
  assert.match(xml, /<totalImpuesto>\s*<codigo>2<\/codigo>\s*<codigoPorcentaje>4<\/codigoPorcentaje>\s*<baseImponible>100.00<\/baseImponible>\s*<tarifa>15<\/tarifa>\s*<valor>15.00<\/valor>/);
  assert.match(xml, /<impuesto>\s*<codigo>2<\/codigo>\s*<codigoPorcentaje>4<\/codigoPorcentaje>\s*<tarifa>15<\/tarifa>\s*<baseImponible>100.00<\/baseImponible>/);
  assert.match(xml, /<moneda>DOLAR<\/moneda>\s*<pagos>/);
  assert.doesNotMatch(xml, /reembolso|maquinaFiscal|tipoNegociable|contribuyenteEspecial/i);
  const order = ['<infoTributaria>', '<infoLiquidacionCompra>', '<detalles>', '<infoAdicional>'].map((tag) => xml.indexOf(tag));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
});

test('sin moneda se escribe DOLAR y los opcionales ausentes no se escriben', () => {
  const payload = samplePayload();
  const { moneda, dirEstablecimiento, direccionProveedor, ...info } = payload.infoLiquidacionCompra;
  payload.infoLiquidacionCompra = { ...info, pagos: [{ formaPago: '20', total: 127.5 }] };
  const { xml } = generatePurchaseSettlementXML(payload, NUMERIC_CODE);
  assert.match(xml, /<moneda>DOLAR<\/moneda>/);
  assert.doesNotMatch(xml, /dirEstablecimiento|direccionProveedor|<plazo>|unidadTiempo/);
});

test('el XML generado cumple LiquidacionCompra_V1.1.0.xsd', (t) => {
  const { xml } = generatePurchaseSettlementXML(samplePayload(), NUMERIC_CODE);
  const result = validateAgainstXsd(t, xml);
  if (!result) return;
  assert.deepEqual(result.errors, []);
  assert.equal(result.valid, true);

  // Controles negativos: el validador detecta un orden incorrecto.
  const reordered = xml.replace(/(\s*<importeTotal>[^<]*<\/importeTotal>)(\s*<moneda>[^<]*<\/moneda>)/, '$2$1');
  assert.notEqual(reordered, xml);
  assert.equal(validateAgainstXsd(t, reordered).valid, false);

  // En el impuesto del detalle la tarifa va antes de la base (al revés que en totalImpuesto).
  const swapped = xml.replace(/(<tarifa>15<\/tarifa>)(\s*<baseImponible>100.00<\/baseImponible>)(\s*<valor>15.00<\/valor>\s*<\/impuesto>)/, '$2$1$3');
  assert.notEqual(swapped, xml);
  assert.equal(validateAgainstXsd(t, swapped).valid, false);
});

test('el XML firmado cumple el XSD y pasa validateSignedInvoiceXml', async (t) => {
  const { xml, accessKey } = generatePurchaseSettlementXML(samplePayload(), NUMERIC_CODE);
  const signed = await signXML(xml, p12Path, password);
  const validated = validateSignedInvoiceXml(signed, 'test');
  assert.deepEqual(validated, { accessKey, environment: 'test' });

  const result = validateAgainstXsd(t, signed);
  if (!result) return;
  assert.deepEqual(result.errors, []);
  assert.equal(result.valid, true);
});

test('validateSignedInvoiceXml rechaza una liquidación con codDoc, bloques o detalles incorrectos', async () => {
  const { xml } = generatePurchaseSettlementXML(samplePayload(), NUMERIC_CODE);
  const signed = await signXML(xml, p12Path, password);
  const isValidationError = (pattern) => (error) => error instanceof SriXmlValidationError && pattern.test(error.message);

  assert.throws(() => validateSignedInvoiceXml(signed.replace('<codDoc>03</codDoc>', '<codDoc>01</codDoc>'), 'test'),
    isValidationError(/liquidación de compra/));
  assert.throws(() => validateSignedInvoiceXml(signed.replace(/<identificacionProveedor>[^<]*<\/identificacionProveedor>/, ''), 'test'),
    isValidationError(/incompleta/));
  assert.throws(() => validateSignedInvoiceXml(signed.replace(/<detalles>[\s\S]*<\/detalles>/, '<detalles></detalles>'), 'test'),
    isValidationError(/al menos un detalle/));
  assert.throws(() => validateSignedInvoiceXml(signed.replace(/<pagos>[\s\S]*<\/pagos>/, ''), 'test'),
    isValidationError(/formas de pago/));
  assert.throws(() => validateSignedInvoiceXml(signed.replace(/<descripcion>Papa chola<\/descripcion>/, ''), 'test'),
    isValidationError(/detalle de la liquidación/));
  assert.throws(() => validateSignedInvoiceXml(signed, 'prod'), /ambiente/);
});

test('el generador rechaza clave distinta, codDoc ajeno, impuestos distintos de IVA y decimales fuera del XSD', () => {
  const wrongKey = samplePayload();
  wrongKey.infoTributaria = { ...wrongKey.infoTributaria, claveAcceso: '1'.repeat(49) };
  assert.throws(() => generatePurchaseSettlementXML(wrongKey, NUMERIC_CODE), /claveAcceso/);

  const wrongDoc = samplePayload();
  wrongDoc.infoTributaria = { ...wrongDoc.infoTributaria, codDoc: '07' };
  assert.throws(() => generatePurchaseSettlementXML(wrongDoc, NUMERIC_CODE), /codDoc/);

  const ice = samplePayload();
  ice.detalles = [{ ...ice.detalles[0], impuestos: [{ codigo: '3', codigoPorcentaje: '3011', tarifa: 15, baseImponible: 100, valor: 15 }] }];
  assert.throws(() => generatePurchaseSettlementXML(ice, NUMERIC_CODE), /impuestos\[0\]\.codigo/);

  const wideRate = samplePayload();
  wideRate.detalles = [{ ...wideRate.detalles[0], impuestos: [{ codigo: '2', codigoPorcentaje: '4', tarifa: 115.25, baseImponible: 100, valor: 15 }] }];
  assert.throws(() => generatePurchaseSettlementXML(wideRate, NUMERIC_CODE), /tarifa/);

  const noLines = samplePayload({ detalles: [] });
  assert.throws(() => generatePurchaseSettlementXML(noLines, NUMERIC_CODE), /detalles/);

  const sevenDecimals = samplePayload();
  sevenDecimals.detalles = [{ ...sevenDecimals.detalles[0], cantidad: 1.1234567 }];
  assert.match(generatePurchaseSettlementXML(sevenDecimals, NUMERIC_CODE).xml, /<cantidad>1.123457<\/cantidad>/);
});

test('la retención sigue generando su clave con codDoc 07 (helpers compartidos)', () => {
  const claveAcceso = expectedAccessKey({
    fecha: '10/11/2026', codDoc: '07', ruc: '1792146739001', ambiente: '1', serie: '002001',
    secuencial: '000000123', numericCode: '12345678', tipoEmision: '1'
  });
  const { accessKey } = generateWithholdingXML({
    infoTributaria: { ambiente: '1', tipoEmision: '1', razonSocial: 'X', ruc: '1792146739001', claveAcceso,
      estab: '002', ptoEmi: '001', secuencial: '000000123', dirMatriz: 'Y' },
    infoCompRetencion: { fechaEmision: '10/11/2026', tipoIdentificacionSujetoRetenido: '04', parteRel: 'NO',
      razonSocialSujetoRetenido: 'Z', identificacionSujetoRetenido: '1713328506001', periodoFiscal: '11/2026' },
    docsSustento: [{ codSustento: '01', codDocSustento: '01', numDocSustento: '001001000000456',
      fechaEmisionDocSustento: '08/11/2026', pagoLocExt: '01', totalSinImpuestos: 100, importeTotal: 115,
      impuestosDocSustento: [{ codImpuestoDocSustento: '2', codigoPorcentaje: '4', baseImponible: 100, tarifa: 15, valorImpuesto: 15 }],
      retenciones: [{ codigo: '1', codigoRetencion: '312', baseImponible: 100, porcentajeRetener: 1.75, valorRetenido: 1.75 }],
      pagos: [{ formaPago: '20', total: 115 }] }]
  }, '12345678');
  assert.equal(accessKey, claveAcceso);
});

test('purchaseSettlementSchema acepta el contrato y rechaza payloads incompletos', () => {
  assert.equal(purchaseSettlementSchema.safeParse(samplePayload()).success, true);

  const missingBlock = samplePayload();
  delete missingBlock.infoLiquidacionCompra;
  assert.equal(purchaseSettlementSchema.safeParse(missingBlock).success, false);

  assert.equal(purchaseSettlementSchema.safeParse(samplePayload({ detalles: [] })).success, false);

  const badId = samplePayload();
  badId.infoLiquidacionCompra = { ...badId.infoLiquidacionCompra, tipoIdentificacionProveedor: '09' };
  const badIdResult = purchaseSettlementSchema.safeParse(badId);
  assert.equal(badIdResult.success, false);
  assert.match(JSON.stringify(badIdResult.error.errors), /tipoIdentificacionProveedor/);

  const stringAmount = samplePayload();
  stringAmount.infoLiquidacionCompra = { ...stringAmount.infoLiquidacionCompra, importeTotal: '127.50' };
  assert.equal(purchaseSettlementSchema.safeParse(stringAmount).success, false);

  const noPayments = samplePayload();
  noPayments.infoLiquidacionCompra = { ...noPayments.infoLiquidacionCompra, pagos: [] };
  assert.equal(purchaseSettlementSchema.safeParse(noPayments).success, false);

  const ice = samplePayload();
  ice.infoLiquidacionCompra = {
    ...ice.infoLiquidacionCompra,
    totalConImpuestos: [{ codigo: '3', codigoPorcentaje: '3011', baseImponible: 100, valor: 15 }]
  };
  assert.equal(purchaseSettlementSchema.safeParse(ice).success, false);

  const wrongDoc = samplePayload();
  wrongDoc.infoTributaria = { ...wrongDoc.infoTributaria, codDoc: '01' };
  assert.equal(purchaseSettlementSchema.safeParse(wrongDoc).success, false);

  assert.equal(purchaseSettlementSchema.safeParse(samplePayload({ version: '1.0.0' })).success, false);
});

test('POST /api/v1/purchase-settlements/emit devuelve 400 con payload inválido (sin llamar al SRI)', async () => {
  const http = require('node:http');
  const { app } = require('../dist/server');
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const body = samplePayload();
    delete body.detalles;
    const result = await new Promise((resolve, reject) => {
      const request = http.request({ hostname: '127.0.0.1', port: server.address().port, path: '/api/v1/purchase-settlements/emit',
        method: 'POST', headers: { 'content-type': 'application/json' } }, (response) => {
        let data = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => { data += chunk; });
        response.on('end', () => resolve({ statusCode: response.statusCode, body: JSON.parse(data) }));
      });
      request.on('error', reject);
      request.end(JSON.stringify(body));
    });
    assert.equal(result.statusCode, 400);
    assert.equal(result.body.code, 'VALIDATION_ERROR');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
