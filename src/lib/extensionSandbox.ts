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
  // Editor capability. The host reads the active document and applies edits.
  onGetActiveDocument(): DocumentSnapshot | null;
  onEditDocument(edits: EditorEdit[]): boolean;
  onUpdateDocument(content: string): boolean;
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
): () => void {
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
      // Editor capability (new): read the active document and apply edits.
      //
      activeDocument() {
        if (!grantedPermissions.has('editor')) throw new Error('Permission denied: editor. Enable the editor capability in Extensions settings.');
        return callHost('get-active-document', {}, 10000);
      },
      editDocument(edits) {
        if (!grantedPermissions.has('editor')) throw new Error('Permission denied: editor. Enable the editor capability in Extensions settings.');
        if (!Array.isArray(edits)) throw new TypeError('editDocument: expected an array of edits.');
        return callHost('edit-document', { edits }, 10000);
      },
      updateDocument(content) {
        if (!grantedPermissions.has('editor')) throw new Error('Permission denied: editor. Enable the editor capability in Extensions settings.');
        if (typeof content !== 'string') throw new TypeError('updateDocument: expected a string.');
        return callHost('update-document', { content }, 10000);
      },
      //
      // Host environment bridge (new): read a variable declared in the manifest
      // `env` allow-list. No other environment data is exposed to the sandbox.
      //
      env(name) {
        if (typeof name !== 'string' || !name.trim()) throw new TypeError('env: a variable name is required.');
        const allowed = Array.isArray(extension.env) ? extension.env : [];
        if (!allowed.includes(name)) throw new Error('env: "' + name + '" is not declared in the manifest "env" allow-list.');
        return Object.prototype.hasOwnProperty.call(env, name) ? env[name] : undefined;
      },
    });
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

  const registeredCommands = new Map<string, () => void>();
  const registeredStatuses = new Map<string, () => void>();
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
    } else if (data.type === "edit-document") {
      if (!(extension.permissions ?? []).includes("editor")) return;
      const replyId = readReplyId(data);
      if (replyId === null) return;
      void handlerWithReply(replyId, Promise.resolve(callbacks.onEditDocument(Array.isArray(data.edits) ? data.edits : [])));
    } else if (data.type === "update-document") {
      if (!(extension.permissions ?? []).includes("editor")) return;
      const replyId = readReplyId(data);
      if (replyId === null) return;
      void handlerWithReply(replyId, Promise.resolve(callbacks.onUpdateDocument(typeof data.content === "string" ? data.content : "")));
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

  return () => {
    disposed = true;
    window.removeEventListener("message", onMessage);
    for (const dispose of registeredCommands.values()) dispose();
    for (const dispose of registeredStatuses.values()) dispose();
    registeredCommands.clear(); registeredStatuses.clear();
    frame.remove();
  };
}