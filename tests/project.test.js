const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { resolve } = require("node:path");
const vm = require("node:vm");
const { getProjectFromUrl } = require("../src/popup/project");

test("builds Overleaf's source ZIP route", () => {
  assert.deepEqual(getProjectFromUrl("https://www.overleaf.com/project/abc123?foo=bar#editor"), {
    id: "abc123",
    sourceUrl: "https://www.overleaf.com/Project/abc123/download/zip"
  });
  assert.equal(getProjectFromUrl("https://overleaf.com/project/abc123/")?.id, "abc123");
});

test("rejects unrelated hosts, insecure URLs, and non-project paths", () => {
  for (const value of [
    "https://www.overleaf.com.evil.example/project/abc123",
    "http://www.overleaf.com/project/abc123",
    "https://www.overleaf.com/project",
    "https://www.overleaf.com/project/abc123/extra",
    "https://www.overleaf.com/project/abc%2F123",
    "not a URL"
  ]) {
    assert.equal(getProjectFromUrl(value), null, value);
  }
});

async function openPopup(tab, namespace = "chrome", pdfHref = null, failMarkdown = false,
  formats = ["zip", "pdf", "docx", "md", "html"]) {
  const elements = new Map();
  for (const id of ["project-name", "project-id", "status", "download-source", "download-pdf",
    "download-all", "download-projects", "bulk-actions", "archive-format", "project-archive-format", "export-docx", "export-md", "export-html", "preview-format", "preview-export"]) {
    elements.set(id, {
      textContent: "",
      disabled: true,
      listeners: {},
      classes: new Set(),
      addEventListener(event, callback) { this.listeners[event] = callback; },
      classList: {
        toggle(name, enabled) { enabled ? elements.get(id).classes.add(name) : elements.get(id).classes.delete(name); },
        contains(name) { return elements.get(id).classes.has(name); }
      }
    });
  }
  const downloads = [];
  const revokedUrls = [];
  const injections = [];
  const messages = [];
  const generatedRequests = [];
  let downloadChanged;
  let popupClosed = false;
  let context;
  const extensionApi = {
    tabs: {
      query: async () => [tab],
      sendMessage: async (id, message) => {
        if (message.type === "texport-export-v2-chunk") {
          const bytes = Buffer.from("# My Paper\n");
          return { ok: true, data: bytes.subarray(message.offset, message.offset + 32768).toString("base64") };
        }
        if (message.type === "texport-export-v2-release") return { ok: true };
        messages.push({ id, message });
        if (message.type === "texport-download-source") return { ok: true, filename: "main.tex" };
        if (message.type === "texport-export-archive") {
          return { ok: true, filename: `My Paper-backup.${message.archiveFormat}`,
            included: message.formats.length, errors: [] };
        }
        const converted = format => ({
          format, ok: true, filename: `My_Paper.${format}`,
          ...(namespace === "browser" ? { blob: structuredClone(new Blob(["# My Paper\n"])) }
            : format === "md" ? { token: "md-1", size: Buffer.byteLength("# My Paper\n") } : {})
        });
        return message.formats ? { ok: true, results: message.formats.map(converted) } : converted(message.format);
      }
    },
    scripting: {
      executeScript: async ({ func, files, args }) => {
        if (files) {
          injections.push(files);
          if (namespace === "browser") {
            const popupUrl = "moz-extension://test/src/popup/popup.html";
            for (const file of files) {
              const url = new URL(file, popupUrl);
              if (!fs.existsSync(resolve(__dirname, "..", `.${url.pathname}`))) {
                return [{ error: new Error(`Unable to load script: ${url.href}`) }];
              }
            }
          }
          return [];
        }
        if (args) { injections.push(args); return []; }
        const popupDocument = context.document;
        context.document = {
          querySelector: selector =>
            selector.startsWith("a.pdf-toolbar-btn") && pdfHref
              ? { href: pdfHref, getAttribute: () => pdfHref }
              : null
        };
        try {
          return [{ result: func() }];
        } finally {
          context.document = popupDocument;
        }
      }
    },
    downloads: {
      download: async options => {
        if (failMarkdown && options.filename?.endsWith(".md")) throw new Error("Browser blocked Markdown download");
        downloads.push(options);
        return downloads.length;
      },
      onChanged: { addListener(listener) { downloadChanged = listener; } }
    },
    runtime: namespace === "browser" ? {
      getBrowserInfo: async () => ({ name: "Firefox" }),
      sendMessage: async message => {
        generatedRequests.push(message);
        return { ok: true, id: 100 + generatedRequests.length };
      }
    } : {}
  };
  class PopupURL extends URL {
    static createObjectURL() { return `blob:markdown-${downloads.length + 1}`; }
    static revokeObjectURL(url) { revokedUrls.push(url); }
  }
  let expireStatus;
  context = vm.createContext({
    setTimeout(callback) { expireStatus = callback; return 1; },
    clearTimeout() { expireStatus = undefined; },
    URL: PopupURL,
    Blob,
    atob,
    selectedDownloadFormats: () => formats,
    formatLabels: { zip: "ZIP", pdf: "PDF", docx: "Word", md: "Markdown", html: "HTML" },
    document: { documentElement: {}, getElementById: id => elements.get(id), querySelector: () => ({}) },
    getComputedStyle: () => ({ colorScheme: "dark", getPropertyValue: () => "#202c24" }),
    window: { close() { popupClosed = true; } },
    [namespace]: extensionApi
  });
  vm.runInContext(fs.readFileSync(resolve(__dirname, "..", "src/popup/project.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(resolve(__dirname, "..", "src/popup/popup.js"), "utf8"), context);
  await new Promise(resolve => setImmediate(resolve));
  return { expireStatus: () => expireStatus(), elements, downloads, injections, messages, generatedRequests, revokedUrls,
    emitDownloadChanged: delta => downloadChanged(delta), isPopupClosed: () => popupClosed };
}

test("project names omit Overleaf tab branding but retain words in the actual title", async () => {
  for (const [title, expected] of [
    ["My Paper - Online LaTeX Editor Overleaf", "My Paper"],
    ["My Paper — Online LaTeX Editor | Overleaf", "My Paper"],
    ["My Paper - Overleaf, Online LaTeX Editor", "My Paper"],
    ["Writing with Overleaf - Overleaf", "Writing with Overleaf"],
    ["Online LaTeX Editor Overleaf", "Project abc123"]
  ]) {
    const { elements, messages } = await openPopup({ title, url: "https://www.overleaf.com/project/abc123" });
    assert.equal(elements.get("project-name").textContent, expected);
    await elements.get("download-source").listeners.click();
    assert.equal(messages[0].message.type, "texport-download-source");
  }
});

test("the popup opens converted previews in the Overleaf tab", async () => {
  for (const browser of ["chrome", "browser"]) {
    const { elements, downloads, messages, generatedRequests } = await openPopup({
      id: 44, url: "https://www.overleaf.com/project/abc123", title: "My Paper - Online LaTeX Editor Overleaf"
    }, browser);
    elements.get("preview-format").value = "html";
    await elements.get("preview-export").listeners.click();
    assert.equal(messages.length, 1);
    assert.equal(messages[0].id, 44);
    assert.equal(messages[0].message.format, "html");
    assert.equal(messages[0].message.delivery, "preview");
    assert.equal(messages[0].message.projectName, "My Paper");
    assert.equal(downloads.length, 0);
    assert.equal(generatedRequests.length, 0);
  }
});

test("Download all starts ZIP, PDF, Word, Markdown, and HTML", async () => {
  const { elements, downloads, messages, injections, emitDownloadChanged } = await openPopup({
    id: 44,
    url: "https://www.overleaf.com/project/abc123",
    title: "My Paper - Overleaf"
  }, "chrome", "https://www.overleaf.com/download/project/abc123/build/aabb-ccdd/output/output.pdf?popupDownload=true&editorId=123");
  assert.equal(elements.get("project-name").textContent, "My Paper");
  assert.equal(elements.get("download-all").disabled, false);
  await elements.get("download-all").listeners.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(downloads.map(item => item.url), [
    "https://www.overleaf.com/Project/abc123/download/zip",
    "https://www.overleaf.com/download/project/abc123/build/aabb-ccdd/output/output.pdf?popupDownload=true&editorId=123",
    "blob:markdown-3"
  ]);
  assert.deepEqual(downloads.slice(0, 2).map(item => item.filename), ["My Paper.zip", "My Paper.pdf"]);
  assert.equal(downloads[2].filename, "My_Paper.md");
  assert.equal(injections.length, 1);
  assert.deepEqual(Array.from(messages[0].message.formats), ["docx", "md", "html"]);
  assert.match(elements.get("status").textContent, /All five downloads started/);
  emitDownloadChanged({ id: 1, state: { current: "complete" } });
  emitDownloadChanged({ id: 2, state: { current: "complete" } });
  emitDownloadChanged({ id: 3, state: { current: "complete" } });
  assert.match(elements.get("status").textContent, /All five downloads started/);
});

test("the combined download requests one archive containing only the selected formats", async () => {
  for (const browser of ["chrome", "browser"]) {
    const { elements, downloads, messages, injections } = await openPopup({
      id: 44, url: "https://www.overleaf.com/project/abc123", title: "My Paper - Overleaf"
    }, browser, null, false, ["zip", "md"]);
    elements.get("project-archive-format").value = "tar.gz";
    await elements.get("download-all").listeners.click();
    assert.equal(downloads.length, 0);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].message.type, "texport-export-archive");
    assert.equal(messages[0].message.archiveFormat, "tar.gz");
    assert.deepEqual(Array.from(messages[0].message.formats), ["zip", "md"]);
    assert.ok(injections[0].includes("/src/export/project-export.js"));
    assert.match(elements.get("status").textContent, /My Paper-backup\.tar\.gz requested/);
    assert.equal(elements.get("project-archive-format").disabled, false);
  }
});

test("Download selected starts only the chosen formats", async () => {
  const { elements, downloads, messages } = await openPopup({
    id: 44,
    url: "https://www.overleaf.com/project/abc123",
    title: "My Paper - Overleaf"
  }, "chrome", null, false, ["zip", "md"]);
  await elements.get("download-all").listeners.click();
  assert.deepEqual(downloads.map(item => item.filename), ["My Paper.zip", "My_Paper.md"]);
  assert.deepEqual(Array.from(messages[0].message.formats), ["md"]);
  assert.match(elements.get("status").textContent, /2 downloads started/);
});

test("Download all still starts four formats when no compiled PDF is available", async () => {
  const { elements, downloads, messages, expireStatus } = await openPopup({
    url: "https://www.overleaf.com/project/abc123",
    title: "My Paper - Overleaf"
  });
  await elements.get("download-all").listeners.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(downloads.length, 2);
  assert.equal(downloads[0].url, "https://www.overleaf.com/Project/abc123/download/zip");
  assert.equal(downloads[1].filename, "My_Paper.md");
  assert.equal(messages.length, 1);
  assert.match(elements.get("status").textContent, /4 of 5 downloads started/);
  assert.match(elements.get("status").textContent, /PDF unavailable/);
  expireStatus();
  assert.equal(elements.get("status").textContent, "");
  assert.equal(elements.get("status").classes.has("error"), false);
});

test("Firefox Download all starts generated files through the background page", async () => {
  const { elements, downloads, messages, generatedRequests } = await openPopup({
    id: 44,
    url: "https://www.overleaf.com/project/abc123",
    title: "My Paper - Overleaf",
    cookieStoreId: "firefox-container-2"
  }, "browser", "https://www.overleaf.com/download/project/abc123/build/aabb/output/output.pdf?popupDownload=true");
  await elements.get("download-all").listeners.click();
  assert.equal(downloads.length, 2);
  assert.equal(messages[0].message.delivery, "background");
  assert.deepEqual(generatedRequests.map(item => item.format), ["docx", "md", "html"]);
  assert.ok(generatedRequests.every(item => item.blob instanceof Blob && item.filename.startsWith("My_Paper.")));
  assert.match(elements.get("status").textContent, /All five downloads started/);
});

test("Firefox sends each individual export to the background as a Blob", async () => {
  const { elements, downloads, messages, generatedRequests } = await openPopup({
    id: 44,
    url: "https://www.overleaf.com/project/abc123",
    title: "My Paper - Overleaf",
    incognito: true
  }, "browser");
  for (const format of ["docx", "md", "html"]) {
    await elements.get(`export-${format}`).listeners.click();
    assert.match(elements.get("status").textContent, /download started/);
  }
  assert.deepEqual(messages.map(item => item.message.format), ["docx", "md", "html"]);
  assert.ok(messages.every(item => item.message.delivery === "background"));
  assert.deepEqual(generatedRequests.map(item => item.filename), ["My_Paper.docx", "My_Paper.md", "My_Paper.html"]);
  assert.ok(generatedRequests.every(item => item.blob instanceof Blob && item.incognito));
  assert.equal(downloads.length, 0);
});

test("cached PDFs use the exact native toolbar URL", async () => {
  const cachedUrl = "https://compiles.overleafusercontent.com/cached/12345?token=abc";
  const { elements, downloads } = await openPopup({
    url: "https://www.overleaf.com/project/abc123",
    title: "My Paper - Overleaf"
  }, "chrome", cachedUrl);
  await elements.get("download-pdf").listeners.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(downloads[0].url, cachedUrl);
  assert.equal(downloads[0].filename, "My Paper.pdf");
});

test("PDF downloads accept the active project's zoned route and reject unrelated routes", async () => {
  const tab = { url: "https://www.overleaf.com/project/abc123", title: "My Paper - Overleaf" };
  const zoned = "https://compiles.overleafusercontent.com/zone/a/project/abc123/user/u/build/b/output/output.pdf";
  for (const [url, allowed] of [
    [zoned, true],
    [zoned.replace("abc123", "other"), false],
    ["https://www.overleaf.com/download/project/abc123/output/output.pdf", true],
    ["https://www.overleaf.com/download/project/abc123/output/output.log", false],
    ["https://compiles.overleafusercontent.com/unrelated", false]
  ]) {
    const { elements, downloads } = await openPopup(tab, "chrome", url);
    await elements.get("download-pdf").listeners.click();
    assert.equal(downloads[0]?.url, allowed ? url : undefined);
  }
});

test("popup disables downloads outside an Overleaf project", async () => {
  const { elements, downloads } = await openPopup({ url: "https://example.com/", title: "Example" });
  assert.equal(elements.get("download-source").disabled, true);
  assert.equal(elements.get("download-pdf").disabled, true);
  assert.equal(elements.get("download-all").disabled, true);
  assert.equal(elements.get("export-docx").disabled, true);
  assert.equal(downloads.length, 0);
});

test("export choices appear above Download all", () => {
  const html = fs.readFileSync(resolve(__dirname, "..", "src/popup/popup.html"), "utf8");
  const all = html.indexOf('id="download-all"');
  for (const id of ["export-docx", "export-md", "export-html", "preview-format", "preview-export"]) {
    assert.ok(html.indexOf(`id="${id}"`) < all, id);
  }
});

test("converted exports run in the authenticated project tab", async () => {
  const { elements, injections, messages, downloads, revokedUrls, emitDownloadChanged } = await openPopup({
    id: 44,
    url: "https://www.overleaf.com/project/abc123",
    title: "My Paper - Overleaf"
  });
  for (const format of ["docx", "md", "html"]) {
    await elements.get(`export-${format}`).listeners.click();
  }
  assert.equal(injections.length, 3);
  assert.deepEqual(Array.from(injections[0]), ["/src/export/conversion-core.js", "/src/export/export-formats.js", "/src/export/convert-page.js"]);
  assert.deepEqual(messages.map(item => item.message.format), ["docx", "md", "html"]);
  assert.ok(messages.every(item => item.id === 44 && item.message.projectName === "My Paper"));
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0].filename, "My_Paper.md");
  emitDownloadChanged({ id: 1, state: { current: "complete" } });
  assert.deepEqual(revokedUrls, [downloads[0].url]);
});

test("Markdown download errors are shown instead of reporting success", async () => {
  const { elements, downloads } = await openPopup({
    id: 44,
    url: "https://www.overleaf.com/project/abc123",
    title: "My Paper - Overleaf"
  }, "chrome", null, true);
  await elements.get("export-md").listeners.click();
  assert.equal(downloads.length, 0);
  assert.match(elements.get("status").textContent, /Browser blocked Markdown download/);
  assert.equal(elements.get("status").classes.has("error"), true);
});

test("Firefox uses the browser API and the active container session", async () => {
  const { elements, downloads } = await openPopup({
    url: "https://www.overleaf.com/project/abc123",
    title: "My Paper - Overleaf",
    cookieStoreId: "firefox-container-2",
    incognito: false
  }, "browser", "https://www.overleaf.com/download/project/abc123/output/output.pdf");
  await elements.get("download-pdf").listeners.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(downloads[0].cookieStoreId, "firefox-container-2");
  assert.equal(downloads[0].incognito, undefined);
});

test("Firefox private tabs request a private download", async () => {
  const { elements, downloads } = await openPopup({
    url: "https://www.overleaf.com/project/abc123",
    title: "My Paper - Overleaf",
    cookieStoreId: "firefox-private",
    incognito: true
  }, "browser", "https://www.overleaf.com/download/project/abc123/build/aabb-ccdd/output/output.pdf?popupDownload=true");
  await elements.get("download-pdf").listeners.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(downloads[0].incognito, true);
  assert.equal(downloads[0].cookieStoreId, undefined);
});

test("manifest includes Firefox signing and session permissions", () => {
  const manifest = JSON.parse(fs.readFileSync(resolve(__dirname, "..", "manifest.json"), "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.permissions.includes("cookies"));
  assert.ok(manifest.permissions.includes("scripting"));
  assert.ok(manifest.browser_specific_settings.gecko.id);
  assert.equal(manifest.browser_specific_settings.gecko.strict_min_version, "121.0");
  assert.deepEqual(manifest.background.scripts, ["src/background/background.js"]);
  assert.equal(manifest.background.service_worker, "src/background/background.js");
  assert.deepEqual(manifest.browser_specific_settings.gecko.data_collection_permissions.required, ["none"]);
});

test("Firefox project list opens the bulk exporter without a selected project", async () => {
  const { elements, injections, isPopupClosed } = await openPopup({
    id: 44, url: "https://www.overleaf.com/project"
  }, "browser");
  const button = elements.get("download-projects");
  assert.equal(elements.get("bulk-actions").hidden, false);
  assert.equal(button.disabled, false);
  assert.equal(elements.get("download-all").disabled, true);
  elements.get("archive-format").value = "tar.gz";
  await button.listeners.click();
  assert.deepEqual(Array.from(injections[0]), [
    "/src/export/conversion-core.js", "/src/export/export-formats.js",
    "/src/export/project-archive.js", "/src/export/project-export.js", "/src/export/bulk-export.js"
  ]);
  assert.equal(injections[1][0], "tar.gz");
  assert.equal(injections[1][1].scheme, "dark");
  assert.equal(injections[1][1].palette["--surface"], "#202c24");
  assert.equal(isPopupClosed(), true);
});

test("manifest entry points and popup assets exist", () => {
  const root = resolve(__dirname, "..");
  const manifest = JSON.parse(fs.readFileSync(resolve(root, "manifest.json"), "utf8"));
  const popup = resolve(root, manifest.action.default_popup);
  const manifestAssets = [
    ...manifest.background.scripts,
    manifest.background.service_worker,
    ...Object.values(manifest.icons),
    ...Object.values(manifest.action.default_icon)
  ];
  for (const asset of manifestAssets) {
    assert.ok(fs.statSync(resolve(root, asset)).isFile());
  }
  const html = fs.readFileSync(popup, "utf8");
  for (const [, asset] of html.matchAll(/<(?:script|link|img)\b[^>]*\b(?:src|href)="([^"]+)"/g)) {
    assert.ok(fs.statSync(resolve(popup, "..", asset)).isFile());
  }
});

test("PDF download rejects a toolbar URL outside the allowed origins", async () => {
  const { elements, downloads } = await openPopup({
    id: 44, url: "https://www.overleaf.com/project/abc123"
  }, "chrome", "https://example.com/output.pdf");
  elements.get("download-pdf").listeners.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(downloads.length, 0);
  assert.equal(elements.get("status").classes.has("error"), true);
});
