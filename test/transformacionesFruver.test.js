// Trazabilidad de fruver (plátano): lectura de corridas y documentos con Supabase falso
// (mock.module; npm test corre con --experimental-test-module-mocks). Sin red ni escrituras.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL, fileURLToPath } from "node:url";

const RAIZ = fileURLToPath(new URL("../src/", import.meta.url));
const url = (p) => pathToFileURL(RAIZ + p).href;

let tablas = {};
let consultas = [];

class Q {
  constructor(t) {
    this.t = t;
    this.f = [];
    this.ord = [];
    consultas.push(this);
  }
  select(c, opts) { this.columnas = c; this.opts = opts; return this; }
  eq(c, v) { this.f.push((r) => String(r[c]) === String(v)); return this; }
  gte(c, v) { this.f.push((r) => String(r[c]) >= v); return this; }
  lte(c, v) { this.f.push((r) => String(r[c]) <= v); return this; }
  order(c) { this.ord.push(c); return this; }
  range() { return this; }
  limit() { return this; }
  filas() { return (tablas[this.t] || []).filter((r) => this.f.every((g) => g(r))); }
  maybeSingle() { return Promise.resolve({ data: this.filas()[0] ?? null, error: null }); }
  then(res, rej) {
    const data = this.filas();
    return Promise.resolve({ data, error: null, count: data.length }).then(res, rej);
  }
}
mock.module(url("config/supabase.js"), { namedExports: { supabase: { from: (t) => new Q(t) } } });
const Traza = await import(url("models/SpsTransformacionTraza.model.js"));
const Ctrl = await import(url("controllers/transformacionesTraza.controller.js"));
const {
  JOBS,
  normalizarFiltrosEjecuciones,
  armarDetalleFruver,
} = await import(url("shared/transformacionesTraza.js"));

const corrida = (o) => ({
  id: 1, fecha: "2026-12-20", entorno: "PROD", corrida: "1540", resultado: "PROCESADO",
  tiendas: 2, documentos: 4, omitidos: 0, ambiguos: 0, fallos: 0, mensaje: null, origen: "cron",
  github_run_id: 7, github_run_attempt: 1, github_job: "fruver", github_run_url: "https://github.com/o/r/actions/runs/7",
  created_at: "2026-12-20T20:40:00Z", ...o,
});
const doc = (o) => ({
  id: 1, entorno: "PROD", fecha: "2026-12-20", corrida: "1540", co: "001", bodega: "B1",
  tipo_dto: "CEI", status: "OK", lineas: [{ item: "0188703", um: "KL", costo: 3500, cantidad: 12 }],
  cantidad_total: 12, lineas_activas: 1, error: null, intentos: 1, ...o,
});

function respuesta() {
  return { code: 200, body: null, json(b) { this.body = b; return this; } };
}

test("fruver: es un job válido del historial", () => {
  assert.ok(JOBS.includes("fruver"));
  assert.equal(normalizarFiltrosEjecuciones({ job: "FRUVER" }).job, "fruver");
});

test("listarEjecuciones(fruver): lee la tabla de corridas de fruver sin pedir alertas", async () => {
  tablas = { sps_transformaciones_fruver_corridas: [corrida(), corrida({ id: 2, entorno: "QA" })] };
  consultas = [];
  const { data, total } = await Traza.listarEjecuciones(normalizarFiltrosEjecuciones({ job: "fruver" }));
  assert.equal(consultas[0].t, "sps_transformaciones_fruver_corridas");
  assert.equal(consultas[0].columnas.includes("alertas"), false);
  assert.match(consultas[0].columnas, /\bcorrida\b/);
  assert.deepEqual(data.map((c) => c.id), [1]);
  assert.equal(total, 1);
});

test("obtenerEjecucion(fruver): no pide la columna alertas y 404 si no existe", async () => {
  tablas = { sps_transformaciones_fruver_corridas: [corrida()] };
  consultas = [];
  const c = await Traza.obtenerEjecucion("fruver", 1);
  assert.equal(c.corrida, "1540");
  assert.equal(consultas[0].columnas.includes("alertas"), false);
  await assert.rejects(() => Traza.obtenerEjecucion("fruver", 99), (e) => e.statusCode === 404);
});

test("documentosDeEjecucion(fruver): filtra por entorno, fecha y franja de la corrida", async () => {
  tablas = {
    sps_transformaciones_fruver_docs: [
      doc({ id: 1 }),
      doc({ id: 2, tipo_dto: "CSA", lineas: [{ item: "0179773", um: "KL", costo: 3500, cantidad: 12 }] }),
      doc({ id: 3, corrida: "2200" }),
      doc({ id: 4, fecha: "2026-12-19" }),
      doc({ id: 5, entorno: "QA" }),
    ],
  };
  const docs = await Traza.documentosDeEjecucion("fruver", corrida());
  assert.deepEqual(docs.map((d) => d.id), [1, 2]);
});

test("armarDetalleFruver: agrupa CEI/CSA por tienda y deriva el estado", () => {
  const { tiendas } = armarDetalleFruver([
    doc({ id: 1 }),
    doc({ id: 2, tipo_dto: "CSA", status: "ERROR", error: "Sin saldo" }),
    doc({ id: 3, co: "002", bodega: "B2" }),
  ]);
  assert.equal(tiendas.length, 2);
  const t1 = tiendas.find((t) => t.co === "001");
  assert.equal(t1.cei.id, 1);
  assert.equal(t1.csa.id, 2);
  assert.equal(t1.estado, "ERROR");
  assert.equal(t1.con_novedades, false);
  assert.equal(tiendas.find((t) => t.co === "002").csa, null);
});

test("controlador obtenerEjecucion(fruver): corrida con bloque github y tiendas", async () => {
  tablas = {
    sps_transformaciones_fruver_corridas: [corrida()],
    sps_transformaciones_fruver_docs: [doc({ id: 1 }), doc({ id: 2, tipo_dto: "CSA" })],
  };
  const res = respuesta();
  let err;
  await Ctrl.obtenerEjecucion({ params: { job: "fruver", id: "1" } }, res, (e) => (err = e));
  assert.equal(err, undefined);
  assert.equal(res.body.job, "fruver");
  assert.equal(res.body.truncado, false);
  assert.equal(res.body.corrida.github.url, "https://github.com/o/r/actions/runs/7");
  assert.equal("github_run_url" in res.body.corrida, false);
  assert.equal(res.body.tiendas.length, 1);
  assert.equal(res.body.tiendas[0].estado, "OK");
});

test("obtenerFruverDoc: devuelve el documento completo y 404 si no existe", async () => {
  tablas = { sps_transformaciones_fruver_docs: [doc({ id: 9, payload: { a: 1 }, respuesta: { ok: true } })] };
  const res = respuesta();
  await Ctrl.obtenerFruverDoc({ params: { id: "9" } }, res, (e) => assert.fail(e));
  assert.deepEqual(res.body.data.payload, { a: 1 });
  let err;
  await Ctrl.obtenerFruverDoc({ params: { id: "10" } }, respuesta(), (e) => (err = e));
  assert.equal(err.statusCode, 404);
});
