"use strict";
/*
 * simulate-core.js — modo simulación verificable (sin credenciales, sin red).
 *
 * Recorre el flujo COMPLETO con datos 100% ficticios:
 *   Escenario A: pedido ML simulado con un envío de Mercado Envíos cuyos
 *     SKUs existen en el mapa ficticio -> se construye el payload EXACTO
 *     que se enviaría a Bsale (dry-run: NO se crea ningún documento).
 *   Escenario B: el mismo pedido pero con un SKU que no existe en Bsale
 *     -> se verifica la ruta de excepción (no se crea nada a medias y la
 *     excepción queda registrada en logs/exceptions.log).
 *   Escenario C: se verifica que el cliente ML se niega a llamar a
 *     Mercado Libre mientras ML_LIVE=false.
 *
 * Los variantId del mapa ficticio están marcados como SIMULADOS (990001+):
 * no corresponden a variantes reales de Bsale.
 */
const flow = require("./lib/flow");
const ml = require("./lib/ml-client");

const SIM_ORDER_ID = "2000000999999001";
const SIM_SHIPMENT_ID = "4000999999001";

/* Mapa ficticio SKU -> variantId (SOLO simulación). */
const SIM_SKU_MAP = {
  "AU-12": 990001, // SIMULADO
  "405": 990002,   // SIMULADO
};

function simOrder(extraItem) {
  const items = [
    {
      item: { id: "MLM1000000001", title: "Adaptador de audio USB-C a 3.5mm Moreka AU-12 (SIMULADO)", seller_sku: "AU-12" },
      quantity: 2,
      unit_price: 199.0,
      full_unit_price: 199.0,
    },
    {
      item: { id: "MLM1000000002", title: "Bocina Bluetooth Moreka 405 (SIMULADO)", seller_sku: "405" },
      quantity: 1,
      unit_price: 549.0,
      full_unit_price: 549.0,
    },
  ];
  if (extraItem) items.push(extraItem);
  return {
    id: SIM_ORDER_ID,
    status: "paid",
    date_created: "2026-12-24T10:15:00.000-06:00",
    buyer: { id: 900000001, nickname: "COMPRADOR_SIMULADO" },
    shipping: { id: SIM_SHIPMENT_ID },
    order_items: items,
    total_amount: items.reduce((a, i) => a + i.unit_price * i.quantity, 0),
  };
}

const SIM_SHIPMENT = {
  id: SIM_SHIPMENT_ID,
  status: "ready_to_ship",
  substatus: "ready_to_print",
  logistic_type: "fulfillment",
  tracking_number: null,
  receiver_address: {
    receiver_name: "Comprador Simulado",
    address_line: "Calle Ficticia 123",
    zip_code: "44100",
    city: { name: "Guadalajara" },
    state: { name: "Jalisco" },
    neighborhood: { name: "Centro" },
  },
};

async function runSimulation() {
  const state = { watermark: null, processed: {} }; // estado en memoria: no toca state/state.json

  // Escenario A: flujo completo en dry-run.
  const a = await flow.processOrder({
    order: simOrder(), shipment: SIM_SHIPMENT, resolver: SIM_SKU_MAP, dryRun: true, state, persist: false,
  });

  // Escenario B: un SKU inexistente -> excepción, sin documento.
  const b = await flow.processOrder({
    order: {
      ...simOrder({
        item: { id: "MLM1000000003", title: "Producto sin SKU en Bsale (SIMULADO)", seller_sku: "SKU-INEXISTENTE-SIM" },
        quantity: 1,
        unit_price: 99.0,
        full_unit_price: 99.0,
      }),
      id: "2000000999999002",
    },
    shipment: SIM_SHIPMENT, resolver: SIM_SKU_MAP, dryRun: true, state, persist: false,
  });

  // Escenario C: el cliente ML debe negarse con ML_LIVE=false.
  let mlGate = null;
  try {
    await ml.getShipment(SIM_SHIPMENT_ID);
    mlGate = { bloqueado: false, detalle: "ERROR: la llamada NO fue bloqueada" };
  } catch (err) {
    mlGate = { bloqueado: err.code === "ML_NOT_LIVE", codigo: err.code || null, detalle: err.message };
  }

  return {
    modo: "simulacion (dry-run): no se llamó a Mercado Libre ni se creó nada en Bsale",
    escenarioA_flujoCompleto: {
      pedido: a.orderId,
      dryRun: true,
      envioMercadoEnvios: a.shipment,
      payloadExactoBsale: a.payload,
    },
    escenarioB_skuInexistente: {
      pedido: b.orderId,
      excepcion: b.exception || null,
      payload: b.payload,
      nota: "la excepción también quedó escrita en logs/exceptions.log",
    },
    escenarioC_banderaML: mlGate,
    mapaSkuSimulado: SIM_SKU_MAP,
  };
}

module.exports = { runSimulation, SIM_SKU_MAP, SIM_ORDER_ID, SIM_SHIPMENT_ID };
