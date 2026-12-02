import test from "node:test";
import assert from "node:assert/strict";

import { validarSoloVisceras } from "../src/shared/soloVisceras.js";
import { detalleNotas } from "../src/shared/siesaEntrada.js";
import { alFinalizar } from "../src/services/preliquidacionInmediato.js";

const carne = (cantidad) => ({ tipo: "carne", cantidad });
const vicera = (cantidad) => ({ tipo: "vicera", cantidad });

test("solo vísceras: res con vísceras y cortes en 0 se puede cerrar", () => {
  assert.equal(validarSoloVisceras({ especie: "res", items: [carne(0), vicera(12.4), vicera(0)] }), null);
});

test("solo vísceras: un corte con cantidad lo impide", () => {
  assert.match(validarSoloVisceras({ especie: "res", items: [carne(3), vicera(2)] }), /no lleva cortes/);
});

test("solo vísceras: sin ninguna víscera digitada no cierra", () => {
  assert.match(validarSoloVisceras({ especie: "res", items: [carne(0), vicera(0)] }), /Digite las vísceras/);
});

test("solo vísceras: cerdo no aplica", () => {
  assert.match(validarSoloVisceras({ especie: "cerdo", items: [vicera(1)] }), /res/);
});

test("notas del CEI: una recepción de solo vísceras se marca como anticipada", () => {
  assert.equal(
    detalleNotas({ id: 240, solo_visceras: true }, { nombre: "Girardota Llano" }),
    "VISCERAS ANTICIPADAS - RECEPCION #240 Girardota Llano",
  );
  assert.equal(detalleNotas({ id: 241 }, { nombre: "Girardota Llano" }), "RECEPCION #241 Girardota Llano");
});

test("al cerrar, una recepción de solo vísceras no se vincula a la preliquidación", async () => {
  let vinculos = 0;
  const r = await alFinalizar(
    { id: 240, especie: "res", solo_visceras: true },
    { inicioPeticion: Date.now() },
    {
      motivoApagado: () => null,
      vincularRecepcion: async () => {
        vinculos += 1;
        return { resultado: "vinculada" };
      },
      log: { error() {}, info() {}, warn() {} },
    },
  );
  assert.equal(r, null);
  assert.equal(vinculos, 0);
});
