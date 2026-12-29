// The viewers, by id. Each one is a module with:
//   id
//   load(file, env, previous)  -> Promise<state>   read the file; throw to show an error.
//                              previous: the state before the file changed on disk, to keep Raw, zoom…
//   start?(state, env, cx)     after load: background work (cx.spawn), e.g. more PDF pages
//   toolbar?(state, env)       -> element           controls in the header, right side
//   render(state, env)         -> element           the body; fills the rest of the pane
//   release?(state)            the preview closed or moved to another file
// env: { file, on, anchor (a #heading a link asked for), size: { width, height } of the body,
//        navigate(file, cx, anchor?) }.
// A new viewer: add it here and map its extensions in ../kinds.js.
// Cache modules through import(), never the state returned by viewer.load().
const loaders = {
  code: () => import("./code.js"),
  database: () => import("./database.js"),
  image: () => import("./image.js"),
  json: () => import("./json.js"),
  markdown: () => import("./markdown.js"),
  mermaid: () => import("./mermaid.js"),
  pdf: () => import("./pdf.js"),
  table: () => import("./table.js"),
};

export async function loadViewer(kind) {
  return (await loaders[kind]()).default;
}
