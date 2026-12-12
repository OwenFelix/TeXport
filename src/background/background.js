(function () {
  "use strict";
  const api = typeof browser !== "undefined" ? browser : chrome;
  const urls = new Map();
  const mimeTypes = {
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    md: "text/markdown;charset=utf-8",
    html: "text/html;charset=utf-8"
  };

  async function saveGenerated(message) {
    const { blob, filename, format } = message;
    if (!(blob instanceof Blob) || !blob.size || blob.size > 128 * 1024 * 1024 ||
        !Object.hasOwn(mimeTypes, format) || blob.type !== mimeTypes[format] ||
        typeof filename !== "string" || filename.length > 240 || !filename.endsWith(`.${format}`) ||
        /[/\\\u0000-\u001f]/.test(filename)) {
      throw new Error("Invalid generated file.");
    }
    const url = URL.createObjectURL(blob);
    try {
      const options = { url, filename };
      if (message.incognito) options.incognito = true;
      const id = await api.downloads.download(options);
      if (typeof id !== "number") throw new Error(`${format.toUpperCase()} download could not be started.`);
      urls.set(id, url);
      return { id };
    } catch (error) {
      URL.revokeObjectURL(url);
      throw error;
    }
  }

  api.downloads.onChanged.addListener(delta => {
    if (delta.state?.current !== "complete" && delta.state?.current !== "interrupted") return;
    const url = urls.get(delta.id);
    if (url) {
      URL.revokeObjectURL(url);
      urls.delete(delta.id);
    }
  });

  api.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== "texport-save-generated") return;
    if (sender.id !== api.runtime.id || sender.tab ||
        sender.url !== api.runtime.getURL("src/popup/popup.html")) {
      sendResponse({ ok: false, error: "Unauthorized download request." });
      return;
    }
    saveGenerated(message).then(result => sendResponse({ ok: true, ...result }), error => {
      sendResponse({ ok: false, error: error?.message || "Generated file download failed." });
    });
    return true;
  });
})();
