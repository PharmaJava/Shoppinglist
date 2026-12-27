import type { Locale } from "@/lib/supabase/types";
import { isKnownProduct } from "./categorize";

export interface ParsedVoiceItem {
  name: string;
  qty: number | null;
  unit: string | null;
}

const SEPARATORS: Record<Locale, RegExp> = {
  es: /,| y | e (?=[aeiouáéíóú])/gi,
  en: /,| and /gi,
};

/**
 * Las cantidades se entienden en los dos idiomas, sin mirar el de la interfaz.
 *
 * Quien tiene el móvil en inglés y escribe la compra en español escribe «dos
 * litros de leche», y eso tiene que dar 2 litros de leche igual que si la
 * interfaz estuviera en español. No hay riesgo de confusión: ninguna palabra
 * de estas listas es un producto en el otro idioma, y la comprobación es de
 * palabra completa.
 *
 * Los **separadores** (más abajo) sí siguen siendo del idioma de la interfaz.
 * Ahí la diferencia importa: partir por «y» donde no toca inventa un producto
 * («pimiento verde y rojo» → «Rojo»), y dejar una línea sin partir sólo deja
 * una línea larga que se lee perfectamente.
 */
const NUMBER_WORDS: Record<Locale, Record<string, number>> = {
  es: {
    un: 1,
    uno: 1,
    una: 1,
    dos: 2,
    tres: 3,
    cuatro: 4,
    cinco: 5,
    seis: 6,
    siete: 7,
    ocho: 8,
    nueve: 9,
    diez: 10,
    docena: 12,
  },
  en: {
    a: 1,
    an: 1,
    one: 1,
    two: 2,
    three: 3,
    four: 4,
    five: 5,
    six: 6,
    seven: 7,
    eight: 8,
    nine: 9,
    ten: 10,
    dozen: 12,
  },
};

const CONNECTOR_WORDS: Record<Locale, string> = {
  es: "de",
  en: "of",
};

const UNIT_WORDS: Record<Locale, string[]> = {
  es: [
    "kg",
    "kilo",
    "kilos",
    "g",
    "gr",
    "gramo",
    "gramos",
    "l",
    "litro",
    "litros",
    "paquete",
    "paquetes",
    "lata",
    "latas",
    "botella",
    "botellas",
    "docena",
    "docenas",
    "barra",
    "barras",
  ],
  en: [
    "kg",
    "kilo",
    "kilos",
    "g",
    "gram",
    "grams",
    "l",
    "liter",
    "liters",
    "litre",
    "litres",
    "pack",
    "packs",
    "can",
    "cans",
    "bottle",
    "bottles",
    "dozen",
    "dozens",
    "loaf",
    "loaves",
  ],
};

const TODOS_LOS_NUMEROS: Record<string, number> = { ...NUMBER_WORDS.es, ...NUMBER_WORDS.en };
const TODAS_LAS_UNIDADES: string[] = [...UNIT_WORDS.es, ...UNIT_WORDS.en];
const TODOS_LOS_CONECTORES: string[] = Object.values(CONNECTOR_WORDS);

/** Viñetas con las que la gente pega listas desde notas o desde un chat. */
const BULLET = /^[\s\u00a0]*[-–—*•·+]+\s*/;

/**
 * Convierte texto libre en una lista de productos, venga dictado, escrito o
 * pegado de otro sitio.
 *
 * Heurística deliberadamente simple (docs/00-PLAN.md §7.2): separa por saltos
 * de línea y por comas y conjunción, y reconoce la cantidad escrita como la
 * escribe la gente —al principio al dictar ("dos litros de leche"), al final
 * al teclear ("carne picada 500 g", "tomates x3", "huevos 24").
 *
 * El salto de línea manda sobre todo lo demás: una lista pegada desde las
 * notas del móvil viene con un producto por línea y sin una sola coma, y hasta
 * ahora entraba entera como un único producto llamado "agua gazpacho
 * chocolate galletas…".
 *
 * Y cuando no hay ni comas ni saltos —"leche pan tomate", escrito de un tirón
 * en la portada— se separa por palabras, pero sólo si todas son productos
 * conocidos (ver `separarProductosSueltos`).
 */
export function parseVoiceTranscript(transcript: string, locale: Locale): ParsedVoiceItem[] {
  const segments = transcript
    .toLowerCase()
    // En español la coma es a la vez separador de productos y separador
    // decimal: sin esto, "queso 1,5 kg" se parte en dos productos. Se pasa a
    // punto antes de separar. Se hace por sustitución y no con un lookbehind
    // en el separador porque Safari no los soporta hasta la 16.4.
    .replace(/(\d),(\d)/g, "$1.$2")
    // Primero las líneas; dentro de cada una siguen valiendo comas y
    // conjunciones, para que «pan y leche» en una sola línea se parta igual.
    .split(/\r?\n/)
    .flatMap((line) => line.split(SEPARATORS[locale]))
    .map((segment) => segment.replace(BULLET, "").trim())
    .filter(Boolean)
    .flatMap((segment) => separarProductosSueltos(segment, locale));

  return dedupe(segments.map((segment) => parseSegment(segment)));
}

interface Pieza {
  tipo: "producto" | "cantidad" | "veces";
  texto: string;
  /** «2 kg de»: con unidad y «de» se sabe que acompaña a lo que viene. */
  clara: boolean;
}

/**
 * "leche pan tomate" son tres cosas, no una.
 *
 * Escribir sin comas es lo natural cuando se va rápido. Pero separar por
 * espacios a secas rompería "carne picada", "papel higiénico" o "queso de
 * cabra", que son un producto con nombre de dos palabras y son igual de
 * frecuentes.
 *
 * La regla que distingue un caso del otro: se parte **sólo si cada palabra que
 * no sea una cantidad es, ella sola, un producto conocido** —del diccionario o
 * del catálogo—. En "carne picada", "picada" no lo es, así que no se toca.
 * Equivocarse hacia este lado es lo correcto: dejar junto lo que iba separado
 * se arregla borrando una línea; partir "carne picada" en dos deja al usuario
 * con dos productos que no existen.
 *
 * Con cantidades sólo se parte si hay una **en medio** de la frase y no deja
 * dudas: "leche pan 2 kg de tomates" son leche, pan y 2 kg de tomates; "leche
 * 2 pan 3", cada cosa con la suya. Con la cantidad sólo al principio o al
 * final, o con un número suelto en medio, es un producto de varias palabras
 * ("zumo naranja 2 l", "yogur 0 azúcar", "galletas 5 cereales").
 */
function separarProductosSueltos(segment: string, locale: Locale): string[] {
  const words = segment.split(/\s+/).filter(Boolean);
  if (words.length < 2) return [segment];

  const piezas: Pieza[] = [];
  for (let i = 0; i < words.length; ) {
    const palabra = words[i] as string;
    const veces = /^[x×]\d+([.,]\d+)?$/.test(palabra);
    const cantidad = veces ? null : readAmount(words, i);
    const largo = veces ? 1 : (cantidad?.words ?? 0);

    if (largo) {
      const conector = TODOS_LOS_CONECTORES.includes(words[i + largo] ?? "") ? 1 : 0;
      piezas.push({
        tipo: veces ? "veces" : "cantidad",
        texto: words.slice(i, i + largo + conector).join(" "),
        clara: Boolean(cantidad?.unit) && conector === 1,
      });
      i += largo + conector;
    } else {
      if (!isKnownProduct(palabra, locale)) return [segment];
      piezas.push({ tipo: "producto", texto: palabra, clara: false });
      i += 1;
    }
  }

  const primero = piezas.findIndex((pieza) => pieza.tipo === "producto");
  const ultimo = piezas.findLastIndex((pieza) => pieza.tipo === "producto");
  const enMedio = piezas.filter((p, i) => p.tipo !== "producto" && i > primero && i < ultimo);
  const hayCantidad = piezas.some((pieza) => pieza.tipo !== "producto");
  if (hayCantidad && enMedio.length === 0) return [segment];

  // Si empieza por producto y acaba en cantidad, van detrás de cada cosa
  // ("leche 2 pan 3"). "x3" va detrás siempre.
  const detras = piezas[0]?.tipo === "producto" && piezas.at(-1)?.tipo !== "producto";

  // "galletas 5 cereales" o "leche 2 litros pan": no se sabe si el número es
  // del nombre o de quién es. Se deja junto. «0» nunca es una cantidad.
  const dudosa = (pieza: Pieza) =>
    pieza.tipo === "cantidad" && (/^0+$/.test(pieza.texto) || (!detras && !pieza.clara));
  if (enMedio.some(dudosa)) return [segment];

  const trozos: string[] = [];
  let pendiente: string[] = [];

  for (const pieza of piezas) {
    if (pieza.tipo === "producto") {
      trozos.push([...pendiente, pieza.texto].join(" "));
      pendiente = [];
    } else if ((detras || pieza.tipo === "veces") && trozos.length > 0) {
      trozos[trozos.length - 1] += ` ${pieza.texto}`;
    } else {
      pendiente.push(pieza.texto);
    }
  }

  // Un solo producto se devuelve tal cual se escribió.
  return trozos.length > 1 && pendiente.length === 0 ? trozos : [segment];
}

/**
 * Quita los repetidos de una misma tanda.
 *
 * Una lista pegada casi siempre trae duplicados —se apunta «gazpacho» el lunes
 * y otra vez el jueves— y tres líneas iguales en la lista de la compra no
 * significan tres gazpachos: significan que hay que comprar gazpacho. Quien
 * quiera dos escribe «gazpacho x2», que el parser ya entiende.
 *
 * Se conserva la primera aparición, pero hereda la cantidad de cualquiera de
 * las repetidas: al pegar «agua» y más abajo «agua 6», lo que se quería decir
 * era seis.
 */
function dedupe(items: ParsedVoiceItem[]): ParsedVoiceItem[] {
  const byName = new Map<string, ParsedVoiceItem>();

  for (const item of items) {
    const key = item.name.toLowerCase();
    const seen = byName.get(key);

    if (!seen) {
      byName.set(key, item);
      continue;
    }
    if (seen.qty === null && item.qty !== null) {
      byName.set(key, { ...seen, qty: item.qty, unit: item.unit });
    }
  }

  return [...byName.values()];
}

interface Amount {
  qty: number;
  unit: string | null;
  /** Palabras que ocupa, para saber qué queda como nombre. */
  words: number;
}

function parseSegment(segment: string): ParsedVoiceItem {
  // "tomates x3": multiplicador al final. Es unidades, nunca peso, así que no
  // lleva unidad asociada.
  const multiplier = segment.match(/[x×]\s*(\d+(?:[.,]\d+)?)\s*$/);
  if (multiplier?.index !== undefined && multiplier[1]) {
    const name = segment.slice(0, multiplier.index).trim();
    if (name) return { name: capitalize(name), qty: toNumber(multiplier[1]), unit: null };
  }

  const words = segment.split(/\s+/);

  // Cantidad al principio: "dos litros de leche", "500 g de carne picada".
  const leading = readAmount(words, 0);
  if (leading) {
    const rest = words
      .slice(leading.words)
      .filter((word) => !TODOS_LOS_CONECTORES.includes(word))
      .join(" ")
      .trim();
    if (rest) return { name: capitalize(rest), qty: leading.qty, unit: leading.unit };
  }

  // Cantidad al final: "carne picada 500 g", "leche 2 litros", "arroz 1kg".
  // Se recorre hacia atrás buscando un punto desde el que la cantidad llegue
  // justo hasta el final; así "2 latas de atún 400 g" no confunde las dos.
  for (let start = words.length - 1; start >= 1; start -= 1) {
    const trailing = readAmount(words, start);
    if (trailing && start + trailing.words === words.length) {
      const rest = words.slice(0, start).join(" ").trim();
      if (rest) return { name: capitalize(rest), qty: trailing.qty, unit: trailing.unit };
    }
  }

  return { name: capitalize(segment), qty: null, unit: null };
}

/** Lee una cantidad (y su unidad, si la lleva) empezando en `index`. */
function readAmount(words: string[], index: number): Amount | null {
  const token = words[index];
  if (!token) return null;

  const unitWords = TODAS_LAS_UNIDADES;
  const numberWords = TODOS_LOS_NUMEROS;

  // "500g", "1,5kg": número y unidad pegados, como se teclea de verdad.
  const glued = token.match(/^(\d+(?:[.,]\d+)?)([a-zá-ú]+)$/);
  if (glued?.[1] && glued[2] && unitWords.includes(glued[2])) {
    return { qty: toNumber(glued[1]), unit: glued[2], words: 1 };
  }

  let qty: number | null = null;
  if (/^\d/.test(token)) {
    const parsed = toNumber(token);
    if (!Number.isNaN(parsed)) qty = parsed;
  } else if (token in numberWords) {
    qty = numberWords[token] ?? null;
  }
  if (qty === null) return null;

  const next = words[index + 1];
  if (next && unitWords.includes(next)) return { qty, unit: next, words: 2 };

  return { qty, unit: null, words: 1 };
}

function toNumber(text: string): number {
  return Number.parseFloat(text.replace(",", "."));
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
