/**
 * Signing a tab in.
 *
 * The flow itself — the device code, the poll, storing the token — is
 * `@hook/account`'s, because Hook Workspace's web app signs in exactly the same
 * way. This module is the name the chat tab imports it by.
 */

export {
  finishDeviceFlow,
  pollDeviceFlow,
  startDeviceFlow,
  type DeviceFlow,
  type DeviceOutcome,
} from "@hook/account";
