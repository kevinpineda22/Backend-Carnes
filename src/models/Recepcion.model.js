import { supabase } from "../config/supabase.js";
import { createError } from "../middleware/errorHandler.js";
import * as SedeModel from "./Sede.model.js";
import * as PlantillaModel from "./Plantilla.model.js";
import * as SiesaEnvioModel from "./SiesaEnvio.model.js";
import * as DesposteModel from "./Desposte.model.js";
import {
  ESTADOS,
  validarTransicion,
  puedeEditarCantidades,
  puedeCorregirComoAdmin,
} from "../shared/estados.js";
import { hoyBogota } from "../shared/fechaBogota.js";
import { centavosATexto } from "../shared/preliquidacionCosteo.js";
import { valorVicerasSede } from "../shared/preliquidacionFuentes.js";
import { puedeEliminarRecepcion } from "../shared/eliminacionAdmin.js";
import * as PreliquidacionModel from "./Preliquidacion.model.js";
import { encolarAlerta } from "../services/preliquidacionAlertas.js";
import { exigirSinPreliquidacion, preliquidacionIdDeRecepcion, preliquidacionIdsDeRecepciones } from "./PreliquidacionGuardas.model.js";
import { recalcularVicerasPorNovillo, cantidadPorNovillo } from "../shared/visceras.js";
import { COLUMNAS_RECEPCION, COLUMNAS_FIRMA_RECIBIDOR } from "../shared/recepcionColumnas.js";
import { armarRecibidor, idRecibidorListado, validarFirma } from "../shared/finalizarProveedor.js";
import * as RecibidorModel from "./Recibidor.model.js";
import { agruparPor, enLotes } from "../shared/adminProveedor.js";
import { validarNovillosCierre } from "../shared/novillosObligatorio.js";
import { validarSoloVisceras } from "../shared/soloVisceras.js";
import {
  COLUMNAS_HISTORIAL_TALLERES,
  COLUMNAS_ITEMS_HISTORIAL_TALLERES,
  RECEPCIONES_POR_CONSULTA_ITEMS_HISTORIAL,
  armarFilaTalleres,
  escaparParaIlike,
  filtrarHistorial,
  paginar,
} from "../shared/historialRecibidor.js";

const TABLE = "carnes_recepciones";
const TABLE_ITEMS = "carnes_recepcion_items";

/**
 * La cabecera siempre viaja con su sede: el front nunca muestra un id pelado.
 *
 * Columnas nombradas, no `*`: así `firma_data` y `recibidor_cedula` (sql/027) no
 * salen en listados ni en la lectura del recibidor. Ver `shared/recepcionColumnas.js`.
 */
const SELECT_CABECERA = `
  ${COLUMNAS_RECEPCION},
  sede:carnes_sedes ( id, codigo_co, nombre )
`;

// ─── Lectura ───────────────────────────────────────────────────────────────

/** Una recepción con todos sus renglones, en el orden en que los ve el recibidor. */
export async function obtener(id, db = supabase) {
  const { data, error } = await db
    .from(TABLE)
    .select(SELECT_CABECERA)
    .eq("id", id)
    .maybeSingle();
  if (error) throw new Error(`Error al leer la recepción: ${error.message}`);
  if (!data) throw createError(404, "Recepción no encontrada.");

  const { data: items, error: errorItems } = await db
    .from(TABLE_ITEMS)
    .select("*")
    .eq("recepcion_id", id)
    .order("tipo")
    .order("orden")
    .order("id");
  if (errorItems) {
    throw new Error(`Error al leer los renglones: ${errorItems.message}`);
  }

  return { ...data, items: items || [] };
}

/**
 * `obtener` + quién recibió y su firma. SOLO para el detalle del admin.
 *
 * La firma pesa y la cédula es un dato personal: se piden aparte, con una lectura
 * propia, para que nada más las arrastre. Tolera que sql/027 no se haya corrido:
 * sin las columnas devuelve la recepción sin recibidor ("Sin firma" en el front)
 * en vez de tumbar el detalle.
 */
export async function obtenerDetalleAdmin(id) {
  const base = await obtener(id);
  // Solo un taller de res puede tener vísceras asociadas: cerdo y solo vísceras se ahorran las lecturas.
  const recepcion = base.especie === "res" && !base.solo_visceras ? { ...base, ...(await viscerasAsociadasDeTaller(id)) } : base;

  const { data, error } = await supabase
    .from(TABLE)
    .select(COLUMNAS_FIRMA_RECIBIDOR)
    .eq("id", id)
    .maybeSingle();
  if (error) {
    if (esColumnaFaltante(error, "recibidor_") || esColumnaFaltante(error, "firma_data")) {
      console.warn("⚠️  Faltan las columnas del recibidor — corré sql/027_firma_recibidor_talleres.sql.");
      return recepcion;
    }
    throw new Error(`Error al leer la firma del recibidor: ${error.message}`);
  }
  return { ...recepcion, ...(data || {}) };
}

/**
 * Para el detalle del admin de un taller de res: las vísceras anticipadas ya asociadas a él (origen, CEI en SIESA,
 * cada víscera con su valor y el subtotal), para que se vea que sus propias vísceras no se ingresan (las reemplazan).
 * Solo lectura; una recepción que no es taller de res, sin asociadas, o un fallo de lectura no agregan nada.
 */
async function viscerasAsociadasDeTaller(id) {
  try {
    const { asociadas } = await viscerasAnticipadasDeTaller(id);
    return asociadas.length ? { visceras_anticipadas: asociadas } : {};
  } catch (error) {
    console.warn(`No se pudieron leer las vísceras asociadas del taller ${id}: ${error?.message}`);
    return {};
  }
}

/**
 * Listado para el panel del admin.
 *
 * `estado` acepta varios separados por coma porque la pantalla natural del admin
 * es "lo que tengo pendiente" — Recibido y Rechazado a la vez — y no una lista
 * por estado.
 */
export async function listar({
  estado,
  especie,
  sede_id,
  liquidacion_id,
  desde,
  hasta,
  limite = 100,
} = {}) {
  let q = supabase
    .from(TABLE)
    .select(SELECT_CABECERA)
    .order("fecha_ingreso", { ascending: false })
    .order("id", { ascending: false })
    .limit(Math.min(Number(limite) || 100, 500));

  if (estado) {
    const estados = String(estado)
      .split(",")
      .map((e) => e.trim())
      .filter(Boolean);
    q = estados.length > 1 ? q.in("estado", estados) : q.eq("estado", estados[0]);
  }
  if (especie) q = q.eq("especie", especie);
  if (sede_id) q = q.eq("sede_id", sede_id);
  if (liquidacion_id) q = q.eq("liquidacion_id", liquidacion_id);
  if (desde) q = q.gte("fecha_ingreso", desde);
  if (hasta) q = q.lte("fecha_ingreso", hasta);

  const { data, error } = await q;
  if (error) throw new Error(`Error al listar recepciones: ${error.message}`);
  const filas = data || [];
  if (!filas.length) return filas;

  // `preliquidacion_id` no está en SELECT_CABECERA (ver PreliquidacionGuardas.model.js): una sola
  // lectura para toda la página. Un fallo se propaga como el de cualquier otra lectura; sin la
  // columna (antes de sql/038) el helper devuelve un mapa vacío y todas quedan en null.
  const vinculos = await preliquidacionIdsDeRecepciones(filas.map((f) => f.id));
  // Las de solo vísceras (pocas) llevan el estado de su CEI en SIESA para que la bandeja diga si ya están ingresadas.
  const cei = new Map(
    await Promise.all(
      filas
        .filter((f) => f.solo_visceras)
        .map(async (f) => [String(f.id), await SiesaEnvioModel.estadoCeiVisceras(f.id).catch(() => null)]),
    ),
  );
  return filas.map((f) => ({
    ...f,
    preliquidacion_id: vinculos.get(String(f.id)) ?? null,
    ...(f.solo_visceras ? { visceras_siesa: cei.get(String(f.id)) ?? null } : {}),
  }));
}

/**
 * "Mi historial" del recibidor: las recepciones de Talleres que hizo `correo`,
 * de la más reciente a la más antigua, sin borradores.
 *
 * Una consulta para las cabeceras y otra por tanda de renglones (nunca una por
 * recepción). `ilike` con el correo escapado compara sin importar mayúsculas; el
 * filtro en JS es la red de seguridad por si algún comodín se colara. Sin firma ni
 * cédula: las columnas se nombran en `shared/historialRecibidor.js`.
 *
 * @returns {{ recepciones: object[], hay_mas: boolean }}
 */
export async function listarMias({ correo, desde, hasta, limite, offset = 0 }) {
  const { data, error } = await supabase
    .from(TABLE)
    .select(COLUMNAS_HISTORIAL_TALLERES)
    .ilike("recibido_por", escaparParaIlike(correo))
    .neq("estado", ESTADOS.BORRADOR)
    .gte("fecha_ingreso", desde)
    .lte("fecha_ingreso", hasta)
    .order("fecha_ingreso", { ascending: false })
    .order("id", { ascending: false })
    .range(offset, offset + limite);
  if (error) throw new Error(`Error al leer tu historial: ${error.message}`);

  const { filas, hay_mas } = paginar(data || [], limite);
  const cabeceras = filtrarHistorial(filas, correo);
  if (!cabeceras.length) return { recepciones: [], hay_mas };

  const respuestas = await Promise.all(
    enLotes(
      cabeceras.map((c) => c.id),
      RECEPCIONES_POR_CONSULTA_ITEMS_HISTORIAL,
    ).map((lote) =>
      supabase
        .from(TABLE_ITEMS)
        .select(COLUMNAS_ITEMS_HISTORIAL_TALLERES)
        .in("recepcion_id", lote)
        .gt("cantidad", 0),
    ),
  );
  const items = [];
  for (const { data: filasItems, error: errorItems } of respuestas) {
    if (errorItems) throw new Error(`Error al leer los renglones: ${errorItems.message}`);
    items.push(...(filasItems || []));
  }
  const itemsPor = agruparPor(items, "recepcion_id");
  const referencias = await SiesaEnvioModel.referenciasInicialesDe(cabeceras.map((c) => c.id));

  return {
    recepciones: cabeceras.map((cabecera) =>
      armarFilaTalleres({
        cabecera,
        items: itemsPor[String(cabecera.id)] || [],
        referencia: referencias.get(String(cabecera.id)),
      }),
    ),
    hay_mas,
  };
}

// ─── Apertura ──────────────────────────────────────────────────────────────

/**
 * Arma los renglones iniciales copiando la plantilla activa de la especie.
 *
 * Se COPIAN, no se referencian: `costo_base` queda congelado en el renglón. Si
 * el admin corrige un precio la semana que viene, esta recepción tiene que
 * seguir valiendo lo que valía el día que llegó la carne.
 *
 * Todos arrancan en cantidad 0 y el recibidor solo escribe donde llegó algo. Es
 * más rápido que buscar y agregar ítem por ítem, y —más importante— deja ver de
 * un vistazo QUÉ NO LLEGÓ: un renglón en cero es información; un renglón ausente
 * es una duda.
 */
async function renglonesDesdePlantilla(especie, novillos = 0) {
  // CERDO no materializa retomas/vísceras en la recepción: las carga el admin una
  // sola vez por entrega en el panel «Retomas de la entrega» de la liquidación
  // (sql/024, Liquidacion.model.js#guardarRetomas). Res sigue igual. Las
  // recepciones de cerdo YA abiertas conservan los renglones que tengan.
  const [items, viceras] = await Promise.all([
    PlantillaModel.listar("items", especie),
    especie === "cerdo" ? [] : PlantillaModel.listar("viceras", especie),
  ]);

  const filas = items.map((i) => ({
    tipo: "carne",
    plantilla_item_id: i.id,
    codigo_item: i.codigo_item,
    codigo_tabla: i.codigo_tabla,
    descripcion: i.descripcion,
    orden: i.orden,
    cantidad: 0,
    costo_base: i.costo_base,
    // Explícitos, NO por el default de la columna: estas filas se insertan en el
    // mismo lote que las vísceras, que sí traen `unidad` y `factor_novillo`.
    // En un insert de varias filas Supabase arma la unión de las columnas y a la
    // fila a la que le falta una le manda NULL —no el DEFAULT 'KL'—, y
    // `unidad` es NOT NULL: abrir una recepción fallaba con un 500.
    unidad: "KL",
    factor_novillo: null,
  }));

  // Qué vísceras tienen renglón en la recepción (sql/017): las de bloque
  // 'bonificacion' (se pesan/cuentan y descuentan — Viceras, Mondongo, Lengua,
  // Chunchulla, Entrañita) Y las 'informativo' que IGUAL van a SIESA o tienen
  // factor — hoy son las mismas seis (Higado, Riñon, Corazon, Bofe, Pajarilla,
  // Punta de falda): tienen código y factor, así que se calculan solas y suben
  // al ERP, pero no restan del costo real. Un 'informativo' sin código NI
  // factor (no hay ninguno hoy, pero podría haberlo) no tendría nada que hacer
  // acá: ni se pesa, ni se calcula, ni va a SIESA.
  //
  // `codigo_item` / `unidad` / `factor_novillo` / `bloque` se SNAPSHOTEAN acá,
  // igual que `costo_base` — ver sql/016 y sql/017. Si el catálogo cambia
  // después, esta recepción ya cerrada no tiene que enterarse.
  //
  // Las que tienen factor arrancan con la cantidad YA calculada (si al abrir
  // ya se conocen los novillos); el resto arranca en 0, como siempre, para que
  // el recibidor las pese.
  const vaAlRenglon = (v) =>
    v.bloque === "bonificacion" ||
    Boolean(v.codigo_item) ||
    (v.factor_novillo !== null && v.factor_novillo !== undefined);

  for (const v of viceras.filter(vaAlRenglon)) {
    const tieneFactor = v.factor_novillo !== null && v.factor_novillo !== undefined;
    filas.push({
      tipo: "vicera",
      vicera_item_id: v.id,
      descripcion: v.nombre,
      orden: v.orden,
      cantidad: tieneFactor ? cantidadPorNovillo(v.factor_novillo, novillos, v.unidad) : 0,
      costo_base: v.precio,
      codigo_item: v.codigo_item ?? null,
      unidad: v.unidad || "KL",
      factor_novillo: v.factor_novillo ?? null,
      bloque: v.bloque || "bonificacion",
    });
  }

  return filas;
}

/**
 * Abre (o recupera) el borrador del recibidor.
 *
 * Verifica el QR ANTES de crear nada: la sede es la primera cosa que tiene que
 * estar bien, porque todo lo demás cuelga de ella.
 *
 * Si ya existe un borrador de la misma especie, sede y fecha, lo DEVUELVE en vez
 * de crear otro. El recibidor trabaja en un celular, en una cava, con las manos
 * mojadas: recargar la pantalla es lo más normal del mundo, y sin esto cada
 * recarga dejaba un borrador huérfano más. Al admin le llegarían cinco
 * recepciones vacías de la misma sede el mismo día.
 *
 * @returns {{recepcion: object, reanudada: boolean, verificacion: object}}
 */
export async function abrir({
  especie,
  sede_id,
  qr_token,
  recibido_por,
  fecha_ingreso,
  novillos = 0,
}) {
  const verificacion = await SedeModel.verificarQr(sede_id ?? null, qr_token);
  if (verificacion.estado !== "ok") {
    // 409 y no 400: el cuerpo es válido, lo que no cuadra es el estado del mundo
    // —el recibidor no está donde dijo que estaba—. El front necesita
    // distinguirlo de un error de formulario para mostrar el mensaje del QR.
    const e = createError(409, mensajeVerificacion(verificacion));
    e.verificacion = verificacion;
    throw e;
  }

  // La sede es la del QR. Si el front mandó una, ya se verificó que coincide.
  const sedeId = verificacion.sede.id;
  const fecha = fecha_ingreso || hoyBogota();

  // Se buscan los DOS estados que el recibidor todavía puede tocar.
  //
  // El rechazado importa tanto como el borrador: sin él, el admin rechazaba con
  // un motivo, el recibidor volvía a escanear, y como una rechazada no es un
  // borrador se le abría una recepción NUEVA. Resultado: el motivo no lo leía
  // nadie y quedaban dos documentos de la misma sede el mismo día. El rechazo
  // era un callejón sin salida.
  const { data: candidatas, error: errorBusca } = await supabase
    .from(TABLE)
    .select("id, estado, motivo_rechazo")
    .eq("especie", especie)
    .eq("sede_id", sedeId)
    .eq("fecha_ingreso", fecha)
    .in("estado", [ESTADOS.BORRADOR, ESTADOS.RECHAZADO])
    .order("id", { ascending: false });
  if (errorBusca) {
    throw new Error(`Error al buscar el borrador: ${errorBusca.message}`);
  }

  // Si por lo que fuera hubiera de los dos, gana el borrador: es donde está el
  // trabajo en curso.
  const existente =
    (candidatas || []).find((c) => c.estado === ESTADOS.BORRADOR) || (candidatas || [])[0];

  if (existente) {
    if (existente.estado === ESTADOS.RECHAZADO) {
      // Vuelve a Borrador para que se pueda corregir. El `motivo_rechazo` NO se
      // borra acá: el recibidor lo tiene que seguir viendo mientras arregla.
      // Se limpia recién al volver a cerrar (ver `finalizar`).
      await reabrir(existente.id);
      return {
        recepcion: await obtener(existente.id),
        reanudada: true,
        rechazada: true,
        motivoRechazo: existente.motivo_rechazo,
        verificacion,
      };
    }
    return { recepcion: await obtener(existente.id), reanudada: true, verificacion };
  }

  const { data: cabecera, error } = await supabase
    .from(TABLE)
    .insert({
      especie,
      sede_id: sedeId,
      fecha_ingreso: fecha,
      novillos,
      estado: ESTADOS.BORRADOR,
      recibido_por,
      sede_verificada: true,
      sede_verificada_at: new Date().toISOString(),
    })
    .select("id")
    .single();
  if (error) throw new Error(`Error al abrir la recepción: ${error.message}`);

  const filas = await renglonesDesdePlantilla(especie, novillos);
  if (filas.length) {
    let { error: errorItems } = await supabase
      .from(TABLE_ITEMS)
      .insert(filas.map((f) => ({ ...f, recepcion_id: cabecera.id })));

    // Tolerante a que sql/016_visceras_siesa.sql y/o sql/017_visceras_informativas.sql
    // todavía no hayan corrido: sin esto, CADA apertura de recepción —no solo
    // las de vísceras nuevas— fallaría el día que este backend se despliegue
    // antes que esas migraciones. Postgres/PostgREST reportan UNA columna
    // faltante por error, así que se reintenta sacando esa columna puntual —
    // una vez si falta solo 017 (bloque), dos si falta también 016 (unidad,
    // factor_novillo)— y se avisa en el log. Cuando la migración corra, el
    // dato se completa solo en el próximo guardado.
    const COLUMNAS_NUEVAS_VICERA = ["unidad", "factor_novillo", "bloque"];
    let filasAEnviar = filas;
    for (let intento = 0; intento < COLUMNAS_NUEVAS_VICERA.length && errorItems; intento++) {
      const faltante = COLUMNAS_NUEVAS_VICERA.find((c) => esColumnaFaltante(errorItems, c));
      if (!faltante) break;
      console.warn(
        `⚠️  Falta la columna "${faltante}" de sql/016/017 (vísceras) — corré la migración. ` +
          "Mientras tanto se abre sin ese dato en las vísceras.",
      );
      filasAEnviar = filasAEnviar.map(({ [faltante]: _omitida, ...resto }) => resto);
      const reintento = await supabase
        .from(TABLE_ITEMS)
        .insert(filasAEnviar.map((f) => ({ ...f, recepcion_id: cabecera.id })));
      errorItems = reintento.error;
    }

    if (errorItems) {
      // La cabecera sin renglones es una pantalla vacía que no se puede usar y
      // que igual le aparece al admin. Se limpia acá porque no hay transacción:
      // Supabase por HTTP no puede deshacer el insert anterior solo.
      await supabase.from(TABLE).delete().eq("id", cabecera.id);
      throw new Error(`Error al cargar la plantilla: ${errorItems.message}`);
    }
  }

  return { recepcion: await obtener(cabecera.id), reanudada: false, verificacion };
}

/** Texto para una persona a partir del resultado de `verificarQr`. */
function mensajeVerificacion({ estado, sede }) {
  if (estado === "desconocido") {
    return (
      "Ese código QR no está registrado. Verificá que sea el de la zona de " +
      "recibo y no otro adhesivo."
    );
  }
  if (estado === "sede_inactiva") {
    return `El QR corresponde a ${sede.nombre}, que está inactiva. Avisale al administrador.`;
  }
  return (
    `El QR que escaneaste es de ${sede.nombre}. Cambiá la sede seleccionada ` +
    "o escaneá el código de la sede donde estás."
  );
}

// ─── Edición del borrador ──────────────────────────────────────────────────

/**
 * ¿El error es "esa columna no existe"?
 *
 * Postgres devuelve `42703` (undefined_column) y PostgREST `PGRST204` cuando su
 * cache de esquema todavía no la conoce. Se mira también el mensaje porque el
 * código no siempre viaja.
 */
function esColumnaFaltante(error, columna) {
  const codigo = error?.code || "";
  const mensaje = String(error?.message || "");
  return (
    (codigo === "42703" || codigo === "PGRST204" || /column .* does not exist/i.test(mensaje)) &&
    mensaje.includes(columna)
  );
}

/** Trae la recepción y falla si no se puede editar. Guard compartido. */
async function exigirBorrador(id) {
  const recepcion = await obtener(id);
  if (!puedeEditarCantidades(recepcion.estado)) {
    throw createError(
      409,
      `La recepción ya no se puede editar: está en "${recepcion.estado}".`,
    );
  }
  return recepcion;
}

/**
 * Guarda las cantidades del borrador.
 *
 * Body: `{ novillos?, observaciones?, items: [{ id, cantidad }] }`
 *
 * Los renglones se escriben con UN solo `upsert` y no con un `update` por fila:
 * son 38 en res, y 38 viajes de ida y vuelta desde un celular con señal de cava
 * es la diferencia entre guardar y no guardar. Como el upsert necesita las
 * columnas obligatorias, se reconstruyen desde la fila que ya está en memoria —
 * por eso se lee la recepción completa primero.
 *
 * Un `id` que no pertenece a esta recepción se IGNORA en silencio en vez de
 * fallar: la lista que manda el front puede venir de una pantalla vieja, y
 * rechazar el guardado entero por un renglón de más le haría perder al recibidor
 * todo lo que digitó.
 */
export async function guardarBorrador(id, { novillos, observaciones, solo_visceras: soloVisceras, items = [] }) {
  const recepcion = await exigirBorrador(id);

  // Solo vísceras (sql/049): únicamente res. Lleva novillos (para las vísceras calculadas) y las que se digitan.
  if (soloVisceras === true && recepcion.especie !== "res") {
    throw createError(409, "Solo las recepciones de res pueden ser de solo vísceras.");
  }
  const esSoloVisceras = soloVisceras ?? Boolean(recepcion.solo_visceras);
  // Taller con vísceras anticipadas asociadas (sql/051): sus vísceras ya entraron a SIESA con aquella recepción;
  // las de este taller quedan en 0 (ni las calculadas ni las digitadas se vuelven a ingresar).
  const tieneAsociadas = await tieneViscerasAsociadas(recepcion.id);
  if (soloVisceras === true && tieneAsociadas) {
    throw createError(409, "Este taller tiene vísceras anticipadas asociadas: quitalas antes de marcarlo como solo vísceras.");
  }
  const conAnticipadas = !esSoloVisceras && tieneAsociadas;

  const porId = new Map(recepcion.items.map((i) => [String(i.id), i]));
  const filas = [];

  for (const entrada of items) {
    const actual = porId.get(String(entrada.id));
    if (!actual) continue;

    filas.push({
      id: actual.id,
      recepcion_id: recepcion.id,
      tipo: actual.tipo,
      plantilla_item_id: actual.plantilla_item_id,
      vicera_item_id: actual.vicera_item_id,
      codigo_item: actual.codigo_item,
      codigo_tabla: actual.codigo_tabla,
      descripcion: actual.descripcion,
      orden: actual.orden,
      costo_base: actual.costo_base,
      cantidad: Number(entrada.cantidad) || 0,
    });
  }

  // Las vísceras que se cuentan por novillo (Higado, Riñon, Corazon, Bofe,
  // Pajarilla, Punta de falda hoy) NO las tipea el recibidor — la pantalla las
  // muestra de solo lectura. Lo que haya llegado para ellas en `items` se PISA
  // acá con `factor × novillos`: la fuente de verdad de esa cantidad es
  // siempre el cálculo, nunca lo que haya viajado en el body. Corre en TODO
  // guardado (no solo cuando cambia `novillos`) porque es idempotente y así se
  // cubre también el caso de una versión vieja del front que no las manda.
  //
  // Tolerante sin sql/016: `item.factor_novillo` da `undefined` en cada renglón
  // si la columna no existe todavía, así que el `continue` de abajo los salta a
  // todos y el guardado sigue funcionando exactamente igual que antes.
  const novillosVigentes =
    novillos !== undefined ? Number(novillos) || 0 : Number(recepcion.novillos) || 0;
  const porFilaId = new Map(filas.map((f) => [String(f.id), f]));
  for (const item of recepcion.items) {
    if (item.factor_novillo === null || item.factor_novillo === undefined) continue;
    const cantidad = cantidadPorNovillo(item.factor_novillo, novillosVigentes, item.unidad);
    const existente = porFilaId.get(String(item.id));
    if (existente) {
      existente.cantidad = cantidad;
    } else {
      filas.push({
        id: item.id,
        recepcion_id: recepcion.id,
        tipo: item.tipo,
        plantilla_item_id: item.plantilla_item_id,
        vicera_item_id: item.vicera_item_id,
        codigo_item: item.codigo_item,
        codigo_tabla: item.codigo_tabla,
        descripcion: item.descripcion,
        orden: item.orden,
        costo_base: item.costo_base,
        cantidad,
      });
    }
  }

  if (conAnticipadas) {
    for (const f of filas) if (f.tipo === "vicera") f.cantidad = 0;
  }

  if (filas.length) {
    const { error } = await supabase.from(TABLE_ITEMS).upsert(filas);
    if (error) throw new Error(`Error al guardar las cantidades: ${error.message}`);
  }

  const cambios = {};
  if (novillos !== undefined) cambios.novillos = Number(novillos) || 0;
  if (observaciones !== undefined) cambios.observaciones = observaciones;
  if (soloVisceras !== undefined) cambios.solo_visceras = soloVisceras;

  // `iniciado_at` marca cuándo EMPEZÓ de verdad la recepción: el primer
  // guardado que trae una cantidad mayor a cero.
  //
  // No sirve `created_at` para esto. Alguien escanea el QR a las 8 solo para
  // ver cómo funciona, y a las 2 llega el camión: `created_at` diría que la
  // recepción arrancó seis horas antes de que hubiera carne.
  //
  // Se escribe UNA sola vez —solo si estaba en null— para que corregir una
  // cantidad tres horas después no mueva la hora de inicio.
  const hayCantidad = filas.some((f) => Number(f.cantidad) > 0);
  if (hayCantidad && !recepcion.iniciado_at) {
    cambios.iniciado_at = new Date().toISOString();
  }

  if (Object.keys(cambios).length) {
    const { error } = await supabase.from(TABLE).update(cambios).eq("id", id);

    // `iniciado_at` lo agrega la migración 003. Vercel despliega solo al hacer
    // push, así que el código puede llegar antes que el SQL — y si eso rompiera
    // el guardado, el recibidor se quedaría sin poder trabajar en plena jornada
    // por una columna que solo sirve para informar una hora.
    //
    // Se reintenta sin ella y se avisa en el log. Cuando la migración corra,
    // empieza a llenarse sola. Es la única columna con este trato: las demás son
    // datos que el documento necesita.
    if (error && esColumnaFaltante(error, "iniciado_at")) {
      console.warn(
        "⚠️  Falta la columna `iniciado_at` — corré sql/003_iniciado_at.sql. " +
          "Mientras tanto se guarda sin la hora de inicio.",
      );
      const { iniciado_at: _, ...sinColumna } = cambios;
      if (Object.keys(sinColumna).length) {
        const { error: e2 } = await supabase.from(TABLE).update(sinColumna).eq("id", id);
        if (e2) throw new Error(`Error al guardar la recepción: ${e2.message}`);
      }
    } else if (error) {
      throw new Error(`Error al guardar la recepción: ${error.message}`);
    }
  }

  return obtener(id);
}

/**
 * Agrega un renglón fuera de plantilla — la opción "Otro / Agregar".
 *
 * `codigo_item` queda NULL a propósito: el recibidor no sabe el código de SIESA
 * ni tiene por qué. Lo homologa el admin antes de subir, y hasta entonces el
 * NULL es la señal de que falta hacerlo. Inventar un código acá —o copiar el de
 * un ítem parecido— haría que el renglón pase desapercibido y entre al ERP como
 * otro producto.
 *
 * `orden` se manda al final para que los agregados no se mezclen con la lista
 * que el admin ordenó.
 */
export async function agregarAdicional(id, { descripcion, cantidad = 0 }) {
  await exigirBorrador(id);

  const { data, error } = await supabase
    .from(TABLE_ITEMS)
    .insert({
      recepcion_id: id,
      tipo: "adicional",
      descripcion: String(descripcion).trim(),
      cantidad: Number(cantidad) || 0,
      costo_base: 0,
      orden: 9999,
    })
    .select("*")
    .single();
  if (error) throw new Error(`Error al agregar el ítem: ${error.message}`);
  return data;
}

/**
 * Borra un renglón. SOLO los adicionales.
 *
 * Un ítem de plantilla no se borra: se deja en cero. Borrarlo perdería la
 * información de que ese corte NO llegó, que es justo lo que el admin necesita
 * ver — y además desalinearía esta recepción de las otras sedes del mismo lote.
 */
export async function eliminarItem(id, itemId) {
  const recepcion = await exigirBorrador(id);

  const item = recepcion.items.find((i) => String(i.id) === String(itemId));
  if (!item) throw createError(404, "Renglón no encontrado en esta recepción.");
  if (item.tipo !== "adicional") {
    throw createError(
      409,
      "Los ítems de la plantilla no se borran. Dejalos en 0 si no llegaron.",
    );
  }

  const { error } = await supabase.from(TABLE_ITEMS).delete().eq("id", itemId);
  if (error) throw new Error(`Error al borrar el renglón: ${error.message}`);
  return { eliminado: itemId };
}

/**
 * Le pone código de SIESA y costo base a un renglón que el recibidor agregó a
 * mano. Lo hace el ADMIN, después de que la recepción se cerró.
 *
 * Es la contraparte de que `agregarAdicional` deje `codigo_item` en NULL. Sin
 * este paso el renglón no puede subir al ERP, y el consolidado lo bloquea a
 * propósito (ver `adicionales_sin_codigo` en shared/consolidado.js).
 *
 * NO exige borrador —justamente ocurre después— pero sí bloquea una vez que la
 * recepción ya se subió: cambiarle el código a un renglón que ya está en SIESA
 * dejaría el documento de acá diciendo una cosa y el del ERP otra.
 *
 * `costo_base` es obligatorio y no puede quedar en 0: un adicional sin costo
 * entra al ERP valiendo cero y deja el margen de ese producto en 100%. Sube sin
 * error, así que no lo descubre nadie.
 */
export async function homologarAdicional(id, itemId, cambios) {
  const recepcion = await obtener(id);

  if (recepcion.estado === ESTADOS.ENVIADO_SIESA) {
    throw createError(
      409,
      "La recepción ya se subió a SIESA: no se le puede cambiar el código a un renglón.",
    );
  }

  const item = recepcion.items.find((i) => String(i.id) === String(itemId));
  if (!item) throw createError(404, "Renglón no encontrado en esta recepción.");
  if (item.tipo !== "adicional") {
    throw createError(
      409,
      "Solo se homologan los ítems que agregó el recibidor. Los de plantilla ya tienen código.",
    );
  }

  const limpio = {
    codigo_item: String(cambios.codigo_item).trim(),
    costo_base: Number(cambios.costo_base),
  };
  if (cambios.codigo_tabla !== undefined) limpio.codigo_tabla = cambios.codigo_tabla;
  if (cambios.descripcion !== undefined) limpio.descripcion = cambios.descripcion;

  const { data, error } = await supabase
    .from(TABLE_ITEMS)
    .update(limpio)
    .eq("id", itemId)
    .select("*")
    .maybeSingle();
  if (error) throw new Error(`Error al homologar el renglón: ${error.message}`);
  return data;
}

/**
 * Guard compartido por todo lo que el ADMIN corrige o agrega sobre una
 * recepción ya cerrada: `editarItem`, `agregarRenglonAdmin` y
 * `eliminarRenglonAdmin`. Ver `puedeCorregirComoAdmin` en `shared/estados.js`
 * para la regla; acá solo se arma el mensaje, que tiene que decirle a la
 * persona qué hacer, no solo qué transición falló.
 */
function exigirCorregibleComoAdmin(recepcion) {
  if (recepcion.estado === ESTADOS.BORRADOR) {
    throw createError(
      409,
      "El recibidor todavía está digitando esta recepción. Esperá a que la cierre, o rechazala con el motivo para que él corrija.",
    );
  }
  if (!puedeCorregirComoAdmin(recepcion.estado)) {
    const porque =
      recepcion.estado === ESTADOS.ENVIADO_SIESA
        ? "ya se subió a SIESA"
        : recepcion.estado === ESTADOS.COSTEADO
          ? "ya está costeada: reabrí la liquidación para corregirla"
          : `está en ${recepcion.estado}`;
    throw createError(409, `No se puede editar: la recepción ${porque}.`);
  }
}

/**
 * El ADMIN corrige un renglón de una recepción ya cerrada.
 *
 * Cualquier columna que el recibidor pudo haber dejado mal: cantidad, costo
 * base, código de SIESA, descripción. Se permite en Recibido y Aprobado — la
 * recepción ya está en manos del admin— y se bloquea en los dos extremos:
 *
 *   · Borrador es del recibidor. Si el admin le mueve un número mientras digita,
 *     los dos terminan escribiendo sobre el mismo renglón sin saberlo.
 *   · Costeado y Enviado_SIESA ya movieron plata. Para tocar un costeado hay
 *     que reabrir la liquidación, que es el camino que además limpia los costos.
 *
 * Deja rastro (ver sql/006): la primera vez que cambia la cantidad se guarda la
 * original, y siempre queda quién y cuándo. Sin eso, el cruce contra el informe
 * del frigorífico compararía la planta contra lo que el admin quiso, no contra
 * lo que el recibidor contó.
 */
export async function editarItem(id, itemId, cambios, editadoPor) {
  const recepcion = await obtener(id);
  exigirCorregibleComoAdmin(recepcion);

  const item = recepcion.items.find((i) => String(i.id) === String(itemId));
  if (!item) throw createError(404, "Renglón no encontrado en esta recepción.");

  const limpio = {};
  if (cambios.cantidad !== undefined) {
    limpio.cantidad = Number(cambios.cantidad);
    // Se guarda la original SOLO la primera vez. Si se corrige tres veces, lo que
    // interesa seguir sabiendo es qué dijo el recibidor, no qué dijo el admin
    // en su segundo intento.
    if (item.cantidad_original === null || item.cantidad_original === undefined) {
      if (Number(item.cantidad) !== limpio.cantidad) {
        limpio.cantidad_original = Number(item.cantidad);
      }
    }
  }
  if (cambios.costo_base !== undefined) limpio.costo_base = Number(cambios.costo_base);
  if (cambios.codigo_item !== undefined) {
    limpio.codigo_item = String(cambios.codigo_item ?? "").trim() || null;
  }
  if (cambios.descripcion !== undefined) {
    limpio.descripcion = String(cambios.descripcion).trim();
  }

  if (Object.keys(limpio).length === 0) return item;

  limpio.editado_por = editadoPor || null;
  limpio.editado_at = new Date().toISOString();

  const { data, error } = await supabase
    .from(TABLE_ITEMS)
    .update(limpio)
    .eq("id", itemId)
    .select("*")
    .maybeSingle();

  const faltaMigracion =
    error &&
    ["cantidad_original", "editado_por", "editado_at"].some((c) => esColumnaFaltante(error, c));
  if (faltaMigracion) {
    throw createError(
      503,
      "A la base le falta la migración sql/006_edicion_admin.sql. Corrala en Supabase y volvé a intentar.",
    );
  }
  if (error) throw new Error(`Error al editar el renglón: ${error.message}`);
  return data;
}

/**
 * El ADMIN corrige los novillos (o canales, en cerdo) de una recepción ya
 * cerrada.
 *
 * Mismo guard que `editarItem` (Recibido/Aprobado, nunca Borrador —es del
 * recibidor— ni Costeado/Enviado_SIESA —hay que reabrir la liquidación o
 * anular en SIESA primero). Existe porque el dato lo escribe el recibidor a
 * ojo mientras cuenta la carne, y un novillo de más o de menos se nota recién
 * cuando el admin revisa: sin este endpoint no había forma de corregirlo sin
 * reabrir la recepción entera.
 *
 * Dispara el recálculo de las seis vísceras que se cuentan por novillo
 * (`shared/visceras.js`) — es lo que hace que este número, a diferencia de
 * `descripcion` o `costo_base`, no sea un dato suelto: cambiarlo mueve otros
 * renglones.
 *
 * 503 y no un fallo silencioso si falta `sql/016_visceras_siesa.sql`: es un
 * endpoint NUEVO, igual que `agregarRenglonAdmin` con la 015 — no hay una
 * versión vieja del flujo a la que quede "tolerante".
 */
export async function editarNovillos(id, { novillos, editado_por }) {
  const recepcion = await obtener(id);
  const nuevoValor = Number(novillos) || 0;

  // Una recepción de una preliquidación NO se corrige por aquí: sus novillos son los
  // animales de la sede y cambian el reparto del lote. La RPC (con el plan de
  // vinculación recalculado) decide si se puede y escribe `novillos` en la recepción
  // y `animales` en la sede; una sede ya enviada responde 409 `sede_no_editable`.
  if (await preliquidacionIdDeRecepcion(id)) {
    await PreliquidacionModel.actualizarNovillos(id, nuevoValor);
  } else {
    exigirCorregibleComoAdmin(recepcion);
    const { error } = await supabase.from(TABLE).update({ novillos: nuevoValor }).eq("id", id);
    if (error) throw new Error(`Error al corregir los novillos: ${error.message}`);
  }

  const itemsRecalculados = recalcularVicerasPorNovillo(recepcion.items, nuevoValor);
  const filas = itemsRecalculados
    .filter((item, idx) => item.cantidad !== recepcion.items[idx].cantidad)
    .map((item) => ({
      id: item.id,
      recepcion_id: recepcion.id,
      tipo: item.tipo,
      plantilla_item_id: item.plantilla_item_id,
      vicera_item_id: item.vicera_item_id,
      codigo_item: item.codigo_item,
      codigo_tabla: item.codigo_tabla,
      descripcion: item.descripcion,
      orden: item.orden,
      costo_base: item.costo_base,
      cantidad: item.cantidad,
      unidad: item.unidad,
      factor_novillo: item.factor_novillo,
    }));

  if (filas.length) {
    const { error: errorItems } = await supabase.from(TABLE_ITEMS).upsert(filas);
    const faltaMigracion =
      errorItems &&
      ["unidad", "factor_novillo"].some((c) => esColumnaFaltante(errorItems, c));
    if (faltaMigracion) {
      throw createError(
        503,
        "A la base le falta la migración sql/016_visceras_siesa.sql. Corrala en Supabase y volvé a intentar.",
      );
    }
    if (errorItems) {
      throw new Error(`Error al recalcular las vísceras por novillo: ${errorItems.message}`);
    }
  }

  // Sin columna propia para "quién corrigió los novillos" (a diferencia de
  // `editado_por`/`editado_at` por renglón): el rastro de esta corrección
  // puntual queda en el log del servidor.
  console.log(`✏️  Recepción #${id}: novillos corregidos a ${nuevoValor} por ${editado_por || "?"}.`);
  return obtener(id);
}

/**
 * El ADMIN agrega un corte que quedó FUERA de la plantilla, después de que la
 * recepción ya cerró.
 *
 * Es la contraparte de `agregarAdicional` (el "Otro / Agregar" del recibidor,
 * solo en Borrador): un corte de plantilla ya existe como renglón y se corrige
 * con el lápiz (`editarItem`); esto es para el que nunca tuvo fila — al
 * recibidor se le pasó, o el admin se entera después de algo que llegó y no
 * estaba en ninguna lista.
 *
 * A diferencia de `agregarAdicional`, acá el código de SIESA y el costo base
 * son OBLIGATORIOS desde el vamos: el admin ya sabe qué es, y dejarlo sin
 * homologar otra vez sería repetir el paso que este endpoint existe para
 * saltarse. Mismo costo_base > 0 que exige `homologarAdicional` — un adicional
 * con costo 0 entra a SIESA valiendo cero y nadie lo nota.
 *
 * `agregado_por`/`agregado_at` (sql/015) son la marca de que este renglón lo
 * escribió el admin y no el recibidor (el front muestra "Agregado por admin").
 * Para borrar, `eliminarRenglonAdmin` solo mira que sea `tipo === "adicional"`.
 */
export async function agregarRenglonAdmin(
  id,
  { codigo_item, descripcion, cantidad, costo_base, agregado_por },
) {
  const recepcion = await obtener(id);
  exigirCorregibleComoAdmin(recepcion);

  const orden =
    Math.max(0, ...recepcion.items.map((i) => Number(i.orden) || 0)) + 1;

  const { data, error } = await supabase
    .from(TABLE_ITEMS)
    .insert({
      recepcion_id: id,
      tipo: "adicional",
      plantilla_item_id: null,
      cantidad_original: null,
      codigo_item: String(codigo_item).trim(),
      descripcion: String(descripcion).trim(),
      cantidad: Number(cantidad),
      costo_base: Number(costo_base),
      orden,
      agregado_por: agregado_por || null,
      agregado_at: new Date().toISOString(),
    })
    .select("*")
    .single();

  const faltaMigracion =
    error && ["agregado_por", "agregado_at"].some((c) => esColumnaFaltante(error, c));
  if (faltaMigracion) {
    throw createError(
      503,
      "A la base le falta la migración sql/015_renglon_admin.sql. Corrala en Supabase y volvé a intentar.",
    );
  }
  if (error) throw new Error(`Error al agregar el renglón: ${error.message}`);
  return data;
}

/**
 * Borra un renglón FUERA DE PLANTILLA (`tipo === "adicional"`) de una
 * recepción cerrada, sea que lo agregó el admin con `agregarRenglonAdmin` o
 * que lo cargó el recibidor con "Otro / Agregar".
 *
 * Los renglones de la plantilla nunca se borran: se ponen en 0 con el lápiz
 * (`editarItem`), así la recepción conserva todas sus filas esperadas.
 *
 * El DELETE es físico y se lleva las columnas de auditoría del renglón, por
 * eso queda una línea en el log con lo que se borró y quién lo hizo.
 */
export async function eliminarRenglonAdmin(id, itemId, por = null) {
  const recepcion = await obtener(id);
  exigirCorregibleComoAdmin(recepcion);

  const item = recepcion.items.find((i) => String(i.id) === String(itemId));
  if (!item) throw createError(404, "Renglón no encontrado en esta recepción.");
  if (item.tipo !== "adicional") {
    throw createError(
      409,
      "Los cortes de la plantilla no se borran: pónganlo en 0 con el lápiz.",
    );
  }

  const { error } = await supabase
    .from(TABLE_ITEMS)
    .delete()
    .eq("id", itemId)
    .eq("recepcion_id", id);
  if (error) throw new Error(`Error al borrar el renglón: ${error.message}`);

  console.info(
    `[recepciones] renglón borrado por admin: recepcion=${id} item=${item.id} ` +
      `codigo=${item.codigo_item ?? "-"} descripcion="${item.descripcion}" ` +
      `cantidad=${item.cantidad} agregado_por=${item.agregado_por ?? "-"} por=${por ?? "desconocido"}`,
  );
  return { eliminado: itemId };
}

/**
 * Descarta un borrador. Borra de verdad, con sus renglones.
 *
 * Existe porque la pantalla se abre con solo escanear un QR, y no todo escaneo
 * termina en una recepción: alguien prueba, alguien se equivoca de sede, alguien
 * escanea dos veces. Sin una forma de tirarlo, esos borradores se acumulan y le
 * ensucian al admin la lista de "En curso" — que es justamente la lista donde
 * tiene que poder confiar en que hay alguien trabajando.
 *
 * Se BORRA en vez de marcarse: un borrador sin cerrar no es un documento, no
 * tiene trazabilidad que preservar y nadie lo aprobó. Guardarlo "por las dudas"
 * solo mueve el problema de una lista a una tabla.
 *
 * Solo en Borrador: una vez cerrada hay un documento con firma de quién y
 * cuándo, y eso se rechaza, no se borra.
 */
export async function descartar(id) {
  const { data, error } = await supabase
    .from(TABLE)
    .select("id, estado, sede:carnes_sedes ( nombre )")
    .eq("id", id)
    .maybeSingle();
  if (error) throw new Error(`Error al leer la recepción: ${error.message}`);
  if (!data) throw createError(404, "Recepción no encontrada.");

  if (data.estado !== ESTADOS.BORRADOR) {
    throw createError(
      409,
      `Solo se pueden descartar borradores. Esta está en "${data.estado}": ` +
        "si hay algo mal, corregí los renglones desde el detalle.",
    );
  }

  // Los renglones se van solos por el ON DELETE CASCADE de la FK.
  const { error: errorBorrar } = await supabase.from(TABLE).delete().eq("id", id);
  if (errorBorrar) throw new Error(`Error al descartar: ${errorBorrar.message}`);

  console.log(`🗑️  Borrador #${id} (${data.sede?.nombre}) descartado.`);
  return { descartada: id };
}

/**
 * Elimina de verdad una recepción YA CERRADA que el admin identificó como
 * prueba o carga de más — no un borrador (eso es `descartar`, arriba) y no
 * una que ya movió plata de verdad.
 *
 * La regla vive en `shared/eliminacionAdmin.js` (`puedeEliminarRecepcion`):
 * ni Costeado ni Enviado_SIESA, sin liquidación vinculada, sin una oficial de
 * SIESA para ella —de cualquier estado, esa sola es la prueba de que se
 * intentó subir al ERP— y sin un envío sin resolver (`enviando` /
 * `sin_confirmar`, porque SIESA puede haberlo creado y todavía no se sabe).
 *
 * El PDF de desposte se saca de Storage DESPUÉS de borrar la fila: el
 * `ON DELETE CASCADE` de `carnes_desposte_informes` se lleva la fila del
 * informe sola, nunca el archivo — ver `Desposte.model.js#archivoDeRecepcion`.
 *
 * Devuelve las referencias de las INICIALES que llegaron a `ok`: esa carne sí
 * entró a SIESA (el envío inicial es automático al cerrar), y borrar la
 * recepción de acá no anula ese documento allá. El admin tiene que anularlo
 * a mano con esa referencia.
 *
 * @returns {{eliminada: number, inicialesOk: {referencia: string}[]}}
 */
export async function eliminarRecepcionAdmin(id) {
  const { data, error } = await supabase
    .from(TABLE)
    .select("id, estado, liquidacion_id, taller_recepcion_id, sede:carnes_sedes ( nombre )")
    .eq("id", id)
    .maybeSingle();
  if (error) throw new Error(`Error al leer la recepción: ${error.message}`);
  if (!data) throw createError(404, "Recepción no encontrada.");
  if (data.taller_recepcion_id) {
    throw createError(
      409,
      `Sus vísceras están asociadas al taller #${data.taller_recepcion_id}: quitalas de ese taller antes de eliminarla.`,
    );
  }

  const envios = await SiesaEnvioModel.enviosDeRecepcion(id);
  const { ok, motivo } = puedeEliminarRecepcion({
    estado: data.estado,
    liquidacion_id: data.liquidacion_id,
    preliquidacion_id: await preliquidacionIdDeRecepcion(id),
    envios,
  });
  if (!ok) throw createError(409, motivo);

  const inicialesOk = envios
    .filter((e) => e.tipo === "inicial" && e.estado === "ok")
    .map((e) => ({ referencia: e.referencia }));

  // La ruta de la guía se lee ANTES de borrar (el cascade se lleva su fila) y
  // el archivo se borra DESPUÉS: ver `archivoDeRecepcion`.
  const archivo = await DesposteModel.archivoDeRecepcion(id);

  const { error: errorBorrar } = await supabase.from(TABLE).delete().eq("id", id);
  if (errorBorrar) throw new Error(`Error al eliminar la recepción: ${errorBorrar.message}`);

  if (archivo) await DesposteModel.borrarArchivoHuerfano(archivo);

  console.log(`🗑️  Recepción #${id} (${data.sede?.nombre}) eliminada por el admin.`);
  return { eliminada: Number(id), inicialesOk };
}

// ─── Transiciones de estado ────────────────────────────────────────────────

/**
 * Cambia el estado validando la transición. Único punto por el que se mueve una
 * recepción — ver `shared/estados.js`.
 *
 * El UPDATE es condicional al estado de origen que se validó (`estado = <leído>`):
 * si dos peticiones compiten (doble toque en "Firmar", dos pestañas), solo una
 * encuentra la fila; la otra actualiza 0 filas y recibe un 409 `RECEPCION_CAMBIO`
 * en vez de pisar la firma y el recibidor de la que ganó.
 *
 * Si la base rechaza el UPDATE, el error de Supabase viaja en `dbError` para que
 * quien llama distinga "falta una columna" de cualquier otra falla.
 *
 * @param {number|string} id
 * @param {string} hacia
 * @param {object} [extra]  columnas a escribir junto con el estado
 * @param {object} [db]     cliente de Supabase (se inyecta en los tests)
 */
export async function cambiarEstado(id, hacia, extra = {}, db = supabase) {
  const recepcion = await obtener(id, db);

  const { ok, motivo } = validarTransicion(recepcion.estado, hacia);
  if (!ok) throw createError(409, motivo);

  // Reabrir (a Borrador) una recepción de una preliquidación la sacaría de un flujo que
  // ya contó sus animales y, quizá, mandó su CEA: se desvincula antes. No existe una
  // transición a Rechazado (ver TRANSICIONES), así que no hay otra salida que guardar.
  if (hacia === ESTADOS.BORRADOR) {
    await exigirSinPreliquidacion(id, "reabrirla", db);
  }

  const { data, error } = await db
    .from(TABLE)
    .update({ estado: hacia, ...extra })
    .eq("id", id)
    .eq("estado", recepcion.estado)
    .select("id");
  if (error) {
    const e = new Error(`Error al cambiar el estado: ${error.message}`);
    e.dbError = error;
    throw e;
  }
  if (!data?.length) {
    throw createError(
      409,
      "La recepción cambió de estado mientras se procesaba. Revisala y volvé a intentar.",
      "RECEPCION_CAMBIO",
    );
  }

  return obtener(id, db);
}

/** ¿El error de `cambiarEstado` es por las columnas de recibidor/firma (sql/027)? */
function faltaMigracion027(e) {
  const error = e?.dbError;
  return Boolean(error) && (esColumnaFaltante(error, "recibidor_") || esColumnaFaltante(error, "firma_data"));
}

/** Lo que vuelve a null cuando la recepción regresa a Borrador (sql/027). */
export const LIMPIAR_RECIBIDOR = {
  recibidor_id: null,
  recibidor_cedula: null,
  recibidor_nombre: null,
  recibidor_otro: false,
  firma_data: null,
};

/**
 * Cierra el borrador: Borrador → Aprobado.
 *
 * Va directo a `Aprobado` porque ya no hay aprobación manual: cerrada, la
 * recepción queda lista para vincular a una liquidación. `aprobado_at` se llena
 * con la hora del cierre y `aprobado_por` queda vacío — nadie la aprobó a mano.
 *
 * Exige al menos un renglón con cantidad > 0. Una recepción vacía no es un
 * documento: es un borrador que alguien cerró sin querer, y llega al admin como
 * si fuera trabajo terminado.
 *
 * También exige quién recibió y su firma, con las mismas reglas que proveedores
 * (`shared/finalizarProveedor.js`): un recibidor de la lista (nombre y cédula salen
 * de la base, no del cliente) o "Otro" con nombre y cédula, y una firma PNG válida.
 * Se validan ANTES de mover el estado y se escriben en el MISMO UPDATE que lo
 * mueve: nunca queda una recepción cerrada sin firma.
 *
 * Taller de res: antes de salir de Borrador se asocian solas todas las vísceras anticipadas pendientes de su sede
 * (`asociarViscerasAnticipadasAlCerrar`), para que las del taller no se ingresen dos veces; las que aún no están en
 * SIESA se avisan al admin. Nunca hace fallar el cierre. `opciones.asociarVisceras` permite sustituirla en pruebas.
 */
export async function finalizar(id, { recibido_por, recibidor, firma_data }, db = supabase, opciones = {}) {
  const recepcion = await obtener(id, db);

  const conCantidad = recepcion.items.filter((i) => Number(i.cantidad) > 0);
  if (conCantidad.length === 0) {
    throw createError(
      409,
      "No se puede cerrar una recepción sin cantidades. Digitá lo que llegó.",
    );
  }

  // Novillos (canales, en cerdo): obligatorio, entero y > 0 al cerrar. Sin ese dato
  // la preliquidación no sabe cuántos animales consume la sede y las vísceras que
  // se calculan por novillo (Higado, Riñon, Corazon, Bofe, Pajarilla, Punta de
  // falda) quedan TODAS en 0 — no porque no llegaron, sino porque nadie cargó el
  // dato del que dependen. La regla vive en `shared/novillosObligatorio.js` y solo
  // aplica al finalizar: las filas ya cerradas con 0 no se tocan.
  //
  // Solo vísceras (sql/049): también pide novillos (las vísceras calculadas salen de ellos), sin cortes
  // (serían de un taller que todavía no llegó) y con alguna víscera.
  if (recepcion.solo_visceras) {
    const problema = validarSoloVisceras(recepcion);
    if (problema) throw createError(409, problema, "SOLO_VISCERAS_INVALIDA");
  }
  const novillosOk = validarNovillosCierre(recepcion.novillos);
  if (!novillosOk.ok) throw createError(400, novillosOk.mensaje, novillosOk.codigo);

  const idListado = idRecibidorListado(recibidor);
  const fila = idListado === null ? null : await RecibidorModel.obtenerPorId(idListado);
  const quien = armarRecibidor({ recibidor, fila });
  if (!quien.ok) throw createError(quien.status, quien.mensaje, quien.codigo);

  const firma = validarFirma(firma_data);
  if (!firma.ok) throw createError(400, firma.mensaje, firma.codigo);

  // Las vísceras se asocian cuando ya no queda nada que pueda rechazar el cierre por datos del recibidor, y ANTES
  // de que el taller salga de Borrador: así la preliquidación y el envío a SIESA ya ven el taller sin vísceras propias.
  let asociadasAlCerrar = [];
  try {
    const hecho = await (opciones.asociarVisceras ?? asociarViscerasAnticipadasAlCerrar)(recepcion);
    asociadasAlCerrar = hecho?.asociadas ?? [];
  } catch (error) {
    // Defensa en profundidad: la asociación ya atrapa sus errores, pero nada de lo suyo puede impedir el cierre.
    console.error(`Taller ${id}: la asociación automática de vísceras anticipadas falló: ${error?.message}`);
  }

  const ahora = new Date().toISOString();
  try {
    return await cambiarEstado(
      id,
      ESTADOS.APROBADO,
      {
        ...quien.valores,
        firma_data,
        recibido_at: ahora,
        // Solo se pisa si vino: si el front no lo manda, vale el de la apertura.
        ...(recibido_por ? { recibido_por } : {}),
        aprobado_at: ahora,
        aprobado_por: null,
        // Una rechazada de antes que se corrige y se vuelve a cerrar no tiene que
        // seguir mostrando el reclamo viejo.
        motivo_rechazo: null,
      },
      db,
    );
  } catch (e) {
    // El taller sigue en Borrador: se deshace la asociación automática para que el recibidor pueda reintentar
    // (al cerrar de nuevo se asocian otra vez) y sus vísceras no queden en 0 sin anticipadas que las cubran.
    await deshacerAsociacionAlCerrar(recepcion, asociadasAlCerrar);
    // Sin sql/027 reintentar no sirve: no hay nada que el recibidor pueda arreglar.
    // Se corta con un código propio para que el front no lo mande al reintento de firma.
    if (faltaMigracion027(e)) {
      console.error("🔴 Faltan las columnas del recibidor — corré sql/027_firma_recibidor_talleres.sql.");
      throw createError(
        503,
        "Falta aplicar la migración 027 en la base de datos. Avise al administrador del sistema.",
        "MIGRACION_PENDIENTE",
      );
    }
    throw e;
  }
}

/**
 * Deshace la asociación automática de `finalizar` cuando el cierre falló después: las anticipadas vuelven a quedar
 * pendientes y las vísceras del taller recuperan las cantidades que tenían al empezar el cierre (la copia que ya
 * leyó `finalizar`; más fiel que recalcular, que no devolvería las digitadas). Nunca lanza: es una compensación.
 */
async function deshacerAsociacionAlCerrar(taller, asociadas) {
  if (!asociadas?.length) return;
  try {
    const { error } = await supabase
      .from(TABLE)
      .update({ taller_recepcion_id: null })
      .in("id", asociadas)
      .eq("taller_recepcion_id", taller.id);
    if (error) throw new Error(error.message);
    const propias = (taller.items ?? []).filter((i) => i.tipo === "vicera" && Number(i.cantidad) > 0);
    for (const i of propias) {
      const { error: errorItem } = await supabase.from(TABLE_ITEMS).update({ cantidad: i.cantidad }).eq("id", i.id);
      if (errorItem) throw new Error(errorItem.message);
    }
  } catch (error) {
    console.error(
      `Taller ${taller.id}: el cierre falló y no se pudo deshacer la asociación de las vísceras ${asociadas.join(", ")}: ${error?.message}. ` +
        "Quítelas a mano desde el taller.",
    );
  }
}

/**
 * Rechazado → Borrador, para que el recibidor corrija.
 *
 * Solo aplica a recepciones rechazadas antes de quitar el rechazo: ya no se
 * rechaza nada nuevo. El `motivo_rechazo` NO se borra acá: se borra al volver a
 * cerrar. Mientras corrige, el recibidor tiene que seguir viendo qué le
 * reclamaron.
 */
export async function reabrir(id, db = supabase) {
  // Vuelve a Borrador sin recibidor ni firma: lo firmado era sobre un cierre que ya
  // no vale, y al volver a cerrar se pide de nuevo. Si sql/027 no se corrió las
  // columnas no existen: se reintenta sin ellas para no romper la reapertura.
  try {
    return await cambiarEstado(id, ESTADOS.BORRADOR, LIMPIAR_RECIBIDOR, db);
  } catch (e) {
    if (!faltaMigracion027(e)) throw e;
    return cambiarEstado(id, ESTADOS.BORRADOR, {}, db);
  }
}

// ─── Vísceras anticipadas del taller (sql/049 + sql/051) ───────────────────
//
// Cuando a una sede de res llegan primero las vísceras, el recibidor cierra una recepción "solo vísceras"
// (novillos + vísceras, sin cortes) y esas vísceras se ingresan a SIESA al cerrarla. Cuando llega el taller a
// esa sede, al abrirlo el recibidor ve esas vísceras pendientes y las asocia: el taller ya no ingresa vísceras
// (las suyas quedan en 0) y la preliquidación usa las de la recepción anticipada para la utilidad de la sede.
// Se asocia o se quita solo con el taller en Borrador: al cerrarlo, la preliquidación ya las cuenta. Al cerrar el
// taller se asocian solas (`asociarViscerasAnticipadasAlCerrar`); la asociación manual sigue exigiendo CEI `ok`
// (es una decisión explícita del recibidor; la automática, en cambio, avisa al admin cuando el CEI no está ok).

/** Días hacia atrás en que se ofrecen vísceras anticipadas pendientes al abrir un taller. */
export const DIAS_VISCERAS_PENDIENTES = 14;

const CAMPOS_ANTICIPADA = "id, sede_id, fecha_ingreso, novillos, estado, recibido_at";

async function tieneViscerasAsociadas(tallerId) {
  const { data, error } = await supabase.from(TABLE).select("id").eq("taller_recepcion_id", tallerId).limit(1);
  if (error) throw new Error(`Error al leer las vísceras anticipadas: ${error.message}`);
  return (data || []).length > 0;
}

/**
 * Vísceras anticipadas de un taller: las ya asociadas y las pendientes de su sede (solo vísceras cerradas, sin
 * taller ni preliquidación, de los últimos `DIAS_VISCERAS_PENDIENTES` días), cada una con sus vísceras > 0.
 * `desde` (YYYY-MM-DD) reemplaza el límite de días: lo usa el admin para ver pendientes de cualquier fecha.
 */
export async function viscerasAnticipadasDeTaller(tallerId, { desde: desdeFecha } = {}) {
  const taller = await obtener(tallerId);
  if (taller.especie !== "res" || taller.solo_visceras) return { pendientes: [], asociadas: [] };
  const desde = desdeFecha ?? hoyBogota(new Date(Date.now() - DIAS_VISCERAS_PENDIENTES * 24 * 60 * 60 * 1000));
  const [asociadas, pendientes] = await Promise.all([
    supabase.from(TABLE).select(CAMPOS_ANTICIPADA).eq("taller_recepcion_id", taller.id).order("id"),
    supabase
      .from(TABLE)
      .select(CAMPOS_ANTICIPADA)
      .eq("especie", "res")
      .eq("sede_id", taller.sede_id)
      .eq("solo_visceras", true)
      .eq("estado", ESTADOS.APROBADO)
      .is("taller_recepcion_id", null)
      .is("preliquidacion_id", null)
      .gte("fecha_ingreso", desde)
      .order("id"),
  ]);
  const error = asociadas.error || pendientes.error;
  if (error) throw new Error(`Error al leer las vísceras anticipadas: ${error.message}`);
  const todas = [...(asociadas.data || []), ...(pendientes.data || [])];
  let visceras = [];
  if (todas.length) {
    const { data, error: errorItems } = await supabase
      .from(TABLE_ITEMS)
      .select("recepcion_id, descripcion, cantidad, unidad, costo_base")
      .in("recepcion_id", todas.map((r) => r.id))
      .eq("tipo", "vicera");
    if (errorItems) throw new Error(`Error al leer las vísceras anticipadas: ${errorItems.message}`);
    visceras = data || [];
  }
  const estadosCei = new Map(
    // Leer el estado del CEI es informativo: un fallo ahí (null = "no ok") no puede romper la lista, o el cierre
    // de un taller se saltaría la asociación y las anticipadas quedarían para el taller siguiente.
    await Promise.all(
      todas.map(async (r) => [String(r.id), await SiesaEnvioModel.estadoCeiVisceras(r.id).catch(() => null)]),
    ),
  );
  const conVisceras = (r) => {
    const propias = visceras.filter((i) => String(i.recepcion_id) === String(r.id) && Number(i.cantidad) > 0);
    return {
      ...r,
      siesa: estadosCei.get(String(r.id)) ?? null,
      visceras: propias.map((i) => ({
        descripcion: i.descripcion,
        cantidad: Number(i.cantidad),
        unidad: i.unidad ?? null,
        valor: centavosATexto(valorVicerasSede({ items: [i] }, "res")),
      })),
      valor: centavosATexto(valorVicerasSede({ items: propias }, "res")),
    };
  };
  return { pendientes: (pendientes.data || []).map(conVisceras), asociadas: (asociadas.data || []).map(conVisceras) };
}

async function exigirTallerRes(tallerId) {
  const taller = await exigirBorrador(tallerId);
  if (taller.especie !== "res" || taller.solo_visceras) {
    throw createError(409, "Solo un taller de res (que no sea de solo vísceras) recibe vísceras anticipadas.");
  }
  return taller;
}

/**
 * Asocia unas vísceras anticipadas al taller y deja en 0 las vísceras del taller. Solo escribe: quien llama
 * valida que el taller sea de res en Borrador y que el CEI de las vísceras esté `ok`. 409 si ya no están pendientes.
 */
async function asociarYAnularViscerasDelTaller(taller, soloId) {
  const { data, error } = await supabase
    .from(TABLE)
    .update({ taller_recepcion_id: taller.id })
    .eq("id", soloId)
    .eq("solo_visceras", true)
    .eq("especie", "res")
    .eq("sede_id", taller.sede_id)
    .eq("estado", ESTADOS.APROBADO)
    .is("taller_recepcion_id", null)
    .is("preliquidacion_id", null)
    .select("id");
  if (error) throw new Error(`Error al asociar las vísceras: ${error.message}`);
  if (!data?.length) throw createError(409, "Esas vísceras ya no están pendientes para esta sede.");

  const { error: errorItems } = await supabase
    .from(TABLE_ITEMS)
    .update({ cantidad: 0 })
    .eq("recepcion_id", taller.id)
    .eq("tipo", "vicera");
  if (errorItems) {
    // No es atómico (dos escrituras): se compensa para no dejar el taller asociado con sus vísceras sin anular
    // (se contarían dos veces). Si ni la compensación funciona, el mensaje lo dice.
    const { error: errorRevertir } = await supabase
      .from(TABLE)
      .update({ taller_recepcion_id: null })
      .eq("id", soloId)
      .eq("taller_recepcion_id", taller.id);
    throw new Error(
      errorRevertir
        ? `No se pudieron limpiar las vísceras del taller (${errorItems.message}) y tampoco se pudo revertir la asociación de la recepción #${soloId} (${errorRevertir.message}): quite la asociación a mano.`
        : `No se pudieron limpiar las vísceras del taller (${errorItems.message}); la asociación de la recepción #${soloId} se revirtió.`,
    );
  }
}

/** Asocia vísceras anticipadas pendientes de la sede al taller (en Borrador) y deja en 0 las vísceras del taller. */
export async function asociarViscerasAnticipadas(tallerId, soloId) {
  const taller = await exigirTallerRes(tallerId);
  // Solo las que ya están en SIESA: si no, el taller quedaría sin vísceras y esas nunca entrarían.
  if ((await SiesaEnvioModel.estadoCeiVisceras(soloId)) !== "ok") {
    throw createError(
      409,
      `Las vísceras de la recepción #${soloId} todavía no están en SIESA: el administrador debe reenviarlas antes de asociarlas.`,
    );
  }
  await asociarYAnularViscerasDelTaller(taller, soloId);
  return { recepcion: await obtener(taller.id), ...(await viscerasAnticipadasDeTaller(taller.id)) };
}

/**
 * Asociación automática al cerrar un taller de res (la manual, `asociarViscerasAnticipadas`, sigue disponible
 * pero ya no es necesaria). Se asocian TODAS las vísceras anticipadas pendientes de la sede (mismas reglas de la lista
 * de pendientes: solo vísceras aprobada, sin taller ni preliquidación, de los últimos `DIAS_VISCERAS_PENDIENTES`
 * días), y las vísceras del taller quedan en 0: la liquidación del taller solo es correcta con ellas asociadas.
 *
 * Si el CEI de una asociada no está `ok` en SIESA, se encola la alerta `visceras_anticipadas_sin_siesa` para el
 * administrador: están asociadas al taller pero hay que reenviarlas (el estado queda visible en `siesa` de
 * `viscerasAnticipadasDeTaller`). NUNCA lanza ni retrasa el cierre: un error por pendiente se registra, se avisa con
 * la misma alerta (con el motivo) y se sigue con las demás.
 *
 * @param {object} taller recepción recién leída por `finalizar` (en Borrador)
 * @returns {Promise<{asociadas: Array<number|string>, sinSiesa: Array<number|string>, fallidas: Array<number|string>}>}
 *   `sinSiesa` son las asociadas cuyo CEI no está `ok`.
 */
export async function asociarViscerasAnticipadasAlCerrar(
  taller,
  { encolar = encolarAlerta, leerPendientes = viscerasAnticipadasDeTaller, log = console } = {},
) {
  const resultado = { asociadas: [], sinSiesa: [], fallidas: [] };
  if (!taller || taller.especie !== "res" || taller.solo_visceras || taller.estado !== ESTADOS.BORRADOR) return resultado;

  const avisar = async (soloId, detalle) => {
    try {
      await encolar(
        {
          evento: "visceras_anticipadas_sin_siesa",
          preliquidacionId: 0,
          sedeId: 0,
          ocurrencia: soloId,
          detalle: { recepcion_id: soloId, taller_id: taller.id, ...detalle },
        },
        { log },
      );
    } catch (error) {
      log.error?.(`Alerta de vísceras anticipadas de la recepción ${soloId} falló: ${error?.message}`);
    }
  };

  try {
    const { pendientes } = await leerPendientes(taller.id);
    for (const pendiente of pendientes) {
      try {
        await asociarYAnularViscerasDelTaller(taller, pendiente.id);
      } catch (error) {
        // Otro cierre u otra pestaña la tomó primero (409): ya no está pendiente, nada que avisar. Lo demás sí.
        if (error?.statusCode === 409) continue;
        log.error?.(`Taller ${taller.id}: no se pudieron asociar las vísceras de la recepción ${pendiente.id}: ${error?.message}`);
        resultado.fallidas.push(pendiente.id);
        await avisar(pendiente.id, { motivo: `No se pudo asociar automáticamente: ${error?.message}` });
        continue;
      }
      resultado.asociadas.push(pendiente.id);
      if (pendiente.siesa !== "ok") {
        log.warn?.(
          `Taller ${taller.id}: las vísceras anticipadas de la recepción ${pendiente.id} se asociaron pero no están en SIESA (${pendiente.siesa ?? "sin envío"}).`,
        );
        resultado.sinSiesa.push(pendiente.id);
        await avisar(pendiente.id, { siesa_estado: pendiente.siesa ?? "sin envío" });
      }
    }
  } catch (error) {
    // Sin poder leer las pendientes el taller se cierra con sus propias vísceras y las anticipadas quedarían para
    // el taller siguiente de la sede (dobles en uno, faltantes en otro): se avisa al admin con el taller como ocurrencia.
    log.error?.(`Taller ${taller.id}: no se pudieron revisar las vísceras anticipadas al cerrar: ${error?.message}`);
    resultado.error = error?.message ?? String(error);
    await avisar(taller.id, {
      motivo: `No se pudieron revisar las vísceras anticipadas al cerrar el taller #${taller.id}; revíselas y asócielas a mano (${resultado.error}).`,
    });
  }
  return resultado;
}

/** Quita unas vísceras anticipadas del taller (en Borrador): vuelven a quedar pendientes. */
export async function quitarViscerasAnticipadas(tallerId, soloId) {
  const taller = await exigirTallerRes(tallerId);
  const { data, error } = await supabase
    .from(TABLE)
    .update({ taller_recepcion_id: null })
    .eq("id", soloId)
    .eq("taller_recepcion_id", taller.id)
    .select("id");
  if (error) throw new Error(`Error al quitar las vísceras: ${error.message}`);
  if (!data?.length) throw createError(404, "Esas vísceras no están asociadas a este taller.");
  // Las vísceras calculadas del taller vuelven a salir de sus novillos (las digitadas, el recibidor las carga).
  await guardarBorrador(taller.id, { items: [] });
  return { recepcion: await obtener(taller.id), ...(await viscerasAnticipadasDeTaller(taller.id)) };
}

// ─── Asociación del ADMIN a un taller ya cerrado y libre ───────────────────
//
// Caso: se anuló la preliquidación de un taller de res (queda Aprobado, sin preliquidación) y la sede mandó después
// una recepción de solo vísceras que REEMPLAZA a las vísceras del taller. El recibidor ya no puede asociarla (el
// taller no está en Borrador), así que lo hace el admin con las mismas escrituras (`asociarYAnularViscerasDelTaller`).
// Se exige que el taller esté libre (Aprobado, sin preliquidación ni liquidación): con la preliquidación ya calculada
// o enviada, cambiar sus vísceras la dejaría inconsistente con SIESA. Y que el CEI de vísceras PROPIO del taller no
// siga vigente en SIESA: si lo siguiera, el taller dejaría de mandarlo (`tieneViscerasAnticipadas`) pero el documento
// viejo seguiría ahí y las vísceras entrarían dos veces.

/**
 * Cuánto más VIEJA puede ser la recepción de solo vísceras respecto del taller (días). Lo normal de una anticipada es
 * llegar antes; más de este margen ya no es "las vísceras de este taller", y es el mismo margen que ve el recibidor.
 * Más NUEVA no tiene tope: es justo el caso (el taller cerró el 02/12 y las vísceras reemplazo llegaron el 04/12).
 */
export const DIAS_VISCERAS_ADMIN_ATRAS = DIAS_VISCERAS_PENDIENTES;

const tallerNoLibre = (mensaje) => createError(409, mensaje, "taller_no_libre");

function sumarDias(fecha, dias) {
  const d = new Date(`${String(fecha).slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
}

/** Por qué este taller NO admite la asociación del admin; `null` si está libre. */
async function motivoTallerNoLibre(taller) {
  if (taller.especie !== "res" || taller.solo_visceras) {
    return "Solo un taller de res (que no sea de solo vísceras) recibe vísceras anticipadas.";
  }
  if (taller.estado !== ESTADOS.APROBADO) {
    return `El taller está en estado ${taller.estado}: solo se asocian vísceras a un taller cerrado (Aprobado) y libre.`;
  }
  if (taller.liquidacion_id) {
    return `El taller ya está en la liquidación #${taller.liquidacion_id}: no se le pueden cambiar las vísceras.`;
  }
  const preliquidacionId = await preliquidacionIdDeRecepcion(taller.id);
  if (preliquidacionId) {
    return `El taller está vinculado a la preliquidación #${preliquidacionId}: anule esa preliquidación antes de asociarle vísceras.`;
  }
  return null;
}

/**
 * Lo que el admin ve de un taller de res: las vísceras ya asociadas y las pendientes de su sede (de cualquier fecha,
 * hasta `DIAS_VISCERAS_ADMIN_ATRAS` días antes del taller), si el taller está libre (`libre`, y si no, `motivo_no_libre`)
 * y el estado del CEI de vísceras PROPIO del taller en SIESA (`siesa_taller`: si no es `null`, hay que anularlo allá
 * antes de asociar).
 */
export async function viscerasAnticipadasDeTallerAdmin(tallerId) {
  const taller = await obtener(tallerId);
  const desde = sumarDias(taller.fecha_ingreso, -DIAS_VISCERAS_ADMIN_ATRAS);
  const base = await viscerasAnticipadasDeTaller(taller.id, { desde });
  const motivo = await motivoTallerNoLibre(taller);
  const siesaTaller =
    taller.especie === "res" && !taller.solo_visceras
      ? await SiesaEnvioModel.estadoCeiViscerasEnSiesa(taller.id).catch(() => null)
      : null;
  return { ...base, libre: motivo === null, motivo_no_libre: motivo, siesa_taller: siesaTaller };
}

/** 409 si el CEI de vísceras propio del taller sigue contando en SIESA (las vísceras entrarían dos veces). */
async function exigirTallerSinCeiPropio(taller) {
  const ceiTaller = await SiesaEnvioModel.estadoCeiViscerasEnSiesa(taller.id);
  if (ceiTaller) {
    throw createError(
      409,
      `El taller #${taller.id} tiene su propio documento de vísceras en SIESA (estado ${ceiTaller}): las vísceras entrarían dos veces. ` +
        "Anúlelo primero en SIESA y regístrelo (anular el documento de vísceras de la recepción) antes de asociar.",
      "visceras_taller_en_siesa",
    );
  }
}

/** Renglones de víscera del taller con su cantidad actual, para devolverlos si la asociación se revierte. */
async function leerViscerasDelTaller(tallerId) {
  const { data, error } = await supabase.from(TABLE_ITEMS).select("id, cantidad").eq("recepcion_id", tallerId).eq("tipo", "vicera");
  if (error) throw new Error(`Error al leer las vísceras del taller: ${error.message}`);
  return (data || []).map((r) => ({ id: r.id, cantidad: r.cantidad }));
}

/**
 * Deshace una asociación del admin ya escrita (cambió el taller o su CEI mientras se escribía): suelta la de solo
 * vísceras y devuelve a los renglones del taller la cantidad que tenían. Si algo falla lo dice, para corregirlo a mano.
 */
async function revertirAsociacionAdmin(taller, soloId, previas, motivo) {
  const fallos = [];
  const { error } = await supabase.from(TABLE).update({ taller_recepcion_id: null }).eq("id", soloId).eq("taller_recepcion_id", taller.id);
  if (error) fallos.push(error.message);
  for (const previa of previas) {
    const { error: errorItem } = await supabase.from(TABLE_ITEMS).update({ cantidad: previa.cantidad }).eq("id", previa.id);
    if (errorItem) fallos.push(errorItem.message);
  }
  if (fallos.length) {
    throw new Error(
      `No se pudo revertir la asociación de la recepción #${soloId} al taller #${taller.id} (${motivo?.message}); revíselo a mano: ${fallos.join("; ")}`,
    );
  }
}

/**
 * El admin asocia una recepción de solo vísceras (misma sede, Aprobada, sin taller ni preliquidación) a un taller de
 * res cerrado y libre; las vísceras del taller pasan a 0. 409 con el motivo si alguna regla no se cumple, incluida la
 * del CEI de vísceras propio del taller vigente en SIESA. No exige que el CEI de la de solo vísceras esté `ok` (igual
 * que la asociación automática): si no lo está, la respuesta trae `siesa_solo` y `aviso` para que el panel avise.
 */
export async function asociarViscerasATallerLibre(tallerId, soloId) {
  const taller = await obtener(tallerId);
  const motivo = await motivoTallerNoLibre(taller);
  if (motivo) throw tallerNoLibre(motivo);

  const { data: solo, error } = await supabase
    .from(TABLE)
    .select("id, especie, sede_id, estado, solo_visceras, taller_recepcion_id, preliquidacion_id, fecha_ingreso")
    .eq("id", soloId)
    .maybeSingle();
  if (error) throw new Error(`Error al leer la recepción de solo vísceras: ${error.message}`);
  if (!solo) throw createError(404, "Recepción de solo vísceras no encontrada.");
  if (!solo.solo_visceras || solo.especie !== "res") {
    throw createError(409, `La recepción #${solo.id} no es de solo vísceras de res.`);
  }
  if (String(solo.sede_id) !== String(taller.sede_id)) {
    throw createError(409, `La recepción #${solo.id} es de otra sede: solo se asocian vísceras de la misma sede del taller.`);
  }
  if (solo.estado !== ESTADOS.APROBADO) {
    throw createError(409, `La recepción #${solo.id} está en estado ${solo.estado}: debe estar cerrada (Aprobado).`);
  }
  if (solo.taller_recepcion_id) {
    throw createError(409, `Las vísceras de la recepción #${solo.id} ya están asociadas al taller #${solo.taller_recepcion_id}.`);
  }
  if (solo.preliquidacion_id) {
    throw createError(409, `La recepción #${solo.id} está en la preliquidación #${solo.preliquidacion_id}: suéltela antes de asociarla a un taller.`);
  }
  if (String(solo.fecha_ingreso).slice(0, 10) < sumarDias(taller.fecha_ingreso, -DIAS_VISCERAS_ADMIN_ATRAS)) {
    throw createError(
      409,
      `La recepción #${solo.id} es de hace más de ${DIAS_VISCERAS_ADMIN_ATRAS} días antes del taller: no corresponde a este taller.`,
    );
  }

  // Revisión previa (falla rápido y sin escribir). La que vale es la de después de escribir: entre esta lectura y la
  // escritura un barrido pudo mandar el CEI propio del taller, o el taller pudo entrar a una preliquidación.
  await exigirTallerSinCeiPropio(taller);

  const previas = await leerViscerasDelTaller(taller.id);
  await asociarYAnularViscerasDelTaller(taller, solo.id);
  try {
    await exigirTallerSinCeiPropio(taller);
    const actual = await obtener(taller.id);
    const motivoActual = await motivoTallerNoLibre(actual);
    if (motivoActual) throw tallerNoLibre(motivoActual);
  } catch (error) {
    await revertirAsociacionAdmin(taller, solo.id, previas, error);
    throw error;
  }

  const siesaSolo = await SiesaEnvioModel.estadoCeiVisceras(solo.id).catch(() => null);
  return {
    recepcion: await obtener(taller.id),
    ...(await viscerasAnticipadasDeTallerAdmin(taller.id)),
    siesa_solo: siesaSolo,
    aviso:
      siesaSolo === "ok"
        ? null
        : `Las vísceras de la recepción #${solo.id} no están confirmadas en SIESA (${siesaSolo ?? "sin envío"}): reenvíelas, o no entrarán.`,
  };
}

/**
 * El admin quita unas vísceras anticipadas de un taller cerrado y libre: la de solo vísceras vuelve a quedar pendiente.
 * NO restaura las vísceras del taller: siguen en 0 (se perdió su cantidad original al asociar). Antes de usar el taller
 * en una preliquidación hay que volver a cargarlas (editar novillos recalcula las de res por novillo; el resto, por renglón).
 */
export async function quitarViscerasATallerLibre(tallerId, soloId) {
  const taller = await obtener(tallerId);
  const motivo = await motivoTallerNoLibre(taller);
  if (motivo) throw tallerNoLibre(motivo);
  const { data, error } = await supabase
    .from(TABLE)
    .update({ taller_recepcion_id: null })
    .eq("id", soloId)
    .eq("taller_recepcion_id", taller.id)
    .select("id");
  if (error) throw new Error(`Error al quitar las vísceras: ${error.message}`);
  if (!data?.length) throw createError(404, "Esas vísceras no están asociadas a este taller.");
  return {
    recepcion: await obtener(taller.id),
    ...(await viscerasAnticipadasDeTallerAdmin(taller.id)),
    aviso:
      "Las vísceras propias del taller quedan en 0: vuelva a cargarlas (editar novillos o los renglones de vísceras) antes de incluirlo en una preliquidación.",
  };
}
