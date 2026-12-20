import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import {
  Composer as SharedComposer,
  fileToDraftImage,
  ModelPicker,
  modelGroupsFrom,
  modelPrice,
  ThinkingPicker,
  type DraftImage,
} from "@hook/chat";

import { useChatStore } from "../store/useChatStore";
import { api } from "../lib/bridge";
import { useSteering } from "../lib/agents";
import { isCodingChat } from "../lib/utils";
import { AttachmentMenu, type AttachChoice } from "./AttachmentMenu";

/**
 * The chat app's input: store wiring only. Everything you can see or do to the
 * box lives in `@hook/chat`, so it is the same composer in a product's dock.
 */
export function Composer() {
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
  const [attachAnchor, setAttachAnchor] = useState<HTMLButtonElement | null>(null);
  const pictureInput = useRef<HTMLInputElement>(null);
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
  const thinkingLevels = useChatStore((s) => s.thinkingLevels);
  const chooseThinking = useChatStore((s) => s.chooseThinking);
  const loadThinkingLevels = useChatStore((s) => s.loadThinkingLevels);
  const thinking = activeChat?.thinking ?? settings?.thinking ?? null;

  // A conversation or a model can change the levels a card publishes, and the
  // picker must never keep offering the previous model's words.
  useEffect(() => {
    if (advanced) void loadThinkingLevels();
  }, [advanced, activeId, chosen, loadThinkingLevels]);

  const stagePictures = async (files: FileList | null) => {
    if (!files?.length) return;
    const pictures = await Promise.all(Array.from(files).map(fileToDraftImage));
    const usable = pictures.filter((image): image is DraftImage => image !== null);
    if (usable.length) addDraftImages(usable);
  };

  /**
   * The attach button's menu. A picture is staged in this window; a file or a
   * folder is a path the native dialog picks, and only the path travels with
   * the message.
   */
  const choose = async (choice: AttachChoice) => {
    setAttachAnchor(null);
    if (choice === "pictures") {
      pictureInput.current?.click();
      return;
    }
    try {
      const picked = await api.pickPaths(choice);
      if (picked.length) addDraftPaths(picked);
    } catch (error) {
      toast.error(String(error));
    }
  };

  return (
    <>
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
        paths={draftPaths}
        onRemovePath={removeDraftPath}
        onAttach={(anchor) =>
          setAttachAnchor((current) => (current === anchor ? null : anchor))
        }
        attachMenuOpen={attachAnchor !== null}
        placeholder={
          coding
            ? streaming
              ? "Steer the agent…"
              : "Tell the agent what to do…"
            : steering
              ? "Steer the agent…"
              : "Ask anything…"
        }
        context={advanced ? chatContext : null}
        hint={
          catalogue && groups.length === 0 ? (
            <>
              Add your own provider in Settings → Models to use Hook. Hook's own
              models are paid for from credits, and this balance is empty.
            </>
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
          groups.length > 0 ? (
            <>
              {advanced ? (
                <ThinkingPicker
                  value={thinking}
                  levels={thinkingLevels}
                  onPick={(level) => void chooseThinking(level)}
                />
              ) : null}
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
            </>
          ) : null
        }
      />
      <input
        ref={pictureInput}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        multiple
        hidden
        onChange={(event) => {
          void stagePictures(event.target.files);
          event.target.value = "";
        }}
      />
      {attachAnchor && (
        <AttachmentMenu
          anchor={attachAnchor}
          pictures={pictures}
          onClose={() => setAttachAnchor(null)}
          onChoose={(choice) => void choose(choice)}
        />
      )}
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