// Source of public/vendor/editor.js. Rebuild with: npm run build:editor
import { basicSetup, EditorView } from "codemirror";
import { EditorState } from "@codemirror/state";
import { keymap } from "@codemirror/view";
import { indentWithTab } from "@codemirror/commands";
import { StreamLanguage, indentUnit } from "@codemirror/language";
import { json } from "@codemirror/lang-json";
import { yaml } from "@codemirror/lang-yaml";
import { properties } from "@codemirror/legacy-modes/mode/properties";
import { oneDark } from "@codemirror/theme-one-dark";

function languageFor(filename) {
  if (/\.ya?ml$/i.test(filename)) return [yaml(), indentUnit.of("  ")];
  if (/\.(json|mcmeta)$/i.test(filename)) return json();
  if (/\.(properties|toml|conf|cfg|ini|env)$/i.test(filename)) return StreamLanguage.define(properties);
  return [];
}

window.PanelEditor = {
  create(parent, { content, filename, readOnly, onChange, onSave }) {
    // Keep Windows line endings if the file already uses them.
    const eol = content.includes("\r\n") ? "\r\n" : "\n";
    const isLight = window.matchMedia("(prefers-color-scheme: light)").matches;
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: content,
        extensions: [
          keymap.of([{ key: "Mod-s", preventDefault: true, run: () => (onSave(), true) }, indentWithTab]),
          basicSetup,
          languageFor(filename),
          isLight ? [] : oneDark,
          EditorState.readOnly.of(Boolean(readOnly)),
          EditorView.updateListener.of((u) => u.docChanged && onChange()),
        ],
      }),
    });
    view.focus();
    return {
      getValue: () => view.state.sliceDoc().replace(/\n/g, eol),
      goToLine(number) {
        const line = view.state.doc.line(Math.min(Math.max(1, number), view.state.doc.lines));
        view.dispatch({ selection: { anchor: line.from }, scrollIntoView: true });
        view.focus();
      },
      destroy: () => view.destroy(),
    };
  },
};
