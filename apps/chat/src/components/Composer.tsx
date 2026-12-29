import { useEffect } from "react";
import { toast } from "sonner";

import {
  Composer as SharedComposer,
  ModelPicker,
  ProviderNeeded,
  modelGroupsFrom,
  modelPrice,
  ThinkingPicker,
  type PathKind,
} from "@hook/chat";

import { useChatStore } from "../store/useChatStore";
import { api } from "../lib/bridge";
import { useSteering } from "../lib/agents";
import { connectedProvider, hookModelsAvailable } from "../lib/onboarding";
import { isCodingChat } from "../lib/utils";

/**
 * The chat app's input: store wiring only. Everything you can see or do to the
 * box lives in `@hook/chat`, so it is the same composer in a product's dock.
 */
export function Composer({ hideProviderBanner = false }: { hideProviderBanner?: boolean } = {}) {
  const draft = useChatStore((s) => s.draft);
  const setDraft = useChatStore((s) => s.setDraft);
  const activeId = useChatStore((s) => s.activeId);
  const streaming = useChatStore((s) =>
    s.activeId ? Boolean(s.streams[s.activeId] || s.activity[s.activeId]) : false,
  );
  const ready = useChatStore((s) => s.ready);
  const send = useChatStore((s) => s.send);
  const stop = useChatStore((s) => s.stop);
  const stopping = useChatStore((s) =>
    s.activeId ? Boolean(s.stopping[s.activeId]) : false,
  );
  const focusToken = useChatStore((s) => s.focusToken);
  const commands = useChatStore((s) => s.commands);
  // The context meter under the box is part of advanced mode: it is the same
  // account switch that shows thinking and tool calls.
  const advanced = useChatStore((s) => Boolean(s.settings?.advancedMode));
  const chatContext = useChatStore((s) =>
    s.activeId ? s.contexts[s.activeId] : undefined,
  );
  const draftImages = useChatStore((s) => s.draftImages);
  const addDraftImages = useChatStore((s) => s.addDraftImages);
  const removeDraftImage = useChatStore((s) => s.removeDraftImage);
  const draftPaths = useChatStore((s) => s.draftPaths);
  const addDraftPaths = useChatStore((s) => s.addDraftPaths);
  const removeDraftPath = useChatStore((s) => s.removeDraftPath);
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
  // The thinking control, beside the model: what this conversation asks for,
  // else what new conversations start with. Only advanced mode shows it — and
  // only advanced mode sends it.
  const settings = useChatStore((s) => s.settings);
  const hasProvider = Boolean(connectedProvider(settings));
  // Hook's own models (prepaid credits) can answer without a personal
  // provider, so either one unlocks the composer.
  const canChat = hasProvider || hookModelsAvailable(catalogue);
  const catalogueLoaded = useChatStore((s) => s.catalogueLoaded);
  const openSettings = useChatStore((s) => s.openSettings);
  const addProvider = useChatStore((s) => s.openProviderOnboarding);
  const thinkingLevels = useChatStore((s) => s.thinkingLevels);
  const chooseThinking = useChatStore((s) => s.chooseThinking);
  const loadThinkingLevels = useChatStore((s) => s.loadThinkingLevels);
  const thinking = activeChat?.thinking ?? settings?.thinking ?? null;

  // A conversation or a model can change the levels a card publishes, and the
  // picker must never keep offering the previous model's words.
  useEffect(() => {
    if (advanced) void loadThinkingLevels();
  }, [advanced, activeId, chosen, loadThinkingLevels]);

  const pickPaths = async (kind: PathKind) => {
    try {
      const picked = await api.pickPaths(kind);
      if (picked.length) addDraftPaths(picked);
    } catch (error) {
      toast.error(String(error));
    }
  };

  return (
    <SharedComposer
      value={draft}
      onChange={setDraft}
      conversationId={activeId ?? "new"}
      onSend={() => void send(draft.trim())}
      onStop={() => void stop()}
      busy={streaming}
      // Every conversation is a conversation while the agent works: what you
      // type interrupts the turn and is answered next, and Stop stays beside
      // Send.
      steer={streaming}
      stopping={stopping}
      ready={ready && canChat}
      disabled={!canChat}
      images={pictures ? draftImages : []}
      onAddImages={canChat && pictures ? addDraftImages : undefined}
      onRemoveImage={pictures ? removeDraftImage : undefined}
      paths={draftPaths}
      onRemovePath={removeDraftPath}
      onPickPath={canChat ? pickPaths : undefined}
      placeholder={
        !canChat
          ? "Connect a provider to start chatting…"
          : streaming
            ? "Steer the agent…"
            : coding
              ? "Tell the agent what to do…"
              : steering
                ? "Steer the agent…"
                : "Ask anything…"
      }
      context={advanced ? chatContext : null}
      banner={
        !canChat && catalogueLoaded && !hideProviderBanner ? (
          <ProviderNeeded onSetUp={addProvider} onOpenSettings={() => void openSettings("models")} />
        ) : undefined
      }
      hint={
        !canChat ? null : catalogue && groups.length === 0 ? (
          <>
            Add your own provider in Settings → Models to use Hook. Hook's own
            models are paid for from credits, and this balance is empty.
          </>
        ) : streaming ? (
          <>Enter to send · your message interrupts the agent and it answers it next</>
        ) : steering ? (
          <>Enter to send · your message steers the working agent</>
        ) : undefined
      }
      focusKey={`${activeId ?? "new"}:${focusToken}`}
      autoFocus
      commands={commands}
      layout="stacked"
      className="chat-composer"
      modelControl={
        canChat && groups.length > 0 ? (
          <>
            <ModelPicker
              value={chosen}
              fallbackLabel={pickerFallback(groups, catalogue)}
              groups={groups}
              onPick={(ref) => void chooseModel(ref)}
              footer={
                credits && credits.enforced
                  ? `Credits: ${credits.balance.toFixed(2)}`
                  : "Paid from credits, or free with your own key."
              }
            />
            {advanced ? (
              <ThinkingPicker
                value={thinking}
                levels={thinkingLevels}
                onPick={(level) => void chooseThinking(level)}
              />
            ) : null}
          </>
        ) : null
      }
    />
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
