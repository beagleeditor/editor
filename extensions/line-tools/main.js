// Line Tools — line-oriented editing utilities for the active selection.
export function activate(api) {
  const disposables = [];
  const register = (command) => disposables.push(api.registerCommand(command));

  // Convert the current selection into a full-line range [startLine..endLine].
  // Also returns the text of those lines by reading the active document.
  async function lineTarget() {
    const document = await api.getActiveDocument();
    const selection = await api.getEditorSelection();
    if (!document) return null;
    if (!selection) return null;
    const lines = document.content.split("\n");
    let start = selection.startRow;
    let end = selection.endRow;
    // Extend to full lines when the selection spans multiple lines.
    if (selection.startRow === selection.endRow) {
      // Single line: operate on that whole line.
      start = selection.startRow;
      end = selection.startRow;
    } else {
      // Multi-line selection: operate on all fully-included lines.
      if (selection.endColumn === 1) end = selection.endRow - 1;
    }
    start = Math.max(1, start);
    end = Math.min(lines.length, Math.max(start, end));
    const text = lines.slice(start - 1, end).join("\n");
    return { document, lines, start, end, text };
  }

  // Replace the full-line range with the transformed lines.
  async function replaceLines(title, { lines, start, end, text }, transform) {
    const after = transform(text.split("\n"));
    const newText = Array.isArray(after) ? after.join("\n") : String(after);
    if (newText === text) return;
    const endLineLen = endLineLength(lines, end);
    api.editDocument([{
      range: {
        startLineNumber: start,
        startColumn: 1,
        endLineNumber: end,
        endColumn: endLineLen + 1,
      },
      text: newText,
      forceMoveMarkers: true,
    }]);
    api.showMessage(`${title}: updated ${end - start + 1} line${end !== start ? "s" : ""}.`);
  }

  function endLineLength(lines, lineNumber) {
    const raw = lines[lineNumber - 1] ?? "";
    return raw.endsWith("\r") ? raw.length - 1 : raw.length;
  }

  register({
    id: "line-tools.duplicate",
    title: "Lines: Duplicate Line",
    run: async () => {
      const target = await lineTarget();
      if (!target) { api.showMessage("Select lines first."); return; }
      await replaceLines("Duplicate", target, (lines) => [...lines, ...lines]);
    },
  });

  register({
    id: "line-tools.sort",
    title: "Lines: Sort Ascending",
    run: async () => {
      const target = await lineTarget();
      if (!target) { api.showMessage("Select lines first."); return; }
      await replaceLines("Sort", target, (lines) => [...lines].sort((a, b) => a.localeCompare(b)));
    },
  });

  register({
    id: "line-tools.sort-reverse",
    title: "Lines: Sort Descending",
    run: async () => {
      const target = await lineTarget();
      if (!target) { api.showMessage("Select lines first."); return; }
      await replaceLines("Sort descending", target, (lines) => [...lines].sort((a, b) => b.localeCompare(a)));
    },
  });

  register({
    id: "line-tools.dedupe",
    title: "Lines: Remove Duplicate, Keep Order",
    run: async () => {
      const target = await lineTarget();
      if (!target) { api.showMessage("Select lines first."); return; }
      await replaceLines("Dedupe", target, (lines) => [...new Set(lines)]);
    },
  });

  register({
    id: "line-tools.remove-empty",
    title: "Lines: Remove Empty Lines",
    run: async () => {
      const target = await lineTarget();
      if (!target) { api.showMessage("Select lines first."); return; }
      await replaceLines("Remove empty", target, (lines) => lines.filter((l) => l.trim().length > 0));
    },
  });

  register({
    id: "line-tools.strip-trailing",
    title: "Lines: Strip Trailing Whitespace",
    run: async () => {
      const target = await lineTarget();
      if (!target) { api.showMessage("Select lines first."); return; }
      await replaceLines("Strip trailing", target, (lines) => lines.map((l) => l.replace(/\s+$/g, "")));
    },
  });

  return () => { for (const dispose of disposables) dispose(); };
}