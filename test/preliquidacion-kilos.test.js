// Res: reparto del gasto por kilos (`kilos_totales`). Funciones puras + modelo con Supabase falso (mock.module;
// npm test corre con --experimental-test-module-mocks). Sin red ni base real.
//
// Base del reparto: `gasto_total` (animal en pie + servicio aplicado + gastos + saldos), la MISMA cifra que hoy se reparte
// por animales; solo cambia la proporción (kilos de cada sede sobre kilos_totales). El servicio de compra de res
// (utilidad total / 2) y las vísceras no cambian.
import test, { mock, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL, fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

const RAIZ = fileURLToPath(new URL("../src/", import.meta.url));
const url = (p) => pathToFileURL(RAIZ + p).href;

let tablas = {};
let rpcs = [];

class Q {
  constructor(t) {
    this.t = t;
    this.f = [];
  }
  select() { return this; }
  eq(c, v) { this.f.push((r) => String(r[c]) === String(v)); return this; }
  in(c, vs) { this.f.push((r) => vs.map(String).includes(String(r[c]))); return this; }
  is(c, v) { this.f.push((r) => (r[c] ?? null) === v); return this; }
  order() { return this; }
  limit() { return this; }
  update(v) { this.upd = v; return this; }
  filas() { return (tablas[this.t] || []).filter((r) => this.f.every((g) => g(r))); }
  ejecutar() {
    if (this.upd) {
      const filas = this.filas();
      for (const fila of filas) Object.assign(fila, this.upd);
      return { data: filas, error: null };
    }
    return { data: this.filas(), error: null };
  }
  maybeSingle() { const { data, error } = this.ejecutar(); return Promise.resolve({ data: data[0] ?? null, error }); }
  then(res, rej) { return Promise.resolve(this.ejecutar()).then(res, rej); }
}

const supabaseFalso = {
  from: (t) => new Q(t),
  rpc: async (nombre, args) => {
    rpcs.push({ nombre, args });
    return { data: { resultado: "ok", preliquidacion_id: 1 }, error: null };
  },
};

mock.module(url("config/supabase.js"), { namedExports: { supabase: supabaseFalso } });
const Modelo = await import(url("models/Preliquidacion.model.js"));
const { montoSedes, montoSedesPorKilos, aMilesimas, milesimasATexto } = await import(url("shared/preliquidacionCosteo.js"));

// ─── Funciones puras ───────────────────────────────────────────────────────

test("aMilesimas / milesimasATexto: lee kilos sin float, con la mitad hacia afuera del cero", () => {
  assert.equal(aMilesimas("1234.5"), 1234500n);
  assert.equal(aMilesimas(0.1 + 0.2), 300n);
  assert.equal(aMilesimas("0.0005"), 1n);
  assert.equal(aMilesimas("0.0004"), 0n);
  assert.equal(aMilesimas("-2.5"), -2500n);
  assert.equal(milesimasATexto(1234500n), "1234.500");
  assert.equal(milesimasATexto(5n), "0.005");
  assert.throws(() => aMilesimas("abc"), /kilos inválidos/);
  assert.throws(() => aMilesimas(""), /kilos inválidos/);
});

test("kilos: cada sede recibe gasto x kilos_sede / kilos_totales y el resto queda como pendiente (no se asigna)", () => {
  const r = montoSedesPorKilos(
    [{ sedeId: 1, kilos: "100" }, { sedeId: 2, kilos: "200" }],
    { gastoTotalCent: 150_000_000n, kilosTotales: "400" },
  );
  assert.deepEqual(r.porSede.map((s) => s.gastoSedeCent), [37_500_000n, 75_000_000n]);
  assert.equal(r.kilosRecibidosMil, 300_000n);
  assert.equal(r.kilosPendientesMil, 100_000n);
  assert.equal(r.kilosExcedentesMil, 0n);
  assert.equal(r.gastoAsignadoCent, 112_500_000n);
  assert.equal(r.gastoPendienteCent, 37_500_000n);
  assert.equal(r.gastoAsignadoCent + r.gastoPendienteCent, 150_000_000n);
});

test("kilos: con los kilos completos la suma asignada es EXACTAMENTE el gasto (redondeo acumulado, sin sede que absorba)", () => {
  const sedes = [{ sedeId: "a", kilos: "100" }, { sedeId: "b", kilos: "100" }, { sedeId: "c", kilos: "100" }];
  const r = montoSedesPorKilos(sedes, { gastoTotalCent: 10_000n, kilosTotales: "300" });
  assert.deepEqual(r.porSede.map((s) => s.gastoSedeCent), [3_333n, 3_334n, 3_333n]);
  assert.equal(r.gastoAsignadoCent, 10_000n);
  assert.equal(r.gastoPendienteCent, 0n);
  assert.equal(r.kilosPendientesMil, 0n);
});

test("kilos: el redondeo es el mismo de montoSedes (con kilos = animales el reparto coincide)", () => {
  const animales = [3, 4, 3];
  const porAnimal = montoSedes(animales.map((n, i) => ({ sedeId: i, animales: n })), { gastoTotalCent: 1_000_001n, animales: 10 });
  const porKilos = montoSedesPorKilos(animales.map((n, i) => ({ sedeId: i, kilos: n })), { gastoTotalCent: 1_000_001n, kilosTotales: 10 });
  assert.deepEqual(porKilos.porSede.map((s) => s.gastoSedeCent), porAnimal.map((s) => s.gastoSedeCent));
});

test("kilos: si los kilos exceden los totales se reparte el 100 % del gasto proporcional a la suma y se informa el excedente", () => {
  const r = montoSedesPorKilos(
    [{ sedeId: 1, kilos: "100" }, { sedeId: 2, kilos: "200" }],
    { gastoTotalCent: 150_000_000n, kilosTotales: "200" },
  );
  assert.deepEqual(r.porSede.map((s) => s.gastoSedeCent), [50_000_000n, 100_000_000n]);
  assert.equal(r.kilosExcedentesMil, 100_000n);
  assert.equal(r.kilosPendientesMil, 0n);
  assert.equal(r.gastoPendienteCent, 0n);
  assert.equal(r.gastoAsignadoCent, 150_000_000n);
  assert.equal(r.kilosBaseMil, 300_000n);
});

test("kilos: una sede sin kilos (o 0) recibe 0; una bloqueada no entra al reparto ni a la suma", () => {
  const r = montoSedesPorKilos(
    [{ sedeId: 1, kilos: null }, { sedeId: 2, kilos: "0" }, { sedeId: 3, kilos: "50", bloqueada: true }, { sedeId: 4, kilos: "100" }],
    { gastoTotalCent: 100_000n, kilosTotales: "200" },
  );
  assert.deepEqual(r.porSede.map((s) => [s.sedeId, s.gastoSedeCent]), [[1, 0n], [2, 0n], [4, 50_000n]]);
  assert.equal(r.kilosRecibidosMil, 100_000n);
  assert.equal(r.gastoPendienteCent, 50_000n);
});

test("kilos: una sede ya enviada conserva su monto fijo y las demás absorben la diferencia del objetivo acumulado", () => {
  const r = montoSedesPorKilos(
    [{ sedeId: 1, kilos: "100", gastoSedeCentFijo: 40_000_000n }, { sedeId: 2, kilos: "200" }],
    { gastoTotalCent: 150_000_000n, kilosTotales: "400" },
  );
  assert.deepEqual(r.porSede.map((s) => s.gastoSedeCent), [40_000_000n, 72_500_000n]);
});

test("kilos: kilos totales <= 0 o kilos negativos son datos inválidos", () => {
  assert.throws(() => montoSedesPorKilos([], { gastoTotalCent: 1n, kilosTotales: "0" }), /mayores que cero/);
  assert.throws(() => montoSedesPorKilos([], { gastoTotalCent: 1n, kilosTotales: "-5" }), /mayores que cero/);
  assert.throws(() => montoSedesPorKilos([{ sedeId: 1, kilos: "-1" }], { gastoTotalCent: 1n, kilosTotales: "5" }), /negativos/);
});

test("kilos: sin sedes todo el gasto queda pendiente", () => {
  const r = montoSedesPorKilos([], { gastoTotalCent: 5_000n, kilosTotales: "10" });
  assert.equal(r.gastoPendienteCent, 5_000n);
  assert.equal(r.kilosPendientesMil, 10_000n);
});

// ─── Modelo: previsualizar / obtener ───────────────────────────────────────

const cabecera = (extra = {}) => ({
  id: 1,
  especie: "res",
  estado: "abierta",
  animales: 10,
  animal_en_pie: "1000000.00",
  servicio: null,
  servicio_precorte: null,
  servicio_por_animal: "50000.00",
  tercero_id: "frigorifico",
  fecha_primer_ingreso: "2026-11-23",
  ventana_fin: null,
  liquidada_at: null,
  kilos_totales: null,
  version: 3,
  orden_version: 5,
  ...extra,
});
const sede = (extra = {}) => ({
  id: 11, preliquidacion_id: 1, recepcion_id: 101, animales: 4, orden: 1, estado: "vinculada",
  motivo_bloqueo: null, liberada_at: null, version: 0, ...extra,
});
const recepcion = (extra = {}) => ({
  id: 101, especie: "res", fecha_ingreso: "2026-11-23", recibido_at: "2026-11-23T15:00:00.000Z", novillos: "4.00",
  preliquidacion_id: null, estado: "Aprobado", ...extra,
});
const carne = (recepcionId, cantidad) => ({
  id: recepcionId * 10 + 1, recepcion_id: recepcionId, tipo: "carne", cantidad: String(cantidad), costo_base: "10000", descripcion: "Lomo", orden: 1,
});
const vicera = (recepcionId, cantidad) => ({
  id: recepcionId * 10 + 5, recepcion_id: recepcionId, tipo: "vicera", bloque: "bonificacion", cantidad: String(cantidad), costo_base: "5000", descripcion: "Higado", orden: 2,
});

// Gasto total = 1.000.000 (animal en pie) + 50.000 x 10 (servicio) = 1.500.000,00
const GASTO_TOTAL = "1500000.00";

function escenario({ cab = {}, sedes, items }) {
  tablas = {
    carnes_preliquidaciones: [cabecera(cab)],
    carnes_preliquidacion_sedes: sedes,
    carnes_preliquidacion_gastos: [],
    carnes_preliquidacion_saldos: [],
    carnes_preliquidacion_retomas: [],
    carnes_recepciones: sedes.map((s) => recepcion({ id: s.recepcion_id })),
    carnes_recepcion_items: items,
  };
}
const dosSedes = () => [
  sede({ id: 11, recepcion_id: 101, animales: 4, orden: 1 }),
  sede({ id: 12, recepcion_id: 102, animales: 6, orden: 2 }),
];
const gastoDe = (r, id) => r.sedes.find((s) => (s.sede_id ?? s.id) === id).gasto_sede;

beforeEach(() => {
  rpcs = [];
});

test("previsualizar res con kilos_totales: gasto_sede = gasto_total x kilos_sede / kilos_totales (no por animales)", async () => {
  escenario({
    cab: { kilos_totales: "400.00" },
    sedes: dosSedes(),
    // Las vísceras NO cuentan como kilos: la sede 101 trae 100 kg de cortes y 20 de vísceras.
    items: [carne(101, 100), vicera(101, 20), carne(102, 200), vicera(102, 50)],
  });
  const r = await Modelo.previsualizar(1);
  assert.equal(r.gasto_total, GASTO_TOTAL);
  assert.equal(r.base_reparto, "kilos");
  assert.equal(r.kilos_totales, "400.00");
  assert.equal(gastoDe(r, 11), "375000.00"); // 100/400 (por animales serían 600000.00)
  assert.equal(gastoDe(r, 12), "750000.00"); // 200/400 (por animales serían 900000.00)
  assert.equal(r.kilos_asignados, "300.000");
  assert.equal(r.kilos_pendientes, "100.000");
  assert.equal(r.kilos_excedentes, "0.000");
  assert.equal(r.gasto_asignado_kilos, "1125000.00");
  assert.equal(r.gasto_pendiente_kilos, "375000.00");
  // Coherencia: lo asignado a sedes + lo pendiente = el gasto total (sin doble conteo).
  assert.equal(Number(r.gasto_asignado_kilos) + Number(r.gasto_pendiente_kilos), Number(GASTO_TOTAL));
});

test("previsualizar res con kilos de más: reparte el 100 % sobre la suma y avisa del excedente (no bloquea)", async () => {
  escenario({ cab: { kilos_totales: "200.00" }, sedes: dosSedes(), items: [carne(101, 100), carne(102, 200)] });
  const r = await Modelo.previsualizar(1);
  assert.equal(gastoDe(r, 11), "500000.00");
  assert.equal(gastoDe(r, 12), "1000000.00");
  assert.equal(r.kilos_excedentes, "100.000");
  assert.equal(r.kilos_pendientes, "0.000");
  assert.equal(r.gasto_pendiente_kilos, "0.00");
  assert.equal(r.kilos_base_reparto, "300.000");
  assert.equal(r.gasto_asignado_kilos, GASTO_TOTAL);
});

test("previsualizar res sin kilos_totales: reparto por animales EXACTAMENTE como antes (compatibilidad)", async () => {
  escenario({ sedes: dosSedes(), items: [carne(101, 100), carne(102, 200)] });
  const r = await Modelo.previsualizar(1);
  const esperado = montoSedes(
    [{ sedeId: 11, animales: 4 }, { sedeId: 12, animales: 6 }],
    { gastoTotalCent: 150_000_000n, animales: 10 },
  );
  assert.equal(gastoDe(r, 11), "600000.00");
  assert.equal(gastoDe(r, 12), "900000.00");
  assert.deepEqual(esperado.map((s) => s.gastoSedeCent), [60_000_000n, 90_000_000n]);
  assert.equal(r.base_reparto, "animales");
  for (const campo of ["kilos_totales", "kilos_pendientes", "kilos_excedentes", "gasto_pendiente_kilos", "kilos_base_reparto"]) {
    assert.equal(campo in r, false, campo);
  }
});

test("cerdo ignora kilos_totales aunque la fila lo traiga: reparte por animales", async () => {
  escenario({
    cab: { especie: "cerdo", kilos_totales: "400.00" },
    sedes: dosSedes(),
    items: [carne(101, 100), carne(102, 200)],
  });
  tablas.carnes_recepciones = tablas.carnes_recepciones.map((x) => ({ ...x, especie: "cerdo" }));
  const r = await Modelo.previsualizar(1);
  assert.equal(r.base_reparto, "animales");
  assert.equal(gastoDe(r, 11), "600000.00");
});

test("kilos: una sede sin renglones de producto recibe gasto 0 (el costeo existente decide si la bloquea)", async () => {
  escenario({
    cab: { kilos_totales: "400.00" },
    sedes: [
      sede({ id: 11, recepcion_id: 101, animales: 4, orden: 1 }),
      sede({ id: 12, recepcion_id: 102, animales: 5, orden: 2 }),
      sede({ id: 13, recepcion_id: 103, animales: 1, orden: 3 }),
    ],
    items: [carne(101, 100), carne(102, 200)],
  });
  const r = await Modelo.previsualizar(1);
  assert.equal(gastoDe(r, 13), "0.00");
});

test("kilos: una sede ya enviada conserva su monto y la siguiente absorbe la diferencia (como el reparto por animales)", async () => {
  escenario({
    cab: { kilos_totales: "400.00", liquidada_at: "2026-11-24T02:31:00.000Z" },
    sedes: [
      sede({ id: 11, recepcion_id: 101, animales: 4, orden: 1, estado: "enviada", gasto_sede: "400000.00", servicio_compra: "10.00" }),
      sede({ id: 12, recepcion_id: 102, animales: 6, orden: 2 }),
    ],
    items: [carne(101, 100), carne(102, 200)],
  });
  const r = await Modelo.previsualizar(1);
  assert.equal(gastoDe(r, 11), "400000.00");
  assert.equal(gastoDe(r, 12), "725000.00"); // objetivo acumulado 1.125.000 - 400.000
});

test("obtener: expone kilos_totales, el resumen del reparto y el porcentaje de cada sede", async () => {
  escenario({ cab: { kilos_totales: "400.00" }, sedes: dosSedes(), items: [carne(101, 100), carne(102, 200)] });
  const r = await Modelo.obtener(1);
  assert.equal(r.kilos_totales, "400.00"); // de la cabecera
  assert.equal(r.calculo.base_reparto, "kilos");
  assert.equal(r.calculo.kilos_pendientes, "100.000");
  assert.equal(r.calculo.gasto_pendiente_kilos, "375000.00");
  assert.equal(r.totales_sedes.kilos, 300);
  assert.equal(r.sedes.find((s) => s.id === 11).kilos, 100);
  assert.equal(r.sedes.find((s) => s.id === 11).porcentaje_kilos, 25);
  assert.equal(r.sedes.find((s) => s.id === 12).porcentaje_kilos, 50);
});

test("obtener: con kilos de más el porcentaje se mide sobre la suma (suma 100 %)", async () => {
  escenario({ cab: { kilos_totales: "200.00" }, sedes: dosSedes(), items: [carne(101, 100), carne(102, 200)] });
  const r = await Modelo.obtener(1);
  assert.equal(r.calculo.kilos_excedentes, "100.000");
  const total = r.sedes.reduce((a, s) => a + s.porcentaje_kilos, 0);
  assert.ok(Math.abs(total - 100) < 0.02, String(total));
});

test("obtener sin kilos_totales: las sedes no traen porcentaje_kilos", async () => {
  escenario({ sedes: dosSedes(), items: [carne(101, 100), carne(102, 200)] });
  const r = await Modelo.obtener(1);
  assert.equal(r.sedes.every((s) => !("porcentaje_kilos" in s)), true);
  assert.equal(r.calculo.base_reparto, "animales");
});

// ─── Modelo: crear / actualizar / recalcular ───────────────────────────────

test("crear res con kilos_totales: la RPC recibe el valor normalizado a dos decimales", async () => {
  tablas = { carnes_preliquidaciones: [cabecera({ id: 1 })], carnes_preliquidacion_sedes: [], carnes_preliquidacion_gastos: [], carnes_preliquidacion_saldos: [], carnes_preliquidacion_retomas: [], carnes_recepciones: [], carnes_recepcion_items: [] };
  await Modelo.crear("res", { animales: 10, kilos_totales: 2500.5 }, { barrer: async () => ({}) });
  assert.equal(rpcs[0].nombre, "carnes_preliq_crear");
  assert.equal(rpcs[0].args.p_datos.kilos_totales, "2500.50");
});

test("crear sin kilos_totales no manda el campo", async () => {
  tablas = { carnes_preliquidaciones: [cabecera({ id: 1 })], carnes_preliquidacion_sedes: [], carnes_preliquidacion_gastos: [], carnes_preliquidacion_saldos: [], carnes_preliquidacion_retomas: [], carnes_recepciones: [], carnes_recepcion_items: [] };
  await Modelo.crear("res", { animales: 10 }, { barrer: async () => ({}) });
  assert.equal("kilos_totales" in rpcs[0].args.p_datos, false);
});

test("crear: kilos_totales solo aplica a res y debe ser > 0 con hasta dos decimales", async () => {
  const falla = (fn, estado, codigo) =>
    assert.rejects(fn, (e) => e.statusCode === estado && e.codigo === codigo);
  await falla(() => Modelo.crear("cerdo", { animales: 10, kilos_totales: 100 }, { barrer: async () => ({}) }), 422, "kilos_solo_res");
  for (const malo of [0, -3, "abc", "10.123", "12.5.1"]) {
    await falla(() => Modelo.crear("res", { animales: 10, kilos_totales: malo }, { barrer: async () => ({}) }), 422, "kilos_invalido");
  }
  assert.equal(rpcs.length, 0);
});

test("actualizar (sin liquidar): guarda kilos_totales; null lo quita; cerdo no; liquidada es 409", async () => {
  escenario({ sedes: [], items: [] });
  await Modelo.actualizar(1, { kilos_totales: "250.5" });
  assert.equal(tablas.carnes_preliquidaciones[0].kilos_totales, "250.50");
  await Modelo.actualizar(1, { kilos_totales: null });
  assert.equal(tablas.carnes_preliquidaciones[0].kilos_totales, null);

  tablas.carnes_preliquidaciones[0].especie = "cerdo";
  await assert.rejects(() => Modelo.actualizar(1, { kilos_totales: 10 }), (e) => e.codigo === "kilos_solo_res");

  tablas.carnes_preliquidaciones[0].especie = "res";
  tablas.carnes_preliquidaciones[0].liquidada_at = "2026-11-24T02:31:00.000Z";
  await assert.rejects(() => Modelo.actualizar(1, { kilos_totales: 10 }), (e) => e.codigo === "preliquidacion_congelada");
});

test("armarPlanRecalcular: kilos_totales se aplica sin tocar el gasto y es un cambio de reparto (como animales)", () => {
  const base = { cabecera: cabecera({ liquidada_at: "2026-11-24T02:31:00.000Z", servicio_aplicado: "500000.00" }), sedes: [], saldosAplicados: [] };
  const r = Modelo.armarPlanRecalcular({ ...base, cambios: { kilos_totales: 300 } });
  assert.equal(r.ok, true);
  assert.deepEqual(r.cambios, { kilos_totales: "300.00" });
  assert.equal("gasto_total" in r.plan, false, "kilos_totales no cambia el gasto total");
  assert.equal(r.plan.orden_version, 5);

  assert.deepEqual(Modelo.armarPlanRecalcular({ ...base, cambios: { kilos_totales: null } }).cambios, { kilos_totales: null });
  assert.equal(Modelo.armarPlanRecalcular({ ...base, cambios: { kilos_totales: 0 } }).resultado, "kilos_invalido");
  assert.equal(
    Modelo.armarPlanRecalcular({ ...base, cabecera: { ...base.cabecera, especie: "cerdo" }, cambios: { kilos_totales: 10 } }).resultado,
    "kilos_solo_res",
  );
});

// ─── SQL ───────────────────────────────────────────────────────────────────

const sql = (f) => readFileSync(new URL(`../sql/${f}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("sql/053: columna con CHECK (> 0 y solo res), crear y recalcular aceptan kilos_totales; no toca vincular", () => {
  const s = sql("053_preliquidacion_kilos_totales.sql");
  assert.match(s, /ADD COLUMN IF NOT EXISTS kilos_totales NUMERIC\(12,2\)/);
  assert.match(s, /CHECK \(kilos_totales IS NULL OR \(kilos_totales > 0 AND especie = 'res'\)\)/);
  assert.match(s, /CREATE OR REPLACE FUNCTION carnes_preliq_crear\(/);
  assert.match(s, /CREATE OR REPLACE FUNCTION carnes_preliq_recalcular_no_enviadas\(/);
  assert.match(s, /'retomas', 'kilos_totales'\) THEN/);
  assert.match(s, /kilos_totales = CASE WHEN v_cambios \? 'kilos_totales'/);
  assert.doesNotMatch(s, /CREATE OR REPLACE FUNCTION carnes_preliq_vincular/);
  assert.match(s, /^BEGIN;$/m);
  assert.match(s, /^COMMIT;$/m);
});

test("sql/053_rollback: restaura crear y recalcular sin kilos_totales y borra columna y CHECK", () => {
  const s = sql("053_rollback.sql");
  assert.match(s, /DROP CONSTRAINT IF EXISTS carnes_preliquidaciones_kilos_totales_check/);
  assert.match(s, /DROP COLUMN IF EXISTS kilos_totales/);
  const funciones = s.slice(0, s.indexOf("DROP CONSTRAINT"));
  assert.doesNotMatch(funciones.replace(/^--.*$/gm, ""), /kilos_totales/);
  assert.match(funciones, /'tercero_id', 'gastos', 'retomas'\) THEN/);
});

// ─── Revisión: sedes con costeo vigente, porcentaje_kilos y tope por montos fijos ───────────────────

test("kilos: una sede recalculada nunca excede lo que queda del gasto tras reservar los montos fijos que le siguen", () => {
  const r = montoSedesPorKilos(
    [{ sedeId: "a", kilos: "100" }, { sedeId: "b", kilos: "100", gastoSedeCentFijo: 800n }],
    { gastoTotalCent: 1_000n, kilosTotales: "200" },
  );
  assert.deepEqual(r.porSede.map((s) => s.gastoSedeCent), [200n, 800n]);
  assert.equal(r.gastoAsignadoCent, 1_000n);
});

test("kilos: una sede recalculada nunca recibe monto negativo si los fijos anteriores ya cubren el objetivo", () => {
  const r = montoSedesPorKilos(
    [{ sedeId: "a", kilos: "100", gastoSedeCentFijo: 900n }, { sedeId: "b", kilos: "100" }],
    { gastoTotalCent: 1_000n, kilosTotales: "400" },
  );
  assert.deepEqual(r.porSede.map((s) => s.gastoSedeCent), [900n, 0n]);
});

test("kilos: sedes con costeo guardado vigente (aún sin enviar) quedan fijas: lo que se enviará nunca suma más que el gasto total", async () => {
  // Al costear, A y B tenían 400 kg cada una (base 1000): 600.000 cada una. Después B pesó 700 kg y llegó C con 500 kg
  // (suma 1600 > 1000). Sin sedes fijas, las vecinas se repartirían sobre 1600 mientras A y B se envían con lo guardado.
  const vigente = { estado: "lista_para_enviar", costeo_orden_version: 5, gasto_sede: "600000.00", servicio_compra: "10.00" };
  escenario({
    cab: { kilos_totales: "1000.00", liquidada_at: "2026-11-24T02:31:00.000Z", gasto_total_aplicado: GASTO_TOTAL, servicio_aplicado: "500000.00", costo_por_animal: "150000.00" },
    sedes: [
      sede({ id: 11, recepcion_id: 101, animales: 4, orden: 1, costeo_animales: 4, ...vigente }),
      sede({ id: 12, recepcion_id: 102, animales: 4, orden: 2, costeo_animales: 4, ...vigente }),
      sede({ id: 13, recepcion_id: 103, animales: 2, orden: 3 }),
    ],
    items: [carne(101, 400), carne(102, 700), carne(103, 500)],
  });
  const r = await Modelo.previsualizar(1);
  const montos = [11, 12, 13].map((id) => Number(gastoDe(r, id)));
  assert.deepEqual(montos, [600000, 600000, 300000]);
  assert.ok(montos.reduce((a, b) => a + b, 0) <= Number(GASTO_TOTAL));
});

test("kilos: con otra orden_version el costeo guardado deja de ser vigente y la sede se vuelve a repartir en vivo", async () => {
  escenario({
    cab: { kilos_totales: "1000.00" },
    sedes: [
      sede({ id: 11, recepcion_id: 101, animales: 4, orden: 1, estado: "lista_para_enviar", gasto_sede: "600000.00", costeo_orden_version: 4, costeo_animales: 4 }),
      sede({ id: 12, recepcion_id: 102, animales: 6, orden: 2 }),
    ],
    items: [carne(101, 400), carne(102, 600)],
  });
  const r = await Modelo.previsualizar(1);
  assert.equal(gastoDe(r, 11), "600000.00"); // 400/1000 de 1.500.000
  assert.equal(gastoDe(r, 12), "900000.00");
});

test("obtener: porcentaje_kilos solo en sedes incluidas en el reparto (bloqueada = null) y la columna suma <= 100 %", async () => {
  escenario({
    cab: { kilos_totales: "400.00" },
    sedes: [
      sede({ id: 11, recepcion_id: 101, animales: 4, orden: 1 }),
      sede({ id: 12, recepcion_id: 102, animales: 3, orden: 2, estado: "bloqueada", motivo_bloqueo: "utilidad_negativa" }),
      sede({ id: 13, recepcion_id: 103, animales: 2, orden: 3, estado: "bloqueada", motivo_bloqueo: "excede_animales" }),
    ],
    items: [carne(101, 100), carne(102, 150), carne(103, 80)],
  });
  const r = await Modelo.obtener(1);
  const pct = (id) => r.sedes.find((s) => s.id === id).porcentaje_kilos;
  assert.equal(pct(11), 25);
  assert.equal(pct(12), null);
  assert.equal(pct(13), null);
  const suma = r.sedes.reduce((a, s) => a + (s.porcentaje_kilos ?? 0), 0);
  assert.ok(suma <= 100);
});
