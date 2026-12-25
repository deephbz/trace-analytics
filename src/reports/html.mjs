// Self-contained HTML: a study's page with Paper Mono inlined as a data URL (fonts/,
// SIL OFL 1.1) and, for a written report, its data embedded at a /*NAME*/null marker.

import { readFile } from "node:fs/promises";

const FONT = new URL("./fonts/PaperMono-wght.woff2", import.meta.url);

const embed = (x) => JSON.stringify(x).replace(/</g, "\\u003c");

/** A module's text as a statement that declares only what the module exports. */
function scoped(module) {
  const names = [...module.matchAll(/^export (?:function|const) (\w+)/gm)].map((m) => m[1]).join(", ");
  return `const { ${names} } = (() => {\n${module.replace(/^export /gm, "")}\nreturn { ${names} };\n})();`;
}

/**
 * page: URL of the page. data: { MARKER: value } replaces each /*MARKER*\/null.
 * presentation: a module without imports of its own whose text takes the page's /*PRESENTATION*\/ place.
 */
export async function renderPage(page, data = {}, presentation) {
  const [html, font, module] = await Promise.all([readFile(page, "utf8"), readFile(FONT), presentation ? readFile(presentation, "utf8") : ""]);
  let out = html.replace("/*FONT*/", `data:font/woff2;base64,${font.toString("base64")}`);
  if (presentation) out = out.replace("/*PRESENTATION*/", () => scoped(module));
  for (const [k, v] of Object.entries(data)) out = out.replace(`/*${k}*/null`, () => embed(v));
  return out;
}
