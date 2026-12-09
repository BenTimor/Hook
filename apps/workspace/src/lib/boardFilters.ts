import type {
  Board,
  BoardFilterRule,
  BoardSort,
  BoardView,
  BoardWorkingState,
  Column,
  Task,
} from "./types";

/**
 * A board's saved presets and the rules behind them, in one place.
 *
 * The window and the agent tools evaluate the same shape. A rule is one
 * column, one operator and a value; rules combine with "and", values inside
 * one rule with "or". The task title is a searchable field even though it is
 * not a column, and a description is a document, not a row.
 */
export const TITLE_FIELD = "title";

export const TEXT_TYPES = new Set([
  "text",
  "longtext",
  "url",
  "email",
  "phone",
]);

export const DATE_TOKENS = [
  "@today",
  "@this_week",
  "@last_7_days",
  "@next_7_days",
] as const;

export type DateToken = (typeof DATE_TOKENS)[number];
export type EffectiveWeekStart = "sunday" | "monday";

const OPTION_TYPES = new Set(["status", "select", "multiselect"]);
const DATE_TYPES = new Set(["date", "datetime", "daterange"]);

export function newRuleId(): string {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  return `fl_${Array.from(bytes, (byte) => byte.toString(36).padStart(2, "0")).join("").slice(0, 16)}`;
}

export function newViewId(): string {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  return `vw_${Array.from(bytes, (byte) => byte.toString(36).padStart(2, "0")).join("").slice(0, 16)}`;
}

export function newPersonalViewId(): string {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  return `pv_${Array.from(bytes, (byte) => byte.toString(36).padStart(2, "0")).join("").slice(0, 16)}`;
}

export function boardViews(board: Board): BoardView[] {
  return board.views ?? [];
}

export function activeView(board: Board, id: string | null): BoardView | null {
  if (!id) return null;
  return boardViews(board).find((view) => view.id === id) ?? null;
}

/** The columns a view shows. No list means "all of them", the happy path. */
export function hiddenColumnIds(board: Board, view: BoardView | null): Set<string> {
  if (view) return new Set(view.hiddenColumns ?? []);
  return new Set(board.columns.filter((column) => column.hidden).map((column) => column.id));
}

/** A board whose columns carry the hidden state the current view gives them. */
export function boardAsShown(board: Board, hidden: Set<string>): Board {
  return {
    ...board,
    columns: board.columns.map((column) =>
      hidden.has(column.id) ? { ...column, hidden: true } : { ...column, hidden: false },
    ),
  };
}

export function ruleValues(rule: BoardFilterRule): string[] {
  if (rule.value === undefined) return [];
  return Array.isArray(rule.value) ? rule.value : [rule.value];
}

export function isRuleActive(rule: BoardFilterRule): boolean {
  return rule.op === "empty" || rule.op === "not_empty" || ruleValues(rule).length > 0;
}

export function filterOpsFor(column: Column | null): string[] {
  if (!column) return ["contains", "not_contains"];
  if (column.type === "checkbox") return ["is"];
  if (DATE_TYPES.has(column.type)) {
    return ["is", "gt", "lt", "between", "empty", "not_empty"];
  }
  if (OPTION_TYPES.has(column.type) || column.type === "person") {
    return ["is", "is_not", "empty", "not_empty"];
  }
  if (TEXT_TYPES.has(column.type)) {
    return ["contains", "not_contains", "empty", "not_empty"];
  }
  return ["is", "gt", "lt", "empty", "not_empty"];
}

export function defaultOpFor(column: Column): string {
  return TEXT_TYPES.has(column.type) ? "contains" : "is";
}

export function regionalWeekStart(language = navigator.language): EffectiveWeekStart {
  try {
    const locale = new Intl.Locale(language) as unknown as {
      weekInfo?: { firstDay?: number };
    };
    if (locale.weekInfo?.firstDay) {
      return locale.weekInfo.firstDay === 7 ? "sunday" : "monday";
    }
  } catch {
    // Fall through to the region list for older WebViews.
  }
  const region = language.split("-")[1]?.toUpperCase() ?? "";
  return new Set(["US", "CA", "JP", "IL", "KR", "TW", "HK", "MX", "BR", "CO", "AR", "PE", "VE", "PH", "ZA"]).has(region)
    ? "sunday"
    : "monday";
}

export function weekStartFor(
  preference: "auto" | "sunday" | "monday",
  language = navigator.language,
): EffectiveWeekStart {
  return preference === "sunday" || preference === "monday"
    ? preference
    : regionalWeekStart(language);
}

export function isDateToken(value: string): value is DateToken {
  return (DATE_TOKENS as readonly string[]).includes(value);
}

function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 12);
}

function addDays(date: Date, days: number): Date {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

function startOfWeek(date: Date, weekStart: EffectiveWeekStart): Date {
  const day = date.getDay();
  const distance = weekStart === "monday" ? (day + 6) % 7 : day;
  return addDays(startOfDay(date), -distance);
}

export function dateWindow(
  token: DateToken,
  weekStart: EffectiveWeekStart,
  now = new Date(),
): { start: Date; end: Date } {
  const today = startOfDay(now);
  if (token === "@today") return { start: today, end: today };
  if (token === "@this_week") {
    const start = startOfWeek(today, weekStart);
    return { start, end: addDays(start, 6) };
  }
  if (token === "@last_7_days") return { start: addDays(today, -6), end: today };
  return { start: today, end: addDays(today, 6) };
}

export function dateTokenLabel(token: DateToken): string {
  switch (token) {
    case "@today":
      return "Today";
    case "@this_week":
      return "This week";
    case "@last_7_days":
      return "Last 7 days";
    case "@next_7_days":
      return "Next 7 days";
  }
}

export function dateWindowLabel(window: { start: Date; end: Date }): string {
  const format = (value: Date) =>
    value.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return window.start.getTime() === window.end.getTime()
    ? format(window.start)
    : `${format(window.start)} – ${format(window.end)}`;
}

function dateValueToDay(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!match) return null;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12);
  return Number.isNaN(date.getTime()) ? null : date;
}

function normalized(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function rawValue(task: Task, column: Column | null): unknown {
  if (!column) return task.title;
  if (column.type === "status") return task.status;
  if (column.type === "person") {
    const own = task.fields?.[column.id];
    if (own !== undefined) return own;
    return task.assignees?.length ? task.assignees : task.assignee ? [task.assignee] : [];
  }
  if (column.type === "checkbox") return task.fields?.[column.id] === true;
  const raw = task.fields?.[column.id];
  if (column.type === "daterange" && raw && typeof raw === "object") {
    const range = raw as { start?: unknown; end?: unknown };
    return { start: normalized(range.start), end: normalized(range.end) };
  }
  return raw;
}

function valueStrings(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(normalized).filter(Boolean);
  if (raw && typeof raw === "object") {
    const range = raw as { start?: string; end?: string };
    return [range.start, range.end].filter((value): value is string => Boolean(value));
  }
  const value = normalized(raw);
  return value ? [value] : [];
}

function isEmpty(raw: unknown): boolean {
  if (raw === null || raw === undefined) return true;
  if (typeof raw === "string") return raw.trim() === "";
  if (Array.isArray(raw)) return raw.length === 0;
  if (raw && typeof raw === "object") {
    const range = raw as { start?: string; end?: string };
    return !range.start && !range.end;
  }
  return false;
}

function equalsAny(raw: unknown, values: string[]): boolean {
  if (Array.isArray(raw)) {
    const items = raw.map(normalized).map((value) => value.toLowerCase());
    return values.some((value) => items.includes(value.trim().toLowerCase()));
  }
  if (raw && typeof raw === "object") {
    const range = raw as { start?: string; end?: string };
    const start = normalized(range.start).toLowerCase();
    return values.some((value) => value.trim().toLowerCase() === start);
  }
  const item = normalized(raw).trim().toLowerCase();
  if (!item) return false;
  return values.some((value) => value.trim().toLowerCase() === item);
}

function comparable(raw: unknown): string | number | null {
  if (raw && typeof raw === "object") {
    const range = raw as { start?: string; end?: string };
    return range.start || range.end || null;
  }
  if (Array.isArray(raw)) return null;
  if (typeof raw === "number" || typeof raw === "boolean") return Number(raw);
  const text = normalized(raw).trim();
  return text || null;
}

function dateRangeFor(
  raw: unknown,
): { start: Date | null; end: Date | null } | null {
  if (raw && typeof raw === "object") {
    const range = raw as { start?: string; end?: string };
    return {
      start: range.start ? dateValueToDay(range.start) : null,
      end: range.end ? dateValueToDay(range.end) : null,
    };
  }
  const day = dateValueToDay(normalized(raw));
  return day ? { start: day, end: day } : null;
}

function windowForRule(
  op: "is" | "gt" | "lt" | "between",
  values: string[],
  weekStart: EffectiveWeekStart,
  now: Date,
): { start: Date; end: Date } | null {
  if (values.length === 0) return null;
  if (op === "between") {
    if (values.length === 1 && isDateToken(values[0])) {
      return dateWindow(values[0], weekStart, now);
    }
    const start = dateValueToDay(values[0]);
    const end = dateValueToDay(values[values.length - 1]);
    return start && end ? { start, end } : null;
  }
  const token = values[0];
  if (isDateToken(token)) return dateWindow(token, weekStart, now);
  const day = dateValueToDay(token);
  return day ? { start: day, end: day } : null;
}

function dateRuleMatches(
  raw: unknown,
  op: "is" | "gt" | "lt" | "between",
  values: string[],
  weekStart: EffectiveWeekStart,
  now: Date,
): boolean {
  const range = dateRangeFor(raw);
  if (!range) return false;
  const window = windowForRule(op, values, weekStart, now);
  if (!window) return false;
  if (op === "is") {
    if (range.start && range.end) {
      return range.start <= window.end && range.end >= window.start;
    }
    return false;
  }
  if (op === "between") {
    if (!range.start || !range.end) return false;
    return range.start <= window.end && range.end >= window.start;
  }
  if (op === "gt") return Boolean(range.start && range.start > window.end);
  return Boolean(range.end && range.end < window.start);
}

export function ruleMatches(
  task: Task,
  columns: Column[],
  rule: BoardFilterRule,
  options: { weekStart?: EffectiveWeekStart; now?: Date } = {},
): boolean {
  if (!rule.field) return true;
  const column =
    rule.field === TITLE_FIELD
      ? null
      : (columns.find((candidate) => candidate.id === rule.field) ?? null);
  if (rule.field !== TITLE_FIELD && !column) return true;
  const raw = rawValue(task, column);
  const values = ruleValues(rule);
  if (column?.type === "checkbox") {
    const checked = raw === true;
    if (rule.op === "empty") return !checked;
    if (rule.op === "not_empty") return checked;
    if (rule.op === "is") return values.includes(String(checked));
    if (rule.op === "is_not") return !values.includes(String(checked));
  }
  if (rule.op === "empty") return isEmpty(raw);
  if (rule.op === "not_empty") return !isEmpty(raw);
  if (values.length === 0) return true;
  if (column && DATE_TYPES.has(column.type)) {
    if (rule.op === "is" || rule.op === "gt" || rule.op === "lt" || rule.op === "between") {
      return dateRuleMatches(
        raw,
        rule.op,
        values,
        options.weekStart ?? regionalWeekStart(),
        options.now ?? new Date(),
      );
    }
  }
  switch (rule.op) {
    case "is":
      return equalsAny(raw, values);
    case "is_not":
      return !equalsAny(raw, values);
    case "contains": {
      const haystack = (Array.isArray(raw) ? raw.map(normalized) : valueStrings(raw))
        .join(" ")
        .toLowerCase();
      return values.some((value) => haystack.includes(value.trim().toLowerCase()));
    }
    case "not_contains": {
      const haystack = (Array.isArray(raw) ? raw.map(normalized) : valueStrings(raw))
        .join(" ")
        .toLowerCase();
      return !values.some((value) => haystack.includes(value.trim().toLowerCase()));
    }
    case "gt":
    case "lt": {
      const left = comparable(raw);
      if (left === null) return false;
      return values.some((value) => {
        const right = value.trim();
        const leftNumber = typeof left === "number" ? left : Number(left);
        const rightNumber = Number(right);
        const bothNumeric =
          Number.isFinite(leftNumber) &&
          Number.isFinite(rightNumber) &&
          right !== "" &&
          String(left).trim() !== "";
        if (bothNumeric) return rule.op === "gt" ? leftNumber > rightNumber : leftNumber < rightNumber;
        return rule.op === "gt" ? String(left) > right : String(left) < right;
      });
    }
    default:
      return true;
  }
}

export function filterTasks(
  tasks: Task[],
  columns: Column[],
  rules: BoardFilterRule[],
  options: { weekStart?: EffectiveWeekStart; now?: Date } = {},
): Task[] {
  const active = rules.filter(isRuleActive);
  if (active.length === 0) return tasks;
  return tasks.filter((task) =>
    active.every((rule) =>
      ruleMatches(task, columns, rule, {
        weekStart: options.weekStart,
        now: options.now,
      }),
    ),
  );
}

export function sortTasks(tasks: Task[], sort: BoardSort | null | undefined, columns: Column[]): Task[] {
  if (!sort) return tasks;
  const column =
    sort.field === TITLE_FIELD
      ? null
      : (columns.find((candidate) => candidate.id === sort.field) ?? null);
  return [...tasks].sort((left, right) => {
    const a = rawValue(left, column);
    const b = rawValue(right, column);
    const aValue = Array.isArray(a) ? a.map(normalized).join(" ") : normalized(a);
    const bValue = Array.isArray(b) ? b.map(normalized).join(" ") : normalized(b);
    const order = aValue.localeCompare(bValue, undefined, { numeric: true, sensitivity: "base" });
    return sort.direction === "asc" ? order || left.position - right.position : (-order) || left.position - right.position;
  });
}

/**
 * The values a filtered view implies for a task created inside it. Status and
 * option values are seeded so a new card does not vanish from the view the
 * moment it is made; a title/date search cannot be seeded.
 */
export function seedFromFilters(
  board: Board,
  rules: BoardFilterRule[],
): { status?: string; fields: Record<string, unknown> } {
  let status: string | undefined;
  const fields: Record<string, unknown> = {};
  for (const rule of rules) {
    if (rule.op !== "is") continue;
    const values = ruleValues(rule);
    if (values.length === 0) continue;
    const column = board.columns.find((candidate) => candidate.id === rule.field);
    if (!column) continue;
    if (column.type === "status") status = values[0];
    else if (column.type === "select") fields[column.id] = values[0];
    else if (column.type === "multiselect") fields[column.id] = values;
    else if (column.type === "checkbox") fields[column.id] = values[0] === "true";
  }
  return { status, fields };
}

/** The rules with the title search first, which is how the menu reads them. */
export function orderedRules(rules: BoardFilterRule[]): BoardFilterRule[] {
  return [...rules].sort((left, right) => {
    if (left.field === TITLE_FIELD && right.field !== TITLE_FIELD) return -1;
    if (right.field === TITLE_FIELD && left.field !== TITLE_FIELD) return 1;
    return 0;
  });
}

export function titleRule(rules: BoardFilterRule[]): BoardFilterRule | undefined {
  return rules.find((rule) => rule.field === TITLE_FIELD && rule.op === "contains");
}

export function viewSnapshot(view: BoardView): {
  filters: BoardFilterRule[];
  hiddenColumns: string[];
  columnOrder: string[];
  sort: BoardSort | null;
  groupBy: string | null;
  layout: "table" | "board";
} {
  return {
    filters: view.filters,
    hiddenColumns: view.hiddenColumns ?? [],
    columnOrder: view.columnOrder ?? [],
    sort: view.sort ?? null,
    groupBy: view.groupBy ?? null,
    layout: view.layout ?? "table",
  };
}

export function workingFromView(view: BoardView): {
  filters: BoardFilterRule[];
  hiddenColumns: string[];
  columnOrder: string[];
  sort: BoardSort | null;
  groupBy: string | null;
  layout: "table" | "board";
} {
  return {
    filters: view.filters,
    hiddenColumns: view.hiddenColumns ?? [],
    columnOrder: view.columnOrder ?? [],
    sort: view.sort ?? null,
    groupBy: view.groupBy ?? null,
    layout: view.layout ?? "table",
  };
}

/** Compare meaning, not JSON insertion order or generated filter ids. */
export function sameWorking(left: BoardWorkingState, right: BoardWorkingState, columnIds: readonly string[] = []): boolean {
  const canonical = (state: BoardWorkingState) => ({
    filters: state.filters.filter(isRuleActive).map((rule) => {
      const values = ruleValues(rule).map((value) => value.trim().toLowerCase());
      return { field: rule.field, op: rule.op, values: rule.op === "between" ? values : [...new Set(values)].sort() };
    }).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    hiddenColumns: [...new Set(state.hiddenColumns)].sort(),
    columnOrder: [...new Set([...state.columnOrder, ...columnIds])],
    sort: state.sort ? { field: state.sort.field, direction: state.sort.direction } : null,
    groupBy: state.groupBy ?? null,
    layout: state.layout,
  });
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}
