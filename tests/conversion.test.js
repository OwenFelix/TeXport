const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { resolve } = require("node:path");
const vm = require("node:vm");
const { gunzipSync } = require("node:zlib");
const core = require("../src/export/conversion-core");
const formats = require("../src/export/export-formats");

const source = {
  "main.tex": String.raw`\documentclass{article}
\begin{document}
\section{Introduction}
Hello \textbf{world} and \emph{friends}.

\input{sections/notes}
\begin{itemize}
\item First
\item Second
\end{itemize}
\end{document}`,
  "sections/notes.tex": "A note with a link: \\href{https://example.com}{Example}.\n"
};

test("reads source ZIP, follows input files, and converts common formatting", async () => {
  const zip = await core.readZip(core.writeZip(source).buffer);
  const { main, text } = await core.getProjectText(zip);
  assert.equal(main, "main.tex");
  assert.match(text, /A note with a link/);
  const blocks = core.parseBlocks(text);
  const md = await formats.markdown(blocks, zip, main);
  const html = await formats.html(blocks, zip, main, "My Paper");
  assert.match(md, /# Introduction/);
  assert.match(md, /\*\*world\*\*/);
  assert.match(md, /\[Example\]\(https:\/\/example.com\)/);
  assert.match(html, /<strong>world<\/strong>/);
  assert.match(html, /<li>First<\/li>/);
  assert.match(html, /<title>My Paper<\/title>/);
});

test("creates a readable Word package with document text and relationships", async () => {
  const sourceZip = await core.readZip(core.writeZip(source).buffer);
  const { main, text } = await core.getProjectText(sourceZip);
  const bytes = await formats.docx(core.parseBlocks(text), sourceZip, main);
  assert.equal(Buffer.from(bytes.subarray(0, 4)).toString("hex"), "504b0304");
  const wordZip = await core.readZip(bytes.buffer);
  for (const required of ["[Content_Types].xml", "_rels/.rels", "word/document.xml", "word/styles.xml", "word/_rels/document.xml.rels"]) {
    assert.ok(wordZip.names.includes(required), required);
  }
  const document = new TextDecoder().decode(await wordZip.read("word/document.xml"));
  assert.match(document, /Heading1/);
  assert.match(document, /Hello/);
  assert.match(document, /<w:b\/>/);
  assert.match(document, /<w:t xml:space="preserve">world<\/w:t>/);
});

test("content script exports from the authenticated tab with the requested filename", async () => {
  const zipBytes = core.writeZip({
    ...source,
    "sections/notes.tex": source["sections/notes.tex"] + "x".repeat(70000)
  });
  const requests = [];
  const downloads = [];
  const listeners = [];
  function listener(message, sender, sendResponse) {
    return listeners.some(handler => handler(message, sender, sendResponse) === true) || undefined;
  }
  let dialog;
  let pdfAvailable = true;
  const context = vm.createContext({
    location: { origin: "https://www.overleaf.com", pathname: "/project/abc123" },
    AbortSignal, AbortController, TextEncoder, TextDecoder, Blob, Response, DecompressionStream,
    CompressionStream, URLSearchParams, crypto, btoa,
    URL: { createObjectURL: blob => { downloads.push({ blob }); return "blob:test"; }, revokeObjectURL() {} },
    setTimeout() {},
    clearTimeout() {},
    fetch: async (url, options) => {
      requests.push({ url, options });
      if (url.startsWith("/project/abc123/compile?")) {
        assert.equal(options.headers["X-CSRF-Token"], "session-token");
        return Response.json(pdfAvailable
          ? { outputFiles: [{ path: "output.pdf", build: "11-aa" }] }
          : { status: "failure" });
      }
      if (url.startsWith("/download/project/abc123/build/11-aa/")) return new Response("%PDF-1.7");
      return new Response(zipBytes);
    },
    document: {
      documentElement: { appendChild(node) { assert.equal(node.tag, "dialog"); dialog = node; } },
      getElementById: () => dialog,
      querySelector: () => ({ content: "session-token" }),
      createElement(tag) {
        return {
          tag, style: {}, children: [], events: {},
          append(...children) { this.children.push(...children); },
          setAttribute(name, value) { this[name] = value; },
          addEventListener(name, callback) { this.events[name] = callback; },
          showModal() { this.open = true; },
          close() { this.open = false; this.events.close(); },
          click() {
            if (tag === "a") downloads.at(-1).filename = this.download;
            else this.events.click({ isTrusted: true });
          },
          remove() { if (dialog === this) dialog = undefined; }
        };
      }
    },
    chrome: { runtime: { id: "texport-test", getURL: path => `chrome-extension://texport-test/${path}`, onMessage: { addListener: callback => { listeners.push(callback); } } } }
  });
  for (const file of ["conversion-core.js", "export-formats.js", "project-archive.js", "project-export.js", "convert-page.js"]) {
    vm.runInContext(fs.readFileSync(resolve(__dirname, "..", "src/export", file), "utf8"), context);
  }
  context.location.origin = "https://example.org";
  const wrongOrigin = await new Promise(resolve => {
    listener({ type: "texport-export-v2", id: "abc123", format: "html" },
      { id: "texport-test", url: "chrome-extension://texport-test/src/popup/popup.html" }, resolve);
  });
  assert.equal(wrongOrigin.ok, false);
  assert.equal(requests.length, 0);
  context.location.origin = "https://www.overleaf.com";
  const unauthorized = listener({
    type: "texport-export-v2", id: "abc123", format: "html"
  }, {
    id: "texport-test", url: "chrome-extension://texport-test/src/other.html"
  }, () => assert.fail("Untrusted extension page received a response"));
  assert.equal(unauthorized, undefined);
  assert.equal(requests.length, 0);
  for (const format of ["docx", "md", "html"]) {
    const result = await new Promise(resolve => {
      listener({ type: "texport-export-v2", id: "abc123", format, projectName: "My Paper" }, { id: "texport-test", url: "chrome-extension://texport-test/src/popup/popup.html" }, resolve);
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.filename, `My_Paper.${format}`);
    if (format === "md") {
      assert.ok(result.size > 65536);
      const parts = [];
      for (let offset = 0; offset < result.size; offset += 32768) {
        const chunk = await new Promise(resolve => {
          listener({ type: "texport-export-v2-chunk", token: result.token, offset }, { id: "texport-test", url: "chrome-extension://texport-test/src/popup/popup.html" }, resolve);
        });
        assert.equal(chunk.ok, true);
        parts.push(Buffer.from(chunk.data, "base64"));
      }
      assert.equal(Buffer.concat(parts).length, result.size);
      assert.match(Buffer.concat(parts).toString(), /# Introduction/);
      const release = await new Promise(resolve => {
        listener({ type: "texport-export-v2-release", token: result.token }, { id: "texport-test", url: "chrome-extension://texport-test/src/popup/popup.html" }, resolve);
      });
      assert.equal(release.ok, true);
    }
  }
  const before = requests.length;
  const batch = await new Promise(resolve => {
    listener({ type: "texport-export-v2", id: "abc123", formats: ["docx", "md", "html"], projectName: "My Paper" }, { id: "texport-test", url: "chrome-extension://texport-test/src/popup/popup.html" }, resolve);
  });
  assert.equal(batch.ok, true);
  assert.deepEqual(Array.from(batch.results, result => result.filename), ["My_Paper.docx", "My_Paper.md", "My_Paper.html"]);
  assert.equal(requests.length, before + 1, "batch export fetches the source ZIP once");
  assert.ok(requests.every(item => item.url === "/Project/abc123/download/zip" && item.options.mode === "same-origin" && item.options.credentials === "same-origin" && item.options.redirect !== "error"));
  assert.deepEqual(downloads.map(item => item.filename), [
    "My_Paper.docx", "My_Paper.html",
    "My_Paper.docx", "My_Paper.html"
  ]);
  const firefoxBatch = await new Promise(resolve => {
    listener({ type: "texport-export-v2", id: "abc123", formats: ["docx", "md", "html"],
      delivery: "background", projectName: "My Paper" }, { id: "texport-test", url: "chrome-extension://texport-test/src/popup/popup.html" }, resolve);
  });
  assert.equal(firefoxBatch.ok, true);
  assert.ok(firefoxBatch.results.every(result => result.ok && result.blob instanceof Blob && result.blob.size > 0));
  assert.equal(downloads.length, 4, "Firefox leaves all generated downloads to the background page");
  const firefoxWord = firefoxBatch.results.find(result => result.format === "docx").blob;
  const wordPackage = await core.readZip(await firefoxWord.arrayBuffer());
  assert.ok(wordPackage.names.includes("word/numbering.xml"));

  for (const format of ["html", "md"]) {
    const preview = await new Promise(resolve => {
      listener({ type: "texport-export-v2", id: "abc123", format, delivery: "preview",
        projectName: "My Paper" }, { id: "texport-test", url: "chrome-extension://texport-test/src/popup/popup.html" }, resolve);
    });
    const downloadCount = format === "html" ? 4 : 5;
    assert.equal(preview.ok, true, preview.error);
    assert.equal(downloads.length, downloadCount);
    assert.equal(dialog.open, true);
    if (format === "html") {
      const frame = dialog.children.find(node => node.tag === "iframe");
      assert.equal(frame.sandbox, "");
      assert.match(frame.srcdoc, /<h1>Introduction<\/h1>/);
      assert.doesNotMatch(frame.srcdoc, /href=/);
    } else {
      assert.match(dialog.children.find(node => node.tag === "pre").textContent, /# Introduction/);
    }

    const requestsBeforeDownload = requests.length;
    const previewDownload = dialog.children.find(node => node.textContent === "Download file");
    const count = downloads.length;
    previewDownload.events.click({ isTrusted: false });
    assert.equal(downloads.length, count);
    previewDownload.click();
    assert.equal(requests.length, requestsBeforeDownload);
    assert.equal(downloads.at(-1).filename, `My_Paper.${format}`);
    const exported = await downloads.at(-1).blob.text();
    assert.match(exported, format === "html" ? /href="https:\/\/example.com"/ : /# Introduction/);
    dialog.children.find(node => node.textContent === "Close preview").click();
    assert.equal(dialog, undefined);
  }

  const sourceResult = await new Promise(resolve => {
    listener({ type: "texport-download-source", id: "abc123" },
      { id: "texport-test", url: "chrome-extension://texport-test/src/popup/popup.html" }, resolve);
  });
  assert.equal(sourceResult.ok, true, sourceResult.error);
  assert.equal(downloads.at(-1).filename, "main.tex");
  assert.deepEqual(Buffer.from(await downloads.at(-1).blob.arrayBuffer()), Buffer.from(source["main.tex"]));

  // Simulate an existing project tab that already loaded a separate-file-only exporter.
  listeners.splice(0, listeners.length, (message, sender, reply) => {
    if (message.type !== "texport-export") return;
    reply({ ok: false, error: "Invalid project or export format." });
    return true;
  });
  vm.runInContext("delete globalThis.__texportArchiveReady", context);
  context.__texportConverterReady = true;
  assert.equal(context.__texportConverterV2Ready, true);
  const updatedScript = fs.readFileSync(resolve(__dirname, "../src/export/convert-page.js"), "utf8");
  vm.runInContext(updatedScript, context);
  vm.runInContext(updatedScript, context);
  assert.equal(listeners.length, 2, "one archive listener is added beside the older handler");

  const sendArchive = (archiveFormat, formats, id = "abc123") => new Promise(resolve => {
    listener({ type: "texport-export-archive", id, formats, archiveFormat,
      projectName: "My Paper" }, { id: "texport-test", url: "chrome-extension://texport-test/src/popup/popup.html" }, resolve);
  });
  const downloadCount = downloads.length;
  const requestCount = requests.length;
  const wrongProject = await sendArchive("zip", ["zip"], "different-project");
  assert.equal(wrongProject.ok, false);
  assert.equal(requests.length, requestCount);
  const bundled = await sendArchive("zip", ["zip", "pdf", "docx", "md", "html"]);
  assert.equal(bundled.ok, true, bundled.error);
  assert.equal(bundled.included, 5);
  assert.equal(downloads.length, downloadCount + 1);
  assert.equal(downloads.at(-1).filename, "My Paper-backup.zip");
  assert.equal(requests.slice(requestCount).filter(({ url }) => url.endsWith("/download/zip")).length, 1);
  const archive = await core.readZip(await downloads.at(-1).blob.arrayBuffer());
  assert.deepEqual(archive.names.sort(), ["docx", "html", "md", "pdf", "zip"].map(format => "My Paper." + format));
  assert.deepEqual(await archive.read("My Paper.zip"), zipBytes);
  assert.equal(new TextDecoder().decode(await archive.read("My Paper.pdf")), "%PDF-1.7");

  for (const container of ["tar", "tar.gz"]) {
    const reply = await sendArchive(container, ["md"]);
    assert.equal(reply.ok, true, reply.error);
    assert.equal(downloads.at(-1).filename, "My Paper-backup." + container);
    const bytes = Buffer.from(await downloads.at(-1).blob.arrayBuffer());
    const tar = container === "tar.gz" ? gunzipSync(bytes) : bytes;
    const size = parseInt(tar.toString("ascii", 124, 135), 8);
    assert.equal(tar.toString("utf8", 0, 100).split("\0")[0], "My Paper.md");
    assert.match(tar.toString("utf8", 512, 512 + size), /# Introduction/);
    assert.ok(tar.subarray(512 + Math.ceil(size / 512) * 512).every(byte => byte === 0));
  }

  pdfAvailable = false;
  const partial = await sendArchive("zip", ["zip", "pdf"]);
  assert.equal(partial.ok, true, partial.error);
  assert.equal(partial.included, 1);
  const partialZip = await core.readZip(await downloads.at(-1).blob.arrayBuffer());
  assert.deepEqual(partialZip.names, ["My Paper.zip", "export-errors.txt"]);
  assert.match(new TextDecoder().decode(await partialZip.read("export-errors.txt")), /PDF: No PDF was produced/);

  const beforeFailed = downloads.length;
  const failed = await sendArchive("zip", ["pdf"]);
  assert.equal(failed.ok, false);
  assert.equal(downloads.length, beforeFailed);
});

test("Markdown neutralizes raw markup in paragraphs, math, and image labels", async () => {
  const blocks = [
    { type: "paragraph", text: String.raw`<custom> $<custom>$ \href{data:text/plain,example}{Example}` },
    { type: "image", path: "missing", text: "example] <custom>" }
  ];
  const zip = { names: [] };
  const markdown = await formats.markdown(blocks, zip, "main.tex");
  assert.doesNotMatch(markdown, /<custom>|data:text/);
  assert.match(markdown, /&lt;custom&gt;/);
  assert.match(markdown, /example\\\]/);
  const html = await formats.html(blocks, zip, "main.tex", "<custom>");
  assert.match(html, /Content-Security-Policy/);
  assert.doesNotMatch(html, /<custom>|href="data:/);
});

test("rejects unsafe ZIP paths, oversized entries, and deep LaTeX nesting", async () => {
  const unsafe = core.writeZip({ "folder\\..\\main.tex": "source" });
  await assert.rejects(core.readZip(unsafe.buffer), /unsafe path/);

  const oversized = core.writeZip({ "main.tex": "source" });
  const view = new DataView(oversized.buffer);
  const directory = view.getUint32(oversized.length - 6, true);
  view.setUint32(directory + 24, 33 * 1024 * 1024, true);
  view.setUint32(22, 33 * 1024 * 1024, true);
  const zip = await core.readZip(oversized.buffer);
  await assert.rejects(zip.read("main.tex"), /size limit/);
  assert.throws(() => core.parseInline("{".repeat(65) + "word" + "}".repeat(65)), /nested too deeply/);
});

test("bounded reads cancel streams that exceed their byte budget", async () => {
  let canceled = false;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(4)); },
    cancel() { canceled = true; }
  });
  await assert.rejects(core.readBounded(stream, 3), /size limit/);
  assert.equal(canceled, true);
});

test("conversion bounds ambiguous groups and checks ZIP headers and embedded image types", async () => {
  assert.throws(() => core.parseInline("{".repeat(4096)), /processing limit/);
  assert.throws(() => core.writeZip({ "main.tex": "source" }, 80), /size limit/);

  const zipBytes = core.writeZip({ "main.tex": "source" });
  zipBytes[30] = "M".charCodeAt(0);
  await assert.rejects(core.readZip(zipBytes.buffer), /inconsistent file headers/);

  const png = fs.readFileSync(resolve(__dirname, "../images/texport-16.png"));
  const zip = await core.readZip(core.writeZip({ "real.png": png, "invalid.png": "not an image" }).buffer);
  assert.equal((await formats.imageData(zip, "main.tex", "real.png")).mime, "image/png");
  assert.equal(await formats.imageData(zip, "main.tex", "invalid.png"), null);

  const markdown = await formats.markdown([{ type: "paragraph", text: "$[x]$" }], zip, "main.tex");
  assert.match(markdown, /\$&#91;x&#93;\$/);
});

test("Word export preserves editable tables, equations, lists, links, and footnotes", async () => {
  const zip = await core.readZip(core.writeZip({
    "main.tex": String.raw`\documentclass{article}
\title{Measurement \textbf{Report}}
\author{Ada \and Grace}
\begin{document}
\maketitle
\section{Results}
Use \href{https://example.com/?a=1&b=2}{this link}.\footnote{An editable note.}
Inline \(x_i^2 + \alpha\) and unsupported $\custom{x}$.
\begin{equation}
\frac{a}{b} + \sqrt{x}
\label{eq:fraction}
\end{equation}
\begin{table}
\begin{tabular}{lr}
\toprule
Name & Value \\
\midrule
A \& B & \textbf{42} \\
\bottomrule
\end{tabular}\caption{Measured values}
\end{table}
\begin{enumerate}
\item Outer
\begin{itemize}
\item Inner
\end{itemize}

Continued outer paragraph.
\item Outer again
\end{enumerate}
\begin{enumerate}
\item Restart
\end{enumerate}
\end{document}`
  }).buffer);

  const { main, text, preamble } = await core.getProjectText(zip);
  const bytes = await formats.docx(core.parseBlocks(text, { preamble }), zip, main);
  const word = await core.readZip(bytes.buffer);
  const read = async name => new TextDecoder().decode(await word.read(name));
  const document = await read("word/document.xml");
  assert.match(document, /<w:pStyle w:val="Title"\/>.*Measurement/);
  assert.match(document, /Ada · Grace/);
  assert.match(document, /<w:pStyle w:val="Caption"\/>.*Measured values/);
  assert.match(document, /<w:tbl>[\s\S]*A &amp; B[\s\S]*<w:t xml:space="preserve">42<\/w:t>[\s\S]*<\/w:tbl>/);
  assert.match(document, /<w:jc w:val="right"\/>/);
  assert.match(document, /<m:oMath><m:sSubSup>/);
  assert.match(document, /<m:oMathPara><m:oMath><m:f>.*<m:rad>/);
  assert.match(document, /\$\\custom\{x\}\$/);
  assert.match(document, /<w:ilvl w:val="1"\/><w:numId w:val="2"\/>/);
  assert.match(document, /<w:ilvl w:val="0"\/><w:numId w:val="3"\/>/);
  assert.match(document, /<w:footnoteReference w:id="1"\/>/);
  assert.match(await read("word/footnotes.xml"), /An editable note\./);
  assert.match(await read("word/numbering.xml"), /<w:startOverride w:val="1"\/>/);
  const relationships = await read("word/_rels/document.xml.rels");
  assert.match(relationships, /Target="https:\/\/example.com\/\?a=1&amp;b=2" TargetMode="External"/);
  assert.match(relationships, /Target="footnotes.xml"/);

  const blocks = core.parseBlocks(text, { preamble });
  const md = await formats.markdown(blocks, zip, main);
  const html = await formats.html(blocks, zip, main, "Project name");
  assert.match(md, /^# Measurement \*\*Report\*\*/);
  assert.match(md, /## Results/);
  assert.match(md, /\| Name \| Value \|\n\| :--- \| ---: \|\n\| A &amp; B \| \*\*42\*\* \|/);
  assert.match(md, /1\. Outer\n   - Inner\n\n   Continued outer paragraph\.\n\n2\. Outer again\n\n<!-- -->\n\n1\. Restart/);
  assert.match(html, /<title>Measurement Report<\/title>/);
  assert.match(html, /<h1 class="title">Measurement <strong>Report<\/strong><\/h1>/);
  assert.match(html, /<caption>Measured values<\/caption>/);
  assert.match(html, /<thead>\s*<tr><th[^>]*>Name<\/th><th[^>]*>Value<\/th><\/tr>/);
  assert.match(html, /<ol><li>Outer<ul><li>Inner<\/li><\/ul><p>Continued outer paragraph\.<\/p><\/li><li>Outer again<\/li><\/ol><ol><li>Restart<\/li><\/ol>/);
});

test("shared structure preserves merged cells, caption placement, and chapter hierarchy", async () => {
  const zip = await core.readZip(core.writeZip({ "main.tex": String.raw`\documentclass{book}
\title{Project structure}
\begin{document}
\maketitle
\begin{abstract}
A short summary.
\end{abstract}
\chapter{Chapter}
\section{Section}
\begin{table}
\caption[Short]{Merged table}
\begin{tabular}{lcc}
\multicolumn{3}{c}{Grouped} \\
\midrule
\multirow{2}{*}{Shared} & A & B \\
 & C & D \\
\end{tabular}
\end{table}
\end{document}` }).buffer);
  const { main, text, preamble } = await core.getProjectText(zip);
  const blocks = core.parseBlocks(text, { preamble });
  const html = await formats.html(blocks, zip, main, "Project");
  const markdown = await formats.markdown(blocks, zip, main);
  for (const output of [html, markdown]) {
    assert.match(output, /<caption style="caption-side:top">Merged table<\/caption>/);
    assert.match(output, /colspan="3"[^>]*>Grouped<\/th>/);
    assert.match(output, /rowspan="2"[^>]*>Shared<\/td>/);
    assert.match(output, /<tr><td[^>]*>C<\/td><td[^>]*>D<\/td><\/tr>/);
  }
  assert.match(html, /<h2>Abstract<\/h2>[\s\S]*<h2>Chapter<\/h2>[\s\S]*<h3>Section<\/h3>/);
  assert.match(markdown, /## Abstract[\s\S]*## Chapter[\s\S]*### Section/);
  const packageBytes = await formats.docx(blocks, zip, main);
  const word = await core.readZip(packageBytes.buffer);
  const document = new TextDecoder().decode(await word.read("word/document.xml"));
  assert.match(document, /<w:pStyle w:val="Heading2"\/>.*Section/);
  assert.match(document, /<w:tblHeader\/>/);
  assert.match(document, /<w:gridSpan w:val="3"\/>/);
  assert.match(document, /<w:vMerge w:val="restart"\/>/);
  assert.match(document, /<w:vMerge\/>/);
});

test("backup ZIP compresses repetitive data and preserves incompressible entries", async () => {
  const text = "Repeated document text. ".repeat(12000);
  const bytes = crypto.getRandomValues(new Uint8Array(4096));
  const blob = await core.writeZipBlob({ "notes.md": text, "asset.bin": bytes, "empty": "" });
  assert.ok(blob.size < text.length / 10);
  const archive = await core.readZip(await blob.arrayBuffer());
  assert.equal(new TextDecoder().decode(await archive.read("notes.md")), text);
  assert.deepEqual(await archive.read("asset.bin"), bytes);
  assert.equal((await archive.read("empty")).length, 0);
});

test("ZIP backups preserve files across checksum chunk boundaries", async () => {
  const bytes = Buffer.alloc(1024 * 1024 + 17, 65);
  bytes.fill(66, 1024 * 1024);
  const archive = await core.writeZipBlob({ "paper.tex": new Blob([bytes]), "empty.tex": "" });
  const zip = await core.readZip(await archive.arrayBuffer());
  assert.deepEqual(Buffer.from(await zip.read("paper.tex")), bytes);
  assert.equal((await zip.read("empty.tex")).length, 0);
});
