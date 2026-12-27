import type { RealtimeChannel } from "@supabase/supabase-js";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import type { ListItemRow, ListRow, ListSectionRow } from "@/lib/supabase/types";

export interface ListRealtimeHandlers {
  onItem: (item: ListItemRow) => void;
  onList: (list: ListRow) => void;
}

interface Entry {
  channel: RealtimeChannel;
  handlers: Set<ListRealtimeHandlers>;
}

/**
 * Un canal por lista, compartido por todo el que la mire.
 *
 * supabase-js devuelve **el mismo canal** cuando se le pide dos veces el mismo
 * topic, y añadirle un `postgres_changes` después de `subscribe()` lanza
 * excepción:
 *
 *     cannot add `postgres_changes` callbacks for realtime:list:<id>
 *     after `subscribe()`
 *
 * Eso es lo que rompía al abrir la hoja de compartir: la vista de la lista ya
 * tenía su canal suscrito y la hoja, que también lee la lista, intentaba
 * montar el suyo encima. La excepción escapaba del render y se llevaba la
 * página entera por delante.
 *
 * Así que la suscripción deja de ser de cada componente y pasa a ser de la
 * lista: el primero que llega la crea, los demás se enganchan, y se cierra
 * cuando se va el último.
 */
const entries = new Map<string, Entry>();

export function subscribeToList(listId: string, handlers: ListRealtimeHandlers): () => void {
  const entry = entries.get(listId) ?? open(listId);
  entry.handlers.add(handlers);

  return () => {
    entry.handlers.delete(handlers);
    if (entry.handlers.size > 0) return;

    // El último apaga la luz. Sin esto quedaría un websocket abierto por cada
    // lista visitada durante la sesión.
    entries.delete(listId);
    getSupabaseBrowserClient().removeChannel(entry.channel);
  };
}

function open(listId: string): Entry {
  const handlers = new Set<ListRealtimeHandlers>();
  const supabase = getSupabaseBrowserClient();

  const channel = supabase
    .channel(`list:${listId}`)
    .on<ListItemRow>(
      "postgres_changes",
      { event: "*", schema: "public", table: "list_items", filter: `list_id=eq.${listId}` },
      (payload) => {
        const incoming = rowFromChange(payload.eventType, payload.new, payload.old);
        if (!incoming) return;
        for (const handler of handlers) handler.onItem(incoming);
      },
    )
    .on<ListRow>(
      "postgres_changes",
      { event: "UPDATE", schema: "public", table: "lists", filter: `id=eq.${listId}` },
      (payload) => {
        if (!payload.new) return;
        for (const handler of handlers) handler.onList(payload.new as ListRow);
      },
    )
    .subscribe();

  const entry: Entry = { channel, handlers };
  entries.set(listId, entry);
  return entry;
}

const sectionEntries = new Map<
  string,
  { channel: RealtimeChannel; handlers: Set<(section: ListSectionRow) => void> }
>();

/**
 * Las secciones van en su propio canal y sólo se piden en listas de equipaje.
 * Si una tabla de un canal no está publicada —la migración 0018 sin aplicar—,
 * Realtime rechaza el canal entero: junto a los productos, se perdía el tiempo
 * real de la compra.
 */
export function subscribeToSections(
  listId: string,
  onSection: (section: ListSectionRow) => void,
): () => void {
  let entry = sectionEntries.get(listId);

  if (!entry) {
    const handlers = new Set<(section: ListSectionRow) => void>();
    const channel = getSupabaseBrowserClient()
      .channel(`sections:${listId}`)
      .on<ListSectionRow>(
        "postgres_changes",
        { event: "*", schema: "public", table: "list_sections", filter: `list_id=eq.${listId}` },
        (payload) => {
          const incoming = rowFromChange(payload.eventType, payload.new, payload.old);
          if (!incoming) return;
          for (const handler of handlers) handler(incoming);
        },
      )
      .subscribe();
    entry = { channel, handlers };
    sectionEntries.set(listId, entry);
  }

  const current = entry;
  current.handlers.add(onSection);

  return () => {
    current.handlers.delete(onSection);
    if (current.handlers.size > 0) return;
    sectionEntries.delete(listId);
    getSupabaseBrowserClient().removeChannel(current.channel);
  };
}

/**
 * La fila que hay que aplicar a la lista, según lo que haya pasado.
 *
 * En un borrado físico Supabase manda `new` vacío y en `old` sólo la clave
 * primaria. Se entrega como una baja —con `deleted_at` puesto, que es lo que
 * entiende quien escucha— en vez de como un producto: coger `new` porque «hay
 * algo» colaba en la lista una fila vacía.
 */
function rowFromChange<Row extends { id: string; deleted_at: string | null }>(
  eventType: string,
  next: Partial<Row>,
  previous: Partial<Row>,
): Row | null {
  if (eventType === "DELETE") {
    return previous.id ? ({ ...previous, deleted_at: new Date().toISOString() } as Row) : null;
  }
  return next.id ? (next as Row) : null;
}

/** Sólo para los tests: deja el módulo como recién cargado. */
export function resetListSubscriptions(): void {
  entries.clear();
  sectionEntries.clear();
}
