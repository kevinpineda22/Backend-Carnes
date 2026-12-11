// 048: el corte cierra el vínculo automático de la preliquidación, se puede extender el corte de una
// liquidada y el barrido vincula las recepciones pendientes. Modelo con Supabase falso (mock.module;
// npm test corre con --experimental-test-module-mocks). Sin red ni base real.
//
// Desde dic-2026 res y cerdo vinculan hasta agotar los animales y el corte ya no cierra el vínculo (ver
// preliquidacion-res-sin-corte.test.js y el final de este archivo). La regla de cierre por corte sigue en el código
// (y en la RPC, vía `auto_instante`) para una especie que no vincule hasta agotar: se prueba con una especie ficticia.
import test, { mock, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL, fileURLToPath } from "node:url";

// El barrido respeta el interruptor del módulo (se lee en cada llamada): estas pruebas lo necesitan encendido.
process.env.CARNES_PRELIQUIDACION = "on";

const RAIZ = fileURLToPath(new URL("../src/", import.meta.url));
const url = (p) => pathToFileURL(RAIZ + p).href;

// ─── Supabase falso ────────────────────────────────────────────────────────

let tablas = {};
let rpcs = [];
let respuestasRpc = [];
let fallaLectura = null;
let alRpc = null; // efecto simulado de una RPC sobre las tablas

class Q {
  constructor(t) {
    this.t = t;
    this.f = [];
  }
  select() { return this; }
  eq(c, v) { this.f.push((r) => String(r[c]) === String(v)); return this; }
  is(c, v) { this.f.push((r) => (r[c] ?? null) === v); return this; }
  gte(c, v) { this.f.push((r) => r[c] != null && r[c] >= v); return this; }
  lte(c, v) { this.f.push((r) => r[c] != null && r[c] <= v); return this; }
  in(c, vs) { this.f.push((r) => vs.map(String).includes(String(r[c]))); return this; }
  order() { return this; }
  limit() { return this; }
  ejecutar() {
    if (fallaLectura && this.t === "carnes_recepciones") return { data: null, error: { message: fallaLectura } };
    return { data: (tablas[this.t] || []).filter((r) => this.f.every((g) => g(r))), error: null };
  }
  maybeSingle() { const { data, error } = this.ejecutar(); return Promise.resolve({ data: data?.[0] ?? null, error }); }
  then(res, rej) { return Promise.resolve(this.ejecutar()).then(res, rej); }
}

const supabaseFalso = {
  from: (t) => new Q(t),
  rpc: async (nombre, args) => {
    rpcs.push({ nombre, args });
    alRpc?.(nombre, args);
    const data = respuestasRpc.length ? respuestasRpc.shift() : { resultado: "vinculada", restantes: 0 };
    return { data, error: null };
  },
};

mock.module(url("config/supabase.js"), { namedExports: { supabase: supabaseFalso } });
const Modelo = await import(url("models/Preliquidacion.model.js"));

// ─── Fixtures ──────────────────────────────────────────────────────────────

const ESPECIE_CON_CORTE = "especie_con_corte";

// Preliquidación de res: primer ingreso 23-nov, corte automático 23-nov 21:30 Bogotá = 24-nov 02:30Z.
const cabecera = (extra = {}) => ({
  id: 1,
  especie: ESPECIE_CON_CORTE,
  estado: "abierta",
  animales: 20,
  animal_en_pie: "1000000.00",
  servicio_por_animal: "50000.00",
  tercero_id: "frigorifico",
  fecha_primer_ingreso: "2026-11-23",
  ventana_fin: "2026-11-25T04:59:59.999Z",
  liquidada_at: null,
  corte_manual: null,
  version: 3,
  orden_version: 5,
  ...extra,
});

const recepcion = (extra = {}) => ({
  id: 101,
  especie: ESPECIE_CON_CORTE,
  fecha_ingreso: "2026-11-23",
  recibido_at: "2026-11-23T15:00:00.000Z", // 10:00 Bogotá, antes del corte
  novillos: "4.00",
  preliquidacion_id: null,
  liquidacion_id: null,
  estado: "Aprobado",
  ...extra,
});

const ANTES = "2026-11-23T15:00:00.000Z";
const DESPUES = "2026-11-24T03:30:00.000Z"; // 22:30 Bogotá del 23-nov: pasó el corte automático
const AHORA = new Date("2026-11-24T13:00:00.000Z"); // 08:00 Bogotá del 24-nov
const EXTENDIDO = "2026-11-24T23:00:00.000Z"; // 18:00 Bogotá del 24-nov

beforeEach(() => {
  tablas = {
    carnes_preliquidaciones: [cabecera()],
    carnes_preliquidacion_sedes: [],
    carnes_recepciones: [recepcion()],
    carnes_recepcion_items: [],
  };
  rpcs = [];
  respuestasRpc = [];
  fallaLectura = null;
  alRpc = null;
});

const falla = async (fn, estado, codigo) => {
  await assert.rejects(fn, (e) => {
    assert.equal(e.statusCode, estado, `status ${e.statusCode} (${e.message})`);
    if (codigo) assert.equal(e.codigo, codigo);
    return true;
  });
};

// ─── Regla 1: el vínculo automático se cierra en el corte ──────────────────

test("armarPlanVincular: con instante antes del corte el plan lleva auto_instante para que la RPC lo revalide", () => {
  const r = Modelo.armarPlanVincular({
    cabecera: cabecera(),
    recepcion: { id: 101, fechaIngreso: "2026-11-23", recibidoAt: ANTES, animales: 4, especie: ESPECIE_CON_CORTE },
    sedes: [],
    instante: ANTES,
  });
  assert.equal(r.ok, true);
  assert.equal(r.plan.auto_instante, ANTES);
});

test("armarPlanVincular: sin instante (vínculo manual) el plan no lleva auto_instante", () => {
  const r = Modelo.armarPlanVincular({
    cabecera: cabecera(),
    recepcion: { id: 101, fechaIngreso: "2026-11-23", recibidoAt: ANTES, animales: 4, especie: ESPECIE_CON_CORTE },
    sedes: [],
  });
  assert.equal(r.ok, true);
  assert.equal("auto_instante" in r.plan, false);
});

test("armarPlanVincular: instante en o después del corte efectivo => corte_cerrado, sin plan", () => {
  for (const instante of ["2026-11-24T02:30:00.000Z", DESPUES]) {
    const r = Modelo.armarPlanVincular({
      cabecera: cabecera(),
      recepcion: { id: 101, fechaIngreso: "2026-11-23", recibidoAt: instante, animales: 4, especie: ESPECIE_CON_CORTE },
      sedes: [],
      instante,
    });
    assert.deepEqual(r, { ok: false, resultado: "corte_cerrado" }, instante);
  }
});

test("vincularRecepcion automático: finalizada ANTES del corte entra y manda auto_instante = recibido_at", async () => {
  await Modelo.vincularRecepcion(101);
  assert.equal(rpcs.length, 1);
  assert.equal(rpcs[0].args.p_plan.auto_instante, ANTES);
});

test("vincularRecepcion automático: finalizada DESPUÉS del corte no se vincula (409 corte_cerrado) y no llama a la RPC", async () => {
  // El día de ingreso (23-nov) sigue dentro de la ventana (hasta el fin del 24-nov): lo que la cierra es el corte.
  tablas.carnes_recepciones[0].recibido_at = DESPUES;
  await falla(() => Modelo.vincularRecepcion(101), 409, "corte_cerrado");
  assert.equal(rpcs.length, 0);
});

test("vincularRecepcion automático: ingreso del día siguiente finalizado tras el corte tampoco entra", async () => {
  tablas.carnes_recepciones[0].fecha_ingreso = "2026-11-24";
  tablas.carnes_recepciones[0].recibido_at = "2026-11-24T14:00:00.000Z";
  await falla(() => Modelo.vincularRecepcion(101), 409, "corte_cerrado");
  assert.equal(rpcs.length, 0);
});

test("vincularRecepcion automático: tras el corte entra a la siguiente preliquidación que sigue antes de su corte", async () => {
  tablas.carnes_preliquidaciones = [
    cabecera({ liquidada_at: "2026-11-24T02:31:00.000Z" }),
    cabecera({ id: 2, fecha_primer_ingreso: "2026-11-24", ventana_fin: "2026-11-26T04:59:59.999Z", orden_version: 1 }),
  ];
  tablas.carnes_recepciones[0].fecha_ingreso = "2026-11-24";
  tablas.carnes_recepciones[0].recibido_at = "2026-11-24T14:00:00.000Z";
  await Modelo.vincularRecepcion(101);
  assert.equal(rpcs[0].args.p_preliquidacion_id, 2);
});

test("vincularRecepcion automático: un corte manual extendido deja entrar a una finalizada después del corte automático", async () => {
  tablas.carnes_preliquidaciones = [cabecera({ liquidada_at: "2026-11-24T02:31:00.000Z", corte_manual: EXTENDIDO })];
  tablas.carnes_recepciones[0].recibido_at = DESPUES;
  await Modelo.vincularRecepcion(101);
  assert.equal(rpcs.length, 1);
  assert.equal(rpcs[0].args.p_plan.auto_instante, DESPUES);
});

test("vincularRecepcion manual (preliquidacionId): sigue entrando tras el corte y no manda auto_instante", async () => {
  tablas.carnes_recepciones[0].recibido_at = DESPUES;
  await Modelo.vincularRecepcion(101, { preliquidacionId: 1 });
  assert.equal(rpcs.length, 1);
  assert.equal("auto_instante" in rpcs[0].args.p_plan, false);
});

test("vincularRecepcion: la RPC manda bajo el lock (corte_cerrado => 409)", async () => {
  respuestasRpc = [{ resultado: "corte_cerrado", preliquidacion_id: 1 }];
  await falla(() => Modelo.vincularRecepcion(101), 409, "corte_cerrado");
});

test("recepcionSeVincularia: falso si la preliquidación ya pasó su corte, verdadero si no", async () => {
  assert.equal(await Modelo.recepcionSeVincularia(recepcion()), true);
  assert.equal(await Modelo.recepcionSeVincularia(recepcion({ recibido_at: DESPUES })), false);
});

test("instanteDeCierre: recibido_at manda; sin él, ahora", () => {
  assert.equal(Modelo.instanteDeCierre({ recibido_at: ANTES }, AHORA), ANTES);
  assert.equal(Modelo.instanteDeCierre({ recibido_at: null }, AHORA), AHORA);
});

// ─── Regla 3: extender el corte de una liquidada + barrido ────────────────

const liquidada = (extra = {}) => cabecera({ liquidada_at: "2026-11-24T02:31:00.000Z", ...extra });

test("fijarCorte: una liquidada abierta se puede extender; la RPC recibe la ventana nueva y se devuelve el barrido", async () => {
  tablas.carnes_preliquidaciones = [liquidada()];
  const barrido = { revisadas: 1, vinculadas: [{ recepcion_id: 101, resultado: "vinculada" }], rechazadas: [] };
  const llamadasBarrer = [];
  const r = await Modelo.fijarCorte(1, "2026-11-24T18:00:00-05:00", {
    por: "ana@x.co",
    ahora: AHORA,
    barrer: async (id, opciones) => {
      llamadasBarrer.push([id, opciones.ahora]);
      return barrido;
    },
  });
  const rpc = rpcs.find((x) => x.nombre === "carnes_preliq_fijar_corte");
  assert.equal(rpc.args.p_corte, EXTENDIDO);
  assert.equal(rpc.args.p_corte_automatico, "2026-11-24T02:30:00.000Z");
  assert.equal(rpc.args.p_ventana_fin, "2026-11-25T04:59:59.999Z");
  assert.deepEqual(llamadasBarrer, [[1, AHORA]]);
  assert.deepEqual(r.barrido, barrido);
  assert.equal(r.id, 1);
});

test("fijarCorte: no se extiende si otra preliquidación posterior de la especie sigue vigente (409 corte_solapa, sin RPC)", async () => {
  tablas.carnes_preliquidaciones = [
    liquidada(),
    cabecera({ id: 2, fecha_primer_ingreso: "2026-11-24", ventana_fin: "2026-11-26T04:59:59.999Z" }),
  ];
  await falla(
    () => Modelo.fijarCorte(1, "2026-11-24T18:00:00-05:00", { ahora: AHORA, barrer: async () => ({}) }),
    409,
    "corte_solapa",
  );
  assert.equal(rpcs.length, 0);
});

test("fijarCorte: la RPC también devuelve corte_solapa bajo el lock (carrera con un crear) y se traduce a 409", async () => {
  tablas.carnes_preliquidaciones = [liquidada()];
  respuestasRpc = [{ resultado: "corte_solapa", preliquidacion_id: 2 }];
  await falla(
    () => Modelo.fijarCorte(1, "2026-11-24T18:00:00-05:00", { ahora: AHORA, barrer: async () => ({}) }),
    409,
    "corte_solapa",
  );
});

test("fijarCorte: si el cambio falla no se barre", async () => {
  tablas.carnes_preliquidaciones = [liquidada()];
  let barrido = 0;
  await falla(
    () => Modelo.fijarCorte(1, "2026-11-24T06:00:00-05:00", { ahora: AHORA, barrer: async () => { barrido += 1; } }),
    422,
    "corte_pasado",
  );
  assert.equal(barrido, 0);
});

// ─── Barrido ───────────────────────────────────────────────────────────────

const silencioso = { error: () => {}, warn: () => {} };

function preliquidacionExtendida(extra = {}) {
  tablas.carnes_preliquidaciones = [liquidada({ corte_manual: EXTENDIDO, ...extra })];
}

test("barrerPendientes: vincula las recepciones finalizadas, sin vincular y dentro de la ventana, con auto_instante = ahora", async () => {
  preliquidacionExtendida();
  tablas.carnes_recepciones = [
    recepcion({ id: 201, fecha_ingreso: "2026-11-23", recibido_at: DESPUES }),
    recepcion({ id: 202, fecha_ingreso: "2026-11-24", recibido_at: "2026-11-24T14:00:00.000Z" }),
  ];
  respuestasRpc = [{ resultado: "vinculada", restantes: 12 }, { resultado: "excede", restantes: 0 }];
  const r = await Modelo.barrerPendientes(1, { ahora: AHORA, log: silencioso });
  assert.equal(r.revisadas, 2);
  assert.deepEqual(r.vinculadas, [
    { recepcion_id: 201, resultado: "vinculada" },
    { recepcion_id: 202, resultado: "excede" },
  ]);
  assert.deepEqual(r.rechazadas, []);
  assert.deepEqual(rpcs.map((x) => x.args.p_recepcion_id), [201, 202]);
  for (const x of rpcs) {
    assert.equal(x.nombre, "carnes_preliq_vincular");
    assert.equal(x.args.p_preliquidacion_id, 1);
    assert.equal(x.args.p_plan.auto_instante, AHORA.toISOString());
    // Una liquidada no mueve su fecha de inicio.
    assert.equal(x.args.p_plan.mueve_fecha, false);
    assert.equal(x.args.p_plan.fecha_primer_ingreso, "2026-11-23");
  }
});

test("barrerPendientes: ignora vinculadas, del flujo anterior, no finalizadas, de otra especie, anteriores al primer ingreso y fuera de ventana", async () => {
  preliquidacionExtendida();
  tablas.carnes_recepciones = [
    recepcion({ id: 301, preliquidacion_id: 9 }),
    recepcion({ id: 302, liquidacion_id: 4 }),
    recepcion({ id: 303, estado: "Borrador" }),
    recepcion({ id: 304, especie: "res" }),
    recepcion({ id: 305, fecha_ingreso: "2026-11-22" }),
    recepcion({ id: 306, fecha_ingreso: "2026-11-26" }),
    recepcion({ id: 307, fecha_ingreso: "2026-11-24" }),
  ];
  const r = await Modelo.barrerPendientes(1, { ahora: AHORA, log: silencioso });
  assert.equal(r.revisadas, 1);
  assert.deepEqual(rpcs.map((x) => x.args.p_recepcion_id), [307]);
});

test("barrerPendientes: una recepción rechazada se informa y no frena a las demás", async () => {
  preliquidacionExtendida();
  tablas.carnes_recepciones = [recepcion({ id: 401 }), recepcion({ id: 402 }), recepcion({ id: 403 })];
  respuestasRpc = [
    { resultado: "oficial_legacy" },
    { resultado: "vinculada", restantes: 3 },
    { resultado: "corte_cerrado" },
  ];
  const r = await Modelo.barrerPendientes(1, { ahora: AHORA, log: silencioso });
  assert.deepEqual(r.vinculadas, [{ recepcion_id: 402, resultado: "vinculada" }]);
  assert.deepEqual(r.rechazadas.map((x) => [x.recepcion_id, x.codigo]), [[401, "oficial_legacy"], [403, "corte_cerrado"]]);
  assert.ok(r.rechazadas.every((x) => typeof x.error === "string" && x.error.length > 0));
});

test("barrerPendientes: un error inesperado de una recepción no expone su mensaje interno", async () => {
  preliquidacionExtendida();
  tablas.carnes_recepciones = [recepcion({ id: 501 })];
  respuestasRpc = [{ resultado: "algo_raro" }];
  const r = await Modelo.barrerPendientes(1, { ahora: AHORA, log: silencioso });
  assert.equal(r.rechazadas.length, 1);
  assert.equal(r.rechazadas[0].error, "No se pudo vincular por un error inesperado.");
  assert.doesNotMatch(JSON.stringify(r), /algo_raro/);
});

test("barrerPendientes: la capacidad la resuelve el plan (lo que no cabe queda bloqueada por excede_animales)", async () => {
  preliquidacionExtendida({ animales: 3 });
  tablas.carnes_recepciones = [recepcion({ id: 601, novillos: "4.00" })];
  const r = await Modelo.barrerPendientes(1, { ahora: AHORA, log: silencioso });
  assert.equal(r.vinculadas.length, 1);
  assert.equal(rpcs[0].args.p_plan.candidata.estado, "bloqueada");
  assert.equal(rpcs[0].args.p_plan.candidata.motivo_bloqueo, "excede_animales");
});

test("barrerPendientes: si el corte ya pasó (o la preliquidación no está abierta) no vincula nada", async () => {
  tablas.carnes_preliquidaciones = [liquidada()]; // corte automático ya pasado, sin extender
  let leidas = 0;
  const leerPendientes = async () => { leidas += 1; return []; };
  assert.deepEqual(await Modelo.barrerPendientes(1, { ahora: AHORA, leerPendientes, log: silencioso }), {
    revisadas: 0,
    vinculadas: [],
    rechazadas: [],
    pendientes_sin_revisar: 0,
    presupuesto_agotado: false,
  });
  tablas.carnes_preliquidaciones = [liquidada({ corte_manual: EXTENDIDO, estado: "cerrada" })];
  await Modelo.barrerPendientes(1, { ahora: AHORA, leerPendientes, log: silencioso });
  assert.equal(leidas, 0);
});

test("barrerPendientes: si falla la lectura de pendientes devuelve error en vez de lanzar (el corte ya está guardado)", async () => {
  preliquidacionExtendida();
  fallaLectura = "timeout";
  const r = await Modelo.barrerPendientes(1, { ahora: AHORA, log: silencioso });
  assert.equal(r.revisadas, 0);
  assert.match(r.error, /vincúlelas a mano/);
  assert.equal(rpcs.length, 0);
});

test("barrerPendientes: dos barridos seguidos no duplican (la ya vinculada responde ya_vinculada y se informa)", async () => {
  preliquidacionExtendida();
  tablas.carnes_recepciones = [recepcion({ id: 701 })];
  const primero = await Modelo.barrerPendientes(1, { ahora: AHORA, log: silencioso });
  assert.equal(primero.vinculadas.length, 1);
  // La RPC real la deja vinculada; el segundo barrido la ve ya vinculada y ni la lista.
  tablas.carnes_recepciones[0].preliquidacion_id = 1;
  const segundo = await Modelo.barrerPendientes(1, { ahora: AHORA, log: silencioso });
  assert.equal(segundo.revisadas, 0);
  assert.equal(rpcs.length, 1);
});

test("fijarCorte con el barrido real: extender una liquidada vincula la pendiente en la misma llamada", async () => {
  tablas.carnes_preliquidaciones = [liquidada()];
  tablas.carnes_recepciones = [recepcion({ id: 801, recibido_at: DESPUES })];
  respuestasRpc = [{ resultado: "ok", liquidada: true }, { resultado: "vinculada", restantes: 16 }];
  // La RPC de fijar_corte no corre de verdad: se simula su efecto sobre la cabecera.
  alRpc = (nombre) => {
    if (nombre === "carnes_preliq_fijar_corte") tablas.carnes_preliquidaciones[0].corte_manual = EXTENDIDO;
  };
  const r = await Modelo.fijarCorte(1, "2026-11-24T18:00:00-05:00", { ahora: AHORA });
  assert.deepEqual(r.barrido.vinculadas, [{ recepcion_id: 801, resultado: "vinculada" }]);
  assert.deepEqual(rpcs.map((x) => x.nombre), ["carnes_preliq_fijar_corte", "carnes_preliq_vincular"]);
});

// ─── Fix de la ronda 1: corte resultante, población del barrido, presupuesto e interruptor ──────

test("armarPlanVincular: preliquidación sin iniciar + recepción cerrada tras el corte de SU fecha => corte_cerrado", () => {
  const sinIniciar = cabecera({ fecha_primer_ingreso: null, ventana_fin: null });
  const armar = (instante) =>
    Modelo.armarPlanVincular({
      cabecera: sinIniciar,
      recepcion: { id: 101, fechaIngreso: "2026-11-23", recibidoAt: instante, animales: 4, especie: ESPECIE_CON_CORTE },
      sedes: [],
      instante,
    });
  assert.deepEqual(armar(DESPUES), { ok: false, resultado: "corte_cerrado" });
  const normal = armar(ANTES);
  assert.equal(normal.ok, true);
  assert.equal(normal.plan.mueve_fecha, true);
  assert.equal(normal.plan.auto_instante, ANTES);
});

test("armarPlanVincular: un ingreso anterior que adelanta el primer ingreso se mide contra el corte de la fecha nueva", () => {
  // Primer ingreso 23-nov; la recepción es del 21-nov y se cerró el 22-nov 10:00 Bogotá: el corte del 21-nov (22-nov 02:30Z) ya pasó.
  const armar = (instante, extra = {}) =>
    Modelo.armarPlanVincular({
      cabecera: cabecera(extra),
      recepcion: { id: 101, fechaIngreso: "2026-11-21", recibidoAt: instante, animales: 4, especie: ESPECIE_CON_CORTE },
      sedes: [],
      instante,
    });
  assert.deepEqual(armar("2026-11-22T15:00:00.000Z"), { ok: false, resultado: "corte_cerrado" });
  assert.equal(armar("2026-11-22T01:00:00.000Z").ok, true);
  // Un corte manual vigente manda sobre la fecha adelantada.
  assert.equal(armar("2026-11-22T15:00:00.000Z", { corte_manual: EXTENDIDO }).ok, true);
  // Una liquidada no se adelanta: sigue el corte de su fecha actual (aquí aún abierto).
  assert.equal(armar("2026-11-22T15:00:00.000Z", { liquidada_at: "2026-11-24T02:31:00.000Z" }).ok, true);
});

test("vincularRecepcion automático: sin iniciar + recepción tardía queda pendiente (409 corte_cerrado, sin RPC); si hay otra candidata, entra a esa", async () => {
  tablas.carnes_preliquidaciones = [cabecera({ id: 3, fecha_primer_ingreso: null, ventana_fin: null })];
  tablas.carnes_recepciones[0].recibido_at = DESPUES;
  await falla(() => Modelo.vincularRecepcion(101), 409, "corte_cerrado");
  assert.equal(rpcs.length, 0);

  // Con una vigente además de la sin iniciar, la elegida es la que puede recibirla.
  tablas.carnes_preliquidaciones = [
    cabecera({ id: 3, fecha_primer_ingreso: null, ventana_fin: null }),
    cabecera({ id: 4, fecha_primer_ingreso: "2026-11-24", ventana_fin: "2026-11-26T04:59:59.999Z" }),
  ];
  tablas.carnes_recepciones[0].fecha_ingreso = "2026-11-24";
  tablas.carnes_recepciones[0].recibido_at = "2026-11-24T14:00:00.000Z";
  await Modelo.vincularRecepcion(101);
  assert.equal(rpcs[0].args.p_preliquidacion_id, 4);
});

test("vincularRecepcion automático: sin iniciar + recepción previa al corte de su fecha sí se vincula", async () => {
  tablas.carnes_preliquidaciones = [cabecera({ id: 3, fecha_primer_ingreso: null, ventana_fin: null })];
  await Modelo.vincularRecepcion(101);
  assert.equal(rpcs[0].args.p_preliquidacion_id, 3);
  assert.equal(rpcs[0].args.p_plan.mueve_fecha, true);
});

test("fijarCorte: el barrido recibe el corte efectivo ANTERIOR como cota inferior", async () => {
  tablas.carnes_preliquidaciones = [liquidada()];
  let opciones = null;
  await Modelo.fijarCorte(1, "2026-11-24T18:00:00-05:00", {
    ahora: AHORA,
    barrer: async (id, o) => {
      opciones = o;
      return {};
    },
  });
  assert.equal(opciones.corteAnterior.toISOString(), "2026-11-24T02:30:00.000Z");
});

test("leerPendientesDeVincular: solo recepciones cerradas desde el corte anterior (una desvinculada por un admin antes no se revincula)", async () => {
  preliquidacionExtendida();
  tablas.carnes_recepciones = [
    recepcion({ id: 901, recibido_at: ANTES }), // desvinculada a mano: se cerró antes del corte anterior
    recepcion({ id: 902, recibido_at: DESPUES }), // tardía: la dejó fuera el cierre
    recepcion({ id: 903, recibido_at: null }),
  ];
  const cab = tablas.carnes_preliquidaciones[0];
  const desde = new Date("2026-11-24T02:30:00.000Z");
  assert.deepEqual((await Modelo.leerPendientesDeVincular(cab, { desde })).map((r) => r.id), [902]);
  const r = await Modelo.barrerPendientes(1, { ahora: AHORA, corteAnterior: desde, log: silencioso });
  assert.deepEqual(r.vinculadas, [{ recepcion_id: 902, resultado: "vinculada" }]);
  assert.deepEqual(rpcs.map((x) => x.args.p_recepcion_id), [902]);
});

test("barrerPendientes: barrido_desde persistido manda sobre corteAnterior (un segundo guardado reanuda lo que quedó)", async () => {
  // Primer cierre: 24-nov 02:30Z. El corte se extendió y volvió a extender; corteAnterior ya es el extendido.
  preliquidacionExtendida({ barrido_desde: "2026-11-24T02:30:00.000Z" });
  tablas.carnes_recepciones = [
    recepcion({ id: 921, recibido_at: ANTES }), // anterior al primer cierre: desvinculada por un admin, no se revincula
    recepcion({ id: 922, recibido_at: DESPUES }), // quedó fuera por presupuesto agotado en el primer barrido
    recepcion({ id: 923, recibido_at: "2026-11-24T10:00:00.000Z" }), // cerrada entre el cierre y el corte extendido
  ];
  const corteExtendido = new Date(EXTENDIDO);
  const r = await Modelo.barrerPendientes(1, { ahora: AHORA, corteAnterior: corteExtendido, log: silencioso });
  assert.deepEqual(rpcs.map((x) => x.args.p_recepcion_id).sort(), [922, 923]);
  assert.deepEqual(r.vinculadas.map((v) => v.recepcion_id).sort(), [922, 923]);
});

test("fijarCorte: tras presupuesto_agotado, guardar de nuevo vincula lo que quedó y no relinka una desvinculada antes del primer cierre", async () => {
  tablas.carnes_preliquidaciones = [liquidada()];
  tablas.carnes_recepciones = [
    recepcion({ id: 931, recibido_at: ANTES }), // desvinculada por un admin antes del primer cierre
    recepcion({ id: 932, recibido_at: DESPUES }),
    recepcion({ id: 933, recibido_at: DESPUES }),
  ];
  // La base fija barrido_desde = corte previo (24-nov 02:30Z) en el primer guardado.
  alRpc = (nombre) => {
    if (nombre === "carnes_preliq_fijar_corte") {
      tablas.carnes_preliquidaciones[0] = { ...tablas.carnes_preliquidaciones[0], corte_manual: EXTENDIDO, barrido_desde: tablas.carnes_preliquidaciones[0].barrido_desde ?? "2026-11-24T02:30:00.000Z" };
    }
  };
  // Primer guardado: el presupuesto se agota tras la primera recepción.
  let t = 0;
  const reloj = () => (t++ < 2 ? 0 : 99_999);
  const primero = await Modelo.fijarCorte(1, "2026-11-24T18:00:00-05:00", {
    ahora: AHORA,
    barrer: (id, o) => Modelo.barrerPendientes(id, { ...o, reloj, log: silencioso }),
  });
  assert.equal(primero.barrido.presupuesto_agotado, true);
  const vinculadas1 = rpcs.filter((x) => x.nombre === "carnes_preliq_vincular").map((x) => x.args.p_recepcion_id);
  assert.equal(vinculadas1.length, 1);
  // Simula el efecto del vínculo: la vinculada sale de los pendientes.
  for (const r of tablas.carnes_recepciones) if (vinculadas1.includes(r.id)) r.preliquidacion_id = 1;
  rpcs = [];
  // Segundo guardado del mismo cierre: el corte anterior ya es el extendido, pero barrido_desde manda.
  const segundo = await Modelo.fijarCorte(1, "2026-11-24T18:00:00-05:00", {
    ahora: AHORA,
    barrer: (id, o) => Modelo.barrerPendientes(id, { ...o, log: silencioso }),
  });
  const vinculadas2 = rpcs.filter((x) => x.nombre === "carnes_preliq_vincular").map((x) => x.args.p_recepcion_id);
  assert.equal(segundo.barrido.presupuesto_agotado, false);
  assert.equal(vinculadas2.length, 1);
  assert.deepEqual([...vinculadas1, ...vinculadas2].sort(), [932, 933]);
  assert.ok(![...vinculadas1, ...vinculadas2].includes(931));
});

test("leerPendientesDeVincular: la ventana se filtra en la consulta (antes del límite)", async () => {
  preliquidacionExtendida();
  tablas.carnes_recepciones = [
    recepcion({ id: 911, fecha_ingreso: "2026-11-22" }),
    recepcion({ id: 912, fecha_ingreso: "2026-11-25" }),
    recepcion({ id: 913, fecha_ingreso: "2026-11-24" }),
  ];
  const ids = (await Modelo.leerPendientesDeVincular(tablas.carnes_preliquidaciones[0])).map((r) => r.id);
  assert.deepEqual(ids, [913]);
});

test("barrerPendientes: pasado el presupuesto no inicia más vínculos y lo informa", async () => {
  preliquidacionExtendida();
  tablas.carnes_recepciones = [recepcion({ id: 1001 }), recepcion({ id: 1002 }), recepcion({ id: 1003 })];
  let t = 0;
  const reloj = () => t;
  const vincular = async () => {
    t += 15_000; // cada vínculo tarda 15 s
    return { resultado: "vinculada" };
  };
  const r = await Modelo.barrerPendientes(1, { ahora: AHORA, vincular, reloj, log: silencioso });
  assert.equal(Modelo.PRESUPUESTO_BARRIDO_MS, 20_000);
  assert.equal(r.revisadas, 3);
  assert.equal(r.vinculadas.length, 2);
  assert.equal(r.presupuesto_agotado, true);
  assert.equal(r.pendientes_sin_revisar, 1);
});

test("barrerPendientes: dentro del presupuesto no marca nada sin revisar", async () => {
  preliquidacionExtendida();
  tablas.carnes_recepciones = [recepcion({ id: 1101 })];
  const r = await Modelo.barrerPendientes(1, { ahora: AHORA, log: silencioso });
  assert.equal(r.presupuesto_agotado, false);
  assert.equal(r.pendientes_sin_revisar, 0);
});

test("barrerPendientes: con el módulo apagado no barre y lo dice", async () => {
  preliquidacionExtendida();
  tablas.carnes_recepciones = [recepcion({ id: 1201 })];
  const r = await Modelo.barrerPendientes(1, { ahora: AHORA, apagado: () => "flag_apagado", log: silencioso });
  assert.equal(r.omitido, "flag_apagado");
  assert.equal(r.revisadas, 0);
  assert.equal(rpcs.length, 0);
});

// ─── Mensajes ──────────────────────────────────────────────────────────────

test("resultadoAError: corte_cerrado y corte_solapa son 409 con mensaje en español neutro", () => {
  for (const codigo of ["corte_cerrado", "corte_solapa"]) {
    const e = Modelo.resultadoAError({ resultado: codigo });
    assert.equal(e.statusCode, 409, codigo);
    assert.equal(e.codigo, codigo);
    assert.match(e.message, /cierre/i);
  }
});

// ─── Cerdo vincula hasta agotar (como res): el corte no cierra el vínculo ──────────────────────────

test("cerdo: una recepción cerrada DESPUÉS del corte entra y el plan no manda auto_instante ni ventana real", async () => {
  tablas.carnes_preliquidaciones = [cabecera({ especie: "cerdo", liquidada_at: "2026-11-24T02:31:00.000Z" })];
  tablas.carnes_recepciones = [recepcion({ especie: "cerdo", recibido_at: DESPUES })];
  await Modelo.vincularRecepcion(101);
  assert.equal(rpcs.length, 1);
  assert.equal("auto_instante" in rpcs[0].args.p_plan, false);
  assert.equal(rpcs[0].args.p_plan.ventana_fin, "9999-12-31T23:59:59.999Z");
  assert.equal(await Modelo.recepcionSeVincularia(recepcion({ especie: "cerdo", recibido_at: DESPUES })), true);
});

test("cerdo: incidente 9-dic / 10-dic: una recepción del día anterior la toma una preliquidación sin iniciar creada después", async () => {
  tablas.carnes_preliquidaciones = [cabecera({ id: 32, especie: "cerdo", fecha_primer_ingreso: null, ventana_fin: null })];
  tablas.carnes_recepciones = [
    recepcion({ especie: "cerdo", fecha_ingreso: "2026-12-09", recibido_at: "2026-12-10T03:00:00.000Z" }),
  ];
  await Modelo.vincularRecepcion(101);
  assert.equal(rpcs[0].args.p_preliquidacion_id, 32);
  assert.equal(rpcs[0].args.p_plan.fecha_primer_ingreso, "2026-12-09");
  assert.equal("auto_instante" in rpcs[0].args.p_plan, false);
});

test("cerdo: la más antigua con animales por vincular recibe la recepción; la completa se salta", async () => {
  const sede = (n, animales) => ({ id: n, preliquidacion_id: n < 100 ? 1 : 2, recepcion_id: 500 + n, animales, orden: n, estado: "enviada" });
  tablas.carnes_preliquidaciones = [
    cabecera({ id: 1, especie: "cerdo", animales: 8, liquidada_at: "2026-11-24T02:31:00.000Z" }),
    cabecera({ id: 2, especie: "cerdo", animales: 20, fecha_primer_ingreso: "2026-11-25" }),
  ];
  tablas.carnes_preliquidacion_sedes = [{ ...sede(1, 8), preliquidacion_id: 1 }];
  tablas.carnes_recepciones = [recepcion({ especie: "cerdo", fecha_ingreso: "2026-11-26", recibido_at: "2026-11-26T15:00:00.000Z" })];
  await Modelo.vincularRecepcion(101);
  assert.equal(rpcs[0].args.p_preliquidacion_id, 2, "la 1 ya no tiene animales por vincular");

  // Con cupo en la más antigua, esa es la elegida aunque haya otra más nueva (el caso de #24 frente a #32).
  rpcs = [];
  tablas.carnes_preliquidacion_sedes = [{ ...sede(1, 5), preliquidacion_id: 1 }];
  await Modelo.vincularRecepcion(101);
  assert.equal(rpcs[0].args.p_preliquidacion_id, 1);
});

test("cerdo: el barrido de pendientes no se detiene aunque el corte ya haya pasado", async () => {
  tablas.carnes_preliquidaciones = [cabecera({ especie: "cerdo", liquidada_at: "2026-11-24T02:31:00.000Z" })]; // corte pasado
  tablas.carnes_recepciones = [recepcion({ id: 201, especie: "cerdo", recibido_at: DESPUES })];
  const r = await Modelo.barrerPendientes(1, { ahora: AHORA, log: silencioso });
  assert.equal(r.revisadas, 1);
  assert.deepEqual(r.vinculadas, [{ recepcion_id: 201, resultado: "vinculada" }]);
  assert.equal("auto_instante" in rpcs[0].args.p_plan, false);
});

test("cerdo: leerPendientesDeVincular no filtra por ventana", async () => {
  tablas.carnes_preliquidaciones = [cabecera({ especie: "cerdo", liquidada_at: "2026-11-24T02:31:00.000Z" })];
  tablas.carnes_recepciones = [
    recepcion({ id: 911, especie: "cerdo", fecha_ingreso: "2026-11-24" }),
    recepcion({ id: 912, especie: "cerdo", fecha_ingreso: "2026-12-05" }),
    recepcion({ id: 913, especie: "cerdo", fecha_ingreso: "2026-11-22" }),
  ];
  const ids = (await Modelo.leerPendientesDeVincular(tablas.carnes_preliquidaciones[0])).map((r) => r.id);
  assert.deepEqual(ids, [911, 912]);
});
