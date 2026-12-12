const extensionApi = typeof browser !== "undefined" ? browser : chrome;
const firefoxBackground = typeof browser !== "undefined" &&
  typeof browser.runtime?.getBrowserInfo === "function";
const nameElement = document.getElementById("project-name");
const idElement = document.getElementById("project-id");
const statusElement = document.getElementById("status");
const previewFormat = document.getElementById("preview-format");
const projectArchiveFormat = document.getElementById("project-archive-format");
const buttons = {
  preview: document.getElementById("preview-export"),
  source: document.getElementById("download-source"),
  pdf: document.getElementById("download-pdf"),
  all: document.getElementById("download-all"),
  docx: document.getElementById("export-docx"),
  md: document.getElementById("export-md"),
  html: document.getElementById("export-html")
};

let project = null;
let activeTab = null;
const pending = new Map();
const generatedUrls = new Map();
let allRequested = false;

let errorTimer;
function setStatus(message, error = false) {
  clearTimeout(errorTimer);
  statusElement.textContent = message;
  statusElement.classList.toggle("error", error);
  if (error) errorTimer = setTimeout(() => setStatus(""), 6000);
}

function setBusy(busy) {
  for (const button of Object.values(buttons)) button.disabled = busy || !project;
  projectArchiveFormat.disabled = busy || !project;
}

function projectName(tabTitle, id) {
  const branding = /(?:^|[-–—|:]\s*)(?:Overleaf(?:,\s*Online LaTeX Editor)?|Online LaTeX Editor[\s,|:–—-]+Overleaf)\s*$/i;
  const title = (tabTitle || "").replace(branding, "").trim();
  return title || `Project ${id}`;
}

function safeDownloadName(name) {
  return String(name || "Overleaf Project")
    .replace(/[\\/:*?"<>|\p{Cc}\p{Bidi_Control}]/gu, "_")
    .replace(/[. ]+$/g, "")
    .trim() || "Overleaf Project";
}

function readPdfDownloadLink() {
  // Overleaf's PDF toolbar link contains the current build ID and download query.
  const toolbarLink = document.querySelector("a.pdf-toolbar-btn[download][href]");
  const toolbarHref = toolbarLink?.getAttribute("href");
  const link = toolbarHref && toolbarHref !== "#"
    ? toolbarLink
    : document.querySelector('a[download][href*="/download/project/"][href*="output.pdf"]');
  return link?.href || null;
}

async function getPdfDownloadUrl() {
  const [result] = await extensionApi.scripting.executeScript({
    target: { tabId: activeTab.id },
    func: readPdfDownloadLink
  });
  const value = result?.result;
  if (!value) {
    throw new Error("PDF unavailable. Compile the project and show its PDF preview, then try again.");
  }
  const url = new URL(value, project.sourceUrl);
  const projectPath = `/download/project/${project.id}`;
  const sameProject = url.origin === new URL(project.sourceUrl).origin &&
    url.pathname.startsWith(`${projectPath}/`) &&
    /^(?:\/build\/[\w-]+)?\/output\/output\.pdf$/.test(url.pathname.slice(projectPath.length));
  const zonedProject = /^\/zone\/[\w-]+\/project\/([\w-]+)\/user\/[\w-]+\/build\/[\w-]+\/output\/output\.pdf$/
    .exec(url.pathname)?.[1];
  const compileHost = url.origin === "https://compiles.overleafusercontent.com" &&
    (/^\/cached\/[\w-]+(?:\/output\.pdf)?$/.test(url.pathname) || zonedProject === project.id);
  if (url.username || url.password || (!sameProject && !compileHost)) {
    throw new Error("The PDF download link is not ready. Compile the project and try again.");
  }
  return url.href;
}

async function startDownload(kind) {
  const label = kind === "zip" ? "Source ZIP" : "PDF";
  const url = kind === "zip" ? project.sourceUrl : await getPdfDownloadUrl();
  const extension = kind === "zip" ? "zip" : "pdf";
  const options = { url, filename: `${safeDownloadName(nameElement.textContent)}.${extension}` };
  // Firefox uses separate cookie jars for container and private tabs.
  if (activeTab.cookieStoreId) {
    if (activeTab.incognito) {
      options.incognito = true;
    } else if (activeTab.cookieStoreId !== "firefox-default") {
      options.cookieStoreId = activeTab.cookieStoreId;
    }
  }
  const id = await extensionApi.downloads.download(options);
  if (typeof id !== "number") throw new Error(`${label} could not be started.`);
  pending.set(id, label);
  return id;
}

async function download(kinds) {
  if (!project) return;
  allRequested = false;
  setBusy(true);
  setStatus("Starting download…");

  const results = await Promise.allSettled(kinds.map(startDownload));
  const failures = results.filter(result => result.status === "rejected");
  if (failures.length) {
    const started = results.length - failures.length;
    const reason = failures[0].reason?.message || "Download failed. Check your Overleaf session and try again.";
    setStatus(`${started ? `${started} download started. ` : ""}${reason}`, true);
  } else {
    setStatus(`${kinds[0] === "zip" ? "Source ZIP" : "PDF"} started. Check browser downloads.`);
  }
  setBusy(false);
}

async function injectExportScript(injection) {
  const injections = await extensionApi.scripting.executeScript({
    target: { tabId: activeTab.id },
    ...injection
  });
  const injectionError = injections?.find(item => item.error)?.error;
  if (injectionError) throw new Error(`Converter could not run: ${injectionError.message || injectionError}`);
}

async function sendConversion(selection) {
  // Firefox resolves paths without a leading slash relative to this popup.
  const files = ["/src/export/conversion-core.js", "/src/export/export-formats.js"];
  if (selection.archiveFormat) {
    files.push("/src/export/project-archive.js", "/src/export/project-export.js");
  }
  files.push("/src/export/convert-page.js");
  await injectExportScript({ files });
  const result = await extensionApi.tabs.sendMessage(activeTab.id, {
    type: selection.archiveFormat ? "texport-export-archive" : "texport-export-v2",
    id: project.id,
    delivery: firefoxBackground ? "background" : "page",
    ...selection,
    projectName: nameElement.textContent
  });
  if (!result?.ok) throw new Error(result?.error || "Export failed.");
  return result;
}

async function startConvertedDownload(result) {
  if (!["docx", "md", "html"].includes(result.format)) {
    throw new Error("Converter returned an unknown file format.");
  }
  if (firefoxBackground) {
    const reply = await extensionApi.runtime.sendMessage({
      type: "texport-save-generated",
      blob: result.blob,
      filename: result.filename,
      format: result.format,
      incognito: !!activeTab.incognito
    });
    if (!reply?.ok || typeof reply.id !== "number") {
      throw new Error(reply?.error || `${result.format.toUpperCase()} download could not be started.`);
    }
    pending.set(reply.id, result.format.toUpperCase());
  } else if (result.format === "md") {
    await startMarkdownDownload(result);
  }
}

async function startMarkdownDownload(result) {
  if (typeof result.token !== "string" || !Number.isSafeInteger(result.size) || result.size <= 0 || result.size > 128 * 1024 * 1024 ||
      !result.filename?.endsWith(".md")) {
    throw new Error("Markdown export did not return a valid file.");
  }
  try {
    const parts = [];
    for (let offset = 0; offset < result.size; offset += 32768) {
      const chunk = await extensionApi.tabs.sendMessage(activeTab.id, {
        type: "texport-export-v2-chunk", token: result.token, offset
      });
      if (!chunk?.ok || typeof chunk.data !== "string" || chunk.data.length > 43692) {
        throw new Error(chunk?.error || "Markdown transfer failed.");
      }
      const binary = atob(chunk.data);
      const expected = Math.min(32768, result.size - offset);
      if (binary.length !== expected) throw new Error("Markdown transfer was incomplete.");
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      parts.push(bytes);
    }
    const url = URL.createObjectURL(new Blob(parts, { type: "text/markdown;charset=utf-8" }));
    try {
      const options = { url, filename: result.filename };
      if (activeTab.incognito) options.incognito = true;
      const id = await extensionApi.downloads.download(options);
      if (typeof id !== "number") throw new Error("Markdown download could not be started.");
      generatedUrls.set(id, url);
      pending.set(id, "Markdown");
      return id;
    } catch (error) {
      URL.revokeObjectURL(url);
      throw error;
    }
  } finally {
    // Release the temporary copy held in the Overleaf tab even on failure.
    await extensionApi.tabs.sendMessage(activeTab.id, {
      type: "texport-export-v2-release", token: result.token
    }).catch(() => {});
  }
}

async function exportConverted(format) {
  if (!project) return;
  allRequested = false;
  setBusy(true);
  setStatus(`Converting project to ${format.toUpperCase()}…`);
  try {
    const result = await sendConversion({ format });
    await startConvertedDownload(result);
    setStatus(`${result.filename} download started. Complex LaTeX may need cleanup.`);
  } catch (error) {
    setStatus(error?.message || "Export failed. Reload the Overleaf tab and try again.", true);
  } finally {
    setBusy(false);
  }
}

async function downloadArchive(formats, archiveFormat) {
  setStatus("Preparing project archive…");
  try {
    const { filename, included, errors } = await sendConversion({ formats, archiveFormat });
    setStatus(errors.length
      ? `${filename} requested with ${included} of ${formats.length} files. See export-errors.txt for details.`
      : `${filename} requested. Check browser downloads.`, errors.length > 0);
  } catch (error) {
    setStatus(error?.message || "Could not download the project archive.", true);
  }
}

async function downloadAll() {
  if (!project) return;
  allRequested = true;
  setBusy(true);
  const formats = selectedDownloadFormats();
  const archiveFormat = projectArchiveFormat.value;
  if (["zip", "tar", "tar.gz"].includes(archiveFormat)) {
    try {
      await downloadArchive(formats, archiveFormat);
    } finally {
      setBusy(false);
    }
    return;
  }
  const direct = formats.filter(format => format === "zip" || format === "pdf");
  const converted = formats.filter(format => format !== "zip" && format !== "pdf");
  setStatus("Starting selected downloads…");
  let started = 0;
  const errors = [];

  async function startConversions() {
    const { results } = await sendConversion({ formats: converted });
    for (const format of converted) {
      const result = Array.isArray(results) && results.find(item => item?.format === format);
      try {
        if (!result?.ok) throw new Error(result?.error || "Conversion did not finish.");
        await startConvertedDownload(result);
        started++;
      } catch (error) {
        errors.push(`${formatLabels[format]}: ${error?.message || "Export failed."}`);
      }
    }
  }

  const jobs = direct.map(format => startDownload(format).then(() => {
    started++;
  }).catch(error => {
    errors.push(`${formatLabels[format]}: ${error?.message || "Download failed."}`);
  }));
  if (converted.length) {
    jobs.push(startConversions().catch(error => {
      errors.push(`${converted.map(format => formatLabels[format]).join(", ")}: ${error?.message || "Export failed."}`);
    }));
  }
  await Promise.all(jobs);
  const success = formats.length === 5
    ? "All five downloads started."
    : `${started} ${started === 1 ? "download" : "downloads"} started.`;
  setStatus(errors.length
    ? `${started} of ${formats.length} downloads started. ${errors.join(" ")}`
    : `${success} Check browser downloads.`, errors.length > 0);
  setBusy(false);
}

extensionApi.downloads.onChanged.addListener(delta => {
  if (delta.state?.current === "complete" || delta.state?.current === "interrupted") {
    const url = generatedUrls.get(delta.id);
    if (url) {
      URL.revokeObjectURL(url);
      generatedUrls.delete(delta.id);
    }
  }
  const label = pending.get(delta.id);
  if (!label || !delta.state) return;
  if (delta.state.current === "interrupted") {
    pending.delete(delta.id);
    setStatus(`${label} download failed. Open the project in Overleaf and try its download button.`, true);
  } else if (delta.state.current === "complete") {
    pending.delete(delta.id);
    if (pending.size === 0 && !allRequested && !statusElement.classList.contains("error")) {
      setStatus("Download complete.");
    }
  }
});

buttons.preview.addEventListener("click", async () => {
  if (!project || buttons.preview.disabled) return;
  setBusy(true);
  setStatus("Preparing preview…");
  try {
    await sendConversion({ format: previewFormat.value, delivery: "preview" });
    setStatus("Preview ready in the Overleaf tab.");
  } catch (error) {
    setStatus(error?.message || "Could not open the preview.", true);
  } finally {
    setBusy(false);
  }
});

buttons.source.addEventListener("click", async () => {
  if (!project) return;
  setBusy(true);
  setStatus("Preparing LaTeX source…");
  try {
    await injectExportScript({ files: ["/src/export/conversion-core.js", "/src/export/convert-page.js"] });
    const result = await extensionApi.tabs.sendMessage(activeTab.id, { type: "texport-download-source", id: project.id });
    if (!result?.ok) throw new Error(result?.error || "Source download failed.");
    setStatus(`${result.filename} download requested.`);
  } catch (error) {
    setStatus(error.message || "Source download failed.", true);
  } finally {
    setBusy(false);
  }
});
buttons.pdf.addEventListener("click", () => download(["pdf"]));
buttons.all.addEventListener("click", downloadAll);
for (const format of ["docx", "md", "html"]) {
  buttons[format].addEventListener("click", () => exportConverted(format));
}

const bulkButton = document.getElementById("download-projects");
bulkButton.addEventListener("click", async () => {
  const archiveFormat = document.getElementById("archive-format").value;
  bulkButton.disabled = true;
  try {
    await injectExportScript({
      files: [
        "/src/export/conversion-core.js", "/src/export/export-formats.js",
        "/src/export/project-archive.js", "/src/export/project-export.js", "/src/export/bulk-export.js"
      ]
    });
    const styles = getComputedStyle(document.documentElement);
    const palette = Object.fromEntries([
      "--text", "--background", "--surface", "--border", "--muted", "--accent",
      "--hover-border", "--hover-surface", "--error", "--primary", "--primary-hover"
    ].map(property => [property, styles.getPropertyValue(property).trim()]));
    await injectExportScript({
      func: (format, appearance) => { void globalThis.startTeXportBulkExport(format, appearance); },
      args: [archiveFormat, { scheme: styles.colorScheme, palette }]
    });
    window.close();
  } catch (error) {
    setStatus(error.message || "Could not start bulk export.", true);
  } finally {
    bulkButton.disabled = false;
  }
});

(async () => {
  try {
    const [tab] = await extensionApi.tabs.query({ active: true, currentWindow: true });
    if (/^https:\/\/(?:www\.)?overleaf\.com\/project\/?(?:[?#].*)?$/.test(tab?.url)) {
      activeTab = tab;
      nameElement.textContent = "Overleaf project list";
      document.querySelector(".actions").hidden = true;
      document.getElementById("bulk-actions").hidden = false;
      bulkButton.disabled = false;
      setStatus("Keep this tab open while your projects export.");
      return;
    }
    project = getProjectFromUrl(tab?.url);
    if (!project) {
      nameElement.textContent = "No Overleaf project open";
      setStatus("Open the Overleaf project list or a project editor.");
      return;
    }
    activeTab = tab;
    nameElement.textContent = projectName(tab.title, project.id);
    idElement.textContent = project.id;
    setBusy(false);
    setStatus("Ready to download.");
  } catch {
    nameElement.textContent = "Cannot read this tab";
    setStatus("Open an Overleaf project and try again.", true);
  }
})();
