// Bonificación de chorizos: payload del CEI motivo 04, idempotencia, QR, SIESA apagado,
// timeouts y validación. Base, SIESA y correo FALSOS (se inyectan): nada toca la red.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SERVICE_KEY = "clave-falsa-de-test";
process.env.DOTENV_CONFIG_PATH = "no-existe.env";

const { construirPayloadBonificacion, bloqueosBonificacion, formatDecimal, padItem } = await import(
  "../src/shared/bonificacion.js"
);
const { errorBonificacionPendiente } = await import("../src/models/Bonificacion.model.js");
const { registrarBonificacion } = await import("../src/services/bonificacion.service.js");
const { validators } = await import("../src/middleware/validators.js");
const { documentoTransformaciones } = await import("../src/config/siesa.js");
const { ENVIANDO_ABANDONADO_MS } = await import("../src/config/bonificacion.js");

const SEDE = { id: 3, nombre: "Girardota Parque", codigo_co: "05", bodega_siesa: "00501", activo: true };
const CLAVE = "11111111-2222-3333-4444-555555555555";
const ENTRADA = { qr_token: "token-de-la-sede-1234", cantidad: 12, recibido_por: "ana@merkahorro.com", idempotency_key: CLAVE };

// ─── Doble de la base y de SIESA ───
let filas;
let envios;
let avisos;
let siesa; // lo que devolverá el conector falso
let activo;
let configurado;
let qr;

function deps() {
  return {
    verificarQr: async () => qr,
    leerSede: async () => SEDE,
    insertar: async (f) => {
      const previa = filas.find((x) => x.idempotency_key === f.idempotency_key);
      if (previa) return { fila: previa, creada: false };
      const fila = { id: filas.length + 1, referencia: null, error: null, ...f };
      filas.push(fila);
      return { fila, creada: true };
    },
    reclamar: async (id, desde) => {
      const f = filas.find((x) => x.id === id);
      if (!f || !desde.includes(f.estado)) return null;
      f.estado = "enviando";
      f.error = null;
      return f;
    },
    leerPorClave: async (clave) => filas.find((x) => x.idempotency_key === clave) ?? null,
    finalizar: async (id, cambios) => Object.assign(filas.find((x) => x.id === id), cambios),
    enviar: async (payload, opciones) => {
      envios.push({ payload, opciones });
      if (siesa instanceof Error) throw siesa;
      return siesa;
    },
    siesaActivo: () => activo,
    siesaConfigurado: () => configurado,
    avisarFallo: async (fila) => avisos.push(fila.estado),
    segundoPlano: async () => false,
    ahora: () => new Date("2026-12-02T03:30:00Z"), // 22:30 del 1 de diciembre en Bogotá
    log: { error() {}, warn() {} },
  };
}

beforeEach(() => {
  filas = [];
  envios = [];
  avisos = [];
  siesa = { ok: true, status: 200, respuesta: { codigo: 0 }, error: null };
  activo = true;
  configurado = true;
  qr = { estado: "ok", sede: SEDE };
  delete process.env.BONIFICACION_COSTO_UNITARIO;
});

// ─── Payload ───

test("payload: forma exacta del CEI motivo 04 con ítem a 7 dígitos, bodega y C.O. de la sede", () => {
  const payload = construirPayloadBonificacion({
    fecha: "2026-12-01",
    codigoCo: "05",
    bodega: "00501",
    cantidad: 12,
    costoUnitario: 6500,
    item: "17053",
    motivo: "04",
    um: "UND",
    documento: documentoTransformaciones(),
    referencia: "BON7",
  });
  assert.deepEqual(payload, {
    Documentos: [
      {
        TIPO_DTO: "CEI",
        "FECHA_DOCUMENTO=8 (AAAAMMDD)": "20261201",
        CLASE_DTO: "61",
        NOTA: "Bonificacion chorizos 2026-12-01 BON7 - 12 und",
        CONCEPTO: "601",
      },
    ],
    Movimientos: [
      {
        TIPO_DTO: "CEI",
        CONSECUTIVO: "0",
        NRO_REGISTRO: "1",
        BODEGA: "00501",
        CONCEPTO: "601",
        MOTIVO: "04",
        CENTRO_OPERA_MOVIMIENTO: "005",
        UNIDAD_MEDIDA: "UND",
        CANTIDAD: "000000000000012.0000",
        ITEM: "0017053",
        UNIDAD_NEGOCIO: "003",
        COSTO_PROMEDIO_UNITARIO: "000000000006500.0000",
      },
    ],
  });
});

test("formatDecimal y padItem copian los de siesa-pos-sync", () => {
  assert.equal(formatDecimal(6500), "000000000006500.0000");
  assert.equal(formatDecimal(null), "000000000000000.0000");
  assert.equal(padItem(" 17053 "), "0017053");
});

test("el conector por defecto es el 259946 y se puede cambiar por entorno", () => {
  assert.equal(documentoTransformaciones().idDocumento, "259946");
  assert.equal(documentoTransformaciones().nombreDocumento, "TRANSFORMACIONES_CARNES_DEV");
  process.env.BONIFICACION_ID_DOCUMENTO = "111";
  try {
    assert.equal(documentoTransformaciones().idDocumento, "111");
  } finally {
    delete process.env.BONIFICACION_ID_DOCUMENTO;
  }
});

test("bloqueos: sede sin bodega o sin C.O. no se manda", () => {
  assert.deepEqual(bloqueosBonificacion({ sede: SEDE, cantidad: 3 }), []);
  assert.match(bloqueosBonificacion({ sede: { ...SEDE, bodega_siesa: null }, cantidad: 3 })[0], /bodega/);
  assert.match(bloqueosBonificacion({ sede: { ...SEDE, codigo_co: "" }, cantidad: 3 })[0], /centro de operación/);
});

// ─── Servicio ───

test("ok: manda el CEI con motivo 04, costo 6500, bodega/C.O. de la sede y fecha de Bogotá", async () => {
  const r = await registrarBonificacion(ENTRADA, deps());
  assert.equal(r.estado, "ok");
  assert.equal(r.referencia, "BON1");
  assert.equal(r.bonificacion_id, 1);
  assert.deepEqual(r.sede, { id: 3, nombre: "Girardota Parque" });
  assert.equal(envios.length, 1);
  const mov = envios[0].payload.Movimientos[0];
  assert.equal(mov.MOTIVO, "04");
  assert.equal(mov.ITEM, "0017053");
  assert.equal(mov.BODEGA, "00501");
  assert.equal(mov.CENTRO_OPERA_MOVIMIENTO, "005");
  assert.equal(mov.CANTIDAD, "000000000000012.0000");
  assert.equal(mov.COSTO_PROMEDIO_UNITARIO, "000000000006500.0000");
  assert.equal(envios[0].payload.Documentos[0]["FECHA_DOCUMENTO=8 (AAAAMMDD)"], "20261201");
  assert.equal(envios[0].opciones.documento.idDocumento, "259946");
  assert.ok(envios[0].opciones.timeoutMs <= 45_000);
  assert.equal(filas[0].fecha_documento, "2026-12-01");
  assert.deepEqual(avisos, []);
});

test("el costo se puede cambiar por BONIFICACION_COSTO_UNITARIO", async () => {
  process.env.BONIFICACION_COSTO_UNITARIO = "7000";
  await registrarBonificacion(ENTRADA, deps());
  assert.equal(envios[0].payload.Movimientos[0].COSTO_PROMEDIO_UNITARIO, "000000000007000.0000");
});

test("idempotencia: la misma clave nunca crea un segundo CEI", async () => {
  const a = await registrarBonificacion(ENTRADA, deps());
  const b = await registrarBonificacion(ENTRADA, deps());
  assert.equal(envios.length, 1);
  assert.equal(filas.length, 1);
  assert.equal(b.estado, "ok");
  assert.equal(b.bonificacion_id, a.bonificacion_id);
  assert.equal(b.repetido, true);
});

test("la misma clave con otra cantidad es un conflicto, no un reintento", async () => {
  await registrarBonificacion(ENTRADA, deps());
  await assert.rejects(
    registrarBonificacion({ ...ENTRADA, cantidad: 99 }, deps()),
    (e) => e.statusCode === 409 && e.codigo === "CLAVE_REUTILIZADA",
  );
  assert.equal(envios.length, 1);
});

test("timeout / respuesta incierta: sin_confirmar, avisa y NO se reintenta con la misma clave", async () => {
  siesa = { ok: false, incierto: true, status: null, respuesta: null, error: "SIESA no respondió en 40 s." };
  const a = await registrarBonificacion(ENTRADA, deps());
  assert.equal(a.estado, "sin_confirmar");
  assert.match(a.error, /SIESA/);
  assert.deepEqual(avisos, ["sin_confirmar"]);

  siesa = { ok: true, status: 200, respuesta: {}, error: null };
  const b = await registrarBonificacion(ENTRADA, deps());
  assert.equal(b.estado, "sin_confirmar");
  assert.equal(envios.length, 1, "no se vuelve a mandar nada");
});

test("una excepción al enviar se trata como incierta (sin_confirmar)", async () => {
  siesa = new Error("boom");
  const r = await registrarBonificacion(ENTRADA, deps());
  assert.equal(r.estado, "sin_confirmar");
});

test("salió a SIESA pero no se pudo guardar el resultado: sin_confirmar y se avisa al admin", async () => {
  const d = { ...deps(), finalizar: async () => { throw new Error("db caída"); } };
  const r = await registrarBonificacion(ENTRADA, d);
  assert.equal(r.estado, "sin_confirmar");
  assert.equal(envios.length, 1);
  assert.deepEqual(avisos, ["sin_confirmar"]);
});

test("el aviso al admin no bloquea la respuesta ni la rompe si falla", async () => {
  let liberar;
  const colgado = new Promise((res) => { liberar = res; });
  let tarea;
  const d = {
    ...deps(),
    avisarFallo: () => colgado,
    segundoPlano: async (crear) => { tarea = crear(); return true; },
  };
  siesa = { ok: false, incierto: true, status: null, respuesta: null, error: "timeout" };
  const r = await registrarBonificacion(ENTRADA, d); // no se cuelga esperando el correo
  assert.equal(r.estado, "sin_confirmar");
  liberar();
  await tarea;

  const roto = { ...deps(), avisarFallo: async () => { throw new Error("smtp"); }, segundoPlano: async () => false };
  const r2 = await registrarBonificacion({ ...ENTRADA, idempotency_key: "otra-clave-distinta" }, roto);
  assert.equal(r2.estado, "sin_confirmar");
});

test("un enviando se considera abandonado a los 15 minutos (maxDuration 300 s + margen)", () => {
  assert.equal(ENVIANDO_ABANDONADO_MS, 15 * 60 * 1000);
  assert.ok(ENVIANDO_ABANDONADO_MS > 300_000);
});

test("rechazo claro de SIESA: error, y la misma clave SÍ puede volver a intentar", async () => {
  siesa = { ok: false, incierto: false, status: 400, respuesta: {}, error: "SIESA respondió 400: Item inexistente" };
  const a = await registrarBonificacion(ENTRADA, deps());
  assert.equal(a.estado, "error");
  assert.match(a.error, /Item inexistente/);
  assert.deepEqual(avisos, ["error"]);

  siesa = { ok: true, status: 200, respuesta: { codigo: 0 }, error: null };
  const b = await registrarBonificacion(ENTRADA, deps());
  assert.equal(b.estado, "ok");
  assert.equal(b.bonificacion_id, a.bonificacion_id);
  assert.equal(envios.length, 2);
  assert.equal(filas.length, 1);
});

test("QR desconocido o de sede inactiva: 409 con la verificación y sin registrar nada", async () => {
  for (const estado of ["desconocido", "sede_inactiva"]) {
    qr = { estado, sede: estado === "sede_inactiva" ? { ...SEDE, activo: false } : null };
    await assert.rejects(
      registrarBonificacion(ENTRADA, deps()),
      (e) => e.statusCode === 409 && e.codigo === "QR_NO_VALIDO" && e.verificacion.estado === estado,
    );
  }
  assert.equal(filas.length, 0);
  assert.equal(envios.length, 0);
});

test("sede sin bodega: 409 y no se registra", async () => {
  const d = { ...deps(), leerSede: async () => ({ ...SEDE, bodega_siesa: null }) };
  await assert.rejects(
    registrarBonificacion(ENTRADA, d),
    (e) => e.statusCode === 409 && e.codigo === "SEDE_SIN_CONFIGURAR",
  );
  assert.equal(filas.length, 0);
});

test("SIESA apagado: queda registrada como apagado, no se manda y se dice claro", async () => {
  activo = false;
  const r = await registrarBonificacion(ENTRADA, deps());
  assert.equal(r.estado, "apagado");
  assert.match(r.mensaje, /apagado/i);
  assert.match(r.mensaje, /NO se mandó/);
  assert.equal(envios.length, 0);
  assert.equal(filas.length, 1);
});

test("SIESA sin credenciales: error seguro, no sale nada", async () => {
  configurado = false;
  const r = await registrarBonificacion(ENTRADA, deps());
  assert.equal(r.estado, "error");
  assert.equal(envios.length, 0);
});

test("cantidad fuera de rango o no entera se rechaza en el servicio", async () => {
  for (const cantidad of [0, -1, 501, 2.5, NaN]) {
    await assert.rejects(registrarBonificacion({ ...ENTRADA, cantidad }, deps()), (e) => e.statusCode === 400);
  }
  assert.equal(filas.length, 0);
});

// ─── Validación de entrada ───

function validar(middleware, body) {
  return new Promise((resolve) => {
    const req = { body };
    middleware(req, {}, (err) => resolve({ err, body: req.body }));
  });
}

test("validador: acepta un envío bien formado y convierte la cantidad", async () => {
  const { err, body } = await validar(validators.crearBonificacion, { ...ENTRADA, cantidad: "12" });
  assert.equal(err, undefined);
  assert.equal(body.cantidad, 12);
});

test("validador: cantidad 1..500 entera, QR y clave obligatorios", async () => {
  for (const cantidad of [0, 501, "2.5", "", "abc", null]) {
    const { err } = await validar(validators.crearBonificacion, { ...ENTRADA, cantidad });
    assert.equal(err?.statusCode, 400, `cantidad ${JSON.stringify(cantidad)}`);
  }
  assert.equal((await validar(validators.crearBonificacion, { ...ENTRADA, qr_token: "" })).err?.statusCode, 400);
  const { idempotency_key: _k, ...sinClave } = ENTRADA;
  assert.equal((await validar(validators.crearBonificacion, sinClave)).err?.statusCode, 400);
  assert.equal((await validar(validators.crearBonificacion, { ...ENTRADA, idempotency_key: "corta" })).err?.statusCode, 400);
});

test("validador de resolución: solo ok o no_llego", async () => {
  assert.equal((await validar(validators.resolverBonificacion, { resultado: "ok" })).err, undefined);
  assert.equal((await validar(validators.resolverBonificacion, { resultado: "no_llego" })).err, undefined);
  assert.equal((await validar(validators.resolverBonificacion, { resultado: "error" })).err?.statusCode, 400);
});

test("validador verificar-qr: exige un QR completo", async () => {
  assert.equal((await validar(validators.verificarQrBonificacion, { qr_token: "corto" })).err?.statusCode, 400);
  assert.equal((await validar(validators.verificarQrBonificacion, { qr_token: "token-de-la-sede-1234" })).err, undefined);
});

test("pendiente: una clave nueva con otra bonificación pendiente en la sede se rechaza con 409 BONIFICACION_PENDIENTE", async () => {
  const d = deps();
  d.insertar = async () => {
    throw errorBonificacionPendiente();
  };
  await assert.rejects(
    registrarBonificacion({ ...ENTRADA, idempotency_key: "otra-clave" }, d),
    (e) => e.statusCode === 409 && e.codigo === "BONIFICACION_PENDIENTE" && /pendiente de confirmar en SIESA/.test(e.message),
  );
  assert.equal(envios.length, 0);
});

test("la petición que pierde la carrera por la misma clave devuelve enviando, no el estado viejo", async () => {
  siesa = { ok: false, incierto: false, status: 400, respuesta: {}, error: "SIESA respondió 400" };
  await registrarBonificacion(ENTRADA, deps());
  assert.equal(filas[0].estado, "error");
  const d = deps();
  d.reclamar = async () => {
    filas[0].estado = "enviando"; // la otra petición ganó
    return null;
  };
  const r = await registrarBonificacion(ENTRADA, d);
  assert.equal(r.estado, "enviando");
  assert.equal(r.repetido, true);
  assert.equal(envios.length, 1);
});
