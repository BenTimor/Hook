import { Check, ChevronDown, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

/**
 * One model a person can pick.
 *
 * A model is always named by its provider, never alone: "the same model" from
 * two gateways is two different prices and two different keys, so the picker
 * shows `Provider · Model` everywhere and a chat stores `provider/model`.
 */
export interface ModelChoice {
  /** `provider/model` — what a chat stores and a request names. */
  ref: string;
  /** The model's id at the provider (`deepseek-flash`). */
  model: string;
  /** The provider's id (`deepseek`), or a personal one (`groq`). */
  provider: string;
  /** The provider's name as a person reads it (`DeepSeek`). */
  providerName: string;
  /** The model's own name (`DeepSeek V4.1 Flash`). */
  name: string;
  /** An optional fact under the model name, such as its price. */
  hint?: string;
  /** The model takes pictures. */
  vision?: boolean;
}

export interface ModelGroup {
  id: string;
  name: string;
  /** Under the group heading: the price source, or "your endpoints". */
  hint?: string;
  models: ModelChoice[];
}

/**
 * The tallest the list may be.
 *
 * A picker is a list a person reads a line or three from, not a page: at 460px
 * it covered half a laptop window and pushed its own search box against the
 * top of the screen. Twelve rows is enough to choose from and to search.
 */
const MAX_PANEL_HEIGHT = 380;

/**
 * The band of the window a panel anchored inside `el` may occupy.
 *
 * The window alone is the wrong answer: a home screen scrolls inside its own
 * container, and an absolutely positioned panel that is measured against the
 * viewport opens above that container's top edge and is then clipped by it. The
 * panel's own top is the first thing to go, so the search field disappears and
 * the first visible row is a group heading. Walk the ancestors and let every
 * one that clips narrow the band.
 */
function visibleBand(el: Element | null): { top: number; bottom: number } {
  let top = 0;
  let bottom = window.innerHeight;
  for (let node = el?.parentElement ?? null; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    // `clip` keeps its position in the flow but clips exactly as `hidden` does.
    if (style.overflowX === "visible" && style.overflowY === "visible") continue;
    const rect = node.getBoundingClientRect();
    top = Math.max(top, rect.top);
    bottom = Math.min(bottom, rect.bottom);
  }
  return { top, bottom };
}

export interface ModelPickerProps {
  /** The ref in force; empty means "the default". */
  value?: string | null;
  /** What to say when nothing is chosen and there is a default. */
  fallbackLabel?: string;
  groups: ModelGroup[];
  /** A model was picked. `null` is the default. */
  onPick: (ref: string | null) => void;
  /** Nothing to pick from yet (still loading, or signed out). */
  emptyNote?: string;
  /** Rendered at the bottom of the list: the balance, a settings link. */
  footer?: React.ReactNode;
  disabled?: boolean;
  /**
   * Where the control sits: `inline` in the composer's row, or `under` as a
   * block hung under the input. The list opens on the side with room either
   * way — under the block when the window has space below it, above the input
   * when it does not.
   */
  placement?: "inline" | "under";
}

/**
 * The model picker: one control, opened by the button in the composer.
 *
 * It is a list first and a search box second — a person with three gateways
 * reads the list, and one with thirty types. Groups keep providers apart
 * without a second dropdown, and the provider is always drawn dimmer than the
 * model so `deepseek · DeepSeek V4.1 Flash` reads as "this model, from there".
 */
export function ModelPicker({
  value = null,
  fallbackLabel,
  groups,
  onPick,
  emptyNote,
  footer,
  disabled = false,
  placement = "inline",
}: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  // A list that opens upward needs the room above the composer. On a home
  // screen the composer sits low and there is not enough, so the panel opens on
  // whichever side has more room and is capped to it: a panel taller than the
  // room cannot be scrolled into view, and the part that goes first is its own
  // top — the search field.
  const [below, setBelow] = useState(false);
  const [maxHeight, setMaxHeight] = useState<number | undefined>(undefined);
  // How far above the block the list sits when it opens upwards: it has to
  // clear the input box, not only the block it hangs under.
  const [lift, setLift] = useState<number | undefined>(undefined);
  const [query, setQuery] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);

  const current = useMemo(() => {
    for (const group of groups) {
      const found = group.models.find((model) => model.ref === value);
      if (found) return found;
    }
    return null;
  }, [groups, value]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return groups;
    return groups
      .map((group) => ({
        ...group,
        models: group.models.filter((model) =>
          `${model.providerName} ${model.provider} ${model.name} ${model.model} ${model.ref}`
            .toLowerCase()
            .includes(needle),
        ),
      }))
      .filter((group) => group.models.length > 0);
  }, [groups, query]);

  /**
   * Close the panel, letting go of the search field first.
   *
   * On a phone the search field takes the keyboard when the panel opens, and
   * the panel — and that field with it — is removed from the DOM the moment a
   * model is picked. Android's WebView keeps its input connection on a field
   * that no longer exists, and the composer beside it can then never bring the
   * keyboard back: you pick a model, the keyboard goes, and the app has no way
   * to type into it again until it is restarted. Blurring first releases the
   * IME while the field still exists, which is what keeps the phone usable.
   */
  const close = useCallback(() => {
    search.current?.blur();
    setOpen(false);
  }, []);

  // A click anywhere else closes it, and so does Escape. The listener is on
  // the document because the panel overlaps the thread, not the button.
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!root.current?.contains(event.target as Node)) close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, close]);

  useEffect(() => {
    if (open) {
      setQuery("");
      const rect = root.current?.getBoundingClientRect();
      // The window is not the only edge: the panel is a child of whatever
      // scrolls behind it (`.hero` on a home screen), so that box ends it too.
      const band = visibleBand(root.current);
      // Under the input, the list is measured against the input, not against
      // the little block: opening upwards has to clear the box, and opening
      // downwards has to clear the block.
      const box =
        placement === "under"
          ? root.current?.closest(".composer")?.getBoundingClientRect()
          : null;
      const block =
        placement === "under"
          ? root.current?.closest(".composer-model-under")?.getBoundingClientRect()
          : null;
      const above = box ? box.top - band.top - 12 : rect ? rect.top - band.top - 16 : 0;
      const under = block
        ? band.bottom - block.bottom - 12
        : rect
          ? band.bottom - rect.bottom - 16
          : 0;
      // Below the input the room under the block is the room the list can
      // use, so it wins whenever there is enough of it.
      const down =
        placement === "under" ? under >= 220 || under > above : above < 320 && under > above;
      setBelow(down);
      // Never taller than the room it has. A floor here is what pushed the
      // panel past the edge it was measured against, and the part over the edge
      // is the top — the search field. A short list beats a headless one.
      setMaxHeight(Math.round(Math.min(MAX_PANEL_HEIGHT, Math.max(0, down ? under : above))));
      // The panel is positioned against the block it hangs under, so opening
      // upwards needs the height of the input box on top of it.
      setLift(
        placement === "under" && !down && box && block
          ? Math.round(block.bottom - box.top + 8)
          : undefined,
      );
      // The search box is why somebody opened it with a keyboard — and a phone
      // has none to open it with. Focusing it there raises the IME over the
      // list it was opened to show, and it is the field whose removal breaks the
      // composer (see `close`). A touch screen gets the list and no keyboard.
      const typing = window.matchMedia?.("(pointer: fine)").matches ?? true;
      requestAnimationFrame(() => {
        if (typing) search.current?.focus({ preventScroll: true });
      });
    }
  }, [open, placement]);

  const label = current ? current.name : fallbackLabel || "Choose a model";
  // `DeepSeek · DeepSeek V4.1 Flash` says it twice, and the pill has one line to
  // say it in: the provider is drawn only when the name does not carry it.
  const providerName = current?.providerName ?? "";
  const provider = label.toLowerCase().startsWith(providerName.toLowerCase())
    ? ""
    : providerName;

  return (
    <div className="model-picker" ref={root}>
      <button
        type="button"
        className={`model-picker-btn${open ? " is-open" : ""}`}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={current ? `${current.providerName} · ${current.name}` : label}
        onClick={() => (open ? close() : setOpen(true))}
      >
        {provider ? <span className="model-picker-provider">{provider}</span> : null}
        <span className="model-picker-name">{label}</span>
        <ChevronDown strokeWidth={2} size={14} />
      </button>

      {open ? (
        <div
          className="model-picker-panel"
          data-side={below ? "below" : "above"}
          style={
            maxHeight || lift
              ? {
                  ...(maxHeight ? { maxHeight } : {}),
                  ...(lift ? { bottom: lift } : {}),
                }
              : undefined
          }
          role="listbox"
          aria-label="Model"
        >
          <label className="model-picker-search">
            <Search strokeWidth={2} size={14} />
            <input
              ref={search}
              value={query}
              placeholder="Search models"
              spellCheck={false}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <div className="model-picker-list">
            {filtered.length === 0 ? (
              <p className="model-picker-empty">
                {groups.length === 0 ? emptyNote || "No models yet." : "No model matches that."}
              </p>
            ) : (
              filtered.map((group) => (
                <div className="model-group" key={group.id}>
                  <div className="model-group-head">
                    <span className="model-group-name">{group.name}</span>
                    {group.hint ? <span className="model-group-hint">{group.hint}</span> : null}
                  </div>
                  {group.models.map((model) => {
                    const active = model.ref === value;
                    return (
                      <button
                        type="button"
                        key={model.ref}
                        role="option"
                        aria-selected={active}
                        className={`model-row${active ? " is-active" : ""}`}
                        onClick={() => {
                          close();
                          onPick(model.ref);
                        }}
                      >
                        <span className="model-row-text">
                          <span className="model-row-name">{model.name}</span>
                          {model.hint ? (
                            <span className="model-row-hint">{model.hint}</span>
                          ) : null}
                        </span>
                        {active ? <Check strokeWidth={2.4} size={15} /> : null}
                      </button>
                    );
                  })}
                </div>
              ))
            )}
          </div>
          {footer ? <div className="model-picker-footer">{footer}</div> : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The app-facing half: the catalogue Hook serves and the user's own endpoints
 * become one list of groups.
 *
 * The order says what the app is: the user's own providers first, because
 * somebody who brought a key pays for it directly; then Hook's, which are paid
 * for from credits.
 */
export function modelGroupsFrom(input: {
  catalogue?: {
    providers: {
      id: string;
      name: string;
      pricing: { capturedAt: string | null };
      models: {
        id: string;
        name: string;
        ref: string;
        vision: boolean;
        pricing: { peak?: { input: number; output: number }; offPeak?: { input: number; output: number } } | null;
      }[];
    }[];
  } | null;
  providers?: { id: string; name: string; model: string; models: string[] }[];
  /** Draws a price. The app supplies its own money formatting. */
  price?: (model: { input: number; output: number }) => string;
  /** What to say beside the user's provider group heading. */
  ownHint?: string;
}): ModelGroup[] {
  const groups: ModelGroup[] = [];
  for (const provider of input.providers ?? []) {
    const ids = provider.models.includes(provider.model)
      ? provider.models
      : [provider.model, ...provider.models];
    if (ids.length === 0) continue;
    groups.push({
      id: provider.id,
      name: provider.name || provider.id,
      hint: input.ownHint ?? "your key",
      models: ids.map((model) => ({
        ref: `${provider.id}/${model}`,
        model,
        provider: provider.id,
        providerName: provider.name || provider.id,
        name: model,
      })),
    });
  }
  for (const provider of input.catalogue?.providers ?? []) {
    groups.push({
      id: provider.id,
      name: provider.name,
      hint: provider.pricing.capturedAt ? `prices ${provider.pricing.capturedAt}` : undefined,
      models: provider.models.map((model) => {
        const rate = model.pricing?.peak ?? model.pricing?.offPeak ?? null;
        return {
          ref: model.ref,
          model: model.id,
          provider: provider.id,
          providerName: provider.name,
          name: model.name,
          vision: model.vision,
          // The card's two facts on one dim line: what it costs and whether it
          // can be handed a picture. "Why can't it see my screenshot" is a
          // question the list can answer before the reply has to.
          hint:
            [rate && input.price ? input.price(rate) : null, model.vision ? "sees images" : null]
              .filter(Boolean)
              .join(" · ") || undefined,
        };
      }),
    });
  }
  return groups.filter((group) => group.models.length > 0);
}

/** `$0.30 in · $1.20 out per 1M`. The one money format in the app. */
export function modelPrice(rate: { input: number; output: number }): string {
  const money = (value: number) =>
    value === 0 ? "$0" : value < 1 ? `$${value.toFixed(2)}` : `$${value.toFixed(2)}`;
  return `${money(rate.input)} in · ${money(rate.output)} out / 1M`;
}
