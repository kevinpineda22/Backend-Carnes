-- =============================================================================
-- Migration 054: bonificación de jamonada (cantidades decimales en kilos)
-- =============================================================================
--
-- La bonificación ahora admite JAMONADA KILO (ítem 15238, unidad KL), cuya
-- cantidad lleva decimales (hasta 3). `carnes_bonificaciones.cantidad` pasa de
-- INTEGER a NUMERIC(10,3) y su CHECK de `BETWEEN 1 AND 500` a `> 0 AND <= 500`.
-- Los topes por producto (chorizo entero 1..500, jamonada 0.001..200 kg) los
-- valida el backend.
--
-- ORDEN DE DESPLIEGUE: correr este SQL ANTES de desplegar el backend. El código
-- nuevo funciona con la columna ya cambiada; el chorizo también funciona con la
-- columna vieja, pero la jamonada (decimales) no se podría guardar.
--
-- Los enteros existentes se convierten sin pérdida. `costo_unitario` ya guarda el
-- costo usado (fijo para el chorizo, promedio de SIESA para la jamonada).
--
-- Requiere sql/047. Idempotente. Rollback: sql/054_rollback.sql.
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';

-- El CHECK de 047 no tiene nombre propio: Postgres lo nombra carnes_bonificaciones_cantidad_check.
ALTER TABLE carnes_bonificaciones DROP CONSTRAINT IF EXISTS carnes_bonificaciones_cantidad_check;

ALTER TABLE carnes_bonificaciones
  ALTER COLUMN cantidad TYPE NUMERIC(10,3);

ALTER TABLE carnes_bonificaciones DROP CONSTRAINT IF EXISTS ck_carnes_bonificaciones_cantidad;
ALTER TABLE carnes_bonificaciones
  ADD CONSTRAINT ck_carnes_bonificaciones_cantidad CHECK (cantidad > 0 AND cantidad <= 500);

COMMIT;
