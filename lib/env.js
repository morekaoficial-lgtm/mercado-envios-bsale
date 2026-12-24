"use strict";
/*
 * env.js — carga del .env y configuración del servicio (sin dependencias).
 * Compartido por server.js y simulate.js.
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const ENV_FILE = path.join(ROOT, ".env");

(function loadEnv() {
  try {
    const raw = fs.readFileSync(ENV_FILE, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const i = t.indexOf("=");
      if (i < 0) continue;
      const k = t.slice(0, i).trim();
      const v = t.slice(i + 1).trim();
      if (!(k in process.env)) process.env[k] = v;
    }
  } catch (_) {
    /* sin .env: arranca igual, reportando «sin credenciales» */
  }
})();

const bool = (v) => String(v || "").trim().toLowerCase() === "true";
const intOr = (v, d) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : d;
};

const CFG = {
  // Mercado Libre
  mlAppId: (process.env.ML_APP_ID || "").trim(),
  mlClientSecret: (process.env.ML_CLIENT_SECRET || "").trim(),
  mlRedirectUri: (process.env.ML_REDIRECT_URI || "").trim(),
  mlAccessToken: (process.env.ML_ACCESS_TOKEN || "").trim(),
  mlRefreshToken: (process.env.ML_REFRESH_TOKEN || "").trim(),
  mlSellerId: (process.env.ML_SELLER_ID || "").trim(),
  mlLive: bool(process.env.ML_LIVE),
  mlAuthBase: "https://auth.mercadolibre.com.mx",
  mlApiBase: "https://api.mercadolibre.com",
  pollIntervalMinutes: intOr(process.env.POLL_INTERVAL_MINUTES, 15),

  // Bsale
  bsaleToken: (process.env.BSALE_ACCESS_TOKEN || "").trim(),
  bsaleBaseUrl: (process.env.BSALE_BASE_URL || "https://api.bsale.io").replace(/\/+$/, ""),
  bsaleDocumentTypeId: intOr(process.env.BSALE_DOCUMENT_TYPE_ID, 0),
  bsaleOfficeId: intOr(process.env.BSALE_OFFICE_ID, 0),
  bsaleClientId: intOr(process.env.BSALE_CLIENT_ID, 0),
  bsalePriceListId: intOr(process.env.BSALE_PRICE_LIST_ID, 0),
  bsaleLive: bool(process.env.BSALE_LIVE),

  // Escucha
  host: process.env.HOST || "127.0.0.1",
  port: intOr(process.env.PORT, 3160),
};

function missingConfig() {
  const missing = [];
  if (!CFG.mlAppId) missing.push("ML_APP_ID");
  if (!CFG.mlClientSecret) missing.push("ML_CLIENT_SECRET");
  if (!CFG.mlRedirectUri) missing.push("ML_REDIRECT_URI");
  if (!CFG.mlAccessToken && !CFG.mlRefreshToken) missing.push("ML_ACCESS_TOKEN/ML_REFRESH_TOKEN (OAuth del vendedor sin hacer)");
  if (!CFG.bsaleToken) missing.push("BSALE_ACCESS_TOKEN");
  if (!CFG.bsaleClientId) missing.push("BSALE_CLIENT_ID (cliente Bsale del canal ML, por definir)");
  return missing;
}

/* Reescribe una clave del .env preservando el resto (p. ej. tokens rotados). */
function writeEnvValue(key, value) {
  if (/[\r\n]/.test(value)) throw new Error("valor con saltos de línea no permitido");
  let text = "";
  try { text = fs.readFileSync(ENV_FILE, "utf8"); } catch (_) {}
  const lines = text.split(/\r?\n/);
  let done = false;
  const out = lines.map((line) => {
    const m = line.match(/^([A-Z_]+)=/);
    if (m && m[1] === key) { done = true; return `${key}=${value}`; }
    return line;
  });
  if (!done) out.push(`${key}=${value}`);
  fs.writeFileSync(ENV_FILE, out.join("\n"), { mode: 0o600 });
  try { fs.chmodSync(ENV_FILE, 0o600); } catch (_) {}
  process.env[key] = value;
}

module.exports = { CFG, ROOT, ENV_FILE, missingConfig, writeEnvValue };
