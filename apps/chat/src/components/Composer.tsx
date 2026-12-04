import { useChatStore } from "../store/useChatStore";
import { Composer as SharedComposer, ModelPicker, modelGroupsFrom, modelPrice } from "@hook/chat";
import { useSteering } from "../lib/agents";
import { isCodingChat } from "../lib/utils";
import { FreeLimitNotice } from "./FreeLimitNotice";

/**
 * The chat app's input: store wiring only. Everything you can see or do to the
 * box lives in `@hook/chat`, so it is the same composer in a product's dock.
 */
export function Composer({
  modelPlacement = "inline",
}: {
  /** Where the model control sits: in the row, or under the input. */
  modelPlacement?: "inline" | "under";
}) {
  const draft = useChatStore((s) => s.draft);
  const setDraft = useChatStore((s) => s.setDraft);
  const activeId = useChatStore((s) => s.activeId);
  const streaming = useChatStore((s) =>
    s.activeId ? Boolean(s.streams[s.activeId] || s.activity[s.activeId]) : false,
  );
  const ready = useChatStore((s) => s.ready);
  const send = useChatStore((s) => s.send);
  const stop = useChatStore((s) => s.stop);
  const focusToken = useChatStore((s) => s.focusToken);
  const commands = useChatStore((s) => s.commands);
  const draftImages = useChatStore((s) => s.draftImages);
  const addDraftImages = useChatStore((s) => s.addDraftImages);
  const removeDraftImage = useChatStore((s) => s.removeDraftImage);
  // While an agent works, the composer is mostly a steering wheel: the chat
  // agent hands what you type to the coding agent instead of starting new work.
  const steering = useSteering();
  const activeChat = useChatStore((s) => s.chats.find((chat) => chat.id === s.activeId));
  const coding = isCodingChat(activeChat);
  // A picture is stored on this computer and read by the engine here. A cached
  // copy's agent runs on another machine, and the relay carries the message,
  // not the image.
  const pictures = !coding || !activeChat?.remote;
  const catalogue = useChatStore((s) => s.catalogue);
  const credits = useChatStore((s) => s.credits);
  const providers = useChatStore((s) => s.settings?.providers);
  const computerModel = useChatStore((s) => s.settings?.model ?? null);
  const chooseModel = useChatStore((s) => s.chooseModel);
  const chosen = activeChat?.model ?? computerModel;
  // `?? []` outside the selector on purpose: a fresh array inside one would be a
  // new snapshot on every render, and zustand's subscribe loop never settles.
  const groups = modelGroupsFrom({
    catalogue,
    providers: providers ?? [],
    price: modelPrice,
  });

  return (
    <>
      <FreeLimitNotice />
      <SharedComposer
        value={draft}
        onChange={setDraft}
        onSend={() => void send(draft.trim())}
        onStop={() => void stop()}
        busy={streaming}
        // A coding-agent chat is a conversation even while it works: what you
        // type steers the run, and Stop stays beside Send.
        steer={coding}
        ready={ready}
        images={pictures ? draftImages : []}
        onAddImages={pictures ? addDraftImages : undefined}
        onRemoveImage={pictures ? removeDraftImage : undefined}
        placeholder={
          coding
            ? streaming
              ? "Steer the agent…"
              : "Tell the agent what to do…"
            : steering
              ? "Steer the agent…"
              : "Ask anything…"
        }
        hint={
          steering ? (
            <>Enter to send · your message steers the working agent</>
          ) : undefined
        }
        focusKey={`${activeId ?? "new"}:${focusToken}`}
        autoFocus
        commands={commands}
        modelPlacement={modelPlacement}
        modelControl={
          groups.length > 0 ? (
            <ModelPicker
              value={chosen}
              fallbackLabel={pickerFallback(groups, catalogue)}
              groups={groups}
              placement={modelPlacement}
              onPick={(ref) => void chooseModel(ref)}
              footer={
                credits && credits.enforced
                  ? `Credits: $${credits.balance.toFixed(2)}`
                  : "Paid from credits, or free with your own key."
              }
            />
          ) : null
        }
      />
    </>
  );
}

/**
 * What the button says before anything has been chosen: the catalogue's default
 * model, which is what the server answers with anyway.
 */
function pickerFallback(
  groups: ReturnType<typeof modelGroupsFrom>,
  catalogue: { default: string | null } | null,
): string {
  const fallback = catalogue?.default ?? null;
  for (const group of groups) {
    const found = group.models.find((model) => model.ref === fallback);
    if (found) return found.name;
  }
  return "Choose a model";
}
