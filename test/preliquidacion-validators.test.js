import test from "node:test";
import assert from "node:assert/strict";

import { validators } from "../src/middleware/validators.js";

// preliqDinero: número o texto numérico no negativo. Se prueba a través de
// guardarConfigPreliquidacion ({ servicio_por_animal }) y guardarGastosPreliquidacion.

function correr(validador, body) {
  const req = { body };
  let error;
  validador(req, {}, (e) => {
    error = e;
  });
  return { error, body: req.body };
}

const config = (valor) => correr(validators.guardarConfigPreliquidacion, { servicio_por_animal: valor });

test("preliqDinero: acepta texto numérico entero y decimal", () => {
  assert.equal(config("1500000").error, undefined);
  assert.equal(config("12.5").error, undefined);
});

test("preliqDinero: acepta números", () => {
  assert.equal(config(1500000).error, undefined);
  assert.equal(config(0).error, undefined);
});

test("preliqDinero: rechaza texto no numérico y vacío", () => {
  assert.ok(config("abc").error);
  assert.ok(config("").error);
  assert.ok(config("12.").error);
  assert.ok(config("d").error);
});

test("preliqDinero: rechaza negativos", () => {
  assert.ok(config(-1).error);
  assert.ok(config("-5").error);
});

test("guardarGastosPreliquidacion: el valor de cada fila pasa por preliqDinero", () => {
  const ok = correr(validators.guardarGastosPreliquidacion, {
    filas: [{ concepto: "Transporte", valor: "1500000", signo: 1 }],
  });
  assert.equal(ok.error, undefined);
  const mal = correr(validators.guardarGastosPreliquidacion, {
    filas: [{ concepto: "Transporte", valor: "abc", signo: 1 }],
  });
  assert.ok(mal.error);
});

// ─── kilos_totales (res) ───────────────────────────────────────────────────

const crearPreliq = (extra) => correr(validators.crearPreliquidacion, { especie: "res", animales: 10, ...extra });

test("kilos_totales: acepta número o texto > 0 con hasta dos decimales, y es opcional", () => {
  assert.equal(crearPreliq({}).error, undefined);
  assert.equal(crearPreliq({ kilos_totales: 2500 }).error, undefined);
  assert.equal(crearPreliq({ kilos_totales: "2500.5" }).error, undefined);
  assert.equal(crearPreliq({ kilos_totales: null }).error, undefined);
});

test("kilos_totales: rechaza cero, negativos, texto, más de dos decimales y valores fuera de NUMERIC(12,2)", () => {
  for (const malo of [0, "0", -1, "-5", "abc", "", "10.123", 10.123, 1e10, "12345678901"]) {
    assert.ok(crearPreliq({ kilos_totales: malo }).error, String(malo));
  }
});

test("kilos_totales: en crear solo con especie res", () => {
  const e = correr(validators.crearPreliquidacion, { especie: "cerdo", animales: 10, kilos_totales: 100 }).error;
  assert.ok(e);
  assert.match(e.message, /solo aplican a la preliquidación de res/);
  assert.equal(correr(validators.crearPreliquidacion, { especie: "cerdo", animales: 10 }).error, undefined);
});

test("kilos_totales: se acepta al actualizar (null lo quita) y al recalcular", () => {
  assert.equal(correr(validators.actualizarPreliquidacion, { kilos_totales: "100" }).error, undefined);
  assert.equal(correr(validators.actualizarPreliquidacion, { kilos_totales: null }).error, undefined);
  assert.ok(correr(validators.actualizarPreliquidacion, { kilos_totales: 0 }).error);
  assert.equal(correr(validators.recalcularPreliquidacion, { cambios: { kilos_totales: 300 }, motivo: "ajuste" }).error, undefined);
  assert.equal(correr(validators.recalcularPreliquidacion, { cambios: { kilos_totales: null }, motivo: "ajuste" }).error, undefined);
});
