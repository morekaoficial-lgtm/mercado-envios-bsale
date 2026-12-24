# mercado-envios-bsale

Servicio que conecta **Mercado Envíos (Mercado Libre) con Bsale por API**: cada
pedido de Mercado Libre con envío de Mercado Envíos se convierte en **un
documento de Bsale** (espejo del programa probado `walmart-pedidos-bsale`) y el
envío — estado, historial y etiqueta — queda amarrado a su pedido.

> **ETAPA 1 (24 dic 2026): construcción sin credenciales vivas.** La API de
> Mercado Libre aún no está liberada del lado de ML: la app **«Xira Moreka
> Nebro»** (Client ID `445453163127162`) sigue «no certificada» y la Secret
> Key requiere un paso de Eduardo. Por eso el servicio corre en **modo
> simulación**: el cliente de ML está implementado contra la documentación
> oficial pero desactivado con `ML_LIVE=false`, y el lado Bsale solo hace
> dry-run (`BSALE_LIVE=false`). Al liberarse la API, activar es capturar
> credenciales y encender las banderas — no hay que construir nada más.

## Arquitectura

- Node.js sin dependencias (Node >= 18, `fetch` global), proceso PM2
  `mercado-envios-bsale`, escucha interna `127.0.0.1:3160`.
- `server.js` — HTTP interno: health, OAuth, notificaciones, polling manual.
- `lib/ml-client.js` — cliente de la API de ML (OAuth + órdenes + envíos).
- `lib/bsale-client.js` — cliente de la API de Bsale (mapa SKU→variante,
  búsqueda por referencia, creación de documentos).
- `lib/flow.js` — el flujo pedido ML → documento Bsale, con idempotencia.
- `simulate.js` / `simulate-core.js` — simulación verificable con datos
  ficticios (dry-run completo, sin red y sin crear nada).

### Endpoints internos

| Ruta | Qué hace |
|---|---|
| `GET /health` | Estado, etapa, banderas y configuración faltante. |
| `GET /oauth/authorize` | Redirige (302) a la autorización OAuth de ML. |
| `GET /oauth/callback` | Recibe el `code`, lo intercambia por tokens y los persiste en el `.env`. |
| `POST /notifications` | Receptor de notificaciones de ML (`orders_v2`, `shipments`); registra en `logs/notifications.jsonl` y, en vivo, procesa el recurso. Responde siempre 200, como exige ML. |
| `POST /sync/run` | Con `ML_LIVE=false` corre la simulación; en vivo hace polling de pedidos pagados desde la marca de agua. |
| `GET /simulate` | Corre el pedido ficticio por el flujo y devuelve el payload exacto de Bsale. |

En vivo, además, un temporizador hace polling cada `POLL_INTERVAL_MINUTES`
(15 por defecto, la cadencia del programa de Walmart).

### Cliente de Mercado Libre (según documentación oficial)

- **OAuth 2.0**: autorización en `auth.mercadolibre.com.mx/authorization`
  (`response_type=code`), intercambio y refresh en
  `POST https://api.mercadolibre.com/oauth/token`. El access token dura
  **6 horas**; cada refresh **rota** el refresh token y el servicio persiste
  el nuevo en el `.env` automáticamente.
- **Órdenes**: `GET /orders/{id}`, `GET /orders/search?seller=…&order.status=paid`,
  `GET /packs/{id}` (los pedidos de un pack comparten envío).
- **Mercado Envíos**: `GET /shipments/{id}` (estado y datos del envío),
  `GET /shipments/{id}/history` (historial de estados),
  `GET /shipments/{id}/labels?response_type=pdf` (etiqueta; también `zpl2`
  para impresora térmica), `GET /shipments/{id}/costs`.
- Todas las llamadas pasan por un candado: con `ML_LIVE=false` lanzan
  `ML_NOT_LIVE` y **no sale ningún paquete** hacia Mercado Libre.

### Lado Bsale

- Token por `.env` (`BSALE_ACCESS_TOKEN`): el mismo token que ya usan otros
  servicios del servidor; se copia a este `.env` en la activación por el
  proceso seguro del servidor. **Nunca viaja por este repo.**
- **SKU ML = SKU Bsale** (`seller_sku` de la orden). La resolución
  SKU→variantId pagina **toda** la tabla `/v1/variants.json` y filtra
  localmente por `code` (enfoque probado en Walmart: varios filtros de la
  API de Bsale se ignoran). Caché en `state/sku-cache.json`, TTL 12 h.
- **Un documento por pedido.** Si un solo SKU no existe en Bsale, el
  documento **no se crea a medias**: la excepción se escribe en
  `logs/exceptions.log` y el pedido queda marcado en el estado.
- Precios: Bsale pide valores **netos**; el `unit_price` de ML viene con
  IVA → `netValue = unit_price / 1.16` (mismo criterio que Walmart).
- **Idempotencia doble**: estado local (`state/state.json`: marca de agua +
  pedidos procesados con su `documentId` y `shipmentId`) y, en vivo,
  búsqueda del documento en Bsale por número de referencia antes de crear.
- El payload lleva: dirección del receptor (de `shipment.receiver_address`),
  nombre del receptor en el atributo dinámico 11 («Nombre Contacto», el del
  programa de Walmart — confirmar para ML en la activación), referencia con
  el ID del pedido y `salesId = "ML" + order.id`.

## Variables de entorno

Ver `.env.example`. Resumen: `ML_APP_ID`, `ML_CLIENT_SECRET`,
`ML_REDIRECT_URI`, `ML_ACCESS_TOKEN`, `ML_REFRESH_TOKEN`, `ML_SELLER_ID`,
`ML_LIVE`, `POLL_INTERVAL_MINUTES`, `BSALE_ACCESS_TOKEN`, `BSALE_BASE_URL`,
`BSALE_DOCUMENT_TYPE_ID`, `BSALE_OFFICE_ID`, `BSALE_CLIENT_ID`,
`BSALE_PRICE_LIST_ID`, `BSALE_LIVE`, `HOST`, `PORT`.

## Decisiones pendientes (NO asumidas — confirmar con Eduardo)

Este servicio es para el canal **Bsale / .tienda**: los pedidos ML que entran
por la tienda de **Shopify ya fluyen por otro canal** y no deben duplicarse.
Antes de encender `BSALE_LIVE` hay que confirmar:

1. **Tipo de documento**: propuesta `75` («Pedido ML», ya existe en Bsale).
2. **Oficina que descuenta el stock**: propuesta `2` (Madero, la de los demás
   marketplaces y la fase 1 definida para canales nuevos). **Duda abierta**:
   si los pedidos de este canal deben salir de la oficina de la tienda en
   línea (.tienda) en vez de Madero, se cambia la variable y listo.
3. **Cliente Bsale del canal**: falta definir el registro de cliente genérico
   para pedidos ML de este canal (Walmart usa el suyo, `960`). `BSALE_CLIENT_ID`
   quedó vacío a propósito: `/health` lo reporta como faltante.
4. **Lista de precios**: propuesta `16` («Mercado libre»). Ojo: el flujo hoy
   toma el precio del pedido de ML (÷1.16), como Walmart; si la lista 16 debe
   mandar el precio, es un ajuste de etapa 2.
5. **Atributo de nombre y código CPE de la referencia**: se copiaron los del
   programa de Walmart (atributo 11, CPE 20); confirmar que aplican igual
   para documentos ML.

Los valores propuestos 1, 2 y 4 ya vienen en el `.env` del servidor para que
el dry-run muestre el payload con la configuración propuesta.

## Qué falta EXACTAMENTE para activar en vivo

1. **Mercado Libre libera la app** «Xira Moreka Nebro» (pasa a certificada).
   La **Secret Key** requiere el paso de seguridad que solo Eduardo aprueba
   en su sesión de ML.
2. **Captura segura de credenciales**: con la app certificada, Eduardo
   captura **App ID + Secret Key** en la página segura de un solo uso (la
   receta ya probada con Amazon SP-API: página en
   `webhook.shopyenterprise.com` que escribe directo al `.env` de este
   servicio y se autodestruye). Nunca por chat ni por el repo.
3. **Redirect URI pública**: registrar en la app de ML la URL
   `https://webhook.shopyenterprise.com/mercado-envios/oauth/callback` y
   exponerla en nginx hacia `127.0.0.1:3160` (mismo patrón que la captura de
   Amazon; también se registrará ahí la URL de notificaciones
   `…/mercado-envios/notifications` en la app).
4. **Autorización OAuth del vendedor**: Eduardo abre `/oauth/authorize`,
   inicia sesión en ML y acepta; el servicio guarda access/refresh token y
   el `seller_id` solos.
5. **Token de Bsale**: copiar el `BSALE_ACCESS_TOKEN` existente (de los
   `.env` de otros servicios del servidor) al `.env` de este servicio, en el
   servidor mismo.
6. **Confirmar las decisiones pendientes** de arriba (documento, oficina,
   cliente, lista) y ajustar el `.env`.
7. **Encendido por pasos**: primero `ML_LIVE=true` con `BSALE_LIVE=false`
   (lee pedidos reales, sigue en dry-run: se verifica el payload contra
   pedidos de verdad), y al validar, `BSALE_LIVE=true`.

### Pasos que requieren a Eduardo

- El paso de seguridad de la **Secret Key** en Mercado Libre (solo él).
- La **captura** de App ID + Secret en la página segura.
- La **autorización OAuth** con su cuenta de vendedor.
- **Confirmar** documento / oficina / cliente / lista de precios.

## Simulación (dry-run verificado)

`node simulate.js` (o `GET /simulate`) recorre el flujo con datos ficticios:

- **Escenario A** — pedido ML simulado (`2000000999999001`) con envío de
  Mercado Envíos (`4000999999001`, `ready_to_ship`) y dos SKUs del mapa
  ficticio (AU-12 ×2 a $199.00 y 405 ×1 a $549.00): construye el payload
  exacto de Bsale sin crear nada.
- **Escenario B** — el mismo pedido con un SKU inexistente
  (`SKU-INEXISTENTE-SIM`): el flujo **no crea** documento y registra la
  excepción en `logs/exceptions.log`.
- **Escenario C** — se verifica que el cliente ML **se niega** a llamar a
  Mercado Libre con `ML_LIVE=false` (error `ML_NOT_LIVE`).

Salida real de la corrida en el servidor: ver `dry-run-output.txt` en esta
carpeta del servidor (y el resumen en el reporte de la etapa 1).

## Operación

- Logs: PM2 (`pm2 logs mercado-envios-bsale`) y `logs/` del servicio
  (`notifications.jsonl`, `exceptions.log`).
- Estado: `state/state.json` (marca de agua y pedidos procesados) y
  `state/sku-cache.json`. La simulación **no** escribe el estado.
- Supervisión manual, como el resto de los servicios del droplet.
