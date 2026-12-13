/**
 * `GET /api/providers` — the models Hook's service can serve, and what each one
 * costs.
 *
 * This is the list the model picker draws, so it is also the list a request is
 * allowed to name: a model that is not here cannot be chosen, because it has no
 * published price and therefore cannot be paid for from credits. A provider
 * with no priced model is not here either — an empty group is not a choice.
 *
 * No key, no upstream URL and no secret crosses this route. The app sends a
 * `provider/model` ref back to the proxy; the proxy is what knows where that
 * goes and which key it uses.
 *
 * ## An empty balance is an empty list
 *
 * Hook's models are paid for from the account's balance (`server/credits.mjs`),
 * so an account with none is not shown a list it cannot use. The route answers
 * with the shape it always answers with — an empty `providers` — plus
 * `creditsRequired`, which is how the window knows to say "add a provider or
 * credits" instead of "no models". A model with no price is already refused
 * here; this is the same rule one step earlier.
 */

import { Router } from "express";
import { apiUser } from "./tokens.mjs";
import { PRICE_UNIT, catalogueForClient, liveCapabilities } from "./providers.mjs";
import { balanceMicros } from "./credits.mjs";

export function createCatalogueRouter({ db }) {
  const router = Router();

  router.get("/", async (req, res) => {
    const result = apiUser(db, req);
    if (!result.row) {
      return res.status(result.status).json({
        error: {
          message: result.message,
          type: "invalid_request_error",
          code: result.code,
        },
      });
    }
    // Prices change when a file changes, and a stale catalogue is a wrong
    // price on screen.
    res.set({ "Cache-Control": "no-store" });
    if (balanceMicros(db, result.row.google_subject) <= 0)
      return res.json({
        currency: "USD",
        unit: PRICE_UNIT,
        default: null,
        providers: [],
        creditsRequired: true,
      });
    // What each model can actually do, read from its provider's `/models`
    // (cached, warmed at boot, and never fatal). A card that publishes nothing
    // falls back to the file's declared flag.
    const capabilities = await liveCapabilities().catch(() => null);
    const providers = catalogueForClient(process.env, capabilities);
    res.json({
      currency: "USD",
      unit: PRICE_UNIT,
      /**
       * What the app uses when a chat has not chosen anything: the first model of
       * the first provider **this deployment can actually serve**, so the label
       * under an empty picker is one a request can reach.
       */
      default: providers[0]?.models[0]?.ref ?? null,
      providers,
    });
  });

  return router;
}
