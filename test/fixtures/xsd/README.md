# Esquemas XSD usados en pruebas

Solo para pruebas locales (`test/withholding.test.js`, `test/purchase-settlement.test.js`); el servicio no los carga en tiempo de ejecución.

| Archivo | Fuente | SHA-256 |
|---|---|---|
| `ComprobanteRetencion_V2.0.0.xsd` | Copia del esquema offline del SRI ("XML y XSD Comprobante de Retención") publicada en <https://github.com/Dantell12/factura-electronica-ec-ride-SRI/blob/main/docs/examples/XML%20y%20XSD%20Comprobante%20de%20Retenci%C3%B3n/ComprobanteRetencion_V2.0.0.xsd> (raw: `https://raw.githubusercontent.com/Dantell12/factura-electronica-ec-ride-SRI/main/docs/examples/XML%20y%20XSD%20Comprobante%20de%20Retenci%C3%B3n/ComprobanteRetencion_V2.0.0.xsd`). Descargado el 2026-11-10. | `8947aa48c40f0b0a1c2f47a5174add601c1a1804ce3e70e6939d2d4b30521220` |
| `LiquidacionCompra_V1.1.0.xsd` | Copia del esquema offline del SRI ("XML y XSD Liquidación de compra", versión 1.1.0) publicada en <https://github.com/rsantamaria01/erpnext_ec/blob/533b68789aac07b69d71f3ef5416f8de460cfb31/erpnext_ec/utilities/xsd/liquidacionCompra_V1/1/0.xsd> (raw fijado al commit: `https://raw.githubusercontent.com/rsantamaria01/erpnext_ec/533b68789aac07b69d71f3ef5416f8de460cfb31/erpnext_ec/utilities/xsd/liquidacionCompra_V1/1/0.xsd`). Descargado el 2026-11-11. | `58c9cd96edf93d92ef6692cd028e689080257c9ba2941fe04fe1d426ebc4b5b6` |
| `xmldsig-core-schema.xsd` | W3C, <https://www.w3.org/TR/xmldsig-core/xmldsig-core-schema.xsd> (importado por los esquemas anteriores con `schemaLocation="xmldsig-core-schema.xsd"`). | `d102ad3df7664c307e0c2c776ba4a90513b1969974d8a940bae1a77f9f21e15d` |

Notas:

- El SRI publica el paquete de esquemas dentro de su sitio, pero no se encontró un enlace directo estable al ZIP; la copia de GitHub
  conserva los textos de documentación del SRI y su orden de elementos coincide con el Anexo 10 ("Formato XML de comprobante de
  retención ATS versión 2.0.0") de la ficha técnica oficial de comprobantes electrónicos esquema offline, versión 2.32:
  <https://www.sri.gob.ec/o/sri-portlet-biblioteca-alfresco-internet/descargar/29562323-2e76-42f5-abb6-cb7ac542c3c6/FICHA%20TE%CC%81CNICA%20COMPROBANTES%20ELECTRO%CC%81NICOS%20ESQUEMA%20OFFLINE%20Versio%CC%81n%202.32.pdf>.
- Si el SRI publica una versión nueva del XSD, reemplazar el archivo y actualizar el hash.
- La validación usa `lxml` del entorno Python de Frappe (`/home/frappe/frappe-bench/env/bin/python`) o la variable
  `SRI_XSD_PYTHON`; si no hay Python con `lxml`, la prueba de XSD se omite y lo indica.
- Liquidación de compra: no se encontró una copia del ZIP del SRI en el repositorio de Dantell12. Se eligió la copia de
  `rsantamaria01/erpnext_ec` porque conserva la estructura del SRI: importa `xmldsig-core-schema.xsd`, termina con
  `ds:Signature` opcional y su `ComprobanteRetencion_V2.0.0.xsd` es idéntico (salvo espacios) al ya usado aquí. La copia de
  OCA (`OCA/l10n-ecuador`, rama 17.0, `l10n_ec_account_edi/data/xsd/LiquidacionCompra_V1.1.0.xsd`) coincide en todo lo
  demás, pero OCA la editó: quitó `ds:Signature` (un XML firmado no valida) y amplió `contribuyenteRimpe` a
  `CONTRIBUYENTE (NEGOCIO POPULAR - )?RÉGIMEN RIMPE`. El orden de elementos se cotejó con el Anexo 17 ("Liquidación de compra
  de bienes y prestación de servicios versión 1.1.0") de la ficha técnica offline 2.32. Diferencias de la ficha con el XSD
  (el XSD manda en la validación): la ficha marca `tipoIdentificacionProveedor` como opcional y `totalDescuento`, `moneda`,
  `pagos`, `plazo` y `codigoPrincipal` como obligatorios; el XSD exige los dos primeros y deja opcionales los demás.
