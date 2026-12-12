const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { resolve } = require("node:path");
const vm = require("node:vm");
const core = require("../src/export/conversion-core");
const exportsForTest = require("../src/export/export-formats");

test("bulk export filters paginated projects, backs up the selection, and retries failed exports", async () => {
  const source = core.writeZip({ "main.tex": String.raw`\documentclass{article}
\begin{document}
Hello.
\begin{tabular}{lr}
Item & Total \\
Example & 10
\end{tabular}
\end{document}` });
  let longProjectName = "Draft — A long project title with spaces, accents and punctuation for the archive résumé";
  const downloads = [];
  const nodes = [];
  const cursors = [];
  const requests = [];
  let secondCompileSucceeds = false;
  let pauseSecondCompile;
  let thirdStarted;
  let panel;
  const context = {
    TeXportConverter: core,
    TeXportExports: exportsForTest,
    location: { origin: "https://www.overleaf.com", pathname: "/project" },
    crypto,
    AbortController,
    Blob,
    TextEncoder,
    TextDecoder,
    URLSearchParams,
    CSSStyleSheet: class { replaceSync() {} },
    setTimeout(callback, delay) {
      if (delay === 0) return setTimeout(callback, delay);
    },
    clearTimeout,
    document: {
      getElementById: () => panel,
      querySelector: () => ({ content: "session-token" }),
      body: { append(node) { panel = node; } },
      createElement(tag) {
        const node = {
          dataset: {}, style: { setProperty() {} }, append() {}, insertBefore() {}, remove() {}, setAttribute() {},
          attachShadow() { return { append() {} }; },
          focus() { this.focused = true; },
          addEventListener(event, handler) { this[event] = handler; },
          click() { downloads.push({ filename: this.download, blob: this.href }); }
        };
        nodes.push({ tag, node });
        return node;
      }
    },
    URL: { createObjectURL: blob => blob },
    async fetch(path, options) {
      requests.push(path);
      if (path === "/api/project") {
        assert.equal(options.headers["X-CSRF-Token"], "session-token");
        const { page } = JSON.parse(options.body);
        cursors.push(page.lastId);
        const projects = {
          undefined: { id: "first", name: "Paper" },
          first: { id: "second", name: "Paper" },
          second: { id: "third", name: longProjectName }
        };
        return Response.json({ totalSize: 3, projects: [projects[page.lastId]] });
      }
      if (thirdStarted && path === "/Project/third/download/zip") {
        thirdStarted();
        return new Promise((resolve, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason)));
      }
      if (path.endsWith("/download/zip")) return new Response(source);
      if (path.startsWith("/project/first/compile")) {
        return Response.json({ outputFiles: [{ path: "output.pdf", build: "11-aa" }] });
      }
      if (path.startsWith("/project/second/compile")) {
        if (pauseSecondCompile) {
          return new Promise((resolve, reject) => {
            options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
            pauseSecondCompile(options.signal);
          });
        }
        return Response.json(secondCompileSucceeds
          ? { outputFiles: [{ path: "output.pdf", build: "11-aa" }] }
          : { status: "failure" });
      }
      assert.match(path, /^\/download\/project\/(first|second)\/build\/11-aa\/output\/output\.pdf\?editorId=/);
      return new Response("%PDF-1.7");
    }
  };
  vm.createContext(context);
  for (const filename of ["project-archive.js", "project-export.js", "bulk-export.js"]) {
    const script = fs.readFileSync(resolve(__dirname, "..", "src/export", filename), "utf8");
    const injectionResult = vm.runInContext(script, context);
    assert.doesNotThrow(() => structuredClone(injectionResult), filename);
  }
  await context.startTeXportBulkExport("zip");
  assert.deepEqual(cursors, [undefined, "first", "second"]);
  assert.equal(requests.length, 3);
  assert.equal(downloads.length, 0);

  const search = nodes.find(({ node }) => node.type === "search").node;
  assert.equal(search.focused, true);
  const [firstRow, secondRow, thirdRow] = nodes.filter(({ tag }) => tag === "li").map(({ node }) => node);
  const [firstBox, secondBox, thirdBox] = nodes.filter(({ node }) => node.type === "checkbox" && !node.value).map(({ node }) => node);
  const list = nodes.find(({ node }) => node.className === "project-list").node;
  const download = nodes.find(({ node }) => node.textContent === "Download selected projects").node;
  const toggleAll = nodes.find(({ node }) => node.textContent === "Select all projects").node;
  assert.equal(download.disabled, true);
  toggleAll.click();
  assert.ok(firstBox.checked && secondBox.checked && thirdBox.checked);
  toggleAll.click();
  assert.equal(download.disabled, true);

  search.value = "no matching project";
  search.input();
  assert.equal(list.hidden, true);
  assert.equal(nodes.find(({ node }) => node.className === "empty").node.hidden, false);

  search.value = " FIRST ";
  search.input();
  assert.equal(list.hidden, false);
  assert.equal(firstRow.hidden, false);
  assert.equal(secondRow.hidden, true);
  assert.equal(thirdRow.hidden, true);
  firstBox.checked = true;
  list.change();
  search.value = "second";
  search.input();
  assert.equal(firstRow.hidden, true);
  assert.equal(secondRow.hidden, false);
  assert.equal(firstBox.checked, true);
  secondBox.checked = true;
  list.change();

  requests.length = 0;
  await download.click();
  assert.ok(requests.every(path => /\/(first|second)\//.test(path)));
  assert.deepEqual(downloads.map(item => item.filename), ["TeXport-backup.zip"]);
  const archive = await core.readZip(await downloads[0].blob.arrayBuffer());
  assert.deepEqual(archive.names.filter(name => name.startsWith("Paper/")).sort(),
    ["docx", "html", "md", "pdf", "tex"].map(ext => `Paper/Paper.${ext}`));
  assert.deepEqual(await archive.read("Paper/Paper.tex"), await (await core.readZip(source.buffer)).read("main.tex"));
  const word = await core.readZip(Uint8Array.from(await archive.read("Paper/Paper.docx")).buffer);
  assert.match(new TextDecoder().decode(await word.read("word/document.xml")), /<w:tbl>/);
  assert.deepEqual(archive.names.filter(name => name.startsWith("Paper (2)/")).sort(),
    ["Paper.docx", "Paper.html", "Paper.md", "Paper.tex", "export-errors.txt"]
      .map(name => `Paper (2)/${name}`));
  assert.match(new TextDecoder().decode(await archive.read("Paper (2)/export-errors.txt")), /PDF.*failure/);
  assert.match(nodes.find(({ tag }) => tag === "p").node.textContent, /Requested TeXport-backup.zip with 2 of 2/);

  const report = nodes.find(({ node }) => node.textContent === "Download CSV report").node;
  assert.equal(report.hidden, false);
  report.click();
  const partialReport = downloads.pop();
  assert.equal(partialReport.filename, "TeXport-backup-report.csv");
  assert.equal(partialReport.blob.type, "text/csv;charset=utf-8");
  const partialCsv = await partialReport.blob.text();
  assert.match(partialCsv, /"Project name","Project ID","Project folder","Archive downloads requested","LaTeX source \(\.tex\)","PDF","Word","Markdown","HTML","Errors"/);
  assert.match(partialCsv, /"Paper","first","Paper","TeXport-backup.zip","Included in requested archive","Included in requested archive"/);
  assert.match(partialCsv, /"Paper","second","Paper \(2\)","TeXport-backup.zip","Included in requested archive","Failed".*PDF: No PDF was produced/);
  assert.doesNotMatch(partialCsv, /Draft/);

  const retry = nodes.find(({ node }) => node.textContent === "Retry failed exports").node;
  assert.equal(retry.hidden, false);

  requests.length = 0;
  await retry.click();
  assert.deepEqual(requests, ["/project/second/compile?file_line_errors=true"]);
  assert.equal(downloads.length, 1);
  assert.equal(retry.hidden, false);

  requests.length = 0;
  secondCompileSucceeds = true;
  await retry.click();
  assert.equal(requests.length, 2);
  assert.equal(requests[0], "/project/second/compile?file_line_errors=true");
  assert.match(requests[1], /^\/download\/project\/second\/build\//);
  assert.equal(downloads.length, 2);
  assert.equal(downloads[1].filename, "TeXport-backup-retry-2.zip");
  const recovered = await core.readZip(await downloads[1].blob.arrayBuffer());
  assert.deepEqual(recovered.names, ["Paper (2)/Paper.pdf"]);
  assert.equal(new TextDecoder().decode(await recovered.read("Paper (2)/Paper.pdf")), "%PDF-1.7");
  assert.equal(retry.hidden, true);
  report.click();
  const recoveredCsv = await downloads.pop().blob.text();
  assert.match(recoveredCsv, /"Paper","second","Paper \(2\)","TeXport-backup.zip\nTeXport-backup-retry-2.zip","Included in requested archive","Included in requested archive"/);
  assert.doesNotMatch(recoveredCsv, /No PDF was produced/);

  for (const [format, expectedRequests] of [
    ["tex", [/^\/Project\/first\/download\/zip$/]],
    ["pdf", [/^\/project\/first\/compile\?/, /^\/download\/project\/first\/build\//]],
    ["md", [/^\/Project\/first\/download\/zip$/]]
  ]) {
    const start = nodes.length;
    await context.startTeXportBulkExport("zip");
    const pickerNodes = nodes.slice(start);
    const options = pickerNodes.filter(({ node }) => node.type === "checkbox" && node.value);
    const projects = pickerNodes.filter(({ node }) => node.type === "checkbox" && !node.value);
    const formats = pickerNodes.find(({ tag }) => tag === "fieldset").node;
    const projectList = pickerNodes.find(({ node }) => node.className === "project-list").node;
    const startDownload = pickerNodes.find(({ node }) => node.textContent === "Download selected projects").node;

    projects[0].node.checked = true;
    projectList.change();
    assert.ok(options.every(({ node }) => node.checked));
    for (const { node } of options) node.checked = false;
    formats.change();
    assert.equal(startDownload.disabled, true);

    options.find(({ node }) => node.value === format).node.checked = true;
    formats.change();
    assert.equal(startDownload.disabled, false);

    requests.length = 0;
    const downloadCount = downloads.length;
    await startDownload.click();
    assert.equal(requests.length, expectedRequests.length);
    expectedRequests.forEach((pattern, index) => assert.match(requests[index], pattern));
    assert.equal(downloads.length, downloadCount + 1);
    const archive = await core.readZip(await downloads.at(-1).blob.arrayBuffer());
    assert.deepEqual(archive.names, [`Paper/Paper.${format}`]);
    pickerNodes.find(({ node }) => node.textContent === "Download CSV report").node.click();
    const csv = await downloads.pop().blob.text();
    assert.equal(csv.match(/"Not selected"/g).length, 4);
    assert.equal(csv.match(/"Included in requested archive"/g).length, 1);
  }


  const originalPackager = context.createTeXportProjectArchive;
  context.createTeXportProjectArchive = async () => { throw new Error("Packaging unavailable"); };
  const failedStart = nodes.length;
  await context.startTeXportBulkExport("zip");
  const failedNodes = nodes.slice(failedStart);
  const failedControl = label => failedNodes.find(({ node }) => node.textContent === label).node;
  failedNodes.filter(({ node }) => node.type === "checkbox" && !node.value)[0].node.checked = true;
  failedNodes.find(({ node }) => node.className === "project-list").node.change();
  const beforePackagingFailure = downloads.length;
  await failedControl("Download selected projects").click();
  assert.equal(downloads.length, beforePackagingFailure);
  assert.equal(failedControl("Download prepared archive").hidden, false);
  assert.equal(failedControl("Retry failed exports").hidden, true);

  context.createTeXportProjectArchive = originalPackager;
  requests.length = 0;
  await failedControl("Download prepared archive").click();
  assert.deepEqual(requests, []);
  assert.equal(downloads.length, beforePackagingFailure + 1);
  assert.equal(downloads.at(-1).filename, "TeXport-backup.zip");

  const start = nodes.length;
  await context.startTeXportBulkExport("zip");
  const stopNodes = nodes.slice(start);
  const control = label => stopNodes.find(({ node }) => node.textContent === label).node;
  const stop = control("Stop backup");
  assert.equal(stop.hidden, true);
  control("Select all projects").click();

  requests.length = 0;
  const downloadCount = downloads.length;
  const compileStarted = new Promise(resolve => { pauseSecondCompile = resolve; });
  const firstFinished = new Promise(resolve => { thirdStarted = resolve; });
  const backup = control("Download selected projects").click();
  const requestSignal = await compileStarted;
  assert.equal(stop.hidden, false);
  assert.equal(downloads.length, downloadCount);
  await firstFinished;
  stop.click();
  await backup;

  assert.equal(requestSignal.aborted, true);
  assert.equal(stop.hidden, true);
  assert.equal(control("Retry failed exports").hidden, true);
  assert.equal(downloads.length, downloadCount);
  thirdStarted = undefined;
  const status = stopNodes.find(({ tag }) => tag === "p").node;
  assert.match(status.textContent, /Backup stopped. Project folders ready to download: 1/);
  const save = control("Download prepared archive");
  assert.equal(save.hidden, false);
  await save.click();
  assert.equal(downloads.length, downloadCount + 1);
  assert.equal(downloads.at(-1).filename, "TeXport-backup-partial.zip");
  const partial = await core.readZip(await downloads.at(-1).blob.arrayBuffer());
  assert.ok(partial.names.length === 5 && partial.names.every(name => name.startsWith("Paper/")));
  control("Download CSV report").click();
  const stoppedCsv = await downloads.pop().blob.text();
  assert.match(stoppedCsv, /"first","Paper","TeXport-backup-partial.zip","Included in requested archive"/);
  assert.match(stoppedCsv, /"second","","","Stopped","Stopped","Stopped","Stopped","Stopped"/);
  assert.match(stoppedCsv, /"third","","","Stopped","Stopped","Stopped","Stopped","Stopped"/);


  for (const [title, folder, filename] of [
    [longProjectName, longProjectName, `${longProjectName}.tex`],
    ["é".repeat(150), "é".repeat(127), `${"é".repeat(125)}.tex`],
    ["Draft / revision: 1", "Draft _ revision_ 1", "Draft _ revision_ 1.tex"]
  ]) {
    longProjectName = title;
    const start = nodes.length;
    await context.startTeXportBulkExport("zip");
    const picker = nodes.slice(start);
    const projectBoxes = picker.filter(({ node }) => node.type === "checkbox" && !node.value);
    projectBoxes[2].node.checked = true;
    picker.find(({ node }) => node.className === "project-list").node.change();
    for (const { node } of picker.filter(({ node }) => node.type === "checkbox" && node.value)) {
      node.checked = node.value === "tex";
    }
    picker.find(({ tag }) => tag === "fieldset").node.change();
    await picker.find(({ node }) => node.textContent === "Download selected projects").node.click();
    const archive = await core.readZip(await downloads.at(-1).blob.arrayBuffer());
    assert.deepEqual(archive.names, [`${folder}/${filename}`]);
  }
});
