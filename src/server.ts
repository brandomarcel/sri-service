// 1) ENV
import * as dotenv from 'dotenv';
dotenv.config();

// Polyfills para Node (sin cambios)
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import * as xpath from 'xpath';
import { webcrypto } from 'crypto';
import { setNodeDependencies } from 'xml-core';
setNodeDependencies({
  DOMParser,
  XMLSerializer,
  xpath,
  atob: (d: string) => Buffer.from(d, 'base64').toString('binary'),
  btoa: (d: string) => Buffer.from(d, 'binary').toString('base64'),
  crypto: webcrypto as any,
});

// 3) Resto de imports
import express from 'express';
import { z } from 'zod';
import { emitirFactura, emitirFacturaDesdeXML, emitirNotaCredito, emitirNotaDebito, emitirGuiaRemision, emitirComprobanteRetencion, emitirLiquidacionCompra } from './emit';
import { autorizacion, parseAutorizacion, maskAccessKey, SriHttpRedirectError } from './sri';
import { getSriUrls } from './sri-config';

const app = express();
app.use(express.json({ limit: '10mb' }));

const certificateSchema = z.object({
  // p12_base64 es el contrato actual; p12_path queda solo para compatibilidad.
  p12_base64: z.string().optional(),
  p12_path: z.string().optional(),
  password: z.string().optional()
}).passthrough().superRefine((certificate, context) => {
  if (!certificate.p12_base64 && !certificate.p12_path) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['p12_base64'], message: 'Falta p12_base64 o p12_path.' });
  }
  if (!certificate.password) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['password'], message: 'Falta la contraseña del certificado.' });
  }
});

// --- Schema Zod para FACTURA (JSON canónico) ---
export const invoiceSchema = z.object({
  idempotency_key: z.string().min(6).optional(),
  trace_id: z.string().max(128).optional(),
  env: z.enum(['test','prod']).optional(),
  numeric_code: z.string().regex(/^\d{8}$/).optional(),
  proveedor_ruc: z.string().regex(/^\d{13}$/).optional(),
  resend_same_key: z.boolean().optional(),
  version: z.string().optional().default('2.1.0'),
  certificate: certificateSchema,

  infoTributaria: z.any(),
  infoFactura: z.any(),
  detalles: z.any(),
  infoAdicional: z.any().optional()
});

// --- Schema para el formato legacy ---
export const legacySchema = z.object({
  idempotency_key: z.string().min(6),
  trace_id: z.string().max(128).optional(),
  env: z.enum(['test','prod']),
  numeric_code: z.string().regex(/^\d{8}$/).optional(),
  company: z.object({
    id: z.string().optional(),
    ruc: z.string().regex(/^\d{13}$/),
    estab: z.string().regex(/^\d{3}$/),
    ptoEmi: z.string().regex(/^\d{3}$/),
    secuencial: z.string().regex(/^\d{9}$/),
    razonSocial: z.string().min(1),
    nombreComercial: z.string().optional(),
    dirMatriz: z.string().min(1),
    dirEstablecimiento: z.string().min(1),
    contribuyenteRimpe: z.string().optional(),
    obligadoContabilidad: z.string().optional(),
  }),
  certificate: certificateSchema,
  invoice: z.object({
    issueDate: z.string(),
    buyer: z.object({
      idType: z.string(),
      id: z.string(),
      name: z.string(),
      address: z.string().optional(),
      email: z.string().email().optional()
    }),
    totals: z.object({
      subtotal_0: z.number(),
      total_discount: z.number(),
      total: z.number(),
      payments: z.array(z.object({ code: z.string(), amount: z.number() })).min(1)
    }).passthrough(),
    items: z.array(z.object({
      code: z.string(),
      description: z.string(),
      qty: z.number().positive(),
      unit_price: z.number().nonnegative(),
      discount: z.number().optional(),
      taxes: z.array(z.object({
        type_code: z.string(),
        rate: z.number()
      })).optional()
    })).min(1),
    additional: z.array(z.object({
      name: z.string(),
      value: z.string()
    })).optional()
  })
});

// --- Transformador legacy → nuevo ---
function transformLegacyToNewFormat(legacyData: z.infer<typeof legacySchema>) {
  const { company, certificate, invoice, env, idempotency_key, trace_id, numeric_code } = legacyData;
  const [year, month, day] = invoice.issueDate.split('-');
  const fechaEmision = `${day}/${month}/${year}`;

  const detalles = invoice.items.map(item => ({
    codigoPrincipal: item.code,
    descripcion: item.description,
    cantidad: item.qty,
    precioUnitario: item.unit_price,
    descuento: item.discount || 0,
    precioTotalSinImpuesto: item.qty * item.unit_price - (item.discount || 0),
    impuestos: (item.taxes || []).map(tax => ({
      codigo: tax.type_code,
      codigoPorcentaje: tax.type_code === '2' ? '2' : '0',
      tarifa: tax.rate,
      baseImponible: item.qty * item.unit_price - (item.discount || 0),
      valor: (item.qty * item.unit_price - (item.discount || 0)) * (tax.rate / 100)
    }))
  }));

  const totalSinImpuestos = invoice.totals.subtotal_0;
  const totalDescuento = invoice.totals.total_discount;

  const totalConImpuestos: any[] = [];
  for (const [key, value] of Object.entries(invoice.totals)) {
    if (key.startsWith('subtotal_') && key !== 'subtotal_0') {
      const rate = parseInt(key.split('_')[1]);
      totalConImpuestos.push({
        codigo: '2',
        codigoPorcentaje: rate === 12 ? '2' : rate === 15 ? '4' : '0',
        baseImponible: value as number,
        valor: (value as number) * (rate / 100),
        tarifa: rate
      });
    }
  }

  const pagos = (invoice.totals.payments as any[]).map(p => ({
    formaPago: p.code,
    total: p.amount,
    plazo: '0',
    unidadTiempo: 'dias'
  }));

  return {
    idempotency_key,
    trace_id,
    env,
    numeric_code,
    version: '2.1.0',
    certificate,
    infoTributaria: {
      ambiente: env === 'prod' ? '2' : '1',
      tipoEmision: '1',
      razonSocial: company.razonSocial,
      nombreComercial: company.nombreComercial || company.razonSocial,
      ruc: company.ruc,
      codDoc: '01',
      estab: company.estab,
      ptoEmi: company.ptoEmi,
      secuencial: company.secuencial,
      dirMatriz: company.dirMatriz,
      contribuyenteRimpe: company.contribuyenteRimpe,
      obligadoContabilidad: company.obligadoContabilidad
    },
    infoFactura: {
      fechaEmision,
      dirEstablecimiento: company.dirEstablecimiento,
      obligadoContabilidad: company.obligadoContabilidad || 'SI',
      tipoIdentificacionComprador: invoice.buyer.idType,
      razonSocialComprador: invoice.buyer.name,
      identificacionComprador: invoice.buyer.id,
      direccionComprador: invoice.buyer.address,
      totalSinImpuestos,
      totalDescuento,
      totalConImpuestos,
      propina: 0,
      importeTotal: invoice.totals.total,
      moneda: 'DOLAR',
      pagos
    },
    detalles,
    infoAdicional: invoice.additional ? { campos: invoice.additional } : undefined
  };
}

// --- Schema Zod para NOTA DE CRÉDITO (JSON canónico) ---
const creditNoteSchema = z.object({
  idempotency_key: z.string().min(6).optional(),
  trace_id: z.string().max(128).optional(),
  env: z.enum(['test','prod']).optional(),
  numeric_code: z.string().regex(/^\d{8}$/).optional(),
  proveedor_ruc: z.string().regex(/^\d{13}$/).optional(),
  version: z.string().optional().default('1.1.0'),
  certificate: z.object({
    p12_base64: z.string().optional(),
    password: z.string()
  }).passthrough(),
  infoTributaria: z.any(),
  infoNotaCredito: z.any(),
  detalles: z.any(),
  infoAdicional: z.any().optional()
});


// --- Schemas para NOTA DE DÉBITO y GUÍA DE REMISIÓN ---
const debitNoteSchema = z.object({
  idempotency_key: z.string().min(6).optional(),
  trace_id: z.string().max(128).optional(),
  env: z.enum(['test', 'prod']).optional(),
  numeric_code: z.string().regex(/^\d{8}$/).optional(),
  version: z.literal('1.0.0').optional().default('1.0.0'),
  proveedor_ruc: z.string().regex(/^\d{13}$/).optional(),
  certificate: certificateSchema,
  infoTributaria: z.any(),
  infoNotaDebito: z.any(),
  motivos: z.array(z.any()).min(1),
  infoAdicional: z.any().optional()
});

const remissionGuideSchema = z.object({
  idempotency_key: z.string().min(6).optional(),
  trace_id: z.string().max(128).optional(),
  env: z.enum(['test', 'prod']).optional(),
  numeric_code: z.string().regex(/^\d{8}$/).optional(),
  version: z.enum(['1.0.0', '1.1.0']).optional().default('1.1.0'),
  proveedor_ruc: z.string().regex(/^\d{13}$/).optional(),
  certificate: certificateSchema,
  infoTributaria: z.any(),
  infoGuiaRemision: z.any(),
  destinatarios: z.array(z.any()).min(1),
  infoAdicional: z.any().optional()
});

// --- Schema para COMPROBANTE DE RETENCIÓN (codDoc 07, versión 2.0.0) ---
// Estructura de ComprobanteRetencion_V2.0.0.xsd; el generador (withholding.ts) valida formatos finos.
const sriDate = z.string().regex(/^\d{2}\/\d{2}\/\d{4}$/, 'Fecha con formato dd/mm/aaaa.');
const withholdingTaxSchema = z.object({
  codImpuestoDocSustento: z.string().regex(/^[235]$/),
  codigoPorcentaje: z.string().regex(/^\d{1,4}$/),
  baseImponible: z.number().nonnegative(),
  tarifa: z.number().nonnegative(),
  valorImpuesto: z.number().nonnegative()
});
const withholdingLineSchema = z.object({
  codigo: z.enum(['1', '2', '6']),
  codigoRetencion: z.string().regex(/^[0-9A-Za-z]{1,5}$/),
  baseImponible: z.number().nonnegative(),
  porcentajeRetener: z.number().nonnegative(),
  valorRetenido: z.number().nonnegative()
});
const withholdingSupportDocumentSchema = z.object({
  codSustento: z.string().regex(/^\d{2}$/),
  codDocSustento: z.string().regex(/^\d{1,3}$/),
  numDocSustento: z.string().regex(/^\d{15}$/, 'numDocSustento debe tener 15 dígitos sin guiones.'),
  fechaEmisionDocSustento: sriDate,
  fechaRegistroContable: sriDate.optional(),
  numAutDocSustento: z.string().regex(/^\d{10,49}$/).optional(),
  pagoLocExt: z.literal('01'),
  totalSinImpuestos: z.number(),
  importeTotal: z.number().nonnegative(),
  impuestosDocSustento: z.array(withholdingTaxSchema).min(1),
  retenciones: z.array(withholdingLineSchema).min(1),
  pagos: z.array(z.object({ formaPago: z.string().regex(/^\d{2}$/), total: z.number().nonnegative() })).min(1)
});
export const withholdingSchema = z.object({
  idempotency_key: z.string().min(6).optional(),
  trace_id: z.string().max(128).optional(),
  env: z.enum(['test', 'prod']).optional(),
  numeric_code: z.string().regex(/^\d{8}$/).optional(),
  version: z.literal('2.0.0').optional().default('2.0.0'),
  proveedor_ruc: z.string().regex(/^\d{13}$/).optional(),
  certificate: certificateSchema,
  infoTributaria: z.object({
    ambiente: z.enum(['1', '2']),
    tipoEmision: z.string().regex(/^[12]$/),
    razonSocial: z.string().min(1),
    nombreComercial: z.string().optional(),
    ruc: z.string().regex(/^\d{13}$/),
    claveAcceso: z.string().regex(/^\d{49}$/).optional(),
    codDoc: z.literal('07').optional(),
    estab: z.string().regex(/^\d{3}$/),
    ptoEmi: z.string().regex(/^\d{3}$/),
    secuencial: z.string().regex(/^\d{9}$/),
    dirMatriz: z.string().min(1),
    contribuyenteRimpe: z.string().optional(),
    agenteRetencion: z.string().optional()
  }).passthrough(),
  infoCompRetencion: z.object({
    fechaEmision: sriDate,
    dirEstablecimiento: z.string().optional(),
    contribuyenteEspecial: z.string().optional(),
    obligadoContabilidad: z.enum(['SI', 'NO']).optional(),
    tipoIdentificacionSujetoRetenido: z.string().regex(/^0[4-8]$/),
    tipoSujetoRetenido: z.string().regex(/^0[12]$/).optional(),
    parteRel: z.enum(['SI', 'NO']),
    razonSocialSujetoRetenido: z.string().min(1),
    identificacionSujetoRetenido: z.string().min(1).max(20),
    periodoFiscal: z.string().regex(/^\d{2}\/\d{4}$/, 'periodoFiscal con formato mm/aaaa.')
  }).passthrough(),
  docsSustento: z.array(withholdingSupportDocumentSchema).min(1),
  infoAdicional: z.object({
    campos: z.array(z.object({ nombre: z.string().min(1), valor: z.string() })).max(15)
  }).optional()
});

// --- Schema para LIQUIDACIÓN DE COMPRA (codDoc 03, versión 1.1.0) ---
// Estructura de LiquidacionCompra_V1.1.0.xsd; el generador (purchase-settlement.ts) valida formatos finos.
const purchaseSettlementTaxCode = z.literal('2');
export const purchaseSettlementSchema = z.object({
  idempotency_key: z.string().min(6).optional(),
  trace_id: z.string().max(128).optional(),
  env: z.enum(['test', 'prod']).optional(),
  numeric_code: z.string().regex(/^\d{8}$/).optional(),
  version: z.literal('1.1.0').optional().default('1.1.0'),
  proveedor_ruc: z.string().regex(/^\d{13}$/).optional(),
  certificate: certificateSchema,
  infoTributaria: z.object({
    ambiente: z.enum(['1', '2']),
    tipoEmision: z.string().regex(/^[12]$/),
    razonSocial: z.string().min(1).max(300),
    nombreComercial: z.string().max(300).optional(),
    ruc: z.string().regex(/^\d{13}$/),
    claveAcceso: z.string().regex(/^\d{49}$/).optional(),
    codDoc: z.literal('03').optional(),
    estab: z.string().regex(/^\d{3}$/),
    ptoEmi: z.string().regex(/^\d{3}$/),
    secuencial: z.string().regex(/^\d{9}$/),
    dirMatriz: z.string().min(1).max(300),
    contribuyenteRimpe: z.string().optional(),
    agenteRetencion: z.string().optional()
  }).passthrough(),
  infoLiquidacionCompra: z.object({
    fechaEmision: sriDate,
    dirEstablecimiento: z.string().max(300).optional(),
    contribuyenteEspecial: z.string().optional(),
    obligadoContabilidad: z.enum(['SI', 'NO']).optional(),
    tipoIdentificacionProveedor: z.string().regex(/^0[4-8]$/),
    razonSocialProveedor: z.string().min(1).max(300),
    identificacionProveedor: z.string().min(1).max(20),
    direccionProveedor: z.string().max(300).optional(),
    totalSinImpuestos: z.number().nonnegative(),
    totalDescuento: z.number().nonnegative(),
    totalConImpuestos: z.array(z.object({
      codigo: purchaseSettlementTaxCode,
      codigoPorcentaje: z.string().regex(/^\d{1,4}$/),
      baseImponible: z.number().nonnegative(),
      tarifa: z.number().nonnegative().optional(),
      valor: z.number().nonnegative()
    })).min(1),
    importeTotal: z.number().nonnegative(),
    moneda: z.string().min(1).max(15).optional(),
    pagos: z.array(z.object({
      formaPago: z.string().regex(/^\d{2}$/),
      total: z.number().nonnegative(),
      plazo: z.number().nonnegative().optional(),
      unidadTiempo: z.string().min(1).max(10).optional()
    })).min(1)
  }).passthrough(),
  detalles: z.array(z.object({
    codigoPrincipal: z.string().max(25).optional(),
    codigoAuxiliar: z.string().max(25).optional(),
    descripcion: z.string().min(1).max(300),
    unidadMedida: z.string().max(50).optional(),
    cantidad: z.number().nonnegative(),
    precioUnitario: z.number().nonnegative(),
    descuento: z.number().nonnegative(),
    precioTotalSinImpuesto: z.number().nonnegative(),
    impuestos: z.array(z.object({
      codigo: purchaseSettlementTaxCode,
      codigoPorcentaje: z.string().regex(/^\d{1,4}$/),
      tarifa: z.number().nonnegative(),
      baseImponible: z.number().nonnegative(),
      valor: z.number().nonnegative()
    })).min(1)
  })).min(1),
  infoAdicional: z.object({
    campos: z.array(z.object({ nombre: z.string().min(1).max(300), valor: z.string().max(300) })).max(15)
  }).optional()
});

// --- Config SRI local (para /status y /config) ---
function getSriConfig(env: 'test' | 'prod') {
  const config = {
    test: {
      recepcion: process.env.SRI_RECEPCION_TEST,
      autorizacion: process.env.SRI_AUTORIZACION_TEST,
      certificado: {
        p12_base64: process.env.SRI_CERTIFICADO_TEST_P12,
        password: process.env.SRI_CERTIFICADO_TEST_PASSWORD
      }
    },
    prod: {
      recepcion: process.env.SRI_RECEPCION_PROD,
      autorizacion: process.env.SRI_AUTORIZACION_PROD,
      certificado: {
        p12_base64: process.env.SRI_CERTIFICADO_PROD_P12,
        password: process.env.SRI_CERTIFICADO_PROD_PASSWORD
      }
    }
  };
  if (env === 'test') {
    if (!config.test.recepcion || !config.test.autorizacion) {
      console.warn('Configuración TEST incompleta: SRI_RECEPCION_TEST / SRI_AUTORIZACION_TEST');
    }
  } else {
    if (!config.prod.recepcion || !config.prod.autorizacion) {
      console.warn('Configuración PROD incompleta: SRI_RECEPCION_PROD / SRI_AUTORIZACION_PROD');
    }
  }
  return config[env];
}

// ---------- Endpoints ----------

// Emitir FACTURA (JSON canónico)
app.post('/api/v1/invoices/emit', async (req, res) => {
  try {
    if (!req.body?.certificate) {
      return res.status(400).json({ ok: false, status: 'ERROR', code: 'VALIDATION_ERROR', messages: ['Falta el campo certificate.'] });
    }
    const newFormatParse = invoiceSchema.safeParse(req.body);
    if (newFormatParse.success) {
      const out = await emitirFactura(newFormatParse.data);
      return res.json(out);
    }

    const legacyFormatParse = legacySchema.safeParse(req.body);
    if (legacyFormatParse.success) {
      const transformedData = transformLegacyToNewFormat(legacyFormatParse.data);
      const out = await emitirFactura(transformedData);
      return res.json(out);
    }

    const errors = [
      ...(newFormatParse.error?.errors ?? []),
      ...(legacyFormatParse.error?.errors ?? []),
    ];
    return res.status(400).json({
      ok: false,
      status: 'ERROR',
      code: 'VALIDATION_ERROR',
      message: 'Formato de datos inválido',
      messages: errors.map((error) => error.message),
      issues: errors
    });
  } catch (e: any) {
    if (e?.statusCode === 503) {
      return res.status(503).json({ ok: false, status: 'ERROR', code: e.code || 'SRI_STATE_UNAVAILABLE', messages: [e.message] });
    }
    if (e?.statusCode === 400) {
      return res.status(400).json({ ok: false, status: 'ERROR', code: 'VALIDATION_ERROR', messages: [e.message] });
    }
    console.error('Error al emitir factura.');
    return res.status(500).json({ ok: false, status: 'ERROR', code: 'INTERNAL_ERROR', message: 'Internal Error' });
  }
});

// Emitir FACTURA desde XML crudo
app.post('/api/v1/invoices/emit-xml', async (req, res) => {
  try {
    const out = await emitirFacturaDesdeXML({
      xml: req.body?.xml,
      env: req.body?.env,
      idempotency_key: req.body?.idempotency_key,
      certificate: req.body?.certificate,
      urlFirma: req.body?.urlFirma,
      clave: req.body?.clave
    });
    return res.json(out);
  } catch (e: any) {
    if (e?.statusCode === 503) {
      return res.status(503).json({ ok: false, status: 'ERROR', code: e.code || 'SRI_STATE_UNAVAILABLE', messages: [e.message] });
    }
    if (e?.statusCode === 400) {
      return res.status(400).json({ ok: false, status: 'ERROR', code: 'VALIDATION_ERROR', messages: [e.message] });
    }
    console.error('Error en /emit-xml.');
    return res.status(500).json({ ok: false, status: 'ERROR', code: 'INTERNAL_ERROR', message: 'Internal Error' });
  }
});

// Emitir NOTA DE CRÉDITO (JSON canónico)
app.post('/api/v1/credit-notes/emit', async (req, res) => {
  try {
  
  
    const parsed = creditNoteSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ ok: false, status: 'ERROR', code: 'VALIDATION_ERROR', message: 'Formato de datos inválido', issues: parsed.error.errors });
    }
    const out = await emitirNotaCredito(parsed.data);
    return res.json(out);
  } catch (e: any) {
    if (e?.statusCode === 503) {
      return res.status(503).json({ ok: false, status: 'ERROR', code: e.code || 'SRI_STATE_UNAVAILABLE', messages: [e.message] });
    }
    if (e?.statusCode === 400) {
      return res.status(400).json({ ok: false, status: 'ERROR', code: 'VALIDATION_ERROR', messages: [e.message] });
    }
    console.error('Error al emitir nota de crédito.');
    return res.status(500).json({ ok: false, status: 'ERROR', code: 'INTERNAL_ERROR', message: 'Internal Error' });
  }
});


// Emitir NOTA DE DÉBITO (JSON canónico)
app.post('/api/v1/debit-notes/emit', async (req, res) => {
  try {
    const parsed = debitNoteSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ ok: false, status: 'ERROR', code: 'VALIDATION_ERROR', message: 'Formato de datos inválido', issues: parsed.error.errors });
    }
    return res.json(await emitirNotaDebito(parsed.data));
  } catch (e: any) {
    if (e?.statusCode === 503) {
      return res.status(503).json({ ok: false, status: 'ERROR', code: e.code || 'SRI_STATE_UNAVAILABLE', messages: [e.message] });
    }
    if (e?.statusCode === 400) {
      return res.status(400).json({ ok: false, status: 'ERROR', code: 'VALIDATION_ERROR', messages: [e.message] });
    }
    console.error('Error al emitir nota de débito.');
    return res.status(500).json({ ok: false, status: 'ERROR', code: 'INTERNAL_ERROR', message: 'Internal Error' });
  }
});

// Emitir GUÍA DE REMISIÓN (JSON canónico)
app.post('/api/v1/remission-guides/emit', async (req, res) => {
  try {
    const parsed = remissionGuideSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ ok: false, status: 'ERROR', code: 'VALIDATION_ERROR', message: 'Formato de datos inválido', issues: parsed.error.errors });
    }
    return res.json(await emitirGuiaRemision(parsed.data));
  } catch (e: any) {
    if (e?.statusCode === 503) {
      return res.status(503).json({ ok: false, status: 'ERROR', code: e.code || 'SRI_STATE_UNAVAILABLE', messages: [e.message] });
    }
    if (e?.statusCode === 400) {
      return res.status(400).json({ ok: false, status: 'ERROR', code: 'VALIDATION_ERROR', messages: [e.message] });
    }
    console.error('Error al emitir guía de remisión.');
    return res.status(500).json({ ok: false, status: 'ERROR', code: 'INTERNAL_ERROR', message: 'Internal Error' });
  }
});

// Emitir COMPROBANTE DE RETENCIÓN (codDoc 07, versión 2.0.0)
app.post('/api/v1/withholdings/emit', async (req, res) => {
  try {
    const parsed = withholdingSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ ok: false, status: 'ERROR', code: 'VALIDATION_ERROR', message: 'Formato de datos inválido', issues: parsed.error.errors });
    }
    return res.json(await emitirComprobanteRetencion(parsed.data));
  } catch (e: any) {
    if (e?.statusCode === 503) {
      return res.status(503).json({ ok: false, status: 'ERROR', code: e.code || 'SRI_STATE_UNAVAILABLE', messages: [e.message] });
    }
    if (e?.statusCode === 400) {
      return res.status(400).json({ ok: false, status: 'ERROR', code: 'VALIDATION_ERROR', messages: [e.message] });
    }
    console.error('Error al emitir comprobante de retención.');
    return res.status(500).json({ ok: false, status: 'ERROR', code: 'INTERNAL_ERROR', message: 'Internal Error' });
  }
});

// Emitir LIQUIDACIÓN DE COMPRA DE BIENES Y PRESTACIÓN DE SERVICIOS (codDoc 03, versión 1.1.0)
app.post('/api/v1/purchase-settlements/emit', async (req, res) => {
  try {
    const parsed = purchaseSettlementSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ ok: false, status: 'ERROR', code: 'VALIDATION_ERROR', message: 'Formato de datos inválido', issues: parsed.error.errors });
    }
    return res.json(await emitirLiquidacionCompra(parsed.data));
  } catch (e: any) {
    if (e?.statusCode === 503) {
      return res.status(503).json({ ok: false, status: 'ERROR', code: e.code || 'SRI_STATE_UNAVAILABLE', messages: [e.message] });
    }
    if (e?.statusCode === 400) {
      return res.status(400).json({ ok: false, status: 'ERROR', code: 'VALIDATION_ERROR', messages: [e.message] });
    }
    console.error('Error al emitir liquidación de compra.');
    return res.status(500).json({ ok: false, status: 'ERROR', code: 'INTERNAL_ERROR', message: 'Internal Error' });
  }
});

// Endpoint de status (sirve para cualquier clave)
app.get(['/api/v1/invoices/:accessKey/status', '/api/v1/documents/:accessKey/status'], async (req, res) => {
  try {
    const accessKeyParam = req.params.accessKey;
    const accessKey = Array.isArray(accessKeyParam) ? accessKeyParam[0] : accessKeyParam;
    const { env } = req.query as { env: 'test' | 'prod' };

    if (!/^\d{49}$/.test(accessKey)) {
      return res.status(400).json({ status: 'ERROR', messages: ['Clave de acceso inválida. Debe tener 49 dígitos.'] });
    }

    // Helper para consultar un ambiente específico
    const checkEnv = async (amb: 'test' | 'prod') => {
      const urls = getSriUrls(amb);
      if (!urls.autorizacion) {
        return {
          status: 'ERROR' as const,
          messages: [`URL de autorización no configurada para ambiente: ${amb}`],
          environment: amb,
        };
      }
      console.info(
        `[SRI STATUS] consulta autorización environment=${amb} ` +
        `endpoint=${urls.autorizacion} accessKey=${maskAccessKey(accessKey)}`
      );
      let authResponse;
      try {
        authResponse = await autorizacion(urls.autorizacion, accessKey, { maxAttempts: 1 });
      } catch (error) {
        if (error instanceof SriHttpRedirectError) {
          console.warn(
            '[SRI STATUS] autorización pendiente por redirección ' +
            'environment=' + amb +
            ' accessKey=' + maskAccessKey(accessKey) +
            ' statusHttp=' + error.statusCode
          );
          return {
            ok: true,
            status: 'PROCESSING' as const,
            code: 'SRI_AUTHORIZATION_PENDING',
            accessKey,
            environment: amb,
            reception_status: 'UNKNOWN' as const,
            reception_confirmed: false,
            authorization_status: 'PENDIENTE' as const,
            status_source: 'authorization_query' as const,
            messages: ['La autorización continúa pendiente. El SRI respondió temporalmente con una redirección.']
          };
        }
        throw error;
      }
      const parsed = parseAutorizacion(authResponse);

      if (parsed.estado === 'AUTORIZADO') {
        return {
          status: 'AUTHORIZED' as const,
          accessKey,
          environment: amb,
          reception_status: 'UNKNOWN' as const,
          reception_confirmed: false,
          authorization_status: 'AUTORIZADO' as const,
          status_source: 'authorization_query' as const,
          authorization: { number: parsed.number, date: parsed.date },
          xml_authorized_base64: parsed.xmlAut ? Buffer.from(parsed.xmlAut).toString('base64') : undefined,
        };
      }
      if (parsed.estado === 'PENDIENTE' || parsed.estado === 'DESCONOCIDO') {
        // `sri_lookup` es informativo y va aparte de `code`: no cambia el estado
        // (sigue PROCESSING) ni borra el código de la recepción en el cliente.
        return {
          status: 'PROCESSING' as const,
          accessKey,
          environment: amb,
          reception_status: 'UNKNOWN' as const,
          reception_confirmed: false,
          authorization_status: 'PENDIENTE' as const,
          status_source: 'authorization_query' as const,
          sri_lookup: parsed.notFound ? 'NOT_FOUND' as const : 'NO_AUTHORIZATION_YET' as const,
          messages: [parsed.notFound
            ? 'El SRI no tiene ningún registro de esta clave de acceso.'
            : (parsed.errorMsg || 'El comprobante todavía no tiene autorización (pendiente).')],
        };
      }
      if (parsed.estado === 'NO AUTORIZADO') {
        return {
          status: 'NOT_AUTHORIZED' as const,
          accessKey,
          environment: amb,
          reception_status: 'UNKNOWN' as const,
          reception_confirmed: false,
          authorization_status: 'NO_AUTORIZADO' as const,
          status_source: 'authorization_query' as const,
          messages: [parsed.errorMsg || 'El comprobante no fue autorizado.'],
        };
      }

      return {
        status: 'UNKNOWN' as const,
        accessKey,
        environment: amb,
        reception_status: 'UNKNOWN' as const,
        reception_confirmed: false,
        authorization_status: 'UNKNOWN' as const,
        status_source: 'authorization_query' as const,
        messages: ['Estado de autorización desconocido.'],
      };
    };

    // Si el cliente especifica ambiente, consulta solo ese.
    if (env === 'prod' || env === 'test') {
      const out = await checkEnv(env);
      if (out.status === 'ERROR') {
        return res.status(500).json(out);
      }
      return res.json(out);
    }

    // Si NO especifica ambiente, intenta PROD y luego TEST,
    // y elige el "mejor" resultado.
    const [prodResult, testResult] = await Promise.allSettled([checkEnv('prod'), checkEnv('test')]);

    // Normaliza resultados
    const results = [prodResult, testResult]
      .filter(r => r.status === 'fulfilled')
      .map(r => (r as PromiseFulfilledResult<any>).value);

    if (!results.length) {
      // Ambos fallaron en nivel de red/config
      return res.status(500).json({ status: 'ERROR', messages: ['No se pudo consultar SRI en ninguno de los ambientes.'] });
    }

    // Prioridad: AUTHORIZED > PROCESSING > NOT_AUTHORIZED > UNKNOWN
    const pickByPriority = (arr: any[]) =>
      arr.find(r => r.status === 'AUTHORIZED') ||
      arr.find(r => r.status === 'PROCESSING') ||
      arr.find(r => r.status === 'NOT_AUTHORIZED') ||
      arr[0];

    const chosen = pickByPriority(results);
    return res.json(chosen);

  } catch (e: any) {
    console.error('[SRI STATUS] consulta fallida', 'code=' + (e?.code || 'UNKNOWN') + ' accessKey=' + maskAccessKey(Array.isArray(req.params.accessKey) ? req.params.accessKey[0] : req.params.accessKey) + ' statusHttp=' + (e?.statusCode || 'none'));
    if (typeof e?.code === 'string' && e.code.startsWith('SRI_')) {
      return res.status(502).json({
        ok: false,
        status: 'ERROR',
        code: e.code,
        accessKey: req.params.accessKey,
        messages: [e.message || 'No se pudo consultar el estado en el SRI.']
      });
    }
    return res.status(500).json({ status: 'ERROR', messages: [e?.message || 'Internal Error'] });
  }
});

// Endpoint para ver la configuración actual
app.get('/api/v1/config', (req, res) => {
  const testConfig = getSriConfig('test');
  const prodConfig = getSriConfig('prod');
  res.json({
    test: {
      recepcion: testConfig.recepcion ? 'Configurada' : 'No configurada',
      autorizacion: testConfig.autorizacion ? 'Configurada' : 'No configurada',
      certificado: testConfig.certificado.p12_base64 ? 'Configurado' : 'No configurado'
    },
    prod: {
      recepcion: prodConfig.recepcion ? 'Configurada' : 'No configurada',
      autorizacion: prodConfig.autorizacion ? 'Configurada' : 'No configurada',
      certificado: prodConfig.certificado.p12_base64 ? 'Configurado' : 'No configurado'
    }
  });
});

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({
    status: 'OK',
    timestamp: new Date().toISOString(),
    service: 'SRI API'
  });
});

export { app };

if (require.main === module) {
  const port = Number(process.env.PORT || 8090);
  app.listen(port, () => console.log(`🚀 Servicio SRI escuchando en el puerto :${port}`));
}
