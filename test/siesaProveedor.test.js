import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  TIPO_ENVIO_PROVEEDOR,
  armarEntradaProveedor,
  armarNotaCreditoProveedor,
  referenciaProveedor,
  referenciaNotaCreditoProveedor,
  referenciasProveedor,
  consecutivoEntradaProveedor,
  consecutivoNotaCreditoProveedor,
} from "../src/shared/siesaProveedor.js";
import { decimal, notasDocumento, siesaParaRecibidor } from "../src/shared/siesaEntrada.js";
import {
  DOCUMENTO_CARNES,
  DOCUMENTO_NOTA_CREDITO_PROVEEDOR,
  bloqueoNotaCreditoProveedor,
  faltantesSiesa,
} from "../src/config/siesa.js";

/** Config de la CEA, como la de Talleres (el tercero NO sale de acá: es el proveedor). */
const CONFIG = { ...DOCUMENTO_CARNES };

/** Una nota crédito con el conector ya configurado (valores de ejemplo, el real no existe). */
const CONFIG_NC = {
  ...DOCUMENTO_NOTA_CREDITO_PROVEEDOR,
  idDocumento: "999999",
  nombreDocumento: "NOTA_CREDITO_PROVEEDOR_PRUEBA",
  tipoDocto: "NCP",
};

const RECEPCION = {
  id: 12,
  proveedor_nit: "900123456",
  proveedor_sucursal: "001",
  proveedor_razon_social: "NUTRESA S.A.S.",
  factura: "FE-00123",
  factura_siesa: null,
  bodega_siesa: "B07",
  codigo_co: "07",
  fecha_recepcion: "2026-09-30",
  sede_id: 9,
  sede: { id: 9, nombre: "Lopez" },
};

/** Renglón válido de KL: 100 kg a $20.000 el kilo, con 10 kg devueltos. */
const KILOS = {
  id: 1,
  codigo_item: "15167",
  descripcion_item: "CARNE PARA MOLER",
  unidad: "KL",
  equivalencia: "Molida",
  cantidad: 100,
  valor_unitario: 20000,
  valor_total: 2000000,
  valor_fuente: "unitario",
  cantidad_devuelta: 10,
  motivo_devolucion: "Mal estado",
};

/** Renglón válido de UND: 12 unidades a $5.500. */
const UNIDADES = {
  id: 2,
  codigo_item: "20412",
  descripcion_item: "CHORIZO X UND",
  unidad: "UND",
  equivalencia: "Chorizo",
  cantidad: 12,
  valor_unitario: 5500,
  valor_total: 66000,
  valor_fuente: "unitario",
  cantidad_devuelta: 0,
};

const armar = (over = {}) =>
  armarEntradaProveedor({
    recepcion: RECEPCION,
    items: [KILOS, UNIDADES],
    config: CONFIG,
    ...over,
  });

const armarNC = (over = {}) =>
  armarNotaCreditoProveedor({
    recepcion: RECEPCION,
    items: [KILOS, UNIDADES],
    config: CONFIG_NC,
    ...over,
  });

// ─── Referencias y consecutivos ─────────────────────────────────────────────

test("tipos de envío: caben en la columna tipo (VARCHAR(20)) y son los de sql/023", () => {
  assert.equal(TIPO_ENVIO_PROVEEDOR.ENTRADA, "entrada_proveedor");
  assert.equal(TIPO_ENVIO_PROVEEDOR.NOTA_CREDITO, "nc_proveedor");
  const sql = readFileSync(new URL("../sql/023_siesa_proveedor.sql", import.meta.url), "utf8");
  for (const tipo of Object.values(TIPO_ENVIO_PROVEEDOR)) {
    assert.ok(tipo.length <= 20, `${tipo} no cabe en VARCHAR(20)`);
    assert.ok(sql.includes(`'${tipo}'`), `sql/023 no conoce ${tipo}`);
  }
  // Los de siempre se conservan en el CHECK nuevo.
  for (const tipo of ["inicial", "oficial", "ajuste_visceras", "ajuste_faltante"]) {
    assert.ok(sql.includes(`'${tipo}'`), `sql/023 perdió ${tipo}`);
  }
});

test("referenciasProveedor: entrada siempre; nota crédito solo con devolución", () => {
  assert.deepEqual(referenciasProveedor(77), { entrada: "TC PRV R77", nota_credito: null });
  assert.deepEqual(referenciasProveedor(77, { conDevolucion: true }), {
    entrada: "TC PRV R77",
    nota_credito: "TC PRV N77",
  });
  assert.equal(referenciasProveedor(12345, { conDevolucion: true }).nota_credito, "TCPN12345");
});

test("siesaParaRecibidor: sin referencia no inventa ninguna (talleres ya no manda inicial)", () => {
  for (const siesa of [{ estado: "apagado" }, { estado: "error", error: "boom" }, undefined]) {
    assert.deepEqual(siesaParaRecibidor(siesa, 162), {
      estado: "omitida",
      referencia: null,
      error: null,
      novedad: null,
    });
  }
});

test("siesaParaRecibidor: una inicial vieja ya vigente conserva su referencia", () => {
  assert.deepEqual(siesaParaRecibidor({ estado: "ok", referencia: "R23I", novedad: "x" }, 23), {
    estado: "ok",
    referencia: "R23I",
    error: null,
    novedad: "x",
  });
});

test("siesaParaRecibidor: con la inicial omitida no inventa referencia y reenvía el mensaje", () => {
  assert.deepEqual(siesaParaRecibidor({ estado: "omitida", tipo: "inicial", mensaje: "sin inicial" }, 23), {
    estado: "omitida",
    referencia: null,
    error: null,
    novedad: "sin inicial",
  });
  assert.equal(siesaParaRecibidor({ estado: "omitida" }, 23).referencia, null);
});

test("referenciaProveedor / referenciaNotaCreditoProveedor: legibles y de hasta 12 caracteres", () => {
  assert.equal(referenciaProveedor(12), "TC PRV R12");
  assert.equal(referenciaNotaCreditoProveedor(12), "TC PRV N12");
  assert.equal(referenciaProveedor(9999), "TC PRV R9999");
  assert.equal(referenciaNotaCreditoProveedor(9999), "TC PRV N9999");
});

test("referencias: pasada la #9999 se compactan sin comerse dígitos", () => {
  assert.equal(referenciaProveedor(12345), "TCPR12345");
  assert.equal(referenciaNotaCreditoProveedor(12345), "TCPN12345");
  assert.notEqual(referenciaProveedor(12345), referenciaProveedor(12346));
  assert.ok(referenciaProveedor(999999999999).length <= 12);
  assert.ok(referenciaNotaCreditoProveedor(999999999999).length <= 12);
});

test("consecutivos: id × 10 + 4 (entrada) y + 6 (nota crédito), distintos entre sí", () => {
  assert.equal(consecutivoEntradaProveedor(12), 124);
  assert.equal(consecutivoNotaCreditoProveedor(12), 126);
  assert.notEqual(consecutivoEntradaProveedor(12), consecutivoNotaCreditoProveedor(12));
  // Cabe en 8 dígitos hasta la recepción #99.999.999.
  assert.ok(String(consecutivoNotaCreditoProveedor(99999999)).length <= 9);
});

// ─── La entrada: payload ────────────────────────────────────────────────────

test("entrada: payload completo de una recepción de dos renglones (KL y UND)", () => {
  const { payload, resumen, bloqueos } = armar();
  assert.deepEqual(bloqueos, []);

  assert.deepEqual(payload, {
    Documentos: [
      {
        TIPO_DOCTO: "CEA",
        CONSECUTIVO_DOCTO: "124",
        FECHA: "20260930",
        NIT: "900123456",
        SUCURSAL: "001",
        PENDIENTE: "FE-00123",
        NOTAS: "TC PRV R12 - RECIBO PROVEEDOR FACT FE-00123 Lopez - NUTRESA S.A.S.",
      },
    ],
    Movimientos: [
      {
        TIPO_DOCTO: "CEA",
        NRO_DOCTO: "124",
        NRO_REGISTRO: "1",
        BODEGA: "B07",
        CO_MOVIMIENTO: "007",
        UNIDAD_MEDIDA: "KL",
        CANTIDAD: "100.000",
        VALOR_BRUTO: "2000000",
        ITEM: "15167",
        UNIDAD_NEGOCIO: "003",
      },
      {
        TIPO_DOCTO: "CEA",
        NRO_DOCTO: "124",
        NRO_REGISTRO: "2",
        BODEGA: "B07",
        CO_MOVIMIENTO: "007",
        UNIDAD_MEDIDA: "UND",
        CANTIDAD: "12.00",
        VALOR_BRUTO: "66000",
        ITEM: "20412",
        UNIDAD_NEGOCIO: "003",
      },
    ],
  });

  assert.deepEqual(resumen, {
    tipo: "entrada_proveedor",
    referencia: "TC PRV R12",
    pendiente: "FE-00123",
    renglones: 2,
    totalKilos: 100,
    totalUnidades: 12,
    totalValor: 2066000,
    sede: "Lopez",
    fecha: "2026-09-30",
  });
});

test("entrada: la clave Descuentos NO viaja, ni vacía", () => {
  const { payload } = armar();
  assert.equal("Descuentos" in payload, false);
  assert.deepEqual(Object.keys(payload).sort(), ["Documentos", "Movimientos"]);
});

test("entrada: el tercero es el proveedor (NIT recortado), no el frigorífico de Talleres", () => {
  const { payload } = armar({
    recepcion: { ...RECEPCION, proveedor_nit: " 900123456 ", proveedor_sucursal: "002" },
  });
  assert.equal(payload.Documentos[0].NIT, "900123456");
  assert.equal(payload.Documentos[0].SUCURSAL, "002");
  assert.notEqual(payload.Documentos[0].NIT, DOCUMENTO_CARNES.nit);
});

test("entrada: lleva la cantidad y el valor FACTURADOS completos aunque haya devolución", () => {
  const { payload } = armar();
  const kilos = payload.Movimientos[0];
  // 100 facturados, 10 devueltos: la entrada dice 100.
  assert.equal(kilos.CANTIDAD, "100.000");
  assert.equal(kilos.VALOR_BRUTO, "2000000");
});

test("entrada: solo viajan los renglones con cantidad > 0, numerados de corrido", () => {
  const cero = { ...UNIDADES, id: 3, codigo_item: "99999", cantidad: 0, valor_unitario: null, valor_total: null, valor_fuente: null };
  const { payload, resumen, bloqueos } = armar({ items: [cero, KILOS, UNIDADES] });
  assert.deepEqual(bloqueos, []);
  assert.deepEqual(payload.Movimientos.map((m) => [m.NRO_REGISTRO, m.ITEM]), [
    ["1", "15167"],
    ["2", "20412"],
  ]);
  assert.equal(resumen.renglones, 2);
});

test("entrada: un renglón sin equivalencia se manda con su Item como cualquier otro", () => {
  const sinEquivalencia = { ...KILOS, equivalencia: "" };
  const { payload, bloqueos } = armar({ items: [sinEquivalencia] });
  assert.deepEqual(bloqueos, []);
  assert.equal(payload.Movimientos.length, 1);
  assert.equal(payload.Movimientos[0].ITEM, "15167");
  assert.equal(payload.Movimientos[0].VALOR_BRUTO, "2000000");
});

test("entrada: la fecha es la de la recepción (AAAAMMDD) y el CO va en 3 caracteres", () => {
  const { payload } = armar({ recepcion: { ...RECEPCION, fecha_recepcion: "2026-10-01", codigo_co: "1" } });
  assert.equal(payload.Documentos[0].FECHA, "20261001");
  assert.equal(payload.Movimientos[0].CO_MOVIMIENTO, "001");
});

// ─── La entrada: cantidades y unidades ──────────────────────────────────────

test("entrada: UND con 2 decimales y KL con 3, tal como se guardaron", () => {
  const kilos = { ...KILOS, cantidad: 10.5, valor_unitario: 20000, valor_total: 210000, cantidad_devuelta: 0, motivo_devolucion: null };
  const und = { ...UNIDADES, cantidad: 2.66, valor_unitario: 5500, valor_total: 14630 };
  const { payload, bloqueos } = armar({ items: [kilos, und] });
  assert.deepEqual(bloqueos, []);
  assert.equal(payload.Movimientos[0].CANTIDAD, "10.500");
  assert.equal(payload.Movimientos[1].CANTIDAD, "2.66");
});

test("entrada: una UND con 3 decimales (sin ajustar al guardar) bloquea, no se manda a SIESA distinta de lo cobrado", () => {
  const und = { ...UNIDADES, cantidad: 2.667, valor_unitario: 5500, valor_total: 14669 };
  const { bloqueos } = armar({ items: [und] });
  assert.ok(bloqueos.some((b) => /decimales/i.test(b)), bloqueos.join(" | "));
});

test("entrada: KG se normaliza a KL en UNIDAD_MEDIDA", () => {
  const kg = { ...KILOS, unidad: "kg", cantidad_devuelta: 0, motivo_devolucion: null };
  const { payload, bloqueos } = armar({ items: [kg] });
  assert.deepEqual(bloqueos, []);
  assert.equal(payload.Movimientos[0].UNIDAD_MEDIDA, "KL");
});

test("entrada: una unidad fuera de KL/UND bloquea", () => {
  const libras = { ...KILOS, unidad: "LB", cantidad_devuelta: 0, motivo_devolucion: null };
  const { bloqueos } = armar({ items: [libras] });
  assert.ok(bloqueos.some((b) => b.includes("LB") && /unidad/i.test(b)), bloqueos.join(" | "));
  // Nombra el renglón.
  assert.ok(bloqueos.some((b) => b.includes("Molida")));
});

test("entrada: el valor sale en pesos enteros aunque la config no traiga decimalesValor", () => {
  const { payload } = armar({ config: { tipoDocto: "CEA", unidadNegocio: "003" } });
  assert.equal(payload.Movimientos[0].VALOR_BRUTO, "2000000");
});

// ─── La entrada: la factura en PENDIENTE ────────────────────────────────────

test("entrada: una factura de 12 caracteres cabe en PENDIENTE", () => {
  const { payload, bloqueos } = armar({ recepcion: { ...RECEPCION, factura: "FE-123456789" } });
  assert.equal("FE-123456789".length, 12);
  assert.deepEqual(bloqueos, []);
  assert.equal(payload.Documentos[0].PENDIENTE, "FE-123456789");
});

test("entrada: una factura de 13 caracteres BLOQUEA y no se recorta", () => {
  const factura = "FE-1234567890";
  assert.equal(factura.length, 13);
  const { payload, bloqueos } = armar({ recepcion: { ...RECEPCION, factura } });
  const bloqueo = bloqueos.find((b) => b.includes(factura));
  assert.ok(bloqueo, bloqueos.join(" | "));
  assert.match(bloqueo, /13 caracteres/);
  assert.match(bloqueo, /No se recorta/);
  // El documento nunca queda con una referencia cortada.
  assert.equal(payload.Documentos[0].PENDIENTE, factura);
});

test("entrada: factura_siesa manda sobre factura y destraba la factura larga", () => {
  const larga = { ...RECEPCION, factura: "FE-1234567890-A", factura_siesa: "FE-1234567" };
  const { payload, bloqueos } = armar({ recepcion: larga });
  assert.deepEqual(bloqueos, []);
  assert.equal(payload.Documentos[0].PENDIENTE, "FE-1234567");
  assert.ok(payload.Documentos[0].NOTAS.includes("FACT FE-1234567 "));
});

test("entrada: factura_siesa manda aunque la factura original sea corta", () => {
  const { payload } = armar({ recepcion: { ...RECEPCION, factura_siesa: "FE123" } });
  assert.equal(payload.Documentos[0].PENDIENTE, "FE123");
});

test("entrada: factura_siesa vacía o en blanco cae en la factura original", () => {
  for (const vacia of ["", "   ", null]) {
    const { payload } = armar({ recepcion: { ...RECEPCION, factura_siesa: vacia } });
    assert.equal(payload.Documentos[0].PENDIENTE, "FE-00123");
  }
});

test("entrada: sin factura bloquea", () => {
  const { bloqueos } = armar({ recepcion: { ...RECEPCION, factura: "  " } });
  assert.ok(bloqueos.includes("La recepción no tiene factura."));
});

// ─── La entrada: NOTAS ──────────────────────────────────────────────────────

test("entrada: las NOTAS arrancan con la referencia propia, luego factura y sede, luego la razón social", () => {
  const { payload } = armar();
  assert.equal(
    payload.Documentos[0].NOTAS,
    "TC PRV R12 - RECIBO PROVEEDOR FACT FE-00123 Lopez - NUTRESA S.A.S.",
  );
  assert.ok(payload.Documentos[0].NOTAS.startsWith(referenciaProveedor(12)));
});

test("entrada: con razón social y sede enormes las NOTAS se acotan a 255 y NO pierden la referencia", () => {
  const { payload } = armar({
    recepcion: {
      ...RECEPCION,
      proveedor_razon_social: "RAZON SOCIAL MUY LARGA ".repeat(40),
      sede: { id: 9, nombre: "SEDE ".repeat(80) },
    },
  });
  const notas = payload.Documentos[0].NOTAS;
  assert.ok(notas.length <= 255);
  assert.ok(notas.startsWith("TC PRV R12 - RECIBO PROVEEDOR FACT FE-00123"));
});

// ─── La entrada: bloqueos ───────────────────────────────────────────────────

test("entrada: falta bodega, centro de operación, NIT o fecha → bloqueos que lo dicen", () => {
  const { bloqueos } = armar({
    recepcion: {
      ...RECEPCION,
      bodega_siesa: null,
      codigo_co: "",
      proveedor_nit: "  ",
      fecha_recepcion: null,
    },
  });
  assert.ok(bloqueos.some((b) => /NIT del proveedor/.test(b)));
  assert.ok(bloqueos.some((b) => /bodega de SIESA/.test(b) && b.includes("Lopez")));
  assert.ok(bloqueos.some((b) => /centro de operación/.test(b)));
  assert.ok(bloqueos.some((b) => /fecha de recepción/.test(b)));
});

test("entrada: falta configuración del documento → bloqueo", () => {
  const { bloqueos } = armar({ config: { ...CONFIG, tipoDocto: "" } });
  assert.ok(bloqueos.some((b) => b.startsWith("Falta configurar en SIESA") && b.includes("tipoDocto")));
});

test("entrada: sin renglones con cantidad bloquea", () => {
  const { bloqueos, payload } = armar({ items: [{ ...UNIDADES, cantidad: 0, valor_unitario: null, valor_total: null, valor_fuente: null }] });
  assert.ok(bloqueos.some((b) => /al menos un producto/.test(b)));
  assert.equal(payload.Movimientos.length, 0);
});

test("entrada: re-corre validarRecepcion completa: 800 KL sin confirmar bloquea", () => {
  const enorme = {
    ...KILOS,
    cantidad: 850,
    valor_unitario: 20000,
    valor_total: 17000000,
    cantidad_devuelta: 0,
    motivo_devolucion: null,
  };
  const { bloqueos } = armar({ items: [enorme] });
  assert.ok(bloqueos.some((b) => /800 KL/.test(b)), bloqueos.join(" | "));

  const confirmada = { ...enorme, exceso_confirmado_cantidad: 850 };
  assert.deepEqual(armar({ items: [confirmada] }).bloqueos, []);
});

test("entrada: valor sin confirmar fuera de rango, renglón sin valor y sin código de item bloquean", () => {
  const barato = { ...KILOS, valor_unitario: 20, valor_total: 2000, cantidad_devuelta: 0, motivo_devolucion: null };
  assert.ok(armar({ items: [barato] }).bloqueos.some((b) => /fuera del rango/.test(b)));

  const sinValor = { ...KILOS, valor_unitario: null, valor_total: null, valor_fuente: null, cantidad_devuelta: 0, motivo_devolucion: null };
  assert.ok(armar({ items: [sinValor] }).bloqueos.some((b) => /Falta el valor/.test(b)));

  const sinItem = { ...KILOS, codigo_item: "", cantidad_devuelta: 0, motivo_devolucion: null };
  assert.ok(armar({ items: [sinItem] }).bloqueos.some((b) => /código de item/.test(b)));
});

test("entrada: no muta la recepción ni los renglones", () => {
  const recepcion = structuredClone(RECEPCION);
  const items = structuredClone([KILOS, UNIDADES]);
  const copia = structuredClone({ recepcion, items });
  armarEntradaProveedor({ recepcion, items, config: CONFIG });
  assert.deepEqual({ recepcion, items }, copia);
});

// ─── La nota crédito ────────────────────────────────────────────────────────

test("nota crédito: con el conector real (259954) no hay bloqueos, sin TIPO_DOCTO ni NOTAS por movimiento", () => {
  const { bloqueos, payload } = armarNotaCreditoProveedor({
    recepcion: RECEPCION,
    items: [KILOS, UNIDADES],
    config: DOCUMENTO_NOTA_CREDITO_PROVEEDOR,
  });
  assert.deepEqual(bloqueos, []);
  // CDP es fijo en el conector: no viaja.
  assert.equal("TIPO_DOCTO" in payload.Documentos[0], false);
  assert.equal("TIPO_DOCTO" in payload.Movimientos[0], false);
  assert.equal("NOTAS" in payload.Movimientos[0], false);
  assert.ok(payload.Documentos[0].NOTAS.length > 0);
  assert.equal(payload.Movimientos.length, 1);
});

test("nota crédito: el payload calza EXACTO con los campos variables del conector 259954", () => {
  const { payload } = armarNotaCreditoProveedor({
    recepcion: RECEPCION,
    items: [KILOS, UNIDADES],
    config: DOCUMENTO_NOTA_CREDITO_PROVEEDOR,
  });
  // Lo que declara el conector como "Campo variable" (JSON y capturas del 20/10/2026).
  // SIESA rechaza un campo de más y también uno declarado que no viaja.
  assert.deepEqual(Object.keys(payload.Documentos[0]).sort(), [
    "CONSECUTIVO", "DTO_REFERENCIA", "FECHA_DOCTO", "NIT_TERCERO", "NOTAS", "SUCURSAL",
  ]);
  assert.deepEqual(Object.keys(payload.Movimientos[0]).sort(), [
    "BODEGA", "C.O_MOVIMIENTO", "CANTIDAD", "CONSECUTIVO", "ITEM", "NRO_REGISTRO",
    "UNIDAD_MEDIDA", "UNIDAD_NEGOCIO", "VALOR_BRUTO",
  ]);
});

test("nota crédito: sin config ({}) también bloquea por el conector", () => {
  const { bloqueos } = armarNotaCreditoProveedor({ recepcion: RECEPCION, items: [KILOS, UNIDADES] });
  assert.match(bloqueos[0], /Conector de nota crédito no configurado/);
});

test("nota crédito: lleva SOLO lo devuelto, con el valor proporcional", () => {
  const { payload, resumen, bloqueos } = armarNC();
  assert.deepEqual(bloqueos, []);

  assert.deepEqual(payload, {
    Documentos: [
      {
        CONSECUTIVO: "126",
        FECHA_DOCTO: "20260930",
        NIT_TERCERO: "900123456",
        NOTAS: "TC PRV N12 - DEVOLUCION PROVEEDOR FACT FE-00123 Lopez ENTRADA TC PRV R12 - NUTRESA S.A.S.",
        SUCURSAL: "001",
        DTO_REFERENCIA: "FE-00123",
      },
    ],
    Movimientos: [
      {
        CONSECUTIVO: "126",
        NRO_REGISTRO: "1",
        BODEGA: "B07",
        "C.O_MOVIMIENTO": "007",
        UNIDAD_MEDIDA: "KL",
        // 10 de 100 KL devueltos: 10 KL y el 10 % de $2.000.000.
        CANTIDAD: "10.000",
        VALOR_BRUTO: "200000",
        ITEM: "15167",
        UNIDAD_NEGOCIO: "003",
      },
    ],
  });

  assert.equal(resumen.tipo, "nc_proveedor");
  assert.equal(resumen.referencia, "TC PRV N12");
  assert.equal(resumen.referenciaEntrada, "TC PRV R12");
  assert.equal(resumen.renglones, 1);
  assert.equal(resumen.totalKilos, 10);
  assert.equal(resumen.totalValor, 200000);
});

test("nota crédito: sin Descuentos", () => {
  assert.equal("Descuentos" in armarNC().payload, false);
});

test("nota crédito: una devolución en UND usa los decimales de UND", () => {
  const und = { ...UNIDADES, cantidad_devuelta: 2.5, motivo_devolucion: "Roto" };
  const { payload, bloqueos } = armarNC({ items: [und] });
  assert.deepEqual(bloqueos, []);
  assert.equal(payload.Movimientos[0].UNIDAD_MEDIDA, "UND");
  assert.equal(payload.Movimientos[0].CANTIDAD, "2.50");
  // 66.000 × 2,5 ÷ 12 = 13.750.
  assert.equal(payload.Movimientos[0].VALOR_BRUTO, "13750");
});

test("nota crédito: sin renglones devueltos bloquea", () => {
  const { bloqueos } = armarNC({ items: [{ ...KILOS, cantidad_devuelta: 0, motivo_devolucion: null }, UNIDADES] });
  assert.ok(bloqueos.some((b) => /no tiene productos devueltos/.test(b)));
});

test("nota crédito: una devolución mayor a lo recibido o sin motivo bloquea", () => {
  const demasiado = { ...KILOS, cantidad_devuelta: 150 };
  assert.ok(armarNC({ items: [demasiado] }).bloqueos.some((b) => /no puede superar/.test(b)));
  const sinMotivo = { ...KILOS, motivo_devolucion: "" };
  assert.ok(armarNC({ items: [sinMotivo] }).bloqueos.some((b) => /motivo/.test(b)));
});

test("nota crédito: la factura de más de 12 caracteres también bloquea y no se recorta", () => {
  const factura = "FE-1234567890";
  const { bloqueos, payload } = armarNC({ recepcion: { ...RECEPCION, factura } });
  assert.ok(bloqueos.some((b) => b.includes(factura) && /No se recorta/.test(b)));
  assert.equal(payload.Documentos[0].DTO_REFERENCIA, factura);
});

test("nota crédito: factura_siesa también es la referencia de la nota", () => {
  const { payload, bloqueos } = armarNC({ recepcion: { ...RECEPCION, factura: "FE-1234567890-A", factura_siesa: "FE123" } });
  assert.deepEqual(bloqueos, []);
  assert.equal(payload.Documentos[0].DTO_REFERENCIA, "FE123");
});

// ─── Configuración ──────────────────────────────────────────────────────────

test("config: DOCUMENTO_NOTA_CREDITO_PROVEEDOR apunta al conector 259954 de devoluciones", () => {
  assert.equal(DOCUMENTO_NOTA_CREDITO_PROVEEDOR.idDocumento, "259954");
  assert.equal(DOCUMENTO_NOTA_CREDITO_PROVEEDOR.nombreDocumento, "Devoluciones_Directas_DEV_FINAL");
  assert.equal(DOCUMENTO_NOTA_CREDITO_PROVEEDOR.tipoDocto, "CDP");
  assert.equal(DOCUMENTO_NOTA_CREDITO_PROVEEDOR.unidadNegocio, "003");
  assert.equal(DOCUMENTO_NOTA_CREDITO_PROVEEDOR.decimalesValor, 0);
  assert.equal(bloqueoNotaCreditoProveedor(), null);
});

test("config: sin conector bloquea con un mensaje que dice dónde ponerlo", () => {
  const mensaje = bloqueoNotaCreditoProveedor({ unidadNegocio: "003" });
  assert.match(mensaje, /idDocumento/);
  assert.match(mensaje, /nombreDocumento/);
  assert.match(mensaje, /tipoDocto/);
  assert.match(mensaje, /DOCUMENTO_NOTA_CREDITO_PROVEEDOR/);
});

test("config: con idDocumento, nombreDocumento y tipoDocto el bloqueo desaparece; con uno solo nombra el que falta", () => {
  assert.equal(bloqueoNotaCreditoProveedor(CONFIG_NC), null);
  const parcial = bloqueoNotaCreditoProveedor({ ...CONFIG_NC, nombreDocumento: " " });
  assert.match(parcial, /nombreDocumento/);
  assert.doesNotMatch(parcial, /idDocumento/);
});

test("Talleres intacto: DOCUMENTO_CARNES no cambió y la nota crédito no se cuela en faltantesSiesa", () => {
  assert.equal(DOCUMENTO_CARNES.idDocumento, "256783");
  assert.equal(DOCUMENTO_CARNES.nombreDocumento, "ENTRADA_DIRECTA_ALMACEN");
  assert.equal(DOCUMENTO_CARNES.tipoDocto, "CEA");
  assert.equal(DOCUMENTO_CARNES.nit, "70329554");
  assert.equal(DOCUMENTO_CARNES.decimalesValor, 0);
  assert.equal(faltantesSiesa().some((f) => /NOTA_CREDITO|idDocumento \(src/.test(f)), false);
});

test("siesaEntrada: los helpers exportados se comportan igual que siempre", () => {
  assert.equal(decimal(1234.5, 0), "1235");
  assert.equal(decimal(10.5, 3), "10.500");
  assert.equal(decimal("x", 2), "0.00");
  assert.equal(notasDocumento("A", "B", "C"), "A - B - C");
  assert.equal(notasDocumento("A", "", "C"), "A - C");
  assert.equal(notasDocumento("A".repeat(300), "B", "C").length, 255);
});

// ─── Descuento del proveedor (Bucanero 5 %) ─────────────────────────────────

const RECEPCION_DESCUENTO = { ...RECEPCION, descuento_pct: 5 };

test("armarEntradaProveedor: con descuento, VALOR_BRUTO y totales llevan el valor neto por renglón", () => {
  const { payload, resumen, bloqueos } = armarEntradaProveedor({
    recepcion: RECEPCION_DESCUENTO,
    items: [KILOS, UNIDADES],
    config: CONFIG,
  });
  assert.deepEqual(bloqueos, []);
  // 2.000.000 → 1.900.000 y 66.000 → 62.700.
  assert.equal(payload.Movimientos[0].VALOR_BRUTO, decimal(1900000, 0));
  assert.equal(payload.Movimientos[1].VALOR_BRUTO, decimal(62700, 0));
  assert.equal(resumen.totalValor, 1962700);
});

test("armarEntradaProveedor: el mismo item en dos secciones viaja como dos movimientos, cada uno con su descuento", () => {
  const { payload, resumen } = armarEntradaProveedor({
    recepcion: RECEPCION_DESCUENTO,
    items: [
      { ...UNIDADES, id: 10, seccion: "despresado", valor_total: 1001, valor_unitario: null, valor_fuente: "total", cantidad: 1 },
      { ...UNIDADES, id: 11, seccion: "sin_despresar", valor_total: 1001, valor_unitario: null, valor_fuente: "total", cantidad: 1 },
    ],
    config: CONFIG,
  });
  assert.equal(payload.Movimientos.length, 2);
  assert.deepEqual(
    payload.Movimientos.map((m) => m.VALOR_BRUTO),
    [decimal(951, 0), decimal(951, 0)],
  );
  assert.equal(resumen.totalValor, 1902);
});

test("armarEntradaProveedor: el mismo item en tres secciones (con alas, sin alas, otros) viaja como tres movimientos", () => {
  const { payload, resumen } = armarEntradaProveedor({
    recepcion: RECEPCION_DESCUENTO,
    items: ["despresado", "sin_despresar", "otros"].map((seccion, i) => ({
      ...UNIDADES, id: 10 + i, seccion, valor_total: 1001, valor_unitario: null, valor_fuente: "total", cantidad: 1,
    })),
    config: CONFIG,
  });
  assert.equal(payload.Movimientos.length, 3);
  assert.deepEqual(payload.Movimientos.map((m) => m.VALOR_BRUTO), [decimal(951, 0), decimal(951, 0), decimal(951, 0)]);
  assert.equal(resumen.totalValor, 2853);
});

test("armarEntradaProveedor: el bloqueo de un renglón de 'otros' lo nombra con su sección", () => {
  const { bloqueos } = armar({ items: [{ ...KILOS, unidad: "LB", seccion: "otros" }] });
  assert.ok(bloqueos.some((b) => b.includes("Molida (Otros)")), bloqueos.join(" | "));
});

test("armarEntradaProveedor: sin descuento_pct el valor no cambia", () => {
  const { payload } = armar();
  assert.equal(payload.Movimientos[0].VALOR_BRUTO, decimal(2000000, 0));
});

test("armarNotaCreditoProveedor: con descuento, el valor devuelto también va neto", () => {
  const { payload, resumen } = armarNotaCreditoProveedor({
    recepcion: RECEPCION_DESCUENTO,
    items: [KILOS, UNIDADES],
    config: CONFIG_NC,
  });
  // 10 de 100 kg sobre 2.000.000 = 200.000 → 190.000.
  assert.equal(payload.Movimientos[0].VALOR_BRUTO, decimal(190000, 0));
  assert.equal(resumen.totalValor, 190000);
});

test("armarEntradaProveedor: los bloqueos nombran la sección del renglón", () => {
  const libras = { ...KILOS, unidad: "LB", seccion: "sin_despresar" };
  const { bloqueos } = armar({ items: [libras] });
  assert.ok(bloqueos.some((b) => b.includes("Molida (Sin alas)")), bloqueos.join(" | "));
  const sinSeccion = armar({ items: [{ ...KILOS, unidad: "LB" }] }).bloqueos;
  assert.ok(sinSeccion.some((b) => b.includes("Molida") && !/despresar/i.test(b)), sinSeccion.join(" | "));
});

// ─── Configuración por proveedor (sql/052) ──────────────────────────────────

test("entrada DSE: el MISMO conector, solo cambia TIPO_DOCTO (cabecera y movimientos)", () => {
  const dse = armar({ config: { ...CONFIG, tipoDocto: "DSE" } });
  const cea = armar();
  assert.deepEqual(dse.bloqueos, []);
  assert.equal(dse.payload.Documentos[0].TIPO_DOCTO, "DSE");
  for (const m of dse.payload.Movimientos) assert.equal(m.TIPO_DOCTO, "DSE");
  assert.equal(cea.payload.Documentos[0].TIPO_DOCTO, "CEA");
  // Todo lo demás es idéntico: no se toca el conector ni el consecutivo.
  const sinTipo = (p) => JSON.parse(JSON.stringify(p, (k, v) => (k === "TIPO_DOCTO" ? undefined : v)));
  assert.deepEqual(sinTipo(dse.payload), sinTipo(cea.payload));
});

test("entrada: un proveedor sin descuentos con un descuento guardado BLOQUEA (nunca viaja a SIESA)", () => {
  const r = armar({ recepcion: { ...RECEPCION, permite_descuentos: false, descuento_pct: 5 } });
  assert.ok(r.bloqueos.some((b) => /no permite descuentos/.test(b)), r.bloqueos.join("|"));
  const sinDescuento = armar({ recepcion: { ...RECEPCION, permite_descuentos: false, descuento_pct: 0 } });
  assert.deepEqual(sinDescuento.bloqueos, []);
});

test("entrada: un proveedor sin devoluciones con una devolución guardada BLOQUEA", () => {
  const r = armar({ recepcion: { ...RECEPCION, permite_devoluciones: false } });
  assert.ok(r.bloqueos.some((b) => /no permite devoluciones/.test(b)), r.bloqueos.join("|"));
  const limpia = armar({
    recepcion: { ...RECEPCION, permite_devoluciones: false },
    items: [{ ...KILOS, cantidad_devuelta: 0 }, UNIDADES],
  });
  assert.deepEqual(limpia.bloqueos, []);
});

test("nota crédito: con permite_devoluciones en false NUNCA se arma", () => {
  const r = armarNC({ recepcion: { ...RECEPCION, permite_devoluciones: false } });
  assert.ok(r.bloqueos.some((b) => /no permite devoluciones/.test(b)), r.bloqueos.join("|"));
  // Con la configuración normal sale como siempre.
  assert.deepEqual(armarNC().bloqueos, []);
});
