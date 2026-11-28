export type Payment = { code: string; amount: number };

export type Tax = {
  type_code: string;  // Cambiado de 'type' a 'type_code'
  rate: number;
  // Campos adicionales que tu función parece esperar
  rate_code?: string;
  base?: number;
  amount?: number;
}
export type Item = {
  code: string;
  description: string;
  qty: number;
  unit_price: number;
  discount?: number;
  taxes?: Tax[];  // Cambiado para usar el tipo Tax corregido
  // Campos adicionales que tu función parece usar
  total_without_taxes?: number;
};
export interface EmitInvoiceInput {
  idempotency_key: string;
  env: 'test'|'prod';
  numeric_code?: string;
  /** Solo facturas: reenvía la misma clave de acceso si la recepción previa no se confirmó. No altera idempotencia ni hash. */
  resend_same_key?: boolean;
  company: {
    id?: string;
    ruc: string;
    estab: string;
    ptoEmi: string;
    secuencial: string;
    razonSocial: string;
    nombreComercial?: string;
    dirMatriz: string;
    dirEstablecimiento: string;
    contribuyenteRimpe?: string;
    obligadoContabilidad?: 'SI'|'NO';  // Campo añadido
  };
  certificate: ({ p12_base64: string } | { p12_path: string }) & { password: string };
  invoice: {
    issueDate: string;
    buyer: {
      idType: string;
      id: string;
      name: string;
      email?: string;
      address?: string;  // Campo añadido
    };
    totals: {
      // Campos flexibles para diferentes tasas de impuestos
      [key: string]: number | Payment[];
      subtotal_0: number;
      total_discount: number;
      total: number;
      payments: Payment[];
    };
    items: Item[];
    additional?: { name: string; value: string }[];  // Cambiado de Record<string, string>
  };
}

export type ReceptionStatus = 'NOT_SENT' | 'RECIBIDA' | 'DEVUELTA' | 'UNKNOWN';
export type AuthorizationStatus = 'NOT_REQUESTED' | 'PENDIENTE' | 'AUTORIZADO' | 'NO_AUTORIZADO' | 'UNKNOWN';

export interface EmitInvoiceOutput {
  status: 'AUTHORIZED' | 'PROCESSING' | 'NOT_AUTHORIZED' | 'ERROR' | 'DEVUELTA';
  ok?: boolean;
  code?: string;
  attempts?: number;
  accessKey?: string;
  /** Estado de la respuesta de RecepcionComprobantesOffline. Campo aditivo para compatibilidad. */
  reception_status?: ReceptionStatus;
  /** Estado de la consulta de AutorizacionComprobantesOffline. Campo aditivo para compatibilidad. */
  authorization_status?: AuthorizationStatus;
  /** true únicamente cuando la respuesta de recepción del SRI confirmó RECIBIDA. */
  reception_confirmed?: boolean;
  /** true cuando se pidió reenviar la misma clave y no se envió al SRI. */
  resend_skipped?: boolean;
  authorization?: { number: string; date: string };
  xml_signed_base64?: string;
  xml_authorized_base64?: string;
  messages?: string[];
  payload_hash?: string;
  trace_id?: string;
  
}

export interface IdempotencyRecord {
  response: EmitInvoiceOutput;
  timestamp: number;
  ttl?: number;
}

// ======================= COMPROBANTE DE RETENCIÓN (codDoc 07, versión 2.0.0) =======================
// Estructura del Anexo 10 de la ficha técnica offline del SRI (ComprobanteRetencion_V2.0.0.xsd).
// Fechas dd/mm/aaaa, periodoFiscal mm/aaaa y valores monetarios como números JSON.

export interface WithholdingInfoTributaria {
  ambiente: string;
  tipoEmision: string;
  razonSocial: string;
  nombreComercial?: string;
  ruc: string;
  /** Clave calculada por Frappe; si llega, debe coincidir con la que calcula el servicio. */
  claveAcceso?: string;
  codDoc?: '07';
  estab: string;
  ptoEmi: string;
  secuencial: string;
  dirMatriz: string;
  agenteRetencion?: string;
  contribuyenteRimpe?: string;
}

export interface WithholdingInfoCompRetencion {
  fechaEmision: string;
  dirEstablecimiento?: string;
  contribuyenteEspecial?: string;
  obligadoContabilidad?: 'SI' | 'NO';
  tipoIdentificacionSujetoRetenido: string;
  tipoSujetoRetenido?: string;
  parteRel: 'SI' | 'NO';
  razonSocialSujetoRetenido: string;
  identificacionSujetoRetenido: string;
  periodoFiscal: string;
}

export interface WithholdingTaxOfSupportDocument {
  codImpuestoDocSustento: string;
  codigoPorcentaje: string;
  baseImponible: number;
  tarifa: number;
  valorImpuesto: number;
}

export interface WithholdingLine {
  /** 1 renta, 2 IVA, 6 ISD (tabla 19). */
  codigo: string;
  /** Código de la tabla 20 (lo calcula Frappe). */
  codigoRetencion: string;
  baseImponible: number;
  porcentajeRetener: number;
  valorRetenido: number;
}

export interface WithholdingPayment {
  formaPago: string;
  total: number;
}

export interface WithholdingSupportDocument {
  codSustento: string;
  codDocSustento: string;
  /** 15 dígitos (estab + ptoEmi + secuencial), sin guiones. */
  numDocSustento: string;
  fechaEmisionDocSustento: string;
  fechaRegistroContable?: string;
  numAutDocSustento?: string;
  pagoLocExt: '01' | '02';
  totalSinImpuestos: number;
  importeTotal: number;
  impuestosDocSustento: WithholdingTaxOfSupportDocument[];
  retenciones: WithholdingLine[];
  pagos: WithholdingPayment[];
}

export interface WithholdingDocument {
  version?: '2.0.0';
  infoTributaria: WithholdingInfoTributaria;
  infoCompRetencion: WithholdingInfoCompRetencion;
  docsSustento: WithholdingSupportDocument[];
  infoAdicional?: { campos: Array<{ nombre: string; valor: string }> };
}

export interface EmitWithholdingInput extends WithholdingDocument {
  idempotency_key?: string;
  env?: 'test' | 'prod';
  numeric_code?: string;
  trace_id?: string;
  proveedor_ruc?: string;
  certificate: ({ p12_base64: string } | { p12_path: string }) & { password: string };
}

// ============ LIQUIDACIÓN DE COMPRA DE BIENES Y PRESTACIÓN DE SERVICIOS (codDoc 03, versión 1.1.0) ============
// Estructura del Anexo 17 de la ficha técnica offline del SRI (LiquidacionCompra_V1.1.0.xsd).
// Fechas dd/mm/aaaa y valores como números JSON. Sin reembolsos, maquinaFiscal ni tipoNegociable.

export interface PurchaseSettlementInfoTributaria extends Omit<WithholdingInfoTributaria, 'codDoc'> {
  codDoc?: '03';
}

export interface PurchaseSettlementTotalTax {
  /** Solo IVA (2): el XSD restringe codigo a "2". */
  codigo: string;
  codigoPorcentaje: string;
  baseImponible: number;
  tarifa?: number;
  valor: number;
}

export interface PurchaseSettlementPayment {
  formaPago: string;
  total: number;
  plazo?: number;
  unidadTiempo?: string;
}

export interface PurchaseSettlementInfo {
  fechaEmision: string;
  dirEstablecimiento?: string;
  contribuyenteEspecial?: string;
  obligadoContabilidad?: 'SI' | 'NO';
  /** Tabla 6: 04 RUC, 05 cédula, 06 pasaporte, 07 consumidor final, 08 identificación del exterior. */
  tipoIdentificacionProveedor: string;
  razonSocialProveedor: string;
  identificacionProveedor: string;
  direccionProveedor?: string;
  totalSinImpuestos: number;
  totalDescuento: number;
  totalConImpuestos: PurchaseSettlementTotalTax[];
  importeTotal: number;
  moneda?: string;
  pagos: PurchaseSettlementPayment[];
}

export interface PurchaseSettlementLineTax {
  codigo: string;
  codigoPorcentaje: string;
  tarifa: number;
  baseImponible: number;
  valor: number;
}

export interface PurchaseSettlementLine {
  codigoPrincipal?: string;
  codigoAuxiliar?: string;
  descripcion: string;
  unidadMedida?: string;
  /** Hasta 6 decimales. */
  cantidad: number;
  /** Hasta 6 decimales. */
  precioUnitario: number;
  descuento: number;
  precioTotalSinImpuesto: number;
  impuestos: PurchaseSettlementLineTax[];
}

export interface PurchaseSettlementDocument {
  version?: '1.1.0';
  infoTributaria: PurchaseSettlementInfoTributaria;
  infoLiquidacionCompra: PurchaseSettlementInfo;
  detalles: PurchaseSettlementLine[];
  infoAdicional?: { campos: Array<{ nombre: string; valor: string }> };
}

export interface EmitPurchaseSettlementInput extends PurchaseSettlementDocument {
  idempotency_key?: string;
  env?: 'test' | 'prod';
  numeric_code?: string;
  trace_id?: string;
  proveedor_ruc?: string;
  certificate: ({ p12_base64: string } | { p12_path: string }) & { password: string };
}
