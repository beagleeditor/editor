// Behavioral tests for the built-in text/format plugins distributed under
// `extensions/`. Each plugin is loaded as a data: URL (the same transport the
// extension sandbox uses) and run against a mocked `api` that records calls up
// to the host boundary. The host-side sandbox bridge is covered separately by
// the app's type-check (the mocked boundary methods mirror those signatures).
import { describe, expect, test } from "bun:test";

type Cmd = { id: string; title: string; run: () => Promise<void> };
type Selection = { startRow: number; startColumn: number; endRow: number; endColumn: number; text?: string };
type Call = [string, unknown?];

function makeModel(initial: string) {
  let content = initial;
  let selection: Selection | null = null;
  let log: Call[] = [];
  const api = {
    getActiveDocument: async () => ({ id: "doc", name: "doc", path: null, language: "plaintext", content, dirty: true }),
    getEditorSelection: async () => selection,
    getOpenDocuments: async () => [],
    getWorkspaceDirectory: async () => null,
    searchWorkspace: async () => [],
    getEditorPosition: async () => null,
    getEditorLanguage: async () => "plaintext",
    setEditorLanguage: () => {},
    getEditorLineCount: async () => content.split("\n").length,
    getEditorLineContent: async (n: number) => (content.split("\n")[n - 1] ?? null),
    replaceEditorSelection: async (text: string) => { log.push(["replaceEditorSelection", text]); return true; },
    insertTextAtCursor: async () => {},
    setEditorPosition: () => {},
    updateActiveDocument: async (text: string) => { log.push(["updateActiveDocument", text]); content = text; return true; },
    editDocument: async (edits: unknown[]) => { log.push(["editDocument", edits]); return true; },
    registerCommand: (cmd: Cmd) => ({ ...cmd, _run: async () => cmd.run() }),
    registerStatusBarItem: () => () => {},
    showMessage: (m: string) => log.push(["showMessage", m]),
    setEditorDecorations: () => () => {},
    onDidChangeActiveDocument: () => () => {},
  } as any;
  return {
    api,
    run: async (cmd: Cmd) => { log = []; await (cmd as any)._run(); },
    setSelection: (s: Selection | null) => { selection = s; },
    clear: () => { log = []; },
    get log() { return log; },
    get content() { return content; },
  };
}

async function loadPlugin(id: string) {
  const source = await Bun.file(`extensions/${id}/main.js`).text();
  const url = "data:text/javascript;base64," + Buffer.from(source).toString("base64");
  return await import(url);
}

describe("text-transform plugin", () => {
  test("transforms the selected text via replaceEditorSelection", async () => {
    const mod = await loadPlugin("text-transform");
    const m = makeModel("hello World");
    const cmds: Cmd[] = [];
    mod.activate({ ...m.api, registerCommand: (c: Cmd) => { cmds.push({ ...c, _run: async () => c.run() }); return () => {}; } });

    m.setSelection({ startRow: 1, startColumn: 1, endRow: 1, endColumn: 6, text: "hello" });
    await m.run(cmds.find((c) => c.id === "text-transform.uppercase")!);
    expect(m.log).toContainEqual(["replaceEditorSelection", "HELLO"]);

    m.setSelection({ startRow: 1, startColumn: 1, endRow: 2, endColumn: 1, text: "the quick brown fox" });
    await m.run(cmds.find((c) => c.id === "text-transform.titlecase")!);
    expect(m.log).toContainEqual(["replaceEditorSelection", "The Quick Brown Fox"]);

    // Acronyms are intentionally preserved.
    m.setSelection({ startRow: 1, startColumn: 1, endRow: 2, endColumn: 1, text: "the HTTP server" });
    await m.run(cmds.find((c) => c.id === "text-transform.titlecase")!);
    expect(m.log).toContainEqual(["replaceEditorSelection", "The HTTP Server"]);
  });

  test("falls back to the whole document when nothing is selected", async () => {
    const mod = await loadPlugin("text-transform");
    const m = makeModel("hello World");
    const cmds: Cmd[] = [];
    mod.activate({ ...m.api, registerCommand: (c: Cmd) => { cmds.push({ ...c, _run: async () => c.run() }); return () => {}; } });

    m.setSelection(null);
    await m.run(cmds.find((c) => c.id === "text-transform.uppercase")!);
    expect(m.log).toContainEqual(["updateActiveDocument", "HELLO WORLD"]);
  });
});

describe("line-tools plugin", () => {
  async function setup(content: string, sel: Selection) {
    const mod = await loadPlugin("line-tools");
    const m = makeModel(content);
    const cmds: Cmd[] = [];
    mod.activate({ ...m.api, registerCommand: (c: Cmd) => { cmds.push({ ...c, _run: async () => c.run() }); return () => {}; } });
    m.setSelection(sel);
    return { m, cmds };
  }

  test("sorts the selected lines", async () => {
    const { m, cmds } = await setup("b\na\nc\n", { startRow: 1, startColumn: 1, endRow: 3, endColumn: 3 });
    await m.run(cmds.find((c) => c.id === "line-tools.sort")!);
    const edit = m.log.find(([op]) => op === "editDocument");
    expect((edit![1] as { text: string }[])[0].text).toBe("a\nb\nc");
  });

  test("edits nothing when lines are already sorted", async () => {
    const { m, cmds } = await setup("a\nb\nc\n", { startRow: 1, startColumn: 1, endRow: 3, endColumn: 3 });
    await m.run(cmds.find((c) => c.id === "line-tools.sort")!);
    expect(m.log.some(([op]) => op === "editDocument")).toBe(false);
  });

  test("dedupes adjacent lines within the selection", async () => {
    const { m, cmds } = await setup("x\nx\ny\n", { startRow: 1, startColumn: 1, endRow: 3, endColumn: 1 });
    await m.run(cmds.find((c) => c.id === "line-tools.dedupe")!);
    const edit = m.log.find(([op]) => op === "editDocument");
    expect((edit![1] as { text: string }[])[0].text).toBe("x");
  });

  test("strips trailing whitespace", async () => {
    const { m, cmds } = await setup("a  \nb\t\nc\n", { startRow: 1, startColumn: 1, endRow: 3, endColumn: 3 });
    await m.run(cmds.find((c) => c.id === "line-tools.strip-trailing")!);
    const edit = m.log.find(([op]) => op === "editDocument");
    expect((edit![1] as { text: string }[])[0].text).toBe("a\nb\nc");
  });
});

describe("wrap-text plugin", () => {
  test("hard-wraps the document to at most 80 columns", async () => {
    const mod = await loadPlugin("wrap-text");
    const m = makeModel("The quick brown fox jumps over the lazy dog. ".repeat(3).trim());
    const cmds: Cmd[] = [];
    mod.activate({ ...m.api, registerCommand: (c: Cmd) => { cmds.push({ ...c, _run: async () => c.run() }); return () => {}; } });
    m.setSelection(null);
    await m.run(cmds.find((c) => c.id === "wrap-text.wrap")!);
    const update = m.log.find(([op]) => op === "updateActiveDocument");
    const wrapped = (update![1] as string) ?? "";
    const maxLen = Math.max(...wrapped.split("\n").map((l) => l.length));
    expect(wrapped.length).toBeGreaterThan(0);
    expect(maxLen).toBeLessThanOrEqual(80);
  });
});