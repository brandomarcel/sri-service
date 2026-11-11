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
const { withholdingSchema } = require('../dist/server');
const { generateWithholdingXML } = require('../dist/withholding');
const { validateSignedInvoiceXml, SriXmlValidationError } = require('../dist/sri');
const { signXML } = require('open-factura-ec');

const XSD = path.join(__dirname, 'fixtures', 'xsd', 'ComprobanteRetencion_V2.0.0.xsd');
const XSD_HELPER = path.join(__dirname, 'helpers', 'validate-xsd.py');
const PYTHON = process.env.SRI_XSD_PYTHON || '/home/frappe/frappe-bench/env/bin/python';
const openssl = process.env.OPENSSL_BIN || (process.platform === 'win32' ? 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe' : 'openssl');
const password = 'test-password';
const NUMERIC_CODE = '12345678';

let workDirectory;
let p12Path;

function expectedAccessKey({ fecha, ruc, ambiente, serie, secuencial, numericCode, tipoEmision }) {
  const [d, m, y] = fecha.split('/');
  const base = `${d}${m}${y}07${ruc}${ambiente}${serie}${secuencial}${numericCode}${tipoEmision}`;
  const weights = [7, 6, 5, 4, 3, 2];
  let sum = 0;
  for (let i = 0; i < 48; i++) sum += Number(base[i]) * weights[i % 6];
  const check = 11 - (sum % 11);
  return base + String(check === 11 ? 0 : check === 10 ? 1 : check);
}

function samplePayload(overrides = {}) {
  const claveAcceso = expectedAccessKey({
    fecha: '10/11/2026', ruc: '1792146739001', ambiente: '1', serie: '002001',
    secuencial: '000000123', numericCode: NUMERIC_CODE, tipoEmision: '1'
  });
  return {
    idempotency_key: 'withholding-test-0001',
    env: 'test',
    numeric_code: NUMERIC_CODE,
    version: '2.0.0',
    certificate: { p12_base64: 'ZmFrZQ==', password },
    infoTributaria: {
      ambiente: '1', tipoEmision: '1', razonSocial: 'Distribuidora & Suministros <Nacional> S.A.',
      nombreComercial: 'Distribuidora "DSN"', ruc: '1792146739001', claveAcceso, codDoc: '07',
      estab: '002', ptoEmi: '001', secuencial: '000000123', dirMatriz: 'Av. Galo Plaza Lasso\nOE1-34',
      contribuyenteRimpe: 'CONTRIBUYENTE RÉGIMEN RIMPE', agenteRetencion: '1'
    },
    infoCompRetencion: {
      fechaEmision: '10/11/2026', dirEstablecimiento: 'Rodrigo Moreno S/N', obligadoContabilidad: 'SI',
      tipoIdentificacionSujetoRetenido: '04', parteRel: 'NO',
      razonSocialSujetoRetenido: 'Juan Pablo Chávez Núñez', identificacionSujetoRetenido: '1713328506001',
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
    }],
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
  workDirectory = await fsp.mkdtemp(path.join(os.tmpdir(), 'sri-withholding-'));
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', path.join(workDirectory, 'key.pem'),
    '-out', path.join(workDirectory, 'cert.pem'), '-sha256', '-nodes', '-subj', '/CN=SRI test', '-days', '2'], { stdio: 'ignore' });
  p12Path = path.join(workDirectory, 'certificate.p12');
  execFileSync(openssl, ['pkcs12', '-export', '-out', p12Path, '-inkey', path.join(workDirectory, 'key.pem'),
    '-in', path.join(workDirectory, 'cert.pem'), '-passout', `pass:${password}`], { stdio: 'ignore' });
});

after(async () => {
  await fsp.rm(workDirectory, { recursive: true, force: true });
});

test('genera la retención 2.0.0 con la clave de Frappe y el orden del XSD', () => {
  const payload = samplePayload();
  const { xml, accessKey } = generateWithholdingXML(payload, NUMERIC_CODE);
  assert.equal(accessKey, payload.infoTributaria.claveAcceso);
  assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<comprobanteRetencion id="comprobante" version="2.0.0">/);
  assert.match(xml, /<codDoc>07<\/codDoc>/);
  assert.match(xml, /<razonSocial>Distribuidora &amp; Suministros &lt;Nacional&gt; S.A.<\/razonSocial>/);
  assert.match(xml, /<dirMatriz>Av. Galo Plaza Lasso OE1-34<\/dirMatriz>/);
  assert.match(xml, /<agenteRetencion>1<\/agenteRetencion>\s*<contribuyenteRimpe>/);
  assert.match(xml, /<porcentajeRetener>1.75<\/porcentajeRetener>/);
  assert.match(xml, /<porcentajeRetener>30<\/porcentajeRetener>/);
  assert.match(xml, /<valorRetenido>4.50<\/valorRetenido>/);
  assert.match(xml, /<tarifa>15<\/tarifa>/);
  assert.match(xml, /<importeTotal>115.00<\/importeTotal>/);
  assert.doesNotMatch(xml, /tipoSujetoRetenido|contribuyenteEspecial|maquinaFiscal/);
  const order = ['<infoTributaria>', '<infoCompRetencion>', '<docsSustento>', '<infoAdicional>'].map((tag) => xml.indexOf(tag));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
});

test('el XML generado cumple ComprobanteRetencion_V2.0.0.xsd', (t) => {
  const { xml } = generateWithholdingXML(samplePayload(), NUMERIC_CODE);
  const result = validateAgainstXsd(t, xml);
  if (!result) return;
  assert.deepEqual(result.errors, []);
  assert.equal(result.valid, true);

  // Control negativo: el validador detecta un orden incorrecto (pagos antes de retenciones).
  const reordered = xml.replace(/(\s*<retenciones>[\s\S]*<\/retenciones>)(\s*<pagos>[\s\S]*<\/pagos>)/, '$2$1');
  assert.notEqual(reordered, xml);
  assert.equal(validateAgainstXsd(t, reordered).valid, false);
});

test('el XML firmado cumple el XSD y pasa validateSignedInvoiceXml', async (t) => {
  const { xml, accessKey } = generateWithholdingXML(samplePayload(), NUMERIC_CODE);
  const signed = await signXML(xml, p12Path, password);
  const validated = validateSignedInvoiceXml(signed, 'test');
  assert.deepEqual(validated, { accessKey, environment: 'test' });

  const result = validateAgainstXsd(t, signed);
  if (!result) return;
  assert.deepEqual(result.errors, []);
  assert.equal(result.valid, true);
});

test('validateSignedInvoiceXml rechaza una retención con codDoc o bloques incorrectos', async () => {
  const { xml } = generateWithholdingXML(samplePayload(), NUMERIC_CODE);
  const signed = await signXML(xml, p12Path, password);
  assert.throws(() => validateSignedInvoiceXml(signed.replace('<codDoc>07</codDoc>', '<codDoc>06</codDoc>'), 'test'),
    (error) => error instanceof SriXmlValidationError && /comprobante de retención/.test(error.message));
  assert.throws(() => validateSignedInvoiceXml(signed.replace(/<periodoFiscal>[^<]*<\/periodoFiscal>/, ''), 'test'),
    (error) => error instanceof SriXmlValidationError && /incompleta/.test(error.message));
  assert.throws(() => validateSignedInvoiceXml(signed, 'prod'), /ambiente/);
});

test('el generador rechaza clave de acceso distinta, pago al exterior y porcentajes fuera del XSD', () => {
  const wrongKey = samplePayload();
  wrongKey.infoTributaria = { ...wrongKey.infoTributaria, claveAcceso: '1'.repeat(49) };
  assert.throws(() => generateWithholdingXML(wrongKey, NUMERIC_CODE), /claveAcceso/);

  const foreign = samplePayload();
  foreign.docsSustento = [{ ...foreign.docsSustento[0], pagoLocExt: '02' }];
  assert.throws(() => generateWithholdingXML(foreign, NUMERIC_CODE), /pagoLocExt/);

  const tooPrecise = samplePayload();
  tooPrecise.docsSustento = [{
    ...tooPrecise.docsSustento[0],
    retenciones: [{ codigo: '1', codigoRetencion: '312', baseImponible: 100, porcentajeRetener: 12.75, valorRetenido: 12.75 }]
  }];
  assert.throws(() => generateWithholdingXML(tooPrecise, NUMERIC_CODE), /porcentajeRetener/);
});

test('withholdingSchema acepta el contrato y rechaza payloads incompletos', () => {
  assert.equal(withholdingSchema.safeParse(samplePayload()).success, true);

  const missingBlock = samplePayload();
  delete missingBlock.infoCompRetencion;
  assert.equal(withholdingSchema.safeParse(missingBlock).success, false);

  const dashed = samplePayload();
  dashed.docsSustento = [{ ...dashed.docsSustento[0], numDocSustento: '001-001-000000456' }];
  const dashedResult = withholdingSchema.safeParse(dashed);
  assert.equal(dashedResult.success, false);
  assert.match(JSON.stringify(dashedResult.error.errors), /numDocSustento/);

  const noLines = samplePayload();
  noLines.docsSustento = [{ ...noLines.docsSustento[0], retenciones: [] }];
  assert.equal(withholdingSchema.safeParse(noLines).success, false);

  const stringAmount = samplePayload();
  stringAmount.docsSustento = [{ ...stringAmount.docsSustento[0], importeTotal: '115.00' }];
  assert.equal(withholdingSchema.safeParse(stringAmount).success, false);

  assert.equal(withholdingSchema.safeParse(samplePayload({ version: '1.0.0' })).success, false);
});

test('POST /api/v1/withholdings/emit devuelve 400 con payload inválido (sin llamar al SRI)', async () => {
  const http = require('node:http');
  const { app } = require('../dist/server');
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const body = samplePayload();
    delete body.docsSustento;
    const result = await new Promise((resolve, reject) => {
      const request = http.request({ hostname: '127.0.0.1', port: server.address().port, path: '/api/v1/withholdings/emit',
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
