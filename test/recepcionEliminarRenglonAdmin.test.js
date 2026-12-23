// Recepcion.eliminarRenglonAdmin: el admin borra cualquier renglón fuera de plantilla
// (tipo "adicional"), sea suyo o del recibidor, solo en Recibido/Aprobado.
// Supabase falso con mock.module.
import test, { mock, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL, fileURLToPath } from "node:url";

const RAIZ = fileURLToPath(new URL("../src/", import.meta.url));
const url = (p) => pathToFileURL(RAIZ + p).href;

let tablas = {};
let borrados = [];

class Q {
  constructor(t) { this.t = t; this.f = []; this.borrar = false; }
  select() { return this; }
  delete() { this.borrar = true; return this; }
  eq(c, v) { this.f.push((r) => String(r[c]) === String(v)); return this; }
  order() { return this; }
  maybeSingle() { this.single = true; return this; }
  then(res, rej) {
    const filas = (tablas[this.t] || []).filter((x) => this.f.every((g) => g(x)));
    if (this.borrar) {
      borrados.push(...filas.map((x) => ({ tabla: this.t, id: x.id })));
      tablas[this.t] = (tablas[this.t] || []).filter((x) => !filas.includes(x));
      return Promise.resolve({ data: null, error: null }).then(res, rej);
    }
    return Promise.resolve({ data: this.single ? filas[0] || null : filas, error: null }).then(res, rej);
  }
}
mock.module(url("config/supabase.js"), { namedExports: { supabase: { from: (t) => new Q(t) } } });
const Recepcion = await import(url("models/Recepcion.model.js"));

const sembrar = (estado = "Recibido") => {
  tablas = {
    carnes_recepciones: [
      { id: 1, estado },
      { id: 2, estado: "Recibido" },
    ],
    carnes_recepcion_items: [
      { id: 10, recepcion_id: 1, tipo: "carne", plantilla_item_id: 5, descripcion: "Lomo", cantidad: 3 },
      { id: 11, recepcion_id: 1, tipo: "adicional", plantilla_item_id: null, descripcion: "Cerdo canal", cantidad: 40, agregado_por: null },
      { id: 12, recepcion_id: 1, tipo: "adicional", plantilla_item_id: null, descripcion: "Pecho", cantidad: 5, agregado_por: "admin@x.co", agregado_at: "2026-12-01T10:00:00Z" },
      { id: 20, recepcion_id: 2, tipo: "adicional", plantilla_item_id: null, descripcion: "Otro", cantidad: 1 },
    ],
  };
  borrados = [];
};

beforeEach(() => {
  sembrar();
  mock.method(console, "info", () => {});
});

const estado = (code) => (e) => e.statusCode === code;

test("borra un adicional cargado por el recibidor en Recibido y deja log con quién", async () => {
  const r = await Recepcion.eliminarRenglonAdmin(1, 11, "admin@x.co");
  assert.deepEqual(r, { eliminado: 11 });
  assert.deepEqual(borrados, [{ tabla: "carnes_recepcion_items", id: 11 }]);
  const linea = console.info.mock.calls[0].arguments[0];
  assert.match(linea, /recepcion=1 item=11/);
  assert.match(linea, /Cerdo canal/);
  assert.match(linea, /por=admin@x\.co/);
});

test("borra un adicional agregado por el admin en Aprobado", async () => {
  sembrar("Aprobado");
  await Recepcion.eliminarRenglonAdmin(1, 12);
  assert.deepEqual(borrados, [{ tabla: "carnes_recepcion_items", id: 12 }]);
});

test("un renglón de plantilla responde 409 y no se borra", async () => {
  await assert.rejects(() => Recepcion.eliminarRenglonAdmin(1, 10), (e) => estado(409)(e) && /plantilla/.test(e.message));
  assert.equal(borrados.length, 0);
});

for (const est of ["Costeado", "Enviado_SIESA", "Borrador"]) {
  test(`en estado ${est} responde 409 y no borra`, async () => {
    sembrar(est);
    await assert.rejects(() => Recepcion.eliminarRenglonAdmin(1, 11), estado(409));
    assert.equal(borrados.length, 0);
  });
}

test("un renglón de otra recepción responde 404 y no se borra", async () => {
  await assert.rejects(() => Recepcion.eliminarRenglonAdmin(1, 20), estado(404));
  assert.equal(borrados.length, 0);
});
