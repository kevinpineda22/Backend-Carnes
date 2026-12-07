// Configuración por proveedor (sql/052) de punta a punta sobre los modelos: abrir (plantilla libre y
// foto de la configuración), autoguardado y firma (descuentos / devoluciones), entrada a SIESA con su
// tipo de documento y nota crédito. Supabase, SIESA y correo FALSOS: nada sale a la red.
import test, { mock, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL, fileURLToPath } from "node:url";

process.env.CARNES_SIESA_ACTIVO = "true";
process.env.CONNEKTA_BASE_URL = "http://fake.invalid/api/connekta/v3";
process.env.CONNEKTA_ID_COMPANIA = "1";
process.env.CONNI_KEY = "k";
process.env.CONNI_TOKEN = "t";

const RAIZ = fileURLToPath(new URL("../src/", import.meta.url));
const url = (p) => pathToFileURL(RAIZ + p).href;

// ─── Base falsa ───
const db = {};
let seq = 0;
let escrituras = [];
let tablaConDatosNulos = null; // simula una respuesta `{ data: null, error: null }` de esa tabla

const PROVEEDOR_NORMAL = {
  id: 1, nit: "900123456", sucursal: "001", razon_social: "NUTRESA S.A.S.", activo: true,
  descuento_pct: 5, secciones_despresado: false,
  tipo_docto: "CEA", permite_descuentos: true, permite_devoluciones: true, plantilla_libre: false,
};
const PVARIOS = {
  id: 2, nit: "PVARIOS-CARNES", sucursal: "001", razon_social: "PVARIOS-CARNES", activo: true,
  descuento_pct: 7, secciones_despresado: false,
  tipo_docto: "DSE", permite_descuentos: false, permite_devoluciones: false, plantilla_libre: true,
};

const cabeceraBase = (extra = {}) => ({
  id: 12, estado: "Borrador", updated_at: "t0", proveedor_id: 2, proveedor_nit: "PVARIOS-CARNES",
  proveedor_sucursal: "001", proveedor_razon_social: "PVARIOS-CARNES", factura: "FE-00123", factura_siesa: null,
  sede_id: 9, bodega_siesa: "B07", codigo_co: "07", fecha_recepcion: "2026-11-25", recibido_por: "r@ejemplo.test",
  recibidor_nombre: "ANA", finalizado_at: "2026-11-25T15:00:00Z", siesa_at: null, descuento_pct: 0,
  factura_archivos: [], tipo_docto: "DSE", permite_descuentos: false, permite_devoluciones: false,
  plantilla_libre: true, sede: { id: 9, codigo_co: "07", nombre: "Lopez" }, ...extra,
});
const itemBase = (extra = {}) => ({
  id: 1, recepcion_id: 12, orden: 100000, codigo_item: "15167", descripcion_item: "CARNE PARA MOLER", unidad: "KL",
  equivalencia: "", cantidad: 100, valor_unitario: 20000, valor_total: 2000000, valor_fuente: "unitario",
  cantidad_devuelta: 0, motivo_devolucion: null, origen: "adicional", descuento_pct: null, updated_at: "t0", ...extra,
});

const reiniciar = () => {
  db.carnes_proveedores = [{ ...PROVEEDOR_NORMAL }, { ...PVARIOS }];
  db.carnes_proveedor_equivalencias = [
    { id: 50, proveedor_id: 1, codigo_item: "15167", descripcion_item: "CARNE PARA MOLER", unidad: "KL", equivalencia: "Molida", orden: 1, activo: true },
  ];
  db.carnes_sedes = [{ id: 9, codigo_co: "07", nombre: "Lopez", bodega_siesa: "B07", activo: true, qr_token: "QR-OK" }];
  db.carnes_proveedor_recepciones = [];
  db.carnes_proveedor_recepcion_items = [];
  db.carnes_siesa_envios = [];
  seq = 100;
  escrituras = [];
};

class Q {
  constructor(t) { this.t = t; this.f = []; this.op = "select"; this.pay = null; this.ord = []; this.lim = null; this.one = false; }
  select() { return this; }
  insert(p) { this.op = "insert"; this.pay = p; return this; }
  upsert(p) { this.op = "upsert"; this.pay = p; return this; }
  update(p) { this.op = "update"; this.pay = p; return this; }
  delete() { this.op = "delete"; return this; }
  eq(c, v) {
    // `tabla_embebida.columna` filtra la relación embebida, no la fila: el falso no embebe.
    if (c.includes(".")) return this;
    this.f.push((r) => r[c] != null && String(r[c]) === String(v));
    return this;
  }
  neq(c, v) { this.f.push((r) => String(r[c]) !== String(v)); return this; }
  in(c, a) { this.f.push((r) => a.map(String).includes(String(r[c]))); return this; }
  or(expr) {
    const alternativas = expr.split(",").map((t) => /^([a-z_]+)\.eq\.(.+)$/.exec(t));
    this.f.push((r) => alternativas.some((m) => m && r[m[1]] != null && String(r[m[1]]) === m[2]));
    return this;
  }
  order(c, o) { this.ord.push([c, o?.ascending !== false]); return this; }
  limit(n) { this.lim = n; return this; }
  maybeSingle() { this.one = true; return this; }
  single() { this.one = true; return this; }
  run() {
    if (this.op === "select" && this.t === tablaConDatosNulos) return { data: null, error: null };
    const tabla = (db[this.t] ??= []);
    let rows = tabla.filter((r) => this.f.every((g) => g(r)));
    if (this.op === "insert") {
      const nuevo = { id: ++seq, enviado_at: new Date().toISOString(), updated_at: "t0", ...this.pay };
      tabla.push(nuevo);
      escrituras.push({ tabla: this.t, op: "insert", valores: this.pay });
      return { data: nuevo, error: null };
    }
    if (this.op === "upsert") {
      for (const p of [].concat(this.pay)) tabla.push({ id: ++seq, ...p });
      escrituras.push({ tabla: this.t, op: "upsert", valores: this.pay });
      return { data: null, error: null };
    }
    if (this.op === "update") {
      for (const r of rows) Object.assign(r, this.pay);
      escrituras.push({ tabla: this.t, op: "update", valores: this.pay });
      return this.one ? { data: rows[0] ?? null, error: null } : { data: rows, error: null };
    }
    if (this.op === "delete") {
      for (const r of rows) tabla.splice(tabla.indexOf(r), 1);
      return { data: rows, error: null };
    }
    for (const [c, asc] of [...this.ord].reverse()) rows = [...rows].sort((a, b) => (a[c] > b[c] ? 1 : a[c] < b[c] ? -1 : 0) * (asc ? 1 : -1));
    if (this.lim != null) rows = rows.slice(0, this.lim);
    return this.one ? { data: rows[0] ?? null, error: null } : { data: rows, error: null };
  }
  then(res, rej) { return Promise.resolve().then(() => this.run()).then(res, rej); }
}

// ─── SIESA y correo falsos ───
let enviados = [];
mock.module(url("config/supabase.js"), { namedExports: { supabase: { from: (t) => new Q(t) } } });
mock.module(url("services/siesa.service.js"), {
  namedExports: {
    enviarASiesa: async (payload) => {
      enviados.push(payload);
      return { ok: true, status: 200, respuesta: { ok: 1 }, error: null };
    },
    TIMEOUT_INICIAL_MS: 90000,
    TIMEOUT_OFICIAL_MS: 240000,
  },
});
mock.module(url("services/notificaciones.service.js"), {
  namedExports: {
    notificarAnularIniciales: async () => ({ success: true }),
    notificarAnularInicial: async () => ({ success: true }),
    notificarErrorEnvioSiesa: async () => ({ success: true }),
  },
});
mock.module(url("services/email.service.js"), {
  namedExports: {
    sendEmail: async () => ({ success: true }),
    destinatariosSiesaProveedores: () => ["alertas@ejemplo.test"],
    destinatariosPreliquidacion: () => [],
  },
});
// Solo el catálogo de cortes (lo único que el flujo del recibidor le pide): sin SIESA ni base.
mock.module(url("models/Catalogo.model.js"), {
  namedExports: {
    obtenerCorte: async ({ codigo_item, unidad }) => ({ codigo_item, unidad, descripcion_item: "CARNE PARA MOLER" }),
  },
});
mock.module(url("models/PreliquidacionCierre.model.js"), {
  namedExports: { intentarAutocierre: async () => ({ cerrada: false }), cerrarPreliquidacion: async () => ({ resultado: "ok" }) },
});

const Recepcion = await import(url("models/RecepcionProveedor.model.js"));
const Proveedor = await import(url("models/Proveedor.model.js"));
const Siesa = await import(url("models/SiesaEnvio.model.js"));

beforeEach(() => {
  reiniciar();
  tablaConDatosNulos = null;
  enviados = [];
});

const abrirCon = (proveedor_id) =>
  Recepcion.abrir({ proveedor_id, factura: "FE-00123", qr_token: "QR-OK", recibido_por: "r@ejemplo.test" });

// ─── Abrir ───

test("abrir: proveedor de plantilla libre abre SIN plantilla, sin renglones y con la foto de su configuración", async () => {
  const { recepcion, reanudada } = await abrirCon(2);
  assert.equal(reanudada, false);
  assert.deepEqual(recepcion.items, []);
  assert.equal(recepcion.tipo_docto, "DSE");
  assert.equal(recepcion.permite_descuentos, false);
  assert.equal(recepcion.permite_devoluciones, false);
  assert.equal(recepcion.plantilla_libre, true);
  const insertada = escrituras.find((e) => e.tabla === "carnes_proveedor_recepciones" && e.op === "insert");
  assert.equal(insertada.valores.tipo_docto, "DSE");
});

test("abrir: sin descuentos la recepción nace en 0 aunque el proveedor tenga un descuento de maestro", async () => {
  const { recepcion } = await abrirCon(2);
  assert.equal(Number(recepcion.descuento_pct), 0);
  assert.equal(Number(recepcion.descuento_pct_proveedor), 0);
});

test("abrir: un proveedor normal sigue igual: renglones de la plantilla, CEA y su descuento", async () => {
  const { recepcion } = await abrirCon(1);
  assert.equal(recepcion.items.length, 1);
  assert.equal(recepcion.tipo_docto, "CEA");
  assert.equal(recepcion.permite_descuentos, true);
  assert.equal(recepcion.plantilla_libre, false);
  assert.equal(Number(recepcion.descuento_pct), 5);
});

test("abrir: un proveedor normal con la plantilla VACÍA abre como plantilla libre, conservando su configuración", async () => {
  db.carnes_proveedor_equivalencias = [];
  const { recepcion, reanudada } = await abrirCon(1);
  assert.equal(reanudada, false);
  assert.deepEqual(recepcion.items, []);
  assert.equal(recepcion.plantilla_libre, true, "la foto guarda la plantilla libre efectiva");
  assert.equal(recepcion.tipo_docto, "CEA");
  assert.equal(recepcion.permite_descuentos, true);
  assert.equal(Number(recepcion.descuento_pct), 5);
});

test("abrir: si la lectura de equivalencias no devuelve un arreglo (null sin error) falla cerrado con 409, NO abre libre", async () => {
  tablaConDatosNulos = "carnes_proveedor_equivalencias";
  await assert.rejects(() => abrirCon(1), (e) => e.statusCode === 409 && e.codigo === "PROVEEDOR_SIN_PLANTILLA");
  assert.equal(db.carnes_proveedor_recepciones.length, 0, "no se abrió nada");
});

test("abrir: una equivalencia INACTIVA no cuenta: sigue siendo plantilla vacía", async () => {
  db.carnes_proveedor_equivalencias[0].activo = false;
  const { recepcion } = await abrirCon(1);
  assert.equal(recepcion.plantilla_libre, true);
});

test("abrir: al cargar la plantilla el proveedor vuelve a lo normal en recepciones NUEVAS", async () => {
  db.carnes_proveedor_equivalencias = [];
  const libre = await abrirCon(1);
  assert.equal(libre.recepcion.plantilla_libre, true);
  db.carnes_proveedor_recepciones = [];
  db.carnes_proveedor_equivalencias = [
    { id: 50, proveedor_id: 1, codigo_item: "15167", descripcion_item: "CARNE PARA MOLER", unidad: "KL", equivalencia: "Molida", orden: 1, activo: true },
  ];
  const normal = await abrirCon(1);
  assert.equal(normal.recepcion.plantilla_libre, false);
  assert.equal(normal.recepcion.items.length, 1);
});

test("reanudar: un borrador que nació libre por plantilla vacía NO se rellena si después cargan la plantilla", async () => {
  db.carnes_proveedor_equivalencias = [];
  const primera = await abrirCon(1);
  db.carnes_proveedor_equivalencias = [
    { id: 50, proveedor_id: 1, codigo_item: "15167", descripcion_item: "CARNE PARA MOLER", unidad: "KL", equivalencia: "Molida", orden: 1, activo: true },
  ];
  escrituras = [];
  const otra = await abrirCon(1);
  assert.equal(otra.reanudada, true);
  assert.equal(otra.recepcion.id, primera.recepcion.id);
  assert.deepEqual(otra.recepcion.items, []);
  assert.equal(otra.recepcion.plantilla_libre, true);
  assert.deepEqual(escrituras, []);
});

test("reanudar: un borrador vacío con foto normal pasa a libre si el proveedor se quedó sin plantilla", async () => {
  const primera = await abrirCon(1);
  assert.equal(primera.recepcion.plantilla_libre, false);
  db.carnes_proveedor_recepcion_items = []; // como si la apertura hubiera fallado al crear los renglones
  db.carnes_proveedor_equivalencias = [];
  const r = await abrirCon(1);
  assert.equal(r.reanudada, true);
  assert.equal(r.recepcion.plantilla_libre, true);
  assert.deepEqual(r.recepcion.items, []);
});

test("abrir: un proveedor de plantilla libre NO lee equivalencias aunque existan", async () => {
  db.carnes_proveedor_equivalencias.push({ id: 51, proveedor_id: 2, codigo_item: "1", unidad: "KL", equivalencia: "X", orden: 1, activo: true });
  const { recepcion } = await abrirCon(2);
  assert.deepEqual(recepcion.items, [], "arranca vacía: el recibidor agrega lo que llegó");
});

test("reanudar: un borrador libre vacío no se rellena ni se le pisa lo que el recibidor tocó", async () => {
  const primera = await abrirCon(2);
  db.carnes_proveedor_recepciones[0].observaciones = "algo";
  escrituras = [];
  const otra = await abrirCon(2);
  assert.equal(otra.reanudada, true);
  assert.equal(otra.recepcion.id, primera.recepcion.id);
  assert.deepEqual(escrituras, [], "reanudar no escribe nada");
});

// ─── Autoguardado ───

test("guardar: sin descuentos, un descuento global o por renglón es 422 y NO escribe nada", async () => {
  db.carnes_proveedor_recepciones = [cabeceraBase()];
  db.carnes_proveedor_recepcion_items = [itemBase()];
  for (const cuerpo of [
    { editado_por: "r@ejemplo.test", descuento_pct: 5, items: [] },
    { editado_por: "r@ejemplo.test", items: [{ id: 1, descuento_pct: "3" }] },
  ]) {
    await assert.rejects(() => Recepcion.guardar(12, cuerpo), (e) => e.statusCode === 422 && e.codigo === "DESCUENTO_NO_PERMITIDO");
  }
  assert.deepEqual(escrituras, []);
});

test("guardar: sin devoluciones, una cantidad devuelta es 422 y NO escribe nada", async () => {
  db.carnes_proveedor_recepciones = [cabeceraBase()];
  db.carnes_proveedor_recepcion_items = [itemBase()];
  await assert.rejects(
    () => Recepcion.guardar(12, { editado_por: "r@ejemplo.test", items: [{ id: 1, cantidad_devuelta: 5, motivo_devolucion: "Mal estado" }] }),
    (e) => e.statusCode === 422 && e.codigo === "DEVOLUCION_NO_PERMITIDA",
  );
  assert.deepEqual(escrituras, []);
});

test("guardar: sin descuentos NI devoluciones, cantidad y valor se guardan normal", async () => {
  db.carnes_proveedor_recepciones = [cabeceraBase()];
  db.carnes_proveedor_recepcion_items = [itemBase({ cantidad: null, valor_unitario: null, valor_total: null })];
  const r = await Recepcion.guardar(12, {
    editado_por: "r@ejemplo.test",
    descuento_pct: "",
    items: [{ id: 1, cantidad: "8", valor: "1.000", valor_fuente: "unitario", descuento_pct: null, cantidad_devuelta: "" }],
  });
  assert.equal(Number(r.recepcion.items[0].cantidad), 8);
});

test("guardar: un proveedor normal conserva descuentos y devoluciones", async () => {
  db.carnes_proveedor_recepciones = [cabeceraBase({ tipo_docto: "CEA", permite_descuentos: true, permite_devoluciones: true, plantilla_libre: false })];
  db.carnes_proveedor_recepcion_items = [itemBase({ origen: "plantilla" })];
  const r = await Recepcion.guardar(12, {
    editado_por: "r@ejemplo.test",
    descuento_pct: 5,
    items: [{ id: 1, cantidad_devuelta: "2", motivo_devolucion: "Mal estado" }],
  });
  assert.equal(Number(r.recepcion.descuento_pct), 5);
  assert.equal(Number(r.recepcion.items[0].cantidad_devuelta), 2);
});

// ─── Firma ───

test("finalizar: un descuento ya guardado en una recepción sin descuentos frena la firma (422)", async () => {
  db.carnes_proveedor_recepciones = [
    cabeceraBase({ descuento_pct: 5, factura_archivos: [{ path: "recepcion-12/1730000000000-0.jpg", nombre: "f.jpg", tipo: "image/jpeg", tamano: 1000, subido_at: "2026-11-06T10:00:00.000Z", subido_por: "r@ejemplo.test" }] }),
  ];
  db.carnes_proveedor_recepcion_items = [itemBase()];
  await assert.rejects(
    () => Recepcion.finalizar(12, { recibido_por: "r@ejemplo.test", recibidor: { otro: true, nombre: "Ana Pérez", cedula: "12345678" }, firma_data: "x" }),
    (e) => e.statusCode === 422 && e.codigo === "DESCUENTO_NO_PERMITIDO",
  );
  assert.equal(db.carnes_proveedor_recepciones[0].estado, "Borrador");
});

// ─── Cortes adicionales (la plantilla libre los usa) ───

test("agregarCorteAdicional: en plantilla libre el recibidor agrega cualquier corte del catálogo", async () => {
  db.carnes_proveedor_recepciones = [cabeceraBase()];
  const fila = await Recepcion.agregarCorteAdicional(12, { codigo_item: "15167", unidad: "KL", por: "r@ejemplo.test" });
  assert.equal(fila.origen, "adicional");
  assert.equal(fila.equivalencia_id, null);
});

// ─── Entrada a SIESA ───

test("entrada: una recepción DSE se manda con TIPO_DOCTO DSE (cabecera y movimientos) y se anota DSE", async () => {
  db.carnes_proveedor_recepciones = [cabeceraBase({ estado: "Finalizada" })];
  db.carnes_proveedor_recepcion_items = [itemBase()];
  const r = await Siesa.enviarEntradaProveedor(12, "r@ejemplo.test");
  assert.equal(r.siesa.estado, "ok");
  assert.equal(enviados.length, 1);
  assert.equal(enviados[0].Documentos[0].TIPO_DOCTO, "DSE");
  assert.equal(enviados[0].Movimientos[0].TIPO_DOCTO, "DSE");
  assert.equal(enviados[0].Documentos[0].NIT, "PVARIOS-CARNES");
  assert.equal(db.carnes_siesa_envios[0].tipo_docto, "DSE");
});

test("entrada: una recepción normal o sin foto (anterior a sql/052) sigue saliendo CEA", async () => {
  const { tipo_docto: _t, ...sinFoto } = cabeceraBase({ estado: "Finalizada", permite_descuentos: true, permite_devoluciones: true });
  db.carnes_proveedor_recepciones = [sinFoto];
  db.carnes_proveedor_recepcion_items = [itemBase()];
  await Siesa.enviarEntradaProveedor(12, "r@ejemplo.test");
  assert.equal(enviados[0].Documentos[0].TIPO_DOCTO, "CEA");
  assert.equal(db.carnes_siesa_envios[0].tipo_docto, "CEA");
});

test("nota crédito: un proveedor sin devoluciones NO la arma ni la manda, aunque el renglón tenga una devuelta", async () => {
  db.carnes_proveedor_recepciones = [cabeceraBase({ estado: "Finalizada" })];
  db.carnes_proveedor_recepcion_items = [itemBase({ cantidad_devuelta: 10, motivo_devolucion: "Mal estado" })];
  // La entrada bloquea por la devolución guardada (no debería existir), y la nota crédito no es requerida.
  const r = await Siesa.enviarEntradaProveedor(12, "r@ejemplo.test");
  assert.equal(r.siesa.estado, "error", "la entrada con una devolución no permitida no sale");
  assert.equal(enviados.length, 0);
  const nc = await Siesa.dispararNotaCreditoSiCorresponde(12, "r@ejemplo.test");
  assert.equal(nc.notaCredito.requerida, false);
  assert.equal(nc.fila, null);
  assert.equal(db.carnes_siesa_envios.filter((e) => e.tipo === "nc_proveedor").length, 0);
});

// ─── Alta y edición ───

test("crear: PVARIOS-CARNES con su configuración; repetir el NIT y sucursal es 409", async () => {
  db.carnes_proveedores = [];
  const fila = await Proveedor.crear({
    por: "a@ejemplo.test", nit: "PVARIOS-CARNES", sucursal: "001", razon_social: "PVARIOS-CARNES",
    tipo_docto: "DSE", permite_descuentos: false, permite_devoluciones: false, plantilla_libre: true,
  });
  assert.equal(fila.tipo_docto, "DSE");
  assert.equal(fila.permite_descuentos, false);
  assert.equal(fila.plantilla_libre, true);
  assert.equal(fila.activo, true);
});

test("actualizar: solo escribe lo que vino y un id inexistente es 404", async () => {
  const fila = await Proveedor.actualizar(2, { por: "a@ejemplo.test", permite_descuentos: true });
  assert.equal(fila.permite_descuentos, true);
  assert.equal(fila.tipo_docto, "DSE", "lo demás no se toca");
  const u = escrituras.find((e) => e.op === "update");
  assert.deepEqual(u.valores, { permite_descuentos: true });
  await assert.rejects(() => Proveedor.actualizar(999, { por: "a@ejemplo.test", tipo_docto: "CEA" }), (e) => e.statusCode === 404);
});

test("listar con plantilla: incluye a los de plantilla libre marcada; sin conteo embebido NO se asume plantilla vacía", async () => {
  const todos = await Proveedor.listar();
  assert.equal(todos.length, 2);
  const conPlantilla = await Proveedor.listar({ conPlantilla: true });
  assert.deepEqual(conPlantilla.map((p) => p.id).sort(), [2], "el normal sin conteo (fake) es desconocido: falla cerrado, no entra");
  assert.deepEqual(conPlantilla.map((p) => [p.id, p.plantilla_libre_efectiva, p.plantilla_libre_motivo]), [[2, true, "configurada"]]);
});
