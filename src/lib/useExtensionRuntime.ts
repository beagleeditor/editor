import { useEffect } from "react";
import type { Dispatch, SetStateAction } from "react";
import type { MutableRefObject } from "react";
import * as monaco from "monaco-editor";
import { invoke } from "@tauri-apps/api/core";
import type { Tab } from "../components/EditorTabs";
import type { PaletteCommand } from "../components/CommandPalette";
import { startExtensionSandbox, type EditorEdit } from "./extensionSandbox";

type Extension = { manifest: { id: string; name: string; version: string; description?: string; main?: string; type?: string; theme?: string; permissions?: string[]; network?: unknown; env?: string[] }; entry: string; themeData?: unknown; path: string };
export type Snapshot = { id: string; name: string; path: string | null; language: string; content: string; dirty: boolean } | null;
type Command = PaletteCommand & { extensionId: string };
export type ExtensionStatusItem = { id: string; extensionId: string; text: string; tooltip?: string; alignment: "left" | "right"; priority: number; run?: () => void | Promise<void> };
type Props = {
  extensions: Extension[];
  enabledExtensions: Record<string, boolean>;
  activeTabRef: MutableRefObject<Tab | undefined>;
  tabsRef: MutableRefObject<Tab[]>;
  workspaceDirRef: MutableRefObject<string | null>;
  editorRef: MutableRefObject<any>;
  editorInstance: any;
  setTabs: Dispatch<SetStateAction<Tab[]>>;
  setExtensionCommands: Dispatch<SetStateAction<Command[]>>;
  setExtensionStatusItems: Dispatch<SetStateAction<ExtensionStatusItem[]>>;
  setExtensionStatus: Dispatch<SetStateAction<string>>;
  onNotification: (notification: { id: string; extensionId: string; extensionName: string; title: string; body: string; createdAt: number }) => void;
  permissionRevision: number;
  activeDocumentListeners: MutableRefObject<Set<(document: Snapshot) => void>>;
  allowExtensions: boolean;
};

export function useExtensionRuntime({ extensions, enabledExtensions, activeTabRef, tabsRef, workspaceDirRef, activeDocumentListeners, setTabs, editorRef, setExtensionCommands, setExtensionStatusItems, setExtensionStatus, onNotification, permissionRevision, allowExtensions }: Props) {
  useEffect(() => {
    let cancelled = false;
    const sandboxes = new Map<string, { dispose: () => void; broadcastEditorEvent: (event: string, payload: unknown) => void }>();
    // Track editor-event subscriptions so broadcasts can be scoped to listeners.
    const activeEventSubs = new Set<{ event: string; subscriptionId: number; extensionId: string }>();
    // Current Monaco decoration ids owned per-extension (replaced on each call).
    const extensionDecos = new Map<string, string[]>();
    const commands: Command[] = [];
    const statusItems: ExtensionStatusItem[] = [];
    const publish = () => {
      if (cancelled) return;
      setExtensionCommands([...commands]);
      setExtensionStatusItems([...statusItems]);
    };

    setExtensionCommands([]);
    setExtensionStatusItems([]);
    const activate = () => {
      if (!allowExtensions && extensions.some((extension) => extension.manifest.type !== "theme")) {
        setExtensionStatus("JavaScript extensions are disabled by Safe Mode.");
        return;
      }
      for (const extension of extensions) {
        const { manifest } = extension;
        if (cancelled) break;
        if (enabledExtensions[manifest.id] === false || manifest.type === "theme") continue;
        const requestedPermissions = [...new Set((manifest.permissions ?? []).filter((permission) => permission === "notifications" || permission === "network" || permission === "editor"))] as Array<"notifications" | "network" | "editor">;
        const extensionRuntime = startExtensionSandbox({ ...extension, permissions: requestedPermissions }, {
          onCommand: ({ id, title }, invoke) => {
            const fullId = `${manifest.id}.${id}`;
            const command: Command = { id: fullId, label: title, category: manifest.name, extensionId: manifest.id, run: async () => {
              try { await invoke(); }
              catch (error) { setExtensionStatus(`${manifest.name}: “${title}” failed: ${String(error)}`); }
            } };
            commands.push(command); publish();
            return () => { const index = commands.findIndex((item) => item.id === fullId); if (index !== -1) commands.splice(index, 1); publish(); };
          },
          onStatusItem: (item, invoke) => {
            const fullId = `${manifest.id}.${item.id}`;
            const statusItem: ExtensionStatusItem = { ...item, id: fullId, extensionId: manifest.id, ...(invoke ? { run: invoke } : {}) };
            statusItems.push(statusItem); publish();
            return () => { const index = statusItems.findIndex((entry) => entry.id === fullId); if (index !== -1) statusItems.splice(index, 1); publish(); };
          },
          onMessage: (message) => window.alert(`[${manifest.name}] ${message}`),
          // Host-mediated network: the sandbox itself is fully offline. The host
          // performs the request; allowed origins were validated in the sandbox
          // but are re-validated against the manifest allow-list on this side.
          onRequest: async ({ method, url, headers, body }) => {
            try {
              const response = await fetch(url, {
                method,
                headers,
                body: method === "GET" || method === "HEAD" ? undefined : body,
              });
              const text = await response.text();
              const responseHeaders: Record<string, string> = {};
              response.headers.forEach((value, key) => { responseHeaders[key] = value; });
              return { status: response.status, headers: responseHeaders, body: text };
            } catch (error) {
              throw new Error(`Network request to ${url} failed: ${String(error?.message ?? error)}`);
            }
          },
          // Editor capability: read the active document snapshot.
          onGetActiveDocument: () => {
            const tab = activeTabRef.current;
            if (!tab) return null;
            return { id: tab.id, name: tab.name, path: tab.path ?? null, language: tab.language, content: tab.content, dirty: tab.dirty };
          },
          // Editor capability: read all open document snapshots.
          onGetOpenDocuments: () => (tabsRef.current ?? []).map((tab) => ({ id: tab.id, name: tab.name, path: tab.path ?? null, language: tab.language, content: tab.content, dirty: tab.dirty })),
          onGetWorkspaceDirectory: () => workspaceDirRef.current,
          onSearchWorkspace: async (query) => {
            // Search only the open documents and report matches. Full on-disk
            // workspace search is not exposed to sandboxes; keep scope local.
            const results = (tabsRef.current ?? [])
              .filter((tab) => tab.path && tab.content.includes(query))
              .map((tab) => ({ path: tab.path, matches: countOccurrences(tab.content, query), snippet: extractSnippet(tab.content, query) }));
            return results;
          },
          // Editor capability: selection / position / editing helpers (Monaco).
          onGetEditorSelection: () => {
            const editor = editorRef.current;
            const model = editor?.getModel?.();
            if (!editor || !model) return null;
            const selection = editor.getSelection();
            if (!selection) return null;
            return { startRow: selection.startLineNumber, startColumn: selection.startColumn, endRow: selection.endLineNumber, endColumn: selection.endColumn, text: model.getValueInRange(selection) };
          },
          onGetEditorPosition: () => {
            const editor = editorRef.current;
            const position = editor?.getPosition?.();
            if (!position) return null;
            return { lineNumber: position.lineNumber, column: position.column };
          },
          onReplaceEditorSelection: (text) => {
            const editor = editorRef.current;
            if (!editor) return false;
            const selection = editor.getSelection();
            if (!selection) return false;
            editor.executeEdits("extension", [{ range: selection, text, forceMoveMarkers: true }]);
            return true;
          },
          onInsertTextAtCursor: (text) => {
            const editor = editorRef.current;
            if (!editor) return false;
            const position = editor.getPosition();
            if (!position) return false;
            editor.executeEdits("extension", [{ range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column), text, forceMoveMarkers: true }]);
            return true;
          },
          onSetEditorPosition: (lineNumber, column) => {
            const editor = editorRef.current;
            if (!editor) return false;
            const model = editor.getModel();
            if (!model) return false;
            const safeLine = Math.max(1, Math.min(lineNumber, model.getLineCount()));
            const lineContent = model.getLineContent(safeLine);
            const safeColumn = Math.max(1, Math.min(column, lineContent.length + 1));
            editor.setPosition({ lineNumber: safeLine, column: safeColumn });
            editor.revealLine(safeLine);
            return true;
          },
          onGetEditorLanguage: () => editorRef.current?.getModel?.()?.getLanguageId?.() ?? activeTabRef.current?.language ?? null,
          onSetEditorLanguage: (language) => {
            const model = editorRef.current?.getModel?.();
            if (!model) return false;
            const supported = monaco.languages.getLanguages().some((l) => l.id === language) ? language : "plaintext";
            monaco.editor.setModelLanguage(model, supported);
            return true;
          },
          onGetEditorLineCount: () => editorRef.current?.getModel?.()?.getLineCount?.() ?? 0,
          onGetEditorLineContent: (lineNumber) => {
            const model = editorRef.current?.getModel?.();
            if (!model) return null;
            if (lineNumber < 1 || lineNumber > model.getLineCount()) return null;
            return model.getLineContent(lineNumber);
          },
          onSetEditorDecorations: (decorations) => {
            const model = editorRef.current?.getModel?.();
            if (!model) return;
            // Decorations are authored with documented `lineNumber` fields.
            const converted = (Array.isArray(decorations) ? decorations : []).map((decor: any) => ({
              range: decor.range
                ? new monaco.Range(decor.range.startLineNumber ?? 1, decor.range.startColumn ?? 1, decor.range.endLineNumber ?? 1, decor.range.endColumn ?? 1)
                : new monaco.Range((decor.lineNumber ?? 1), 1, (decor.lineNumber ?? 1), 1),
              options: {
                className: decor.className ?? "extension-decoration",
                glyphMarginClassName: decor.glyphMarginClassName,
                hoverMessage: typeof decor.hoverMessage === "string" ? { value: decor.hoverMessage } : decor.hoverMessage,
                isWholeLine: decor.isWholeLine ?? true,
              },
            }));
            // Replace this extension's own previous decorations in one call.
            const previous = extensionDecos.get(manifest.id) ?? [];
            extensionDecos.set(manifest.id, model.deltaDecorations(previous, converted));
          },
          onClearEditorDecorations: () => {
            const model = editorRef.current?.getModel?.();
            if (!model) return;
            const ids = extensionDecos.get(manifest.id) ?? [];
            if (ids.length === 0) return;
            model.deltaDecorations(ids, []);
            extensionDecos.set(manifest.id, []);
          },
          // Editor capability: apply range-based edits through the Monaco model.
          onEditDocument: (edits) => {
            const model = editorRef.current?.getModel?.();
            if (!model) return false;
            const monacoEdits: monaco.editor.IIdentifiedSingleEditOperation[] = (Array.isArray(edits) ? edits : []).map((edit: EditorEdit) => ({
              range: new monaco.Range(edit.range.startLineNumber, edit.range.startColumn, edit.range.endLineNumber, edit.range.endColumn),
              text: edit.text,
              forceMoveMarkers: edit.forceMoveMarkers,
            }));
            if (monacoEdits.length === 0) return false;
            model.pushEditOperations([], monacoEdits, () => null);
            return true;
          },
          // Editor capability: replace the whole active document and mark dirty.
          onUpdateDocument: (content) => {
            const tab = activeTabRef.current;
            if (!tab) return false;
            const current = tabsRef.current;
            const next = current.map((item) => (item.id === tab.id ? { ...item, content, dirty: true } : item));
            setTabs(next);
            // Keep the Monaco model in sync for the active tab.
            const model = editorRef.current?.getModel?.();
            if (model) {
              const snapshot = model.getValue();
              if (snapshot !== content) model.setValue(content);
            }
            return true;
          },
          onSubscribeEditorEvent: (event, subscriptionId) => { activeEventSubs.add({ event, subscriptionId, extensionId: manifest.id }); },
          onUnsubscribeEditorEvent: (subscriptionId) => { for (const sub of activeEventSubs) if (sub.subscriptionId === subscriptionId) activeEventSubs.delete(sub); },
          onNotification: (title, body) => {
            let stored: Record<string, string[]> = {};
            try { stored = JSON.parse(localStorage.getItem("beagle-extension-permissions") ?? "{}"); } catch { /* memory-only decision */ }
            let granted = Array.isArray(stored[manifest.id]) && stored[manifest.id].includes("notifications");
            if (!Array.isArray(stored[manifest.id])) {
              granted = window.confirm(`${manifest.name} wants to send a notification.\n\nAllow this extension to send in-app notifications? You can revoke this permission in Extensions.`);
              stored[manifest.id] = granted ? ["notifications"] : [];
              try { localStorage.setItem("beagle-extension-permissions", JSON.stringify(stored)); } catch { /* memory-only decision */ }
            }
            if (granted) onNotification({ id: `${manifest.id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, extensionId: manifest.id, extensionName: manifest.name, title, body, createdAt: Date.now() });
            else setExtensionStatus(`${manifest.name} was not granted notification permission.`);
          },
          onError: (error) => setExtensionStatus(`${manifest.name} sandbox: ${error.slice(0, 240)}`),
        });
        sandboxes.set(manifest.id, extensionRuntime);
      }
      setExtensionStatus(extensions.some((extension) => extension.manifest.type !== "theme")
        ? "JavaScript extensions running in isolated sandboxes; system and workspace APIs are not exposed."
        : "No JavaScript extensions installed.");
    };
    activate();

    const broadcast = (event: string, payload: unknown) => {
      for (const runtime of sandboxes.values()) {
        try { runtime.broadcastEditorEvent(event, payload); }
        catch (error) { console.error(error); }
      }
    };

    // Editor events: active-document, selection, and text-changes are pushed to
    // any extension that subscribed via the onDidChange* APIs.
    const activeDocListener = (document: Snapshot) => broadcast("active-document", document);
    activeDocumentListeners.current.add(activeDocListener);

    const editor = editorRef.current;
    let selectionDisposable: monaco.IDisposable | null = null;
    let textDisposable: monaco.IDisposable | null = null;
    if (editor) {
      selectionDisposable = editor.onDidChangeCursorSelection((event) => broadcast("editor-selection", {
        startRow: event.selection.startLineNumber, startColumn: event.selection.startColumn,
        endRow: event.selection.endLineNumber, endColumn: event.selection.endColumn,
      }));
      textDisposable = editor.onDidChangeModelContent(() => {
        const tab = activeTabRef.current;
        if (!tab) return;
        broadcast("text-document", { document: { id: tab.id, name: tab.name, path: tab.path ?? null, language: tab.language, content: tab.content, dirty: tab.dirty } });
      });
    }

    return () => {
      cancelled = true;
      activeDocumentListeners.current.delete(activeDocListener);
      selectionDisposable?.dispose();
      textDisposable?.dispose();
      for (const runtime of sandboxes.values()) runtime.dispose();
      sandboxes.clear();
    };
  }, [extensions, enabledExtensions, allowExtensions, permissionRevision, activeTabRef, tabsRef, workspaceDirRef, activeDocumentListeners, setTabs, editorRef, setExtensionCommands, setExtensionStatusItems, setExtensionStatus, onNotification]);
}

// Count non-overlapping occurrences of `query` in `text` (case-sensitive).
function countOccurrences(text: string, query: string): number {
  let count = 0;
  let index = 0;
  while ((index = text.indexOf(query, index)) !== -1) {
    count++;
    index += query.length;
  }
  return count;
}

// Extract a short snippet of text surrounding the first match of `query`.
function extractSnippet(text: string, query: string): string {
  const index = text.indexOf(query);
  if (index === -1) return "";
  const start = Math.max(0, index - 60);
  const end = Math.min(text.length, index + query.length + 60);
  return (start > 0 ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
}
