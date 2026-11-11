/**
 * Generador del XML del Comprobante de Retención electrónico (codDoc 07), versión 2.0.0.
 *
 * La librería open-factura-ec no tiene generador para retenciones, así que se construye aquí.
 * El orden y la opcionalidad de los elementos siguen ComprobanteRetencion_V2.0.0.xsd del SRI
 * (Anexo 10 de la ficha técnica offline). La firma, la recepción y la autorización usan el mismo
 * flujo que el resto de comprobantes (emit.ts / sri.ts).
 */
import type {
  WithholdingDocument,
  WithholdingInfoCompRetencion,
  WithholdingInfoTributaria,
  WithholdingSupportDocument
} from './types';

export const WITHHOLDING_VERSION = '2.0.0';
export const WITHHOLDING_DOC_CODE = '07';
const MAX_ADDITIONAL_FIELDS = 15;

export type Node = { name: string; attrs?: Record<string, string>; text?: string; children?: Node[] };

// ----------------------------------------------------------------------------- utilidades

function invalid(message: string): never {
  throw new Error(message);
}

/** Quita caracteres no válidos en XML 1.0 y saltos de línea (el XSD exige [^\n]*). */
export function cleanText(value: unknown): string {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
}

export function escapeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function escapeAttr(value: string): string {
  return escapeText(value).replace(/"/g, '&quot;');
}

function required(value: unknown, field: string): string {
  const text = cleanText(value);
  if (!text) invalid(`${field} es obligatorio en el comprobante de retención.`);
  return text;
}

function matching(value: unknown, pattern: RegExp, field: string, format: string): string {
  const text = required(value, field);
  if (!pattern.test(text)) invalid(`${field} debe tener el formato ${format}.`);
  return text;
}

function padded(value: unknown, length: number, field: string): string {
  const text = required(value, field).padStart(length, '0');
  if (!new RegExp(`^\\d{${length}}$`).test(text)) invalid(`${field} debe contener ${length} dígitos numéricos.`);
  return text;
}

/** Acepta dd/mm/aaaa o aaaa-mm-dd y devuelve dd/mm/aaaa. */
function date(value: unknown, field: string): string {
  const text = required(value, field);
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const normalized = iso ? `${iso[3]}/${iso[2]}/${iso[1]}` : text;
  if (!/^(0[1-9]|[12][0-9]|3[01])\/(0[1-9]|1[012])\/20[0-9]{2}$/.test(normalized)) {
    invalid(`${field} debe tener el formato dd/mm/aaaa.`);
  }
  return normalized;
}

export function finiteNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) invalid(`${field} debe ser un número.`);
  return value;
}

export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** Valor monetario con 2 decimales (XSD: totalDigits 14, fractionDigits 2). */
export function money(value: unknown, field: string, allowNegative = false): string {
  const number = round2(finiteNumber(value, field));
  if (!allowNegative && number < 0) invalid(`${field} no puede ser negativo.`);
  const text = number.toFixed(2);
  if (text.replace(/[-.]/g, '').replace(/^0+(?=\d)/, '').length > 14) invalid(`${field} excede 14 dígitos.`);
  return text;
}

/**
 * Porcentaje/tarifa (XSD: decimal, totalDigits 3, fractionDigits 2, >= 0).
 * Se escribe sin ceros finales (30, 1.75, 0.2), como en los ejemplos de la ficha técnica,
 * para que cumpla el límite de 3 dígitos tanto en el valor como en el texto.
 */
function rate(value: unknown, field: string): string {
  const number = round2(finiteNumber(value, field));
  if (number < 0) invalid(`${field} no puede ser negativo.`);
  const text = String(Number(number.toFixed(2)));
  const digits = text.replace('.', '').replace(/^0+(?=\d)/, '');
  if (digits.length > 3) invalid(`${field} admite como máximo 3 dígitos (por ejemplo 1.75, 30 o 100).`);
  return text;
}

export function el(name: string, text: string): Node {
  return { name, text };
}

export function optional(nodes: Node[], name: string, value: unknown, transform: (v: unknown) => string = cleanText): void {
  if (value === undefined || value === null || cleanText(value) === '') return;
  nodes.push(el(name, transform(value)));
}

export function render(node: Node, depth = 0): string {
  const indent = '  '.repeat(depth);
  const attrs = Object.entries(node.attrs || {})
    .map(([key, value]) => ` ${key}="${escapeAttr(value)}"`)
    .join('');
  if (node.children) {
    const inner = node.children.map((child) => render(child, depth + 1)).join('\n');
    return `${indent}<${node.name}${attrs}>\n${inner}\n${indent}</${node.name}>`;
  }
  return `${indent}<${node.name}${attrs}>${escapeText(node.text ?? '')}</${node.name}>`;
}

// ----------------------------------------------------------------------------- clave de acceso

function modulo11(digits48: string): number {
  const weights = [7, 6, 5, 4, 3, 2];
  let sum = 0;
  for (let i = 0; i < 48; i++) sum += Number(digits48[i]) * weights[i % 6];
  const check = 11 - (sum % 11);
  return check === 11 ? 0 : check === 10 ? 1 : check;
}

/**
 * Clave de acceso de 49 dígitos (fecha, codDoc, RUC, ambiente, serie, secuencial, código numérico,
 * tipo de emisión y dígito verificador módulo 11). Misma construcción que open-factura-ec usa para
 * el resto de comprobantes; la comparten la retención y la liquidación de compra.
 */
export function buildAccessKey(codDoc: string, params: {
  fechaEmision: string;
  ruc: string;
  ambiente: string;
  estab: string;
  ptoEmi: string;
  secuencial: string;
  numericCode: string;
  tipoEmision: string;
}): string {
  const [day, month, year] = params.fechaEmision.split('/');
  const base = [
    `${day}${month}${year}`,
    codDoc,
    params.ruc,
    params.ambiente,
    `${params.estab}${params.ptoEmi}`,
    params.secuencial,
    params.numericCode,
    params.tipoEmision
  ].join('');
  if (!/^\d{48}$/.test(base)) invalid('No se pudo construir la clave de acceso: se esperaban 48 dígitos.');
  return `${base}${modulo11(base)}`;
}

/** Misma construcción que open-factura-ec usa para el resto de comprobantes. */
export function buildWithholdingAccessKey(params: Parameters<typeof buildAccessKey>[1]): string {
  return buildAccessKey(WITHHOLDING_DOC_CODE, params);
}

// ----------------------------------------------------------------------------- bloques

function infoTributariaNode(info: WithholdingInfoTributaria, accessKey: string, parts: {
  ambiente: string; tipoEmision: string; ruc: string; estab: string; ptoEmi: string; secuencial: string;
}): Node {
  const children: Node[] = [
    el('ambiente', parts.ambiente),
    el('tipoEmision', parts.tipoEmision),
    el('razonSocial', required(info.razonSocial, 'razonSocial'))
  ];
  optional(children, 'nombreComercial', info.nombreComercial);
  children.push(
    el('ruc', parts.ruc),
    el('claveAcceso', accessKey),
    el('codDoc', WITHHOLDING_DOC_CODE),
    el('estab', parts.estab),
    el('ptoEmi', parts.ptoEmi),
    el('secuencial', parts.secuencial),
    el('dirMatriz', required(info.dirMatriz, 'dirMatriz'))
  );
  optional(children, 'agenteRetencion', info.agenteRetencion,
    (v) => matching(v, /^\d{1,8}$/, 'agenteRetencion', 'numérico de hasta 8 dígitos'));
  optional(children, 'contribuyenteRimpe', info.contribuyenteRimpe);
  return { name: 'infoTributaria', children };
}

function infoCompRetencionNode(info: WithholdingInfoCompRetencion, fechaEmision: string): Node {
  const children: Node[] = [el('fechaEmision', fechaEmision)];
  optional(children, 'dirEstablecimiento', info.dirEstablecimiento);
  optional(children, 'contribuyenteEspecial', info.contribuyenteEspecial);
  optional(children, 'obligadoContabilidad', info.obligadoContabilidad,
    (v) => matching(v, /^(SI|NO)$/, 'obligadoContabilidad', 'SI o NO'));
  children.push(el('tipoIdentificacionSujetoRetenido', matching(
    info.tipoIdentificacionSujetoRetenido, /^0[4-8]$/, 'tipoIdentificacionSujetoRetenido', '04 a 08')));
  optional(children, 'tipoSujetoRetenido', info.tipoSujetoRetenido,
    (v) => matching(v, /^0[12]$/, 'tipoSujetoRetenido', '01 o 02'));
  children.push(
    el('parteRel', matching(info.parteRel, /^(SI|NO)$/, 'parteRel', 'SI o NO')),
    el('razonSocialSujetoRetenido', required(info.razonSocialSujetoRetenido, 'razonSocialSujetoRetenido')),
    el('identificacionSujetoRetenido', required(info.identificacionSujetoRetenido, 'identificacionSujetoRetenido')),
    el('periodoFiscal', matching(info.periodoFiscal, /^(0[1-9]|1[012])\/20\d{2}$/, 'periodoFiscal', 'mm/aaaa'))
  );
  return { name: 'infoCompRetencion', children };
}

function docSustentoNode(doc: WithholdingSupportDocument, index: number): Node {
  const prefix = `docsSustento[${index}]`;
  const numDocSustento = required(doc.numDocSustento, `${prefix}.numDocSustento`).replace(/-/g, '');
  if (!/^\d{15}$/.test(numDocSustento)) invalid(`${prefix}.numDocSustento debe tener 15 dígitos (estab, punto y secuencial).`);

  const children: Node[] = [
    el('codSustento', matching(doc.codSustento, /^\d{2}$/, `${prefix}.codSustento`, '2 dígitos')),
    el('codDocSustento', matching(doc.codDocSustento, /^\d{1,3}$/, `${prefix}.codDocSustento`, '1 a 3 dígitos')),
    el('numDocSustento', numDocSustento),
    el('fechaEmisionDocSustento', date(doc.fechaEmisionDocSustento, `${prefix}.fechaEmisionDocSustento`))
  ];
  optional(children, 'fechaRegistroContable', doc.fechaRegistroContable,
    (v) => date(v, `${prefix}.fechaRegistroContable`));
  optional(children, 'numAutDocSustento', doc.numAutDocSustento,
    (v) => matching(v, /^\d{10,49}$/, `${prefix}.numAutDocSustento`, '10 a 49 dígitos'));
  children.push(el('pagoLocExt', matching(doc.pagoLocExt, /^0[12]$/, `${prefix}.pagoLocExt`, '01 o 02')));
  // tipoRegi, paisEfecPago, aplicConvDobTrib, pagExtSujRetNorLeg, pagoRegFis (pago al exterior) y los
  // totales de reembolso no forman parte del contrato actual: solo se emiten retenciones locales (01).
  if (cleanText(doc.pagoLocExt) !== '01') invalid(`${prefix}.pagoLocExt: solo se admiten pagos locales (01).`);
  children.push(
    el('totalSinImpuestos', money(doc.totalSinImpuestos, `${prefix}.totalSinImpuestos`, true)),
    el('importeTotal', money(doc.importeTotal, `${prefix}.importeTotal`))
  );

  if (!Array.isArray(doc.impuestosDocSustento) || !doc.impuestosDocSustento.length) {
    invalid(`${prefix}.impuestosDocSustento debe tener al menos un impuesto.`);
  }
  children.push({
    name: 'impuestosDocSustento',
    children: doc.impuestosDocSustento.map((tax, taxIndex) => {
      const p = `${prefix}.impuestosDocSustento[${taxIndex}]`;
      return {
        name: 'impuestoDocSustento',
        children: [
          el('codImpuestoDocSustento', matching(tax.codImpuestoDocSustento, /^[235]$/, `${p}.codImpuestoDocSustento`, '2, 3 o 5')),
          el('codigoPorcentaje', matching(tax.codigoPorcentaje, /^\d{1,4}$/, `${p}.codigoPorcentaje`, '1 a 4 dígitos')),
          el('baseImponible', money(tax.baseImponible, `${p}.baseImponible`)),
          el('tarifa', rate(tax.tarifa, `${p}.tarifa`)),
          el('valorImpuesto', money(tax.valorImpuesto, `${p}.valorImpuesto`))
        ]
      };
    })
  });

  if (!Array.isArray(doc.retenciones) || !doc.retenciones.length) {
    invalid(`${prefix}.retenciones debe tener al menos una retención.`);
  }
  children.push({
    name: 'retenciones',
    children: doc.retenciones.map((line, lineIndex) => {
      const p = `${prefix}.retenciones[${lineIndex}]`;
      return {
        name: 'retencion',
        children: [
          el('codigo', matching(line.codigo, /^[126]$/, `${p}.codigo`, '1 (renta), 2 (IVA) o 6 (ISD)')),
          el('codigoRetencion', matching(line.codigoRetencion, /^[0-9A-Za-z]{1,5}$/, `${p}.codigoRetencion`, '1 a 5 caracteres')),
          el('baseImponible', money(line.baseImponible, `${p}.baseImponible`)),
          el('porcentajeRetener', rate(line.porcentajeRetener, `${p}.porcentajeRetener`)),
          el('valorRetenido', money(line.valorRetenido, `${p}.valorRetenido`))
        ]
      };
    })
  });

  if (!Array.isArray(doc.pagos) || !doc.pagos.length) invalid(`${prefix}.pagos debe tener al menos una forma de pago.`);
  children.push({
    name: 'pagos',
    children: doc.pagos.map((payment, paymentIndex) => {
      const p = `${prefix}.pagos[${paymentIndex}]`;
      return {
        name: 'pago',
        children: [
          el('formaPago', matching(payment.formaPago, /^(0[1-9]|1[0-9]|2[01])$/, `${p}.formaPago`, '01 a 21')),
          el('total', money(payment.total, `${p}.total`))
        ]
      };
    })
  });

  return { name: 'docSustento', children };
}

// ----------------------------------------------------------------------------- generador

export function generateWithholdingXML(document: WithholdingDocument, numericCode: string): { xml: string; accessKey: string } {
  if (!/^\d{8}$/.test(numericCode || '')) invalid('El código numérico debe ser un string de 8 dígitos numéricos.');
  if (!document?.infoTributaria || !document.infoCompRetencion || !Array.isArray(document.docsSustento) || !document.docsSustento.length) {
    invalid('Faltan bloques obligatorios: infoTributaria, infoCompRetencion o docsSustento.');
  }
  if (document.version && document.version !== WITHHOLDING_VERSION) {
    invalid(`Versión de comprobante de retención no soportada: ${document.version}. Use ${WITHHOLDING_VERSION}.`);
  }
  const info = document.infoTributaria;
  if (info.codDoc !== undefined && cleanText(info.codDoc) !== WITHHOLDING_DOC_CODE) {
    invalid('infoTributaria.codDoc debe ser 07 en un comprobante de retención.');
  }

  const parts = {
    ambiente: matching(info.ambiente, /^[12]$/, 'ambiente', '1 o 2'),
    tipoEmision: matching(info.tipoEmision, /^[12]$/, 'tipoEmision', '1'),
    ruc: matching(info.ruc, /^\d{10}001$/, 'ruc', '13 dígitos terminados en 001'),
    estab: padded(info.estab, 3, 'estab'),
    ptoEmi: padded(info.ptoEmi, 3, 'ptoEmi'),
    secuencial: padded(info.secuencial, 9, 'secuencial')
  };
  const fechaEmision = date(document.infoCompRetencion.fechaEmision, 'fechaEmision');
  const accessKey = buildWithholdingAccessKey({ ...parts, fechaEmision, numericCode });

  // Frappe calcula y guarda la clave antes de llamar. Si la envía y no coincide, se rechaza
  // en vez de emitir con otra clave (la consulta de estado usaría una clave distinta).
  const suppliedKey = cleanText(info.claveAcceso);
  if (suppliedKey && suppliedKey !== accessKey) {
    invalid('La claveAcceso enviada no coincide con la calculada con los datos del comprobante y numeric_code.');
  }

  const children: Node[] = [
    infoTributariaNode(info, accessKey, parts),
    infoCompRetencionNode(document.infoCompRetencion, fechaEmision),
    { name: 'docsSustento', children: document.docsSustento.map((doc, index) => docSustentoNode(doc, index)) }
  ];

  const fields = document.infoAdicional?.campos || [];
  if (fields.length > MAX_ADDITIONAL_FIELDS) invalid(`infoAdicional admite como máximo ${MAX_ADDITIONAL_FIELDS} campos.`);
  const additional = fields
    .map((field) => ({ nombre: cleanText(field?.nombre), valor: cleanText(field?.valor) }))
    .filter((field) => field.nombre && field.valor);
  if (additional.length) {
    children.push({
      name: 'infoAdicional',
      children: additional.map((field) => ({ name: 'campoAdicional', attrs: { nombre: field.nombre }, text: field.valor }))
    });
  }

  const root: Node = {
    name: 'comprobanteRetencion',
    attrs: { id: 'comprobante', version: WITHHOLDING_VERSION },
    children
  };
  return { xml: `<?xml version="1.0" encoding="UTF-8"?>\n${render(root)}\n`, accessKey };
}
