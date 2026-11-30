-- =============================================================================
-- Migration 048: el corte cierra el vínculo automático de la preliquidación de talleres
-- =============================================================================
--
-- Reglas nuevas:
--   1. El vínculo AUTOMÁTICO (al finalizar una recepción) se cierra en el corte efectivo de la
--      preliquidación (corte_manual, o 21:30 Bogotá del primer ingreso). Una recepción cerrada en o
--      después del corte no entra sola: queda pendiente de vincular. El vínculo MANUAL del admin
--      (POST /:id/recepciones) no cambia.
--   2. Se puede crear una preliquidación nueva de la especie en cuanto pasó el corte de la anterior.
--      Antes regía "ventana_fin >= now()" (la ventana llega hasta el fin del día siguiente).
--   3. El barrido que sigue a una extensión del corte vincula las recepciones que el cierre dejó fuera. Su
--      límite inferior (carnes_preliquidaciones.barrido_desde) se fija la PRIMERA vez que el corte se extiende
--      pasado el corte vigente (= ese corte) y nunca se mueve después (solo más atrás, con LEAST): guardar de
--      nuevo el cierre reanuda el barrido (presupuesto agotado, tope de 200, rechazos transitorios) sin recoger
--      las recepciones cerradas antes del primer cierre, que un admin pudo desvincular a propósito.
--   4. El admin puede mover el corte también de una preliquidación YA liquidada (abierta) para dejar
--      entrar a las recepciones que llegaron tarde; no se permite si otra preliquidación abierta de la
--      especie, creada después, sigue vigente (resultado corte_solapa).
--
-- Qué hace (CREATE OR REPLACE; cada función parte de su última versión, solo cambia lo indicado):
--   * carnes_preliquidaciones.barrido_desde TIMESTAMPTZ NULL  NUEVA columna (ver regla 3).
--   * carnes_preliq_corte_efectivo(fecha, corte_manual)  NUEVA: misma regla que corteEfectivo de JS.
--   * carnes_preliq_crear         (base 039): reemplaza la guarda abierta_en_curso por una basada en el
--                                  corte (sin primer ingreso, o aún antes del corte efectivo).
--   * carnes_preliq_vincular      (base 043): resultado nuevo corte_cerrado cuando el plan trae
--                                  auto_instante >= corte efectivo RESULTANTE del vínculo (con la fecha de
--                                  primer ingreso del plan), revisado bajo el lock de la cabecera.
--   * carnes_preliq_fijar_corte   (base 042): acepta liquidadas abiertas (ya no devuelve ya_liquidada),
--                                  toma el lock por especie de crear, devuelve corte_solapa y no toca
--                                  servicio_precorte de una ya liquidada; fija barrido_desde (regla 3).
--
-- Contratos: mismos parámetros que antes; resultados nuevos corte_cerrado y corte_solapa.
-- SECURITY INVOKER. Idempotente. Todo o nada.
--
-- Precondición: 038-046 aplicadas (042 trae corte_manual; 043 la última vincular).
-- Orden de despliegue: ... -> 046 -> 048 -> backend nuevo.
-- Reversión: sql/048_rollback.sql.
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_name = 'carnes_preliquidaciones' AND column_name = 'corte_manual'
  ) THEN
    RAISE EXCEPTION 'Falta carnes_preliquidaciones.corte_manual. Corra sql/042_preliquidacion_corte_manual.sql antes de esta migración.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'carnes_preliq_vincular')
     OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'carnes_preliq_crear')
     OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'carnes_preliq_fijar_corte') THEN
    RAISE EXCEPTION 'Faltan carnes_preliq_crear / vincular / fijar_corte. Corra sql/039 y 042 antes de esta migración.';
  END IF;
END $$;


-- Límite inferior del barrido del corte (regla 3). NULL = la preliquidación nunca extendió un corte ya pasado.
ALTER TABLE carnes_preliquidaciones ADD COLUMN IF NOT EXISTS barrido_desde TIMESTAMPTZ;

-- carnes_preliq_corte_efectivo: misma regla que corteEfectivo de src/shared/preliquidacionTiempo.js
CREATE OR REPLACE FUNCTION carnes_preliq_corte_efectivo(p_fecha_primer_ingreso DATE, p_corte_manual TIMESTAMPTZ)
RETURNS TIMESTAMPTZ AS $fn$
  SELECT COALESCE(
    p_corte_manual,
    CASE WHEN p_fecha_primer_ingreso IS NULL THEN NULL
         ELSE (p_fecha_primer_ingreso::TIMESTAMP + interval '21 hours 30 minutes') AT TIME ZONE 'America/Bogota'
    END
  );
$fn$ LANGUAGE sql IMMUTABLE;

-- carnes_preliq_crear (base 039)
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

-- carnes_preliq_vincular (base 043)
CREATE OR REPLACE FUNCTION carnes_preliq_vincular(
  p_recepcion_id      BIGINT,
  p_preliquidacion_id BIGINT,
  p_orden_version     INTEGER,
  p_plan              JSONB
) RETURNS JSONB AS $fn$
DECLARE
  v_header    carnes_preliquidaciones%ROWTYPE;
  v_rec       carnes_recepciones%ROWTYPE;
  v_motivo    TEXT;
  v_fecha_ini DATE;
  v_fin       TIMESTAMPTZ;
  v_mueve     BOOLEAN;
  v_anterior  BOOLEAN;
  v_cand      JSONB;
  v_estado    TEXT;
  v_auto      TIMESTAMPTZ;
BEGIN
  SELECT * INTO v_header FROM carnes_preliquidaciones WHERE id = p_preliquidacion_id FOR UPDATE;
  IF NOT FOUND OR v_header.estado <> 'abierta' THEN
    RETURN jsonb_build_object('resultado', 'sin_preliquidacion');
  END IF;

  SELECT * INTO v_rec FROM carnes_recepciones WHERE id = p_recepcion_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('resultado', 'sin_recepcion');
  END IF;
  IF v_rec.preliquidacion_id IS NOT NULL THEN
    RETURN jsonb_build_object('resultado', 'ya_vinculada', 'preliquidacion_id', v_rec.preliquidacion_id);
  END IF;

  IF v_header.orden_version <> p_orden_version THEN
    RETURN jsonb_build_object('resultado', 'version_cambiada');
  END IF;

  -- Una recepción ya incluida en una liquidación legada o con una oficial vigente
  -- (por recepción o por fecha) no se vincula: entraría dos veces a SIESA.
  IF v_rec.liquidacion_id IS NOT NULL OR EXISTS (
    SELECT 1 FROM carnes_siesa_envios e
     WHERE e.tipo = 'oficial'
       AND e.estado IN ('enviando', 'ok', 'sin_confirmar')
       AND (e.recepcion_id = p_recepcion_id OR p_recepcion_id = ANY (e.recepcion_ids))
  ) THEN
    RETURN jsonb_build_object('resultado', 'oficial_legacy');
  END IF;

  v_motivo := carnes_preliq_validar_plan_sedes(p_preliquidacion_id, p_plan);
  IF v_motivo IS NOT NULL THEN
    RETURN jsonb_build_object('resultado', 'version_cambiada', 'motivo', v_motivo);
  END IF;

  -- La ventana del plan debe contener la fecha de ingreso de la recepción. Una
  -- preliquidación ya liquidada no mueve su fecha de inicio.
  --
  -- Excepción (043): con `anterior` en el plan (vínculo manual del admin) una liquidada acepta una
  -- recepción de la misma especie con ingreso hasta 2 días calendario antes de su primer ingreso, SIN
  -- mover fecha_primer_ingreso, corte ni ventana. La base revalida bajo lock lo que depende del estado.
  v_mueve := COALESCE((p_plan->>'mueve_fecha')::BOOLEAN, false);
  v_anterior := COALESCE((p_plan->>'anterior')::BOOLEAN, false);
  IF v_anterior AND (
       v_mueve
       OR v_header.liquidada_at IS NULL
       OR v_header.fecha_primer_ingreso IS NULL
       OR v_rec.especie IS DISTINCT FROM v_header.especie
       OR v_rec.fecha_ingreso >= v_header.fecha_primer_ingreso
       OR v_rec.fecha_ingreso < v_header.fecha_primer_ingreso - 2
  ) THEN
    RETURN jsonb_build_object('resultado', 'fuera_ventana');
  END IF;
  v_fecha_ini := COALESCE((p_plan->>'fecha_primer_ingreso')::DATE, v_header.fecha_primer_ingreso);
  v_fin := COALESCE((p_plan->>'ventana_fin')::TIMESTAMPTZ, v_header.ventana_fin);

  -- 048: el vínculo AUTOMÁTICO se cierra en el corte. Con auto_instante en el plan (el momento en que se
  -- cerró la recepción; el vínculo manual del admin no lo manda) la recepción no entra si ese instante es
  -- igual o posterior al corte efectivo que RESULTA del vínculo: el de la fecha de primer ingreso del plan
  -- (la de la cabecera, o la que el vínculo fija o adelanta), con el corte_manual de la cabecera si existe.
  -- Se lee aquí, bajo el lock de la cabecera: un corte movido por el admin entre la lectura de JS y esta
  -- llamada manda la base.
  v_auto := NULLIF(p_plan->>'auto_instante', '')::TIMESTAMPTZ;
  IF v_auto IS NOT NULL
     AND v_auto >= carnes_preliq_corte_efectivo(v_fecha_ini, v_header.corte_manual)
  THEN
    RETURN jsonb_build_object('resultado', 'corte_cerrado', 'preliquidacion_id', p_preliquidacion_id);
  END IF;

  IF v_fecha_ini IS NULL
     OR v_fin IS NULL
     OR (v_mueve AND v_header.liquidada_at IS NOT NULL)
     OR (NOT v_anterior AND v_rec.fecha_ingreso < v_fecha_ini)
     OR (v_rec.fecha_ingreso::TIMESTAMP AT TIME ZONE 'America/Bogota') > v_fin
  THEN
    RETURN jsonb_build_object('resultado', 'fuera_ventana');
  END IF;

  IF v_mueve OR v_header.fecha_primer_ingreso IS NULL THEN
    UPDATE carnes_preliquidaciones
       SET fecha_primer_ingreso = v_fecha_ini,
           ventana_fin = v_fin,
           version = version + 1
     WHERE id = p_preliquidacion_id;
  END IF;

  PERFORM carnes_preliq_aplicar_plan_sedes(p_preliquidacion_id, p_plan);

  v_cand := p_plan->'candidata';
  v_estado := v_cand->>'estado';
  INSERT INTO carnes_preliquidacion_sedes (
    preliquidacion_id, recepcion_id, animales, orden, estado, motivo_bloqueo
  ) VALUES (
    p_preliquidacion_id,
    p_recepcion_id,
    (v_cand->>'animales')::INTEGER,
    (v_cand->>'orden')::INTEGER,
    v_estado,
    NULLIF(v_cand->>'motivo_bloqueo', '')
  );

  -- Aquí salta el CHECK de novillos entero > 0 si la recepción no cumple.
  UPDATE carnes_recepciones SET preliquidacion_id = p_preliquidacion_id WHERE id = p_recepcion_id;

  UPDATE carnes_preliquidaciones
     SET orden_version = orden_version + 1
   WHERE id = p_preliquidacion_id;

  -- Resuelto: los avisos de "no se pudo vincular" de esta recepción ya no aplican.
  DELETE FROM carnes_preliquidacion_alertas
   WHERE enviado_ok = false
     AND evento IN ('sin_preliquidacion', 'fuera_ventana', 'oficial_legacy')
     AND sede_id = 0
     AND ocurrencia = p_recepcion_id;

  RETURN jsonb_build_object(
    'resultado', CASE WHEN v_estado = 'bloqueada' THEN 'excede' ELSE 'vinculada' END,
    'preliquidacion_id', p_preliquidacion_id,
    'restantes', p_plan->'restantes'
  );
EXCEPTION
  WHEN check_violation THEN
    RETURN jsonb_build_object('resultado', 'novillos_invalido', 'detalle', SQLERRM);
END;
$fn$ LANGUAGE plpgsql;

-- carnes_preliq_fijar_corte (base 042)
CREATE OR REPLACE FUNCTION carnes_preliq_fijar_corte(
  p_id                BIGINT,
  p_version           INTEGER,
  p_orden_version     INTEGER,
  p_corte             TIMESTAMPTZ,
  p_corte_automatico  TIMESTAMPTZ,
  p_ventana_fin       TIMESTAMPTZ,
  p_por               TEXT
) RETURNS JSONB AS $fn$
DECLARE
  v_header   carnes_preliquidaciones%ROWTYPE;
  v_anterior TIMESTAMPTZ;
  v_nuevo    TIMESTAMPTZ;
  v_especie  TEXT;
  v_otra     BIGINT;
  v_desde    TIMESTAMPTZ;
BEGIN
  IF p_corte_automatico IS NULL OR p_ventana_fin IS NULL THEN
    RETURN jsonb_build_object('resultado', 'datos_invalidos');
  END IF;

  -- 048: mismo lock por especie que carnes_preliq_crear, para que crear y extender no se crucen.
  SELECT especie INTO v_especie FROM carnes_preliquidaciones WHERE id = p_id;
  IF v_especie IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('preliq:' || v_especie));
  END IF;

  SELECT * INTO v_header FROM carnes_preliquidaciones WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR v_header.estado = 'anulada' THEN
    RETURN jsonb_build_object('resultado', 'no_encontrada');
  END IF;
  IF v_header.estado <> 'abierta' THEN
    RETURN jsonb_build_object('resultado', 'no_abierta');
  END IF;
  -- 048: una preliquidación ya liquidada (pero abierta) también admite mover su corte, para dejar
  -- entrar a las recepciones que llegaron tarde. Lo que ya se liquidó no se toca (ver servicio_precorte).

  IF v_header.version <> p_version OR v_header.orden_version <> p_orden_version THEN
    RETURN jsonb_build_object('resultado', 'version_cambiada');
  END IF;

  IF v_header.fecha_primer_ingreso IS NULL THEN
    RETURN jsonb_build_object('resultado', 'corte_sin_primer_ingreso');
  END IF;

  IF p_corte IS NOT NULL THEN
    IF p_corte <= now() THEN
      RETURN jsonb_build_object('resultado', 'corte_pasado');
    END IF;
    IF p_corte > p_corte_automatico + interval '7 days' THEN
      RETURN jsonb_build_object('resultado', 'corte_excede_limite');
    END IF;
  ELSIF p_corte_automatico <= now() THEN
    RETURN jsonb_build_object('resultado', 'corte_automatico_pasado');
  END IF;

  -- 048: no se mueve el corte si otra preliquidación abierta de la especie, creada después, sigue
  -- vigente (sin primer ingreso aún o antes de su propio corte): serían dos recibiendo a la vez.
  -- También al restablecer el automático cuando este queda después del corte vigente (extiende igual).
  IF p_corte IS NOT NULL OR p_corte_automatico > COALESCE(v_header.corte_manual, p_corte_automatico) THEN
    SELECT id INTO v_otra
      FROM carnes_preliquidaciones
     WHERE especie = v_header.especie
       AND estado = 'abierta'
       AND id > p_id
       AND (fecha_primer_ingreso IS NULL
            OR now() < carnes_preliq_corte_efectivo(fecha_primer_ingreso, corte_manual))
     ORDER BY id
     LIMIT 1;
    IF FOUND THEN
      RETURN jsonb_build_object('resultado', 'corte_solapa', 'preliquidacion_id', v_otra);
    END IF;
  END IF;

  v_anterior := COALESCE(v_header.corte_manual, p_corte_automatico);
  v_nuevo := COALESCE(p_corte, p_corte_automatico);

  UPDATE carnes_preliquidaciones
     SET corte_manual = p_corte,
         corte_manual_por = CASE WHEN p_corte IS NULL THEN NULL ELSE NULLIF(p_por, '') END,
         corte_manual_at = CASE WHEN p_corte IS NULL THEN NULL ELSE now() END,
         ventana_fin = p_ventana_fin,
         -- Regla 3: al extender un corte YA pasado, el barrido arranca en ese corte; después solo puede
         -- retroceder (LEAST ignora el NULL de la primera vez), nunca avanzar.
         barrido_desde = CASE
           WHEN v_anterior <= now() AND v_nuevo > v_anterior THEN LEAST(barrido_desde, v_anterior)
           ELSE barrido_desde
         END,
         servicio_precorte = CASE
           WHEN liquidada_at IS NULL AND servicio IS NOT NULL AND servicio_at > v_anterior AND servicio_at <= v_nuevo THEN servicio
           ELSE servicio_precorte
         END,
         servicio_precorte_at = CASE
           WHEN liquidada_at IS NULL AND servicio IS NOT NULL AND servicio_at > v_anterior AND servicio_at <= v_nuevo THEN servicio_at
           ELSE servicio_precorte_at
         END,
         version = version + 1,
         orden_version = orden_version + 1
   WHERE id = p_id
  RETURNING barrido_desde INTO v_desde;

  DELETE FROM carnes_preliquidacion_alertas
   WHERE preliquidacion_id = p_id
     AND enviado_ok = false
     AND evento = 'corrida_perdida';

  RETURN jsonb_build_object(
    'resultado', 'ok',
    'liquidada', v_header.liquidada_at IS NOT NULL,
    'corte_manual', p_corte,
    'ventana_fin', p_ventana_fin,
    'barrido_desde', v_desde
  );
END;
$fn$ LANGUAGE plpgsql;

COMMIT;

-- Verificación: deben aparecer las cuatro funciones.
SELECT proname FROM pg_proc
 WHERE proname IN ('carnes_preliq_corte_efectivo', 'carnes_preliq_crear', 'carnes_preliq_vincular', 'carnes_preliq_fijar_corte')
 ORDER BY proname;
