// Modelo de la preliquidación: mapeo de códigos de las RPC a HTTP, reintento por
// `version_cambiada`, constructores de plan (contrato de sql/039) y previsualización
// sin escrituras. Supabase falso con mock.module (npm test corre con
// --experimental-test-module-mocks). Sin red ni base real.
import test, { mock, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL, fileURLToPath } from "node:url";

const RAIZ = fileURLToPath(new URL("../src/", import.meta.url));
const url = (p) => pathToFileURL(RAIZ + p).href;

// Res y cerdo vinculan hasta agotar los animales (sin ventana ni cierre por corte). Los tests de la ventana y del
// cierre por corte, que siguen vigentes en el código, usan una especie ficticia que no tiene esa regla.
const ESPECIE_CON_VENTANA = "especie_con_ventana";

// ─── Supabase falso ────────────────────────────────────────────────────────

let tablas = {};
let rpcs = []; // {nombre, args}
let escrituras = []; // {tabla, op, valores}
let respuestasRpc = []; // cola de respuestas; si se acaba, {resultado:'ok'}
let casRechazado = 0; // cuántos UPDATE con CAS deben devolver 0 filas

class Q {
  constructor(t) {
    this.t = t;
    this.f = [];
  }
  select() { return this; }
  eq(c, v) { this.f.push((r) => String(r[c]) === String(v)); this.eqs = [...(this.eqs || []), [c, v]]; return this; }
  in(c, vs) { this.f.push((r) => vs.map(String).includes(String(r[c]))); return this; }
  is(c, v) { this.f.push((r) => (r[c] ?? null) === v); return this; }
  gte(c, v) { this.f.push((r) => r[c] >= v); return this; }
  neq(c, v) { this.f.push((r) => String(r[c]) !== String(v)); return this; }
  lt(c, v) { this.f.push((r) => r[c] < v); return this; }
  not(c, op, v) { this.f.push((r) => !(op === "is" && (r[c] ?? null) === v)); return this; }
  order() { return this; }
  limit() { return this; }
  update(v) { this.upd = v; return this; }
  insert(v) { this.ins = v; return this; }
  delete() { this.borrar = true; return this; }
  upsert(v) { this.ups = v; return this; }
  filas() { return (tablas[this.t] || []).filter((r) => this.f.every((g) => g(r))); }
  ejecutar() {
    if (this.upd) {
      escrituras.push({ tabla: this.t, op: "update", valores: this.upd, filtros: this.eqs });
      if (casRechazado > 0) { casRechazado -= 1; return { data: [], error: null }; }
      const filas = this.filas();
      for (const fila of filas) Object.assign(fila, this.upd);
      return { data: filas, error: null };
    }
    if (this.ins) {
      escrituras.push({ tabla: this.t, op: "insert", valores: this.ins });
      const nuevas = (Array.isArray(this.ins) ? this.ins : [this.ins]).map((v, i) => ({ id: 900 + i, ...v }));
      tablas[this.t] = [...(tablas[this.t] || []), ...nuevas];
      return { data: nuevas, error: null };
    }
    if (this.ups) {
      escrituras.push({ tabla: this.t, op: "upsert", valores: this.ups });
      return { data: [], error: null };
    }
    if (this.borrar) {
      escrituras.push({ tabla: this.t, op: "delete" });
      const filas = this.filas();
      tablas[this.t] = (tablas[this.t] || []).filter((r) => !filas.includes(r));
      return { data: filas, error: null };
    }
    return { data: this.filas(), error: null };
  }
  maybeSingle() { const { data, error } = this.ejecutar(); return Promise.resolve({ data: data[0] ?? null, error }); }
  single() { return this.maybeSingle(); }
  then(res, rej) { return Promise.resolve(this.ejecutar()).then(res, rej); }
}

const supabaseFalso = {
  from: (t) => new Q(t),
  rpc: async (nombre, args) => {
    rpcs.push({ nombre, args });
    const data = respuestasRpc.length ? respuestasRpc.shift() : { resultado: "ok" };
    return { data, error: null };
  },
};

mock.module(url("config/supabase.js"), { namedExports: { supabase: supabaseFalso } });
const Modelo = await import(url("models/Preliquidacion.model.js"));

// ─── Fixtures ──────────────────────────────────────────────────────────────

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
  ventana_fin: "2026-11-25T04:59:59.999Z",
  liquidada_at: null,
  version: 3,
  orden_version: 5,
  ...extra,
});

const sede = (extra = {}) => ({
  id: 11,
  preliquidacion_id: 1,
  recepcion_id: 101,
  animales: 4,
  orden: 1,
  estado: "vinculada",
  motivo_bloqueo: null,
  liberada_at: null,
  version: 0,
  ...extra,
});

const recepcion = (extra = {}) => ({
  id: 101,
  especie: "res",
  fecha_ingreso: "2026-11-23",
  recibido_at: "2026-11-23T15:00:00.000Z",
  novillos: "4.00",
  preliquidacion_id: null,
  estado: "Aprobado",
  ...extra,
});

beforeEach(() => {
  tablas = {
    carnes_preliquidaciones: [cabecera()],
    carnes_preliquidacion_sedes: [],
    carnes_preliquidacion_gastos: [],
    carnes_preliquidacion_saldos: [],
    carnes_preliquidacion_retomas: [],
    carnes_recepciones: [recepcion()],
    carnes_recepcion_items: [],
  };
  rpcs = [];
  escrituras = [];
  respuestasRpc = [];
  casRechazado = 0;
});

const falla = async (fn, estado, codigo) => {
  await assert.rejects(fn, (e) => {
    assert.equal(e.statusCode, estado, `status ${e.statusCode} (${e.message})`);
    if (codigo) assert.equal(e.codigo, codigo);
    return true;
  });
};

// ─── resultadoAError: código de RPC -> HTTP ────────────────────────────────

test("resultadoAError: los resultados exitosos no producen error", () => {
  for (const r of ["ok", "vinculada", "excede", "tardio"]) {
    assert.equal(Modelo.resultadoAError({ resultado: r }), null, r);
  }
});

test("resultadoAError: tabla de códigos de negocio a HTTP", () => {
  const esperado = {
    abierta_en_curso: 409,
    config_servicio_cero: 409,
    version_cambiada: 409,
    ya_vinculada: 409,
    oficial_legacy: 409,
    sede_enviada: 409,
    sede_no_editable: 409,
    ya_liquidada: 409,
    no_liberada: 409,
    desde_invalido: 409,
    no_liquidable: 409,
    no_vinculada: 409,
    sin_preliquidacion: 409,
    fuera_ventana: 422,
    novillos_invalido: 422,
    invalido: 422,
    datos_invalidos: 422,
    servicio_invalido: 422,
    recepcion_estado_invalido: 422,
    no_encontrada: 404,
    sin_recepcion: 404,
  };
  for (const [codigo, estado] of Object.entries(esperado)) {
    const e = Modelo.resultadoAError({ resultado: codigo });
    assert.ok(e, codigo);
    assert.equal(e.statusCode, estado, codigo);
    assert.equal(e.codigo, codigo, codigo);
    assert.equal(e.expose, true, codigo);
  }
});

test("resultadoAError: un código desconocido es un 500 sin exponer el detalle", () => {
  const e = Modelo.resultadoAError({ resultado: "inventado" });
  assert.equal(e.statusCode, 500);
  assert.notEqual(e.expose, true);
});

test("resultadoAError: la respuesta vacía también es un error", () => {
  assert.equal(Modelo.resultadoAError(null).statusCode, 500);
});

// ─── conReintentoVersion ───────────────────────────────────────────────────

test("conReintentoVersion: devuelve el primer resultado que no es version_cambiada", async () => {
  let llamadas = 0;
  const r = await Modelo.conReintentoVersion(async () => { llamadas += 1; return { resultado: "ok", x: 1 }; });
  assert.equal(llamadas, 1);
  assert.equal(r.x, 1);
});

test("conReintentoVersion: reintenta y entrega el número de intento", async () => {
  const intentos = [];
  const r = await Modelo.conReintentoVersion(async (n) => {
    intentos.push(n);
    return n < 2 ? { resultado: "version_cambiada" } : { resultado: "ok" };
  });
  assert.deepEqual(intentos, [0, 1, 2]);
  assert.equal(r.resultado, "ok");
});

test("conReintentoVersion: máximo 3 intentos y luego 409 version_cambiada", async () => {
  let llamadas = 0;
  await falla(
    () => Modelo.conReintentoVersion(async () => { llamadas += 1; return { resultado: "version_cambiada" }; }),
    409,
    "version_cambiada",
  );
  assert.equal(llamadas, 3);
});

test("conReintentoVersion: un resultado de negocio distinto no se reintenta", async () => {
  let llamadas = 0;
  const r = await Modelo.conReintentoVersion(async () => { llamadas += 1; return { resultado: "ya_vinculada" }; });
  assert.equal(llamadas, 1);
  assert.equal(r.resultado, "ya_vinculada");
});

// ─── armarPlanVincular (contrato de carnes_preliq_vincular) ────────────────

const filaSede = (extra) => ({
  recepcionId: 101, animales: 4, orden: 1, estado: "vinculada", motivoBloqueo: null, liberadaAt: null,
  fechaIngreso: "2026-11-23", recibidoAt: "2026-11-23T15:00:00.000Z", ...extra,
});

test("armarPlanVincular: primera sede de una preliquidación sin iniciar fija la ventana", () => {
  const r = Modelo.armarPlanVincular({
    cabecera: cabecera({ especie: ESPECIE_CON_VENTANA, fecha_primer_ingreso: null, ventana_fin: null }),
    recepcion: { id: 101, fechaIngreso: "2026-11-23", recibidoAt: "2026-11-23T15:00:00.000Z", animales: 4 },
    sedes: [],
  });
  assert.equal(r.ok, true);
  assert.equal(r.ordenVersion, 5);
  assert.equal(r.plan.fecha_primer_ingreso, "2026-11-23");
  assert.equal(r.plan.ventana_fin, "2026-11-25T04:59:59.999Z");
  assert.equal(r.plan.mueve_fecha, true);
  assert.deepEqual(r.plan.candidata, { animales: 4, orden: 1, estado: "vinculada" });
  assert.deepEqual(r.plan.reordenar, []);
  assert.deepEqual(r.plan.excede, []);
  assert.deepEqual(r.plan.liberadas, []);
  assert.equal(r.plan.restantes, 6);
});

test("armarPlanVincular: una candidata que no cabe va bloqueada excede_animales y no consume", () => {
  const r = Modelo.armarPlanVincular({
    cabecera: cabecera({ animales: 5 }),
    recepcion: { id: 102, fechaIngreso: "2026-11-23", recibidoAt: "2026-11-23T16:00:00.000Z", animales: 3 },
    sedes: [filaSede({ recepcionId: 101, animales: 4, orden: 1 })],
  });
  assert.equal(r.plan.candidata.estado, "bloqueada");
  assert.equal(r.plan.candidata.motivo_bloqueo, "excede_animales");
  assert.equal(r.plan.restantes, 1);
  assert.equal(r.plan.mueve_fecha, false);
});

test("armarPlanVincular: reordena solo vinculadas y las fijas conservan su orden", () => {
  // 101 ya está calculada (fija, orden 1). 102 vinculada (orden 2) llegó después, pero 103
  // tiene fecha de ingreso anterior: toma el slot 2 y 102 pasa al slot 3.
  const r = Modelo.armarPlanVincular({
    cabecera: cabecera({ animales: 20 }),
    recepcion: { id: 103, fechaIngreso: "2026-11-23", recibidoAt: "2026-11-23T10:00:00.000Z", animales: 3 },
    sedes: [
      filaSede({ recepcionId: 101, orden: 1, estado: "calculada" }),
      filaSede({ recepcionId: 102, orden: 2, estado: "vinculada", recibidoAt: "2026-11-23T18:00:00.000Z" }),
    ],
  });
  assert.deepEqual(r.plan.reordenar, [{ recepcion_id: 102, orden: 3 }]);
  assert.equal(r.plan.candidata.orden, 2);
  assert.ok(!r.plan.reordenar.some((x) => x.recepcion_id === 101));
});

test("armarPlanVincular: una vinculada que deja de caber sale en excede (sin la candidata)", () => {
  const r = Modelo.armarPlanVincular({
    cabecera: cabecera({ animales: 6 }),
    recepcion: { id: 103, fechaIngreso: "2026-11-23", recibidoAt: "2026-11-23T10:00:00.000Z", animales: 4 },
    sedes: [filaSede({ recepcionId: 102, orden: 1, estado: "vinculada", animales: 4, recibidoAt: "2026-11-23T18:00:00.000Z" })],
  });
  assert.deepEqual(r.plan.excede, [102]);
  assert.equal(r.plan.candidata.estado, "vinculada");
});

test("armarPlanVincular: novillos no entero o <= 0 se rechaza antes de la RPC", () => {
  for (const animales of [0, -1, 2.5, NaN]) {
    const r = Modelo.armarPlanVincular({
      cabecera: cabecera(),
      recepcion: { id: 101, fechaIngreso: "2026-11-23", recibidoAt: null, animales },
      sedes: [],
    });
    assert.equal(r.ok, false);
    assert.equal(r.resultado, "novillos_invalido");
  }
});

// ─── vincularRecepcion (lectura + plan + RPC) ──────────────────────────────

test("vincularRecepcion: llama a la RPC con la versión leída y el plan", async () => {
  respuestasRpc = [{ resultado: "vinculada", preliquidacion_id: 1, restantes: 6 }];
  const r = await Modelo.vincularRecepcion(101);
  assert.equal(r.resultado, "vinculada");
  assert.equal(rpcs.length, 1);
  assert.equal(rpcs[0].nombre, "carnes_preliq_vincular");
  assert.equal(rpcs[0].args.p_recepcion_id, 101);
  assert.equal(rpcs[0].args.p_preliquidacion_id, 1);
  assert.equal(rpcs[0].args.p_orden_version, 5);
  assert.equal(rpcs[0].args.p_plan.candidata.animales, 4);
});

test("vincularRecepcion: version_cambiada relee y recalcula (máx. 3)", async () => {
  respuestasRpc = [{ resultado: "version_cambiada" }, { resultado: "vinculada", preliquidacion_id: 1 }];
  tablas.carnes_preliquidaciones[0].orden_version = 5;
  const r = await Modelo.vincularRecepcion(101);
  assert.equal(r.resultado, "vinculada");
  assert.equal(rpcs.length, 2);
});

test("vincularRecepcion: agotados los reintentos responde 409 version_cambiada", async () => {
  respuestasRpc = [{ resultado: "version_cambiada" }, { resultado: "version_cambiada" }, { resultado: "version_cambiada" }];
  await falla(() => Modelo.vincularRecepcion(101), 409, "version_cambiada");
  assert.equal(rpcs.length, 3);
});

test("vincularRecepcion: sin preliquidación abierta de la especie no llama a la RPC", async () => {
  tablas.carnes_preliquidaciones = [];
  await falla(() => Modelo.vincularRecepcion(101), 409, "sin_preliquidacion");
  assert.equal(rpcs.length, 0);
});

test("vincularRecepcion: fuera de ventana no llama a la RPC", async () => {
  tablas.carnes_preliquidaciones[0].especie = ESPECIE_CON_VENTANA; // la ventana solo rige para una especie sin la regla "hasta agotar" (res y cerdo no la tienen)
  tablas.carnes_recepciones[0].especie = ESPECIE_CON_VENTANA;
  tablas.carnes_recepciones[0].fecha_ingreso = "2026-12-30";
  await falla(() => Modelo.vincularRecepcion(101), 422, "fuera_ventana");
  assert.equal(rpcs.length, 0);
});

test("vincularRecepcion: una recepción ya vinculada responde 409 ya_vinculada sin RPC", async () => {
  tablas.carnes_recepciones[0].preliquidacion_id = 1;
  await falla(() => Modelo.vincularRecepcion(101), 409, "ya_vinculada");
  assert.equal(rpcs.length, 0);
});

test("vincularRecepcion: la recepción inexistente es 404", async () => {
  await falla(() => Modelo.vincularRecepcion(999), 404, "sin_recepcion");
});

test("vincularRecepcion: una recepción de otra especie no entra", async () => {
  tablas.carnes_recepciones[0].especie = "cerdo";
  await falla(() => Modelo.vincularRecepcion(101), 409, "sin_preliquidacion");
});

test("vincularRecepcion: preliquidacion_id explícito fuerza esa cabecera", async () => {
  tablas.carnes_preliquidaciones.push(cabecera({ id: 2, fecha_primer_ingreso: null, ventana_fin: null }));
  respuestasRpc = [{ resultado: "vinculada", preliquidacion_id: 1 }];
  await Modelo.vincularRecepcion(101, { preliquidacionId: 1 });
  assert.equal(rpcs[0].args.p_preliquidacion_id, 1);
});

// ─── desvincularSede (M4: p_plan con liberadas) ────────────────────────────

test("desvincularSede: manda reordenar, liberadas y restantes a la RPC (M4)", async () => {
  // animales=10: A=4, B=5 vinculadas, C=3 desborde. Al quitar B, C entra a liberadas.
  tablas.carnes_preliquidacion_sedes = [
    sede({ id: 11, recepcion_id: 101, animales: 4, orden: 1 }),
    sede({ id: 12, recepcion_id: 102, animales: 5, orden: 2 }),
    sede({ id: 13, recepcion_id: 103, animales: 3, orden: 3, estado: "bloqueada", motivo_bloqueo: "excede_animales" }),
  ];
  tablas.carnes_recepciones = [
    recepcion({ id: 101 }),
    recepcion({ id: 102 }),
    recepcion({ id: 103 }),
  ];
  respuestasRpc = [{ resultado: "ok" }];
  await Modelo.desvincularSede(12);
  assert.equal(rpcs[0].nombre, "carnes_preliq_desvincular");
  assert.equal(rpcs[0].args.p_sede_id, 12);
  assert.equal(rpcs[0].args.p_orden_version, 5);
  assert.deepEqual(rpcs[0].args.p_plan.liberadas, [103]);
  assert.equal(rpcs[0].args.p_plan.restantes, 3);
  assert.ok(Array.isArray(rpcs[0].args.p_plan.reordenar));
});

test("desvincularSede: una sede enviada se rechaza sin llamar a la RPC", async () => {
  tablas.carnes_preliquidacion_sedes = [sede({ id: 11, estado: "enviada" })];
  await falla(() => Modelo.desvincularSede(11), 409, "sede_enviada");
  assert.equal(rpcs.length, 0);
});

test("desvincularSede: una sede de otra preliquidación es 404 y no llama a la RPC", async () => {
  tablas.carnes_preliquidacion_sedes = [sede({ id: 11, preliquidacion_id: 1 })];
  await falla(() => Modelo.desvincularSede(11, { preliquidacionId: 2 }), 404, "no_encontrada");
  assert.equal(rpcs.length, 0);
  respuestasRpc = [{ resultado: "ok" }];
  await Modelo.desvincularSede(11, { preliquidacionId: 1 });
  assert.equal(rpcs.length, 1);
});

test("desvincularSede: sede inexistente es 404", async () => {
  await falla(() => Modelo.desvincularSede(77), 404, "no_encontrada");
});

// ─── actualizarNovillos ────────────────────────────────────────────────────

test("actualizarNovillos: calcula el plan con los nuevos animales y llama a la RPC", async () => {
  tablas.carnes_preliquidacion_sedes = [
    sede({ id: 11, recepcion_id: 101, animales: 4, orden: 1 }),
    sede({ id: 12, recepcion_id: 102, animales: 5, orden: 2 }),
  ];
  tablas.carnes_recepciones = [recepcion({ id: 101, preliquidacion_id: 1 }), recepcion({ id: 102, preliquidacion_id: 1 })];
  respuestasRpc = [{ resultado: "excede" }];
  const r = await Modelo.actualizarNovillos(101, 8);
  assert.equal(r.resultado, "excede");
  const a = rpcs[0].args;
  assert.equal(rpcs[0].nombre, "carnes_preliq_actualizar_novillos");
  assert.equal(a.p_recepcion_id, 101);
  assert.equal(a.p_novillos, 8);
  assert.equal(a.p_orden_version, 5);
  assert.deepEqual(a.p_plan.excede, [102]);
});

test("actualizarNovillos: valor inválido se rechaza antes de la RPC", async () => {
  for (const n of [0, -2, 2.5, "x"]) {
    await falla(() => Modelo.actualizarNovillos(101, n), 422, "novillos_invalido");
  }
  assert.equal(rpcs.length, 0);
});

test("actualizarNovillos: una recepción sin preliquidación responde 409 no_vinculada", async () => {
  await falla(() => Modelo.actualizarNovillos(101, 3), 409, "no_vinculada");
  assert.equal(rpcs.length, 0);
});

test("actualizarNovillos (I3): una sede calculada, en error o simulada llega a la RPC", async () => {
  for (const estado of ["calculada", "error", "simulada", "lista_para_enviar", "bloqueada"]) {
    rpcs = [];
    tablas.carnes_preliquidacion_sedes = [sede({ id: 11, recepcion_id: 101, animales: 4, orden: 1, estado })];
    tablas.carnes_recepciones = [recepcion({ id: 101, preliquidacion_id: 1 })];
    respuestasRpc = [{ resultado: "ok" }];
    const r = await Modelo.actualizarNovillos(101, 6);
    assert.equal(r.resultado, "ok", estado);
    assert.equal(rpcs.length, 1, estado);
    assert.equal(rpcs[0].args.p_novillos, 6, estado);
    // Una sede ya no vinculada conserva su orden: el plan no la reordena.
    assert.deepEqual(rpcs[0].args.p_plan.reordenar, [], estado);
    assert.equal(rpcs[0].args.p_plan.restantes, 4, estado);
  }
});

test("actualizarNovillos (I3): los estados enviados responden 409 sede_no_editable (código de la RPC)", async () => {
  for (const estado of ["enviando", "enviada", "sin_confirmar", "anulada"]) {
    rpcs = [];
    tablas.carnes_preliquidacion_sedes = [sede({ id: 11, recepcion_id: 101, animales: 4, estado })];
    tablas.carnes_recepciones = [recepcion({ id: 101, preliquidacion_id: 1 })];
    respuestasRpc = [{ resultado: "sede_no_editable", estado }];
    await falla(() => Modelo.actualizarNovillos(101, 3), 409, "sede_no_editable");
  }
});

test("actualizarNovillos (I3): una sede ya costeada que pasaría de la capacidad se rechaza sin llamar a la RPC", async () => {
  // animales = 10; 101 (calculada, 4) y 102 (calculada, 5). Subir 101 a 6 daría 11 > 10.
  tablas.carnes_preliquidacion_sedes = [
    sede({ id: 11, recepcion_id: 101, animales: 4, orden: 1, estado: "calculada" }),
    sede({ id: 12, recepcion_id: 102, animales: 5, orden: 2, estado: "calculada" }),
  ];
  tablas.carnes_recepciones = [recepcion({ id: 101, preliquidacion_id: 1 }), recepcion({ id: 102, preliquidacion_id: 1 })];
  await falla(() => Modelo.actualizarNovillos(101, 6), 409, "excede_capacidad");
  assert.equal(rpcs.length, 0);
  // 5 sí cabe (5 + 5 = 10).
  respuestasRpc = [{ resultado: "ok" }];
  await Modelo.actualizarNovillos(101, 5);
  assert.equal(rpcs.length, 1);
});

test("actualizarNovillos: sede_no_editable de la RPC sale como 409", async () => {
  tablas.carnes_preliquidacion_sedes = [sede({ id: 11, recepcion_id: 101, estado: "enviada" })];
  tablas.carnes_recepciones = [recepcion({ id: 101, preliquidacion_id: 1 })];
  respuestasRpc = [{ resultado: "sede_no_editable", estado: "enviada" }];
  await falla(() => Modelo.actualizarNovillos(101, 3), 409, "sede_no_editable");
});

// ─── crear ─────────────────────────────────────────────────────────────────

test("crear: barre las recepciones previas y devuelve el resultado en `barrido`", async () => {
  respuestasRpc = [{ resultado: "ok", preliquidacion_id: 1 }];
  const llamadas = [];
  const r = await Modelo.crear("res", { animales: 10 }, {
    barrer: async (id) => {
      llamadas.push(id);
      return { revisadas: 2, vinculadas: [{ recepcion_id: 101 }], rechazadas: [] };
    },
  });
  assert.deepEqual(llamadas, [1]);
  assert.equal(r.id, 1);
  assert.equal(r.barrido.vinculadas.length, 1);
});

test("leerPendientesAlCrear: solo las cerradas después del corte de la anterior, sin vínculo y recientes", async () => {
  const ahora = new Date("2026-11-28T19:10:00.000Z"); // 14:10 Bogotá
  tablas.carnes_preliquidaciones = [
    // Anterior de la especie: corte automático el 27/11 21:30 Bogotá = 28/11 02:30Z.
    cabecera({ id: 20, fecha_primer_ingreso: "2026-11-27", estado: "cerrada" }),
    // Anulada posterior: no cuenta como "anterior".
    cabecera({ id: 22, fecha_primer_ingreso: "2026-11-28", estado: "anulada" }),
    cabecera({ id: 23, fecha_primer_ingreso: null, ventana_fin: null }),
  ];
  tablas.carnes_recepciones = [
    recepcion({ id: 228, fecha_ingreso: "2026-11-28", recibido_at: "2026-11-28T13:00:00.000Z" }),
    recepcion({ id: 229, fecha_ingreso: "2026-11-28", recibido_at: "2026-11-28T14:00:00.000Z" }),
    // Cerrada antes del corte de la #20: ya tuvo su preliquidación (o la desvincularon a propósito).
    recepcion({ id: 210, fecha_ingreso: "2026-11-27", recibido_at: "2026-11-27T20:00:00.000Z" }),
    // Ya vinculada, de otra especie, en borrador o del flujo de liquidaciones: no.
    recepcion({ id: 230, fecha_ingreso: "2026-11-28", recibido_at: "2026-11-28T15:00:00.000Z", preliquidacion_id: 20 }),
    recepcion({ id: 231, especie: "cerdo", fecha_ingreso: "2026-11-28", recibido_at: "2026-11-28T15:00:00.000Z" }),
    recepcion({ id: 232, estado: "Borrador", fecha_ingreso: "2026-11-28", recibido_at: "2026-11-28T15:00:00.000Z" }),
    recepcion({ id: 233, liquidacion_id: 9, fecha_ingreso: "2026-11-28", recibido_at: "2026-11-28T15:00:00.000Z" }),
  ];
  const ids = (await Modelo.leerPendientesAlCrear(cabecera({ id: 23, fecha_primer_ingreso: null }), { ahora })).map((r) => r.id);
  assert.deepEqual(ids.sort(), [228, 229]);
});

test("leerPendientesAlCrear: sin preliquidación anterior, cerdo: solo las de hoy (Bogotá)", async () => {
  const ahora = new Date("2026-11-28T19:10:00.000Z");
  tablas.carnes_preliquidaciones = [cabecera({ id: 1, especie: ESPECIE_CON_VENTANA, fecha_primer_ingreso: null, ventana_fin: null })];
  tablas.carnes_recepciones = [
    recepcion({ especie: ESPECIE_CON_VENTANA, id: 300, fecha_ingreso: "2026-11-28", recibido_at: "2026-11-28T13:00:00.000Z" }),
    // Ayer: su corte (27/11 21:30) ya pasó; el vínculo la rechazaría, así que ni se lee.
    recepcion({ especie: ESPECIE_CON_VENTANA, id: 302, fecha_ingreso: "2026-11-27", recibido_at: "2026-11-27T18:00:00.000Z" }),
    recepcion({ especie: ESPECIE_CON_VENTANA, id: 301, fecha_ingreso: "2026-11-10", recibido_at: "2026-11-10T13:00:00.000Z" }),
  ];
  const ids = (await Modelo.leerPendientesAlCrear(cabecera({ id: 1, especie: ESPECIE_CON_VENTANA, fecha_primer_ingreso: null }), { ahora })).map((r) => r.id);
  assert.deepEqual(ids, [300]);
});

test("leerPendientesAlCrear: con corte manual en la anterior, el límite es ese corte", async () => {
  const ahora = new Date("2026-11-28T19:10:00.000Z");
  tablas.carnes_preliquidaciones = [
    // La anterior se extendió hasta el 28/11 10:00 Bogotá (15:00Z): lo cerrado antes ya era suyo.
    cabecera({ id: 20, fecha_primer_ingreso: "2026-11-27", corte_manual: "2026-11-28T15:00:00.000Z" }),
    cabecera({ id: 21, fecha_primer_ingreso: null, ventana_fin: null }),
  ];
  tablas.carnes_recepciones = [
    recepcion({ id: 400, fecha_ingreso: "2026-11-28", recibido_at: "2026-11-28T14:00:00.000Z" }),
    recepcion({ id: 401, fecha_ingreso: "2026-11-28", recibido_at: "2026-11-28T16:00:00.000Z" }),
  ];
  const ids = (await Modelo.leerPendientesAlCrear(cabecera({ id: 21, fecha_primer_ingreso: null }), { ahora })).map((r) => r.id);
  assert.deepEqual(ids, [401]);
});

test("leerPendientesAlCrear: recoge las cerradas días atrás tras el corte de la anterior (preliquidación rehecha)", async () => {
  const ahora = new Date("2026-12-21T14:36:00.000Z"); // 21/12 09:36 Bogotá
  tablas.carnes_preliquidaciones = [
    // Anterior válida: corte automático el 16/12 21:30 Bogotá = 17/12 02:30Z.
    cabecera({ id: 36, fecha_primer_ingreso: "2026-12-16", estado: "cerrada" }),
    cabecera({ id: 41, fecha_primer_ingreso: "2026-12-19", estado: "anulada" }),
    cabecera({ id: 42, fecha_primer_ingreso: null, ventana_fin: null }),
  ];
  tablas.carnes_recepciones = [
    // Cerradas el 18/12 (3 días antes): con el tope de 2 días quedaban afuera.
    recepcion({ id: 312, fecha_ingreso: "2026-12-18", recibido_at: "2026-12-18T16:31:00.000Z" }),
    recepcion({ id: 314, fecha_ingreso: "2026-12-18", recibido_at: "2026-12-18T19:45:00.000Z" }),
    recepcion({ id: 315, fecha_ingreso: "2026-12-19", recibido_at: "2026-12-19T16:02:00.000Z" }),
    // Cerrada antes del corte de la #36: ya era suya.
    recepcion({ id: 306, fecha_ingreso: "2026-12-16", recibido_at: "2026-12-16T19:43:00.000Z" }),
  ];
  const ids = (await Modelo.leerPendientesAlCrear(cabecera({ id: 42, fecha_primer_ingreso: null }), { ahora })).map((r) => r.id);
  assert.deepEqual(ids.sort(), [312, 314, 315]);
});

test("leerPendientesAlCrear: sin anterior, el tope es de 30 días", async () => {
  const ahora = new Date("2026-12-21T14:36:00.000Z");
  tablas.carnes_preliquidaciones = [cabecera({ id: 1, fecha_primer_ingreso: null, ventana_fin: null })];
  tablas.carnes_recepciones = [
    recepcion({ id: 500, fecha_ingreso: "2026-11-22", recibido_at: "2026-11-22T15:00:00.000Z" }), // 29 días
    recepcion({ id: 501, fecha_ingreso: "2026-11-20", recibido_at: "2026-11-20T15:00:00.000Z" }), // 31 días
  ];
  const ids = (await Modelo.leerPendientesAlCrear(cabecera({ id: 1, fecha_primer_ingreso: null }), { ahora })).map((r) => r.id);
  assert.deepEqual(ids, [500]);
});

test("crear: pasa los datos a la RPC y devuelve la preliquidación", async () => {
  respuestasRpc = [{ resultado: "ok", preliquidacion_id: 1 }];
  const r = await Modelo.crear("res", { animales: 10, animal_en_pie: 1000000, servicio: 700000, tercero_id: "frigorifico" }, { por: "ana@x.co" });
  assert.equal(rpcs[0].nombre, "carnes_preliq_crear");
  assert.equal(rpcs[0].args.p_especie, "res");
  assert.equal(rpcs[0].args.p_datos.animales, 10);
  assert.equal(rpcs[0].args.p_datos.servicio, 700000);
  // Antes del primer ingreso no hay corte: el servicio también es el de precorte.
  assert.equal(rpcs[0].args.p_datos.servicio_precorte, 700000);
  assert.equal(rpcs[0].args.p_datos.creado_por, "ana@x.co");
  assert.equal(r.id, 1);
});

test("crear: config_servicio_cero y abierta_en_curso son 409", async () => {
  respuestasRpc = [{ resultado: "config_servicio_cero" }];
  await falla(() => Modelo.crear("res", { animales: 3 }), 409, "config_servicio_cero");
  respuestasRpc = [{ resultado: "abierta_en_curso", preliquidacion_id: 4 }];
  await falla(() => Modelo.crear("res", { animales: 3 }), 409, "abierta_en_curso");
});

// ─── actualizar (PATCH) ────────────────────────────────────────────────────

test("actualizar: antes de congelar edita los campos de cabecera con CAS de versión", async () => {
  await Modelo.actualizar(1, { animales: 12, tercero_id: "otro" }, { por: "ana@x.co" });
  const e = escrituras.find((x) => x.tabla === "carnes_preliquidaciones" && x.op === "update");
  assert.equal(e.valores.animales, 12);
  assert.equal(e.valores.tercero_id, "otro");
  assert.equal(e.valores.version, 4);
  assert.deepEqual(e.filtros.map(([c]) => c).sort(), ["id", "version"]);
});

test("actualizar: reintenta si otra escritura cambió la versión", async () => {
  casRechazado = 1;
  await Modelo.actualizar(1, { animales: 12 });
  const updates = escrituras.filter((x) => x.op === "update");
  assert.equal(updates.length, 2);
});

test("actualizar: reducir animales por debajo de lo ya consumido es 409", async () => {
  tablas.carnes_preliquidacion_sedes = [sede({ animales: 4 }), sede({ id: 12, recepcion_id: 102, animales: 5 })];
  await falla(() => Modelo.actualizar(1, { animales: 8 }), 409, "animales_insuficientes");
  assert.equal(escrituras.filter((x) => x.op === "update").length, 0);
});

test("actualizar: servicio va por la RPC con corte, desbloqueo y fecha de primer ingreso", async () => {
  tablas.carnes_preliquidaciones[0].especie = "cerdo"; // la ventana solo rige para una especie sin la regla "hasta agotar" (res y cerdo no la tienen)
  respuestasRpc = [{ resultado: "ok", congelada: false, desbloqueo: false }];
  const r = await Modelo.actualizar(1, { servicio: 700000 }, { por: "ana@x.co" });
  assert.equal(rpcs[0].nombre, "carnes_preliq_actualizar_servicio");
  const a = rpcs[0].args;
  assert.equal(a.p_id, 1);
  assert.equal(a.p_servicio, 700000);
  assert.equal(a.p_por, "ana@x.co");
  assert.equal(a.p_fecha_primer_ingreso, "2026-11-23");
  assert.equal(a.p_corte, "2026-11-24T02:30:00.000Z");
  assert.equal(a.p_desbloqueo, false);
  assert.equal(r.resultado, "ok");
});

test("actualizar: servicio sin primer ingreso manda corte NULL", async () => {
  tablas.carnes_preliquidaciones[0].fecha_primer_ingreso = null;
  respuestasRpc = [{ resultado: "ok" }];
  await Modelo.actualizar(1, { servicio: 1 });
  assert.equal(rpcs[0].args.p_corte, null);
  assert.equal(rpcs[0].args.p_fecha_primer_ingreso, null);
});

test("actualizar: p_desbloqueo sale de desbloqueaServicioCero (M3)", async () => {
  tablas.carnes_preliquidaciones[0].servicio_por_animal = "0";
  tablas.carnes_preliquidaciones[0].servicio_precorte = "0";
  respuestasRpc = [{ resultado: "tardio", desbloqueo: true }];
  const r = await Modelo.actualizar(1, { servicio: 500000 });
  assert.equal(rpcs[0].args.p_desbloqueo, true);
  assert.equal(r.resultado, "tardio");
});

test("actualizar: tras congelar solo se acepta servicio; lo demás es 409 preliquidacion_congelada", async () => {
  tablas.carnes_preliquidaciones[0].liquidada_at = "2026-11-24T02:31:00.000Z";
  await falla(() => Modelo.actualizar(1, { animales: 12 }), 409, "preliquidacion_congelada");
  await falla(() => Modelo.actualizar(1, { servicio: 1, tercero_id: "x" }), 409, "preliquidacion_congelada");
  assert.equal(rpcs.length, 0);
  respuestasRpc = [{ resultado: "tardio", congelada: true }];
  const r = await Modelo.actualizar(1, { servicio: 800000 });
  assert.equal(r.resultado, "tardio");
  assert.equal(rpcs[0].args.p_desbloqueo, false);
});

test("actualizar: preliquidación inexistente es 404", async () => {
  await falla(() => Modelo.actualizar(55, { animales: 3 }), 404);
});

// ─── guardarGastos ─────────────────────────────────────────────────────────

test("guardarGastos: reemplaza las filas y sube la versión de la cabecera", async () => {
  tablas.carnes_preliquidacion_gastos = [{ id: 1, preliquidacion_id: 1, concepto: "viejo", valor: 5, signo: 1 }];
  await Modelo.guardarGastos(1, [{ concepto: "Flete", valor: 100000, signo: 1 }, { concepto: "Descuento", valor: 20000, signo: -1 }]);
  const insert = escrituras.find((x) => x.tabla === "carnes_preliquidacion_gastos" && x.op === "insert");
  assert.equal(insert.valores.length, 2);
  assert.equal(insert.valores[0].preliquidacion_id, 1);
  assert.equal(insert.valores[1].orden, 1);
  assert.ok(escrituras.some((x) => x.tabla === "carnes_preliquidacion_gastos" && x.op === "delete"));
  const up = escrituras.find((x) => x.tabla === "carnes_preliquidaciones" && x.op === "update");
  assert.equal(up.valores.version, 4);
});

test("guardarGastos: congelada responde 409 y no escribe", async () => {
  tablas.carnes_preliquidaciones[0].liquidada_at = "2026-11-24T02:31:00.000Z";
  await falla(() => Modelo.guardarGastos(1, []), 409, "preliquidacion_congelada");
  assert.equal(escrituras.length, 0);
});

// ─── previsualizar: nunca escribe ──────────────────────────────────────────

test("previsualizar: calcula gasto total, montos por sede y costeo sin escribir ni llamar RPC", async () => {
  tablas.carnes_preliquidacion_gastos = [{ id: 1, preliquidacion_id: 1, concepto: "Flete", valor: "100000.00", signo: 1 }];
  tablas.carnes_preliquidacion_sedes = [
    sede({ id: 11, recepcion_id: 101, animales: 4, orden: 1 }),
    sede({ id: 12, recepcion_id: 102, animales: 6, orden: 2 }),
  ];
  tablas.carnes_recepciones = [recepcion({ id: 101 }), recepcion({ id: 102 })];
  tablas.carnes_recepcion_items = [
    { id: 1, recepcion_id: 101, tipo: "carne", cantidad: "100", costo_base: "10000", descripcion: "x", orden: 1 },
    { id: 2, recepcion_id: 102, tipo: "carne", cantidad: "150", costo_base: "10000", descripcion: "x", orden: 1 },
  ];
  const r = await Modelo.previsualizar(1);
  // 1.000.000 + servicio (50.000 x 10) + 100.000 = 1.600.000
  assert.equal(r.gasto_total, "1600000.00");
  assert.equal(r.servicio_aplicado, "500000.00");
  assert.equal(r.bloqueo, null);
  assert.equal(r.sedes.length, 2);
  assert.equal(r.sedes[0].gasto_sede, "640000.00");
  assert.equal(r.sedes[1].gasto_sede, "960000.00");
  assert.ok(r.sedes.every((s) => typeof s.utilidad === "string" && typeof s.servicio_compra === "string"));
  assert.equal(rpcs.length, 0);
  assert.equal(escrituras.length, 0);
});

test("previsualizar: servicio en cero reporta el bloqueo y no costea sedes", async () => {
  tablas.carnes_preliquidaciones[0].servicio_por_animal = "0";
  tablas.carnes_preliquidacion_sedes = [sede()];
  const r = await Modelo.previsualizar(1);
  assert.equal(r.bloqueo, "servicio_cero");
  assert.deepEqual(r.sedes, []);
  assert.equal(escrituras.length, 0);
});

test("previsualizar: M3 un precorte en 0 con servicio por animal > 0 usa el por animal", async () => {
  tablas.carnes_preliquidaciones[0].servicio_precorte = "0";
  const r = await Modelo.previsualizar(1);
  assert.equal(r.bloqueo, null);
  assert.equal(r.servicio_aplicado, "500000.00");
});

test("previsualizar: un desborde sin liberar no consume ni recibe monto", async () => {
  tablas.carnes_preliquidacion_sedes = [
    sede({ id: 11, recepcion_id: 101, animales: 10, orden: 1 }),
    sede({ id: 12, recepcion_id: 102, animales: 3, orden: 2, estado: "bloqueada", motivo_bloqueo: "excede_animales" }),
  ];
  tablas.carnes_recepciones = [recepcion({ id: 101 }), recepcion({ id: 102 })];
  const r = await Modelo.previsualizar(1);
  assert.equal(r.sedes.length, 1);
  assert.equal(r.sedes[0].sede_id, 11);
});

test("previsualizar: preliquidación inexistente es 404", async () => {
  await falla(() => Modelo.previsualizar(99), 404);
});

// ─── config ────────────────────────────────────────────────────────────────

test("guardarConfig: exige servicio_por_animal > 0", async () => {
  await falla(() => Modelo.guardarConfig("res", { servicio_por_animal: 0 }), 422);
  await falla(() => Modelo.guardarConfig("res", { servicio_por_animal: -5 }), 422);
  await falla(() => Modelo.guardarConfig("vaca", { servicio_por_animal: 5 }), 400);
});

// ─── obtener: utilidad por sede calculada en el backend (REQ-C3) ───────────

const { gastoTotal, montoSedes, costearSede, centavosATexto, servicioCompraGlobal, utilidadDeSede } = await import(
  url("shared/preliquidacionCosteo.js"),
);
const { valorVicerasSede, valorRetomasSedes } = await import(url("shared/preliquidacionFuentes.js"));

const itemsCarne = (recepcionId, cantidad) => [
  { id: recepcionId * 10 + 1, recepcion_id: recepcionId, tipo: "carne", cantidad: String(cantidad), costo_base: "10000", descripcion: "Lomo", orden: 1 },
];

test("obtener (res): gasto_sede, utilidad y servicio_compra salen de las funciones puras, con vísceras", async () => {
  tablas.carnes_preliquidacion_gastos = [{ id: 1, preliquidacion_id: 1, concepto: "Flete", valor: "100000.00", signo: 1, orden: 0 }];
  tablas.carnes_preliquidacion_sedes = [
    sede({ id: 11, recepcion_id: 101, animales: 4, orden: 1 }),
    sede({ id: 12, recepcion_id: 102, animales: 6, orden: 2 }),
  ];
  tablas.carnes_recepciones = [recepcion({ id: 101 }), recepcion({ id: 102 })];
  const vicera = (recepcionId, cantidad) => ({
    id: recepcionId * 10 + 5, recepcion_id: recepcionId, tipo: "vicera", bloque: "bonificacion",
    cantidad: String(cantidad), costo_base: "5000", descripcion: "Higado", orden: 2,
  });
  tablas.carnes_recepcion_items = [
    ...itemsCarne(101, 100), vicera(101, 20),
    ...itemsCarne(102, 150), vicera(102, 10),
  ];

  const r = await Modelo.obtener(1);

  // Referencia: las mismas funciones puras, llamadas directo.
  const g = gastoTotal({ animalEnPie: "1000000.00", servicioPrecorte: null, servicioPorAnimal: "50000.00", animales: 10, gastos: tablas.carnes_preliquidacion_gastos, saldos: [] });
  const montos = montoSedes(
    [{ sedeId: 11, animales: 4 }, { sedeId: 12, animales: 6 }],
    { gastoTotalCent: g.gastoTotalCent, animales: 10 },
  );
  const entrada = (sedeId, recepcionId) => {
    const items = tablas.carnes_recepcion_items.filter((i) => i.recepcion_id === recepcionId);
    return {
      items: items.filter((i) => i.tipo === "carne"),
      gastoSedeCent: montos.find((m) => m.sedeId === sedeId).gastoSedeCent,
      especie: "res",
      valorVicerasCent: valorVicerasSede({ items }, "res"),
    };
  };
  // Res: utilidad total / 2 repartida por animales (servicio global).
  const utilidadTotalCent = utilidadDeSede(entrada(11, 101)).utilidadCent + utilidadDeSede(entrada(12, 102)).utilidadCent;
  const servicio = servicioCompraGlobal(
    [{ sedeId: 11, animales: 4 }, { sedeId: 12, animales: 6 }],
    { utilidadTotalCent, animales: 10 },
  ).porSede;
  const esperada = (sedeId, recepcionId) =>
    costearSede({ ...entrada(sedeId, recepcionId), servicioCompraCent: servicio.get(String(sedeId)) }).plan;

  assert.equal(r.calculo.gasto_total, centavosATexto(g.gastoTotalCent));
  for (const [sedeId, recepcionId] of [[11, 101], [12, 102]]) {
    const s = r.sedes.find((x) => x.id === sedeId);
    const e = esperada(sedeId, recepcionId);
    assert.equal(s.gasto_sede, e.gasto_sede, `gasto_sede ${sedeId}`);
    assert.equal(s.utilidad, e.utilidad, `utilidad ${sedeId}`);
    assert.equal(s.servicio_compra, e.servicio_compra, `servicio_compra ${sedeId}`);
    assert.equal(s.valor_viceras, e.valor_viceras);
    assert.equal(s.fuente_calculo, "previsualizado");
  }
  // Las vísceras de res entran a la utilidad (no son cero).
  assert.notEqual(r.sedes.find((x) => x.id === 11).valor_viceras, "0.00");
});

test("obtener (res): con vinculación parcial la sede recibe TODO el servicio de su utilidad (denominador = sedes costeables)", async () => {
  tablas.carnes_preliquidacion_sedes = [sede({ id: 11, recepcion_id: 101, animales: 4, orden: 1 })];
  tablas.carnes_recepciones = [recepcion({ id: 101 })];
  tablas.carnes_recepcion_items = [...itemsCarne(101, 100)];

  const r = await Modelo.obtener(1);
  const s = r.sedes.find((x) => x.id === 11);
  const utilidadCent = BigInt(s.utilidad.replace(".", ""));
  const servicioCent = BigInt(s.servicio_compra.replace(".", ""));
  assert.ok(utilidadCent > 0n);
  // Media utilidad completa (redondeo hacia afuera del cero), no 4/10 de ella.
  assert.equal(servicioCent, (utilidadCent + 1n) / 2n);
});

test("obtener (res): las vísceras anticipadas (solo vísceras, sin sede) suman a la utilidad total y al servicio", async () => {
  tablas.carnes_preliquidacion_sedes = [sede({ id: 11, recepcion_id: 101, animales: 4, orden: 1 })];
  tablas.carnes_recepciones = [
    recepcion({ id: 101, preliquidacion_id: 1 }),
    recepcion({ id: 150, preliquidacion_id: 1, solo_visceras: true, novillos: "0", sede_id: 4, fecha_ingreso: "2026-11-21" }),
  ];
  tablas.carnes_recepcion_items = [
    ...itemsCarne(101, 100),
    { id: 1501, recepcion_id: 150, tipo: "vicera", bloque: "bonificacion", cantidad: "12.4", costo_base: "5000", descripcion: "Mondongo", orden: 2 },
  ];

  const r = await Modelo.obtener(1);
  const s11 = r.sedes.find((x) => x.id === 11);
  const cent = (t) => BigInt(String(t).replace(".", ""));
  const anticipadaCent = 6_200_000n; // 12,4 kg x 5.000 = 62.000,00
  assert.equal(r.calculo.visceras_anticipadas, "62000.00");
  assert.deepEqual(r.visceras_anticipadas, [
    { recepcion_id: 150, sede_id: 4, fecha_ingreso: "2026-11-21", valor_viceras: "62000.00" },
  ]);
  // La recepción de solo vísceras no es una sede.
  assert.equal(r.sedes.length, 1);
  // Única sede con animales: recibe (su utilidad + las anticipadas) / 2, redondeo hacia afuera del cero.
  const total = cent(s11.utilidad) + anticipadaCent;
  assert.equal(cent(s11.servicio_compra), (total + 1n) / 2n);
});

test("vísceras anticipadas: se asocia una de solo vísceras cerrada y pendiente; no una normal ni con la preliquidación liquidada", async () => {
  tablas.carnes_recepciones = [
    recepcion({ id: 150, estado: "Aprobado", solo_visceras: true, novillos: "0" }),
    recepcion({ id: 151, estado: "Aprobado" }),
  ];
  const r = await Modelo.vincularViscerasAnticipada(1, 150);
  assert.equal(r.resultado, "visceras_anticipadas");
  assert.equal(tablas.carnes_recepciones[0].preliquidacion_id, 1);

  await assert.rejects(Modelo.vincularViscerasAnticipada(1, 151), (e) => e.statusCode === 409);
  assert.equal(tablas.carnes_recepciones[1].preliquidacion_id, null);

  // Ya asociada: quitarla la deja pendiente otra vez.
  await Modelo.desvincularViscerasAnticipada(1, 150);
  assert.equal(tablas.carnes_recepciones[0].preliquidacion_id, null);

  tablas.carnes_preliquidaciones = [cabecera({ liquidada_at: "2026-11-23T21:30:00Z" })];
  await assert.rejects(Modelo.vincularViscerasAnticipada(1, 150), (e) => e.statusCode === 409);
  assert.equal(tablas.carnes_recepciones[0].preliquidacion_id, null);
});

test("vincularRecepcion: una de solo vísceras se asocia sin sede (sin RPC de vínculo) y nunca automáticamente", async () => {
  tablas.carnes_recepciones = [recepcion({ id: 150, estado: "Aprobado", solo_visceras: true, novillos: "0" })];
  await assert.rejects(Modelo.vincularRecepcion(150), (e) => e.statusCode === 409);
  const r = await Modelo.vincularRecepcion(150, { preliquidacionId: 1 });
  assert.equal(r.resultado, "visceras_anticipadas");
  assert.equal(rpcs.filter((x) => x.nombre === "carnes_preliq_vincular").length, 0);
});

test("obtener (res): la sede suma las vísceras anticipadas asociadas a la recepción de su taller", async () => {
  tablas.carnes_preliquidacion_sedes = [sede({ id: 11, recepcion_id: 101, animales: 4, orden: 1 })];
  tablas.carnes_recepciones = [
    recepcion({ id: 101, preliquidacion_id: 1 }),
    recepcion({ id: 150, solo_visceras: true, taller_recepcion_id: 101, novillos: "4", fecha_ingreso: "2026-11-21" }),
  ];
  tablas.carnes_recepcion_items = [
    ...itemsCarne(101, 100),
    { id: 1501, recepcion_id: 150, tipo: "vicera", bloque: "bonificacion", cantidad: "12.4", costo_base: "5000", descripcion: "Mondongo", orden: 2 },
  ];
  // Una corrección posterior que devuelve vísceras al taller no se suma: cuentan solo las anticipadas.
  tablas.carnes_recepcion_items.push({ id: 1011, recepcion_id: 101, tipo: "vicera", cantidad: "7.2", costo_base: "5000", descripcion: "Higado", orden: 2 });
  const r = await Modelo.obtener(1);
  const s11 = r.sedes.find((x) => x.id === 11);
  assert.equal(s11.valor_viceras, "62000.00");
  assert.deepEqual(s11.visceras_anticipadas_de, [150]);
  // Detalle para el panel: origen, fecha, CEI, cada víscera con su valor y el subtotal (12.4 kg x 5.000 = 62.000).
  assert.equal(s11.visceras_anticipadas.length, 1);
  const [origen] = s11.visceras_anticipadas;
  assert.equal(origen.recepcion_id, 150);
  assert.equal(origen.fecha_ingreso, "2026-11-21");
  assert.equal(origen.siesa, null);
  assert.deepEqual(origen.items, [{ descripcion: "Mondongo", cantidad: 12.4, unidad: null, valor: "62000.00" }]);
  assert.equal(origen.valor, "62000.00");
  // Asociada al taller, no a la preliquidación: no se cuenta otra vez como anticipada sin sede.
  assert.deepEqual(r.visceras_anticipadas, []);
  assert.equal(r.calculo.visceras_anticipadas, undefined);
});

test("obtener (res): sede sin anticipadas detalla las vísceras de su propio taller, con subtotal igual a valor_viceras", async () => {
  tablas.carnes_preliquidacion_sedes = [sede({ id: 11, recepcion_id: 101, animales: 4, orden: 1 })];
  tablas.carnes_recepciones = [recepcion({ id: 101, preliquidacion_id: 1, fecha_ingreso: "2026-11-21" })];
  tablas.carnes_recepcion_items = [
    ...itemsCarne(101, 100),
    { id: 1011, recepcion_id: 101, tipo: "vicera", cantidad: "7.2", unidad: "KL", costo_base: "5000", descripcion: "Higado", orden: 2 },
    { id: 1012, recepcion_id: 101, tipo: "vicera", cantidad: "11", unidad: "KL", costo_base: "4000", descripcion: "Mondongo", orden: 3 },
    { id: 1013, recepcion_id: 101, tipo: "vicera", cantidad: "0", unidad: "KL", costo_base: "4000", descripcion: "Callo", orden: 4 },
  ];
  const r = await Modelo.obtener(1);
  const s11 = r.sedes.find((x) => x.id === 11);
  assert.deepEqual(s11.visceras_anticipadas, []);
  const t = s11.visceras_taller;
  assert.equal(t.recepcion_id, 101);
  assert.equal(t.fecha_ingreso, "2026-11-21");
  assert.deepEqual(t.items.map((i) => [i.descripcion, i.cantidad, i.valor]), [["Higado", 7.2, "36000.00"], ["Mondongo", 11, "44000.00"]]);
  assert.equal(t.valor, "80000.00");
  assert.equal(t.valor, s11.valor_viceras);
});

test("obtener (res): con anticipadas asociadas no hay detalle del taller (sus vísceras no cuentan)", async () => {
  tablas.carnes_preliquidacion_sedes = [sede({ id: 11, recepcion_id: 101, animales: 4, orden: 1 })];
  tablas.carnes_recepciones = [
    recepcion({ id: 101, preliquidacion_id: 1 }),
    recepcion({ id: 150, solo_visceras: true, taller_recepcion_id: 101, novillos: "4", fecha_ingreso: "2026-11-21" }),
  ];
  tablas.carnes_recepcion_items = [
    ...itemsCarne(101, 100),
    { id: 1501, recepcion_id: 150, tipo: "vicera", cantidad: "12.4", costo_base: "5000", descripcion: "Mondongo", orden: 2 },
  ];
  const s11 = (await Modelo.obtener(1)).sedes.find((x) => x.id === 11);
  assert.equal(s11.visceras_taller, null);
  assert.equal(s11.visceras_anticipadas.length, 1);
});

const VISCERA_PROPIA = { id: 1011, recepcion_id: 101, tipo: "vicera", cantidad: "10", unidad: "KL", costo_base: "5000", descripcion: "Higado", orden: 2 };

test("obtener (res): sede congelada solo expone visceras_taller si reproduce el valor_viceras guardado (1 peso de tolerancia)", async () => {
  const congelada = (valor) => sede({ id: 11, recepcion_id: 101, animales: 4, estado: "enviada", gasto_sede: "640000.00", utilidad: "12345.67", servicio_compra: "6172.84", valor_viceras: valor, valor_retomas: "0.00" });
  tablas.carnes_recepciones = [recepcion({ id: 101 })];
  tablas.carnes_recepcion_items = [...itemsCarne(101, 100), VISCERA_PROPIA];

  tablas.carnes_preliquidacion_sedes = [congelada("50000.00")];
  let s = (await Modelo.obtener(1)).sedes[0];
  assert.equal(s.fuente_calculo, "congelado");
  assert.equal(s.visceras_taller.valor, "50000.00");

  tablas.carnes_preliquidacion_sedes = [congelada("50000.80")];
  s = (await Modelo.obtener(1)).sedes[0];
  assert.equal(s.visceras_taller.valor, "50000.00");

  // El guardado difiere de lo que hoy hay en los renglones: el detalle contradiría la plata guardada.
  tablas.carnes_preliquidacion_sedes = [congelada("30000.00")];
  s = (await Modelo.obtener(1)).sedes[0];
  assert.equal(s.visceras_taller, null);

  tablas.carnes_preliquidacion_sedes = [congelada(null)];
  s = (await Modelo.obtener(1)).sedes[0];
  assert.equal(s.visceras_taller, null);
});

test("obtener (res): sede bloqueada con anticipadas asociadas no tiene detalle propio aunque el cálculo no la costee", async () => {
  tablas.carnes_preliquidacion_sedes = [sede({ id: 11, recepcion_id: 101, animales: 4, estado: "bloqueada", motivo_bloqueo: "costeo_invalido" })];
  tablas.carnes_recepciones = [
    recepcion({ id: 101 }),
    recepcion({ id: 150, solo_visceras: true, taller_recepcion_id: 101, novillos: "4", fecha_ingreso: "2026-11-21" }),
  ];
  tablas.carnes_recepcion_items = [
    ...itemsCarne(101, 100), VISCERA_PROPIA,
    { id: 1501, recepcion_id: 150, tipo: "vicera", cantidad: "12.4", costo_base: "5000", descripcion: "Mondongo", orden: 2 },
  ];
  const s = (await Modelo.obtener(1)).sedes[0];
  assert.equal(s.visceras_anticipadas.length, 1);
  assert.equal(s.visceras_taller, null);
});

test("obtener (res): si el cálculo falla no se inventa detalle del taller", async () => {
  tablas.carnes_preliquidaciones[0].animal_en_pie = "no-es-un-numero";
  tablas.carnes_preliquidacion_sedes = [sede({ id: 11, recepcion_id: 101, animales: 4 })];
  tablas.carnes_recepciones = [recepcion({ id: 101 })];
  tablas.carnes_recepcion_items = [...itemsCarne(101, 100), VISCERA_PROPIA];
  const r = await Modelo.obtener(1);
  assert.ok(r.calculo_error);
  assert.equal(r.sedes[0].visceras_taller, null);
});

test("obtener (cerdo): la utilidad usa las retomas repartidas por animales, no vísceras", async () => {
  tablas.carnes_preliquidaciones = [cabecera({ especie: "cerdo", animales: 10 })];
  tablas.carnes_preliquidacion_sedes = [
    sede({ id: 11, recepcion_id: 101, animales: 4, orden: 1 }),
    sede({ id: 12, recepcion_id: 102, animales: 6, orden: 2 }),
  ];
  tablas.carnes_recepciones = [recepcion({ id: 101, especie: "cerdo" }), recepcion({ id: 102, especie: "cerdo" })];
  tablas.carnes_recepcion_items = [...itemsCarne(101, 100), ...itemsCarne(102, 150)];
  tablas.carnes_preliquidacion_retomas = [{ id: 1, preliquidacion_id: 1, kilos: "10.000", precio: "3000.00" }];

  const r = await Modelo.obtener(1);

  const g = gastoTotal({ animalEnPie: "1000000.00", servicioPrecorte: null, servicioPorAnimal: "50000.00", animales: 10, gastos: [], saldos: [] });
  const montos = montoSedes([{ sedeId: 11, animales: 4 }, { sedeId: 12, animales: 6 }], { gastoTotalCent: g.gastoTotalCent, animales: 10 });
  const retomas = valorRetomasSedes(tablas.carnes_preliquidacion_retomas, [{ sedeId: 11, animales: 4 }, { sedeId: 12, animales: 6 }], 10);
  for (const [sedeId, recepcionId] of [[11, 101], [12, 102]]) {
    const e = costearSede({
      items: itemsCarne(recepcionId, recepcionId === 101 ? 100 : 150),
      gastoSedeCent: montos.find((m) => m.sedeId === sedeId).gastoSedeCent,
      especie: "cerdo",
      valorRetomasCent: retomas.find((x) => x.sedeId === sedeId).valorRetomasCent,
    }).plan;
    const s = r.sedes.find((x) => x.id === sedeId);
    assert.equal(s.utilidad, e.utilidad);
    assert.equal(s.servicio_compra, e.servicio_compra);
    assert.equal(s.valor_viceras, "0.00");
    assert.equal(s.valor_retomas, e.valor_retomas);
  }
});

test("obtener: una sede con costeo congelado conserva sus montos guardados (no se recalculan)", async () => {
  tablas.carnes_preliquidacion_sedes = [
    sede({ id: 11, recepcion_id: 101, animales: 4, estado: "enviada", gasto_sede: "640000.00", utilidad: "12345.67", servicio_compra: "6172.84", valor_viceras: "0.00", valor_retomas: "0.00" }),
  ];
  tablas.carnes_recepciones = [recepcion({ id: 101 })];
  tablas.carnes_recepcion_items = itemsCarne(101, 100);
  const r = await Modelo.obtener(1);
  const s = r.sedes[0];
  assert.equal(s.gasto_sede, "640000.00");
  assert.equal(s.utilidad, "12345.67");
  assert.equal(s.servicio_compra, "6172.84");
  assert.equal(s.fuente_calculo, "congelado");
});

test("obtener: con servicio_cero no hay montos por sede y se informa el bloqueo", async () => {
  tablas.carnes_preliquidaciones[0].servicio_por_animal = "0";
  tablas.carnes_preliquidacion_sedes = [sede()];
  tablas.carnes_recepciones = [recepcion()];
  const r = await Modelo.obtener(1);
  assert.equal(r.calculo.bloqueo, "servicio_cero");
  assert.equal(r.sedes[0].utilidad, null);
  assert.equal(r.sedes[0].fuente_calculo, null);
});

test("obtener: un fallo del cálculo no tumba la lectura de la preliquidación", async () => {
  tablas.carnes_preliquidaciones[0].animal_en_pie = "no-es-un-numero";
  tablas.carnes_preliquidacion_sedes = [sede()];
  tablas.carnes_recepciones = [recepcion()];
  const r = await Modelo.obtener(1);
  assert.equal(r.id, 1);
  assert.equal(r.calculo, null);
  assert.match(r.calculo_error, /\S/);
});

test("obtener: no escribe nada ni llama a la RPC", async () => {
  tablas.carnes_preliquidacion_sedes = [sede()];
  tablas.carnes_recepciones = [recepcion()];
  tablas.carnes_recepcion_items = itemsCarne(101, 100);
  await Modelo.obtener(1);
  assert.equal(rpcs.length, 0);
  assert.equal(escrituras.length, 0);
});

// ─── M5: el payload expone siesa_activo para ocultar "Enviar" ──────────────

test("[M5] obtener expone siesa_activo según CARNES_SIESA_ACTIVO (true y false)", async () => {
  tablas.carnes_preliquidacion_sedes = [];
  const previo = process.env.CARNES_SIESA_ACTIVO;
  try {
    process.env.CARNES_SIESA_ACTIVO = "true";
    assert.equal((await Modelo.obtener(1)).siesa_activo, true);
    process.env.CARNES_SIESA_ACTIVO = "false";
    assert.equal((await Modelo.obtener(1)).siesa_activo, false);
  } finally {
    if (previo === undefined) delete process.env.CARNES_SIESA_ACTIVO;
    else process.env.CARNES_SIESA_ACTIVO = previo;
  }
});

// ─── Corte manual ──────────────────────────────────────────────────────────

const AHORA_CORTE = new Date("2026-11-23T15:00:00.000Z"); // 10:00 Bogotá del 23-nov; corte automático = 2026-11-24T02:30Z

test("fijarCorte: valida, llama a la RPC con versiones, corte automático y ventana, y devuelve la preliquidación", async () => {
  tablas.carnes_preliquidaciones[0].especie = ESPECIE_CON_VENTANA; // la ventana solo rige para una especie sin la regla "hasta agotar" (res y cerdo no la tienen)
  const r = await Modelo.fijarCorte(1, "2026-11-24T18:00:00-05:00", { por: "ana@x.co", ahora: AHORA_CORTE });
  const llamadas = rpcs.filter((x) => x.nombre === "carnes_preliq_fijar_corte");
  assert.equal(llamadas.length, 1);
  assert.deepEqual(llamadas[0].args, {
    p_id: 1,
    p_version: 3,
    p_orden_version: 5,
    p_corte: "2026-11-24T23:00:00.000Z",
    p_corte_automatico: "2026-11-24T02:30:00.000Z",
    p_ventana_fin: "2026-11-25T04:59:59.999Z",
    p_por: "ana@x.co",
  });
  assert.equal(r.id, 1);
  assert.ok("corte" in r && "corte_automatico" in r && "corte_manual" in r);
});

test("fijarCorte: null restablece (p_corte NULL) y la ventana vuelve a la de 2 días", async () => {
  tablas.carnes_preliquidaciones[0].especie = ESPECIE_CON_VENTANA; // la ventana solo rige para una especie sin la regla "hasta agotar" (res y cerdo no la tienen)
  tablas.carnes_preliquidaciones[0].corte_manual = "2026-11-26T15:00:00+00:00";
  tablas.carnes_preliquidaciones[0].ventana_fin = "2026-11-27T04:59:59.999Z";
  await Modelo.fijarCorte(1, null, { ahora: AHORA_CORTE });
  const a = rpcs.find((x) => x.nombre === "carnes_preliq_fijar_corte").args;
  assert.equal(a.p_corte, null);
  assert.equal(a.p_ventana_fin, "2026-11-25T04:59:59.999Z");
});

test("fijarCorte: una regla de negocio rechaza SIN llamar a la RPC (pasado, tope, formato, congelada)", async () => {
  tablas.carnes_preliquidaciones[0].especie = "cerdo"; // la ventana solo rige para una especie sin la regla "hasta agotar" (res y cerdo no la tienen)
  await falla(() => Modelo.fijarCorte(1, "2026-11-23T09:00:00-05:00", { ahora: AHORA_CORTE }), 422, "corte_pasado");
  await falla(() => Modelo.fijarCorte(1, "2026-12-30T09:00:00-05:00", { ahora: AHORA_CORTE }), 422, "corte_excede_limite");
  await falla(() => Modelo.fijarCorte(1, "mañana", { ahora: AHORA_CORTE }), 422, "corte_invalido");
  tablas.carnes_preliquidaciones[0].estado = "cerrada";
  await falla(() => Modelo.fijarCorte(1, "2026-11-24T18:00:00-05:00", { ahora: AHORA_CORTE }), 409, "no_abierta");
  assert.equal(rpcs.length, 0);
});

test("fijarCorte: si el cambio dejaría fuera una recepción ya vinculada, 409 y sin RPC", async () => {
  tablas.carnes_preliquidaciones[0].especie = ESPECIE_CON_VENTANA; // la ventana solo rige para una especie sin la regla "hasta agotar" (res y cerdo no la tienen)
  tablas.carnes_preliquidaciones[0].corte_manual = "2026-11-26T15:00:00+00:00";
  tablas.carnes_preliquidaciones[0].ventana_fin = "2026-11-27T04:59:59.999Z";
  tablas.carnes_preliquidacion_sedes = [sede({ id: 11, recepcion_id: 101 })];
  tablas.carnes_recepciones = [recepcion({ id: 101, fecha_ingreso: "2026-11-26", preliquidacion_id: 1 })];
  await falla(() => Modelo.fijarCorte(1, null, { ahora: AHORA_CORTE }), 409, "corte_deja_sedes_fuera");
  assert.equal(rpcs.length, 0);
});

test("fijarCorte: carrera con la corrida (version_cambiada) relee y reintenta; a la tercera es 409", async () => {
  tablas.carnes_preliquidaciones[0].especie = "cerdo"; // la ventana solo rige para una especie sin la regla "hasta agotar" (res y cerdo no la tienen)
  respuestasRpc = [{ resultado: "version_cambiada" }, { resultado: "ok" }];
  await Modelo.fijarCorte(1, "2026-11-24T18:00:00-05:00", { ahora: AHORA_CORTE });
  assert.equal(rpcs.filter((x) => x.nombre === "carnes_preliq_fijar_corte").length, 2);

  rpcs = [];
  respuestasRpc = [{ resultado: "version_cambiada" }, { resultado: "version_cambiada" }, { resultado: "version_cambiada" }];
  await falla(() => Modelo.fijarCorte(1, "2026-11-24T18:00:00-05:00", { ahora: AHORA_CORTE }), 409, "version_cambiada");
  assert.equal(rpcs.length, 3);
});

test("fijarCorte: la RPC manda bajo el lock (ya_liquidada, corte_pasado, corte_sin_primer_ingreso) y se traduce a HTTP", async () => {
  tablas.carnes_preliquidaciones[0].especie = "cerdo"; // la ventana solo rige para una especie sin la regla "hasta agotar" (res y cerdo no la tienen)
  for (const [resultado, estado] of [
    ["ya_liquidada", 409],
    ["no_abierta", 409],
    ["corte_pasado", 422],
    ["corte_excede_limite", 422],
    ["corte_automatico_pasado", 409],
    ["corte_sin_primer_ingreso", 409],
  ]) {
    respuestasRpc = [{ resultado }];
    await falla(() => Modelo.fijarCorte(1, "2026-11-24T18:00:00-05:00", { ahora: AHORA_CORTE }), estado, resultado);
  }
});

test("obtener expone el corte efectivo y si es manual", async () => {
  tablas.carnes_preliquidaciones[0].especie = "cerdo"; // la ventana solo rige para una especie sin la regla "hasta agotar" (res y cerdo no la tienen)
  const auto = await Modelo.obtener(1);
  assert.equal(auto.corte, "2026-11-24T02:30:00.000Z");
  assert.equal(auto.corte_automatico, "2026-11-24T02:30:00.000Z");
  assert.equal(auto.corte_manual, null);

  tablas.carnes_preliquidaciones[0].corte_manual = "2026-11-24T23:00:00+00:00";
  const manual = await Modelo.obtener(1);
  assert.equal(manual.corte, "2026-11-24T23:00:00.000Z");
  assert.equal(manual.corte_automatico, "2026-11-24T02:30:00.000Z");
  assert.equal(manual.corte_manual, "2026-11-24T23:00:00+00:00");

  tablas.carnes_preliquidaciones[0].fecha_primer_ingreso = null;
  tablas.carnes_preliquidaciones[0].corte_manual = null;
  const sinIniciar = await Modelo.obtener(1);
  assert.equal(sinIniciar.corte, null);
  assert.equal(sinIniciar.corte_automatico, null);
});

test("actualizar servicio: p_corte es el corte efectivo (el manual, si lo hay)", async () => {
  tablas.carnes_preliquidaciones[0].corte_manual = "2026-11-24T23:00:00+00:00";
  respuestasRpc = [{ resultado: "ok", congelada: false, desbloqueo: false }];
  await Modelo.actualizar(1, { servicio: 700000 });
  assert.equal(rpcs[0].args.p_corte, "2026-11-24T23:00:00.000Z");
});

test("armarPlanVincular: con corte manual posterior la ventana del plan llega al fin del día del corte", () => {
  const r = Modelo.armarPlanVincular({
    cabecera: cabecera({ especie: ESPECIE_CON_VENTANA, corte_manual: "2026-11-27T15:00:00+00:00" }),
    recepcion: { id: 101, fechaIngreso: "2026-11-23", recibidoAt: "2026-11-23T15:00:00.000Z", animales: 4 },
    sedes: [],
  });
  assert.equal(r.ok, true);
  assert.equal(r.plan.ventana_fin, "2026-11-28T04:59:59.999Z");
});

// ─── Vínculo manual de una recepción anterior (permitir_anterior) ──────────

const LIQUIDADA = "2026-11-27T02:30:00.000Z";
const cabeceraCerdoLiquidada = (extra = {}) =>
  cabecera({
    especie: ESPECIE_CON_VENTANA,
    fecha_primer_ingreso: "2026-11-26",
    ventana_fin: "2026-11-28T04:59:59.999Z",
    liquidada_at: LIQUIDADA,
    ...extra,
  });
const recepcionAnterior = (extra = {}) => ({
  id: 215, fechaIngreso: "2026-11-25", recibidoAt: "2026-11-25T15:00:00.000Z", animales: 4, especie: ESPECIE_CON_VENTANA, ...extra,
});

test("armarPlanVincular: con permitirAnterior una liquidada acepta ingreso previo sin mover fecha ni ventana", () => {
  const r = Modelo.armarPlanVincular({
    cabecera: cabeceraCerdoLiquidada(),
    recepcion: recepcionAnterior(),
    sedes: [],
    permitirAnterior: true,
  });
  assert.equal(r.ok, true);
  assert.equal(r.plan.anterior, true);
  assert.equal(r.plan.mueve_fecha, false);
  assert.equal(r.plan.fecha_primer_ingreso, "2026-11-26");
  assert.equal(r.plan.ventana_fin, "2026-11-28T04:59:59.999Z");
});

test("armarPlanVincular: sin la bandera el plan no lleva `anterior` (la RPC responde fuera_ventana)", () => {
  const r = Modelo.armarPlanVincular({
    cabecera: cabeceraCerdoLiquidada(),
    recepcion: recepcionAnterior(),
    sedes: [],
  });
  assert.equal(r.ok, true);
  assert.equal("anterior" in r.plan, false);
  assert.equal(r.plan.mueve_fecha, false);
});

test("armarPlanVincular: permitirAnterior fuera de 2 días no marca `anterior`", () => {
  const r = Modelo.armarPlanVincular({
    cabecera: cabeceraCerdoLiquidada(),
    recepcion: recepcionAnterior({ fechaIngreso: "2026-11-23" }),
    sedes: [],
    permitirAnterior: true,
  });
  assert.equal(r.ok, true);
  assert.equal("anterior" in r.plan, false);
});

test("armarPlanVincular: permitirAnterior exige la misma especie", () => {
  const r = Modelo.armarPlanVincular({
    cabecera: cabeceraCerdoLiquidada(),
    recepcion: recepcionAnterior({ especie: "res" }),
    sedes: [],
    permitirAnterior: true,
  });
  assert.deepEqual(r, { ok: false, resultado: "especie_recepcion_distinta" });
});

test("armarPlanVincular: preliquidación abierta ignora la bandera y mueve la fecha como siempre", () => {
  const r = Modelo.armarPlanVincular({
    cabecera: cabeceraCerdoLiquidada({ liquidada_at: null, ventana_fin: "2026-11-28T04:59:59.999Z" }),
    recepcion: recepcionAnterior(),
    sedes: [],
    permitirAnterior: true,
  });
  assert.equal(r.ok, true);
  assert.equal("anterior" in r.plan, false);
  assert.equal(r.plan.mueve_fecha, true);
  assert.equal(r.plan.fecha_primer_ingreso, "2026-11-25");
});

test("armarPlanVincular: la sede anterior entra como vinculada tardía sin tocar las sedes ya costeadas", () => {
  const fija = filaSede({ recepcionId: 201, orden: 1, estado: "enviada", animales: 4, fechaIngreso: "2026-11-26" });
  const r = Modelo.armarPlanVincular({
    cabecera: cabeceraCerdoLiquidada(),
    recepcion: recepcionAnterior({ animales: 3 }),
    sedes: [fija],
    permitirAnterior: true,
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.plan.candidata, { animales: 3, orden: 2, estado: "vinculada" });
  assert.deepEqual(r.plan.reordenar, [], "las sedes fijas no se reordenan");
});

test("vincularRecepcion: con permitirAnterior llama a la RPC con anterior:true; sin ella no", async () => {
  tablas.carnes_preliquidaciones = [cabeceraCerdoLiquidada()];
  tablas.carnes_recepciones = [recepcion({ id: 215, especie: ESPECIE_CON_VENTANA, fecha_ingreso: "2026-11-25", novillos: 4, preliquidacion_id: null })];
  respuestasRpc = [{ resultado: "vinculada", preliquidacion_id: 1, restantes: 6 }];
  await Modelo.vincularRecepcion(215, { preliquidacionId: 1, permitirAnterior: true });
  assert.equal(rpcs[0].nombre, "carnes_preliq_vincular");
  assert.equal(rpcs[0].args.p_plan.anterior, true);
  assert.equal(rpcs[0].args.p_plan.mueve_fecha, false);

  rpcs = [];
  respuestasRpc = [{ resultado: "fuera_ventana" }];
  await assert.rejects(() => Modelo.vincularRecepcion(215, { preliquidacionId: 1 }), (e) => e.codigo === "fuera_ventana");
  assert.equal("anterior" in rpcs[0].args.p_plan, false);
});

// ─── Res: el corte solo liquida; el vínculo sigue hasta agotar los animales ─

const RES_LIQUIDADA = (extra = {}) => cabecera({ liquidada_at: "2026-11-23T15:30:00.000Z", ...extra });
const RECEPCION_PLAN = { id: 101, fechaIngreso: "2026-11-23", recibidoAt: "2026-11-23T15:00:00.000Z", animales: 4, especie: "res" };

test("armarPlanVincular res: ventana sin límite y sin auto_instante, aunque el corte (21:30 o manual) ya pasó", () => {
  for (const extra of [{}, { corte_manual: "2026-11-24T13:30:00.000Z" }]) {
    const r = Modelo.armarPlanVincular({
      cabecera: RES_LIQUIDADA(extra),
      recepcion: { ...RECEPCION_PLAN, fechaIngreso: "2026-11-30" },
      sedes: [],
      instante: "2026-11-30T23:00:00.000Z",
    });
    assert.equal(r.ok, true);
    assert.equal(r.plan.ventana_fin, "9999-12-31T23:59:59.999Z");
    assert.equal("auto_instante" in r.plan, false);
  }
});

test("armarPlanVincular res: primera sede fija el primer ingreso; una especie sin la regla `hasta agotar` conserva auto_instante", () => {
  const res = Modelo.armarPlanVincular({
    cabecera: cabecera({ fecha_primer_ingreso: null, ventana_fin: null }),
    recepcion: RECEPCION_PLAN,
    sedes: [],
    instante: "2026-11-23T15:00:00.000Z",
  });
  assert.equal(res.plan.fecha_primer_ingreso, "2026-11-23");
  assert.equal(res.plan.mueve_fecha, true);
  const conCorte = Modelo.armarPlanVincular({
    cabecera: cabecera({ especie: ESPECIE_CON_VENTANA }),
    recepcion: { ...RECEPCION_PLAN, especie: ESPECIE_CON_VENTANA },
    sedes: [],
    instante: "2026-11-23T15:00:00.000Z",
  });
  assert.equal(conCorte.plan.auto_instante, "2026-11-23T15:00:00.000Z");
  // Cerdo vincula hasta agotar, como res: sin auto_instante y con la ventana sin límite.
  const cerdo = Modelo.armarPlanVincular({
    cabecera: cabecera({ especie: "cerdo" }),
    recepcion: { ...RECEPCION_PLAN, especie: "cerdo" },
    sedes: [],
    instante: "2026-11-23T15:00:00.000Z",
  });
  assert.equal("auto_instante" in cerdo.plan, false);
  assert.equal(cerdo.plan.ventana_fin, "9999-12-31T23:59:59.999Z");
});

test("armarPlanVincular res: un ingreso anterior a una liquidada (hasta 2 días) lleva anterior:true sin ser manual", () => {
  const r = Modelo.armarPlanVincular({
    cabecera: RES_LIQUIDADA(),
    recepcion: { ...RECEPCION_PLAN, fechaIngreso: "2026-11-22" },
    sedes: [],
  });
  assert.equal(r.ok, true);
  assert.equal(r.plan.anterior, true);
  assert.equal(r.plan.mueve_fecha, false);
});

test("vincularRecepcion res: pasado el corte de las 21:30 y 10 días después, igual se vincula (sin corte_cerrado)", async () => {
  tablas.carnes_preliquidaciones = [RES_LIQUIDADA({ animales: 10 })];
  tablas.carnes_recepciones = [recepcion({ id: 101, fecha_ingreso: "2026-12-03", recibido_at: "2026-12-03T23:00:00.000Z" })];
  respuestasRpc = [{ resultado: "vinculada", preliquidacion_id: 1, restantes: 6 }];
  const r = await Modelo.vincularRecepcion(101);
  assert.equal(r.resultado, "vinculada");
  assert.equal("auto_instante" in rpcs[0].args.p_plan, false);
});

test("vincularRecepcion res: una completa se salta y el taller va a la siguiente con animales por vincular", async () => {
  tablas.carnes_preliquidaciones = [
    RES_LIQUIDADA({ id: 1, animales: 10 }),
    RES_LIQUIDADA({ id: 2, animales: 5, fecha_primer_ingreso: "2026-11-24", orden_version: 9 }),
  ];
  tablas.carnes_preliquidacion_sedes = [
    sede({ id: 11, preliquidacion_id: 1, recepcion_id: 301, animales: 6, estado: "enviada" }),
    sede({ id: 12, preliquidacion_id: 1, recepcion_id: 302, animales: 4, orden: 2, estado: "enviada" }),
  ];
  tablas.carnes_recepciones = [recepcion({ id: 101, fecha_ingreso: "2026-11-30", recibido_at: "2026-11-30T23:00:00.000Z" })];
  respuestasRpc = [{ resultado: "vinculada", preliquidacion_id: 2, restantes: 1 }];
  await Modelo.vincularRecepcion(101);
  assert.equal(rpcs[0].args.p_preliquidacion_id, 2);
  assert.equal(rpcs[0].args.p_orden_version, 9);
});

test("vincularRecepcion res: con todas completas va a la más antigua y queda como desborde", async () => {
  tablas.carnes_preliquidaciones = [RES_LIQUIDADA({ id: 1, animales: 4 })];
  tablas.carnes_preliquidacion_sedes = [sede({ id: 11, preliquidacion_id: 1, recepcion_id: 301, animales: 4, estado: "enviada" })];
  respuestasRpc = [{ resultado: "excede", preliquidacion_id: 1, restantes: 0 }];
  const r = await Modelo.vincularRecepcion(101);
  assert.equal(r.resultado, "excede");
  assert.equal(rpcs[0].args.p_plan.candidata.estado, "bloqueada");
});

test("recepcionSeVincularia res: con animales por vincular, aunque el corte haya pasado; sin ninguna abierta, no", async () => {
  tablas.carnes_preliquidaciones = [RES_LIQUIDADA({ id: 1, animales: 10 })];
  tablas.carnes_preliquidacion_sedes = [];
  const tarde = { id: 101, especie: "res", fecha_ingreso: "2026-12-20", recibido_at: "2026-12-20T23:30:00.000Z" };
  assert.equal(await Modelo.recepcionSeVincularia(tarde), true);
  tablas.carnes_preliquidaciones = [];
  assert.equal(await Modelo.recepcionSeVincularia(tarde), false);
});

test("listar y obtener res: sin ventana (la guardada es un centinela o de antes de esta regla); el corte sigue siendo el de siempre", async () => {
  tablas.carnes_preliquidaciones[0].ventana_fin = "2026-11-25T04:59:59.999Z";
  assert.equal((await Modelo.listar({ especie: "res" }))[0].ventana_fin, null);
  const o = await Modelo.obtener(1);
  assert.equal(o.ventana_fin, null);
  assert.equal(o.corte, "2026-11-24T02:30:00.000Z");
  assert.equal(o.corte_automatico, "2026-11-24T02:30:00.000Z");
});

test("fijarCorte res: mismas reglas de cierre que cerdo (tope 7 días sobre el automático), con ventana sin límite", async () => {
  await Modelo.fijarCorte(1, "2026-11-24T18:00:00-05:00", { ahora: AHORA_CORTE, barrer: async () => ({}) });
  const a = rpcs.find((x) => x.nombre === "carnes_preliq_fijar_corte").args;
  assert.equal(a.p_corte, "2026-11-24T23:00:00.000Z");
  assert.equal(a.p_corte_automatico, "2026-11-24T02:30:00.000Z");
  assert.equal(a.p_ventana_fin, "9999-12-31T23:59:59.999Z");
  await falla(() => Modelo.fijarCorte(1, "2026-12-30T09:00:00-05:00", { ahora: AHORA_CORTE }), 422, "corte_excede_limite");
});

test("leerPendientesAlCrear res y cerdo: también las de un ingreso anterior a hoy (el corte ya no cierra el vínculo); una especie con corte, solo las de hoy", async () => {
  const ahora = new Date("2026-11-28T19:10:00.000Z");
  tablas.carnes_preliquidaciones = [cabecera({ id: 1, fecha_primer_ingreso: null, ventana_fin: null })];
  tablas.carnes_recepciones = [
    recepcion({ id: 300, fecha_ingreso: "2026-11-28", recibido_at: "2026-11-28T13:00:00.000Z" }),
    recepcion({ id: 302, fecha_ingreso: "2026-11-27", recibido_at: "2026-11-27T18:00:00.000Z" }),
    // Más vieja que el tope del barrido (30 días): no se lee.
    recepcion({ id: 301, fecha_ingreso: "2026-10-10", recibido_at: "2026-10-10T13:00:00.000Z" }),
  ];
  const res = (await Modelo.leerPendientesAlCrear(cabecera({ id: 1, fecha_primer_ingreso: null }), { ahora })).map((r) => r.id);
  assert.deepEqual(res.sort(), [300, 302]);
  tablas.carnes_recepciones.forEach((r) => { r.especie = "cerdo"; });
  // Incidente de dic-2026: las del día anterior no las tomaba la preliquidación de cerdo creada después.
  const cerdo = (await Modelo.leerPendientesAlCrear(cabecera({ id: 1, especie: "cerdo", fecha_primer_ingreso: null }), { ahora })).map((r) => r.id);
  assert.deepEqual(cerdo.sort(), [300, 302]);
  tablas.carnes_recepciones.forEach((r) => { r.especie = ESPECIE_CON_VENTANA; });
  const conCorte = (await Modelo.leerPendientesAlCrear(cabecera({ id: 1, especie: ESPECIE_CON_VENTANA, fecha_primer_ingreso: null }), { ahora })).map((r) => r.id);
  assert.deepEqual(conCorte, [300]);
});

test("crear res: las recepciones cerradas antes de que existiera la preliquidación se vinculan en el acto, el orden por fecha lo da la consulta", async () => {
  const ahora = new Date("2026-11-28T19:10:00.000Z");
  tablas.carnes_preliquidaciones = [];
  tablas.carnes_recepciones = [
    recepcion({ id: 500, fecha_ingreso: "2026-11-28", recibido_at: "2026-11-28T13:00:00.000Z" }),
    recepcion({ id: 501, fecha_ingreso: "2026-11-27", recibido_at: "2026-11-27T20:00:00.000Z" }),
  ];
  respuestasRpc = [{ resultado: "ok", preliquidacion_id: 7 }];
  tablas.carnes_preliquidaciones = [cabecera({ id: 7, animales: 10, fecha_primer_ingreso: null, ventana_fin: null })];
  const vinculadas = [];
  await Modelo.crear("res", { animales: 10 }, {
    barrer: (id, opciones) =>
      Modelo.barrerAlCrear(id, {
        ...opciones,
        ahora,
        apagado: () => null,
        vincular: async (recepcionId, o) => {
          vinculadas.push([recepcionId, o.preliquidacionId]);
          return { resultado: "vinculada" };
        },
      }),
  });
  assert.deepEqual(vinculadas.map(([r]) => r).sort(), [500, 501]);
  assert.ok(vinculadas.every(([, p]) => p === 7));
});

test("barrerPendientes res: se detiene al quedarse la preliquidación sin animales; lo que sobra queda pendiente (sin desborde)", async () => {
  tablas.carnes_preliquidaciones = [cabecera({ id: 1, animales: 10, fecha_primer_ingreso: "2026-11-23" })];
  const vinculadas = [];
  let restantes = 2;
  const r = await Modelo.barrerPendientes(1, {
    ahora: new Date("2026-11-30T15:00:00.000Z"),
    log: { info() {}, warn() {}, error() {} },
    apagado: () => null,
    leerPendientes: async () => [{ id: 501 }, { id: 502 }, { id: 503 }],
    leerRestantes: async () => restantes,
    vincular: async (id) => {
      vinculadas.push(id);
      restantes = 0;
      return { resultado: "vinculada" };
    },
  });
  assert.deepEqual(vinculadas, [501]);
  assert.equal(r.sin_cupo, 2);
});

test("barrerPendientes cerdo: no mira los restantes (cada pendiente se intenta, el desborde lo resuelve el vínculo)", async () => {
  tablas.carnes_preliquidaciones = [cabecera({ id: 1, especie: "cerdo", animales: 10 })];
  const vinculadas = [];
  const r = await Modelo.barrerPendientes(1, {
    ahora: new Date("2026-11-23T15:00:00.000Z"),
    log: { info() {}, warn() {}, error() {} },
    apagado: () => null,
    leerPendientes: async () => [{ id: 501 }, { id: 502 }],
    leerRestantes: async () => {
      throw new Error("no se debe llamar");
    },
    vincular: async (id) => {
      vinculadas.push(id);
      return { resultado: "vinculada" };
    },
  });
  assert.deepEqual(vinculadas, [501, 502]);
  assert.equal(r.sin_cupo, undefined);
});

