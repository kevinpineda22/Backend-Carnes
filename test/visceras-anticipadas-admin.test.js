// Asociación del ADMIN de vísceras anticipadas a un taller de res ya cerrado y libre, con Supabase FALSO.
// Usa mock.module: npm test corre con --experimental-test-module-mocks.
import test, { mock, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL, fileURLToPath } from "node:url";

const RAIZ = fileURLToPath(new URL("../src/", import.meta.url));
const url = (p) => pathToFileURL(RAIZ + p).href;

let tablas = {};
// Gancho de prueba: se dispara una vez justo después de escribir renglones (simula un cambio entre la revisión y la escritura).
let alEscribirItems = null;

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
    if (this.upd && this.t === "carnes_recepcion_items" && alEscribirItems) {
      const gancho = alEscribirItems;
      alEscribirItems = null;
      gancho();
    }
    return { data: this.uno ? filas[0] ?? null : filas, error: null };
  }
  then(ok, ko) { return Promise.resolve(this.ejecutar()).then(ok, ko); }
}

mock.module(url("config/supabase.js"), { namedExports: { supabase: { from: (t) => new Q(t) } } });
const Recepcion = await import(url("models/Recepcion.model.js"));

const dia = (atras) => new Date(Date.now() - 5 * 3600 * 1000 - atras * 86400000).toISOString().slice(0, 10);
const vicera = (id, recepcionId, descripcion, cantidad) => ({
  id, recepcion_id: recepcionId, tipo: "vicera", descripcion, cantidad: String(cantidad), unidad: "KL", orden: 2,
});
const fila = (id) => tablas.carnes_recepciones.find((r) => r.id === id);
const rechaza = (promesa, estado, patron) =>
  assert.rejects(promesa, (e) => e.statusCode === estado && (!patron || patron.test(e.message)));

beforeEach(() => {
  alEscribirItems = null;
  tablas = {
    carnes_recepciones: [
      // Taller cerrado hace 2 días, libre (el caso real: su preliquidación se anuló).
      { id: 300, especie: "res", sede_id: 4, estado: "Aprobado", fecha_ingreso: dia(2), novillos: "2", solo_visceras: false, liquidacion_id: null, preliquidacion_id: null },
      // Solo vísceras de hoy, de la misma sede: las que reemplazan.
      { id: 240, especie: "res", sede_id: 4, estado: "Aprobado", fecha_ingreso: dia(0), novillos: "2", solo_visceras: true, taller_recepcion_id: null, preliquidacion_id: null },
      { id: 241, especie: "res", sede_id: 9, estado: "Aprobado", fecha_ingreso: dia(0), novillos: "1", solo_visceras: true, taller_recepcion_id: null, preliquidacion_id: null },
      { id: 242, especie: "res", sede_id: 4, estado: "Aprobado", fecha_ingreso: dia(1), novillos: "1", solo_visceras: true, taller_recepcion_id: 301, preliquidacion_id: null },
      { id: 301, especie: "res", sede_id: 4, estado: "Aprobado", fecha_ingreso: dia(1), novillos: "1", solo_visceras: false, liquidacion_id: null, preliquidacion_id: null },
    ],
    carnes_siesa_envios: [
      { id: 90, recepcion_id: 240, tipo: "visceras_recepcion", estado: "ok", referencia: "TC VISC R240", enviado_at: "2026-12-04T15:00:00Z" },
    ],
    carnes_recepcion_items: [
      vicera(1, 300, "Higado", 7.2),
      vicera(2, 300, "Mondongo", 11),
      vicera(3, 240, "Mondongo", 12.4),
    ],
  };
});

test("admin: asocia la de solo vísceras a un taller cerrado y libre, y deja en 0 las vísceras del taller", async () => {
  const r = await Recepcion.asociarViscerasATallerLibre(300, 240);
  assert.equal(fila(240).taller_recepcion_id, 300);
  assert.ok(tablas.carnes_recepcion_items.filter((i) => i.recepcion_id === 300).every((i) => Number(i.cantidad) === 0));
  assert.deepEqual(r.asociadas.map((a) => a.id), [240]);
  assert.equal(r.siesa_solo, "ok");
  assert.equal(r.aviso, null);
  assert.equal(r.libre, true);
});

test("admin: sin CEI ok en la de solo vísceras igual asocia, pero avisa", async () => {
  tablas.carnes_siesa_envios[0].estado = "error";
  const r = await Recepcion.asociarViscerasATallerLibre(300, 240);
  assert.equal(fila(240).taller_recepcion_id, 300);
  assert.equal(r.siesa_solo, null);
  assert.match(r.aviso, /SIESA/);
});

test("admin: la de solo vísceras de otra sede se rechaza", async () => {
  await rechaza(Recepcion.asociarViscerasATallerLibre(300, 241), 409, /otra sede/);
  assert.equal(fila(241).taller_recepcion_id, null);
});

test("admin: un taller vinculado a una preliquidación se rechaza", async () => {
  fila(300).preliquidacion_id = 25;
  await rechaza(Recepcion.asociarViscerasATallerLibre(300, 240), 409, /preliquidación #25/);
  assert.equal(fila(240).taller_recepcion_id, null);
  assert.ok(tablas.carnes_recepcion_items.filter((i) => i.recepcion_id === 300).every((i) => Number(i.cantidad) > 0));
});

test("admin: un taller que no está Aprobado, o ya liquidado, se rechaza", async () => {
  fila(300).estado = "Borrador";
  await rechaza(Recepcion.asociarViscerasATallerLibre(300, 240), 409, /Borrador/);
  fila(300).estado = "Aprobado";
  fila(300).liquidacion_id = 7;
  await rechaza(Recepcion.asociarViscerasATallerLibre(300, 240), 409, /liquidación #7/);
});

test("admin: un taller con su CEI de vísceras vigente (ok, enviando, sin_confirmar) o duplicado se rechaza", async () => {
  for (const estado of ["ok", "enviando", "sin_confirmar", "duplicado"]) {
    tablas.carnes_siesa_envios = [
      tablas.carnes_siesa_envios[0],
      { id: 91, recepcion_id: 300, tipo: "visceras_recepcion", estado, referencia: "TC VISC R300", enviado_at: "2026-12-03T15:00:00Z" },
    ];
    await rechaza(Recepcion.asociarViscerasATallerLibre(300, 240), 409, /Anúlelo primero en SIESA/);
    assert.equal(fila(240).taller_recepcion_id, null, estado);
  }
  assert.ok(tablas.carnes_recepcion_items.filter((i) => i.recepcion_id === 300).every((i) => Number(i.cantidad) > 0));
});

test("admin: un taller con su CEI de vísceras anulado (o sin CEI) sí se asocia", async () => {
  tablas.carnes_siesa_envios.push({ id: 91, recepcion_id: 300, tipo: "visceras_recepcion", estado: "anulado", referencia: "TC VISC R300", enviado_at: "2026-12-03T15:00:00Z" });
  await Recepcion.asociarViscerasATallerLibre(300, 240);
  assert.equal(fila(240).taller_recepcion_id, 300);
});

test("admin: la de solo vísceras ya asignada a otro taller o a una preliquidación se rechaza", async () => {
  await rechaza(Recepcion.asociarViscerasATallerLibre(300, 242), 409, /taller #301/);
  fila(240).preliquidacion_id = 30;
  await rechaza(Recepcion.asociarViscerasATallerLibre(300, 240), 409, /preliquidación #30/);
  assert.equal(fila(300).solo_visceras, false);
  assert.ok(tablas.carnes_recepcion_items.filter((i) => i.recepcion_id === 300).every((i) => Number(i.cantidad) > 0));
});

test("admin: una de solo vísceras demasiado vieja respecto del taller se rechaza; una más nueva no tiene tope", async () => {
  fila(240).fecha_ingreso = dia(2 + 15);
  await rechaza(Recepcion.asociarViscerasATallerLibre(300, 240), 409, /no corresponde a este taller/);
  fila(240).fecha_ingreso = dia(-30);
  await Recepcion.asociarViscerasATallerLibre(300, 240);
  assert.equal(fila(240).taller_recepcion_id, 300);
});

test("admin: una recepción que no es de solo vísceras o no existe se rechaza", async () => {
  await rechaza(Recepcion.asociarViscerasATallerLibre(300, 301), 409, /no es de solo vísceras/);
  await rechaza(Recepcion.asociarViscerasATallerLibre(300, 999), 404);
});

test("admin: lista pendientes de cualquier fecha (dentro del margen) y dice si el taller está libre", async () => {
  fila(240).fecha_ingreso = dia(-5);
  const r = await Recepcion.viscerasAnticipadasDeTallerAdmin(300);
  assert.deepEqual(r.pendientes.map((p) => p.id), [240]);
  assert.equal(r.libre, true);
  assert.equal(r.motivo_no_libre, null);
  assert.equal(r.siesa_taller, null);

  tablas.carnes_siesa_envios.push({ id: 91, recepcion_id: 300, tipo: "visceras_recepcion", estado: "ok", referencia: "TC VISC R300", enviado_at: "2026-12-03T15:00:00Z" });
  fila(300).preliquidacion_id = 25;
  const ocupado = await Recepcion.viscerasAnticipadasDeTallerAdmin(300);
  assert.equal(ocupado.libre, false);
  assert.match(ocupado.motivo_no_libre, /preliquidación #25/);
  assert.equal(ocupado.siesa_taller, "ok");
});

test("admin: quitar deja pendiente la de solo vísceras y NO restaura las vísceras del taller", async () => {
  await Recepcion.asociarViscerasATallerLibre(300, 240);
  const r = await Recepcion.quitarViscerasATallerLibre(300, 240);
  assert.equal(fila(240).taller_recepcion_id, null);
  assert.deepEqual(r.pendientes.map((p) => p.id), [240]);
  assert.ok(tablas.carnes_recepcion_items.filter((i) => i.recepcion_id === 300).every((i) => Number(i.cantidad) === 0));
  assert.match(r.aviso, /quedan en 0/);
});

test("admin: quitar rechaza un taller vinculado a una preliquidación y una asociación que no existe", async () => {
  await rechaza(Recepcion.quitarViscerasATallerLibre(300, 240), 404);
  await Recepcion.asociarViscerasATallerLibre(300, 240);
  fila(300).preliquidacion_id = 31;
  await rechaza(Recepcion.quitarViscerasATallerLibre(300, 240), 409, /preliquidación #31/);
  assert.equal(fila(240).taller_recepcion_id, 300);
});

test("carrera: el CEI propio del taller sale entre la revisión y la escritura: se revierte la asociación y se devuelven las vísceras", async () => {
  alEscribirItems = () =>
    tablas.carnes_siesa_envios.push({ id: 91, recepcion_id: 300, tipo: "visceras_recepcion", estado: "ok", referencia: "TC VISC R300", enviado_at: "2026-12-04T15:00:00Z" });
  await rechaza(Recepcion.asociarViscerasATallerLibre(300, 240), 409, /Anúlelo primero en SIESA/);
  assert.equal(fila(240).taller_recepcion_id, null);
  assert.deepEqual(
    tablas.carnes_recepcion_items.filter((i) => i.recepcion_id === 300).map((i) => i.cantidad),
    ["7.2", "11"],
  );
});

test("carrera: el taller entra a una preliquidación (o se liquida) entre la revisión y la escritura: se revierte", async () => {
  alEscribirItems = () => { fila(300).preliquidacion_id = 25; };
  await rechaza(Recepcion.asociarViscerasATallerLibre(300, 240), 409, /preliquidación #25/);
  assert.equal(fila(240).taller_recepcion_id, null);
  assert.ok(tablas.carnes_recepcion_items.filter((i) => i.recepcion_id === 300).every((i) => Number(i.cantidad) > 0));

  fila(300).preliquidacion_id = null;
  alEscribirItems = () => { fila(300).liquidacion_id = 7; };
  await rechaza(Recepcion.asociarViscerasATallerLibre(300, 240), 409, /liquidación #7/);
  assert.equal(fila(240).taller_recepcion_id, null);
  assert.deepEqual(
    tablas.carnes_recepcion_items.filter((i) => i.recepcion_id === 300).map((i) => i.cantidad),
    ["7.2", "11"],
  );
});
