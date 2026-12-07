import test from "node:test";
import assert from "node:assert/strict";

import { costearSede } from "../src/shared/preliquidacionCosteo.js";
import { utilidadSede } from "../src/shared/utilidad.js";
import {
  aCentavos,
  roundHalfAwayFromZero,
  servicioCompraGlobal,
  utilidadDeSede,
} from "../src/shared/preliquidacionCosteo.js";
import { calcularCosteo } from "../src/shared/costeo.js";

/**
 * Fixtures: los renglones de la hoja `Plantilla` del archivo de cerdo usado en
 * test/costeo.test.js (costo teórico 29.012.236,00).
 */
const ITEMS_CERDO = [
  { codigo_item: "15139", descripcion: "Cañon de Cerdo", costo_base: 16800, cantidad: 201.57 },
  { codigo_item: "15150", descripcion: "Costilla de Cerdo", costo_base: 16500, cantidad: 225.6 },
  { codigo_item: "15202", descripcion: "Tocino Carnudo", costo_base: 18000, cantidad: 369.46 },
  { codigo_item: "15154", descripcion: "Espinazo", costo_base: 5500, cantidad: 94.1 },
  { codigo_item: "15174", descripcion: "Ossobuco", costo_base: 6500, cantidad: 84.9 },
  { codigo_item: "15182", descripcion: "Pezuña", costo_base: 5500, cantidad: 57.9 },
  { codigo_item: "15183", descripcion: "Pierna De Cerdo", costo_base: 14000, cantidad: 537.01 },
  { codigo_item: "18041", descripcion: "Empella", costo_base: 4500, cantidad: 23.2 },
  { codigo_item: "15166", descripcion: "Brazuelo", costo_base: 13500, cantidad: 245.2 },
  { codigo_item: "18024", descripcion: "Cabeza De Cañon", costo_base: 14000, cantidad: 125.37 },
  { codigo_item: "15177", descripcion: "Papada", costo_base: 13000, cantidad: 90.57 },
];
const COSTO_TEORICO_CERDO_CENT = 2901223600n; // 29.012.236,00

const ITEMS_RES = [
  { codigo_item: "R1", descripcion: "Lomo", costo_base: 61000, cantidad: 100 },
  { codigo_item: "R2", descripcion: "Pulpa", costo_base: 30000, cantidad: 200.5 },
];
const COSTO_TEORICO_RES_CENT = aCentavos(61000 * 100 + 30000 * 200.5); // 12.115.000,00

// ─── utilidadSede (forma cerrada) ───────────────────────────────────────────

test("utilidadSede res: costo teórico - gasto de sede + vísceras", () => {
  const u = utilidadSede({
    especie: "res",
    costoTeoricoCent: 1_000_000_00n,
    gastoSedeCent: 900_000_00n,
    valorVicerasCent: 50_000_00n,
    valorRetomasCent: 999_00n, // se ignora en res
  });
  assert.equal(u, 150_000_00n);
});

test("utilidadSede cerdo: usa retomas y descarta vísceras", () => {
  const u = utilidadSede({
    especie: "cerdo",
    costoTeoricoCent: 1_000_000_00n,
    gastoSedeCent: 900_000_00n,
    valorVicerasCent: 50_000_00n, // se ignora en cerdo
    valorRetomasCent: 20_000_00n,
  });
  assert.equal(u, 120_000_00n);
});

test("utilidadSede: vísceras/retomas por defecto 0 y especie desconocida lanza", () => {
  assert.equal(
    utilidadSede({ especie: "res", costoTeoricoCent: 500n, gastoSedeCent: 200n }),
    300n,
  );
  assert.throws(() => utilidadSede({ especie: "pollo", costoTeoricoCent: 1n, gastoSedeCent: 0n }));
});

// ─── costearSede ────────────────────────────────────────────────────────────

test("C-S9 cerdo: la utilidad suma retomas y no vísceras", () => {
  const r = costearSede({
    items: ITEMS_CERDO,
    gastoSedeCent: 2_651_288_371n, // 26.512.883,71
    especie: "cerdo",
    valorVicerasCent: 777_00n, // debe ignorarse
    valorRetomasCent: 100_000_000n, // 1.000.000,00
  });
  assert.equal(r.costoTeoricoCent, COSTO_TEORICO_CERDO_CENT);
  assert.equal(r.utilidadCent, 2_901_223_600n - 2_651_288_371n + 100_000_000n); // 349.935.229
  assert.deepEqual(r.bloqueos, []);
});

test("C-S9 res: la utilidad suma vísceras y no retomas", () => {
  const r = costearSede({
    items: ITEMS_RES,
    gastoSedeCent: 10_000_000_00n,
    especie: "res",
    valorVicerasCent: 300_000_00n,
    valorRetomasCent: 999_00n, // debe ignorarse
  });
  assert.equal(r.costoTeoricoCent, COSTO_TEORICO_RES_CENT);
  assert.equal(r.utilidadCent, COSTO_TEORICO_RES_CENT - 10_000_000_00n + 300_000_00n);
});

test("C-S4: las vísceras suben la utilidad y reducen el costo real distribuido", () => {
  const sin = costearSede({ items: ITEMS_RES, gastoSedeCent: 10_000_000_00n, especie: "res", valorVicerasCent: 0n });
  const con = costearSede({ items: ITEMS_RES, gastoSedeCent: 10_000_000_00n, especie: "res", valorVicerasCent: 400_000_00n });

  // Cambia la utilidad (y por ende el servicio de compra), pero el costo teórico no.
  assert.equal(con.costoTeoricoCent, sin.costoTeoricoCent);
  assert.equal(con.utilidadCent, sin.utilidadCent + 400_000_00n);
  // El costo real distribuido es gasto de sede + servicio de compra - vísceras.
  assert.equal(
    Math.round(con.costeoFinal.totalGastos * 100),
    Number(10_000_000_00n + con.servicioCompraCent - 400_000_00n),
  );
  assert.equal(con.costeoFinal.valorViceras, 0);
});

test("C-S5: servicio de compra = utilidad / 2 una sola vez, mitad hacia afuera del cero", () => {
  const r = costearSede({
    items: ITEMS_CERDO,
    gastoSedeCent: 2_651_288_371n,
    especie: "cerdo",
    valorRetomasCent: 100_000_000n,
  });
  // 349.935.229 / 2 = 174.967.614,5 -> 174.967.615
  assert.equal(r.servicioCompraCent, 174_967_615n);
  assert.equal(r.servicioCompraCent, roundHalfAwayFromZero(r.utilidadCent, 2n));
  // El costo real del costeo final es gasto de sede + servicio de compra - retomas
  // (26.512.883,71 + 1.749.676,15 - 1.000.000,00), en pesos.
  assert.equal(r.costeoFinal.totalGastos, 27_262_559.86);
  // Una sola pasada: cuadra contra calcularCosteo directo.
  const directo = calcularCosteo({
    items: ITEMS_CERDO,
    gastos: [{ valor: 27_262_559.86 }],
    bonificacionViceras: false,
  });
  assert.deepEqual(r.costeoFinal.items, directo.items);
});

test("C-S5: recalcular con las mismas entradas da exactamente lo mismo", () => {
  const entrada = {
    items: ITEMS_CERDO,
    gastoSedeCent: 2_651_288_371n,
    especie: "cerdo",
    valorRetomasCent: 100_000_000n,
  };
  const a = costearSede(entrada);
  const b = costearSede(entrada);
  assert.equal(a.servicioCompraCent, b.servicioCompraCent);
  assert.deepEqual(a.costeoFinal, b.costeoFinal);
  assert.deepEqual(a.plan, b.plan);
});

test("C-S5: servicio de compra negativo también redondea hacia afuera del cero", () => {
  // utilidad = 1.000,00 (costo teórico) - 1.000,03 de gasto = -0,03 -> -1,5 centavos -> -2
  const items = [{ codigo_item: "X", costo_base: 10, cantidad: 100 }];
  const r = costearSede({ items, gastoSedeCent: 100_003n, especie: "res" });
  assert.equal(r.utilidadCent, -3n);
  assert.equal(r.servicioCompraCent, -2n);
});

test("C-S7: utilidad negativa por sede (cerdo) NO bloquea: servicio de compra negativo", () => {
  const r = costearSede({
    items: ITEMS_RES,
    gastoSedeCent: COSTO_TEORICO_RES_CENT + 1_00n, // gasto mayor al costo teórico
    especie: "cerdo",
  });
  assert.equal(r.utilidadCent, -1_00n);
  assert.equal(r.servicioCompraCent, -50n);
  assert.deepEqual(r.bloqueos, []);
  assert.equal(r.plan.servicio_compra, "-0.50");
});

// Techo de seguridad: costo real = (T + G - aporte)/2; bloquea solo si costo real > 2T.
// Con items X (T = 1.000,00 = 100000c) y aporte 0: costo real = 2T = 200000c  <=>  G = 3T = 300000c.
test("techo 2x: en el límite exacto (costo real = 2x teórico) pasa; un centavo-par más bloquea con costeo_invalido", () => {
  const items = [{ codigo_item: "X", costo_base: 10, cantidad: 100 }];
  const justo = costearSede({ items, gastoSedeCent: 300_000n, especie: "cerdo" });
  assert.equal(justo.utilidadCent, -200_000n);
  assert.equal(justo.servicioCompraCent, -100_000n);
  assert.deepEqual(justo.bloqueos, []);
  const debajo = costearSede({ items, gastoSedeCent: 299_998n, especie: "cerdo" });
  assert.deepEqual(debajo.bloqueos, []);
  const encima = costearSede({ items, gastoSedeCent: 300_002n, especie: "cerdo" });
  assert.equal(encima.bloqueos.length, 1);
  assert.equal(encima.bloqueos[0].motivo, "costeo_invalido");
  assert.match(encima.bloqueos[0].detalle, /doble del precio de lista/);
});

test("techo 2x: no aplica a res en modo global ni a una pérdida normal de cerdo", () => {
  const items = [{ codigo_item: "X", costo_base: 10, cantidad: 100 }];
  const global = costearSede({ items, gastoSedeCent: 900_000n, especie: "res", servicioCompraCent: 10_000n });
  assert.equal(global.bloqueos.some((b) => b.motivo === "costeo_invalido"), false);
  const normal = costearSede({ items, gastoSedeCent: 150_000n, especie: "cerdo" });
  assert.deepEqual(normal.bloqueos, []);
});

test("C-S8: utilidad cero no bloquea y el servicio de compra es 0", () => {
  const r = costearSede({ items: ITEMS_RES, gastoSedeCent: COSTO_TEORICO_RES_CENT, especie: "res" });
  assert.equal(r.utilidadCent, 0n);
  assert.equal(r.servicioCompraCent, 0n);
  assert.deepEqual(r.bloqueos, []);
});

test("factor_anula_costos solo cuenta en la pasada final y bloquea con costeo_invalido", () => {
  // Gasto de sede negativo (saldo a favor) igual al costo teórico: el gasto final
  // (gasto + servicio de compra) queda en 0 y el factor en 1.
  const items = [{ codigo_item: "X", costo_base: 1000, cantidad: 10 }]; // 10.000,00
  const r = costearSede({ items, gastoSedeCent: -1_000_000n, especie: "res" });
  assert.equal(r.utilidadCent, 2_000_000n);
  assert.equal(r.servicioCompraCent, 1_000_000n);
  assert.ok(r.costeoFinal.advertencias.some((a) => a.codigo === "factor_anula_costos"));
  assert.deepEqual(r.bloqueos.map((b) => b.motivo), ["costeo_invalido"]);
});

test("una sola pasada final: bonificacionViceras=false y el costo real ya trae el aporte restado", () => {
  const r = costearSede({
    items: ITEMS_RES,
    gastoSedeCent: 10_000_000_00n,
    especie: "res",
    valorVicerasCent: 300_000_00n,
  });
  assert.equal(r.costeoFinal.valorViceras, 0);
  assert.equal(r.costeoFinal.costoReal, r.costeoFinal.totalGastos);
});

test("plan: valores NUMERIC en texto listos para el RPC", () => {
  const r = costearSede({
    items: ITEMS_CERDO,
    gastoSedeCent: 2_651_288_371n,
    especie: "cerdo",
    valorRetomasCent: 100_000_000n,
  });
  assert.equal(r.plan.gasto_sede, "26512883.71");
  assert.equal(r.plan.utilidad, "3499352.29");
  assert.equal(r.plan.servicio_compra, "1749676.15");
  assert.equal(r.plan.valor_viceras, "0.00");
  assert.equal(r.plan.valor_retomas, "1000000.00");
});

test("costearSede: gasto no entero o especie inválida lanza", () => {
  assert.throws(() => costearSede({ items: ITEMS_RES, gastoSedeCent: 10.5, especie: "res" }));
  assert.throws(() => costearSede({ items: ITEMS_RES, gastoSedeCent: 10n, especie: "pollo" }));
});

// ─── Aporte (vísceras/retomas) reduce el costo real de la pasada final ──────

const ITEMS_EJEMPLO = [
  { codigo_item: "A", costo_base: 30000, cantidad: 500 }, // 15.000.000
  { codigo_item: "B", costo_base: 10000, cantidad: 1000 }, // 10.000.000
]; // costo teórico 25.000.000

test("aporte res: costo real = gasto + servicio - vísceras y el corte baja a 27.240/kg", () => {
  const r = costearSede({
    items: ITEMS_EJEMPLO,
    gastoSedeCent: 21_600_000_00n,
    especie: "res",
    valorVicerasCent: 1_200_000_00n,
  });
  assert.equal(r.utilidadCent, 4_600_000_00n);
  assert.equal(r.servicioCompraCent, 2_300_000_00n);
  assert.equal(r.costeoFinal.costoReal, 22_700_000);
  assert.equal(r.costeoFinal.factor, 0.092);
  assert.equal(r.costeoFinal.items[0].costo_ajustado, 27240);
  assert.equal(r.costeoFinal.items[1].costo_ajustado, 9080);
  assert.deepEqual(r.bloqueos, []);
  // Los campos de la sede conservan su significado.
  assert.equal(r.plan.gasto_sede, "21600000.00");
  assert.equal(r.plan.utilidad, "4600000.00");
  assert.equal(r.plan.servicio_compra, "2300000.00");
  assert.equal(r.plan.valor_viceras, "1200000.00");
  assert.equal(r.plan.valor_retomas, "0.00");
  // Total final = (gasto + teórico - aporte) / 2
  assert.equal(r.costeoFinal.costoReal * 100, Number((21_600_000_00n + 25_000_000_00n - 1_200_000_00n) / 2n));
});

test("aporte cerdo: las retomas reducen el costo real igual que las vísceras en res", () => {
  const r = costearSede({
    items: ITEMS_EJEMPLO,
    gastoSedeCent: 21_600_000_00n,
    especie: "cerdo",
    valorRetomasCent: 1_200_000_00n,
  });
  assert.equal(r.costeoFinal.costoReal, 22_700_000);
  assert.equal(r.costeoFinal.items[0].costo_ajustado, 27240);
  assert.equal(r.plan.valor_retomas, "1200000.00");
  assert.equal(r.plan.valor_viceras, "0.00");
});

test("aporte res: las retomas se ignoran", () => {
  const base = { items: ITEMS_EJEMPLO, gastoSedeCent: 21_600_000_00n, especie: "res", valorVicerasCent: 1_200_000_00n };
  const con = costearSede({ ...base, valorRetomasCent: 9_999_00n });
  const sin = costearSede(base);
  assert.deepEqual(con.costeoFinal, sin.costeoFinal);
  assert.equal(con.plan.valor_retomas, "0.00");
});

test("aporte cerdo: las vísceras se ignoran", () => {
  const base = { items: ITEMS_EJEMPLO, gastoSedeCent: 21_600_000_00n, especie: "cerdo", valorRetomasCent: 1_200_000_00n };
  const con = costearSede({ ...base, valorVicerasCent: 9_999_00n });
  const sin = costearSede(base);
  assert.deepEqual(con.costeoFinal, sin.costeoFinal);
  assert.equal(con.plan.valor_viceras, "0.00");
});

test("aporte 0: el resultado es el de gasto + servicio de compra (regresión)", () => {
  const r = costearSede({ items: ITEMS_EJEMPLO, gastoSedeCent: 21_600_000_00n, especie: "res" });
  // utilidad 3.400.000 -> servicio 1.700.000 -> costo real 23.300.000
  assert.equal(r.costeoFinal.costoReal, 23_300_000);
  const directo = calcularCosteo({ items: ITEMS_EJEMPLO, gastos: [{ valor: 23_300_000 }], bonificacionViceras: false });
  assert.deepEqual(r.costeoFinal.items, directo.items);
});

test("aporte desproporcionado: costo real <= 0 bloquea con costeo_invalido", () => {
  const r = costearSede({
    items: ITEMS_EJEMPLO,
    gastoSedeCent: 0n,
    especie: "res",
    valorVicerasCent: 30_000_000_00n, // servicio 27.500.000 - 30.000.000 = -2.500.000
  });
  assert.ok(r.costeoFinal.costoReal < 0);
  assert.ok(r.costeoFinal.advertencias.some((a) => a.codigo === "factor_anula_costos"));
  assert.deepEqual(r.bloqueos.map((b) => b.motivo), ["costeo_invalido"]);
});

test("aporte que deja el costo real en exactamente 0 bloquea con costeo_invalido", () => {
  // gasto 0, teórico 25M, vísceras 25M -> utilidad 50M, servicio 25M, real 0
  const r = costearSede({
    items: ITEMS_EJEMPLO,
    gastoSedeCent: 0n,
    especie: "res",
    valorVicerasCent: 25_000_000_00n,
  });
  assert.equal(r.costeoFinal.costoReal, 0);
  assert.deepEqual(r.bloqueos.map((b) => b.motivo), ["costeo_invalido"]);
});

// ─── Servicio de compra global (res) ────────────────────────────────────────

test("global: servicio = utilidad total / 2 repartido por animales, sin sobrante", () => {
  const r = servicioCompraGlobal(
    [{ sedeId: 1, animales: 5 }, { sedeId: 2, animales: 2 }, { sedeId: 3, animales: 1 }],
    { utilidadTotalCent: 1_000_001n, animales: 8 },
  );
  assert.equal(r.servicioTotalCent, 500_001n);
  const suma = [...r.porSede.values()].reduce((a, b) => a + b, 0n);
  assert.equal(suma, r.servicioTotalCent);
  assert.equal(r.porSede.get("1"), roundHalfAwayFromZero(5n * 500_001n, 8n));
});

test("global: una sede ya enviada conserva su servicio fijo y las demás absorben la diferencia", () => {
  const r = servicioCompraGlobal(
    [{ sedeId: 1, animales: 2, servicioCentFijo: 999n }, { sedeId: 2, animales: 2 }],
    { utilidadTotalCent: 4_000n, animales: 4 },
  );
  assert.equal(r.porSede.get("1"), 999n);
  assert.equal(r.porSede.get("2"), 2_000n - 999n);
});

test("global res: costo real = gasto + servicio asignado, las vísceras NO se restan", () => {
  const gastoSedeCent = 10_000_000_00n;
  const r = costearSede({
    items: ITEMS_RES,
    gastoSedeCent,
    especie: "res",
    valorVicerasCent: 400_000_00n,
    servicioCompraCent: 123_456_78n,
  });
  assert.equal(r.servicioCompraCent, 123_456_78n);
  assert.equal(aCentavos(r.costeoFinal.costoReal), gastoSedeCent + 123_456_78n);
  // La utilidad informativa sigue sumando las vísceras.
  assert.equal(r.utilidadCent, COSTO_TEORICO_RES_CENT - gastoSedeCent + 400_000_00n);
  assert.equal(r.plan.servicio_compra, "123456.78");
});

test("global res: una utilidad negativa de la sede no bloquea (lo decide la utilidad total)", () => {
  const r = costearSede({
    items: ITEMS_RES,
    gastoSedeCent: COSTO_TEORICO_RES_CENT + 1_000_00n,
    especie: "res",
    servicioCompraCent: 50_00n,
  });
  assert.ok(r.utilidadCent < 0n);
  assert.equal(r.bloqueos.some((b) => b.motivo === "utilidad_negativa"), false);
});

test("utilidadDeSede coincide con la utilidad de costearSede", () => {
  const entrada = { items: ITEMS_RES, gastoSedeCent: 9_000_000_00n, especie: "res", valorVicerasCent: 300_000_00n };
  assert.equal(utilidadDeSede(entrada).utilidadCent, costearSede(entrada).utilidadCent);
});

test("caso #21: 26 animales, gasto 112.685.735 + utilidad 14.907.792,42 / 2 = 120.139.631,21 repartido", () => {
  const animales = [5, 2, 1, 3, 2, 3, 4, 2, 2, 2];
  const gastoTotalCent = 112_685_735_00n;
  const utilidadTotalCent = 14_907_792_42n;
  const { servicioTotalCent, porSede } = servicioCompraGlobal(
    animales.map((a, i) => ({ sedeId: i, animales: a })),
    { utilidadTotalCent, animales: 26 },
  );
  assert.equal(gastoTotalCent + servicioTotalCent, 120_139_631_21n);
  // Copacabana (5 de 26): 7.453.896,21 x 5/26.
  assert.equal(porSede.get("0"), roundHalfAwayFromZero(5n * servicioTotalCent, 26n));
});
