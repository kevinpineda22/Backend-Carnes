// Kits: la migración 056 declara las reglas de negocio (texto del SQL; no se ejecuta nada).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const leer = (n) => fs.readFileSync(new URL(`../sql/${n}`, import.meta.url), "utf8");
const sql = leer("056_kits.sql");

test("056: tablas, unicidad entre kits activos y por componente, cantidades > 0 y unidades KL/UND", () => {
  assert.match(sql, /CREATE TABLE IF NOT EXISTS carnes_kits\b/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS carnes_kit_componentes\b/);
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS uq_carnes_kits_item_activo\s+ON carnes_kits \(codigo_item\) WHERE activo/);
  assert.match(sql, /UNIQUE \(kit_id, codigo_item\)/);
  assert.match(sql, /unidad_medida IN \('KL', 'UND'\)/);
  assert.match(sql, /cantidad_base > 0/);
  assert.match(sql, /cantidad_requerida > 0/);
  assert.match(sql, /cantidad_base\s+NUMERIC\(12,4\)/);
  assert.match(sql, /cantidad_requerida\s+NUMERIC\(14,6\)/);
});

test("056: un kit no se contiene a sí mismo, RLS activo y la RPC reemplaza la composición", () => {
  assert.match(sql, /carnes_kit_componente_no_circular/);
  assert.match(sql, /ALTER TABLE carnes_kits ENABLE ROW LEVEL SECURITY/);
  assert.match(sql, /ALTER TABLE carnes_kit_componentes ENABLE ROW LEVEL SECURITY/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION carnes_kit_guardar\(p_id BIGINT, p_datos JSONB\)/);
  assert.match(sql, /DELETE FROM carnes_kit_componentes WHERE kit_id = v_id/);
});

test("056: idempotente y con rollback que elimina todo lo creado", () => {
  assert.equal(/CREATE TABLE (?!IF NOT EXISTS)/.test(sql), false);
  const rollback = leer("056_rollback.sql");
  for (const objeto of ["carnes_kit_guardar", "carnes_kit_componentes", "carnes_kits", "carnes_kit_componente_no_circular"]) {
    assert.match(rollback, new RegExp(`DROP (TABLE|FUNCTION) IF EXISTS ${objeto}\\b`));
  }
});

test("056: el cast de `activo` va en el cuerpo protegido, no en DECLARE", () => {
  assert.doesNotMatch(sql, /v_activo\s+BOOLEAN\s*:=/);
  assert.match(sql, /v_activo := NULLIF\(p_datos->>'activo', ''\)::BOOLEAN;/);
  assert.ok(sql.indexOf("v_activo := NULLIF") > sql.indexOf("BEGIN\n  -- El cast va acá"));
  assert.match(sql, /WHEN check_violation OR not_null_violation OR invalid_text_representation/);
});
