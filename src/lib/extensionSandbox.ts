export type SandboxCommand = { id: string; title: string; run: () => Promise<void> };
export type SandboxStatusItem = { id: string; text: string; tooltip?: string; alignment: "left" | "right"; priority: number; run?: () => Promise<void> };
export type ExtensionPermission = "notifications" | "network" | "editor";

/** A snapshot of a document returned to the sandbox for the `editor` capability. */
export type DocumentSnapshot = {
  id: string;
  name: string;
  path: string | null;
  language: string;
  content: string;
  dirty: boolean;
};

/** A single range-based edit, applied via Monaco executeEdits in the host. */
export type EditorEdit = {
  range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number };
  text: string;
  forceMoveMarkers?: boolean;
};

type SandboxCallbacks = {
  onCommand(command: { id: string; title: string }, run: () => Promise<void>): () => void;
  onStatusItem(item: Omit<SandboxStatusItem, "run">, run?: () => Promise<void>): () => void;
  onMessage(message: string): void;
  onNotification(title: string, body: string): void;
  onError(error: string): void;
  // Network capability (host-side proxy). The host performs the HTTP request;
  // the sandbox never has network access.
  onRequest(request: { method: string; url: string; headers: Record<string, string>; body?: string }): Promise<{ status: number; headers: Record<string, string>; body: string }>;
  // Editor capability. The host reads documents, edits the editor, and scopes
  // subscriptions / event fan-out.
  onGetActiveDocument(): DocumentSnapshot | null;
  onGetOpenDocuments(): DocumentSnapshot[];
  onGetWorkspaceDirectory(): string | null;
  onSearchWorkspace(query: string): Promise<unknown>;
  onGetEditorSelection(): unknown;
  onGetEditorPosition(): unknown;
  onReplaceEditorSelection(text: string): boolean;
  onInsertTextAtCursor(text: string): boolean;
  onSetEditorPosition(lineNumber: number, column: number): boolean;
  onGetEditorLanguage(): string | null;
  onSetEditorLanguage(language: string): boolean;
  onGetEditorLineCount(): number;
  onGetEditorLineContent(lineNumber: number): string | null;
  onSetEditorDecorations(decorations: unknown[]): void;
  onClearEditorDecorations(): void;
  onEditDocument(edits: EditorEdit[]): boolean;
  onUpdateDocument(content: string): boolean;
  // Event subscriptions: the host informs the sandbox to register/unregister,
  // and broadcasts editor events to all animated sandboxes.
  onSubscribeEditorEvent(event: string, subscriptionId: number): void;
  onUnsubscribeEditorEvent(subscriptionId: number): void;
};

// Normalize the manifest's `network` field into a list of origin strings.
function parseOrigins(network: unknown): string[] {
  if (!Array.isArray(network)) return [];
  const origins: string[] = [];
  for (const entry of network) {
    if (typeof entry === "string") {
      origins.push(entry.trim());
    } else if (entry && typeof entry === "object" && typeof entry.origin === "string") {
      origins.push(entry.origin.trim());
    }
  }
  return origins.filter((o) => o.length > 0);
}

/**
 * Execute extension code in an opaque-origin iframe, never in the app's WebView
 * realm. The iframe has no same-origin permission, no network connections, and
 * no Tauri bridge. Only validated, structured messages cross the boundary.
 *
 * Capabilities beyond `notifications` are granted by the host before calling:
 * - `network` lets the sandbox ask the HOST to perform HTTP requests (the
 *   sandbox itself has no network access).
 * - `editor` lets the sandbox read the active document and apply editor edits.
 */
export function startExtensionSandbox(
  extension: { manifest: { id: string; name: string; version: string; network?: unknown; env?: string[] }; entry: string; permissions?: ExtensionPermission[] },
  callbacks: SandboxCallbacks,
  env: Record<string, string> = {},
): { dispose: () => void; broadcastEditorEvent: (event: string, payload: unknown) => void } {
  const granted = new Set(extension.permissions ?? []);
  const allowedOrigins = parseOrigins(extension.manifest.network);
  const frame = document.createElement("iframe");
  frame.title = `Sandbox: ${extension.manifest.name}`;
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  Object.assign(frame.style, { position: "fixed", width: "1px", height: "1px", opacity: "0", pointerEvents: "none", border: "0", left: "-10px", bottom: "0" });

  const boot = `
    const extension = ${JSON.stringify(extension.manifest)};
    const grantedPermissions = new Set(${JSON.stringify([...granted])});
    const allowedOrigins = ${JSON.stringify(allowedOrigins)};
    const env = Object.freeze(${JSON.stringify(env)});
    const send = (type, payload = {}) => parent.postMessage({ __beagleExtensionSandbox: true, type, extensionId: extension.id, ...payload }, '*');
    const commands = new Map();
    const statusItems = new Map();
    const disposers = [];
    let nextId = 0;
    // The host resolves these by name. Responses arrive as reply messages.
    const replyHandlers = new Map();
    addEventListener('message', async (event) => {
      const message = event.data;
      if (!message || message.__beagleExtensionHost !== true || message.extensionId !== extension.id) return;
      if (message.type === 'invoke') {
        try { await commands.get(message.id)?.(); }
        catch (error) { send('error', { message: String(error) }); }
      } else if (message.type === 'invoke-status') {
        try { await statusItems.get(message.id)?.(); }
        catch (error) { send('error', { message: String(error) }); }
      } else if (message.type === 'reply' && typeof message.replyId === 'number') {
        const handler = replyHandlers.get(message.replyId);
        if (!handler) return;
        replyHandlers.delete(message.replyId);
        if (message.ok) handler.resolve(message.value);
        else handler.reject(new Error(String(message.error || 'Request failed')));
      } else if (message.type === 'editor-event') {
        // Dispatch only to this sandbox's subscribers for the given event.
        const event = typeof message.event === 'string' ? message.event : null;
        if (!event) return;
        for (const entry of eventSubscriptions.values()) {
          if (entry.event !== event) continue;
          try { entry.listener(message.payload); }
          catch (error) { send('error', { message: 'editor event listener: ' + String(error) }); }
        }
      }
    });

    // Register a pending call that will be resolved by a matching reply message.
    const callHost = (type, payload, timeoutMs = 30000) => new Promise((resolve, reject) => {
      const replyId = nextId++;
      replyHandlers.set(replyId, { resolve, reject });
      send(type, { ...payload, replyId });
      setTimeout(() => {
        if (replyHandlers.has(replyId)) {
          replyHandlers.delete(replyId);
          reject(new Error(type + ' timed out'));
        }
      }, timeoutMs);
    });

    // Event subscriptions for the onDidChange* APIs. Keyed by generated id so
    // the host can target specific subscribers, and each can be disposed.
    const eventSubscriptions = new Map();
    const editorRequiresEditorPermission = () => {
      if (!grantedPermissions.has('editor')) throw new Error('Permission denied: editor. Enable the editor capability in Extensions settings.');
    };

    const api = Object.freeze({
      extension,
      registerCommand(command) {
        if (!command || typeof command.id !== 'string' || !command.id.trim() || typeof command.title !== 'string' || typeof command.run !== 'function') return () => {};
        const id = command.id;
        if (commands.has(id)) return () => {};
        commands.set(id, command.run);
        send('register-command', { id, title: command.title });
        let disposed = false;
        return () => { if (disposed) return; disposed = true; commands.delete(id); send('unregister-command', { id }); };
      },
      registerStatusBarItem(item) {
        if (!item || typeof item.id !== 'string' || !item.id.trim() || typeof item.text !== 'string') return () => {};
        const id = item.id;
        if (statusItems.has(id)) return () => {};
        if (typeof item.run === 'function') statusItems.set(id, item.run);
        send('register-status', { id, text: item.text, tooltip: typeof item.tooltip === 'string' ? item.tooltip : undefined, alignment: item.alignment === 'right' ? 'right' : 'left', priority: Number.isFinite(item.priority) ? item.priority : 0, hasRun: typeof item.run === 'function' });
        let disposed = false;
        return () => { if (disposed) return; disposed = true; statusItems.delete(id); send('unregister-status', { id }); };
      },
      showMessage(message) { send('show-message', { message: String(message) }); },
      showNotification(notification) {
        if (!grantedPermissions.has('notifications')) throw new Error('Permission denied: notifications. Enable it in Extensions settings.');
        if (!notification || typeof notification.title !== 'string' || !notification.title.trim()) throw new TypeError('Notification title is required.');
        send('notification', { title: notification.title.slice(0, 120), body: typeof notification.body === 'string' ? notification.body.slice(0, 1000) : '' });
      },
      //
      // Network capability (new): host-mediated HTTP. No raw network in the sandbox.
      //
      request(req) {
        if (!grantedPermissions.has('network')) throw new Error('Permission denied: network. Enable the network capability in Extensions settings.');
        if (!req || typeof req.url !== 'string' || !req.url.trim()) throw new TypeError('request: a url string is required.');
        const method = (typeof req.method === 'string' && req.method.trim()) ? req.method.trim().toUpperCase() : 'GET';
        const headers = (req.headers && typeof req.headers === 'object') ? req.headers : {};
        const body = typeof req.body === 'string' ? req.body : undefined;
        // The host enforces the origin allow-list again; the sandbox double-checks
        // so a compromised host reply cannot bypass intent.
        const url = new URL(req.url);
        const base = url.origin;
        if (!allowedOrigins.some((origin) => base.toLowerCase() === origin.toLowerCase() || base.toLowerCase().startsWith(origin.toLowerCase().replace(/\\/$/, '') + '/'))) {
          throw new Error('Origin not allowed: ' + base + '. Declare it in manifest.json "network".');
        }
        return callHost('http-request', { method, url: req.url, headers, body }, 90000);
      },
      //
      // Editor capability (new, documented names): read the active document,
      // open documents, workspace, and edit the editor through the host.
      //
      getActiveDocument() {
        editorRequiresEditorPermission();
        return callHost('get-active-document', {}, 10000);
      },
      getOpenDocuments() {
        editorRequiresEditorPermission();
        return callHost('get-open-documents', {}, 10000);
      },
      getWorkspaceDirectory() {
        editorRequiresEditorPermission();
        return callHost('get-workspace-directory', {}, 10000);
      },
      searchWorkspace(query) {
        editorRequiresEditorPermission();
        if (typeof query !== 'string' || !query.trim()) throw new TypeError('searchWorkspace: a query string is required.');
        return callHost('search-workspace', { query }, 30000);
      },
      getEditorSelection() {
        editorRequiresEditorPermission();
        return callHost('get-editor-selection', {}, 10000);
      },
      getEditorPosition() {
        editorRequiresEditorPermission();
        return callHost('get-editor-position', {}, 10000);
      },
      replaceEditorSelection(text) {
        editorRequiresEditorPermission();
        if (typeof text !== 'string') throw new TypeError('replaceEditorSelection: expected a string.');
        return callHost('replace-editor-selection', { text }, 10000);
      },
      insertTextAtCursor(text) {
        editorRequiresEditorPermission();
        if (typeof text !== 'string') throw new TypeError('insertTextAtCursor: expected a string.');
        return callHost('insert-text-at-cursor', { text }, 10000);
      },
      setEditorPosition(lineNumber, column) {
        editorRequiresEditorPermission();
        if (!Number.isInteger(lineNumber) || lineNumber < 1 || !Number.isInteger(column) || column < 1) throw new TypeError('setEditorPosition: lineNumber and column must be positive integers.');
        return callHost('set-editor-position', { lineNumber, column }, 10000);
      },
      getEditorLanguage() {
        editorRequiresEditorPermission();
        return callHost('get-editor-language', {}, 10000);
      },
      setEditorLanguage(language) {
        editorRequiresEditorPermission();
        if (typeof language !== 'string' || !language.trim()) throw new TypeError('setEditorLanguage: expected a language string.');
        return callHost('set-editor-language', { language }, 10000);
      },
      getEditorLineCount() {
        editorRequiresEditorPermission();
        return callHost('get-editor-line-count', {}, 10000);
      },
      getEditorLineContent(lineNumber) {
        editorRequiresEditorPermission();
        if (!Number.isInteger(lineNumber) || lineNumber < 1) throw new TypeError('getEditorLineContent: lineNumber must be a positive integer.');
        return callHost('get-editor-line-content', { lineNumber }, 10000);
      },
      setEditorDecorations(decorations) {
        editorRequiresEditorPermission();
        if (!Array.isArray(decorations)) throw new TypeError('setEditorDecorations: expected an array.');
        // Fire the decoration application; return a synchronous cleanup that the
        // host resolves by clearing those decorations on the model.
        const id = nextId++;
        send('set-editor-decorations', { decorations, replyId: id });
        let disposed = false;
        return () => {
          if (disposed) return;
          disposed = true;
          send('clear-editor-decorations', { replyId: id });
        };
      },
      updateActiveDocument(content) {
        editorRequiresEditorPermission();
        if (typeof content !== 'string') throw new TypeError('updateActiveDocument: expected a string.');
        return callHost('update-active-document', { content }, 10000);
      },
      editDocument(edits) {
        editorRequiresEditorPermission();
        if (!Array.isArray(edits)) throw new TypeError('editDocument: expected an array of edits.');
        return callHost('edit-document', { edits }, 10000);
      },
      // Event subscriptions: host pushes editor events to the sandbox.
      onDidChangeActiveDocument(listener) { return subscribeEvent('active-document', listener); },
      onDidChangeEditorSelection(listener) { return subscribeEvent('editor-selection', listener); },
      onDidChangeTextDocument(listener) { return subscribeEvent('text-document', listener); },
      //
      // Backward-compatible aliases for the previously-shipped editor API.
      //
      activeDocument() { return api.getActiveDocument(); },
      updateDocument(content) { return api.updateActiveDocument(content); },
      //
      // Host environment bridge (new): read a variable declared in the manifest
      // env allow-list. No other environment data is exposed to the sandbox.
      //
      env(name) {
        if (typeof name !== 'string' || !name.trim()) throw new TypeError('env: a variable name is required.');
        const allowed = Array.isArray(extension.env) ? extension.env : [];
        if (!allowed.includes(name)) throw new Error('env: "' + name + '" is not declared in the manifest "env" allow-list.');
        return Object.prototype.hasOwnProperty.call(env, name) ? env[name] : undefined;
      },
    });

    function subscribeEvent(event, listener) {
      editorRequiresEditorPermission();
      if (typeof listener !== 'function') throw new TypeError('listener must be a function.');
      const subscriptionId = nextId++;
      eventSubscriptions.set(subscriptionId, { event, listener });
      send('subscribe-editor-event', { event, subscriptionId });
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        eventSubscriptions.delete(subscriptionId);
        send('unsubscribe-editor-event', { event, subscriptionId });
      };
    }
    try {
      const module = await import('data:text/javascript;charset=utf-8,' + encodeURIComponent(${JSON.stringify(extension.entry)}));
      const result = await module.activate?.(api);
      if (typeof result === 'function') disposers.push(result);
      else if (result && typeof result.dispose === 'function') disposers.push(() => result.dispose());
      send('ready');
    } catch (error) { send('error', { message: String(error?.stack || error) }); }
    addEventListener('unload', () => { for (const dispose of disposers.reverse()) { try { dispose(); } catch {} } });
  `;

  const readReplyId = (data: any): number | null =>
    Number.isFinite(data.replyId) && typeof data.replyId === "number" ? data.replyId : null;

  const readEventId = (data: any): number | null =>
    Number.isFinite(data.subscriptionId) && typeof data.subscriptionId === "number" ? data.subscriptionId : null;

  const registeredCommands = new Map<string, () => void>();
  const registeredStatuses = new Map<string, () => void>();
  // Count of active subscriptions per event type; used to skip broadcasting
  // editor events nobody in this sandbox is listening to.
  const subscribedEvents = new Map<string, number>();
  let disposed = false;
  const onMessage = (event: MessageEvent) => {
    if (disposed || event.source !== frame.contentWindow) return;
    const data = event.data;
    if (!data || data.__beagleExtensionSandbox !== true || data.extensionId !== extension.manifest.id || typeof data.type !== "string") return;
    const send = (type: string, id: string) => frame.contentWindow?.postMessage({ __beagleExtensionHost: true, type, extensionId: extension.manifest.id, id }, "*");
    if (data.type === "register-command" && typeof data.id === "string" && typeof data.title === "string" && !registeredCommands.has(data.id)) {
      const dispose = callbacks.onCommand({ id: data.id, title: data.title }, async () => send("invoke", data.id));
      registeredCommands.set(data.id, dispose);
    } else if (data.type === "unregister-command" && typeof data.id === "string") {
      registeredCommands.get(data.id)?.(); registeredCommands.delete(data.id);
    } else if (data.type === "register-status" && typeof data.id === "string" && typeof data.text === "string" && !registeredStatuses.has(data.id)) {
      const item = { id: data.id, text: data.text, ...(typeof data.tooltip === "string" ? { tooltip: data.tooltip } : {}), alignment: data.alignment === "right" ? "right" as const : "left" as const, priority: Number.isFinite(data.priority) ? data.priority : 0 };
      const dispose = callbacks.onStatusItem(item, data.hasRun === true ? async () => send("invoke-status", data.id) : undefined);
      registeredStatuses.set(data.id, dispose);
    } else if (data.type === "unregister-status" && typeof data.id === "string") {
      registeredStatuses.get(data.id)?.(); registeredStatuses.delete(data.id);
    } else if (data.type === "show-message") {
      callbacks.onMessage(String(data.message ?? ""));
    } else if (data.type === "notification") {
      if (!(extension.permissions ?? []).includes("notifications")) return;
      callbacks.onNotification(String(data.title ?? "Extension notification").slice(0, 120), String(data.body ?? "").slice(0, 1000));
    } else if (data.type === "http-request") {
      if (!(extension.permissions ?? []).includes("network")) return; // host-side re-check
      const replyId = readReplyId(data);
      if (replyId === null) return;
      const url = String(data.url ?? "");
      const originMatches = allowedOrigins.some((origin) => {
        try {
          const base = new URL(origin).origin.toLowerCase();
          const target = new URL(url).origin.toLowerCase();
          return target === base;
        } catch { return false; }
      });
      if (!originMatches) {
        frame.contentWindow?.postMessage({ __beagleExtensionHost: true, type: "reply", extensionId: extension.manifest.id, replyId, ok: false, error: "Origin not allowed on this request." }, "*");
        return;
      }
      void handlerWithReply(replyId, callbacks.onRequest({ method: String(data.method ?? "GET"), url, headers: data.headers && typeof data.headers === "object" ? data.headers : {}, body: typeof data.body === "string" ? data.body : undefined }));
    } else if (data.type === "get-active-document") {
      if (!(extension.permissions ?? []).includes("editor")) return;
      const replyId = readReplyId(data);
      if (replyId === null) return;
      void handlerWithReply(replyId, Promise.resolve(callbacks.onGetActiveDocument()));
    } else if (data.type === "get-open-documents") {
      if (!(extension.permissions ?? []).includes("editor")) return;
      const replyId = readReplyId(data);
      if (replyId === null) return;
      void handlerWithReply(replyId, Promise.resolve(callbacks.onGetOpenDocuments()));
    } else if (data.type === "get-workspace-directory") {
      if (!(extension.permissions ?? []).includes("editor")) return;
      const replyId = readReplyId(data);
      if (replyId === null) return;
      void handlerWithReply(replyId, Promise.resolve(callbacks.onGetWorkspaceDirectory()));
    } else if (data.type === "search-workspace") {
      if (!(extension.permissions ?? []).includes("editor")) return;
      const replyId = readReplyId(data);
      if (replyId === null) return;
      void handlerWithReply(replyId, Promise.resolve(callbacks.onSearchWorkspace(String(data.query ?? ""))));
    } else if (data.type === "get-editor-selection") {
      if (!(extension.permissions ?? []).includes("editor")) return;
      const replyId = readReplyId(data);
      if (replyId === null) return;
      void handlerWithReply(replyId, Promise.resolve(callbacks.onGetEditorSelection()));
    } else if (data.type === "get-editor-position") {
      if (!(extension.permissions ?? []).includes("editor")) return;
      const replyId = readReplyId(data);
      if (replyId === null) return;
      void handlerWithReply(replyId, Promise.resolve(callbacks.onGetEditorPosition()));
    } else if (data.type === "replace-editor-selection") {
      if (!(extension.permissions ?? []).includes("editor")) return;
      const replyId = readReplyId(data);
      if (replyId === null) return;
      void handlerWithReply(replyId, Promise.resolve(callbacks.onReplaceEditorSelection(typeof data.text === "string" ? data.text : "")));
    } else if (data.type === "insert-text-at-cursor") {
      if (!(extension.permissions ?? []).includes("editor")) return;
      const replyId = readReplyId(data);
      if (replyId === null) return;
      void handlerWithReply(replyId, Promise.resolve(callbacks.onInsertTextAtCursor(typeof data.text === "string" ? data.text : "")));
    } else if (data.type === "set-editor-position") {
      if (!(extension.permissions ?? []).includes("editor")) return;
      const replyId = readReplyId(data);
      if (replyId === null) return;
      void handlerWithReply(replyId, Promise.resolve(callbacks.onSetEditorPosition(Number(data.lineNumber), Number(data.column))));
    } else if (data.type === "get-editor-language") {
      if (!(extension.permissions ?? []).includes("editor")) return;
      const replyId = readReplyId(data);
      if (replyId === null) return;
      void handlerWithReply(replyId, Promise.resolve(callbacks.onGetEditorLanguage()));
    } else if (data.type === "set-editor-language") {
      if (!(extension.permissions ?? []).includes("editor")) return;
      const replyId = readReplyId(data);
      if (replyId === null) return;
      void handlerWithReply(replyId, Promise.resolve(callbacks.onSetEditorLanguage(typeof data.language === "string" ? data.language : "")));
    } else if (data.type === "get-editor-line-count") {
      if (!(extension.permissions ?? []).includes("editor")) return;
      const replyId = readReplyId(data);
      if (replyId === null) return;
      void handlerWithReply(replyId, Promise.resolve(callbacks.onGetEditorLineCount()));
    } else if (data.type === "get-editor-line-content") {
      if (!(extension.permissions ?? []).includes("editor")) return;
      const replyId = readReplyId(data);
      if (replyId === null) return;
      void handlerWithReply(replyId, Promise.resolve(callbacks.onGetEditorLineContent(Number(data.lineNumber))));
    } else if (data.type === "set-editor-decorations") {
      if (!(extension.permissions ?? []).includes("editor")) return;
      callbacks.onSetEditorDecorations(Array.isArray(data.decorations) ? data.decorations : []);
    } else if (data.type === "clear-editor-decorations") {
      if (!(extension.permissions ?? []).includes("editor")) return;
      callbacks.onClearEditorDecorations();
    } else if (data.type === "edit-document") {
      if (!(extension.permissions ?? []).includes("editor")) return;
      const replyId = readReplyId(data);
      if (replyId === null) return;
      void handlerWithReply(replyId, Promise.resolve(callbacks.onEditDocument(Array.isArray(data.edits) ? data.edits : [])));
    } else if (data.type === "update-active-document") {
      if (!(extension.permissions ?? []).includes("editor")) return;
      const replyId = readReplyId(data);
      if (replyId === null) return;
      void handlerWithReply(replyId, Promise.resolve(callbacks.onUpdateDocument(typeof data.content === "string" ? data.content : "")));
    } else if (data.type === "subscribe-editor-event") {
      if (!(extension.permissions ?? []).includes("editor")) return;
      const subscriptionId = readEventId(data);
      if (subscriptionId === null) return;
      const event = typeof data.event === "string" ? data.event : "";
      subscribedEvents.set(event, (subscribedEvents.get(event) ?? 0) + 1);
      callbacks.onSubscribeEditorEvent(event, subscriptionId);
    } else if (data.type === "unsubscribe-editor-event") {
      const subscriptionId = readEventId(data);
      if (subscriptionId === null) return;
      const event = typeof data.event === "string" ? data.event : "";
      const count = subscribedEvents.get(event) ?? 0;
      if (count <= 1) subscribedEvents.delete(event);
      else subscribedEvents.set(event, count - 1);
      callbacks.onUnsubscribeEditorEvent(subscriptionId);
    } else if (data.type === "error") {
      callbacks.onError(String(data.message ?? "Extension sandbox error"));
    }
  };

  const handlerWithReply = async (replyId: number, promise: Promise<unknown>) => {
    const dest = frame.contentWindow;
    try {
      const value = await promise;
      dest?.postMessage({ __beagleExtensionHost: true, type: "reply", extensionId: extension.manifest.id, replyId, ok: true, value }, "*");
    } catch (error) {
      dest?.postMessage({ __beagleExtensionHost: true, type: "reply", extensionId: extension.manifest.id, replyId, ok: false, error: String((error as Error)?.message ?? error) }, "*");
    }
  };

  // CSP: still fully offline for the iframe. Network happens via host proxy.
  const srcdoc = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' data:; connect-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; navigate-to 'none'"><script type="module">${boot.replace(/<\/script/gi, "<\\/script")}</script>`;
  frame.srcdoc = srcdoc;

  window.addEventListener("message", onMessage);
  document.body.appendChild(frame);

  const dispose = () => {
    disposed = true;
    window.removeEventListener("message", onMessage);
    for (const dispose of registeredCommands.values()) dispose();
    for (const dispose of registeredStatuses.values()) dispose();
    registeredCommands.clear(); registeredStatuses.clear();
    frame.remove();
  };

  const broadcastEditorEvent = (event: string, payload: unknown) => {
    if (disposed || !frame.contentWindow) return;
    if (!subscribedEvents.has(event)) return;
    frame.contentWindow.postMessage({ __beagleExtensionHost: true, type: "editor-event", extensionId: extension.manifest.id, event, payload }, "*");
  };

  return { dispose, broadcastEditorEvent };
}