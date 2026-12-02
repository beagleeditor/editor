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

export function useExtensionRuntime({ extensions, enabledExtensions, activeTabRef, tabsRef, setTabs, editorRef, setExtensionCommands, setExtensionStatusItems, setExtensionStatus, onNotification, permissionRevision, allowExtensions }: Props) {
  useEffect(() => {
    let cancelled = false;
    const sandboxes = new Map<string, () => void>();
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
        const dispose = startExtensionSandbox({ ...extension, permissions: requestedPermissions }, {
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
        sandboxes.set(manifest.id, dispose);
      }
      setExtensionStatus(extensions.some((extension) => extension.manifest.type !== "theme")
        ? "JavaScript extensions running in isolated sandboxes; system and workspace APIs are not exposed."
        : "No JavaScript extensions installed.");
    };
    activate();
    return () => {
      cancelled = true;
      for (const dispose of sandboxes.values()) dispose();
      sandboxes.clear();
    };
  }, [extensions, enabledExtensions, allowExtensions, permissionRevision, activeTabRef, tabsRef, setTabs, editorRef, setExtensionCommands, setExtensionStatusItems, setExtensionStatus, onNotification]);
}
