-- =============================================================================
-- Migration 049: recepciones de talleres "solo vísceras" (vísceras anticipadas de res)
-- =============================================================================
--
-- Caso de uso: a una sede llegan solo las vísceras de res y el taller (los cortes) llega días después,
-- en otra entrega que puede traer varias sedes. Las vísceras se ingresan a SIESA al cerrar su recepción
-- (CEI de vísceras, como siempre) y la preliquidación del taller las suma a su utilidad total.
--
-- Qué hace:
--   * carnes_recepciones.solo_visceras BOOLEAN NOT NULL DEFAULT false  NUEVA columna.
--     - true: la recepción no pide novillos ni cortes, no se vincula al cerrarse y no ocupa una sede de
--       la preliquidación. Se asocia a una preliquidación de res con `preliquidacion_id` (sin fila en
--       carnes_preliquidacion_sedes): al crear la preliquidación (barrido) o a mano desde el panel.
--   * Índice parcial para leer las pendientes (sin preliquidación) de forma barata.
--
-- No cambia ninguna RPC. Las filas existentes quedan con false (comportamiento de siempre).
--
-- Orden de despliegue: ... -> 048 -> 049 -> backend con `solo_visceras` (el backend lee la columna en
-- cada lectura de recepciones: desplegarlo antes de esta migración rompe las lecturas).
-- Reversión: sql/049_rollback.sql.
--
-- Idempotente (IF NOT EXISTS) y todo o nada. lock_timeout de 5s.
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE carnes_recepciones
  ADD COLUMN IF NOT EXISTS solo_visceras BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN carnes_recepciones.solo_visceras IS
  'Recepción de res con solo vísceras (anticipadas al taller). Sin novillos ni cortes; se asocia a una preliquidación por preliquidacion_id, sin sede.';

CREATE INDEX IF NOT EXISTS carnes_recepciones_solo_visceras_pendientes_idx
  ON carnes_recepciones (especie, fecha_ingreso)
  WHERE solo_visceras AND preliquidacion_id IS NULL;

COMMIT;
