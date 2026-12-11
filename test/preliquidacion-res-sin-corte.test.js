// Res y cerdo: el corte (21:30 o manual) solo decide CUÁNDO se liquida; no cierra el vínculo ni hay ventana: la
// preliquidación vincula talleres hasta agotar los animales. Reglas puras. Una especie desconocida conserva la regla
// de corte y ventana (código genérico que ninguna especie usa hoy).
import test from "node:test";
import assert from "node:assert/strict";
import {
  corridaPerdida,
  corteDePreliquidacion,
  debeLiquidar,
  vinculaHastaAgotar,
  VENTANA_FIN_SIN_LIMITE,
  ventanaVencida,
} from "../src/shared/preliquidacionTiempo.js";
import {
  corteCerroElVinculo,
  elegirPreliquidacion,
  planearVentana,
  ventanaConCorte,
} from "../src/shared/preliquidacionVinculacion.js";
import { validarCorteManual } from "../src/shared/preliquidacionCorte.js";
import { decidirAutocierre, restantesDe } from "../src/shared/preliquidacionCierre.js";

const RES = { id: 25, especie: "res", estado: "abierta", fecha_primer_ingreso: "2026-12-02", ventana_fin: null, liquidada_at: null, corte_manual: null };
const CERDO = { ...RES, id: 24, especie: "cerdo" };
const CON_CORTE = { ...RES, especie: "especie_con_corte" };

test("el corte de res sigue siendo el de siempre para liquidar: 21:30 del primer ingreso o el manual", () => {
  assert.equal(vinculaHastaAgotar("res"), true);
  assert.equal(vinculaHastaAgotar("cerdo"), true);
  assert.equal(vinculaHastaAgotar("especie_con_corte"), false);
  assert.equal(vinculaHastaAgotar(undefined), false);
  assert.equal(corteDePreliquidacion(RES).toISOString(), "2026-12-03T02:30:00.000Z");
  assert.equal(corteDePreliquidacion({ ...RES, corte_manual: "2026-12-05T13:30:00.000Z" }).toISOString(), "2026-12-05T13:30:00.000Z");
  assert.equal(debeLiquidar({ preliq: RES, ahora: new Date("2026-12-02T15:00:00Z") }), false, "antes del corte espera");
  assert.equal(debeLiquidar({ preliq: RES, ahora: new Date("2026-12-03T02:30:00Z") }), true);
});

test("res y cerdo no tienen ventana vencida; la corrida perdida sí aplica a res", () => {
  const ahora = new Date("2026-12-10T10:00:00.000Z");
  const vencida = { estado: "abierta", ventana_fin: "2026-12-03T04:59:59.999Z", restantes: 5, aviso_ventana_at: null };
  assert.equal(ventanaVencida({ preliq: { ...vencida, especie: "res" }, ahora }), false);
  assert.equal(ventanaVencida({ preliq: { ...vencida, especie: "cerdo" }, ahora }), false);
  assert.equal(ventanaVencida({ preliq: { ...vencida, especie: "especie_con_corte" }, ahora }), true);
  assert.equal(corridaPerdida({ preliq: RES, ahora }), true);
});

test("corteCerroElVinculo: el corte NO cierra el vínculo de res ni de cerdo (ni el 21:30 ni el manual)", () => {
  const manual = { ...RES, corte_manual: "2026-12-05T13:30:00.000Z" };
  for (const preliq of [RES, manual, CERDO, { ...CERDO, corte_manual: "2026-12-05T13:30:00.000Z" }]) {
    assert.equal(corteCerroElVinculo(preliq, "2026-12-30T10:00:00Z"), false);
    assert.equal(corteCerroElVinculo(preliq, "2026-12-30T10:00:00Z", "2026-12-30"), false);
  }
  // Una especie sin la regla "hasta agotar" conserva el cierre por corte.
  assert.equal(corteCerroElVinculo(CON_CORTE, "2026-12-03T02:30:00Z"), true);
});

test("elegirPreliquidacion cerdo: igual que res, la más antigua con cupo; sin cierre por corte (incidente 9-dic / 10-dic)", () => {
  // Recepción del 9-dic cerrada a las 23:00 Bogotá; preliquidación creada el 10-dic (primer ingreso aún sin definir).
  const sinIniciar = { id: 32, especie: "cerdo", estado: "abierta", fecha_primer_ingreso: null, liquidada_at: null, restantes: 92 };
  assert.deepEqual(
    elegirPreliquidacion({ abiertas: [sinIniciar], especie: "cerdo", fechaIngreso: "2026-12-09", instante: "2026-12-10T04:00:00Z" }),
    { ok: true, preliquidacionId: 32 },
  );
  // Una iniciada ya pasada de su corte sigue recibiendo mientras tenga animales por vincular.
  const vieja = { ...CERDO, liquidada_at: "2026-12-03T02:31:00Z", restantes: 5 };
  assert.deepEqual(
    elegirPreliquidacion({ abiertas: [vieja], especie: "cerdo", fechaIngreso: "2026-12-10", instante: "2026-12-10T20:00:00Z" }),
    { ok: true, preliquidacionId: 24 },
  );
  // Con la vieja completa, la que tiene cupo.
  const siguiente = { ...CERDO, id: 32, fecha_primer_ingreso: "2026-12-09", restantes: 40 };
  assert.equal(
    elegirPreliquidacion({ abiertas: [{ ...vieja, restantes: 0 }, siguiente], especie: "cerdo", fechaIngreso: "2026-12-10" }).preliquidacionId,
    32,
  );
  // Y, como res, con ambas con cupo gana la más antigua.
  assert.equal(
    elegirPreliquidacion({ abiertas: [siguiente, vieja], especie: "cerdo", fechaIngreso: "2026-12-10" }).preliquidacionId,
    24,
  );
});

test("elegirPreliquidacion res: la más antigua con animales por vincular; la completa se salta", () => {
  const completa = { ...RES, id: 25, restantes: 0 };
  const siguiente = { ...RES, id: 26, fecha_primer_ingreso: "2026-12-04", restantes: 12 };
  const r = elegirPreliquidacion({ abiertas: [siguiente, completa], especie: "res", fechaIngreso: "2026-12-05", instante: "2026-12-05T20:00:00Z" });
  assert.deepEqual(r, { ok: true, preliquidacionId: 26 });
  const conCupo = { ...completa, restantes: 3 };
  assert.deepEqual(
    elegirPreliquidacion({ abiertas: [siguiente, conCupo], especie: "res", fechaIngreso: "2026-12-05" }),
    { ok: true, preliquidacionId: 25 },
  );
});

test("elegirPreliquidacion res: sin ventana ni corte (10 días después, de noche y con corte manual vencido, entra)", () => {
  const abierta = { ...RES, restantes: 30, liquidada_at: "2026-12-03T02:31:00Z", corte_manual: "2026-12-05T13:30:00.000Z" };
  assert.deepEqual(
    elegirPreliquidacion({ abiertas: [abierta], especie: "res", fechaIngreso: "2026-12-12", instante: "2026-12-12T23:00:00Z" }),
    { ok: true, preliquidacionId: 25 },
  );
});

test("elegirPreliquidacion res: una iniciada con cupo va antes que una sin iniciar", () => {
  const iniciada = { ...RES, id: 30, restantes: 1 };
  const sinIniciar = { id: 20, especie: "res", estado: "abierta", fecha_primer_ingreso: null, liquidada_at: null, restantes: 10 };
  assert.equal(elegirPreliquidacion({ abiertas: [sinIniciar, iniciada], especie: "res", fechaIngreso: "2026-12-05" }).preliquidacionId, 30);
  assert.equal(elegirPreliquidacion({ abiertas: [sinIniciar, { ...iniciada, restantes: 0 }], especie: "res", fechaIngreso: "2026-12-05" }).preliquidacionId, 20);
});

test("elegirPreliquidacion res: si todas están completas va a la más antigua (queda en desborde como siempre)", () => {
  const a = { ...RES, id: 25, restantes: 0 };
  const b = { ...RES, id: 26, fecha_primer_ingreso: "2026-12-03", restantes: 0 };
  assert.deepEqual(elegirPreliquidacion({ abiertas: [b, a], especie: "res", fechaIngreso: "2026-12-05" }), { ok: true, preliquidacionId: 25 });
});

test("elegirPreliquidacion res: un ingreso anterior a una liquidada solo entra dentro de 2 días", () => {
  const liquidada = { ...RES, restantes: 5, liquidada_at: "2026-12-03T02:31:00Z" };
  assert.equal(elegirPreliquidacion({ abiertas: [liquidada], especie: "res", fechaIngreso: "2026-12-01" }).ok, true);
  assert.deepEqual(elegirPreliquidacion({ abiertas: [liquidada], especie: "res", fechaIngreso: "2026-11-28" }), { ok: false, motivo: "fuera_ventana" });
  assert.equal(elegirPreliquidacion({ abiertas: [{ ...liquidada, liquidada_at: null }], especie: "res", fechaIngreso: "2026-11-28" }).ok, true);
});

test("ventana de res: sin límite; ingreso anterior dentro de 2 días acepta `anterior` aunque no sea manual", () => {
  assert.equal(ventanaConCorte("2026-12-02", 2, null, "res"), VENTANA_FIN_SIN_LIMITE);
  assert.equal(ventanaConCorte("2026-12-02", 2, null, "cerdo"), VENTANA_FIN_SIN_LIMITE);
  assert.equal(ventanaConCorte("2026-12-02", 2, null, "especie_con_corte").toISOString(), "2026-12-04T04:59:59.999Z");
  const res = planearVentana({ fechaPrimerIngreso: "2026-12-02", liquidadaAt: "2026-12-03T02:31:00Z", fechaIngreso: "2026-12-01", especie: "res" });
  assert.equal(res.anterior, true);
  assert.equal(res.cambia, false);
  assert.equal(res.ventanaFin, VENTANA_FIN_SIN_LIMITE);
  const cerdo = planearVentana({ fechaPrimerIngreso: "2026-12-02", liquidadaAt: "2026-12-03T02:31:00Z", fechaIngreso: "2026-12-01", especie: "cerdo" });
  assert.equal(cerdo.anterior, true);
  assert.equal(cerdo.cambia, false);
  assert.equal(cerdo.ventanaFin, VENTANA_FIN_SIN_LIMITE);
  const conCorte = planearVentana({ fechaPrimerIngreso: "2026-12-02", liquidadaAt: "2026-12-03T02:31:00Z", fechaIngreso: "2026-12-01", especie: "especie_con_corte" });
  assert.equal(conCorte.anterior, false);
});

test("validar corte manual de res: mismas reglas que hoy (tope 7 días sobre el automático, restablecer) y ventana sin límite", () => {
  const ahora = new Date("2026-12-02T15:00:00.000Z");
  const ok = validarCorteManual({ corte: "2026-12-04T10:00:00-05:00", preliq: RES, ahora });
  assert.equal(ok.ok, true);
  assert.equal(ok.corteAutomatico.toISOString(), "2026-12-03T02:30:00.000Z");
  assert.equal(ok.ventanaFin, VENTANA_FIN_SIN_LIMITE);
  assert.equal(validarCorteManual({ corte: "2026-12-11T10:00:00Z", preliq: RES, ahora }).codigo, "corte_excede_limite");
  assert.equal(validarCorteManual({ corte: null, preliq: RES, ahora }).ok, true);
  assert.equal(validarCorteManual({ corte: null, preliq: RES, ahora: new Date("2026-12-04T15:00:00Z") }).codigo, "corte_automatico_pasado");
});

test("restantesDe: animales menos sedes que consumen (el desborde sin liberar no consume); `restantes` explícito manda", () => {
  const cabecera = { animales: 10 };
  const sedes = [
    { animales: 4, estado: "enviada" },
    { animales: 5, estado: "bloqueada", motivo_bloqueo: "excede_animales", liberada_at: null },
  ];
  assert.equal(restantesDe(cabecera, sedes), 6);
  assert.equal(restantesDe({ animales: 10, restantes: 2 }, sedes), 2);
});

test("autocierre: cierra con restantes 0 calculados de las sedes y todas enviadas", () => {
  const cabecera = { especie: "res", estado: "abierta", liquidada_at: "2026-12-03T02:31:00Z", animales: 10, gasto_total_aplicado: "100.00" };
  const enviada = (animales) => ({ animales, estado: "enviada", gasto_sede: "50.00" });
  assert.equal(decidirAutocierre({ cabecera, sedes: [enviada(4), enviada(6)] }).cerrar, true);
  assert.equal(decidirAutocierre({ cabecera, sedes: [enviada(4), enviada(5)] }).motivo, "restantes");
  assert.equal(decidirAutocierre({ cabecera, sedes: [enviada(4), { ...enviada(6), estado: "calculada" }] }).motivo, "sedes_pendientes");
});

test("autocierre de cerdo: igual que res, los restantes salen de las sedes (antes exigía un `restantes` explícito)", () => {
  const cabecera = { especie: "cerdo", estado: "abierta", liquidada_at: "2026-12-03T02:31:00Z", animales: 10, gasto_total_aplicado: "100.00" };
  const enviada = (animales) => ({ animales, estado: "enviada", gasto_sede: "50.00" });
  assert.equal(decidirAutocierre({ cabecera, sedes: [enviada(4), enviada(6)] }).cerrar, true);
  assert.equal(decidirAutocierre({ cabecera, sedes: [enviada(4), enviada(5)] }).motivo, "restantes");
  assert.equal(decidirAutocierre({ cabecera: { ...cabecera, restantes: 0 }, sedes: [enviada(4), enviada(6)] }).cerrar, true);
});

test("autocierre de una especie sin la regla `hasta agotar` conserva lo de siempre: sin `restantes` explícito no cierra", () => {
  const cabecera = { especie: "especie_con_corte", estado: "abierta", liquidada_at: "2026-12-03T02:31:00Z", animales: 10, gasto_total_aplicado: "100.00" };
  const enviada = (animales) => ({ animales, estado: "enviada", gasto_sede: "50.00" });
  assert.equal(decidirAutocierre({ cabecera, sedes: [enviada(4), enviada(6)] }).motivo, "restantes");
});
