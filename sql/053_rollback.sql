-- =============================================================================
-- ROLLBACK de sql/053_preliquidacion_kilos_totales.sql
-- =============================================================================
--
-- NO es una migración del despliegue normal. Restaura:
--   * carnes_preliq_crear                  a su versión de sql/048 (sin kilos_totales);
--   * carnes_preliq_recalcular_no_enviadas a su versión de sql/041 (sin kilos_totales en p_cambios);
--   y elimina el CHECK y la columna carnes_preliquidaciones.kilos_totales.
--
-- Antes de correrlo: desplegar un backend que no lea ni escriba kilos_totales. OJO: las preliquidaciones de res que
-- ya tengan kilos totales cargados pierden ese dato y vuelven a repartir por animales; las sedes ya costeadas con
-- reparto por kilos conservan su monto y solo se recosteará lo que no se haya enviado, así que conviene recalcular
-- antes (sin cambios) o dejar el dato escrito aparte.
--
-- Idempotente (CREATE OR REPLACE / IF EXISTS) y todo o nada. lock_timeout de 5s.
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION carnes_preliq_crear(p_especie TEXT, p_datos JSONB)
RETURNS JSONB AS $fn$
DECLARE
  v_config   NUMERIC;
  v_abierta  BIGINT;
  v_id       BIGINT;
  v_saldos   INTEGER;
  v_servicio NUMERIC;
  v_precorte NUMERIC;
BEGIN
  IF p_especie IS NULL OR p_especie NOT IN ('res', 'cerdo') THEN
    RETURN jsonb_build_object('resultado', 'datos_invalidos', 'motivo', 'especie');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('preliq:' || p_especie));

  SELECT servicio_por_animal INTO v_config
    FROM carnes_preliquidacion_config
   WHERE especie = p_especie;
  IF NOT FOUND OR v_config <= 0 THEN
    RETURN jsonb_build_object('resultado', 'config_servicio_cero');
  END IF;

  SELECT id INTO v_abierta
    FROM carnes_preliquidaciones
   WHERE especie = p_especie
     AND estado = 'abierta'
     AND (fecha_primer_ingreso IS NULL
          OR now() < carnes_preliq_corte_efectivo(fecha_primer_ingreso, corte_manual))
   ORDER BY id
   LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object('resultado', 'abierta_en_curso', 'preliquidacion_id', v_abierta);
  END IF;

  v_servicio := NULLIF(p_datos->>'servicio', '')::NUMERIC;
  v_precorte := NULLIF(p_datos->>'servicio_precorte', '')::NUMERIC;

  INSERT INTO carnes_preliquidaciones (
    especie, animales, animal_en_pie, servicio, servicio_at, servicio_precorte, servicio_precorte_at,
    servicio_por_animal, tercero_id, creado_por
  ) VALUES (
    p_especie,
    (p_datos->>'animales')::INTEGER,
    COALESCE(NULLIF(p_datos->>'animal_en_pie', '')::NUMERIC, 0),
    v_servicio,
    CASE WHEN v_servicio IS NOT NULL THEN now() END,
    v_precorte,
    CASE WHEN v_precorte IS NOT NULL THEN now() END,
    v_config,
    COALESCE(NULLIF(p_datos->>'tercero_id', ''), 'frigorifico'),
    NULLIF(p_datos->>'creado_por', '')
  )
  RETURNING id INTO v_id;

  -- Los saldos que esperaban una preliquidación de esta especie se adjuntan a la nueva.
  UPDATE carnes_preliquidacion_saldos
     SET destino_preliquidacion_id = v_id
   WHERE destino_preliquidacion_id IS NULL
     AND especie = p_especie
     AND estado = 'pendiente';
  GET DIAGNOSTICS v_saldos = ROW_COUNT;

  RETURN jsonb_build_object('resultado', 'ok', 'preliquidacion_id', v_id, 'saldos_adjuntos', v_saldos);
EXCEPTION
  WHEN check_violation OR not_null_violation OR invalid_text_representation THEN
    RETURN jsonb_build_object('resultado', 'datos_invalidos', 'detalle', SQLERRM);
END;
$fn$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION carnes_preliq_recalcular_no_enviadas(
  p_id      BIGINT,
  p_version INTEGER,
  p_cambios JSONB,
  p_plan    JSONB,
  p_por     TEXT,
  p_motivo  TEXT
) RETURNS JSONB AS $fn$
DECLARE
  v_header      carnes_preliquidaciones%ROWTYPE;
  v_cambios     JSONB;
  v_hay_cambios BOOLEAN;
  v_clave       TEXT;
  v_invalido    TEXT;
  v_orden_nueva INTEGER;
  v_version     INTEGER;
  v_marcadas    JSONB;
  v_neto        NUMERIC := 0;
  v_hay_pendiente BOOLEAN := false;
  v_saldo       RECORD;
  v_aviso       TEXT := NULL;
BEGIN
  v_cambios := COALESCE(p_cambios, '{}'::jsonb);
  IF jsonb_typeof(v_cambios) <> 'object' THEN
    RETURN jsonb_build_object('resultado', 'datos_invalidos');
  END IF;
  FOR v_clave IN SELECT jsonb_object_keys(v_cambios) LOOP
    IF v_clave NOT IN ('animales', 'animal_en_pie', 'servicio_por_animal', 'tercero_id', 'gastos', 'retomas') THEN
      RETURN jsonb_build_object('resultado', 'cambios_invalidos', 'campo', v_clave);
    END IF;
  END LOOP;
  v_hay_cambios := v_cambios <> '{}'::jsonb;
  IF v_hay_cambios AND NULLIF(btrim(COALESCE(p_motivo, '')), '') IS NULL THEN
    RETURN jsonb_build_object('resultado', 'motivo_requerido');
  END IF;

  SELECT * INTO v_header FROM carnes_preliquidaciones WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('resultado', 'no_encontrada');
  END IF;
  IF v_header.estado <> 'abierta' THEN
    RETURN jsonb_build_object('resultado', 'no_abierta');
  END IF;
  IF v_header.liquidada_at IS NULL THEN
    RETURN jsonb_build_object('resultado', 'no_liquidada');
  END IF;

  IF v_header.version <> p_version
     OR v_header.orden_version IS DISTINCT FROM NULLIF(p_plan->>'orden_version', '')::INTEGER
  THEN
    RETURN jsonb_build_object('resultado', 'version_cambiada');
  END IF;

  v_invalido := carnes_preliq_validar_plan_sedes(p_id, p_plan);
  IF v_invalido IS NOT NULL THEN
    RETURN jsonb_build_object('resultado', 'version_cambiada', 'motivo', v_invalido);
  END IF;

  -- Cambiar el servicio aplicado deja desactualizada la alterna y su saldo (se calcularon contra el valor
  -- anterior y la alterna es idempotente por servicio_at). Se revalida bajo el lock de la cabecera, que
  -- también toma `carnes_preliq_registrar_alterna`: no hay carrera con una alterna recién registrada.
  -- Solo bloquea si el neto vigente (en centavos) no es cero y queda algún saldo pendiente (se puede
  -- descartar o mover). Si todo lo vigente ya se aplicó (el dinero entró a otra preliquidación) no hay nada
  -- que el usuario pueda corregir: se permite y se devuelve el aviso `saldo_alterna_aplicado`.
  IF p_plan ? 'servicio_aplicado'
     AND (p_plan->>'servicio_aplicado')::NUMERIC IS DISTINCT FROM v_header.servicio_aplicado
  THEN
    -- Los valores son NUMERIC con 2 decimales (centavos exactos): se acumulan en un lazo, sin agregados (R8).
    FOR v_saldo IN
      SELECT valor, estado FROM carnes_preliquidacion_saldos
       WHERE origen_preliquidacion_id = p_id AND alterna_id IS NOT NULL AND estado IN ('pendiente', 'aplicado')
    LOOP
      v_neto := v_neto + v_saldo.valor;
      IF v_saldo.estado = 'pendiente' THEN v_hay_pendiente := true; END IF;
    END LOOP;
    IF v_neto <> 0 THEN
      IF v_hay_pendiente THEN
        RETURN jsonb_build_object('resultado', 'saldo_alterna_vigente');
      END IF;
      v_aviso := 'saldo_alterna_aplicado';
    END IF;
  END IF;

  -- Orden de bloqueo: cabecera (ya tomada) -> sedes.
  PERFORM 1 FROM carnes_preliquidacion_sedes WHERE preliquidacion_id = p_id FOR UPDATE;

  UPDATE carnes_preliquidaciones
     SET animales = CASE WHEN v_cambios ? 'animales' THEN (v_cambios->>'animales')::INTEGER ELSE animales END,
         animal_en_pie = CASE WHEN v_cambios ? 'animal_en_pie' THEN (v_cambios->>'animal_en_pie')::NUMERIC ELSE animal_en_pie END,
         servicio_por_animal = CASE WHEN v_cambios ? 'servicio_por_animal' THEN (v_cambios->>'servicio_por_animal')::NUMERIC ELSE servicio_por_animal END,
         tercero_id = CASE WHEN v_cambios ? 'tercero_id' THEN COALESCE(NULLIF(v_cambios->>'tercero_id', ''), tercero_id) ELSE tercero_id END,
         servicio_aplicado = CASE WHEN p_plan ? 'servicio_aplicado' THEN (p_plan->>'servicio_aplicado')::NUMERIC ELSE servicio_aplicado END,
         gasto_total_aplicado = CASE WHEN p_plan ? 'gasto_total' THEN (p_plan->>'gasto_total')::NUMERIC ELSE gasto_total_aplicado END,
         costo_por_animal = CASE WHEN p_plan ? 'costo_por_animal' THEN (p_plan->>'costo_por_animal')::NUMERIC ELSE costo_por_animal END,
         version = CASE WHEN v_hay_cambios THEN version + 1 ELSE version END,
         orden_version = orden_version + 1
   WHERE id = p_id
  RETURNING orden_version, version INTO v_orden_nueva, v_version;

  IF v_cambios ? 'gastos' THEN
    DELETE FROM carnes_preliquidacion_gastos WHERE preliquidacion_id = p_id;
    INSERT INTO carnes_preliquidacion_gastos (preliquidacion_id, concepto, valor, signo, orden)
    SELECT p_id,
           g.valor->>'concepto',
           (g.valor->>'valor')::NUMERIC,
           COALESCE((g.valor->>'signo')::SMALLINT, 1),
           g.n::INTEGER
      FROM jsonb_array_elements(v_cambios->'gastos') WITH ORDINALITY AS g(valor, n);
  END IF;

  IF v_cambios ? 'retomas' THEN
    DELETE FROM carnes_preliquidacion_retomas WHERE preliquidacion_id = p_id;
    INSERT INTO carnes_preliquidacion_retomas (
      preliquidacion_id, vicera_item_id, nombre, unidad, kilos, precio, precio_catalogo, orden
    )
    SELECT p_id,
           NULLIF(r.valor->>'vicera_item_id', '')::BIGINT,
           r.valor->>'nombre',
           COALESCE(NULLIF(r.valor->>'unidad', ''), 'KL'),
           COALESCE(NULLIF(r.valor->>'kilos', '')::NUMERIC, 0),
           COALESCE(NULLIF(r.valor->>'precio', '')::NUMERIC, 0),
           COALESCE(NULLIF(r.valor->>'precio_catalogo', '')::NUMERIC, 0),
           r.n::INTEGER
      FROM jsonb_array_elements(v_cambios->'retomas') WITH ORDINALITY AS r(valor, n);
  END IF;

  PERFORM carnes_preliq_aplicar_plan_sedes(p_id, p_plan);

  -- Las sedes ya enviadas conservan sus montos: solo se marcan para revisión.
  WITH marcadas AS (
    UPDATE carnes_preliquidacion_sedes
       SET requiere_correccion = true,
           correccion_orden_version = v_orden_nueva,
           version = version + 1
     WHERE preliquidacion_id = p_id
       AND estado IN ('enviando', 'enviada', 'sin_confirmar')
    RETURNING id, version
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object('sede_id', id, 'sede_version', version) ORDER BY id), '[]'::jsonb)
    INTO v_marcadas
    FROM marcadas;

  RETURN jsonb_build_object(
    'resultado', 'ok',
    'version', v_version,
    'orden_version', v_orden_nueva,
    'sedes_marcadas', v_marcadas,
    'por', p_por,
    'aviso', v_aviso
  );
EXCEPTION
  WHEN check_violation OR not_null_violation OR invalid_text_representation OR numeric_value_out_of_range THEN
    RETURN jsonb_build_object('resultado', 'datos_invalidos', 'detalle', SQLERRM);
END;
$fn$ LANGUAGE plpgsql;

ALTER TABLE carnes_preliquidaciones DROP CONSTRAINT IF EXISTS carnes_preliquidaciones_kilos_totales_check;
ALTER TABLE carnes_preliquidaciones DROP COLUMN IF EXISTS kilos_totales;

COMMIT;
