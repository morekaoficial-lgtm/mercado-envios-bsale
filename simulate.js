"use strict";
/*
 * simulate.js — corre la simulación desde consola:
 *   node simulate.js
 * Imprime el payload EXACTO que el flujo enviaría a Bsale para el pedido
 * ficticio (dry-run: no crea documentos ni llama a Mercado Libre).
 */
const { runSimulation } = require("./simulate-core");

runSimulation()
  .then((result) => {
    console.log(JSON.stringify(result, null, 2));
  })
  .catch((err) => {
    console.error("Simulación falló:", err);
    process.exit(1);
  });
