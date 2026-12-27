import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import tailwindcss from "@tailwindcss/vite";
import { build } from "vite";

export const sandboxUrl = "http://sandbox.test/";
export const noCspUrl = `${sandboxUrl}no-csp`;
export const exploreUrl = `${sandboxUrl}explore`;

export const buildSandbox = async (runtime = true) => {
  // From wealthfolio/wealthfolio apps/frontend/addon-sandbox.html (v3.11.0), with the hash of
  // Wealthfolio's bootstrap script replaced by the hash of this harness.
  const csp = (hash) =>
    `default-src 'none'; script-src 'sha256-${hash}' 'wasm-unsafe-eval' blob:; style-src 'unsafe-inline' blob:; ` +
    "img-src data: blob:; font-src data: blob:; media-src data: blob:; connect-src 'none'; object-src 'none'; " +
    "base-uri 'none'; form-action 'none'";

  const [bundle] = await build({
    configFile: false,
    logLevel: "silent",
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: {
      write: false,
      minify: false,
      lib: { entry: "tests/browser/harness.ts", formats: ["iife"], name: "harness" },
    },
  });
  const script = bundle.output[0].code.replace(/<\/script/gi, "<\\/script");
  const hash = createHash("sha256").update(script).digest("base64");
  // The frame gets none of Wealthfolio's CSS but Tailwind's sr-only rule for status regions, as Wealthfolio
  // has it. Without it, the Review screen's status paragraph takes up a line above the controls, and
  // announce() sets a 60 ms timer to refill it. In WebKit, the refill moved a pressed button down before
  // its release, so the click missed (#252). Other sr-only spans stay inline: positioned, they would be blocks,
  // and Playwright would put a space before them in accessible names.
  const statusCss = "[role=status].sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border-width:0}";
  const srcdoc = (head) => `<!doctype html>${head}<style>${statusCss}</style><script>${script}</script>`;
  const { output } = await build({
    configFile: false,
    logLevel: "silent",
    plugins: [tailwindcss()],
    build: { write: false, rollupOptions: { input: "tests/browser/wealthfolio.css" } },
  });
  const wealthfolioCss = output.find((file) => file.fileName.endsWith(".css")).source;

  const paths = [];
  if (runtime) {
    const manifest = JSON.parse(await readFile("assets/runtime/files.json", "utf8"));
    paths.push(...["files.json", ...manifest.files, ...manifest.wasmParts, ...manifest.wheels].map((name) => `assets/runtime/${name}`));
  }
  // The meta charset matters: Playwright's WebKit reads a routed page as windows-1252 despite the
  // header, which would garble the harness's non-ASCII text and so break its CSP hash. Still so in
  // Playwright 1.64.1 (microsoft/playwright#43649).
  // With `stubbed`, parsed statements by the text of the "PDF" that stands for each, the page sends
  // those instead, for the harness's stubbed page (#388). With `fuzz`, it sends the packaged files
  // alone, for the parser fuzz's page (#402). `explore` mounts the fake host without parser preflight.
  const page = (doc, stubbed, fuzz, explore = false) => `<!doctype html><meta charset="utf-8"><iframe sandbox="allow-scripts"></iframe><script>
const paths = ${JSON.stringify(paths)};
const stubbed = ${JSON.stringify(stubbed ?? null).replace(/<\//g, "<\\/")};
const fuzz = ${Boolean(fuzz)};
const explore = ${Boolean(explore)};
const frame = document.querySelector("iframe");
addEventListener("message", async ({ data }) => {
  if (data.ready && stubbed) {
    frame.contentWindow.postMessage({ stubbed }, "*");
  } else if (data.ready) {
    const files = {};
    for (const path of paths) files[path] = await (await fetch("/" + path)).blob();
    if (fuzz) return frame.contentWindow.postMessage({ files, fuzz }, "*");
    if (explore) return frame.contentWindow.postMessage({ files, explore }, "*");
    const pdf = await (await fetch("/tests/fixtures/made-up-cas.pdf")).blob();
    frame.contentWindow.postMessage({ files, pdf, password: "ABCDE1234F" }, "*");
  } else if (data.result) {
    window.result = data.result;
  }
});
frame.srcdoc = ${JSON.stringify(doc).replace(/<\//g, "<\\/")};
</script>`;
  const pages = {
    "": page(srcdoc(`<meta http-equiv="Content-Security-Policy" content="${csp(hash)}">`)),
    "no-csp": page(srcdoc("")),
    explore: page(srcdoc(`<meta http-equiv="Content-Security-Policy" content="${csp(hash)}">`), null, false, true),
  };
  const routeSandbox = (tab) => tab.route(`${sandboxUrl}**`, async (route) => {
    const path = new URL(route.request().url()).pathname.slice(1);
    if (Object.hasOwn(pages, path)) return route.fulfill({ contentType: "text/html; charset=utf-8", body: pages[path] });
    return route.fulfill({ body: await readFile(path) });
  });
  return { pages, page, srcdoc, csp, hash, wealthfolioCss, routeSandbox };
};
