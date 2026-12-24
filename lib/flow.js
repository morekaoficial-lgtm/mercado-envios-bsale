"use strict";
/*
 * flow.js — flujo «pedido ML con Mercado Envíos -> documento en Bsale».
 * Espejo del programa probado de Walmart (walmart-pedidos-bsale):
 *   - UN documento de Bsale por pedido de Mercado Libre.
 *   - SKU de ML = SKU de Bsale (seller_sku de la orden).
 *   - Si UN solo SKU no existe en Bsale, el documento NO se crea a medias:
 *     se registra la excepción en logs/exceptions.log y el pedido queda
 *     marcado como excepción en el estado.
 *   - Idempotencia doble: estado local (state/state.json, marca de agua +
 *     pedidos procesados) y, en vivo, búsqueda en Bsale por referencia.
 *   - Precio: Bsale pide valores NETOS; el unit_price de ML viene con IVA,
 *     así que netValue = unit_price / 1.16 (mismo criterio que Walmart).
 *   - El envío de Mercado Envíos queda amarrado al pedido en el estado:
 *     shipmentId, estado del envío y su historial resumido.
 *
 * En dry-run (BSALE_LIVE=false) el flujo construye y devuelve el payload
 * EXACTO que se enviaría a Bsale, sin crear nada.
 */
const fs = require("fs");
const path = require("path");
const { CFG, ROOT } = require("./env");
const bsale = require("./bsale-client");

const STATE_FILE = path.join(ROOT, "state", "state.json");
const LOGS_DIR = path.join(ROOT, "logs");
const EXCEPTIONS_LOG = path.join(LOGS_DIR, "exceptions.log");
const IVA_DIVISOR = 1.16;
// Atributo dinámico 11 de Bsale = «Nombre Contacto» (verificado en el
// programa de Walmart). Confirmar para documentos ML en la activación.
const ATTR_NOMBRE_CONTACTO = 11;
// Código CPE de referencias usado por el programa de Walmart (20).
const CPE_CODE_ID = 20;

const round2 = (n) => Math.round(n * 100) / 100;
const nowIso = () => new Date().toISOString();

function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (s && typeof s === "object") return { watermark: null, processed: {}, ...s };
  } catch (_) {}
  return { watermark: null, processed: {} };
}
function saveState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function logException(line) {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  fs.appendFileSync(EXCEPTIONS_LOG, `[${nowIso()}] ${line}\n`);
}

/* Extrae las líneas del pedido ML: SKU, cantidad y precio unitario bruto. */
function extractLines(order) {
  return (order.order_items || []).map((oi) => {
    const item = oi.item || {};
    return {
      sku: String(item.seller_sku || item.seller_custom_field || "").trim(),
      title: item.title || "",
      quantity: oi.quantity || 1,
      unitPrice: typeof oi.unit_price === "number" ? oi.unit_price : Number(oi.unit_price) || 0,
    };
  });
}

/* Arma el payload EXACTO de POST /v1/documents.json para un pedido ML. */
function buildPayload(order, shipment, skuMap) {
  const lines = extractLines(order);
  const missing = lines.filter((l) => !l.sku || !(l.sku in skuMap));
  if (missing.length) {
    const e = new Error(`SKU(s) sin variante en Bsale: ${missing.map((l) => l.sku || "(vacío)").join(", ")}`);
    e.code = "SKU_MISSING";
    e.missing = missing;
    throw e;
  }
  const details = lines.map((l) => {
    const net = round2(l.unitPrice / IVA_DIVISOR);
    return {
      variantId: skuMap[l.sku],
      quantity: l.quantity,
      netValue: net,
      netUnitValue: net,
    };
  });

  const ra = (shipment && shipment.receiver_address) || {};
  const addressParts = [ra.address_line, ra.street_name && ra.street_number ? `${ra.street_name} ${ra.street_number}` : null]
    .filter(Boolean);
  let address = addressParts[0] || "";
  if (ra.zip_code) address = `${address} CP ${ra.zip_code}`.trim();
  const receiverName = ra.receiver_name || (order.buyer && order.buyer.nickname) || "";

  const payload = {
    documentTypeId: CFG.bsaleDocumentTypeId,
    officeId: CFG.bsaleOfficeId,
    clientId: CFG.bsaleClientId,
    priceListId: CFG.bsalePriceListId,
    emissionDate: Math.floor(Date.now() / 1000),
    salesId: `ML${order.id}`,
    address,
    district: (ra.neighborhood && ra.neighborhood.name) || ra.city && ra.city.name || "",
    city: (ra.city && ra.city.name) || "",
    region: (ra.state && ra.state.name) || "",
    details,
    references: [{
      number: String(order.id),
      referenceDate: Math.floor(new Date(order.date_created || Date.now()).getTime() / 1000),
      reason: "Pedido Mercado Libre",
      cpeCodeId: CPE_CODE_ID,
    }],
  };
  if (receiverName) {
    payload.dynamicAttributes = [{ dynamicAttributeId: ATTR_NOMBRE_CONTACTO, description: receiverName }];
  }
  return { payload, lines };
}

function shipmentSummary(shipment) {
  if (!shipment) return null;
  return {
    id: shipment.id,
    status: shipment.status || null,
    substatus: shipment.substatus || null,
    logisticType: shipment.logistic_type || null,
    trackingNumber: (shipment.tracking_number || (shipment.shipping_items && shipment.shipping_items[0] && shipment.shipping_items[0].tracking_number)) || null,
  };
}

/*
 * Procesa un pedido: resuelve SKUs con el `resolver` dado (mapa SKU->variantId),
 * construye el payload y, solo si BSALE_LIVE=true y dryRun=false, lo crea.
 * Devuelve un resumen con el payload (para inspección/dry-run).
 */
async function processOrder({ order, shipment, resolver, dryRun = true, state = loadState(), persist = true }) {
  const persistState = () => { if (persist) saveState(state); };
  const orderId = String(order.id);
  if (state.processed[orderId] && state.processed[orderId].documentId) {
    return { orderId, skipped: true, reason: "ya procesado", documentId: state.processed[orderId].documentId };
  }

  let built;
  try {
    built = buildPayload(order, shipment, resolver);
  } catch (err) {
    if (err.code === "SKU_MISSING") {
      logException(`pedido ML ${orderId}: ${err.message} — documento NO creado`);
      state.processed[orderId] = {
        at: nowIso(), exception: err.message,
        missingSkus: (err.missing || []).map((l) => l.sku),
        shipmentId: shipment ? shipment.id : null,
      };
      persistState();
      return { orderId, exception: err.message, payload: null, shipment: shipmentSummary(shipment) };
    }
    throw err;
  }

  const summary = shipmentSummary(shipment);
  if (dryRun || !CFG.bsaleLive) {
    state.processed[orderId] = {
      at: nowIso(), dryRun: true, documentId: null,
      shipmentId: shipment ? shipment.id : null, shipmentStatus: summary && summary.status,
    };
    persistState();
    return { orderId, dryRun: true, payload: built.payload, lines: built.lines, shipment: summary };
  }

  // En vivo: doble candado de idempotencia contra Bsale por referencia.
  const existing = await bsale.findDocumentByReference(orderId, CFG.bsaleDocumentTypeId);
  if (existing) {
    state.processed[orderId] = { at: nowIso(), documentId: existing, shipmentId: shipment ? shipment.id : null, via: "referencia existente" };
    persistState();
    return { orderId, skipped: true, reason: "documento ya existe en Bsale", documentId: existing, shipment: summary };
  }
  const doc = await bsale.createDocument(built.payload);
  state.processed[orderId] = {
    at: nowIso(), documentId: doc.id,
    shipmentId: shipment ? shipment.id : null, shipmentStatus: summary && summary.status,
  };
  persistState();
  return { orderId, documentId: doc.id, payload: built.payload, shipment: summary };
}

module.exports = { processOrder, buildPayload, extractLines, loadState, saveState, shipmentSummary, logException };
