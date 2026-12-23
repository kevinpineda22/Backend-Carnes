-- =============================================================================
-- Migration 057: Costo inicial del kit
-- =============================================================================
--
-- siesa-pos-sync (ajuste de costos, 9:50 pm) le da entrada a un combo cuando su
-- disponible está en negativo. El costo de esa entrada es el costo promedio PROPIO del
-- combo; mientras el combo no tenga costo promedio propio (combos nuevos), se usa este
-- `costo_inicial`, que el administrador digita en la app. Sin costo propio ni inicial,
-- el flujo omite el combo y lo reporta (nunca inventa un costo).
--
--   costo_inicial  NUMERIC(14,2) NULL, en pesos (COP). NULL = sin costo inicial.
--                  Si tiene valor debe ser > 0.
--
-- Cambios:
--   1. carnes_kits.costo_inicial (+ CHECK > 0).
--   2. carnes_kit_guardar(p_id, p_datos) reemplazada (CREATE OR REPLACE) para guardarlo:
--        · clave 'costo_inicial' AUSENTE en p_datos -> no se toca (crear: queda NULL).
--        · clave presente con un número            -> se guarda.
--        · clave presente con null o ''            -> se borra (NULL).
--
-- Los valores iniciales los digita el negocio en la app (no se siembran acá). Ejemplo,
-- por si hiciera falta cargarlos a mano:
--   -- UPDATE carnes_kits SET costo_inicial = 70000 WHERE codigo_item = '18045' AND activo; -- COMBO AHORRADOR
--   -- UPDATE carnes_kits SET costo_inicial = 70000 WHERE codigo_item = '18044' AND activo; -- COMBO PICADA NAVIDEÑA
--   -- UPDATE carnes_kits SET costo_inicial = 65000 WHERE codigo_item = '18046' AND activo; -- COMBO SANCOCHO
--
-- Requiere sql/056. Idempotente. Se aplica ANTES de desplegar siesa-pos-sync y el backend.
-- Rollback: sql/057_rollback.sql.
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE carnes_kits
  ADD COLUMN IF NOT EXISTS costo_inicial NUMERIC(14,2) NULL
  CONSTRAINT ck_carnes_kits_costo_inicial CHECK (costo_inicial IS NULL OR costo_inicial > 0);

COMMENT ON COLUMN carnes_kits.costo_inicial IS
  'Costo (COP) con el que ajuste-costos da entrada al kit mientras no tenga costo promedio propio. NULL = sin costo inicial.';

CREATE OR REPLACE FUNCTION carnes_kit_guardar(p_id BIGINT, p_datos JSONB)
RETURNS JSONB AS $fn$
DECLARE
  v_id      BIGINT;
  v_codigo  TEXT := btrim(COALESCE(p_datos->>'codigo_item', ''));
  v_activo  BOOLEAN;
  v_costo   NUMERIC(14,2);
  -- ¿vino la clave? Ausente = no se toca; null explícito = se borra el costo inicial.
  v_tiene_costo BOOLEAN := COALESCE(p_datos ? 'costo_inicial', false);
  v_por     TEXT := NULLIF(btrim(COALESCE(p_datos->>'por', '')), '');
  v_comps   JSONB := p_datos->'componentes';
  v_restr   TEXT;
BEGIN
  -- El cast va acá y no en DECLARE: un valor inválido cae en el handler de datos_invalidos.
  v_activo := NULLIF(p_datos->>'activo', '')::BOOLEAN;
  IF v_tiene_costo THEN
    v_costo := NULLIF(btrim(COALESCE(p_datos->>'costo_inicial', '')), '')::NUMERIC;
  END IF;

  IF p_datos IS NULL OR jsonb_typeof(v_comps) IS DISTINCT FROM 'array' OR jsonb_array_length(v_comps) = 0 THEN
    RETURN jsonb_build_object('resultado', 'datos_invalidos', 'detalle', 'componentes');
  END IF;

  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_comps) c WHERE btrim(COALESCE(c->>'codigo_item', '')) = v_codigo
  ) THEN
    RETURN jsonb_build_object('resultado', 'kit_circular');
  END IF;

  IF p_id IS NULL THEN
    INSERT INTO carnes_kits (codigo_item, descripcion, activo, costo_inicial, creado_por, actualizado_por)
    VALUES (v_codigo, btrim(COALESCE(p_datos->>'descripcion', '')), COALESCE(v_activo, true), v_costo, v_por, v_por)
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
           costo_inicial   = CASE WHEN v_tiene_costo THEN v_costo ELSE costo_inicial END,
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

COMMIT;

-- Verificación: debe devolver la columna y la función.
SELECT 'columna' AS tipo, column_name AS nombre
  FROM information_schema.columns
 WHERE table_name = 'carnes_kits' AND column_name = 'costo_inicial'
UNION ALL
SELECT 'funcion', proname FROM pg_proc WHERE proname = 'carnes_kit_guardar'
 ORDER BY 1, 2;
