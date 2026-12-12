const themeSelect = document.getElementById("theme");
const savedTheme = localStorage.getItem("texport-theme");
const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
const compactToggle = document.getElementById("compact-popup");
const formatOptions = Array.from(document.querySelectorAll("#download-formats input"));
const formatLabels = { zip: "Source ZIP", pdf: "PDF", docx: "Word", md: "Markdown", html: "HTML" };

function selectedDownloadFormats() {
  return formatOptions.filter(option => option.checked).map(option => option.value);
}

function updateDownloadFormats() {
  const formats = selectedDownloadFormats();
  for (const option of formatOptions) {
    option.disabled = option.checked && formats.length === 1;
  }
  const action = formats.length === formatOptions.length ? "Download all" : "Download selected";
  document.getElementById("download-all").textContent =
    `${action} · ${formats.map(format => formatLabels[format]).join(", ")}`;
}

const savedFormats = localStorage.getItem("texport-download-formats")?.split(",");
if (formatOptions.some(option => savedFormats?.includes(option.value))) {
  for (const option of formatOptions) option.checked = savedFormats.includes(option.value);
}
updateDownloadFormats();
document.getElementById("download-formats").addEventListener("change", () => {
  localStorage.setItem("texport-download-formats", selectedDownloadFormats().join(","));
  updateDownloadFormats();
});

function applyCompactLayout() {
  document.documentElement.classList.toggle("compact", compactToggle.checked);
}

compactToggle.checked = localStorage.getItem("texport-compact-popup") === "true";
applyCompactLayout();
compactToggle.addEventListener("change", () => {
  localStorage.setItem("texport-compact-popup", String(compactToggle.checked));
  applyCompactLayout();
});

function applyTheme(theme) {
  document.documentElement.dataset.theme =
    theme === "system" ? (systemTheme.matches ? "dark" : "light") : theme;
  themeSelect.value = theme;
}

applyTheme(["light", "dark", "system"].includes(savedTheme) ? savedTheme : "light");

themeSelect.addEventListener("change", () => {
  applyTheme(themeSelect.value);
  localStorage.setItem("texport-theme", themeSelect.value);
});

systemTheme.addEventListener("change", () => {
  if (themeSelect.value === "system") applyTheme("system");
});

const settings = themeSelect.closest("details");
settings.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && settings.open && !event.defaultPrevented) {
    event.preventDefault();
    settings.open = false;
    settings.querySelector("summary").focus();
  }
});
