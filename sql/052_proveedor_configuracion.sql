-- =============================================================================
-- Migration 052: configuración por proveedor (tipo de documento, descuentos,
--                devoluciones y plantilla libre)
-- =============================================================================
--
-- Un proveedor de carnes puede necesitar un trato distinto al normal. El primero
-- es "PVARIOS-CARNES" (NIT "PVARIOS-CARNES", sucursal 001), que se crea desde el
-- admin con estas opciones y NO se siembra acá:
--
--   tipo_docto            Tipo de documento de la ENTRADA a SIESA. 'CEA' (el de
--                         siempre) o 'DSE' (documento soporte). El conector es el
--                         mismo (256783): solo cambia `TIPO_DOCTO`.
--   permite_descuentos    false: la recepción no admite descuento global ni por
--                         renglón.
--   permite_devoluciones  false: la recepción no admite cantidad devuelta y nunca
--                         se arma la nota crédito (CDP).
--   plantilla_libre       true: el proveedor no tiene plantilla fija
--                         (carnes_proveedor_equivalencias); el recibidor agrega
--                         los cortes que llegan ("cortes adicionales").
--
-- ─── Qué cambia ──────────────────────────────────────────────────────────────
--
--   carnes_proveedores            las cuatro columnas (la configuración vigente).
--   carnes_proveedor_recepciones  las MISMAS cuatro columnas como FOTO al abrir la
--                                 recepción (igual que `descuento_pct` o
--                                 `proveedor_nit`): cambiar el proveedor no altera
--                                 una recepción ya abierta, y el reintento o la
--                                 anulación de una recepción vieja usan el tipo de
--                                 documento con el que nació.
--
-- Los valores por defecto son los del comportamiento actual (CEA, con descuentos,
-- con devoluciones, con plantilla), así que todo lo existente queda como estaba.
--
-- ─── Orden de despliegue ─────────────────────────────────────────────────────
--
--   1. sql/052_proveedor_configuracion.sql   ← esta, ANTES del backend nuevo
--   2. Backend
--   3. Frontend
--
-- El backend nuevo lee estas columnas: sin la migración responde 503 con el
-- nombre del archivo. El backend anterior sigue funcionando con la migración ya
-- corrida (es solo aditiva).
--
-- Idempotente: se puede correr más de una vez.
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE carnes_proveedores
  ADD COLUMN IF NOT EXISTS tipo_docto           VARCHAR(3) NOT NULL DEFAULT 'CEA',
  ADD COLUMN IF NOT EXISTS permite_descuentos   BOOLEAN    NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS permite_devoluciones BOOLEAN    NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS plantilla_libre      BOOLEAN    NOT NULL DEFAULT false;

ALTER TABLE carnes_proveedor_recepciones
  ADD COLUMN IF NOT EXISTS tipo_docto           VARCHAR(3) NOT NULL DEFAULT 'CEA',
  ADD COLUMN IF NOT EXISTS permite_descuentos   BOOLEAN    NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS permite_devoluciones BOOLEAN    NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS plantilla_libre      BOOLEAN    NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ck_carnes_proveedores_tipo_docto'
  ) THEN
    ALTER TABLE carnes_proveedores
      ADD CONSTRAINT ck_carnes_proveedores_tipo_docto
      CHECK (tipo_docto IN ('CEA', 'DSE'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ck_carnes_prov_rec_tipo_docto'
  ) THEN
    ALTER TABLE carnes_proveedor_recepciones
      ADD CONSTRAINT ck_carnes_prov_rec_tipo_docto
      CHECK (tipo_docto IN ('CEA', 'DSE'));
  END IF;
END $$;

COMMIT;
