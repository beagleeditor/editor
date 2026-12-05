// Text Transform — case utilities for the active selection.
// Self-contained; the sandbox loads this file directly, so no relative imports.
export function activate(api) {
  const disposables = [];

  const register = (command) => {
    const dispose = api.registerCommand(command);
    disposables.push(dispose);
  };

  function titleCase(text) {
    return text.replace(/\w[\w'-]*/g, (word) => {
      const lower = word.toLowerCase();
      if (word === word.toUpperCase() && word.length > 1) return word; // e.g. "HTTP", "API"
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    });
  }

  function toggleCase(text) {
    let out = "";
    for (const ch of text) {
      const u = ch.toUpperCase();
      out += ch === u ? ch.toLowerCase() : u;
    }
    return out;
  }

  function applyTransform(title, transform) {
    return async () => {
      const selection = await api.getEditorSelection();
      if (!selection || selection.startRow === selection.endRow && selection.endColumn === selection.startColumn) {
        // No text selected — fall back to the whole document.
        const document = await api.getActiveDocument();
        if (!document) {
          api.showMessage("Open a document before transforming text.");
          return;
        }
        const transformed = transform(document.content);
        if (transformed === document.content) return;
        api.updateActiveDocument(transformed);
        api.showMessage(`${title}: transformed the whole document.`);
        return;
      }
      const transformed = transform(selection.text);
      if (transformed === selection.text) return;
      api.replaceEditorSelection(transformed);
      api.showMessage(`${title} applied.`);
    };
  }

  register({ id: "text-transform.uppercase", title: "Transform: Uppercase", run: applyTransform("Uppercase", (t) => t.toUpperCase()) });
  register({ id: "text-transform.lowercase", title: "Transform: Lowercase", run: applyTransform("Lowercase", (t) => t.toLowerCase()) });
  register({ id: "text-transform.titlecase", title: "Transform: Title Case", run: applyTransform("Title case", titleCase) });
  register({ id: "text-transform.togglecase", title: "Transform: Toggle Case", run: applyTransform("Toggle case", toggleCase) });

  return () => {
    for (const dispose of disposables) dispose();
  };
}