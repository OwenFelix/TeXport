(function (root) {
  "use strict";
  const api = typeof browser !== "undefined" ? browser : chrome;
  const isPopupSender = sender => sender.id === api.runtime.id && !sender.tab &&
    sender.url === api.runtime.getURL("src/popup/popup.html");

  // An open Overleaf tab may still have the separate-file listener from an older install.
  if (!root.__texportArchiveReady) {
    api.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (message?.type !== "texport-export-archive" || !isPopupSender(sender)) return;
      exportArchive(message).then(result => sendResponse({ ok: true, ...result }), error => {
        sendResponse({ ok: false, error: error?.message || "Archive export failed." });
      });
      return true;
    });
    root.__texportArchiveReady = true;
  }

  if (!root.__texportSourceReady) {
    api.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (message?.type !== "texport-download-source" || !isPopupSender(sender)) return;
      downloadSource(message.id).then(filename => sendResponse({ ok: true, filename }), error => {
        sendResponse({ ok: false, error: error.message });
      });
      return true;
    });
    root.__texportSourceReady = true;
  }

  if (root.__texportConverterV2Ready) return;
  root.__texportConverterV2Ready = true;
  const mimeTypes = {
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    md: "text/markdown;charset=utf-8",
    html: "text/html;charset=utf-8"
  };
  const generatedFiles = new Map();
  let nextFileToken = 0;

  function downloadFile(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    try {
      // Keep the object URL and the click outside the shared page DOM.
      link.click();
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
  }

  async function showPreview(format, filename, output) {
    const blob = new Blob([output], { type: mimeTypes[format] });
    if (!blob.size || blob.size > 128 * 1024 * 1024) throw new Error("Invalid generated file size.");

    let content;
    let description = "";
    if (format === "html") {
      content = document.createElement("iframe");
      content.title = "HTML preview";
      content.setAttribute("sandbox", "");
      // Keep navigation inside the preview disabled while preserving the original download.
      content.srcdoc = output.replace(/<a href="[^"]*">/g, "<span>").replaceAll("</a>", "</span>");
      content.style.cssText = "display:block;width:100%;height:55vh;border:0;background:white";
    } else {
      content = document.createElement("pre");
      content.style.cssText = "max-height:55vh;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere";
      content.tabIndex = 0;
      if (format === "md") {
        content.textContent = output.replace(/\(data:image\/[^;]+;base64,[A-Za-z0-9+/=]+\)/g, "(embedded image)");
        description = "Markdown source. Embedded image data is shortened in this preview.";
      } else {
        const zip = await root.TeXportConverter.readZip(await blob.arrayBuffer());
        const xml = new TextDecoder().decode(await zip.read("word/document.xml"));
        const word = new DOMParser().parseFromString(xml, "application/xml");
        if (word.documentElement.localName !== "document") throw new Error("Could not read the Word preview.");
        const ns = word.documentElement.namespaceURI;
        content.textContent = Array.from(word.getElementsByTagNameNS(ns, "p"), paragraph => {
          if (paragraph.getElementsByTagNameNS(ns, "drawing").length) return "[Image]";
          return Array.from(paragraph.getElementsByTagNameNS("*", "t"), node => node.textContent).join("");
        }).join("\n\n");
        description = "Word text preview. Open the downloaded file in Word to see formatting and images.";
      }
    }

    const dialog = document.createElement("dialog");
    dialog.id = "texport-file-preview";
    dialog.setAttribute("aria-label", `Preview ${filename}`);
    dialog.style.cssText = "position:fixed;inset:0;margin:auto;box-sizing:border-box;width:min(760px,92vw);max-height:90vh;overflow:auto;padding:16px;border:1px solid #617367;border-radius:8px;background:white;color:#17221a";
    const title = document.createElement("h2");
    title.textContent = filename;
    title.style.overflowWrap = "anywhere";
    const download = document.createElement("button");
    download.type = "button";
    download.textContent = "Download file";
    download.addEventListener("click", event => {
      if (event.isTrusted) downloadFile(blob, filename);
    });
    const close = document.createElement("button");
    close.type = "button";
    close.textContent = "Close preview";
    close.addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => dialog.remove());
    dialog.append(title);
    if (description) {
      const note = document.createElement("p");
      note.textContent = description;
      dialog.append(note);
    }
    dialog.append(content, download, close);
    document.getElementById(dialog.id)?.close();
    document.documentElement.appendChild(dialog);
    try {
      dialog.showModal();
    } catch (error) {
      dialog.remove();
      throw error;
    }
  }

  function isCurrentProject(id) {
    return ["https://overleaf.com", "https://www.overleaf.com"].includes(location.origin) &&
      typeof id === "string" && /^[\w-]{1,128}$/.test(id) &&
      [`/project/${id}`, `/project/${id}/`].includes(location.pathname);
  }

  async function exportArchive({ id, formats, projectName, archiveFormat }) {
    const supportedFormats = ["zip", "pdf", "docx", "md", "html"];
    if (!isCurrentProject(id) || !["zip", "tar", "tar.gz"].includes(archiveFormat) ||
        !Array.isArray(formats) || !formats.length || formats.length > supportedFormats.length ||
        new Set(formats).size !== formats.length || formats.some(format => !supportedFormats.includes(format))) {
      throw new Error("Invalid project, file format, or archive format.");
    }

    const { exportProject, safeProjectTitle, truncateName, maxPathPartBytes } = root.TeXportProjectExport;
    const suffix = `-backup.${archiveFormat}`;
    const basename = truncateName(safeProjectTitle(projectName), maxPathPartBytes - suffix.length);
    const files = {};
    const errors = [];
    const signal = new AbortController().signal;
    await exportProject({
      id, name: projectName, basename, remaining: new Set(formats), files, errors
    }, signal);
    const included = Object.keys(files).length;
    if (!included) throw new Error(errors.join(" ") || "No files were generated.");
    if (errors.length) files["export-errors.txt"] = errors.join("\n") + "\n";
    const filename = basename + suffix;
    downloadFile(await root.createTeXportProjectArchive(files, archiveFormat, signal), filename);
    return { filename, included, errors };
  }

  async function fetchProjectZip(id) {
    const response = await fetch(`/Project/${id}/download/zip`, {
      mode: "same-origin", credentials: "same-origin", signal: AbortSignal.timeout(180000)
    });
    if (!response.ok) throw new Error(`Could not download project source (HTTP ${response.status}). Check your Overleaf session.`);
    const source = await root.TeXportConverter.readBounded(response.body, 256 * 1024 * 1024);
    return root.TeXportConverter.readZip(source.buffer);
  }

  async function downloadSource(id) {
    if (!isCurrentProject(id)) throw new Error("Open the project again and retry.");
    const zip = await fetchProjectZip(id);
    const { name, bytes } = await root.TeXportConverter.getMainSource(zip);
    const filename = name.split("/").pop().replace(/[<>:"|?*\p{Cc}\p{Bidi_Control}]/gu, "_");
    downloadFile(new Blob([bytes], { type: "application/octet-stream" }), filename);
    return filename;
  }

  async function exportProject(message) {
    const { id } = message;
    const formats = Array.isArray(message.formats) ? message.formats : [message.format];
    if (!isCurrentProject(id) ||
        !formats.length || formats.length > 3 || new Set(formats).size !== formats.length ||
        (message.delivery === "preview" && formats.length !== 1) ||
        formats.some(format => !Object.hasOwn(mimeTypes, format))) {
      throw new Error("Invalid project or export format.");
    }
    const zip = await fetchProjectZip(id);
    const { main, text, preamble } = await root.TeXportConverter.getProjectText(zip);
    let blocks;
    const name = Array.from(root.TeXportConverter.safeBaseName(message.projectName)).slice(0, 60).join("");
    const results = [];
    for (const format of formats) {
      try {
        blocks ??= root.TeXportConverter.parseBlocks(text, { preamble });
        if (!blocks.length) throw new Error("The main .tex document has no convertible content.");
        const output = format === "docx"
          ? await root.TeXportExports.docx(blocks, zip, main)
          : format === "md"
            ? await root.TeXportExports.markdown(blocks, zip, main)
            : await root.TeXportExports.html(blocks, zip, main, message.projectName);
        if (message.delivery === "preview") {
          await showPreview(format, `${name}.${format}`, output);
          results.push({ format, ok: true, filename: `${name}.${format}` });
          continue;
        }
        if (message.delivery === "background") {
          // Firefox extension messages support structured cloning of Blobs.
          const blob = new Blob([output], { type: mimeTypes[format] });
          if (!blob.size || blob.size > 128 * 1024 * 1024) throw new Error("Invalid generated file size.");
          results.push({ format, ok: true, filename: `${name}.${format}`, blob });
          continue;
        }
        if (format === "md") {
          // Chromium extension messages use JSON, so transfer Markdown in bounded chunks.
          const bytes = typeof output === "string" ? new TextEncoder().encode(output) : output;
          if (bytes.length > 128 * 1024 * 1024) throw new Error("Generated file exceeded its size limit.");
          const token = String(++nextFileToken);
          generatedFiles.set(token, bytes);
          setTimeout(() => generatedFiles.delete(token), 300000);
          results.push({ format, ok: true, filename: `${name}.${format}`, token, size: bytes.length });
          continue;
        }
        downloadFile(new Blob([output], { type: mimeTypes[format] }), `${name}.${format}`);
        results.push({ format, ok: true, filename: `${name}.${format}` });
      } catch (error) {
        results.push({ format, ok: false, error: error?.message || "Export failed." });
      }
    }
    return Array.isArray(message.formats) ? { results } : results[0];
  }

  api.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!isPopupSender(sender)) return;
    if (message?.type === "texport-export-v2-chunk") {
      const bytes = generatedFiles.get(message.token);
      const offset = message.offset;
      if (!bytes || !Number.isInteger(offset) || offset < 0 || offset >= bytes.length) {
        sendResponse({ ok: false, error: "Export transfer expired. Try exporting again." });
      } else {
        const chunk = bytes.subarray(offset, Math.min(offset + 32768, bytes.length));
        let binary = "";
        for (let i = 0; i < chunk.length; i += 8192) {
          binary += String.fromCharCode(...chunk.subarray(i, i + 8192));
        }
        sendResponse({ ok: true, data: btoa(binary) });
      }
      return;
    }
    if (message?.type === "texport-export-v2-release") {
      generatedFiles.delete(message.token);
      sendResponse({ ok: true });
      return;
    }
    if (message?.type !== "texport-export-v2") return;
    exportProject(message).then(result => sendResponse({ ok: true, ...result }), error => {
      sendResponse({ ok: false, error: error?.message || "Export failed." });
    });
    return true;
  });
})(globalThis);
