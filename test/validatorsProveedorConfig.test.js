// Alta y edición de proveedores desde el admin (POST /proveedores, PATCH /proveedores/:id): la forma de
// lo que acepta y la configuración por proveedor de sql/052.
import test from "node:test";
import assert from "node:assert/strict";

import { validators } from "../src/middleware/validators.js";

const CORREO = "admin@merkahorro.com";

function correr(middleware, body) {
  const req = { body };
  let error;
  middleware(req, {}, (e) => {
    error = e;
  });
  return { error, body: req.body };
}

const PVARIOS = {
  por: CORREO,
  nit: "PVARIOS-CARNES",
  sucursal: "001",
  razon_social: "PVARIOS-CARNES",
  tipo_docto: "DSE",
  permite_descuentos: false,
  permite_devoluciones: false,
  plantilla_libre: true,
};

test("crear: PVARIOS-CARNES con su configuración es válido y no se altera", () => {
  const { error, body } = correr(validators.crearProveedor, PVARIOS);
  assert.equal(error, undefined);
  assert.deepEqual(body, PVARIOS);
});

test("crear: sin configuración es un proveedor normal (CEA, con descuentos y devoluciones, con plantilla)", () => {
  const { error, body } = correr(validators.crearProveedor, { por: CORREO, nit: "900123456", razon_social: " NUTRESA " });
  assert.equal(error, undefined);
  assert.equal(body.sucursal, "001");
  assert.equal(body.razon_social, "NUTRESA");
  assert.equal(body.tipo_docto, "CEA");
  assert.equal(body.permite_descuentos, true);
  assert.equal(body.permite_devoluciones, true);
  assert.equal(body.plantilla_libre, false);
});

test("crear: el tipo se acepta en minúsculas y se lleva a mayúsculas; uno desconocido es 400", () => {
  assert.equal(correr(validators.crearProveedor, { ...PVARIOS, tipo_docto: " dse " }).body.tipo_docto, "DSE");
  const { error } = correr(validators.crearProveedor, { ...PVARIOS, tipo_docto: "CDP" });
  assert.equal(error.statusCode, 400);
  assert.match(error.message, /CEA o DSE/);
});

test("crear: los booleanos son booleanos de verdad (\"false\" como texto es 400)", () => {
  for (const campo of ["permite_descuentos", "permite_devoluciones", "plantilla_libre"]) {
    const { error } = correr(validators.crearProveedor, { ...PVARIOS, [campo]: "false" });
    assert.equal(error.statusCode, 400, campo);
  }
});

test("crear: NIT y razón social obligatorios, con sus topes", () => {
  assert.equal(correr(validators.crearProveedor, { ...PVARIOS, nit: "" }).error.statusCode, 400);
  assert.equal(correr(validators.crearProveedor, { ...PVARIOS, nit: "A".repeat(16) }).error.statusCode, 400);
  assert.equal(correr(validators.crearProveedor, { ...PVARIOS, nit: "900 123" }).error.statusCode, 400);
  assert.equal(correr(validators.crearProveedor, { ...PVARIOS, razon_social: "  " }).error.statusCode, 400);
  assert.equal(correr(validators.crearProveedor, { ...PVARIOS, razon_social: "X".repeat(161) }).error.statusCode, 400);
  assert.equal(correr(validators.crearProveedor, { ...PVARIOS, sucursal: "0001" }).error.statusCode, 400);
  assert.equal(correr(validators.crearProveedor, { ...PVARIOS, por: "no-es-correo" }).error.statusCode, 400);
});

test("actualizar: acepta cualquier subconjunto de campos editables", () => {
  const { error, body } = correr(validators.actualizarProveedor, { por: CORREO, tipo_docto: "dse", activo: false });
  assert.equal(error, undefined);
  assert.equal(body.tipo_docto, "DSE");
  assert.equal(body.activo, false);
  assert.equal("permite_descuentos" in body, false, "lo que no vino no se inventa");
});

test("actualizar: sin ningún campo editable es 400; el NIT no se edita", () => {
  assert.equal(correr(validators.actualizarProveedor, { por: CORREO }).error.statusCode, 400);
  const { error, body } = correr(validators.actualizarProveedor, { por: CORREO, nit: "999", plantilla_libre: true });
  assert.equal(error, undefined);
  assert.equal("nit" in body, false, "el NIT se descarta");
});

test("actualizar: tipo o booleanos inválidos son 400", () => {
  assert.equal(correr(validators.actualizarProveedor, { por: CORREO, tipo_docto: "XXX" }).error.statusCode, 400);
  assert.equal(correr(validators.actualizarProveedor, { por: CORREO, permite_descuentos: 0 }).error.statusCode, 400);
});
