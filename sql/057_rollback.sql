-- =============================================================================
-- ROLLBACK de sql/057_kits_costo_inicial.sql
-- =============================================================================
--
-- Restaura carnes_kit_guardar a la versión de sql/056 y elimina carnes_kits.costo_inicial
-- (SE PIERDEN LOS COSTOS INICIALES CARGADOS). Antes de correrlo, confirmá que siesa-pos-sync
-- ya no depende de costo_inicial: sin él, los combos sin costo propio quedan omitidos.
--
-- Idempotente y todo o nada. lock_timeout de 5s.
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION carnes_kit_guardar(p_id BIGINT, p_datos JSONB)
RETURNS JSONB AS $fn$
DECLARE
  v_id      BIGINT;
  v_codigo  TEXT := btrim(COALESCE(p_datos->>'codigo_item', ''));
  v_activo  BOOLEAN;
  v_por     TEXT := NULLIF(btrim(COALESCE(p_datos->>'por', '')), '');
  v_comps   JSONB := p_datos->'componentes';
  v_restr   TEXT;
BEGIN
  -- El cast va acá y no en DECLARE: un valor inválido cae en el handler de datos_invalidos.
  v_activo := NULLIF(p_datos->>'activo', '')::BOOLEAN;

  IF p_datos IS NULL OR jsonb_typeof(v_comps) IS DISTINCT FROM 'array' OR jsonb_array_length(v_comps) = 0 THEN
    RETURN jsonb_build_object('resultado', 'datos_invalidos', 'detalle', 'componentes');
  END IF;

  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_comps) c WHERE btrim(COALESCE(c->>'codigo_item', '')) = v_codigo
  ) THEN
    RETURN jsonb_build_object('resultado', 'kit_circular');
  END IF;

  IF p_id IS NULL THEN
    INSERT INTO carnes_kits (codigo_item, descripcion, activo, creado_por, actualizado_por)
    VALUES (v_codigo, btrim(COALESCE(p_datos->>'descripcion', '')), COALESCE(v_activo, true), v_por, v_por)
    RETURNING id INTO v_id;
  ELSE
    SELECT id INTO v_id FROM carnes_kits WHERE id = p_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('resultado', 'no_encontrado');
    END IF;
    UPDATE carnes_kits
       SET codigo_item     = v_codigo,
           descripcion     = btrim(COALESCE(p_datos->>'descripcion', '')),
           activo          = COALESCE(v_activo, activo),
           actualizado_por = v_por
     WHERE id = v_id;
    DELETE FROM carnes_kit_componentes WHERE kit_id = v_id;
  END IF;

  INSERT INTO carnes_kit_componentes (
    kit_id, codigo_item, descripcion, unidad_medida, cantidad_base, cantidad_requerida, orden
  )
  SELECT v_id,
         btrim(c.valor->>'codigo_item'),
         NULLIF(btrim(COALESCE(c.valor->>'descripcion', '')), ''),
         c.valor->>'unidad_medida',
         (c.valor->>'cantidad_base')::NUMERIC,
         (c.valor->>'cantidad_requerida')::NUMERIC,
         (c.posicion - 1)::INTEGER
    FROM jsonb_array_elements(v_comps) WITH ORDINALITY AS c(valor, posicion);

  RETURN jsonb_build_object('resultado', 'ok', 'kit_id', v_id);
EXCEPTION
  WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_restr = CONSTRAINT_NAME;
    IF v_restr = 'uq_carnes_kit_componentes_item' THEN
      RETURN jsonb_build_object('resultado', 'componente_duplicado');
    END IF;
    RETURN jsonb_build_object('resultado', 'kit_duplicado');
  WHEN check_violation OR not_null_violation OR invalid_text_representation OR numeric_value_out_of_range THEN
    RETURN jsonb_build_object('resultado', 'datos_invalidos', 'detalle', SQLERRM);
END;
$fn$ LANGUAGE plpgsql;

ALTER TABLE carnes_kits DROP CONSTRAINT IF EXISTS ck_carnes_kits_costo_inicial;
ALTER TABLE carnes_kits DROP COLUMN IF EXISTS costo_inicial;

COMMIT;

-- Verificación: no debe devolver filas.
SELECT column_name FROM information_schema.columns
 WHERE table_name = 'carnes_kits' AND column_name = 'costo_inicial';
