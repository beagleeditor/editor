// Wrap Text — hard-wrap (or unwrap) the selected paragraph or whole document.
export function activate(api) {
  const disposables = [];
  const register = (command) => disposables.push(api.registerCommand(command));

  // Greedy word wrap at `width` columns, preserving blank-line paragraph breaks
  // and any lines shorter than the width (e.g. list items, headings).
  function wrap(width, text) {
    return text.split("\n").map((paragraph) => {
      if (paragraph.trim().length === 0) return "";
      // Don't re-wrap lines that already fit and aren't soft-wrapped.
      const words = paragraph.split(/\s+/).filter(Boolean);
      if (words.length === 0) return paragraph;
      const isHeadingOrList = /^(#{1,6}\s+|[-*+]\s+|\d+\.\s+|[>|]|\s+)/.test(paragraph);
      if (isHeadingOrList && paragraph.length <= width + 20) return paragraph;
      const lines = [];
      let line = words[0];
      for (let i = 1; i < words.length; i++) {
        const word = words[i];
        if ((line + " " + word).length > width) {
          lines.push(line);
          line = word;
        } else {
          line += " " + word;
        }
      }
      lines.push(line);
      return lines.join("\n");
    }).join("\n");
  }

  // Join soft-wrapped lines back into single lines, heuristically.
  function unwrap(text) {
    return text.split("\n").reduce((acc, line) => {
      if (line.trim().length === 0) { acc.push(line); return acc; }
      if (acc.length === 0) { acc.push(line); return acc; }
      const prev = acc[acc.length - 1];
      // Joining is risky mid-list/heading; keep those on their own line.
      if (/^(#{1,6}\s+|[-*+]\s+|\d+\.\s+|[>|]|\s+)/.test(line)) { acc.push(line); return acc; }
      acc[acc.length - 1] = prev + " " + line;
      return acc;
    }, []);
  }

  function apply(title, transform) {
    return async () => {
      const selection = await api.getEditorSelection();
      const hasSelection = selection && !(selection.startRow === selection.endRow && selection.endColumn === selection.startColumn);
      if (hasSelection) {
        const out = transform(selection.text);
        if (out === selection.text) return;
        api.replaceEditorSelection(out);
        api.showMessage(`${title} applied to selection.`);
        return;
      }
      const document = await api.getActiveDocument();
      if (!document) { api.showMessage("Open a document first."); return; }
      const out = transform(document.content);
      if (out === document.content) return;
      api.updateActiveDocument(out);
      api.showMessage(`${title} applied to the whole document.`);
    };
  }

  const WIDTH = 80;
  register({ id: "wrap-text.wrap", title: "Text: Wrap at 80 Columns", run: apply("Wrap", (t) => wrap(WIDTH, t)) });
  register({ id: "wrap-text.unwrap", title: "Text: Unwrap Lines", run: apply("Unwrap", unwrap) });

  return () => { for (const dispose of disposables) dispose(); };
}