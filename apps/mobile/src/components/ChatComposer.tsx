import { useEffect, useRef, useState } from "react";

import {
  Composer,
  fileToDraftImage,
  ModelPicker,
  modelGroupsFrom,
  modelPrice,
  ProviderNeeded,
  ThinkingPicker,
  type DraftImage,
} from "@hook/chat";
import { connectedProvider, hookModelsAvailable } from "@hook/chat/onboarding";

import { isTauri, mobile } from "../lib/api";
import { AttachmentMenu, type PhotoSource } from "./AttachmentMenu";
import { useMobileChat } from "../store/useMobileChat";

/**
 * The composer, wired to the phone's store.
 *
 * The home screen and a conversation draw the same input — a new chat is just
 * a conversation with no id yet — so this adapter lives in one place rather
 * than being copied into both screens. The attachment menu opens a native
 * source directly. File inputs are only the plain-browser fallback: on a
 * phone they would show a second source menu.
 */
export function ChatComposer({
  className,
  onFocusChange,
  onOpenSettings,
}: {
  className?: string;
  /** The composer opened into its writing state (the keyboard is up). */
  onFocusChange?: (focused: boolean) => void;
  /** Open Settings → Models from the "provider needed" banner. */
  onOpenSettings?: () => void;
}) {
  const activeId = useMobileChat((s) => s.activeId);
  const streams = useMobileChat((s) => s.streams);
  const activity = useMobileChat((s) => s.activity);
  const draft = useMobileChat((s) => s.draft);
  const setDraft = useMobileChat((s) => s.setDraft);
  const draftImages = useMobileChat((s) => s.draftImages);
  const addDraftImages = useMobileChat((s) => s.addDraftImages);
  const removeDraftImage = useMobileChat((s) => s.removeDraftImage);
  const focusKey = useMobileChat((s) => s.composerFocus);
  const send = useMobileChat((s) => s.send);
  const stop = useMobileChat((s) => s.stop);
  const commands = useMobileChat((s) => s.commands);
  // The context meter under the box is advanced mode's, the same account switch
  // that draws thinking and tool calls.
  const advanced = useMobileChat((s) => Boolean(s.settings?.advancedMode));
  const chatContext = useMobileChat((s) =>
    s.activeId ? s.contexts[s.activeId] : undefined,
  );
  const activeChat = useMobileChat((s) => s.chats.find((chat) => chat.id === s.activeId));
  const coding = activeChat?.kind === "coding";
  // The same picker the desktop draws: Hook's models (paid from credits) and
  // the providers added in Settings or synced from the account. The choice
  // applies to this conversation and the next one, just as on desktop.
  const catalogue = useMobileChat((s) => s.catalogue);
  const catalogueLoaded = useMobileChat((s) => s.catalogueLoaded);
  const credits = useMobileChat((s) => s.credits);
  const providers = useMobileChat((s) => s.settings?.providers);
  const computerModel = useMobileChat((s) => s.settings?.model ?? null);
  const chosen = activeChat?.model ?? computerModel;
  const chooseModel = useMobileChat((s) => s.chooseModel);
  // The thinking control, beside the model: what this conversation asks for,
  // else what new conversations start with. Only advanced mode shows and sends it.
  const settings = useMobileChat((s) => s.settings);
  // Shared readiness policy: a complete provider or Hook's own models (paid
  // from credits) is enough to talk.
  const hasProvider = Boolean(connectedProvider(settings));
  const hasHookModels = hookModelsAvailable(catalogue);
  const canChat = hasProvider || hasHookModels;
  const addProvider = useMobileChat((s) => s.openProviderOnboarding);
  // Every coding chat on a phone lives on another machine, and the relay
  // carries the message, not the picture: the backend refuses one there, so
  // the button is not offered. Nothing to answer with disables attachments
  // with the rest.
  const pictures = canChat && !coding && !activeChat?.remote;
  const thinkingLevels = useMobileChat((s) => s.thinkingLevels);
  const chooseThinking = useMobileChat((s) => s.chooseThinking);
  const loadThinkingLevels = useMobileChat((s) => s.loadThinkingLevels);
  const thinking = activeChat?.thinking ?? settings?.thinking ?? null;

  useEffect(() => {
    if (advanced) void loadThinkingLevels();
  }, [advanced, activeId, chosen, loadThinkingLevels]);
  // `?? []` outside the selector: a fresh array inside one is a new snapshot on
  // every render, which is an endless update loop.
  const groups = modelGroupsFrom({
    catalogue,
    providers: providers ?? [],
    price: modelPrice,
  });

  const [attachAnchor, setAttachAnchor] = useState<HTMLButtonElement | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const pickerPending = useRef(false);
  const photoInput = useRef<HTMLInputElement>(null);
  const cameraInput = useRef<HTMLInputElement>(null);

  useEffect(() => { setAttachAnchor(null); setNotice(null); }, [activeId]);

  const busy = Boolean(activeId && (streams[activeId] || activity[activeId]));

  const addFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    const staged = await Promise.all(Array.from(files).map(fileToDraftImage));
    const usable = staged.filter((image): image is DraftImage => image !== null);
    if (usable.length) addDraftImages(usable);
  };

  const choose = async (source: PhotoSource) => {
    if (pickerPending.current) return;
    setAttachAnchor(null);
    setNotice(null);
    const limit = 6 - draftImages.length;
    if (limit <= 0) { setNotice("You can attach up to 6 photos. Remove one to add another."); return; }
    if (!isTauri()) {
      (source === "camera" ? cameraInput : photoInput).current?.click();
      return;
    }
    pickerPending.current = true;
    setPicking(true);
    try {
      const result = await mobile.pickImages(source, limit);
      // A picker can outlive its screen. Never attach to a different chat.
      if (useMobileChat.getState().activeId !== activeId) return;
      addDraftImages(result.images.map((image) => ({ ...image, id: crypto.randomUUID() })));
    } catch (error) {
      if (useMobileChat.getState().activeId !== activeId) return;
      const message = typeof error === "object" && error !== null && "message" in error
        ? String(error.message) : String(error);
      setNotice(message || "Could not add the photo. Please try again.");
    } finally {
      pickerPending.current = false;
      setPicking(false);
    }
  };

  return (
    <>
      <Composer
        value={draft}
        onChange={setDraft}
        conversationId={activeId ?? "new"}
        onSend={() => void send()}
        onStop={() => void stop()}
        busy={busy}
        // A message typed while the agent works steers the running turn: the
        // backend cuts the step in flight short and answers it next.
        steer={busy}
        ready={canChat}
        disabled={!canChat}
        images={draftImages}
        onAddImages={pictures ? addDraftImages : undefined}
        onRemoveImage={removeDraftImage}
        onAttach={pictures ? (anchor) => { if (!pickerPending.current) setAttachAnchor(anchor); } : undefined}
        attachMenuOpen={Boolean(attachAnchor)}
        placeholder={
          busy
            ? "Steer the agent…"
            : coding
              ? "Message the coding agent…"
              : "Ask Hook anything..."
        }
        hint={
          !canChat ? null : catalogue && groups.length === 0 ? (
            <>Add your own provider in Settings → Models to use Hook.</>
          ) : null
        }
        banner={
          !canChat && catalogueLoaded ? (
            <ProviderNeeded onSetUp={addProvider} onOpenSettings={onOpenSettings} />
          ) : undefined
        }
        // A phone has no Shift key, so Enter is a new line and only the send
        // button sends.
        enterSends={false}
        focusKey={focusKey}
        commands={commands}
        modelControl={
          canChat && groups.length > 0 ? (
            <>
              <ModelPicker
                value={chosen}
                fallbackLabel="Model"
                groups={groups}
                onPick={(ref) => void chooseModel(ref)}
                footer={
                  credits && credits.enforced
                    ? `Credits: ${credits.balance.toFixed(2)}`
                    : "Paid from credits, or your own key."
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
        context={advanced ? chatContext : null}
        className={className}
        onFocusChange={onFocusChange}
      />

      <input
        ref={photoInput}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        multiple
        hidden
        onChange={(event) => {
          void addFiles(event.target.files);
          event.target.value = "";
        }}
      />
      <input
        ref={cameraInput}
        type="file"
        accept="image/*"
        capture="environment"
        hidden
        onChange={(event) => {
          void addFiles(event.target.files);
          event.target.value = "";
        }}
      />

      {picking || notice ? <div className="attachment-notice" role="status">{picking ? "Preparing photos…" : notice}</div> : null}
      {attachAnchor ? <AttachmentMenu anchor={attachAnchor} onClose={() => setAttachAnchor(null)} onPick={(source) => void choose(source)} /> : null}
    </>
  );
}