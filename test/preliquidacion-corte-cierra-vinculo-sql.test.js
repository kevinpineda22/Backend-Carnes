import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/**
 * Prueba ESTÁTICA de sql/048_preliquidacion_corte_cierra_vinculo.sql: cada función parte de su última
 * versión (crear 039, vincular 043, fijar_corte 042) y solo cambia lo indicado. Las carreras reales
 * se prueban a mano en QA.
 */

const RAIZ = join(dirname(fileURLToPath(import.meta.url)), "..");
const RUTA = join(RAIZ, "sql", "048_preliquidacion_corte_cierra_vinculo.sql");
const RUTA_ROLLBACK = join(RAIZ, "sql", "048_rollback.sql");

const limpiar = (t) => t.split(/\r?\n/).map((l) => l.replace(/--.*$/, "")).join("\n");
const leer = (...p) => limpiar(readFileSync(join(RAIZ, "sql", ...p), "utf8"));
const normalizar = (t) => t.replace(/\s+/g, " ").trim();
const sql = existsSync(RUTA) ? limpiar(readFileSync(RUTA, "utf8")) : "";
const rollback = existsSync(RUTA_ROLLBACK) ? limpiar(readFileSync(RUTA_ROLLBACK, "utf8")) : "";
const sql039 = leer("039_preliquidacion_rpc.sql");
const sql042 = leer("042_preliquidacion_corte_manual.sql");
const sql043 = leer("043_preliquidacion_vincular_anterior.sql");

function cuerpo(nombre, texto = sql) {
  const m = new RegExp(`CREATE OR REPLACE FUNCTION ${nombre}\\s*\\(`).exec(texto);
  if (!m) return "";
  const resto = texto.slice(m.index);
  const fin = resto.indexOf("LANGUAGE plpgsql;");
  return fin < 0 ? resto : resto.slice(0, fin + "LANGUAGE plpgsql;".length);
}
const firma = (f) => normalizar(f.slice(0, f.indexOf("AS $fn$")));
const resultados = (f) => [...new Set([...f.matchAll(/'resultado', '(\w+)'/g)].map((m) => m[1]))].sort();

test("048: transacción con lock_timeout, guardas de precondición, sin SECURITY DEFINER ni DROP", () => {
  assert.ok(existsSync(RUTA), "falta sql/048_preliquidacion_corte_cierra_vinculo.sql");
  assert.match(sql, /BEGIN;\s*SET LOCAL lock_timeout = '5s';/);
  assert.match(sql, /^\s*COMMIT;/m);
  assert.match(sql, /column_name = 'corte_manual'/);
  assert.deepEqual(
    [...sql.matchAll(/CREATE OR REPLACE FUNCTION (\w+)/g)].map((m) => m[1]),
    ["carnes_preliq_corte_efectivo", "carnes_preliq_crear", "carnes_preliq_vincular", "carnes_preliq_fijar_corte"],
  );
  assert.doesNotMatch(sql, /CREATE FUNCTION/);
  assert.doesNotMatch(sql, /SECURITY DEFINER/i);
  assert.doesNotMatch(sql, /\bDROP\b/i);
});

test("corte_efectivo: corte_manual o 21:30 Bogotá del primer ingreso (misma regla que JS)", () => {
  const f = normalizar(sql.slice(sql.indexOf("CREATE OR REPLACE FUNCTION carnes_preliq_corte_efectivo")));
  assert.ok(f.includes("COALESCE( p_corte_manual,"));
  assert.ok(f.includes("p_fecha_primer_ingreso::TIMESTAMP + interval '21 hours 30 minutes') AT TIME ZONE 'America/Bogota'"));
  assert.match(f, /IMMUTABLE;/);
});

test("crear 048: solo cambia la guarda abierta_en_curso (basada en el corte, no en la ventana)", () => {
  const nueva = normalizar(cuerpo("carnes_preliq_crear"));
  const vieja = normalizar(cuerpo("carnes_preliq_crear", sql039));
  assert.equal(firma(nueva), firma(vieja));
  assert.deepEqual(resultados(nueva), resultados(vieja));
  assert.doesNotMatch(nueva, /ventana_fin/);
  assert.ok(
    nueva.includes(
      "AND (fecha_primer_ingreso IS NULL OR now() < carnes_preliq_corte_efectivo(fecha_primer_ingreso, corte_manual)) ORDER BY id LIMIT 1;",
    ),
  );
  const restaurada = nueva.replace(
    "AND (fecha_primer_ingreso IS NULL OR now() < carnes_preliq_corte_efectivo(fecha_primer_ingreso, corte_manual)) ORDER BY id LIMIT 1;",
    "AND (ventana_fin IS NULL OR ventana_fin >= now()) LIMIT 1;",
  );
  assert.equal(restaurada, vieja);
});

test("vincular 048: misma firma; único resultado nuevo corte_cerrado, bajo el lock y con el corte RESULTANTE del plan", () => {
  const nueva = cuerpo("carnes_preliq_vincular");
  const vieja = cuerpo("carnes_preliq_vincular", sql043);
  assert.equal(firma(nueva), firma(vieja));
  assert.deepEqual(resultados(nueva), [...resultados(vieja), "corte_cerrado"].sort());
  const n = normalizar(nueva);
  const lock = n.indexOf("FOR UPDATE");
  const fechaIni = n.indexOf("v_fecha_ini := COALESCE((p_plan->>'fecha_primer_ingreso')::DATE");
  const check = n.indexOf("v_auto := NULLIF(p_plan->>'auto_instante', '')::TIMESTAMPTZ;");
  const ventana = n.indexOf("IF v_fecha_ini IS NULL OR v_fin IS NULL");
  assert.ok(lock > 0 && fechaIni > lock && check > fechaIni && ventana > check, "el corte se mide tras calcular v_fecha_ini y antes de la ventana");
  assert.ok(
    n.includes(
      "IF v_auto IS NOT NULL AND v_auto >= carnes_preliq_corte_efectivo(v_fecha_ini, v_header.corte_manual) THEN RETURN jsonb_build_object('resultado', 'corte_cerrado', 'preliquidacion_id', p_preliquidacion_id); END IF;",
    ),
  );
  // Ya no mide contra la fecha de la cabecera (una preliquidación sin iniciar no tendría corte).
  assert.doesNotMatch(n, /carnes_preliq_corte_efectivo\(v_header\.fecha_primer_ingreso/);
});

test("vincular 048: sin el bloque del corte el cuerpo es exactamente el de 043 (el vínculo manual no cambia)", () => {
  const n = normalizar(cuerpo("carnes_preliq_vincular"))
    .replace("v_estado TEXT; v_auto TIMESTAMPTZ;", "v_estado TEXT;")
    .replace(/v_auto := NULLIF.*?'corte_cerrado', 'preliquidacion_id', p_preliquidacion_id\); END IF; /, "");
  assert.equal(n, normalizar(cuerpo("carnes_preliq_vincular", sql043)));
});

test("fijar_corte 048: misma firma, acepta liquidadas, toma el lock de crear y devuelve corte_solapa", () => {
  const nueva = cuerpo("carnes_preliq_fijar_corte");
  const vieja = cuerpo("carnes_preliq_fijar_corte", sql042);
  assert.equal(firma(nueva), firma(vieja));
  const esperados = [...resultados(vieja).filter((r) => r !== "ya_liquidada"), "corte_solapa"].sort();
  assert.deepEqual(resultados(nueva), esperados);
  const n = normalizar(nueva);
  assert.doesNotMatch(n, /ya_liquidada/);
  assert.ok(n.includes("PERFORM pg_advisory_xact_lock(hashtext('preliq:' || v_especie));"));
  assert.ok(n.indexOf("pg_advisory_xact_lock") < n.indexOf("FOR UPDATE"), "primero el lock por especie, luego la cabecera");
  assert.ok(n.includes("AND id > p_id AND (fecha_primer_ingreso IS NULL OR now() < carnes_preliq_corte_efectivo(fecha_primer_ingreso, corte_manual))"));
  // Restablecer el automático también revisa el solape cuando extiende el corte vigente.
  assert.ok(n.includes("IF p_corte IS NOT NULL OR p_corte_automatico > COALESCE(v_header.corte_manual, p_corte_automatico) THEN SELECT id INTO v_otra"));
  // Conserva las guardas de 042.
  for (const regla of [
    "v_header.estado <> 'abierta'",
    "v_header.version <> p_version OR v_header.orden_version <> p_orden_version",
    "v_header.fecha_primer_ingreso IS NULL",
    "p_corte <= now()",
    "p_corte > p_corte_automatico + interval '7 days'",
    "p_corte_automatico <= now()",
    "orden_version = orden_version + 1",
  ]) {
    assert.ok(n.includes(regla), `perdió: ${regla}`);
  }
});

test("fijar_corte 048: el servicio ya liquidado no se reclasifica a precorte al extender el corte", () => {
  const n = normalizar(cuerpo("carnes_preliq_fijar_corte"));
  assert.equal(n.split("WHEN liquidada_at IS NULL AND servicio IS NOT NULL AND servicio_at > v_anterior").length - 1, 2);
});

test("fijar_corte 048: barrido_desde se fija al extender un corte ya pasado y solo retrocede (LEAST); el rollback la elimina", () => {
  assert.match(sql, /ALTER TABLE carnes_preliquidaciones ADD COLUMN IF NOT EXISTS barrido_desde TIMESTAMPTZ;/);
  const n = normalizar(cuerpo("carnes_preliq_fijar_corte"));
  assert.ok(n.includes("barrido_desde = CASE WHEN v_anterior <= now() AND v_nuevo > v_anterior THEN LEAST(barrido_desde, v_anterior) ELSE barrido_desde END"));
  assert.ok(n.includes("RETURNING barrido_desde INTO v_desde"));
  assert.match(rollback, /ALTER TABLE carnes_preliquidaciones DROP COLUMN IF EXISTS barrido_desde;/);
  assert.ok(rollback.indexOf("ALTER TABLE carnes_preliquidaciones DROP COLUMN") > rollback.indexOf("CREATE OR REPLACE FUNCTION carnes_preliq_fijar_corte"));
});

test("048_rollback: restaura crear (039), vincular (043) y fijar_corte (042) y borra el auxiliar", () => {
  assert.ok(existsSync(RUTA_ROLLBACK));
  assert.match(rollback, /BEGIN;\s*SET LOCAL lock_timeout = '5s';/);
  assert.match(rollback, /COMMIT;/);
  assert.equal(normalizar(cuerpo("carnes_preliq_crear", rollback)), normalizar(cuerpo("carnes_preliq_crear", sql039)));
  assert.equal(normalizar(cuerpo("carnes_preliq_vincular", rollback)), normalizar(cuerpo("carnes_preliq_vincular", sql043)));
  assert.equal(normalizar(cuerpo("carnes_preliq_fijar_corte", rollback)), normalizar(cuerpo("carnes_preliq_fijar_corte", sql042)));
  assert.match(rollback, /DROP FUNCTION IF EXISTS carnes_preliq_corte_efectivo\(DATE, TIMESTAMPTZ\);/);
});
