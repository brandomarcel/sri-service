# Estado de sri-service

Actualizado: 2026-11-27.

## Últimos cambios

- 2026-11-27 (Claude): `resend_same_key` en facturas (`POST /api/v1/invoices/emit`). Permite reenviar la misma clave de
  acceso cuando la caché guarda un `PROCESSING` con recepción no confirmada; en los demás estados devuelve la caché sin
  llamar al SRI. Exige que la clave generada coincida con `infoTributaria.claveAcceso`. No altera idempotencia ni hash.
  Pruebas `test/resend-same-key.test.js`. Documentado en `AGENTS.md` §7. Lite todavía no envía la marca.
- 2026-11-27 (Claude): `processingCode()` en `src/emit.ts`. Una respuesta `PROCESSING` lleva `SRI_RECEIVED` solo si
  el SRI confirmó la recepción; si quedó incierta (corte, timeout) lleva `SRI_RECEPTION_UNCONFIRMED`. `SriErrorCode`
  suma ese código y `SRI_AUTHORIZATION_PENDING` (ya se usaba). Pruebas `test/processing-code.test.js`; `npm test` 41/41.
  Documentado en `AGENTS.md` §7. Lite lo reconoce (`UNCONFIRMED_PENDING_CODES`).

## Pendiente

- Reiniciar el proceso en PM2 (`sri-service-dev` y producción) para que tome el `dist/` nuevo.
- Lite ya envía `resend_same_key: true` (`resend_invoice_same_key`, 2026-11-27).
- Si el negocio cambia la firma entre el envío original y el reenvío, el hash del payload cambia y el reenvío falla con
  «La idempotency_key ya está asociada a otro comprobante» (no duplica; solo no reenvía). Mejora posible: excluir el
  certificado del hash, como hace la huella de Lite.
- Si un polling de autorización de la misma clave sigue vivo (hasta ~15 s) al reenviar, `queueAuthorizationPolling`
  reutiliza ese job en lugar de crear otro (la recepción sí se repite).
