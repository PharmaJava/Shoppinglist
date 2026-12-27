import { nanoid } from "nanoid";
import { ensureGuestSession } from "@/features/auth/ensure-guest-session";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { getCurrentUserId } from "@/lib/supabase/get-current-user-id";
import type { ListKind, ListRole, Locale } from "@/lib/supabase/types";
import { queueRowMutation } from "@/lib/sync/flush";
import { isMissingTable, withoutEmptySection } from "@/lib/sync/schema-compat";
import { categorize } from "./categorize";
import { recordProductPrice, recordProductsAdded } from "./history";
import { type ParsedVoiceItem, parseVoiceTranscript } from "./parse-voice";
import { keyAtEnd } from "./sort-key";
import type { Category, List, ListItem, ListSection, ListWithItems } from "./types";

export class PackingUnavailableError extends Error {
  constructor() {
    super("packing_unavailable");
    this.name = "PackingUnavailableError";
  }
}

/**
 * Crea una lista vacía (el propietario se añade solo, vía trigger). Requiere
 * red: es el único punto de entrada que garantiza que la lista existe en el
 * servidor antes de navegar a `/l/[listId]`, que lee por red la primera vez.
 */
export async function createList(title: string, kind: ListKind = "shopping"): Promise<List> {
  const ownerId = await ensureGuestSession();
  const supabase = getSupabaseBrowserClient();

  const { data, error } = await supabase
    .from("lists")
    // `kind` sólo viaja cuando no es el de serie: sin la migración 0018 la
    // columna no existe y crear una lista de la compra fallaría.
    .insert({
      id: crypto.randomUUID(),
      title,
      owner_id: ownerId,
      ...(kind === "shopping" ? {} : { kind }),
    })
    .select()
    .single();

  // PGRST204: la columna no existe, o sea, falta la migración 0018.
  if (kind === "packing" && error?.code === "PGRST204") throw new PackingUnavailableError();
  if (error || !data) throw new Error(error?.message ?? "No se pudo crear la lista.");
  return data;
}

interface ItemExtras {
  qty?: number | null;
  unit?: string | null;
  categoryId?: string | null;
  /** En las listas de equipaje, la sección en la que va. */
  sectionId?: string | null;
}

function buildItem(
  listId: string,
  name: string,
  locale: Locale,
  lastSortKey: string | null,
  userId: string | null,
  extra?: ItemExtras,
): ListItem {
  const now = new Date().toISOString();

  return {
    id: crypto.randomUUID(),
    list_id: listId,
    name: name.trim(),
    qty: extra?.qty ?? null,
    unit: extra?.unit ?? null,
    note: null,
    // Una categoría explícita (la que trae una plantilla) manda sobre la
    // deducida del nombre: está revisada a mano y es más fiable.
    category_id: extra?.categoryId ?? categorize(name, locale),
    price_cents: null,
    is_checked: false,
    checked_by: null,
    checked_at: null,
    assigned_to: null,
    sort_key: keyAtEnd(lastSortKey),
    created_by: userId,
    created_at: now,
    updated_at: now,
    deleted_at: null,
    section_id: extra?.sectionId ?? null,
  };
}

/** Las filas de varios productos seguidos, con claves de orden consecutivas
 *  para que conserven el orden en que llegan. */
function buildItems(
  listId: string,
  entries: Array<{ name: string } & ItemExtras>,
  locale: Locale,
  lastSortKey: string | null,
  userId: string | null,
): ListItem[] {
  const rows: ListItem[] = [];
  let cursor = lastSortKey;

  for (const { name, ...extra } of entries) {
    const row = buildItem(listId, name, locale, cursor, userId, extra);
    rows.push(row);
    cursor = row.sort_key;
  }

  return rows;
}

/**
 * Añade un producto. Se encola en el outbox (IndexedDB): funciona sin red y
 * se sincroniza sola al recuperar conexión (ver src/lib/sync).
 */
export async function addItem(
  listId: string,
  name: string,
  locale: Locale,
  lastSortKey: string | null,
  extra?: ItemExtras,
): Promise<ListItem> {
  const row = buildItem(listId, name, locale, lastSortKey, await getCurrentUserId(), extra);
  await queueRowMutation("list_items", row);
  return row;
}

/**
 * Añade varios productos de una vez (resultado del parser de voz),
 * conservando el orden hablado con claves de orden consecutivas.
 */
export async function addParsedItems(
  listId: string,
  items: ParsedVoiceItem[],
  locale: Locale,
  lastSortKey: string | null,
  sectionId: string | null = null,
): Promise<ListItem[]> {
  const created = buildItems(
    listId,
    items.map((item) => ({ ...item, sectionId })),
    locale,
    lastSortKey,
    await getCurrentUserId(),
  );
  for (const row of created) await queueRowMutation("list_items", row);

  // Único punto donde se aprende del usuario al añadir a mano o por voz: todo
  // lo que crea productos pasa por aquí. En segundo plano y sin esperar.
  recordProductsAdded(created.map((row) => ({ name: row.name, categoryId: row.category_id })));

  return created;
}

/**
 * Guarda de una vez los productos de una lista recién creada.
 *
 * Crear la lista ya exige red, así que aquí se aprovecha: una sola petición
 * en vez de una por producto, y **antes** de abrir la lista. Encolarlos y
 * navegar enseguida abría una lista a medio llenar, que se iba completando a
 * trompicones delante de quien acababa de escribirla.
 *
 * Si la red se cae justo entre crear la lista y esto, no se pierde nada: van
 * a la cola y llegan al volver la conexión, con los mismos ids — repetirlos
 * no duplica.
 */
async function saveInitialRows(sections: ListSection[], items: ListItem[]): Promise<void> {
  const supabase = getSupabaseBrowserClient();

  // Las secciones primero: los productos las referencian, y la base rechaza
  // un producto cuya sección aún no existe. Si ellas no llegan, los productos
  // tampoco se intentan: van detrás a la cola, que respeta el orden.
  if (sections.length > 0) {
    const { error } = await supabase.from("list_sections").upsert(sections);
    if (error) {
      for (const row of sections) await queueRowMutation("list_sections", row);
      for (const row of items) await queueRowMutation("list_items", row);
      return;
    }
  }

  if (items.length === 0) return;
  const { error } = await supabase.from("list_items").upsert(withoutEmptySection(items));
  if (!error) return;

  for (const row of items) await queueRowMutation("list_items", row);
}

/** Crea la lista con sus productos ya dentro, que es lo que hay que tener
 *  antes de enseñarla. */
async function createListWithItems(
  title: string,
  entries: Array<{ name: string } & ItemExtras>,
  locale: Locale,
): Promise<ListWithItems> {
  const list = await createList(title);
  const items = buildItems(list.id, entries, locale, null, list.owner_id);
  await saveInitialRows([], items);
  return { list, items, sections: [] };
}

/**
 * Crea la lista y sus productos a partir de lo escrito en la landing.
 *
 * Se reutiliza el parser de voz: "leche, pan, tomates" debe separarse igual
 * escrito que dictado, y de paso se reconocen cantidades ("2 litros de leche").
 * El título llega ya traducido desde el componente, que es quien tiene i18n.
 */
export async function createListFromInput(
  input: string,
  locale: Locale,
  title: string,
): Promise<ListWithItems> {
  const parsed = parseVoiceTranscript(input, locale);
  const items: ParsedVoiceItem[] =
    parsed.length > 0 ? parsed : [{ name: input.trim(), qty: null, unit: null }];

  const created = await createListWithItems(title, items, locale);
  recordProductsAdded(
    created.items.map((row) => ({ name: row.name, categoryId: row.category_id })),
  );
  return created;
}

export interface TemplateListItem {
  name: string;
  qty?: number;
  unit?: string;
  categoryId: string;
}

/**
 * Crea una lista propia a partir de una plantilla de contenido.
 *
 * Conserva el orden en que la plantilla presenta los productos —agrupados por
 * pasillo— porque es el recorrido que el usuario acaba de leer en la página.
 */
export async function createListFromTemplate(
  title: string,
  items: TemplateListItem[],
  locale: Locale,
): Promise<ListWithItems> {
  const created = await createListWithItems(title, items, locale);
  recordProductsAdded(items.map((item) => ({ name: item.name, categoryId: item.categoryId })));
  return created;
}

export async function toggleItem(item: ListItem, isChecked: boolean): Promise<ListItem> {
  const userId = await getCurrentUserId();
  const row: ListItem = {
    ...item,
    is_checked: isChecked,
    checked_by: isChecked ? userId : null,
    checked_at: isChecked ? new Date().toISOString() : null,
    updated_at: new Date().toISOString(),
  };

  await queueRowMutation("list_items", row);
  return row;
}

export interface ItemEdits {
  name?: string;
  qty?: number | null;
  unit?: string | null;
  priceCents?: number | null;
}

/**
 * Corrige un producto ya añadido: su nombre, su cantidad, su unidad o su
 * precio.
 *
 * Pasa por el outbox como el resto de escrituras, así que se puede corregir
 * dentro del supermercado sin cobertura. No se recategoriza al cambiar el
 * nombre: si alguien lo movió de pasillo a mano, reescribirlo aquí desharía
 * esa decisión.
 */
export async function updateItem(item: ListItem, edits: ItemEdits): Promise<ListItem> {
  const row: ListItem = {
    ...item,
    name: edits.name?.trim() || item.name,
    qty: edits.qty === undefined ? item.qty : edits.qty,
    unit: edits.unit === undefined ? item.unit : edits.unit,
    price_cents: edits.priceCents === undefined ? item.price_cents : edits.priceCents,
    updated_at: new Date().toISOString(),
  };

  // Se aprende sólo del precio que alguien escribe a mano; los que vengan de
  // otro sitio no dicen nada sobre lo que paga esta persona.
  if (edits.priceCents !== undefined && edits.priceCents !== null) {
    recordProductPrice(row.name, edits.priceCents);
  }

  await queueRowMutation("list_items", row);
  return row;
}

/** Deshace un borrado. El producto sigue en la tabla con `deleted_at`, así que
 *  basta con limpiarlo: conserva su id, su orden y quién lo añadió. */
export async function restoreItem(item: ListItem): Promise<ListItem> {
  const row: ListItem = {
    ...item,
    deleted_at: null,
    updated_at: new Date().toISOString(),
  };

  await queueRowMutation("list_items", row);
  return row;
}

export async function deleteItem(item: ListItem): Promise<void> {
  const row: ListItem = {
    ...item,
    deleted_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  await queueRowMutation("list_items", row);
}

/**
 * Una sección nueva en una lista de equipaje. Por el outbox, como los
 * productos: se puede montar la maleta sin cobertura.
 */
export async function addSection(
  listId: string,
  name: string,
  lastSortKey: string | null,
): Promise<ListSection> {
  const now = new Date().toISOString();
  const row: ListSection = {
    id: crypto.randomUUID(),
    list_id: listId,
    name: name.trim(),
    sort_key: keyAtEnd(lastSortKey),
    created_by: await getCurrentUserId(),
    created_at: now,
    updated_at: now,
    deleted_at: null,
  };

  await queueRowMutation("list_sections", row);
  return row;
}

export async function renameSection(section: ListSection, name: string): Promise<ListSection> {
  const row: ListSection = { ...section, name: name.trim(), updated_at: new Date().toISOString() };
  await queueRowMutation("list_sections", row);
  return row;
}

/**
 * Borra una sección **con lo que lleva dentro**. Si los productos se
 * quedaran sueltos, borrar «Maleta Dani» dejaría su cargador y su cartera
 * flotando en la lista sin que nadie lo hubiera pedido.
 */
export async function deleteSection(section: ListSection, items: ListItem[]): Promise<void> {
  const now = new Date().toISOString();
  for (const item of items) {
    await queueRowMutation("list_items", { ...item, deleted_at: now, updated_at: now });
  }
  await queueRowMutation("list_sections", { ...section, deleted_at: now, updated_at: now });
}

export async function renameList(list: List, title: string): Promise<List> {
  const row: List = { ...list, title, updated_at: new Date().toISOString() };
  await queueRowMutation("lists", row);
  return row;
}

/** Fija o quita el presupuesto de la lista. `null` es «sin presupuesto». */
export async function setListBudget(list: List, budgetCents: number | null): Promise<List> {
  const row: List = { ...list, budget_cents: budgetCents, updated_at: new Date().toISOString() };
  await queueRowMutation("lists", row);
  return row;
}

/**
 * Archiva o recupera una lista. Archivar no borra nada: la saca del panel y
 * la deja en su propia sección, que es lo que se quiere con la compra de la
 * semana pasada.
 *
 * Es un cambio de la lista, no de quien la mira, así que afecta a todos sus
 * miembros. Con una sola columna `archived_at` no hay alternativa, y para el
 * caso real —una lista terminada entre quienes la compartieron— es lo
 * esperable.
 */
export async function setListArchived(list: List, archived: boolean): Promise<List> {
  const row: List = {
    ...list,
    archived_at: archived ? new Date().toISOString() : null,
    updated_at: new Date().toISOString(),
  };
  await queueRowMutation("lists", row);
  return row;
}

/**
 * Borra la lista entera. Sus productos, miembros e invitaciones se van con
 * ella por las claves ajenas (`on delete cascade`, migración 0001).
 *
 * No pasa por el outbox como el resto de cambios, y es a propósito: borrar es
 * definitivo, y quien lo pide tiene que saber en el momento si ha ocurrido,
 * no enterarse media hora después al recuperar cobertura. Sin red, falla y se
 * dice.
 *
 * Sólo el propietario puede (`lists_delete`, migración 0001). A los demás RLS
 * no les da error: simplemente no borra ninguna fila. Por eso se mira lo
 * devuelto — decir «lista borrada» de una lista que sigue ahí es peor que el
 * propio fallo.
 */
export async function deleteList(listId: string): Promise<void> {
  const supabase = getSupabaseBrowserClient();
  const { data, error } = await supabase.from("lists").delete().eq("id", listId).select("id");

  if (error) throw new Error(error.message);
  if (!data || data.length === 0) {
    throw new Error("Sólo quien creó la lista puede borrarla.");
  }
}

/**
 * Vuelve a abrir una lista que se dio por terminada sola, con otras 24 horas.
 *
 * Va por RPC y no por el outbox como el resto: `auto_finish_at` no se puede
 * escribir desde el cliente (migración 0015), así que la fecha nueva la pone
 * la base de datos. Eso significa que reabrir necesita red — es una acción
 * deliberada y puntual, no algo que se haga dentro del súper sin cobertura.
 */
export async function reopenList(listId: string): Promise<void> {
  const supabase = getSupabaseBrowserClient();
  const { error } = await supabase.rpc("reopen_list", { p_list: listId });

  if (error) throw new Error(error.message);
}

/**
 * Copia una lista con todos sus productos sin marcar: «volver a comprar».
 *
 * Conserva cantidad, unidad y categoría —incluidas las que se movieron de
 * pasillo a mano— y el orden original. No toca el historial personal: son los
 * mismos productos de siempre, contarlos otra vez sólo desvirtuaría el «lo
 * que sueles comprar».
 */
export async function duplicateList(
  listId: string,
  title: string,
  locale: Locale,
): Promise<ListWithItems> {
  const original = await fetchListWithItems(listId);
  const list = await createList(title, original.list.kind);

  // Cada sección con un id nuevo —es de otra lista— y cada producto
  // apuntando a la copia de la suya. Sin esto, duplicar «Maleta Dani» para
  // hacer la de Ana dejaba todo suelto, sin secciones.
  const now = new Date().toISOString();
  const newSectionId = new Map<string, string>();
  const sections: ListSection[] = original.sections.map((section) => {
    const id = crypto.randomUUID();
    newSectionId.set(section.id, id);
    return {
      ...section,
      id,
      list_id: list.id,
      created_by: list.owner_id,
      created_at: now,
      updated_at: now,
    };
  });

  const items = buildItems(
    list.id,
    original.items.map((item) => ({
      name: item.name,
      qty: item.qty,
      unit: item.unit,
      categoryId: item.category_id,
      sectionId: item.section_id ? (newSectionId.get(item.section_id) ?? null) : null,
    })),
    locale,
    null,
    list.owner_id,
  );

  await saveInitialRows(sections, items);
  return { list, items, sections };
}

export class ListNotFoundError extends Error {
  constructor() {
    super("Lista no encontrada.");
    this.name = "ListNotFoundError";
  }
}

export async function fetchListWithItems(listId: string): Promise<ListWithItems> {
  const supabase = getSupabaseBrowserClient();

  const [
    { data: list, error: listError },
    { data: items, error: itemsError },
    { data: sections, error: sectionsError },
  ] = await Promise.all([
    supabase.from("lists").select().eq("id", listId).single(),
    supabase
      .from("list_items")
      .select()
      .eq("list_id", listId)
      .is("deleted_at", null)
      .order("sort_key", { ascending: true }),
    // En una lista de la compra vuelve vacía. Se pide igual, en paralelo, para
    // no tener que saber el tipo antes de pedir nada.
    supabase
      .from("list_sections")
      .select()
      .eq("list_id", listId)
      .is("deleted_at", null)
      .order("sort_key", { ascending: true }),
  ]);

  // PGRST116: no hay fila que esta persona pueda ver. Reintentar no lo cambia.
  if (listError?.code === "PGRST116" || (!listError && !list)) throw new ListNotFoundError();
  if (listError || !list) throw new Error(listError?.message ?? "Lista no encontrada.");
  if (itemsError) throw new Error(itemsError.message);
  if (sectionsError && !isMissingTable(sectionsError)) throw new Error(sectionsError.message);

  return { list, items: items ?? [], sections: sections ?? [] };
}

export interface ListSummary {
  list: List;
  totalItems: number;
  checkedItems: number;
}

/**
 * Todas las listas a las que el usuario tiene acceso, con su progreso.
 *
 * Son dos consultas y no un `count` embebido a propósito: PostgREST sabe
 * contar filas relacionadas, pero no dos veces con filtros distintos, y aquí
 * hacen falta el total y los ya marcados. Traer `list_id` e `is_checked` de
 * los productos vivos es una carga mínima —bytes por producto— y da el dato
 * exacto sin añadir una vista a la base de datos.
 */
export async function fetchMyLists(): Promise<ListSummary[]> {
  // A diferencia del resto de operaciones, aquí NO se crea sesión de invitado:
  // sin sesión no hay listas que enseñar, y darle de alta una identidad a quien
  // sólo ha entrado a mirar engordaría `auth.users` sin ninguna contrapartida
  // (docs/00-PLAN.md §10, riesgo de crecimiento por invitados).
  const userId = await getCurrentUserId();
  if (!userId) return [];

  const supabase = getSupabaseBrowserClient();

  // Se traen también las archivadas: el panel las separa en su sección y son
  // pocas por definición, así que partirlo en dos consultas sólo añadiría
  // latencia.
  const { data: lists, error } = await supabase
    .from("lists")
    .select()
    .order("updated_at", { ascending: false });

  if (error) throw new Error(error.message);
  if (!lists || lists.length === 0) return [];

  const { data: items, error: itemsError } = await supabase
    .from("list_items")
    .select("list_id, is_checked")
    .in(
      "list_id",
      lists.map((list) => list.id),
    )
    .is("deleted_at", null);

  if (itemsError) throw new Error(itemsError.message);

  const progress = new Map<string, { total: number; checked: number }>();
  for (const item of items ?? []) {
    const entry = progress.get(item.list_id) ?? { total: 0, checked: 0 };
    entry.total += 1;
    if (item.is_checked) entry.checked += 1;
    progress.set(item.list_id, entry);
  }

  return lists.map((list) => ({
    list,
    totalItems: progress.get(list.id)?.total ?? 0,
    checkedItems: progress.get(list.id)?.checked ?? 0,
  }));
}

export interface ListMember {
  userId: string;
  role: ListRole;
  /** Nombre elegido en la cuenta. Vacío mientras no lo haya puesto o si es
   *  invitado, que no tiene dónde ponerlo. */
  displayName: string;
  isMe: boolean;
}

/**
 * Quién comparte una lista. Dos consultas y no un `join` embebido porque la
 * clave foránea de `list_members.user_id` apunta a `auth.users`, no a
 * `profiles`, y PostgREST no puede inferir esa relación.
 */
export async function fetchListMembers(listId: string): Promise<ListMember[]> {
  const supabase = getSupabaseBrowserClient();
  const myId = await getCurrentUserId();

  const { data: members, error } = await supabase
    .from("list_members")
    .select("user_id, role")
    .eq("list_id", listId);

  if (error) throw new Error(error.message);
  if (!members || members.length === 0) return [];

  // Sólo devuelve los perfiles que RLS permite ver: los de quienes comparten
  // lista contigo. Si alguno falta, se queda sin nombre en vez de romper.
  const { data: profiles } = await supabase
    .from("profiles")
    .select("id, display_name")
    .in(
      "id",
      members.map((member) => member.user_id),
    );

  const names = new Map((profiles ?? []).map((p) => [p.id, p.display_name ?? ""]));

  return members.map((member) => ({
    userId: member.user_id,
    role: member.role,
    displayName: names.get(member.user_id) ?? "",
    isMe: member.user_id === myId,
  }));
}

export async function fetchCategories(): Promise<Category[]> {
  const supabase = getSupabaseBrowserClient();
  const { data, error } = await supabase.from("categories").select().order("sort_order");
  if (error) throw new Error(error.message);
  return data ?? [];
}

export interface InviteOptions {
  role?: ListRole;
  expiresInDays?: number;
}

/**
 * Reutiliza una invitación activa del propietario si existe; si no, crea una.
 *
 * Filtra también por rol: el enlace de lectura y el de edición son dos cosas
 * distintas, y reutilizar el que hubiera daría permisos que no se pidieron.
 */
export async function getOrCreateActiveInvite(
  listId: string,
  role: ListRole = "editor",
): Promise<string> {
  await ensureGuestSession();
  const supabase = getSupabaseBrowserClient();

  const nowIso = new Date().toISOString();
  const { data: existing } = await supabase
    .from("list_invites")
    .select()
    .eq("list_id", listId)
    .eq("role", role)
    .is("revoked_at", null)
    .or(`expires_at.is.null,expires_at.gt.${nowIso}`)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (existing) return existing.token;
  return createInvite(listId, { role });
}

/**
 * Cambia el rol de alguien, lo saca de la lista o le traspasa la propiedad.
 *
 * Las tres pasan por funciones de la base y no por escrituras directas: las
 * reglas —que no haya dos propietarios, que nadie se quede la lista huérfana—
 * son de negocio y tienen que valer también para quien no use esta interfaz
 * (ver supabase/migrations/0005_members_and_roles.sql).
 */
export async function setMemberRole(listId: string, userId: string, role: ListRole): Promise<void> {
  const { error } = await getSupabaseBrowserClient().rpc("set_member_role", {
    p_list: listId,
    p_user: userId,
    p_role: role,
  });
  if (error) throw new Error(error.message);
}

export async function removeMember(listId: string, userId: string): Promise<void> {
  const { error } = await getSupabaseBrowserClient().rpc("remove_list_member", {
    p_list: listId,
    p_user: userId,
  });
  if (error) throw new Error(error.message);
}

export async function transferOwnership(listId: string, userId: string): Promise<void> {
  const { error } = await getSupabaseBrowserClient().rpc("transfer_list_ownership", {
    p_list: listId,
    p_to: userId,
  });
  if (error) throw new Error(error.message);
}

export async function createInvite(listId: string, options: InviteOptions = {}): Promise<string> {
  const userId = await ensureGuestSession();
  const supabase = getSupabaseBrowserClient();

  const token = nanoid(22);
  const expiresAt = options.expiresInDays
    ? new Date(Date.now() + options.expiresInDays * 86_400_000).toISOString()
    : null;

  const { error } = await supabase.from("list_invites").insert({
    token,
    list_id: listId,
    created_by: userId,
    role: options.role ?? "editor",
    expires_at: expiresAt,
  });

  if (error) throw new Error(error.message);
  return token;
}

export async function joinListByToken(token: string): Promise<string> {
  await ensureGuestSession();
  const supabase = getSupabaseBrowserClient();
  const { data, error } = await supabase.rpc("join_list_by_token", { p_token: token });
  if (error || !data) throw new Error(error?.message ?? "invite_invalid");
  return data;
}
