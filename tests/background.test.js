const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { resolve } = require("node:path");
const vm = require("node:vm");

test("Firefox background saves all three generated formats and revokes their download URLs", async () => {
  const contents = {
    docx: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 1, 2]),
    md: Buffer.from("# My Paper\n" + "x".repeat(70000)),
    html: Buffer.from("<!doctype html><title>My Paper</title>")
  };
  const urls = new Map();
  const downloads = [];
  const revoked = [];
  let onMessage;
  let onChanged;
  const context = vm.createContext({
    Blob,
    URL: {
      createObjectURL(blob) { const url = `blob:generated-${urls.size + 1}`; urls.set(url, blob); return url; },
      revokeObjectURL(url) { revoked.push(url); }
    },
    browser: {
      runtime: { id: "texport-test", getURL: path => `moz-extension://test/${path}`, onMessage: { addListener(listener) { onMessage = listener; } } },
      downloads: {
        download: async options => { downloads.push(options); return downloads.length; },
        onChanged: { addListener(listener) { onChanged = listener; } }
      }
    }
  });
  vm.runInContext(fs.readFileSync(resolve(__dirname, "..", "src/background/background.js"), "utf8"), context);
  const unauthorized = await new Promise(resolve => {
    onMessage({ type: "texport-save-generated" }, {
      id: "texport-test", url: "https://www.overleaf.com/project", tab: { id: 44 }
    }, resolve);
  });
  assert.equal(unauthorized.ok, false);
  assert.match(unauthorized.error, /Unauthorized/);
  const mimeTypes = {
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    md: "text/markdown;charset=utf-8",
    html: "text/html;charset=utf-8"
  };
  for (const format of ["docx", "md", "html"]) {
    const reply = await new Promise(resolve => {
      onMessage({ type: "texport-save-generated", blob: structuredClone(new Blob([contents[format]], { type: mimeTypes[format] })),
        filename: `My_Paper.${format}`, format,
        incognito: format === "md" }, { id: "texport-test", url: "moz-extension://test/src/popup/popup.html" }, resolve);
    });
    assert.equal(reply.ok, true, reply.error);
    assert.equal(reply.id, downloads.length);
  }
  assert.deepEqual(downloads.map(item => item.filename), ["My_Paper.docx", "My_Paper.md", "My_Paper.html"]);
  assert.equal(downloads[1].incognito, true);
  for (let i = 0; i < downloads.length; i++) {
    const blob = urls.get(downloads[i].url);
    assert.deepEqual(Buffer.from(await blob.arrayBuffer()), contents[downloads[i].filename.split(".").pop()]);
    onChanged({ id: i + 1, state: { current: "complete" } });
  }
  assert.equal(revoked.length, 3);
});
