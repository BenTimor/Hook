import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "./bridge";
import { BoardPreferenceWriter, type PreferenceSaveStatus } from "./boardPreferenceWriter";
import { useWorkspaceStore } from "../store/useWorkspaceStore";
import type { BoardPrefs, BoardPrefsResponse } from "./types";

// A reopen waits for the previous screen's final write rather than loading its old revision.
const leaving = new Map<string, Promise<void>>();
const visibilityActions = new Map<string, Promise<void>>();

export function useBoardPreferences(boardId: string, initial: () => BoardPrefs) {
  const [prefs, setPrefs] = useState(initial);
  const [viewer, setViewer] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const capability = useRef(false);
  const failedAction = useRef<{ id: string; patch: { visibility?: "private" | "project"; name?: string; remove?: boolean } } | null>(null);
  const [ready, setReady] = useState(false);
  const [status, setStatus] = useState<PreferenceSaveStatus>("saved");
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const writer = useRef<BoardPreferenceWriter | null>(null);

  const replacePrefs = (next: BoardPrefs) => setPrefs(next);
  const applyResponse = (result: BoardPrefsResponse) => {
    if (result.viewer) setViewer(result.viewer);
    capability.current = result.viewActions === true;
    const board = result.board;
    if (board) useWorkspaceStore.setState((state) => ({ boards: { ...state.boards,
      [board.projectId]: (state.boards[board.projectId] ?? []).map((old) => old.id === board.id && old.seq <= board.seq ? board : old),
    } }));
  };

  useEffect(() => {
    let live = true;
    setReady(false);
    const current = new BoardPreferenceWriter(
      async (next, rev) => {
        if (next.viewChanges?.length && !capability.current) throw new Error("Update the Workspace service to save changes to shared views.");
        const result = await api.saveBoardPrefs(boardId, next, rev);
        applyResponse(result);
        return result;
      },
      (nextStatus, state, failure) => {
        if (!live) return;
        setStatus(nextStatus);
        if (state) replacePrefs(state);
        if (failure) setError(failure instanceof ApiError && failure.status === 409
          ? "This view changed on another device. Your changes are kept here. Retry to save your version."
          : failure instanceof Error ? failure.message : "Could not save your view. Your changes are kept here.");
        else setError(null);
      },
    );
    writer.current = current;
    void (async () => {
      try {
        await Promise.all([leaving.get(boardId), visibilityActions.get(boardId)]);
        const saved = await api.boardPrefs(boardId);
        if (!live) return;
        current.rev = saved.rev;
        applyResponse(saved);
        replacePrefs(saved.state ?? initial());
        setStatus("saved");
        setError(null);
        setReady(true);
      } catch (failure) {
        if (live) setError(failure instanceof Error ? failure.message : "Could not load this view.");
      }
    })();
    return () => {
      live = false;
      const pending = current.flush();
      leaving.set(boardId, pending);
      void pending.finally(() => { if (leaving.get(boardId) === pending) leaving.delete(boardId); });
    };
    // The BoardPage is keyed by board id; its first snapshot stays its baseline.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boardId, attempt]);

  const update = (next: BoardPrefs, immediate = false) => {
    if (!ready) return;
    replacePrefs(next);
    writer.current?.schedule(next, immediate);
  };
  const mutateView = (id: string, patch: { visibility?: "private" | "project"; name?: string; remove?: boolean }): Promise<boolean> => {
    if (!ready || busy) return Promise.resolve(false);
    setBusy(true);
    const action = (async () => {
      try {
        await writer.current?.flush();
        if (!writer.current?.isSaved) return false;
        setStatus("saving");
        const result = await api.updateBoardView(boardId, id, patch, writer.current.rev);
        applyResponse(result);
        writer.current.rev = result.rev;
        if (result.state) replacePrefs(result.state);
        failedAction.current = null;
        setStatus("saved"); setError(null);
        return true;
      } catch (failure) {
        failedAction.current = { id, patch };
        setStatus("error");
        setError(failure instanceof ApiError && failure.status === 404
          ? "This action needs an updated Workspace service, or the view is no longer available."
          : failure instanceof Error ? failure.message : "Could not update the view.");
        return false;
      } finally { setBusy(false); }
    })();
    const pending = action.then(() => undefined);
    visibilityActions.set(boardId, pending);
    void pending.finally(() => { if (visibilityActions.get(boardId) === pending) visibilityActions.delete(boardId); });
    return action;
  };
  const retry = async () => {
    if (!ready) { setAttempt((value) => value + 1); return; }
    try {
      const latest = await api.boardPrefs(boardId);
      if (writer.current) writer.current.rev = latest.rev;
      if (failedAction.current) { const action = failedAction.current; await mutateView(action.id, action.patch); return; }
      await writer.current?.retry();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not reconnect. Try again.");
    }
  };
  return { prefs, ready, status, error, update, retry, viewer, busy, mutateView };
}
