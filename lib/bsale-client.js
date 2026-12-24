"use strict";
/*
 * bsale-client.js — lado Bsale del flujo (API real de Bsale, api.bsale.io).
 *
 * El token llega por el .env del servicio (BSALE_ACCESS_TOKEN): es el mismo
 * token que ya usan otros servicios del servidor; se copia a este .env en la
 * activación por el proceso seguro del servidor (nunca viaja por el repo).
 *
 * Resolución SKU -> variantId: se pagina TODA la tabla de variantes y se
 * filtra localmente por `code` (mismo enfoque probado del programa de
 * Walmart: varios filtros de la API de Bsale se ignoran, p. ej. el de
 * stocks por variantId). La caché vive en state/sku-cache.json (TTL 12 h).
 *
 * La CREACIÓN de documentos está detrás de BSALE_LIVE: con false, ninguna
 * función de este módulo hace POST a Bsale.
 */
const fs = require("fs");
const path = require("path");
const { CFG, ROOT } = require("./env");

const STATE_DIR = path.join(ROOT, "state");
const SKU_CACHE_FILE = path.join(STATE_DIR, "sku-cache.json");
const SKU_CACHE_TTL_MS = 12 * 3600 * 1000;

function assertToken() {
  if (!CFG.bsaleToken) {
    const e = new Error("Falta BSALE_ACCESS_TOKEN en el .env del servicio");
    e.code = "BSALE_NO_TOKEN";
    throw e;
  }
}

async function bsaleRequest(method, resource, body) {
  assertToken();
  const resp = await fetch(`${CFG.bsaleBaseUrl}${resource}`, {
    method,
    headers: {
      access_token: CFG.bsaleToken,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await resp.json().catch(() => ({}));
  return { status: resp.status, data };
}

/* Mapa SKU (variant.code) -> variant.id, paginando toda la tabla. */
async function buildSkuMap({ force = false } = {}) {
  if (!force) {
    try {
      const cache = JSON.parse(fs.readFileSync(SKU_CACHE_FILE, "utf8"));
      if (cache && cache.builtAt && Date.now() - cache.builtAt < SKU_CACHE_TTL_MS && cache.map) {
        return cache.map;
      }
    } catch (_) { /* sin caché válida: se reconstruye */ }
  }
  const map = {};
  const limit = 50;
  let offset = 0;
  let total = Infinity;
  while (offset < total) {
    const { status, data } = await bsaleRequest("GET", `/v1/variants.json?limit=${limit}&offset=${offset}`);
    if (status !== 200) {
      throw new Error(`Bsale variants HTTP ${status}: ${JSON.stringify(data).slice(0, 300)}`);
    }
    total = typeof data.count === "number" ? data.count : (data.items || []).length;
    for (const v of data.items || []) {
      if (v && v.code != null && v.id != null) map[String(v.code)] = v.id;
    }
    offset += limit;
    if (!(data.items || []).length) break;
  }
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(SKU_CACHE_FILE, JSON.stringify({ builtAt: Date.now(), map }, null, 2));
  return map;
}

/* Idempotencia contra Bsale: ¿ya existe un documento con esta referencia? */
async function findDocumentByReference(referenceNumber, documentTypeId) {
  const q = new URLSearchParams({
    referencenumber: String(referenceNumber),
    documenttypeid: String(documentTypeId),
  });
  const { status, data } = await bsaleRequest("GET", `/v1/documents.json?${q.toString()}`);
  if (status === 200 && data && Number(data.count) > 0) {
    const items = data.items || [];
    return items.length ? items[0].id : null;
  }
  return null;
}

/* Crea el documento. SOLO se invoca desde el flujo cuando BSALE_LIVE=true. */
async function createDocument(payload) {
  if (!CFG.bsaleLive) {
    const e = new Error("BSALE_LIVE=false: creación de documentos desactivada (dry-run)");
    e.code = "BSALE_NOT_LIVE";
    throw e;
  }
  const { status, data } = await bsaleRequest("POST", "/v1/documents.json", payload);
  if ((status === 200 || status === 201) && data && data.id) return data;
  throw new Error(`Bsale POST /v1/documents.json rechazado (HTTP ${status}): ${JSON.stringify(data).slice(0, 300)}`);
}

module.exports = { buildSkuMap, findDocumentByReference, createDocument, bsaleRequest };
