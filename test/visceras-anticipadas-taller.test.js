// Vísceras anticipadas asociadas a la recepción del taller (sql/049 + sql/051), con Supabase FALSO.
// Usa mock.module: npm test corre con --experimental-test-module-mocks.
import test, { mock, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL, fileURLToPath } from "node:url";

const RAIZ = fileURLToPath(new URL("../src/", import.meta.url));
const url = (p) => pathToFileURL(RAIZ + p).href;

let tablas = {};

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
    const filas = (tablas[this.t] || []).filter((r) => this.f.every((g) => g(r)));
    if (this.upd) for (const r of filas) Object.assign(r, this.upd);
    return { data: this.uno ? filas[0] ?? null : filas, error: null };
  }
  then(ok, ko) { return Promise.resolve(this.ejecutar()).then(ok, ko); }
}

mock.module(url("config/supabase.js"), { namedExports: { supabase: { from: (t) => new Q(t) } } });
const Recepcion = await import(url("models/Recepcion.model.js"));

const hoy = new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);
const vicera = (id, recepcionId, descripcion, cantidad) => ({
  id, recepcion_id: recepcionId, tipo: "vicera", descripcion, cantidad: String(cantidad), unidad: "KL", orden: 2,
});

beforeEach(() => {
  tablas = {
    carnes_recepciones: [
      { id: 300, especie: "res", sede_id: 4, estado: "Borrador", fecha_ingreso: hoy, novillos: "2", solo_visceras: false },
      { id: 240, especie: "res", sede_id: 4, estado: "Aprobado", fecha_ingreso: hoy, novillos: "2", solo_visceras: true, taller_recepcion_id: null, preliquidacion_id: null },
      { id: 241, especie: "res", sede_id: 9, estado: "Aprobado", fecha_ingreso: hoy, novillos: "1", solo_visceras: true, taller_recepcion_id: null, preliquidacion_id: null },
    ],
    carnes_siesa_envios: [
      { id: 90, recepcion_id: 240, tipo: "visceras_recepcion", estado: "ok", referencia: "TC VISC R240", enviado_at: "2026-12-02T15:00:00Z" },
    ],
    carnes_recepcion_items: [
      vicera(1, 300, "Higado", 7.2),
      vicera(2, 300, "Mondongo", 11),
      vicera(3, 240, "Mondongo", 12.4),
      vicera(4, 240, "Higado", 7.2),
    ],
  };
});

test("al abrir el taller se ofrecen las vísceras pendientes de SU sede (no las de otra)", async () => {
  const r = await Recepcion.viscerasAnticipadasDeTaller(300);
  assert.deepEqual(r.pendientes.map((p) => p.id), [240]);
  assert.deepEqual(r.asociadas, []);
  assert.deepEqual(r.pendientes[0].visceras.map((v) => v.descripcion), ["Mondongo", "Higado"]);
});

test("asociar: la de solo vísceras queda del taller y las vísceras del taller pasan a 0 (no se vuelven a ingresar)", async () => {
  const r = await Recepcion.asociarViscerasAnticipadas(300, 240);
  assert.equal(tablas.carnes_recepciones.find((x) => x.id === 240).taller_recepcion_id, 300);
  assert.ok(tablas.carnes_recepcion_items.filter((i) => i.recepcion_id === 300).every((i) => Number(i.cantidad) === 0));
  assert.deepEqual(r.asociadas.map((a) => a.id), [240]);
  assert.deepEqual(r.pendientes, []);
});

test("asociar: no se puede la de otra sede, ni con el taller ya cerrado", async () => {
  await assert.rejects(Recepcion.asociarViscerasAnticipadas(300, 241), (e) => e.statusCode === 409);
  tablas.carnes_recepciones[0].estado = "Aprobado";
  await assert.rejects(Recepcion.asociarViscerasAnticipadas(300, 240), (e) => e.statusCode === 409);
  assert.equal(tablas.carnes_recepciones.find((x) => x.id === 240).taller_recepcion_id, null);
});

test("quitar: vuelve a quedar pendiente", async () => {
  await Recepcion.asociarViscerasAnticipadas(300, 240);
  const r = await Recepcion.quitarViscerasAnticipadas(300, 240);
  assert.equal(tablas.carnes_recepciones.find((x) => x.id === 240).taller_recepcion_id, null);
  assert.deepEqual(r.pendientes.map((p) => p.id), [240]);
});

test("asociar: solo vísceras que ya están en SIESA (CEI ok)", async () => {
  tablas.carnes_siesa_envios[0].estado = "error";
  await assert.rejects(Recepcion.asociarViscerasAnticipadas(300, 240), (e) => e.statusCode === 409 && /SIESA/.test(e.message));
  assert.equal(tablas.carnes_recepciones.find((x) => x.id === 240).taller_recepcion_id, null);
});

test("un taller con vísceras asociadas no se puede marcar como solo vísceras", async () => {
  await Recepcion.asociarViscerasAnticipadas(300, 240);
  await assert.rejects(Recepcion.guardarBorrador(300, { solo_visceras: true, items: [] }), (e) => e.statusCode === 409);
});

test("las vísceras llevan su valor (cantidad x costo_base) y el subtotal del origen", async () => {
  tablas.carnes_recepcion_items.find((i) => i.id === 3).costo_base = "5000";
  tablas.carnes_recepcion_items.find((i) => i.id === 4).costo_base = "10000";
  await Recepcion.asociarViscerasAnticipadas(300, 240);
  const [a] = (await Recepcion.viscerasAnticipadasDeTaller(300)).asociadas;
  assert.deepEqual(a.visceras.map((v) => [v.descripcion, v.valor]), [["Mondongo", "62000.00"], ["Higado", "72000.00"]]);
  assert.equal(a.valor, "134000.00");
});

test("detalle del admin de un taller con vísceras asociadas: trae visceras_anticipadas (sin tocar sus datos)", async () => {
  Object.assign(tablas.carnes_recepciones.find((x) => x.id === 240), { taller_recepcion_id: 300 });
  const d = await Recepcion.obtenerDetalleAdmin(300);
  assert.deepEqual(d.visceras_anticipadas.map((a) => [a.id, a.siesa]), [[240, "ok"]]);
  assert.ok(tablas.carnes_recepcion_items.filter((i) => i.recepcion_id === 300).every((i) => Number(i.cantidad) > 0));
  const sinAsociadas = await Recepcion.obtenerDetalleAdmin(241);
  assert.equal("visceras_anticipadas" in sinAsociadas, false);
});
