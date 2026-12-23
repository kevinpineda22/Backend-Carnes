// Kits (sql/056): reglas puras de cantidades y códigos, y los validadores de alta/edición.
// Sin base ni red.
import test from "node:test";
import assert from "node:assert/strict";

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SERVICE_KEY = "clave-falsa-de-test";
process.env.DOTENV_CONFIG_PATH = "no-existe.env";

const {
  formatearKit,
  normalizarCodigoItem,
  parsearCantidad,
  parsearMoneda,
  validarCantidadBase,
  validarCostoInicial,
  validarCantidadRequerida,
} = await import("../src/shared/kits.js");
const { validators } = await import("../src/middleware/validators.js");

function validar(middleware, { body, params, query } = {}) {
  return new Promise((resolve) => {
    const req = { body, params, query };
    middleware(req, {}, (err) => resolve({ err, body: req.body, datos: req.datosValidados }));
  });
}

const COMPONENTE = { codigo_item: "15131", descripcion: "ASADURA KILO", unidad_medida: "KL", cantidad_base: "1", cantidad_requerida: "0,5" };
const KIT = {
  por: "ana@merkahorro.com",
  codigo_item: "0018045",
  descripcion: "COMBO AHORRADOR",
  componentes: [COMPONENTE, { ...COMPONENTE, codigo_item: "17053", unidad_medida: "und", cantidad_requerida: 1 }],
};

// ─── Puras ─────────────────────────────────────────────────────────────────

test("normalizarCodigoItem: sin ceros a la izquierda, recortado; los códigos con letras solo se recortan", () => {
  assert.equal(normalizarCodigoItem("0018045"), "18045");
  assert.equal(normalizarCodigoItem(" 17053 "), "17053");
  assert.equal(normalizarCodigoItem(15131), "15131");
  assert.equal(normalizarCodigoItem("A-01"), "A-01");
  assert.equal(normalizarCodigoItem("000"), "");
  assert.equal(normalizarCodigoItem(null), "");
});

test("parsearCantidad: coma o punto decimal; punto de miles solo si también hay coma", () => {
  assert.deepEqual(parsearCantidad("0,5"), { ok: true, valor: 0.5, decimales: 1 });
  assert.deepEqual(parsearCantidad("0.700000"), { ok: true, valor: 0.7, decimales: 1 });
  assert.equal(parsearCantidad("1.000,25").valor, 1000.25);
  assert.equal(parsearCantidad(2).valor, 2);
  assert.equal(parsearCantidad(".5").valor, 0.5);
  assert.equal(parsearCantidad("0,7").valor, 0.7);
  assert.equal(parsearCantidad("2.5").valor, 2.5);
  assert.equal(parsearCantidad("1.234.567,5").valor, 1234567.5);
  for (const malo of ["1,000.5", "1.0,5", "1.00,5", "1.000.5,2", "1,5.000", "1.000,5,1", "", " ", "abc", "1,2,3", "1e3", "-1", "0,5kg", null, undefined, NaN, {}]) {
    assert.equal(parsearCantidad(malo).ok, false, String(malo));
  }
});

test("cantidad con ambos separadores mal formados: mensaje en español que explica el formato", () => {
  const r = validarCantidadRequerida("1,000.5");
  assert.equal(r.ok, false);
  assert.match(r.mensaje, /punto para miles y coma para decimales/);
  assert.equal(validarCantidadRequerida("1.000,5").valor, 1000.5);
});

test("cantidad base: > 0, hasta 4 decimales", () => {
  assert.equal(validarCantidadBase("1,0000").ok, true);
  assert.equal(validarCantidadBase("2").valor, 2);
  assert.equal(validarCantidadBase("0.1234").ok, true);
  assert.equal(validarCantidadBase("0,12345").ok, false);
  assert.equal(validarCantidadBase("0").ok, false);
  assert.equal(validarCantidadBase("").ok, false);
  assert.equal(validarCantidadBase("100000000").ok, false);
});

test("cantidad requerida: > 0, hasta 6 decimales", () => {
  assert.equal(validarCantidadRequerida("0,500000").valor, 0.5);
  assert.equal(validarCantidadRequerida("0,1234567").ok, false);
  assert.match(validarCantidadRequerida("0,1234567").mensaje, /hasta 6 decimales/);
  assert.match(validarCantidadRequerida("abc").mensaje, /no es un número válido/);
  assert.match(validarCantidadRequerida("0").mensaje, /mayor que cero/);
});

test("formatearKit: componentes por orden, cantidades numéricas y total", () => {
  const k = formatearKit({
    id: 1, codigo_item: "18045", descripcion: "X", activo: true,
    componentes: [
      { id: 2, codigo_item: "B", unidad_medida: "UND", cantidad_base: "2.0000", cantidad_requerida: "1.000000", orden: 1 },
      { id: 1, codigo_item: "A", unidad_medida: "KL", cantidad_base: "1.0000", cantidad_requerida: "0.500000", orden: 0 },
    ],
  });
  assert.deepEqual(k.componentes.map((c) => c.codigo_item), ["A", "B"]);
  assert.equal(k.componentes[0].cantidad_requerida, 0.5);
  assert.equal(k.componentes[0].descripcion, null);
  assert.equal(k.total_componentes, 2);
  assert.equal(formatearKit(null), null);
});

// ─── Validador de alta/edición ─────────────────────────────────────────────

test("guardarKit: acepta el COMBO AHORRADOR, normaliza código, unidad y cantidades", async () => {
  const { err, body } = await validar(validators.guardarKit, { body: KIT });
  assert.equal(err, undefined);
  assert.equal(body.codigo_item, "18045");
  assert.equal(body.componentes[0].cantidad_requerida, 0.5);
  assert.equal(body.componentes[0].cantidad_base, 1);
  assert.equal(body.componentes[1].unidad_medida, "UND");
  assert.equal(body.activo, undefined);
});

test("guardarKit: base 2 con requerida 1 (chorizo del COMBO PICADA) se guarda tal cual", async () => {
  const { err, body } = await validar(validators.guardarKit, {
    body: { ...KIT, componentes: [{ ...COMPONENTE, codigo_item: 17053, unidad_medida: "UND", cantidad_base: "2,0000", cantidad_requerida: "1" }] },
  });
  assert.equal(err, undefined);
  assert.equal(body.componentes[0].cantidad_base, 2);
  assert.equal(body.componentes[0].cantidad_requerida, 1);
});

test("guardarKit: exige al menos un componente", async () => {
  for (const componentes of [[], undefined, "x"]) {
    const { err } = await validar(validators.guardarKit, { body: { ...KIT, componentes } });
    assert.equal(err?.statusCode, 400);
    assert.match(err.message, /al menos un componente|no son válidos/);
  }
});

test("guardarKit: rechaza ítems repetidos y un kit dentro de sí mismo", async () => {
  const repetido = await validar(validators.guardarKit, { body: { ...KIT, componentes: [COMPONENTE, { ...COMPONENTE, codigo_item: "015131" }] } });
  assert.equal(repetido.err?.statusCode, 400);
  assert.match(repetido.err.message, /repetido/);
  const circular = await validar(validators.guardarKit, { body: { ...KIT, componentes: [{ ...COMPONENTE, codigo_item: "18045" }] } });
  assert.equal(circular.err?.statusCode, 400);
  assert.match(circular.err.message, /contenerse a sí mismo/);
});

test("guardarKit: unidad solo KL o UND; cantidades inválidas o con demasiados decimales", async () => {
  const casos = [
    { unidad_medida: "LB" },
    { cantidad_base: "0" },
    { cantidad_base: "1,23456" },
    { cantidad_requerida: "-1" },
    { cantidad_requerida: "0,1234567" },
    { cantidad_requerida: "abc" },
    { cantidad_requerida: undefined },
    { codigo_item: "" },
    { descripcion: "x".repeat(161) },
  ];
  for (const cambio of casos) {
    const { err } = await validar(validators.guardarKit, { body: { ...KIT, componentes: [{ ...COMPONENTE, ...cambio }] } });
    assert.equal(err?.statusCode, 400, JSON.stringify(cambio));
  }
});

test("guardarKit: datos del kit obligatorios (correo, ítem, descripción)", async () => {
  for (const cambio of [{ codigo_item: "01A" }, { por: "no-es-correo" }, { codigo_item: "" }, { codigo_item: "000" }, { descripcion: "  " }, { activo: "si" }]) {
    const { err } = await validar(validators.guardarKit, { body: { ...KIT, ...cambio } });
    assert.equal(err?.statusCode, 400, JSON.stringify(cambio));
  }
});

test("guardarKit: un código con cero seguido de dígito (como el CHECK de SQL) se rechaza con mensaje claro", async () => {
  const kit = await validar(validators.guardarKit, { body: { ...KIT, codigo_item: "01A" } });
  assert.match(kit.err.message, /no puede empezar con cero seguido de un dígito/);
  const comp = await validar(validators.guardarKit, { body: { ...KIT, componentes: [{ ...COMPONENTE, codigo_item: "09X" }] } });
  assert.equal(comp.err?.statusCode, 400);
  assert.equal((await validar(validators.guardarKit, { body: { ...KIT, codigo_item: "A01" } })).err, undefined);
});

test("guardarKit: la descripción del componente es opcional y vacía queda en null", async () => {
  const { err, body } = await validar(validators.guardarKit, {
    body: { ...KIT, componentes: [{ ...COMPONENTE, descripcion: "" }, { ...COMPONENTE, codigo_item: "9", descripcion: null }] },
  });
  assert.equal(err, undefined);
  assert.equal(body.componentes[0].descripcion, null);
  assert.equal(body.componentes[1].descripcion, null);
});

test("cambiarActivoKit, listarKits e itemKitParams", async () => {
  assert.equal((await validar(validators.cambiarActivoKit, { body: { por: "a@b.co", activo: false } })).err, undefined);
  assert.equal((await validar(validators.cambiarActivoKit, { body: { por: "a@b.co" } })).err?.statusCode, 400);
  assert.equal((await validar(validators.listarKits, { query: { activo: "1" } })).err, undefined);
  assert.equal((await validar(validators.listarKits, { query: { activo: "si" } })).err?.statusCode, 400);
  const r = await validar(validators.itemKitParams, { params: { codigo: "0015131" } });
  assert.equal(r.datos.codigo, "15131");
  assert.equal((await validar(validators.itemKitParams, { params: { codigo: "a b" } })).err?.statusCode, 400);
});

// ─── Costo inicial (sql/057) ───────────────────────────────────────────────

test("parsearMoneda: formato colombiano (punto de miles, coma decimal), con o sin símbolo", () => {
  assert.equal(parsearMoneda("70000").valor, 70000);
  assert.equal(parsearMoneda("70.000").valor, 70000);
  assert.equal(parsearMoneda("$ 70.000").valor, 70000);
  assert.equal(parsearMoneda("1.250.000").valor, 1250000);
  assert.equal(parsearMoneda("70.000,50").valor, 70000.5);
  assert.equal(parsearMoneda("70,5").valor, 70.5);
  assert.equal(parsearMoneda("70.5").valor, 70.5);
  assert.equal(parsearMoneda(65000).valor, 65000);
  for (const malo of ["1,000.5", "abc", "", "-1", "1e3", "1,2,3", null, undefined, NaN, {}]) {
    assert.equal(parsearMoneda(malo).ok, false, String(malo));
  }
});

test("validarCostoInicial: opcional; con valor > 0, hasta 2 decimales y dentro de NUMERIC(14,2)", () => {
  for (const vacio of [null, undefined, "", "  "]) {
    assert.deepEqual(validarCostoInicial(vacio), { ok: true, valor: null });
  }
  assert.deepEqual(validarCostoInicial("70.000"), { ok: true, valor: 70000 });
  assert.equal(validarCostoInicial("65000,25").valor, 65000.25);
  assert.match(validarCostoInicial("0").mensaje, /mayor que cero/);
  assert.match(validarCostoInicial("1,234").mensaje, /hasta 2 decimales/);
  assert.match(validarCostoInicial("1,000.5").mensaje, /punto para miles y coma para decimales/);
  assert.match(validarCostoInicial("abc").mensaje, /no es un valor válido/);
  assert.match(validarCostoInicial("1.000.000.000.000").mensaje, /demasiado grande/);
});

test("guardarKit: costo_inicial opcional (ausente = no se toca), acepta formato colombiano y null lo borra", async () => {
  const sin = await validar(validators.guardarKit, { body: KIT });
  assert.equal(sin.err, undefined);
  assert.equal("costo_inicial" in sin.body, false);

  const con = await validar(validators.guardarKit, { body: { ...KIT, costo_inicial: "70.000" } });
  assert.equal(con.err, undefined);
  assert.equal(con.body.costo_inicial, 70000);

  const numero = await validar(validators.guardarKit, { body: { ...KIT, costo_inicial: 65000 } });
  assert.equal(numero.body.costo_inicial, 65000);

  for (const borrar of [null, ""]) {
    const r = await validar(validators.guardarKit, { body: { ...KIT, costo_inicial: borrar } });
    assert.equal(r.err, undefined);
    assert.equal(r.body.costo_inicial, null);
  }
});

test("guardarKit: costo_inicial inválido se rechaza con 400 y mensaje claro", async () => {
  for (const malo of ["0", "-5", "abc", "1,000.5", "10,123", "1.000.000.000.000"]) {
    const { err } = await validar(validators.guardarKit, { body: { ...KIT, costo_inicial: malo } });
    assert.equal(err?.statusCode, 400, malo);
    assert.match(err.message, /costo inicial/i, malo);
  }
});

test("formatearKit: costo_inicial siempre número o null", () => {
  assert.equal(formatearKit({ id: 1, componentes: [], costo_inicial: "70000.00" }).costo_inicial, 70000);
  assert.equal(formatearKit({ id: 1, componentes: [], costo_inicial: null }).costo_inicial, null);
  assert.equal(formatearKit({ id: 1, componentes: [] }).costo_inicial, null);
});

test("parsearMoneda: un número JS va tal cual (sin heurística de miles) y '0.500' es decimal, no miles", () => {
  assert.equal(parsearMoneda(12.345).valor, 12.345);
  assert.equal(parsearMoneda(12.345).decimales, 3);
  assert.equal(parsearMoneda(70000).valor, 70000);
  assert.equal(parsearMoneda(1e-7).ok, false);
  assert.equal(parsearMoneda("70.000").valor, 70000);
  assert.equal(parsearMoneda("0.500").valor, 0.5);
  assert.equal(parsearMoneda("0,5").valor, 0.5);
  assert.equal(parsearMoneda("0.5").valor, 0.5);
  assert.equal(parsearMoneda("$ 70.000,50").valor, 70000.5);
  assert.equal(parsearMoneda("0.500,5").ok, false);
  assert.match(validarCostoInicial(12.345).mensaje, /hasta 2 decimales/);
});
