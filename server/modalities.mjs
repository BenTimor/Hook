/**
 * What a model's `/models` card says it can take.
 *
 * A capability is a fact about a model at an endpoint, and the endpoints Hook
 * talks to publish it — in four different shapes:
 *
 * - `modalities.input: ["text", "image/png", ...]` — OpenCode's gateways, which
 *   list the actual mime types rather than a bare `"image"`;
 * - `input_modalities: ["text", "image"]` — newer OpenAI-compatible APIs, and
 *   what Hook's own `/v1/models` cards carry;
 * - `architecture.input_modalities` / `architecture.modality` — OpenRouter and
 *   friends;
 * - a boolean: `capabilities.vision`, `capabilities.image_input`, `vision`,
 *   `supports_vision`.
 *
 * This is the one reader for all of them, so the catalogue, the proxy's cards
 * and the app cannot disagree about whether a model can be handed a picture.
 * The app has the same rule in `crates/hook-core/src/provider.rs`
 * (`supports_vision`); the two are kept in step by hand, and a shape added here
 * belongs there too.
 *
 * `null` is a real answer and it is not "no": the endpoint did not say. A
 * provider that publishes nothing keeps whatever its file declares.
 */

/** A value that names image input, as `"image"` or as a mime type or type list. */
function namesImage(value) {
  if (Array.isArray(value)) {
    return value.some((item) => namesImage(item));
  }
  return typeof value === "string" && /^image(\/|$)/i.test(value.trim());
}

/** A boolean capability flag, wherever the card keeps it. */
function flag(card, ...names) {
  for (const container of [card, card?.capabilities]) {
    if (!container || typeof container !== "object") continue;
    for (const name of names) {
      if (container[name] === true) return true;
      if (container[name] === false) return false;
    }
  }
  return null;
}

/**
 * The input modalities a card lists, in whatever shape it uses, or `null` when
 * it lists none. Values are returned as written (`"text"`, `"image/png"`), so a
 * caller can see the exact claim rather than a normalised guess.
 */
export function inputModalities(card) {
  if (!card || typeof card !== "object") return null;
  const lists = [
    card.modalities?.input,
    card.input_modalities,
    card.capabilities?.input,
    card.capabilities?.input_modalities,
    card.architecture?.input_modalities,
  ];
  for (const list of lists) {
    if (Array.isArray(list) && list.length > 0) return list.map(String);
  }
  return null;
}

/**
 * Does this card say the model takes pictures?
 *
 * `null` when the card says nothing at all — the caller decides whether to keep
 * a declared value or to treat the model as text-only.
 */
export function seesImages(card) {
  if (!card || typeof card !== "object") return null;
  const listed = inputModalities(card);
  if (listed) return listed.some((value) => namesImage(value));
  // OpenRouter's older single string, `"text+image->text"`: here the word appears
  // in the middle, so this is a contains-test and the list above is not.
  const modality = card.architecture?.modality;
  if (typeof modality === "string" && modality.trim()) return /image/i.test(modality);
  return flag(card, "vision", "image_input", "supports_vision");
}

/**
 * The same answer for Hook's own catalogue files, which declare `vision` by
 * hand. An endpoint that publishes modalities overrides the file: the file is
 * the record of what we *believe*, the card is what we can *know*.
 */
export function declaredVision(card, live) {
  return typeof live === "boolean" ? live : card?.vision === true;
}
