(function (root) {
  "use strict";

  const core = root.TeXportConverter;
  const exports = root.TeXportExports;

  async function requestBytes(path, limit, body, backupSignal) {
    backupSignal?.throwIfAborted();
    const csrf = document.querySelector('meta[name="ol-csrfToken"]')?.content;
    if (body !== undefined && !csrf) throw new Error("Sign in to Overleaf and reopen the project.");
    const request = new AbortController();
    const abort = () => request.abort(backupSignal.reason);
    backupSignal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => request.abort(), 180000);
    const options = { mode: "same-origin", credentials: "same-origin", signal: request.signal };
    if (body !== undefined) {
      options.method = "POST";
      options.redirect = "error";
      options.headers = { "Content-Type": "application/json", "X-CSRF-Token": csrf };
      options.body = JSON.stringify(body);
    }
    try {
      const response = await fetch(path, options);
      if (!response.ok) throw new Error(`Overleaf returned HTTP ${response.status}.`);
      return await core.readBounded(response.body, limit);
    } finally {
      clearTimeout(timer);
      backupSignal?.removeEventListener("abort", abort);
    }
  }

  async function requestJson(path, body, signal) {
    const bytes = await requestBytes(path, 4 * 1024 * 1024, body, signal);
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  async function getPdf(id, signal) {
    const editorId = crypto.randomUUID();
    const result = await requestJson(`/project/${id}/compile?file_line_errors=true`, {
      editorId, check: "silent", incrementalCompilesEnabled: true
    }, signal);
    const pdf = result.outputFiles?.find(file => file.path === "output.pdf");
    if (typeof pdf?.build !== "string" || !/^[\w-]+$/.test(pdf.build)) {
      throw new Error(`No PDF was produced (${result.status || "unknown compile status"}).`);
    }
    const params = new URLSearchParams({ editorId });
    if (result.clsiServerId) params.set("clsiserverid", result.clsiServerId);
    const bytes = await requestBytes(`/download/project/${id}/build/${pdf.build}/output/output.pdf?${params}`,
      256 * 1024 * 1024, undefined, signal);
    if (new TextDecoder().decode(bytes.subarray(0, 5)) !== "%PDF-") {
      throw new Error("Overleaf did not return a PDF.");
    }
    return bytes;
  }

  const converters = { docx: exports.docx, md: exports.markdown, html: exports.html };
  const conversionFormats = Object.keys(converters);

  async function getSource(id, signal) {
    const source = await requestBytes(`/Project/${id}/download/zip`, 256 * 1024 * 1024, undefined, signal);
    // Check the end record independently so ZIP64 sources can still be backed up.
    const view = new DataView(source.buffer);
    for (let offset = source.length - 22; offset >= Math.max(0, source.length - 65557); offset--) {
      if (view.getUint32(offset, true) === 0x06054b50 &&
          offset + 22 + view.getUint16(offset + 20, true) === source.length) return source;
    }
    throw new Error("Overleaf did not return a complete source ZIP.");
  }

  const filenameEncoder = new TextEncoder();
  const maxPathPartBytes = 255;

  function truncateName(name, maxBytes) {
    let size = 0;
    let result = "";
    for (const character of name) {
      size += filenameEncoder.encode(character).length;
      if (size > maxBytes) break;
      result += character;
    }
    return safeProjectTitle(result);
  }

  function safeProjectTitle(name) {
    const title = String(name || "").normalize("NFC").replace(/[<>:"/\\|?*\p{Cc}\p{Bidi_Control}]/gu, "_")
      .trim().replace(/[. ]+$/, "") || "Overleaf Project";
    const device = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])$/i.test(title.split(".")[0].trimEnd());
    return device ? `_${title}` : title;
  }

  async function exportProject(project, signal) {
    const { id, name, basename, remaining, files, errors } = project;
    async function add(format, produce) {
      signal.throwIfAborted();
      try {
        const result = await produce();
        signal.throwIfAborted();
        files[`${basename}.${format}`] = result;
        remaining.delete(format);
        return result;
      } catch (error) {
        signal.throwIfAborted();
        errors.push(`${format.toUpperCase()}: ${error.message}`);
      }
    }

    async function exportSourceFormats() {
      const source = remaining.has("zip") ? await add("zip", () => getSource(id, signal)) : files[`${basename}.zip`];
      const conversions = conversionFormats.filter(format => remaining.has(format));
      const wantsTex = remaining.has("tex");
      if (wantsTex || conversions.length) {
        try {
          if (remaining.has("zip")) throw new Error("Source ZIP unavailable.");
          // Conversions need the source as input even when it is absent from the archive.
          const input = source ?? await getSource(id, signal);
          const zip = await core.readZip(input.buffer);
          if (wantsTex) await add("tex", async () => (await core.getMainSource(zip)).bytes);
          if (!conversions.length) return;
          const { main, text, preamble } = await core.getProjectText(zip);
          signal.throwIfAborted();
          let blocks;
          for (const format of conversions) {
            await add(format, () => {
              blocks ??= core.parseBlocks(text, { preamble });
              if (!blocks.length) throw new Error("The main .tex document has no convertible content.");
              return converters[format](blocks, zip, main, name);
            });
          }
        } catch (error) {
          signal.throwIfAborted();
          const affected = remaining.has("tex") ? ["tex", ...conversions] : conversions;
          errors.push(`${affected.map(format => format.toUpperCase()).join(", ")}: ${error.message}`);
        }
      }
    }

    await Promise.all([
      exportSourceFormats(),
      remaining.has("pdf") && add("pdf", () => getPdf(id, signal))
    ]);
  }

  root.TeXportProjectExport = { requestJson, exportProject, safeProjectTitle, truncateName, maxPathPartBytes };
})(globalThis);
