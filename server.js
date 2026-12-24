"use strict";
/*
 * mercado-envios-bsale — Mercado Envíos para Bsale por API.
 *
 * Convierte pedidos de Mercado Libre con Mercado Envíos en documentos de
 * Bsale (un documento por pedido, espejo del programa probado de Walmart)
 * y amarra el envío (estado / etiqueta) a cada pedido.
 *
 * ETAPA 1: la API de ML aún no está liberada (app «Xira Moreka Nebro» sin
 * certificar). El cliente ML está implementado contra la documentación
 * oficial pero DESACTIVADO con ML_LIVE=false: el servicio corre en modo
 * simulación (dry-run) y ninguna llamada sale hacia ML ni se crea ningún
 * documento en Bsale (BSALE_LIVE=false). Al liberarse la API, activar es:
 * capturar App ID + Secret por la página segura, hacer el OAuth del
 * vendedor y encender las dos banderas (ver README).
 *
 * Sin dependencias externas (Node >= 18, usa fetch global).
 * Solo escucha en 127.0.0.1:3160. La exposición pública (callback OAuth y
 * notificaciones) irá por nginx, como se hizo con Amazon SP-API.
 *
 * Endpoints internos:
 *   GET  /health            -> estado, etapa, banderas y config faltante
 *   GET  /oauth/authorize   -> redirige a la autorización de ML (OAuth)
 *   GET  /oauth/callback    -> recibe el code, lo intercambia y persiste tokens
 *   POST /notifications     -> receptor de notificaciones de ML (orders/shipments)
 *   POST /sync/run          -> polling manual de pedidos pagados (o simulación)
 *   GET  /simulate          -> corre el pedido ficticio por el flujo (dry-run)
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const { CFG, ROOT, missingConfig } = require("./lib/env");
const ml = require("./lib/ml-client");
const bsale = require("./lib/bsale-client");
const flow = require("./lib/flow");
const { runSimulation } = require("./simulate-core");

const LOGS_DIR = path.join(ROOT, "logs");
const NOTIFICATIONS_LOG = path.join(LOGS_DIR, "notifications.jsonl");
const ts = () => new Date().toISOString();

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj, null, 2);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > 256 * 1024) { reject(new Error("cuerpo demasiado grande")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/* Polling de pedidos pagados -> flujo (solo corre con ML_LIVE=true). */
async function pollPaidOrders() {
  ml.assertLive();
  if (!CFG.mlSellerId) throw new Error("Falta ML_SELLER_ID (se llena con el OAuth)");
  const state = flow.loadState();
  const since = state.watermark || new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
  const skuMap = await bsale.buildSkuMap();
  let offset = 0;
  let processed = 0;
  let latest = since;
  for (;;) {
    const page = await ml.searchPaidOrdersSince(CFG.mlSellerId, since, { limit: 50, offset });
    const results = page.results || [];
    for (const order of results) {
      const shipment = order.shipping && order.shipping.id ? await ml.getShipment(order.shipping.id) : null;
      await flow.processOrder({ order, shipment, resolver: skuMap, dryRun: !CFG.bsaleLive, state });
      processed++;
      if (order.date_created && order.date_created > latest) latest = order.date_created;
    }
    offset += results.length;
    if (!results.length || offset >= (page.paging && page.paging.total ? page.paging.total : 0)) break;
  }
  state.watermark = latest;
  flow.saveState(state);
  return { processed, watermark: latest };
}

/* Procesa el recurso de una notificación de ML (orders_v2 / shipments). */
async function processNotification(note) {
  const resource = note.resource || "";
  const m = resource.match(/\/(orders|shipments)\/(\d+)/);
  if (!m) return { ignored: true, resource };
  if (m[1] === "orders") {
    const order = await ml.getOrder(m[2]);
    const shipment = order.shipping && order.shipping.id ? await ml.getShipment(order.shipping.id) : null;
    const skuMap = await bsale.buildSkuMap();
    return flow.processOrder({ order, shipment, resolver: skuMap, dryRun: !CFG.bsaleLive });
  }
  // shipments: se amarra el estado del envío al pedido ya registrado.
  const shipment = await ml.getShipment(m[2]);
  const state = flow.loadState();
  for (const rec of Object.values(state.processed)) {
    if (rec && String(rec.shipmentId) === String(shipment.id)) rec.shipmentStatus = shipment.status || rec.shipmentStatus;
  }
  flow.saveState(state);
  return { shipmentId: shipment.id, status: shipment.status || null };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  try {
    if (req.method === "GET" && url.pathname === "/health") {
      const missing = missingConfig();
      return sendJson(res, 200, {
        servicio: "mercado-envios-bsale",
        status: "ok",
        etapa: "etapa-1-simulacion",
        mlLive: CFG.mlLive,
        bsaleLive: CFG.bsaleLive,
        credenciales: missing.length ? "incompletas" : "configuradas",
        faltan: missing,
        configBsalePropuesta: {
          documentTypeId: CFG.bsaleDocumentTypeId,
          officeId: CFG.bsaleOfficeId,
          clientId: CFG.bsaleClientId || null,
          priceListId: CFG.bsalePriceListId,
          nota: "valores PROPUESTOS en el .env, pendientes de confirmación de Eduardo",
        },
        puerto: CFG.port,
        hora: ts(),
      });
    }

    if (req.method === "GET" && url.pathname === "/oauth/authorize") {
      try {
        const target = ml.buildAuthUrl(url.searchParams.get("state") || undefined);
        res.writeHead(302, { Location: target });
        return res.end();
      } catch (err) {
        return sendJson(res, 501, { ok: false, estado: "no disponible", detalle: err.message, codigo: err.code || null });
      }
    }

    if (req.method === "GET" && url.pathname === "/oauth/callback") {
      const code = url.searchParams.get("code");
      if (!code) return sendJson(res, 400, { ok: false, detalle: "falta el parámetro code" });
      try {
        const data = await ml.exchangeCode(code);
        const me = await ml.getMe().catch(() => null);
        return sendJson(res, 200, {
          ok: true,
          estado: "autorizado",
          sellerId: data.user_id || (me && me.id) || null,
          vendedor: me ? (me.nickname || null) : null,
          nota: "tokens persistidos en el .env del servidor (600); el access token se refresca solo",
        });
      } catch (err) {
        return sendJson(res, 501, { ok: false, estado: "OAuth no completado", detalle: err.message, codigo: err.code || null });
      }
    }

    if (req.method === "POST" && url.pathname === "/notifications") {
      const raw = await readBody(req);
      let note = null;
      try { note = JSON.parse(raw || "{}"); } catch (_) {}
      fs.mkdirSync(LOGS_DIR, { recursive: true });
      fs.appendFileSync(NOTIFICATIONS_LOG, JSON.stringify({ at: ts(), note }) + "\n");
      // ML exige responder 200 aunque el procesamiento falle; el detalle
      // queda en el log. Con ML_LIVE=false solo se registra la notificación.
      if (CFG.mlLive && note) {
        processNotification(note)
          .then((r) => console.log(`[${ts()}] notificación ${note.topic || ""} ${note.resource || ""} -> ${JSON.stringify(r).slice(0, 200)}`))
          .catch((err) => console.error(`[${ts()}] notificación con error: ${err.message}`));
      }
      return sendJson(res, 200, { received: true, mlLive: CFG.mlLive });
    }

    if (req.method === "POST" && url.pathname === "/sync/run") {
      if (!CFG.mlLive) {
        const sim = await runSimulation();
        return sendJson(res, 200, {
          modo: "simulacion",
          detalle: "ML_LIVE=false: no se consultó Mercado Libre; se corrió el pedido ficticio por el flujo en dry-run",
          simulacion: sim,
        });
      }
      const result = await pollPaidOrders();
      return sendJson(res, 200, { modo: "en vivo", ...result });
    }

    if (req.method === "GET" && url.pathname === "/simulate") {
      const sim = await runSimulation();
      return sendJson(res, 200, sim);
    }

    return sendJson(res, 404, { error: "ruta no encontrada", path: url.pathname });
  } catch (err) {
    console.error(`[${ts()}] ERROR ${req.method} ${url.pathname}: ${err.message}`);
    return sendJson(res, 500, { ok: false, estado: "error interno", detalle: err.message, codigo: err.code || null });
  }
});

server.listen(CFG.port, CFG.host, () => {
  console.log(`[${ts()}] mercado-envios-bsale escuchando en http://${CFG.host}:${CFG.port} (ML_LIVE=${CFG.mlLive}, BSALE_LIVE=${CFG.bsaleLive})`);
  if (CFG.mlLive) {
    const minutes = Math.max(1, CFG.pollIntervalMinutes);
    setInterval(() => {
      pollPaidOrders()
        .then((r) => console.log(`[${ts()}] polling: ${r.processed} pedidos, marca de agua ${r.watermark}`))
        .catch((err) => console.error(`[${ts()}] polling con error: ${err.message}`));
    }, minutes * 60 * 1000);
    console.log(`[${ts()}] polling activo cada ${minutes} min`);
  }
});
