import "./chat.css";

/** Remains interactive while the chat composer itself is disabled. */
export function ProviderRequired({ onAddProvider }: { onAddProvider: () => void }) {
  return <span>Connect a provider to start chatting. <button type="button" className="inline-link" onClick={onAddProvider}>Add a provider</button></span>;
}
