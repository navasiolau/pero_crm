import { PRODUCT_STATUSES } from "./product-statuses";
import { STAGES } from "./stages";
import { expenseSortFields, normalizeExpenseFilters } from "./organization-expense-filters";
import { activeListStatusValues, ALL_LIST_FILTER_VALUE, encodeListFilterValue, isAllListFilterValue, parseListFilterValue } from "./list-filter-values";

export type ListSection = "projects" | "products" | "organizationExpenses";
export type ListSearchParams = Record<string, string | string[] | undefined>;
export const DEFAULT_LIST_QUERY = "view=kanban";
export const listDefaultQuery = (section: ListSection) => section === "organizationExpenses" ? "view=table" : DEFAULT_LIST_QUERY;
export const MAX_LIST_QUERY_LENGTH = 16_384;

const sortFields: Record<ListSection, readonly string[]> = {
  projects: ["number", "title", "client", "stage", "manager", "products"],
  products: ["number", "title", "project", "client", "status", "price", "quantity"],
  organizationExpenses: expenseSortFields,
};

const filterConfig: Record<Exclude<ListSection, "organizationExpenses">, { keys: readonly string[]; statusKey: string; statuses: readonly { id: string }[] }> = {
  projects: { keys: ["client", "manager", "engineer", "stage"], statusKey: "stage", statuses: STAGES },
  products: { keys: ["project", "client", "engineer", "status"], statusKey: "status", statuses: PRODUCT_STATUSES },
};

export function isListSection(section: unknown): section is ListSection {
  return section === "projects" || section === "products" || section === "organizationExpenses";
}

export function searchParamsQuery(params: ListSearchParams) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    const first = Array.isArray(value) ? value[0] : value;
    if (first !== undefined) query.set(key, first);
  }
  return query.toString();
}

export function resolveListState(
  section: ListSection,
  params: ListSearchParams,
  saved: string | null,
  legacyView: string | null = null,
  defaultEngineerId: string | null = null,
) {
  // Наличие любого явного query исключает подмешивание скрытых предпочтений.
  if (Object.keys(params).length > 0) {
    return normalizeListQuery(section, searchParamsQuery(params));
  }
  const query = saved !== null ? decodeListPreference(section, saved) ?? listDefaultQuery(section)
    : legacyView === "table" ? "view=table" : listDefaultQuery(section);
  const state = new URLSearchParams(query);
  // Старый пустой скрытый фильтр не является осознанным выбором «Все инженеры».
  if (defaultEngineerId && !state.has("engineer") && !isEngineerFilterInitialized(saved)) {
    state.set("engineer", encodeListFilterValue([defaultEngineerId])!);
  }
  return normalizeListQuery(section, state.toString());
}

export function normalizeListQuery(section: ListSection, query: string) {
  const source = new URLSearchParams(query);
  const get = (key: string) => source.get(key)?.trim() ?? "";
  const result = new URLSearchParams({ view: section === "organizationExpenses" || get("view") === "table" ? "table" : "kanban" });
  const q = get("q").slice(0, 100);
  if (q) result.set("q", q);
  if (section === "organizationExpenses") normalizeExpenseFilters(source, result);
  else {
    const config = filterConfig[section];
    for (const key of config.keys) {
      if (isAllListFilterValue(source.get(key) ?? undefined)) {
        result.set(key, ALL_LIST_FILTER_VALUE);
        continue;
      }
      let values = parseListFilterValue(source.get(key) ?? undefined);
      if (key === config.statusKey) values = activeListStatusValues(values, config.statuses, section === "projects" ? ["ESTIMATE", "PAUSED", "RECLAMATION"] : ["RECLAMATION"]);
      const encoded = encodeListFilterValue(values);
      if (encoded !== null) result.set(key, encoded);
    }
    if (get("active") === "1" || get("active") === "0") result.set("active", get("active"));
  }
  if (sortFields[section].includes(get("sort"))) result.set("sort", get("sort"));
  if (get("dir") === "asc" || get("dir") === "desc") result.set("dir", get("dir"));
  const all = section === "organizationExpenses" && get("pageSize") === "all";
  const page = Number(get("page"));
  if (!all && Number.isSafeInteger(page) && page > 1 && page <= 2_147_483_647) result.set("page", String(page));
  const pageSize = Number(get("pageSize"));
  if (all) result.set("pageSize", "all");
  else if ([10, 20, 50, 100].includes(pageSize)) result.set("pageSize", String(pageSize));
  return result.toString();
}

export function updateListQuery(section: ListSection, query: string, updates: Record<string, string | null>) {
  const params = new URLSearchParams(query);
  for (const [key, value] of Object.entries(updates)) {
    if (value === null || value === "") params.delete(key);
    else params.set(key, value);
  }
  // Централизованно: новый фильтр или сортировка не оставляет пустую позднюю страницу.
  if (Object.keys(updates).some((key) => key !== "page" && key !== "view")) params.delete("page");
  return normalizeListQuery(section, params.toString());
}

export function encodeListPreference(section: ListSection, query: string, revision: string, engineerFilterInitialized = true) {
  return JSON.stringify({ version: 2, revision, engineerFilterInitialized, query: normalizeListQuery(section, query) });
}

export function isEngineerFilterInitialized(value: string | null): boolean {
  if (!value) return false;
  try {
    const parsed: unknown = JSON.parse(value);
    return !!parsed && typeof parsed === "object" && "version" in parsed && parsed.version === 2 &&
      "query" in parsed && typeof parsed.query === "string" &&
      "engineerFilterInitialized" in parsed && parsed.engineerFilterInitialized === true;
  } catch { return false; }
}

export function decodeListPreference(section: ListSection, value: string | null): string | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || !("version" in parsed) ||
      (parsed.version !== 1 && parsed.version !== 2) ||
      !("query" in parsed) || typeof parsed.query !== "string") return null;
    const query = new URLSearchParams(parsed.query);
    // V1 отсутствие active означало true. CAS продолжает использовать исходную строку.
    if (parsed.version === 1 && query.get("active")?.trim() !== "0") query.set("active", "1");
    return normalizeListQuery(section, query.toString());
  } catch {
    return null;
  }
}

/** Удалить приватный статус из старой ссылки, сохранив остальные оси и явный выбор всех. */
export function withoutDraftStatus(query: string) {
  const params = new URLSearchParams(query);
  const statuses = parseListFilterValue(params.get("status") ?? undefined);
  if (!statuses?.includes("DRAFT")) return query;
  const visible = encodeListFilterValue(statuses.filter(status => status !== "DRAFT"));
  if (visible) params.set("status", visible);
  else params.delete("status");
  params.delete("page");
  return params.toString();
}
