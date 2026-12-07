// Configuración por proveedor (sql/052): lectura con valores por defecto, tipo de documento de la
// recepción y las dos validaciones (lo que sube el autoguardado y lo que quedó guardado). Puro.
import test from "node:test";
import assert from "node:assert/strict";

import {
  CONFIG_PROVEEDOR_DEFECTO,
  TIPOS_DOCTO_PROVEEDOR,
  cambiosDeConfig,
  configDeProveedor,
  plantillaLibreEfectiva,
  tipoDoctoDeRecepcion,
  validarCuerpoContraConfig,
  validarRecepcionContraConfig,
} from "../src/shared/configProveedor.js";

const SIN_DESCUENTOS = { permite_descuentos: false };
const SIN_DEVOLUCIONES = { permite_devoluciones: false };

test("tipos de documento: CEA (el de siempre) y DSE", () => {
  assert.deepEqual([...TIPOS_DOCTO_PROVEEDOR], ["CEA", "DSE"]);
  assert.equal(CONFIG_PROVEEDOR_DEFECTO.tipo_docto, "CEA");
});

test("configDeProveedor: sin campos es un proveedor normal", () => {
  const normal = { tipo_docto: "CEA", permite_descuentos: true, permite_devoluciones: true, plantilla_libre: false };
  assert.deepEqual(configDeProveedor(undefined), normal);
  assert.deepEqual(configDeProveedor({}), normal);
  assert.deepEqual(configDeProveedor({ tipo_docto: null, permite_descuentos: null }), normal);
});

test("configDeProveedor: respeta lo configurado y normaliza el tipo", () => {
  const c = configDeProveedor({ tipo_docto: " dse ", permite_descuentos: false, permite_devoluciones: false, plantilla_libre: true });
  assert.deepEqual(c, { tipo_docto: "DSE", permite_descuentos: false, permite_devoluciones: false, plantilla_libre: true });
});

test("configDeProveedor: un tipo desconocido cae a CEA (la base lo impide con un CHECK)", () => {
  assert.equal(configDeProveedor({ tipo_docto: "XYZ" }).tipo_docto, "CEA");
});

test("tipoDoctoDeRecepcion: la foto de la recepción manda; sin foto es CEA", () => {
  assert.equal(tipoDoctoDeRecepcion({ tipo_docto: "DSE" }), "DSE");
  assert.equal(tipoDoctoDeRecepcion({ tipo_docto: "CEA" }), "CEA");
  assert.equal(tipoDoctoDeRecepcion({}), "CEA");
  assert.equal(tipoDoctoDeRecepcion(null), "CEA");
});

test("cuerpo: un proveedor normal admite descuentos y devoluciones", () => {
  const cuerpo = { descuento_pct: "5", items: [{ id: 1, descuento_pct: 10, cantidad_devuelta: "2", motivo_devolucion: "Mal estado" }] };
  assert.equal(validarCuerpoContraConfig(configDeProveedor({}), cuerpo).ok, true);
});

test("cuerpo: sin descuentos, un descuento global o por renglón distinto de 0 se rechaza con 422", () => {
  const c = configDeProveedor(SIN_DESCUENTOS);
  for (const cuerpo of [
    { descuento_pct: 5 },
    { descuento_pct: "5" },
    { items: [{ id: 1, descuento_pct: "2,5" }] },
    { items: [{ id: 1, descuento_pct: 10 }] },
    { descuento_pct: "abc" },
  ]) {
    const r = validarCuerpoContraConfig(c, cuerpo);
    assert.equal(r.ok, false, JSON.stringify(cuerpo));
    assert.equal(r.status, 422);
    assert.equal(r.codigo, "DESCUENTO_NO_PERMITIDO");
  }
});

test("cuerpo: sin descuentos, vaciar o dejar en 0 se permite (así el cliente puede limpiar)", () => {
  const c = configDeProveedor(SIN_DESCUENTOS);
  for (const cuerpo of [
    {},
    { descuento_pct: 0 },
    { descuento_pct: "" },
    { descuento_pct: null },
    { items: [{ id: 1, descuento_pct: null }, { id: 2, descuento_pct: "" }, { id: 3, descuento_pct: 0 }, { id: 4, cantidad: 3 }] },
  ]) {
    assert.equal(validarCuerpoContraConfig(c, cuerpo).ok, true, JSON.stringify(cuerpo));
  }
});

test("cuerpo: sin devoluciones, una cantidad devuelta o un motivo se rechaza; 0 o vacío no", () => {
  const c = configDeProveedor(SIN_DEVOLUCIONES);
  for (const item of [{ cantidad_devuelta: 1 }, { cantidad_devuelta: "0,5" }, { motivo_devolucion: "Mal estado" }]) {
    const r = validarCuerpoContraConfig(c, { items: [{ id: 1, ...item }] });
    assert.equal(r.ok, false, JSON.stringify(item));
    assert.equal(r.status, 422);
    assert.equal(r.codigo, "DEVOLUCION_NO_PERMITIDA");
  }
  for (const item of [{ cantidad_devuelta: 0 }, { cantidad_devuelta: "" }, { cantidad_devuelta: null }, { motivo_devolucion: "  " }, { motivo_devolucion: null }]) {
    assert.equal(validarCuerpoContraConfig(c, { items: [{ id: 1, ...item }] }).ok, true, JSON.stringify(item));
  }
});

test("cuerpo: sin descuentos NI devoluciones (PVARIOS-CARNES) rechaza cada uno por su lado", () => {
  const c = configDeProveedor({ permite_descuentos: false, permite_devoluciones: false });
  assert.equal(validarCuerpoContraConfig(c, { descuento_pct: 3 }).codigo, "DESCUENTO_NO_PERMITIDO");
  assert.equal(validarCuerpoContraConfig(c, { items: [{ id: 1, cantidad_devuelta: 2 }] }).codigo, "DEVOLUCION_NO_PERMITIDA");
  assert.equal(validarCuerpoContraConfig(c, { items: [{ id: 1, cantidad: 8, valor: "1.000" }] }).ok, true);
});

test("guardado: la recepción normal pasa; sin descuentos, un descuento guardado (global o propio) no", () => {
  const items = [{ cantidad: 5, descuento_pct: null, cantidad_devuelta: 0 }];
  assert.equal(validarRecepcionContraConfig({ descuento_pct: 5 }, items).ok, true);
  assert.equal(validarRecepcionContraConfig({ ...SIN_DESCUENTOS, descuento_pct: 0 }, items).ok, true);
  assert.equal(validarRecepcionContraConfig({ ...SIN_DESCUENTOS, descuento_pct: 5 }, items).codigo, "DESCUENTO_NO_PERMITIDO");
  assert.equal(
    validarRecepcionContraConfig({ ...SIN_DESCUENTOS, descuento_pct: 0 }, [{ cantidad: 5, descuento_pct: 2 }]).codigo,
    "DESCUENTO_NO_PERMITIDO",
  );
});

test("guardado: sin devoluciones, una devolución en un renglón con cantidad no pasa", () => {
  assert.equal(validarRecepcionContraConfig(SIN_DEVOLUCIONES, [{ cantidad: 5, cantidad_devuelta: 0 }]).ok, true);
  const r = validarRecepcionContraConfig(SIN_DEVOLUCIONES, [{ cantidad: 5, cantidad_devuelta: 1 }]);
  assert.equal(r.ok, false);
  assert.equal(r.codigo, "DEVOLUCION_NO_PERMITIDA");
  // Un proveedor que sí las permite no se toca.
  assert.equal(validarRecepcionContraConfig({}, [{ cantidad: 5, cantidad_devuelta: 1 }]).ok, true);
});

test("cambiosDeConfig: solo lo que vino, con el tipo en mayúsculas y booleanos de verdad", () => {
  assert.deepEqual(cambiosDeConfig({}), {});
  assert.deepEqual(cambiosDeConfig({ tipo_docto: "dse", plantilla_libre: true }), { tipo_docto: "DSE", plantilla_libre: true });
  assert.deepEqual(
    cambiosDeConfig({ permite_descuentos: false, permite_devoluciones: false, razon_social: "otro" }),
    { permite_descuentos: false, permite_devoluciones: false },
  );
});

test("plantillaLibreEfectiva: marcada por el admin, plantilla vacía o plantilla normal", () => {
  assert.deepEqual(plantillaLibreEfectiva({ plantilla_libre: true }, 12), { efectiva: true, motivo: "configurada" });
  assert.deepEqual(plantillaLibreEfectiva({ plantilla_libre: true }, 0), { efectiva: true, motivo: "configurada" });
  assert.deepEqual(plantillaLibreEfectiva({ plantilla_libre: false }, 0), { efectiva: true, motivo: "sin_plantilla" });
  assert.deepEqual(plantillaLibreEfectiva({}, 0), { efectiva: true, motivo: "sin_plantilla" });
  // Conteo desconocido: falla cerrado (NO libre).
  for (const desconocido of [undefined, null, ""]) {
    assert.deepEqual(plantillaLibreEfectiva({}, desconocido), { efectiva: false, motivo: null });
  }
  assert.deepEqual(plantillaLibreEfectiva({ plantilla_libre: false }, "3"), { efectiva: false, motivo: null });
});
