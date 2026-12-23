// Kits: modelo y controlador con Supabase falso (mock.module). Sin red ni base.
import test, { mock, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL, fileURLToPath } from "node:url";

const RAIZ = fileURLToPath(new URL("../src/", import.meta.url));
const url = (p) => pathToFileURL(RAIZ + p).href;

let rpcLlamadas = [];
let rpcRespuesta;
let rpcError;
let kitsEnBase = [];
let consultas = [];
let errorUpdate = null;
let itemsCatalogo = [];

class Q {
  constructor(t) { this.t = t; this.filtros = []; }
  select(c) { this.columnas = c; return this; }
  eq(c, v) { this.filtros.push([c, v]); return this; }
  in(c, vs) { this.filtros.push([c, vs]); return this; }
  order(c, o) { (this.orden ||= []).push([c, o]); return this; }
  update(v) { this.upd = v; return this; }
  filas() {
    const base = this.t === "carnes_items_grupo_impositivo" ? itemsCatalogo : kitsEnBase;
    return base.filter((r) => this.filtros.every(([c, v]) => (Array.isArray(v) ? v.includes(r[c]) : String(r[c]) === String(v))));
  }
  ejecutar() {
    consultas.push({ tabla: this.t, filtros: this.filtros, upd: this.upd, orden: this.orden });
    if (this.upd) {
      if (errorUpdate) return { data: null, error: errorUpdate };
      const fila = this.filas()[0];
      if (fila) Object.assign(fila, this.upd);
      return { data: fila ? { id: fila.id } : null, error: null };
    }
    return { data: this.filas(), error: null };
  }
  maybeSingle() { const { data, error } = this.ejecutar(); return Promise.resolve({ data: Array.isArray(data) ? data[0] ?? null : data, error }); }
  then(res, rej) { return Promise.resolve(this.ejecutar()).then(res, rej); }
}

mock.module(url("config/supabase.js"), {
  namedExports: {
    supabase: {
      from: (t) => new Q(t),
      rpc: async (nombre, args) => {
        rpcLlamadas.push({ nombre, args });
        return { data: rpcError ? null : rpcRespuesta, error: rpcError ?? null };
      },
    },
  },
});
const Kit = await import(url("models/Kit.model.js"));
const Controller = await import(url("controllers/kits.controller.js"));

const DATOS = {
  por: "ana@merkahorro.com",
  codigo_item: "18045",
  descripcion: "COMBO AHORRADOR",
  componentes: [{ codigo_item: "15131", descripcion: "ASADURA", unidad_medida: "KL", cantidad_base: 1, cantidad_requerida: 0.5 }],
};
const KIT_BD = (extra) => ({
  id: 5, codigo_item: "18045", descripcion: "COMBO AHORRADOR", activo: true,
  componentes: [{ id: 9, codigo_item: "15131", descripcion: "ASADURA", unidad_medida: "KL", cantidad_base: "1.0000", cantidad_requerida: "0.500000", orden: 0 }],
  ...extra,
});

beforeEach(() => {
  rpcLlamadas = [];
  rpcRespuesta = { resultado: "ok", kit_id: 5 };
  rpcError = null;
  kitsEnBase = [KIT_BD()];
  consultas = [];
  errorUpdate = null;
  itemsCatalogo = [{ codigo_item: "15131", descripcion_item: "ASADURA KILO" }];
  mock.method(console, "log", () => {});
  mock.method(console, "warn", () => {});
});

const res = () => {
  const r = { codigo: 200 };
  r.status = (c) => { r.codigo = c; return r; };
  r.json = (b) => { r.cuerpo = b; return r; };
  return r;
};
const correr = async (fn, req) => { const r = res(); let err; await fn(req, r, (e) => { err = e; }); return { r, err }; };

test("guardar (crear): llama la RPC con id null, manda `por` en los datos y devuelve el kit leído", async () => {
  const kit = await Kit.guardar(null, DATOS);
  assert.equal(rpcLlamadas.length, 1);
  assert.equal(rpcLlamadas[0].nombre, "carnes_kit_guardar");
  assert.equal(rpcLlamadas[0].args.p_id, null);
  assert.equal(rpcLlamadas[0].args.p_datos.por, "ana@merkahorro.com");
  assert.equal(rpcLlamadas[0].args.p_datos.componentes[0].cantidad_requerida, 0.5);
  assert.equal(kit.id, 5);
  assert.equal(kit.componentes[0].cantidad_requerida, 0.5);
  assert.equal(kit.total_componentes, 1);
});

test("guardar (editar): manda el id; no se hace ninguna escritura fuera de la RPC (atomicidad)", async () => {
  await Kit.guardar(5, DATOS);
  assert.equal(rpcLlamadas[0].args.p_id, 5);
  assert.ok(consultas.every((c) => !c.upd), "reemplazar la composición es una sola RPC");
});

test("guardar: traduce los resultados de la RPC a errores HTTP con código", async () => {
  const casos = [
    ["no_encontrado", 404, "KIT_NO_ENCONTRADO"],
    ["kit_duplicado", 409, "KIT_YA_EXISTE"],
    ["componente_duplicado", 409, "COMPONENTE_REPETIDO"],
    ["kit_circular", 400, "KIT_CIRCULAR"],
    ["datos_invalidos", 400, "KIT_DATOS_INVALIDOS"],
  ];
  for (const [resultado, status, codigo] of casos) {
    rpcRespuesta = { resultado, detalle: "x" };
    await assert.rejects(Kit.guardar(null, DATOS), (e) => e.statusCode === status && e.codigo === codigo && e.expose === true, resultado);
  }
});

test("guardar: un resultado desconocido o un error de la base NO se expone al cliente", async () => {
  rpcRespuesta = { resultado: "raro" };
  await assert.rejects(Kit.guardar(null, DATOS), (e) => !e.expose);
  rpcError = { code: "XX000", message: "boom interno" };
  await assert.rejects(Kit.guardar(null, DATOS), (e) => !e.expose && /boom/.test(e.message));
});

test("guardar: sin la migración responde 503 con el archivo SQL", async () => {
  rpcError = { code: "PGRST202", message: "Could not find the function in the schema cache" };
  await assert.rejects(Kit.guardar(null, DATOS), (e) => e.statusCode === 503 && /056_kits\.sql/.test(e.message));
});

test("listar: filtra por activo solo cuando se pide y formatea los kits", async () => {
  const todos = await Kit.listar();
  assert.equal(todos.length, 1);
  assert.equal(todos[0].componentes[0].cantidad_base, 1);
  assert.equal(consultas[0].filtros.length, 0);
  await Kit.listar({ activo: false });
  assert.deepEqual(consultas[1].filtros, [["activo", false]]);
});

test("obtener: 404 si no existe", async () => {
  await assert.rejects(Kit.obtener(99), (e) => e.statusCode === 404 && e.codigo === "KIT_NO_ENCONTRADO");
});

test("cambiarActivo: desactiva con quién lo hizo; 404 si no existe; 409 si choca con otro kit activo", async () => {
  const kit = await Kit.cambiarActivo(5, { activo: false, por: "ana@merkahorro.com" });
  assert.equal(kit.activo, false);
  assert.equal(kitsEnBase[0].actualizado_por, "ana@merkahorro.com");
  await assert.rejects(Kit.cambiarActivo(77, { activo: false, por: "a@b.co" }), (e) => e.statusCode === 404);
  errorUpdate = { code: "23505", message: "duplicate key" };
  await assert.rejects(Kit.cambiarActivo(5, { activo: true, por: "a@b.co" }), (e) => e.statusCode === 409 && e.codigo === "KIT_YA_EXISTE");
});

test("descripcionDeItem: del catálogo sincronizado; null si el ítem no está", async () => {
  assert.deepEqual(await Kit.descripcionDeItem("15131"), { codigo_item: "15131", descripcion_item: "ASADURA KILO" });
  assert.equal(await Kit.descripcionDeItem("99999"), null);
});

test("descripcionDeItem: prueba el código sin ceros y con ceros (7 dígitos) y devuelve el normalizado", async () => {
  itemsCatalogo = [{ codigo_item: "0018045", descripcion_item: "COMBO AHORRADOR" }];
  assert.deepEqual(await Kit.descripcionDeItem("18045"), { codigo_item: "18045", descripcion_item: "COMBO AHORRADOR" });
  assert.deepEqual(consultas.at(-1).filtros, [["codigo_item", ["18045", "0018045"]]]);
});

test("controlador: crear responde 201, actualizar 200 y activo reenvía el cuerpo", async () => {
  const crear = await correr(Controller.crear, { body: DATOS });
  assert.equal(crear.err, undefined);
  assert.equal(crear.r.codigo, 201);
  assert.equal(crear.r.cuerpo.ok, true);
  assert.equal(crear.r.cuerpo.data.id, 5);

  const act = await correr(Controller.actualizar, { body: DATOS, datosValidados: { id: 5 } });
  assert.equal(act.r.codigo, 200);
  assert.equal(rpcLlamadas.at(-1).args.p_id, 5);

  const off = await correr(Controller.cambiarActivo, { body: { por: "a@b.co", activo: false }, datosValidados: { id: 5 } });
  assert.equal(off.r.cuerpo.data.activo, false);
});

test("controlador: listar traduce 'activo' y los errores van a next()", async () => {
  await correr(Controller.listar, { datosValidados: { activo: "0" } });
  assert.deepEqual(consultas[0].filtros, [["activo", false]]);
  const { err } = await correr(Controller.obtener, { datosValidados: { id: 404 } });
  assert.equal(err.statusCode, 404);
  const item = await correr(Controller.descripcionDeItem, { datosValidados: { codigo: "15131" } });
  assert.equal(item.r.cuerpo.data.descripcion_item, "ASADURA KILO");
});

test("costo_inicial: viaja a la RPC tal cual (valor, null para borrar, ausente = no tocar) y sale en el kit", async () => {
  kitsEnBase = [KIT_BD({ costo_inicial: "70000.00" })];
  const kit = await Kit.guardar(5, { ...DATOS, costo_inicial: 70000 });
  assert.equal(rpcLlamadas[0].args.p_datos.costo_inicial, 70000);
  assert.equal(kit.costo_inicial, 70000);

  await Kit.guardar(5, { ...DATOS, costo_inicial: null });
  assert.equal(rpcLlamadas[1].args.p_datos.costo_inicial, null);
  assert.ok("costo_inicial" in rpcLlamadas[1].args.p_datos);

  await Kit.guardar(5, DATOS);
  assert.equal("costo_inicial" in rpcLlamadas[2].args.p_datos, false);
});

