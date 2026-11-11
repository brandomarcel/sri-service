/**
 * Generador del XML de la Liquidación de compra de bienes y prestación de servicios (codDoc 03),
 * versión 1.1.0.
 *
 * El orden y la opcionalidad de los elementos siguen LiquidacionCompra_V1.1.0.xsd del SRI (Anexo 17
 * de la ficha técnica offline). Reutiliza las utilidades de texto, montos, render y clave de acceso
 * del generador de retenciones. La firma, la recepción y la autorización usan el mismo flujo que el
 * resto de comprobantes (emit.ts / sri.ts).
 *
 * Fuera del contrato (no se escriben): reembolsos (codDocReembolso y totales), tipoNegociable,
 * maquinaFiscal, descuentoAdicional, precioSinSubsidio y detallesAdicionales.
 */
import type {
  PurchaseSettlementDocument,
  PurchaseSettlementInfo,
  PurchaseSettlementInfoTributaria,
  PurchaseSettlementLine
} from './types';
import {
  buildAccessKey,
  cleanText,
  el,
  finiteNumber,
  money,
  optional,
  render,
  round2,
  type Node
} from './withholding';

export const PURCHASE_SETTLEMENT_VERSION = '1.1.0';
export const PURCHASE_SETTLEMENT_DOC_CODE = '03';
const DOCUMENT_LABEL = 'la liquidación de compra';
const MAX_ADDITIONAL_FIELDS = 15;
const DEFAULT_CURRENCY = 'DOLAR';

// ----------------------------------------------------------------------------- utilidades

function invalid(message: string): never {
  throw new Error(message);
}

function required(value: unknown, field: string, maxLength?: number): string {
  const text = cleanText(value);
  if (!text) invalid(`${field} es obligatorio en ${DOCUMENT_LABEL}.`);
  if (maxLength && text.length > maxLength) invalid(`${field} admite como máximo ${maxLength} caracteres.`);
  return text;
}

function limited(maxLength: number, field: string): (value: unknown) => string {
  return (value) => required(value, field, maxLength);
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

function significantDigits(text: string): number {
  return text.replace(/[-.]/g, '').replace(/^0+(?=\d)/, '').length;
}

/**
 * cantidad y precioUnitario (XSD: decimal, totalDigits 18, fractionDigits 6, >= 0).
 * Se redondea a 6 decimales y se escribe con al menos 2 (1 → 1.00, 2.5 → 2.50, 1.123456 → 1.123456),
 * como permite la versión 1.1.0 ("de 2 a 6 decimales").
 */
function decimal6(value: unknown, field: string): string {
  const number = Math.round((finiteNumber(value, field) + Number.EPSILON) * 1e6) / 1e6;
  if (number < 0) invalid(`${field} no puede ser negativo.`);
  const text = number.toFixed(6).replace(/(\.\d\d\d*?)0+$/, '$1');
  if (significantDigits(text) > 18) invalid(`${field} excede 18 dígitos.`);
  return text;
}

/**
 * Tarifa (XSD: decimal, totalDigits 4, fractionDigits 2, >= 0). Se escribe sin ceros finales
 * (15, 12, 0, 5), como en los ejemplos de la ficha técnica.
 */
function tarifa(value: unknown, field: string): string {
  const number = round2(finiteNumber(value, field));
  if (number < 0) invalid(`${field} no puede ser negativo.`);
  const text = String(Number(number.toFixed(2)));
  if (significantDigits(text) > 4) invalid(`${field} admite como máximo 4 dígitos (por ejemplo 15, 12 o 5).`);
  return text;
}

/** plazo (XSD: decimal, totalDigits 14, fractionDigits 2, >= 0). Sin ceros finales: 30, 7.5. */
function plazo(value: unknown, field: string): string {
  const number = round2(finiteNumber(value, field));
  if (number < 0) invalid(`${field} no puede ser negativo.`);
  const text = String(Number(number.toFixed(2)));
  if (significantDigits(text) > 14) invalid(`${field} excede 14 dígitos.`);
  return text;
}

function nonEmptyArray<T>(value: T[] | undefined, field: string, what: string): T[] {
  if (!Array.isArray(value) || !value.length) invalid(`${field} debe tener al menos ${what}.`);
  return value;
}

// ----------------------------------------------------------------------------- bloques

function infoTributariaNode(info: PurchaseSettlementInfoTributaria, accessKey: string, parts: {
  ambiente: string; tipoEmision: string; ruc: string; estab: string; ptoEmi: string; secuencial: string;
}): Node {
  const children: Node[] = [
    el('ambiente', parts.ambiente),
    el('tipoEmision', parts.tipoEmision),
    el('razonSocial', required(info.razonSocial, 'razonSocial', 300))
  ];
  optional(children, 'nombreComercial', info.nombreComercial, limited(300, 'nombreComercial'));
  children.push(
    el('ruc', parts.ruc),
    el('claveAcceso', accessKey),
    el('codDoc', PURCHASE_SETTLEMENT_DOC_CODE),
    el('estab', parts.estab),
    el('ptoEmi', parts.ptoEmi),
    el('secuencial', parts.secuencial),
    el('dirMatriz', required(info.dirMatriz, 'dirMatriz', 300))
  );
  optional(children, 'agenteRetencion', info.agenteRetencion,
    (v) => matching(v, /^\d{1,8}$/, 'agenteRetencion', 'numérico de hasta 8 dígitos'));
  optional(children, 'contribuyenteRimpe', info.contribuyenteRimpe);
  return { name: 'infoTributaria', children };
}

function infoLiquidacionCompraNode(info: PurchaseSettlementInfo, fechaEmision: string): Node {
  const children: Node[] = [el('fechaEmision', fechaEmision)];
  optional(children, 'dirEstablecimiento', info.dirEstablecimiento, limited(300, 'dirEstablecimiento'));
  optional(children, 'contribuyenteEspecial', info.contribuyenteEspecial,
    (v) => matching(v, /^[A-Za-z0-9]{3,13}$/, 'contribuyenteEspecial', 'alfanumérico de 3 a 13 caracteres'));
  optional(children, 'obligadoContabilidad', info.obligadoContabilidad,
    (v) => matching(v, /^(SI|NO)$/, 'obligadoContabilidad', 'SI o NO'));
  children.push(
    el('tipoIdentificacionProveedor', matching(
      info.tipoIdentificacionProveedor, /^0[4-8]$/, 'tipoIdentificacionProveedor', '04 a 08')),
    el('razonSocialProveedor', required(info.razonSocialProveedor, 'razonSocialProveedor', 300)),
    el('identificacionProveedor', required(info.identificacionProveedor, 'identificacionProveedor', 20))
  );
  optional(children, 'direccionProveedor', info.direccionProveedor, limited(300, 'direccionProveedor'));
  children.push(
    el('totalSinImpuestos', money(info.totalSinImpuestos, 'totalSinImpuestos')),
    el('totalDescuento', money(info.totalDescuento, 'totalDescuento'))
  );

  const totals = nonEmptyArray(info.totalConImpuestos, 'totalConImpuestos', 'un impuesto');
  children.push({
    name: 'totalConImpuestos',
    children: totals.map((tax, index) => {
      const p = `totalConImpuestos[${index}]`;
      // Orden del XSD: codigo, codigoPorcentaje, descuentoAdicional?, baseImponible, tarifa?, valor.
      const taxChildren: Node[] = [
        el('codigo', matching(tax.codigo, /^2$/, `${p}.codigo`, '2 (IVA)')),
        el('codigoPorcentaje', matching(tax.codigoPorcentaje, /^\d{1,4}$/, `${p}.codigoPorcentaje`, '1 a 4 dígitos')),
        el('baseImponible', money(tax.baseImponible, `${p}.baseImponible`))
      ];
      optional(taxChildren, 'tarifa', tax.tarifa, (v) => tarifa(v, `${p}.tarifa`));
      taxChildren.push(el('valor', money(tax.valor, `${p}.valor`)));
      return { name: 'totalImpuesto', children: taxChildren };
    })
  });

  children.push(el('importeTotal', money(info.importeTotal, 'importeTotal')));
  // La ficha marca moneda como obligatoria (el XSD la deja opcional): se escribe siempre, DOLAR por defecto.
  children.push(el('moneda', info.moneda === undefined || info.moneda === null || cleanText(info.moneda) === ''
    ? DEFAULT_CURRENCY
    : required(info.moneda, 'moneda', 15)));

  const payments = nonEmptyArray(info.pagos, 'pagos', 'una forma de pago');
  children.push({
    name: 'pagos',
    children: payments.map((payment, index) => {
      const p = `pagos[${index}]`;
      const paymentChildren: Node[] = [
        el('formaPago', matching(payment.formaPago, /^(0[1-9]|1[0-9]|2[01])$/, `${p}.formaPago`, '01 a 21')),
        el('total', money(payment.total, `${p}.total`))
      ];
      optional(paymentChildren, 'plazo', payment.plazo, (v) => plazo(v, `${p}.plazo`));
      optional(paymentChildren, 'unidadTiempo', payment.unidadTiempo, limited(10, `${p}.unidadTiempo`));
      return { name: 'pago', children: paymentChildren };
    })
  });

  return { name: 'infoLiquidacionCompra', children };
}

function detalleNode(line: PurchaseSettlementLine, index: number): Node {
  const p = `detalles[${index}]`;
  const children: Node[] = [];
  optional(children, 'codigoPrincipal', line.codigoPrincipal, limited(25, `${p}.codigoPrincipal`));
  optional(children, 'codigoAuxiliar', line.codigoAuxiliar, limited(25, `${p}.codigoAuxiliar`));
  children.push(el('descripcion', required(line.descripcion, `${p}.descripcion`, 300)));
  optional(children, 'unidadMedida', line.unidadMedida, limited(50, `${p}.unidadMedida`));
  children.push(
    el('cantidad', decimal6(line.cantidad, `${p}.cantidad`)),
    el('precioUnitario', decimal6(line.precioUnitario, `${p}.precioUnitario`)),
    el('descuento', money(line.descuento, `${p}.descuento`)),
    el('precioTotalSinImpuesto', money(line.precioTotalSinImpuesto, `${p}.precioTotalSinImpuesto`))
  );

  const taxes = nonEmptyArray(line.impuestos, `${p}.impuestos`, 'un impuesto');
  children.push({
    name: 'impuestos',
    children: taxes.map((tax, taxIndex) => {
      const t = `${p}.impuestos[${taxIndex}]`;
      // Orden del XSD (tipo impuesto): codigo, codigoPorcentaje, tarifa, baseImponible, valor.
      return {
        name: 'impuesto',
        children: [
          el('codigo', matching(tax.codigo, /^2$/, `${t}.codigo`, '2 (IVA)')),
          el('codigoPorcentaje', matching(tax.codigoPorcentaje, /^\d{1,4}$/, `${t}.codigoPorcentaje`, '1 a 4 dígitos')),
          el('tarifa', tarifa(tax.tarifa, `${t}.tarifa`)),
          el('baseImponible', money(tax.baseImponible, `${t}.baseImponible`)),
          el('valor', money(tax.valor, `${t}.valor`))
        ]
      };
    })
  });

  return { name: 'detalle', children };
}

// ----------------------------------------------------------------------------- generador

export function buildPurchaseSettlementAccessKey(params: Parameters<typeof buildAccessKey>[1]): string {
  return buildAccessKey(PURCHASE_SETTLEMENT_DOC_CODE, params);
}

export function generatePurchaseSettlementXML(
  document: PurchaseSettlementDocument,
  numericCode: string
): { xml: string; accessKey: string } {
  if (!/^\d{8}$/.test(numericCode || '')) invalid('El código numérico debe ser un string de 8 dígitos numéricos.');
  if (!document?.infoTributaria || !document.infoLiquidacionCompra || !Array.isArray(document.detalles) || !document.detalles.length) {
    invalid('Faltan bloques obligatorios: infoTributaria, infoLiquidacionCompra o detalles.');
  }
  if (document.version && document.version !== PURCHASE_SETTLEMENT_VERSION) {
    invalid(`Versión de liquidación de compra no soportada: ${document.version}. Use ${PURCHASE_SETTLEMENT_VERSION}.`);
  }
  const info = document.infoTributaria;
  if (info.codDoc !== undefined && cleanText(info.codDoc) !== PURCHASE_SETTLEMENT_DOC_CODE) {
    invalid('infoTributaria.codDoc debe ser 03 en una liquidación de compra.');
  }

  const parts = {
    ambiente: matching(info.ambiente, /^[12]$/, 'ambiente', '1 o 2'),
    tipoEmision: matching(info.tipoEmision, /^[12]$/, 'tipoEmision', '1'),
    ruc: matching(info.ruc, /^\d{10}001$/, 'ruc', '13 dígitos terminados en 001'),
    estab: padded(info.estab, 3, 'estab'),
    ptoEmi: padded(info.ptoEmi, 3, 'ptoEmi'),
    secuencial: padded(info.secuencial, 9, 'secuencial')
  };
  const fechaEmision = date(document.infoLiquidacionCompra.fechaEmision, 'fechaEmision');
  const accessKey = buildPurchaseSettlementAccessKey({ ...parts, fechaEmision, numericCode });

  // Frappe calcula y guarda la clave antes de llamar. Si la envía y no coincide, se rechaza
  // en vez de emitir con otra clave (la consulta de estado usaría una clave distinta).
  const suppliedKey = cleanText(info.claveAcceso);
  if (suppliedKey && suppliedKey !== accessKey) {
    invalid('La claveAcceso enviada no coincide con la calculada con los datos del comprobante y numeric_code.');
  }

  const children: Node[] = [
    infoTributariaNode(info, accessKey, parts),
    infoLiquidacionCompraNode(document.infoLiquidacionCompra, fechaEmision),
    { name: 'detalles', children: document.detalles.map((line, index) => detalleNode(line, index)) }
  ];

  const fields = document.infoAdicional?.campos || [];
  if (fields.length > MAX_ADDITIONAL_FIELDS) invalid(`infoAdicional admite como máximo ${MAX_ADDITIONAL_FIELDS} campos.`);
  const additional = fields
    .map((field, index) => ({
      nombre: cleanText(field?.nombre) && required(field.nombre, `infoAdicional.campos[${index}].nombre`, 300),
      valor: cleanText(field?.valor) && required(field.valor, `infoAdicional.campos[${index}].valor`, 300)
    }))
    .filter((field) => field.nombre && field.valor);
  if (additional.length) {
    children.push({
      name: 'infoAdicional',
      children: additional.map((field) => ({ name: 'campoAdicional', attrs: { nombre: field.nombre }, text: field.valor }))
    });
  }

  const root: Node = {
    name: 'liquidacionCompra',
    attrs: { id: 'comprobante', version: PURCHASE_SETTLEMENT_VERSION },
    children
  };
  return { xml: `<?xml version="1.0" encoding="UTF-8"?>\n${render(root)}\n`, accessKey };
}
