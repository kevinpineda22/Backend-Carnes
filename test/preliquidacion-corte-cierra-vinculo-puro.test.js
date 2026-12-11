// 048: reglas puras del cierre del vínculo por el corte y de la extensión del corte de una liquidada.
// Desde dic-2026 res y cerdo vinculan hasta agotar los animales y el corte ya no cierra el vínculo (ver
// preliquidacion-res-sin-corte.test.js). Este código sigue vigente para una especie sin esa regla: se prueba con una
// especie ficticia que no la tiene.
import test from "node:test";
import assert from "node:assert/strict";

import { corteCerroElVinculo, elegirPreliquidacion } from "../src/shared/preliquidacionVinculacion.js";
import { validarCorteManual } from "../src/shared/preliquidacionCorte.js";
import { alFinalizar } from "../src/services/preliquidacionInmediato.js";

// Primer ingreso 1-dic; corte automático 1-dic 21:30 Bogotá = 2026-12-02T02:30:00Z.
const ESPECIE_CON_CORTE = "especie_con_corte";
const ABIERTA = {
  id: 10,
  especie: ESPECIE_CON_CORTE,
  estado: "abierta",
  fecha_primer_ingreso: "2026-12-01",
  ventana_fin: "2026-12-03T04:59:59.999Z",
  liquidada_at: null,
  corte_manual: null,
};
const ANTES_DEL_CORTE = "2026-12-02T02:29:59.999Z";
const EN_EL_CORTE = "2026-12-02T02:30:00.000Z";

test("corteCerroElVinculo: antes abierto; en el corte y después cerrado; sin primer ingreso nunca", () => {
  assert.equal(corteCerroElVinculo(ABIERTA, ANTES_DEL_CORTE), false);
  assert.equal(corteCerroElVinculo(ABIERTA, EN_EL_CORTE), true);
  assert.equal(corteCerroElVinculo(ABIERTA, "2026-12-02T15:00:00.000Z"), true);
  assert.equal(corteCerroElVinculo({ ...ABIERTA, fecha_primer_ingreso: null }, "2030-01-01T00:00:00Z"), false);
});

test("corteCerroElVinculo: el corte manual manda sobre el automático", () => {
  const extendida = { ...ABIERTA, corte_manual: "2026-12-02T15:00:00.000Z" };
  assert.equal(corteCerroElVinculo(extendida, "2026-12-02T10:00:00.000Z"), false);
  assert.equal(corteCerroElVinculo(extendida, "2026-12-02T15:00:00.000Z"), true);
  assert.equal(corteCerroElVinculo({ ...ABIERTA, corte_manual: "2026-12-01T20:00:00.000Z" }, "2026-12-01T21:00:00.000Z"), true);
});

test("corteCerroElVinculo con fechaIngreso: mide contra el corte que resulta del vínculo", () => {
  const sinIniciar = { ...ABIERTA, fecha_primer_ingreso: null, ventana_fin: null };
  // Sin iniciar: el corte sería el de la fecha de la recepción.
  assert.equal(corteCerroElVinculo(sinIniciar, "2026-12-02T14:00:00.000Z", "2026-12-01"), true);
  assert.equal(corteCerroElVinculo(sinIniciar, ANTES_DEL_CORTE, "2026-12-01"), false);
  // No liquidada con ingreso anterior: se adelanta, el corte pasa al del 30-nov (1-dic 02:30Z).
  assert.equal(corteCerroElVinculo(ABIERTA, "2026-12-01T10:00:00.000Z", "2026-11-30"), true);
  assert.equal(corteCerroElVinculo(ABIERTA, "2026-12-01T10:00:00.000Z", "2026-12-01"), false);
  // Liquidada: no se adelanta. Con corte manual, el manual manda.
  assert.equal(corteCerroElVinculo({ ...ABIERTA, liquidada_at: "2026-12-02T02:31:00Z" }, "2026-12-01T10:00:00.000Z", "2026-11-30"), false);
  assert.equal(corteCerroElVinculo({ ...ABIERTA, corte_manual: "2026-12-02T15:00:00.000Z" }, "2026-12-01T10:00:00.000Z", "2026-11-30"), false);
});

test("elegirPreliquidacion: una sin iniciar no recibe una recepción tardía; antes de su corte sí", () => {
  const sinIniciar = { id: 12, especie: ESPECIE_CON_CORTE, estado: "abierta", fecha_primer_ingreso: null, ventana_fin: null, liquidada_at: null };
  const tardia = { especie: ESPECIE_CON_CORTE, fechaIngreso: "2026-12-01", instante: "2026-12-02T14:00:00.000Z" };
  assert.deepEqual(elegirPreliquidacion({ abiertas: [sinIniciar], ...tardia }), { ok: false, motivo: "corte_cerrado" });
  assert.deepEqual(elegirPreliquidacion({ abiertas: [sinIniciar], ...tardia, instante: ANTES_DEL_CORTE }), {
    ok: true,
    preliquidacionId: 12,
  });
  // El ingreso anterior que adelantaría una preliquidación vigente también se rechaza por su corte resultante.
  assert.equal(
    elegirPreliquidacion({ abiertas: [ABIERTA], especie: ESPECIE_CON_CORTE, fechaIngreso: "2026-11-30", instante: "2026-12-01T10:00:00.000Z" }).motivo,
    "corte_cerrado",
  );
});

test("elegirPreliquidacion: pasado el corte la ventana ya no basta (misma noche y día siguiente)", () => {
  for (const instante of [EN_EL_CORTE, "2026-12-02T03:30:00.000Z", "2026-12-02T14:00:00.000Z"]) {
    assert.deepEqual(
      elegirPreliquidacion({ abiertas: [ABIERTA], especie: ESPECIE_CON_CORTE, fechaIngreso: "2026-12-02", instante }),
      { ok: false, motivo: "corte_cerrado" },
      instante,
    );
  }
});

test("elegirPreliquidacion: antes del corte entra como siempre; sin instante solo cuenta la ventana", () => {
  assert.deepEqual(
    elegirPreliquidacion({ abiertas: [ABIERTA], especie: ESPECIE_CON_CORTE, fechaIngreso: "2026-12-01", instante: ANTES_DEL_CORTE }),
    { ok: true, preliquidacionId: 10 },
  );
  assert.deepEqual(elegirPreliquidacion({ abiertas: [ABIERTA], especie: ESPECIE_CON_CORTE, fechaIngreso: "2026-12-02" }), {
    ok: true,
    preliquidacionId: 10,
  });
});

test("elegirPreliquidacion: un corte manual extendido reabre el vínculo hasta el nuevo corte", () => {
  const extendida = { ...ABIERTA, liquidada_at: "2026-12-02T02:31:00Z", corte_manual: "2026-12-02T20:00:00.000Z" };
  const elegir = (instante) => elegirPreliquidacion({ abiertas: [extendida], especie: ESPECIE_CON_CORTE, fechaIngreso: "2026-12-02", instante });
  assert.deepEqual(elegir("2026-12-02T12:00:00.000Z"), { ok: true, preliquidacionId: 10 });
  assert.equal(elegir("2026-12-02T20:00:00.000Z").motivo, "corte_cerrado");
});

test("elegirPreliquidacion: con la anterior cerrada por corte elige la que sigue vigente o la sin iniciar", () => {
  const vieja = { ...ABIERTA, liquidada_at: "2026-12-02T02:31:00Z" };
  const siguiente = { id: 11, especie: ESPECIE_CON_CORTE, estado: "abierta", fecha_primer_ingreso: "2026-12-02", ventana_fin: "2026-12-04T04:59:59.999Z", liquidada_at: null };
  const sinIniciar = { id: 12, especie: ESPECIE_CON_CORTE, estado: "abierta", fecha_primer_ingreso: null, ventana_fin: null, liquidada_at: null };
  const instante = "2026-12-02T14:00:00.000Z";
  const elegir = (abiertas, especie = ESPECIE_CON_CORTE) => elegirPreliquidacion({ abiertas, especie, fechaIngreso: "2026-12-02", instante });
  assert.deepEqual(elegir([vieja, siguiente]), { ok: true, preliquidacionId: 11 });
  assert.deepEqual(elegir([vieja, sinIniciar]), { ok: true, preliquidacionId: 12 });
  assert.equal(elegir([vieja]).motivo, "corte_cerrado");
  assert.equal(elegir([vieja], "res").motivo, "sin_preliquidacion");
});

// ─── validarCorteManual sobre una liquidada ────────────────────────────────

const AHORA_TARDE = new Date("2026-11-21T13:00:00.000Z"); // 08:00 Bogotá del 21-nov
const liquidada = (extra = {}) => ({
  id: 7,
  especie: ESPECIE_CON_CORTE,
  estado: "abierta",
  fecha_primer_ingreso: "2026-11-20",
  liquidada_at: "2026-11-21T02:31:00.000Z",
  corte_manual: null,
  ...extra,
});

test("validar: extender una liquidada a un futuro dentro de 7 días; la ventana llega al fin de ese día", () => {
  const r = validarCorteManual({ corte: "2026-11-21T20:00:00-05:00", preliq: liquidada(), ahora: AHORA_TARDE });
  assert.equal(r.ok, true);
  assert.equal(r.corteManual.toISOString(), "2026-11-22T01:00:00.000Z");
});

test("validar: una liquidada conserva pasado, tope de 7 días, restablecer con automático pasado y no_abierta", () => {
  assert.equal(validarCorteManual({ corte: "2026-11-21T07:00:00-05:00", preliq: liquidada(), ahora: AHORA_TARDE }).codigo, "corte_pasado");
  assert.equal(validarCorteManual({ corte: "2026-12-05T09:00:00-05:00", preliq: liquidada(), ahora: AHORA_TARDE }).codigo, "corte_excede_limite");
  assert.equal(validarCorteManual({ corte: null, preliq: liquidada(), ahora: AHORA_TARDE }).codigo, "corte_automatico_pasado");
  assert.equal(validarCorteManual({ corte: "2026-11-21T20:00:00-05:00", preliq: liquidada({ estado: "cerrada" }), ahora: AHORA_TARDE }).codigo, "no_abierta");
});

test("validar: no se acorta dejando fuera una sede ya vinculada", () => {
  const extendida = liquidada({ corte_manual: "2026-11-23T15:00:00Z" });
  const sedes = [{ recepcion_id: 301, recepcion: { fecha_ingreso: "2026-11-23" } }];
  const r = validarCorteManual({ corte: "2026-11-21T20:00:00-05:00", preliq: extendida, sedes, ahora: AHORA_TARDE });
  assert.equal(r.codigo, "corte_deja_sedes_fuera");
  assert.match(r.mensaje, /#301/);
});

test("validar: no se extiende si otra preliquidación abierta de la especie, posterior, sigue vigente", () => {
  const base = { id: 8, especie: ESPECIE_CON_CORTE, estado: "abierta", fecha_primer_ingreso: "2026-11-21", corte_manual: null };
  const corte = "2026-11-21T20:00:00-05:00";
  const validar = (otra, preliq = liquidada()) => validarCorteManual({ corte, preliq, otras: [otra], ahora: AHORA_TARDE });
  const solapa = validar(base);
  assert.deepEqual([solapa.ok, solapa.estado, solapa.codigo], [false, 409, "corte_solapa"]);
  assert.match(solapa.mensaje, /#8/);
  assert.equal(validar({ ...base, fecha_primer_ingreso: null }).codigo, "corte_solapa");
  for (const otra of [
    { ...base, id: 7 },
    { ...base, especie: "res" },
    { ...base, id: 6 },
    { ...base, estado: "cerrada" },
    { ...base, estado: "anulada" },
    { ...base, fecha_primer_ingreso: "2026-11-19" }, // ya pasó su propio corte
  ]) {
    assert.equal(validar(otra).ok, true, JSON.stringify(otra));
  }
});

test("validar: restablecer el automático también revisa el solape cuando extiende el corte vigente", () => {
  const manualTemprano = liquidada({ fecha_primer_ingreso: "2026-11-21", corte_manual: "2026-11-21T14:00:00.000Z" });
  const otra = { id: 8, especie: ESPECIE_CON_CORTE, estado: "abierta", fecha_primer_ingreso: null, corte_manual: null };
  const r = validarCorteManual({ corte: null, preliq: manualTemprano, otras: [otra], ahora: AHORA_TARDE });
  assert.deepEqual([r.ok, r.estado, r.codigo], [false, 409, "corte_solapa"]);
  assert.equal(validarCorteManual({ corte: null, preliq: manualTemprano, otras: [], ahora: AHORA_TARDE }).ok, true);
  // Si el manual vigente es posterior al automático, restablecer lo acorta: no extiende, no revisa solape.
  const manualTarde = liquidada({ fecha_primer_ingreso: "2026-11-21", corte_manual: "2026-11-22T20:00:00.000Z" });
  assert.equal(validarCorteManual({ corte: null, preliq: manualTarde, otras: [otra], ahora: AHORA_TARDE }).ok, true);
});

// ─── Camino inmediato: la recepción pendiente genera el aviso de recepción sin vincular ──

test("alFinalizar: corte_cerrado encola el aviso sin_preliquidacion por recepción, no envía y no lanza", async () => {
  const alertas = [];
  const error = Object.assign(new Error("cierre pasado"), { codigo: "corte_cerrado" });
  const r = await alFinalizar(
    { id: 101, especie: "cerdo", fecha_ingreso: "2026-12-02", recibido_por: "x" },
    { inicioPeticion: 0, ahora: new Date("2026-12-02T14:00:00Z") },
    {
      motivoApagado: () => null,
      siesaActivo: () => false,
      ahoraMs: () => 0,
      revisarCorridasPerdidas: async () => {},
      vincular: async () => { throw error; },
      encolar: async (a) => { alertas.push(a); },
      despacharAlertas: async () => {},
      segundoPlano: async () => true,
      waitUntil: async () => true,
      log: { error() {}, warn() {} },
    },
  );
  assert.deepEqual(r, { resultado: "corte_cerrado", envio: null });
  assert.equal(alertas[0].evento, "sin_preliquidacion");
  assert.equal(alertas[0].sedeId, 0);
  assert.equal(alertas[0].ocurrencia, 101);
});

test("cerdo ya no cierra el vínculo por el corte: el instante posterior al corte sigue eligiendo la preliquidación", () => {
  const cerdo = { ...ABIERTA, especie: "cerdo", restantes: 10 };
  assert.equal(corteCerroElVinculo(cerdo, "2026-12-02T15:00:00.000Z"), false);
  assert.deepEqual(
    elegirPreliquidacion({ abiertas: [cerdo], especie: "cerdo", fechaIngreso: "2026-12-02", instante: "2026-12-02T14:00:00.000Z" }),
    { ok: true, preliquidacionId: 10 },
  );
  // Una sin iniciar tampoco rechaza una recepción tardía.
  const sinIniciar = { id: 12, especie: "cerdo", estado: "abierta", fecha_primer_ingreso: null, ventana_fin: null, liquidada_at: null };
  assert.deepEqual(
    elegirPreliquidacion({ abiertas: [sinIniciar], especie: "cerdo", fechaIngreso: "2026-12-01", instante: "2026-12-02T14:00:00.000Z" }),
    { ok: true, preliquidacionId: 12 },
  );
});
