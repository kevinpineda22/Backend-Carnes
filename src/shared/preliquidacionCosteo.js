/**
 * Núcleo monetario de la preliquidación de talleres (res / cerdo).
 *
 * Todo el dinero se maneja en CENTAVOS ENTEROS como BigInt. Postgres entrega los
 * NUMERIC como texto: se parsean con un lector de texto (`aCentavos`), nunca con
 * multiplicaciones en float. El reparto entre sedes usa división entera BigInt
 * redondeando la mitad hacia afuera del cero. Los valores vuelven a la base como
 * NUMERIC(14,2) con `centavosATexto`.
 *
 * Puro: sin Supabase ni Express. Las RPC solo persisten los planes que salen de
 * aquí; la fórmula vive en un único lugar.
 */

import { calcularCosteo } from "./costeo.js";
import { utilidadSede, aporteSede } from "./utilidad.js";

const MENSAJE_VALOR = "valor monetario inválido";

/** Dato de entrada inválido (monto no numérico, animales fuera de rango, sedes que exceden el total): el llamador puede mostrarlo. */
export class ErrorDatosCosteo extends Error {
  constructor(mensaje) {
    super(mensaje);
    this.name = "ErrorDatosCosteo";
  }
}

/**
 * Convierte un valor monetario a centavos enteros.
 * Texto/NUMERIC: lee los dígitos sin float; con más de dos decimales redondea la
 * mitad hacia afuera del cero mirando el tercer decimal. Número: se normaliza a
 * 6 decimales antes de leerlo (absorbe el ruido binario de 0.1 + 0.2).
 * @param {string|number|bigint} valor monto en unidades (pesos), no en centavos
 * @returns {bigint}
 */
export function aCentavos(valor) {
  if (typeof valor === "bigint") return valor * 100n;

  let texto;
  if (typeof valor === "number") {
    if (!Number.isFinite(valor) || Math.abs(valor) >= 1e21) {
      throw new ErrorDatosCosteo(`${MENSAJE_VALOR}: ${String(valor)}`);
    }
    texto = valor.toFixed(6);
  } else if (typeof valor === "string") {
    texto = valor.trim();
  } else {
    throw new ErrorDatosCosteo(`${MENSAJE_VALOR}: ${String(valor)}`);
  }

  const m = /^([+-])?(\d*)(?:\.(\d*))?$/.exec(texto);
  if (!m || (m[2] === "" && (m[3] === undefined || m[3] === ""))) {
    throw new ErrorDatosCosteo(`${MENSAJE_VALOR}: ${JSON.stringify(valor)}`);
  }

  const entero = m[2] === "" ? "0" : m[2];
  const fraccion = m[3] ?? "";
  const dosDecimales = (fraccion + "00").slice(0, 2);
  let centavos = BigInt(entero) * 100n + BigInt(dosDecimales);
  if (fraccion.length > 2 && fraccion[2] >= "5") centavos += 1n; // magnitud: la mitad se aleja de cero
  return m[1] === "-" ? -centavos : centavos;
}

/** Centavos -> texto NUMERIC(14,2) con siempre dos decimales (`"-1234.56"`). */
export function centavosATexto(centavos) {
  const negativo = centavos < 0n;
  const abs = negativo ? -centavos : centavos;
  const entero = abs / 100n;
  const resto = (abs % 100n).toString().padStart(2, "0");
  return `${negativo ? "-" : ""}${entero}.${resto}`;
}

/**
 * División entera `numerador / divisor` redondeando la mitad hacia afuera del cero.
 * @param {bigint} numerador
 * @param {bigint} divisor distinto de cero
 * @returns {bigint}
 */
export function roundHalfAwayFromZero(numerador, divisor) {
  if (divisor === 0n) throw new Error("divisor cero en el redondeo");
  const negativo = numerador < 0n !== divisor < 0n;
  const a = numerador < 0n ? -numerador : numerador;
  const b = divisor < 0n ? -divisor : divisor;
  const q = (2n * a + b) / (2n * b);
  return negativo ? -q : q;
}

function aBigIntEntero(valor, nombre) {
  if (typeof valor === "bigint") return valor;
  if (Number.isInteger(valor)) return BigInt(valor);
  throw new Error(`${nombre} debe ser un entero de centavos (bigint)`);
}

/**
 * Reparte el gasto total entre las sedes con redondeo acumulado, en el orden de
 * vinculación recibido: `acumCent_i = round(acumAnimales_i x gasto / animales)` y
 * `gastoSede_i = acumCent_i - (lo ya asignado)`. No hay una sede que absorba el
 * residuo: cada sede tiene su monto determinista y, con la vinculación completa,
 * la suma es exactamente el gasto total.
 *
 * - Las sedes `bloqueada` no consumen animales ni reciben monto (no salen en el
 *   resultado).
 * - Una sede ya enviada llega con `gastoSedeCentFijo` y conserva su monto aunque
 *   el gasto total haya cambiado; las no enviadas absorben la diferencia porque
 *   el objetivo acumulado se descuenta de lo realmente asignado.
 *
 * @param {Array<{sedeId: *, animales: number, bloqueada?: boolean, gastoSedeCentFijo?: bigint|null}>} sedesOrdenadas
 * @param {{gastoTotalCent: bigint, animales: number}} opciones
 * @returns {Array<{sedeId: *, acumulado: number, gastoSedeCent: bigint}>}
 */
export function montoSedes(sedesOrdenadas, { gastoTotalCent, animales }) {
  const total = aBigIntEntero(gastoTotalCent, "gastoTotalCent");
  if (!Number.isInteger(animales) || animales <= 0) {
    throw new ErrorDatosCosteo(`animales de la preliquidación debe ser un entero > 0: ${animales}`);
  }

  const resultado = [];
  let acumulado = 0;
  let asignado = 0n;

  for (const s of sedesOrdenadas) {
    if (s.bloqueada) continue;
    if (!Number.isInteger(s.animales) || s.animales <= 0) {
      throw new ErrorDatosCosteo(`animales de la sede ${s.sedeId} debe ser un entero > 0: ${s.animales}`);
    }
    acumulado += s.animales;
    if (acumulado > animales) {
      throw new ErrorDatosCosteo(`las sedes vinculadas (${acumulado}) excede los animales de la preliquidación (${animales})`);
    }

    let gastoSedeCent;
    if (s.gastoSedeCentFijo != null) {
      gastoSedeCent = aBigIntEntero(s.gastoSedeCentFijo, "gastoSedeCentFijo");
    } else {
      const objetivo = roundHalfAwayFromZero(BigInt(acumulado) * total, BigInt(animales));
      gastoSedeCent = objetivo - asignado;
    }
    asignado += gastoSedeCent;
    resultado.push({ sedeId: s.sedeId, acumulado, gastoSedeCent });
  }
  return resultado;
}

// ─── Reparto del gasto por kilos (res con `kilos_totales`) ─────────────────

/**
 * Kilos (texto o número, hasta 3 decimales) a milésimas de kilo enteras, sin float: lee los dígitos y, con más de
 * tres decimales, redondea la mitad hacia afuera del cero mirando el cuarto. Es el mismo criterio de `aCentavos`.
 * @param {string|number|bigint} valor kilos (no milésimas)
 * @returns {bigint}
 */
export function aMilesimas(valor) {
  if (typeof valor === "bigint") return valor * 1000n;
  let texto;
  if (typeof valor === "number") {
    if (!Number.isFinite(valor) || Math.abs(valor) >= 1e15) throw new ErrorDatosCosteo(`kilos inválidos: ${String(valor)}`);
    texto = valor.toFixed(6);
  } else if (typeof valor === "string") {
    texto = valor.trim();
  } else {
    throw new ErrorDatosCosteo(`kilos inválidos: ${String(valor)}`);
  }
  const m = /^([+-])?(\d*)(?:\.(\d*))?$/.exec(texto);
  if (!m || (m[2] === "" && (m[3] === undefined || m[3] === ""))) {
    throw new ErrorDatosCosteo(`kilos inválidos: ${JSON.stringify(valor)}`);
  }
  const entero = m[2] === "" ? "0" : m[2];
  const fraccion = m[3] ?? "";
  let milesimas = BigInt(entero) * 1000n + BigInt((fraccion + "000").slice(0, 3));
  if (fraccion.length > 3 && fraccion[3] >= "5") milesimas += 1n;
  return m[1] === "-" ? -milesimas : milesimas;
}

/** Milésimas de kilo -> texto con tres decimales (`"1234.500"`). */
export function milesimasATexto(milesimas) {
  const negativo = milesimas < 0n;
  const abs = negativo ? -milesimas : milesimas;
  return `${negativo ? "-" : ""}${abs / 1000n}.${(abs % 1000n).toString().padStart(3, "0")}`;
}

/**
 * Reparte el gasto total entre las sedes de una preliquidación de res con `kilos_totales`: cada sede recibe
 * `gasto x kilos_sede / kilos_totales`, con el MISMO redondeo acumulado de `montoSedes` (el objetivo acumulado
 * en centavos menos lo ya asignado; sin sede que absorba el residuo y una sede ya enviada conserva su monto fijo).
 *
 * El denominador es `max(Σ kilos de las sedes, kilos_totales)`:
 * - Faltan kilos (Σ < totales): se reparte `Σ / totales` del gasto. El resto (`gastoPendienteCent`, el gasto de los
 *   kilos que no llegaron) NO se asigna a ninguna sede: solo se informa para cargarlo a mano en otra preliquidación.
 * - Sobran kilos (Σ > totales): se reparte el 100 % del gasto en proporción a los kilos de cada sede sobre la suma
 *   (`kilosExcedentesMil` lo informa; no bloquea).
 * - Σ = totales: reparte el 100 %, la suma asignada es exactamente el gasto total.
 *
 * Las sedes `bloqueada` no reciben monto ni cuentan en la suma (como en `montoSedes`); un kilos ausente cuenta 0 y esa
 * sede recibe 0.
 *
 * @param {Array<{sedeId: *, kilos?: string|number|null, bloqueada?: boolean, gastoSedeCentFijo?: bigint|null}>} sedesOrdenadas
 * @param {{gastoTotalCent: bigint, kilosTotales: string|number}} opciones
 * @returns {{porSede: Array<{sedeId: *, kilosMil: bigint, gastoSedeCent: bigint}>, kilosTotalesMil: bigint,
 *   kilosRecibidosMil: bigint, kilosBaseMil: bigint, kilosPendientesMil: bigint, kilosExcedentesMil: bigint,
 *   gastoAsignadoCent: bigint, gastoPendienteCent: bigint}}
 */
export function montoSedesPorKilos(sedesOrdenadas, { gastoTotalCent, kilosTotales }) {
  const total = aBigIntEntero(gastoTotalCent, "gastoTotalCent");
  const kilosTotalesMil = aMilesimas(kilosTotales);
  if (kilosTotalesMil <= 0n) throw new ErrorDatosCosteo(`los kilos totales de la preliquidación deben ser mayores que cero: ${kilosTotales}`);

  const sedes = sedesOrdenadas
    .filter((s) => !s.bloqueada)
    .map((s) => {
      const kilosMil = s.kilos == null ? 0n : aMilesimas(s.kilos);
      if (kilosMil < 0n) throw new ErrorDatosCosteo(`los kilos de la sede ${s.sedeId} no pueden ser negativos: ${s.kilos}`);
      return { ...s, kilosMil };
    });
  const kilosRecibidosMil = sedes.reduce((suma, s) => suma + s.kilosMil, 0n);
  const kilosBaseMil = kilosRecibidosMil > kilosTotalesMil ? kilosRecibidosMil : kilosTotalesMil;

  // Monto fijo de las sedes que siguen: lo que ya no se puede tocar y debe caber en el gasto total.
  const fijosPosteriores = new Array(sedes.length + 1).fill(0n);
  for (let i = sedes.length - 1; i >= 0; i -= 1) {
    const fijo = sedes[i].gastoSedeCentFijo;
    fijosPosteriores[i] = fijosPosteriores[i + 1] + (fijo != null ? aBigIntEntero(fijo, "gastoSedeCentFijo") : 0n);
  }

  const porSede = [];
  let acumuladoMil = 0n;
  let asignado = 0n;
  for (const [i, s] of sedes.entries()) {
    acumuladoMil += s.kilosMil;
    let gastoSedeCent;
    if (s.gastoSedeCentFijo != null) {
      gastoSedeCent = aBigIntEntero(s.gastoSedeCentFijo, "gastoSedeCentFijo");
    } else {
      gastoSedeCent = roundHalfAwayFromZero(acumuladoMil * total, kilosBaseMil) - asignado;
      // Con montos fijos de por medio (sedes enviadas o con costeo vigente) el acumulado puede pasarse: una sede
      // recalculada nunca recibe menos de 0 ni más de lo que queda del gasto total tras reservar los fijos que siguen.
      if (total > 0n) {
        const disponible = total - asignado - fijosPosteriores[i + 1];
        if (gastoSedeCent > disponible) gastoSedeCent = disponible > 0n ? disponible : 0n;
        if (gastoSedeCent < 0n) gastoSedeCent = 0n;
      }
    }
    asignado += gastoSedeCent;
    porSede.push({ sedeId: s.sedeId, kilosMil: s.kilosMil, gastoSedeCent });
  }

  const faltan = kilosRecibidosMil < kilosTotalesMil;
  return {
    porSede,
    kilosTotalesMil,
    kilosRecibidosMil,
    kilosBaseMil,
    kilosPendientesMil: faltan ? kilosTotalesMil - kilosRecibidosMil : 0n,
    kilosExcedentesMil: kilosRecibidosMil > kilosTotalesMil ? kilosRecibidosMil - kilosTotalesMil : 0n,
    gastoAsignadoCent: asignado,
    gastoPendienteCent: faltan ? total - asignado : 0n,
  };
}

// ─── Gasto total de la preliquidación ──────────────────────────────────────

/**
 * Servicio precorte efectivo en centavos, o `null` si no cuenta como cargado.
 * M3: un precorte <= 0 se trata como no cargado; si no, un 0 (o negativo) bloquearía
 * la preliquidación por `servicio_cero` aun con predeterminado > 0, y
 * `desbloqueaServicioCero` no podría destrabarla. Se usa en `gastoTotal` y en
 * `desbloqueaServicioCero` para que ambos decidan igual en toda combinación.
 * El SQL de `carnes_preliq_actualizar_servicio` debe revalidar con el mismo
 * criterio (`COALESCE(servicio_precorte, 0) <= 0`).
 */
function precorteEfectivoCent(servicioPrecorte) {
  if (servicioPrecorte == null) return null;
  const cent = aCentavos(servicioPrecorte);
  return cent > 0n ? cent : null;
}

/** Servicio predeterminado por animal en centavos; un valor negativo no es un servicio válido (0). */
function porAnimalEfectivoCent(servicioPorAnimal) {
  const cent = aCentavos(servicioPorAnimal);
  return cent > 0n ? cent : 0n;
}

/**
 * Única implementación de la fórmula del gasto total (el plan de
 * `carnes_preliq_liquidar` sale de aquí; plpgsql no repite la fórmula):
 *
 *   servicioAplicado = servicioPrecorte (si > 0) ?? servicioPorAnimal x animales
 *   gastoTotal       = animalEnPie + servicioAplicado + Σ gastos (signo) + Σ saldos pendientes
 *
 * Entradas NUMERIC como texto/número en pesos; salidas en centavos BigInt.
 * `saldos` debe traer solo los dirigidos a esta preliquidación; se ignoran los
 * que declaran un estado distinto de `pendiente`.
 *
 * @returns {{servicioAplicadoCent: bigint, gastoTotalCent: bigint, costoPorAnimalCent: bigint,
 *   saldoIds: Array<*>, bloqueo?: "servicio_cero", plan: object}}
 */
export function gastoTotal({ animalEnPie, servicioPrecorte, servicioPorAnimal, animales, gastos = [], saldos = [] }) {
  if (!Number.isInteger(animales) || animales <= 0) {
    throw new ErrorDatosCosteo(`animales de la preliquidación debe ser un entero > 0: ${animales}`);
  }

  const precorte = precorteEfectivoCent(servicioPrecorte);
  const servicioAplicadoCent =
    precorte !== null ? precorte : porAnimalEfectivoCent(servicioPorAnimal) * BigInt(animales);

  let total = aCentavos(animalEnPie) + servicioAplicadoCent;
  for (const g of gastos) total += aCentavos(g.valor) * BigInt(g.signo);

  const saldoIds = [];
  for (const s of saldos) {
    if (s.estado !== undefined && s.estado !== "pendiente") continue;
    total += aCentavos(s.valor);
    saldoIds.push(s.id);
  }

  const costoPorAnimalCent = roundHalfAwayFromZero(total, BigInt(animales));
  const resultado = {
    servicioAplicadoCent,
    gastoTotalCent: total,
    costoPorAnimalCent,
    saldoIds,
    plan: {
      servicio_aplicado: centavosATexto(servicioAplicadoCent),
      gasto_total: centavosATexto(total),
      costo_por_animal: centavosATexto(costoPorAnimalCent),
      saldo_ids: saldoIds,
    },
  };
  if (servicioAplicadoCent === 0n) resultado.bloqueo = "servicio_cero";
  return resultado;
}

/**
 * ¿Cargar un servicio real desbloquea una preliquidación bloqueada por
 * `servicio_cero`? Solo si aún no se liquidó, no hay servicio precorte y el
 * predeterminado por animal es 0. Va como `p_desbloqueo` al PATCH de servicio.
 */
export function desbloqueaServicioCero({ liquidadaAt, servicioPrecorte, servicioPorAnimal }) {
  if (liquidadaAt) return false;
  return precorteEfectivoCent(servicioPrecorte) === null && porAnimalEfectivoCent(servicioPorAnimal) === 0n;
}

// ─── Costeo de una sede ────────────────────────────────────────────────────

const centavosAPesos = (centavos) => Number(centavosATexto(centavos));

/**
 * Especies cuyo servicio de compra se calcula sobre la preliquidación completa (regla de
 * negocio de nov-2026, res): la utilidad TOTAL (que ya suma las vísceras) / 2 se suma al
 * gasto global y ese total se reparte por la participación de cada sede en la compra
 * (animales). Las vísceras ya no se restan del costo de los cortes: entran aparte (CEI).
 * Las demás especies conservan la regla por sede (`costearSede` sin `servicioCompraCent`).
 */
export const ESPECIES_SERVICIO_GLOBAL = new Set(["res"]);

/**
 * Costo teórico y utilidad de una sede (sin servicio de compra). Es el primer paso de
 * `costearSede`; con servicio global se usa para sumar la utilidad de todas las sedes.
 *
 * @returns {{costoTeoricoCent: bigint, utilidadCent: bigint}}
 */
export function utilidadDeSede({ items, gastoSedeCent, especie, valorVicerasCent = 0n, valorRetomasCent = 0n }) {
  const gastoSede = aBigIntEntero(gastoSedeCent, "gastoSedeCent");
  const teorico = calcularCosteo({ items, gastos: [], bonificacionViceras: false });
  const costoTeoricoCent = aCentavos(teorico.costoTeorico);
  const utilidadCent = utilidadSede({
    especie,
    costoTeoricoCent,
    gastoSedeCent: gastoSede,
    valorVicerasCent,
    valorRetomasCent,
  });
  return { costoTeoricoCent, utilidadCent };
}

/**
 * Servicio de compra global repartido por sede: `round(utilidad total / 2)` distribuido con
 * el mismo acumulado por animales de `montoSedes` (participación en la compra). Una sede ya
 * enviada llega con `servicioCentFijo` y conserva lo que se le asignó.
 *
 * @param {Array<{sedeId: *, animales: number, servicioCentFijo?: bigint|null}>} sedesOrdenadas
 * @param {{utilidadTotalCent: bigint, animales: number}} opciones
 * @returns {{servicioTotalCent: bigint, porSede: Map<string, bigint>}}
 */
export function servicioCompraGlobal(sedesOrdenadas, { utilidadTotalCent, animales }) {
  const servicioTotalCent = roundHalfAwayFromZero(aBigIntEntero(utilidadTotalCent, "utilidadTotalCent"), 2n);
  const reparto = montoSedes(
    sedesOrdenadas.map((s) => ({
      sedeId: s.sedeId,
      animales: s.animales,
      gastoSedeCentFijo: s.servicioCentFijo ?? null,
    })),
    { gastoTotalCent: servicioTotalCent, animales },
  );
  return { servicioTotalCent, porSede: new Map(reparto.map((r) => [String(r.sedeId), r.gastoSedeCent])) };
}

/**
 * Costeo de una sede de la preliquidación. Envuelve `calcularCosteo` sin tocarlo:
 *
 *   1. costo teórico y utilidad = `utilidadDeSede` (la utilidad suma el aporte:
 *      vísceras en res, retomas en cerdo).
 *   2. servicio de compra:
 *      - por sede (sin `servicioCompraCent`): utilidad / 2, mitad hacia afuera del cero;
 *      - global (con `servicioCompraCent`, ver `ESPECIES_SERVICIO_GLOBAL`): el que le tocó
 *        a la sede en `servicioCompraGlobal`.
 *   3. UNA pasada final de `calcularCosteo` (`bonificacionViceras = false`) con
 *        por sede: costo real = gasto de sede + servicio de compra - aporte
 *        global:   costo real = gasto de sede + servicio de compra
 *      Esos renglones son los que se congelan y se envían.
 *
 * Bloqueos: solo la advertencia `factor_anula_costos` de la pasada final -> `costeo_invalido`
 * (cubre también un costo real <= 0), y en modo por sede un costo real mayor a 2x el teórico (techo de
 * seguridad, también `costeo_invalido`). Una utilidad negativa normal (por sede o total) no bloquea:
 * el servicio de compra sale negativo y el llamador solo avisa.
 *
 * @param {object} p
 * @param {Array} p.items renglones de carne `{cantidad, costo_base, ...}`
 * @param {bigint} p.gastoSedeCent gasto asignado a la sede (de `montoSedes`)
 * @param {"res"|"cerdo"} p.especie
 * @param {bigint} [p.valorVicerasCent]
 * @param {bigint} [p.valorRetomasCent]
 * @param {bigint|null} [p.servicioCompraCent] servicio global ya repartido; activa el modo global
 */
export function costearSede({
  items,
  gastoSedeCent,
  especie,
  valorVicerasCent = 0n,
  valorRetomasCent = 0n,
  servicioCompraCent: servicioGlobalCent = null,
}) {
  const gastoSede = aBigIntEntero(gastoSedeCent, "gastoSedeCent");
  const { costoTeoricoCent, utilidadCent } = utilidadDeSede({
    items,
    gastoSedeCent: gastoSede,
    especie,
    valorVicerasCent,
    valorRetomasCent,
  });

  const global = servicioGlobalCent != null;
  const servicioCompraCent = global
    ? aBigIntEntero(servicioGlobalCent, "servicioCompraCent")
    : roundHalfAwayFromZero(utilidadCent, 2n);

  const aporteCent = global ? 0n : aporteSede({ especie, valorVicerasCent, valorRetomasCent });
  const costoRealCent = gastoSede + servicioCompraCent - aporteCent;

  const costeoFinal = calcularCosteo({
    items,
    gastos: [
      {
        concepto: global
          ? "Gasto de sede y servicio de compra (participación en la compra)"
          : "Gasto de sede y servicio de compra, menos vísceras/retomas",
        valor: centavosAPesos(costoRealCent),
      },
    ],
    bonificacionViceras: false,
  });

  const bloqueos = [];
  // Una utilidad negativa NO bloquea (decisión de operaciones): la sede se envía con el servicio de compra
  // negativo y solo genera la novedad `utilidad_negativa_aviso`. `costeo_invalido` sigue protegiendo el costo real <= 0.
  // Techo de seguridad (por sede, cerdo): un costo real mayor al DOBLE del costo teórico deja cada renglón por
  // encima de 2x su precio de lista (costo_ajustado = costo_base x (1 - factor), factor < -1). Con el servicio
  // por sede, costo real = (teórico + gasto - aporte) / 2, así que equivale a utilidad < -2 x teórico: casi
  // seguro un gasto mal digitado. El límite es inclusivo: exactamente 2x pasa; solo lo estrictamente mayor bloquea.
  if (!global && costoTeoricoCent > 0n && costoRealCent > 2n * costoTeoricoCent) {
    bloqueos.push({
      motivo: "costeo_invalido",
      detalle:
        "La pérdida de la sede es tan alta que los costos superarían el doble del precio de lista: " +
        `revise el gasto digitado (utilidad ${centavosATexto(utilidadCent)}, costo teórico ${centavosATexto(costoTeoricoCent)}).`,
    });
  }
  const anula = costeoFinal.advertencias.find((a) => a.codigo === "factor_anula_costos");
  if (anula) bloqueos.push({ motivo: "costeo_invalido", detalle: anula.mensaje });

  return {
    costoTeoricoCent,
    utilidadCent,
    servicioCompraCent,
    costeoFinal,
    bloqueos,
    plan: {
      gasto_sede: centavosATexto(gastoSede),
      utilidad: centavosATexto(utilidadCent),
      servicio_compra: centavosATexto(servicioCompraCent),
      valor_viceras: centavosATexto(especie === "res" ? valorVicerasCent : 0n),
      valor_retomas: centavosATexto(especie === "cerdo" ? valorRetomasCent : 0n),
    },
  };
}
