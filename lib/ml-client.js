"use strict";
/*
 * ml-client.js — cliente de la API de Mercado Libre, estructurado contra la
 * documentación oficial pública (developers.mercadolibre.com.mx):
 *   - Autenticación y autorización (OAuth 2.0): URL de autorización en
 *     auth.mercadolibre.com.mx/authorization, intercambio de code y refresh
 *     en POST /oauth/token. El access token dura 6 horas; cada refresh
 *     ROTA el refresh token (el nuevo se persiste en el .env).
 *   - Órdenes: GET /orders/{id}, GET /orders/search, GET /packs/{id}.
 *   - Mercado Envíos: GET /shipments/{id}, GET /shipments/{id}/history,
 *     GET /shipments/{id}/labels?response_type=pdf|zpl2,
 *     GET /shipments/{id}/costs.
 *
 * TODAS las llamadas reales están detrás de la bandera ML_LIVE: con
 * ML_LIVE=false, cualquier intento lanza un error ML_NOT_LIVE y no sale
 * ningún paquete hacia Mercado Libre. Las credenciales de la app
 * («Xira Moreka Nebro», Client ID 445453163127162) aún no están liberadas.
 */
const { CFG, writeEnvValue } = require("./env");

function notLiveError() {
  const e = new Error("ML_LIVE=false: las llamadas a Mercado Libre están desactivadas (modo simulación)");
  e.code = "ML_NOT_LIVE";
  return e;
}
function assertLive() {
  if (!CFG.mlLive) throw notLiveError();
}
function assertAppCredentials() {
  if (!CFG.mlAppId || !CFG.mlClientSecret) {
    const e = new Error("Faltan ML_APP_ID / ML_CLIENT_SECRET en el .env (app de ML aún no certificada)");
    e.code = "ML_NO_APP_CREDENTIALS";
    throw e;
  }
}

/* URL a la que se manda al vendedor para autorizar la app (OAuth). */
function buildAuthUrl(state) {
  assertAppCredentials();
  if (!CFG.mlRedirectUri) throw new Error("Falta ML_REDIRECT_URI en el .env");
  const q = new URLSearchParams({
    response_type: "code",
    client_id: CFG.mlAppId,
    redirect_uri: CFG.mlRedirectUri,
  });
  if (state) q.set("state", state);
  return `${CFG.mlAuthBase}/authorization?${q.toString()}`;
}

async function tokenRequest(form) {
  assertLive();
  assertAppCredentials();
  const resp = await fetch(`${CFG.mlApiBase}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(form),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.access_token) {
    throw new Error(`ML /oauth/token falló (HTTP ${resp.status}): ${data.message || data.error || "sin detalle"}`);
  }
  return data;
}

/* Intercambia el code del callback por tokens y los persiste en el .env. */
async function exchangeCode(code) {
  const data = await tokenRequest({
    grant_type: "authorization_code",
    client_id: CFG.mlAppId,
    client_secret: CFG.mlClientSecret,
    code,
    redirect_uri: CFG.mlRedirectUri,
  });
  persistTokens(data);
  return data;
}

function persistTokens(data) {
  if (data.access_token) { writeEnvValue("ML_ACCESS_TOKEN", data.access_token); CFG.mlAccessToken = data.access_token; }
  if (data.refresh_token) { writeEnvValue("ML_REFRESH_TOKEN", data.refresh_token); CFG.mlRefreshToken = data.refresh_token; }
  if (data.user_id) { writeEnvValue("ML_SELLER_ID", String(data.user_id)); CFG.mlSellerId = String(data.user_id); }
  tokenCache = { accessToken: data.access_token || null, expiresAt: Date.now() + (data.expires_in || 21600) * 1000 };
}

/* Access token vigente: usa el del .env y lo refresca si está por vencer. */
let tokenCache = { accessToken: null, expiresAt: 0 };
async function getAccessToken() {
  assertLive();
  const now = Date.now();
  if (tokenCache.accessToken && now < tokenCache.expiresAt - 60_000) return tokenCache.accessToken;
  if (CFG.mlAccessToken && !tokenCache.accessToken) {
    // Primer uso tras arranque: se acepta el token del .env; si ML lo
    // rechaza (401), apiGet reintenta una vez tras refrescar.
    tokenCache = { accessToken: CFG.mlAccessToken, expiresAt: now + 5 * 60_000 };
    return tokenCache.accessToken;
  }
  if (!CFG.mlRefreshToken) throw new Error("No hay ML_REFRESH_TOKEN: falta hacer el OAuth del vendedor");
  const data = await tokenRequest({
    grant_type: "refresh_token",
    client_id: CFG.mlAppId,
    client_secret: CFG.mlClientSecret,
    refresh_token: CFG.mlRefreshToken,
  });
  persistTokens(data);
  return data.access_token;
}

async function apiGet(resource, { binary = false } = {}) {
  assertLive();
  let token = await getAccessToken();
  const doFetch = (t) => fetch(`${CFG.mlApiBase}${resource}`, {
    headers: { Authorization: `Bearer ${t}`, Accept: binary ? "*/*" : "application/json" },
  });
  let resp = await doFetch(token);
  if (resp.status === 401 && CFG.mlRefreshToken) {
    tokenCache = { accessToken: null, expiresAt: 0 };
    token = await getAccessToken();
    resp = await doFetch(token);
  }
  if (!resp.ok) {
    const detalle = await resp.text().catch(() => "");
    throw new Error(`ML GET ${resource} falló (HTTP ${resp.status}): ${detalle.slice(0, 300)}`);
  }
  if (binary) {
    const buf = Buffer.from(await resp.arrayBuffer());
    return { buffer: buf, contentType: resp.headers.get("content-type") || "application/octet-stream" };
  }
  return resp.json();
}

/* --- Órdenes y packs --- */
const getOrder = (orderId) => apiGet(`/orders/${orderId}`);
const getPack = (packId) => apiGet(`/packs/${packId}`);
const getMe = () => apiGet("/users/me");

/* Pedidos pagados del vendedor desde una fecha ISO (para el polling). */
async function searchPaidOrdersSince(sellerId, sinceIso, { limit = 50, offset = 0 } = {}) {
  const q = new URLSearchParams({
    seller: String(sellerId),
    "order.status": "paid",
    "order.date_created.from": sinceIso,
    sort: "date_asc",
    limit: String(limit),
    offset: String(offset),
  });
  return apiGet(`/orders/search?${q.toString()}`);
}

/* --- Mercado Envíos --- */
const getShipment = (shipmentId) => apiGet(`/shipments/${shipmentId}`);
const getShipmentHistory = (shipmentId) => apiGet(`/shipments/${shipmentId}/history`);
const getShipmentCosts = (shipmentId) => apiGet(`/shipments/${shipmentId}/costs`);
/* Etiqueta de envío: response_type=pdf (carta) o zpl2 (térmica), según doc. */
const getShipmentLabel = (shipmentId, format = "pdf") =>
  apiGet(`/shipments/${shipmentId}/labels?response_type=${encodeURIComponent(format)}`, { binary: true });

module.exports = {
  buildAuthUrl,
  exchangeCode,
  getAccessToken,
  getOrder,
  getPack,
  getMe,
  searchPaidOrdersSince,
  getShipment,
  getShipmentHistory,
  getShipmentCosts,
  getShipmentLabel,
  assertLive,
};
