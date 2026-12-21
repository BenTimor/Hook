/**
 * The account, as this app spells it.
 *
 * The browser session lives in `@hook/account` — the same code Hook
 * Workspace's web app uses, so the two products cannot sign in differently or
 * disagree about where the service is. This module only re-exports, so a file
 * here keeps importing `./api` and nothing has to know the package moved.
 */

export {
  authHeaders,
  byokRoot,
  http,
  me,
  request,
  serviceRoot,
  setToken,
  token,
  ServiceError,
  type AccountUser,
} from "@hook/account";
