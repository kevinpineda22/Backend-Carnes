// Asociación automática de las vísceras anticipadas al cerrar un taller de res (sql/049 + sql/051), con Supabase FALSO.
// Usa mock.module: npm test corre con --experimental-test-module-mocks.
import test, { mock, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL, fileURLToPath } from "node:url";

const RAIZ = fileURLToPath(new URL("../src/", import.meta.url));
const url = (p) => pathToFileURL(RAIZ + p).href;

let tablas = {};
// Fallas inyectables del Supabase falso: lectura de envíos, limpieza de renglones y cambio de estado del taller.
let fallas = {};

class Q {
  constructor(t) { this.t = t; this.f = []; }
  select() { return this; }
  eq(c, v) { this.f.push((r) => r[c] != null && String(r[c]) === String(v)); return this; }
  is(c, v) { this.f.push((r) => (r[c] ?? null) === v); return this; }
  in(c, vs) { this.f.push((r) => vs.map(String).includes(String(r[c]))); return this; }
  gte(c, v) { this.f.push((r) => r[c] >= v); return this; }
  order() { return this; }
  limit() { return this; }
  update(v) { this.upd = v; return this; }
  maybeSingle() { this.uno = true; return this; }
  ejecutar() {
    if (fallas.envios && this.t === "carnes_siesa_envios") return { data: null, error: { message: "caída de lectura" } };
    if (fallas.items && this.upd && this.t === "carnes_recepcion_items") return { data: null, error: { message: "caída de escritura" } };
    if (fallas.estado && this.upd && this.t === "carnes_recepciones" && this.upd.estado) return { data: null, error: { message: "no cierra" } };
    const filas = (tablas[this.t] || []).filter((r) => this.f.every((g) => g(r)));
    if (this.upd) for (const r of filas) Object.assign(r, this.upd);
    // Copias, como la base real: quien lee no ve cambiar sus filas cuando otro las actualiza.
    const copias = filas.map((r) => ({ ...r }));
    return { data: this.uno ? copias[0] ?? null : copias, error: null };
  }
  then(ok, ko) { return Promise.resolve(this.ejecutar()).then(ok, ko); }
}

mock.module(url("config/supabase.js"), { namedExports: { supabase: { from: (t) => new Q(t) } } });
const Recepcion = await import(url("models/Recepcion.model.js"));

const FIRMA = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const OTRO = { otro: true, nombre: "Maria Perez", cedula: "12345678" };
const silencio = { info() {}, warn() {}, error() {} };

const hoy = new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);
const hace = (dias) => new Date(Date.now() - 5 * 3600 * 1000 - dias * 86_400_000).toISOString().slice(0, 10);
const item = (id, recepcionId, tipo, descripcion, cantidad) => ({
  id, recepcion_id: recepcionId, tipo, descripcion, cantidad: String(cantidad), unidad: "KL", orden: tipo === "vicera" ? 2 : 1,
});
const solo = (id, extra = {}) => ({
  id, especie: "res", sede_id: 4, estado: "Aprobado", fecha_ingreso: hoy, novillos: "2", solo_visceras: true,
  taller_recepcion_id: null, preliquidacion_id: null, ...extra,
});
const cei = (recepcionId, estado = "ok") => ({ id: 90 + recepcionId, recepcion_id: recepcionId, tipo: "visceras_recepcion", estado, referencia: `TC VISC R${recepcionId}`, enviado_at: "2026-12-02T15:00:00Z" });

let alertas;
const encolar = async (alerta) => {
  alertas.push(alerta);
  return { ok: true, encolada: true };
};
const deps = { encolar, log: silencio };

beforeEach(() => {
  alertas = [];
  fallas = {};
  tablas = {
    carnes_recepciones: [
      { id: 300, especie: "res", sede_id: 4, estado: "Borrador", fecha_ingreso: hoy, novillos: "2", solo_visceras: false },
      solo(240),
      solo(241, { sede_id: 9 }),
    ],
    carnes_siesa_envios: [cei(240), cei(241)],
    carnes_recepcion_items: [
      item(1, 300, "corte", "Lomo", 30),
      item(2, 300, "vicera", "Higado", 7.2),
      item(3, 300, "vicera", "Mondongo", 11),
      item(4, 240, "vicera", "Mondongo", 12.4),
      item(5, 240, "vicera", "Higado", 7.2),
    ],
  };
});

const viscerasDelTaller = () => tablas.carnes_recepcion_items.filter((i) => i.recepcion_id === 300 && i.tipo === "vicera");
const soloDe = (id) => tablas.carnes_recepciones.find((r) => r.id === id);
const taller = () => tablas.carnes_recepciones.find((r) => r.id === 300);

test("cerrar un taller de res asocia solas las vísceras anticipadas de su sede (CEI ok) y deja en 0 las del taller", async () => {
  const r = await Recepcion.asociarViscerasAnticipadasAlCerrar(taller(), deps);
  assert.deepEqual(r, { asociadas: [240], sinSiesa: [], fallidas: [] });
  assert.equal(soloDe(240).taller_recepcion_id, 300);
  assert.ok(viscerasDelTaller().every((i) => Number(i.cantidad) === 0));
  assert.equal(Number(tablas.carnes_recepcion_items.find((i) => i.id === 1).cantidad), 30, "los cortes no se tocan");
  assert.deepEqual(alertas, []);
});

test("finalizar asocia ANTES de salir de Borrador y el taller cierra sin vísceras propias", async () => {
  let estadoAlAsociar = null;
  const asociarVisceras = async (recepcion) => {
    estadoAlAsociar = taller().estado;
    return Recepcion.asociarViscerasAnticipadasAlCerrar(recepcion, deps);
  };
  const cerrada = await Recepcion.finalizar(300, { recibido_por: "a@b.co", recibidor: OTRO, firma_data: FIRMA }, undefined, { asociarVisceras });
  assert.equal(estadoAlAsociar, "Borrador");
  assert.equal(cerrada.estado, "Aprobado");
  assert.equal(soloDe(240).taller_recepcion_id, 300);
  assert.ok(cerrada.items.filter((i) => i.tipo === "vicera").every((i) => Number(i.cantidad) === 0));
});

test("CEI que no está ok: se asocia igual (la liquidación del taller lo necesita) y se avisa al admin que hay que reenviarlas", async () => {
  for (const estado of ["enviando", "sin_confirmar"]) {
    tablas.carnes_siesa_envios = [cei(240, estado), cei(241)];
    tablas.carnes_recepciones.find((r) => r.id === 240).taller_recepcion_id = null;
    for (const i of viscerasDelTaller()) i.cantidad = "5";
    alertas = [];
    const r = await Recepcion.asociarViscerasAnticipadasAlCerrar(taller(), deps);
    assert.deepEqual(r, { asociadas: [240], sinSiesa: [240], fallidas: [] }, estado);
    assert.equal(soloDe(240).taller_recepcion_id, 300);
    assert.ok(viscerasDelTaller().every((i) => Number(i.cantidad) === 0));
    assert.equal(alertas.length, 1);
    assert.equal(alertas[0].evento, "visceras_anticipadas_sin_siesa");
    assert.equal(alertas[0].ocurrencia, 240);
    assert.deepEqual(alertas[0].detalle, { recepcion_id: 240, taller_id: 300, siesa_estado: estado });
  }
  // Sin envío vigente (nunca salió, o falló: `error` no es vigente) también se asocia y se avisa.
  tablas.carnes_siesa_envios = [cei(240, "error")];
  tablas.carnes_recepciones.find((r) => r.id === 240).taller_recepcion_id = null;
  alertas = [];
  assert.deepEqual((await Recepcion.asociarViscerasAnticipadasAlCerrar(taller(), deps)).sinSiesa, [240]);
  assert.equal(alertas[0].detalle.siesa_estado, "sin envío");
});

test("el estado del CEI de las asociadas queda visible para las pantallas (asociadas[].siesa)", async () => {
  tablas.carnes_siesa_envios = [cei(240, "enviando")];
  await Recepcion.asociarViscerasAnticipadasAlCerrar(taller(), deps);
  const r = await Recepcion.viscerasAnticipadasDeTaller(300);
  assert.deepEqual(r.asociadas.map((a) => [a.id, a.siesa]), [[240, "enviando"]]);
  assert.deepEqual(r.pendientes, []);
});

test("finalizar con CEI no ok cierra igual: asocia, deja las vísceras del taller en 0 y avisa", async () => {
  tablas.carnes_siesa_envios = [cei(240, "error")];
  const asociarVisceras = (recepcion) => Recepcion.asociarViscerasAnticipadasAlCerrar(recepcion, deps);
  const cerrada = await Recepcion.finalizar(300, { recibido_por: "a@b.co", recibidor: OTRO, firma_data: FIRMA }, undefined, { asociarVisceras });
  assert.equal(cerrada.estado, "Aprobado");
  assert.equal(soloDe(240).taller_recepcion_id, 300);
  assert.equal(alertas.length, 1);
});

test("las vísceras de otra sede no se asocian ni generan alerta", async () => {
  tablas.carnes_siesa_envios = [cei(241, "error")];
  tablas.carnes_recepciones = [taller(), solo(241, { sede_id: 9 })];
  const r = await Recepcion.asociarViscerasAnticipadasAlCerrar(taller(), deps);
  assert.deepEqual(r, { asociadas: [], sinSiesa: [], fallidas: [] });
  assert.equal(soloDe(241).taller_recepcion_id, null);
  assert.deepEqual(alertas, []);
});

test("no son pendientes (no se tocan): ya asociadas a otro taller, en una preliquidación, viejas (> 14 días) o sin cerrar", async () => {
  tablas.carnes_recepciones = [
    taller(),
    solo(240, { taller_recepcion_id: 299 }),
    solo(242, { preliquidacion_id: 7 }),
    solo(243, { fecha_ingreso: hace(20) }),
    solo(244, { estado: "Borrador" }),
  ];
  tablas.carnes_siesa_envios = [];
  const r = await Recepcion.asociarViscerasAnticipadasAlCerrar(taller(), deps);
  assert.deepEqual(r, { asociadas: [], sinSiesa: [], fallidas: [] });
  assert.deepEqual(alertas, []);
});

test("asocia todas las pendientes de la sede y avisa solo de las que no están en SIESA", async () => {
  tablas.carnes_recepciones.push(solo(245));
  tablas.carnes_siesa_envios = [cei(240), cei(245, "error")];
  const r = await Recepcion.asociarViscerasAnticipadasAlCerrar(taller(), deps);
  assert.deepEqual(r, { asociadas: [240, 245], sinSiesa: [245], fallidas: [] });
  assert.equal(soloDe(240).taller_recepcion_id, 300);
  assert.equal(soloDe(245).taller_recepcion_id, 300);
  assert.deepEqual(alertas.map((a) => a.ocurrencia), [245]);
});

test("cerrar una recepción solo vísceras, un cerdo o un taller ya cerrado no asocia nada", async () => {
  const leerPendientes = async () => assert.fail("no debe ni mirar los pendientes");
  const vacio = { asociadas: [], sinSiesa: [], fallidas: [] };
  assert.deepEqual(await Recepcion.asociarViscerasAnticipadasAlCerrar({ ...taller(), solo_visceras: true }, { ...deps, leerPendientes }), vacio);
  assert.deepEqual(await Recepcion.asociarViscerasAnticipadasAlCerrar({ ...taller(), especie: "cerdo" }, { ...deps, leerPendientes }), vacio);
  assert.deepEqual(await Recepcion.asociarViscerasAnticipadasAlCerrar({ ...taller(), estado: "Aprobado" }, { ...deps, leerPendientes }), vacio);
  assert.equal(soloDe(240).taller_recepcion_id, null);
});

test("nunca lanza: un error al leer los pendientes se registra y el cierre sigue", async () => {
  const errores = [];
  const leerPendientes = async () => {
    throw new Error("base caída");
  };
  const r = await Recepcion.asociarViscerasAnticipadasAlCerrar(taller(), { ...deps, leerPendientes, log: { ...silencio, error: (m) => errores.push(m) } });
  assert.deepEqual(r, { asociadas: [], sinSiesa: [], fallidas: [], error: "base caída" });
  assert.match(errores[0], /base caída/);
});

test("un error al asociar una pendiente se avisa con el motivo y no frena a las demás", async () => {
  tablas.carnes_recepciones.push(solo(245));
  tablas.carnes_siesa_envios = [cei(240), cei(245)];
  const leerPendientes = async () => ({ pendientes: [{ id: 240, siesa: "ok" }, { id: 245, siesa: "ok" }] });
  // La primera falla al escribir; la segunda sí se asocia.
  const original = tablas.carnes_recepciones;
  Object.defineProperty(original[1], "taller_recepcion_id", { get: () => null, set() { throw new Error("escritura rota"); }, configurable: true });
  const r = await Recepcion.asociarViscerasAnticipadasAlCerrar(taller(), { ...deps, leerPendientes });
  assert.deepEqual(r.fallidas, [240]);
  assert.deepEqual(r.asociadas, [245]);
  assert.equal(alertas.length, 1);
  assert.equal(alertas[0].ocurrencia, 240);
  assert.match(alertas[0].detalle.motivo, /escritura rota/);
});

test("finalizar no falla aunque la asociación automática lance", async () => {
  const asociarVisceras = async () => {
    throw new Error("explotó");
  };
  const cerrada = await Recepcion.finalizar(300, { recibido_por: "a@b.co", recibidor: OTRO, firma_data: FIRMA }, undefined, { asociarVisceras });
  assert.equal(cerrada.estado, "Aprobado");
});

test("la asociación manual sigue disponible y exige CEI ok", async () => {
  tablas.carnes_siesa_envios = [cei(240, "error")];
  await assert.rejects(Recepcion.asociarViscerasAnticipadas(300, 240), (e) => e.statusCode === 409);
  tablas.carnes_siesa_envios = [cei(240)];
  const r = await Recepcion.asociarViscerasAnticipadas(300, 240);
  assert.deepEqual(r.asociadas.map((a) => a.id), [240]);
});

test("un fallo al leer el estado del CEI no rompe la lista: se asocia igual y se avisa que no está en SIESA", async () => {
  fallas.envios = true;
  const r = await Recepcion.asociarViscerasAnticipadasAlCerrar(taller(), deps);
  assert.deepEqual(r, { asociadas: [240], sinSiesa: [240], fallidas: [] });
  assert.equal(soloDe(240).taller_recepcion_id, 300);
});

test("si no se pueden leer las pendientes se avisa al admin con el taller como ocurrencia (no solo un log)", async () => {
  const r = await Recepcion.asociarViscerasAnticipadasAlCerrar(taller(), {
    ...deps,
    leerPendientes: async () => {
      throw new Error("lectura caída");
    },
  });
  assert.equal(r.error, "lectura caída");
  assert.equal(alertas.length, 1);
  assert.equal(alertas[0].evento, "visceras_anticipadas_sin_siesa");
  assert.equal(alertas[0].ocurrencia, 300);
  assert.equal(alertas[0].detalle.taller_id, 300);
  assert.match(alertas[0].detalle.motivo, /lectura caída/);
  assert.equal(soloDe(240).taller_recepcion_id, null);
});

test("si no se pueden limpiar las vísceras del taller, la asociación se revierte y el aviso lo dice", async () => {
  fallas.items = true;
  const r = await Recepcion.asociarViscerasAnticipadasAlCerrar(taller(), deps);
  assert.deepEqual(r, { asociadas: [], sinSiesa: [], fallidas: [240] });
  assert.equal(soloDe(240).taller_recepcion_id, null, "no queda asociada con las vísceras del taller sin anular");
  assert.match(alertas[0].detalle.motivo, /se revirtió/);
});

test("finalizar: si el cierre falla después de asociar, la asociación se deshace (el taller puede reintentar)", async () => {
  fallas.estado = true;
  const asociarVisceras = (recepcion) => Recepcion.asociarViscerasAnticipadasAlCerrar(recepcion, deps);
  await assert.rejects(Recepcion.finalizar(300, { recibido_por: "a@b.co", recibidor: OTRO, firma_data: FIRMA }, undefined, { asociarVisceras }));
  assert.equal(soloDe(240).taller_recepcion_id, null);
  assert.equal(taller().estado, "Borrador");
  // Las vísceras del taller recuperan lo que tenían al empezar el cierre (no quedan en 0).
  assert.deepEqual(viscerasDelTaller().map((i) => Number(i.cantidad)), [7.2, 11]);
});
