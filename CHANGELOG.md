# Changelog

## Unreleased

### Project exports

- **Download source** saves the main LaTeX file under its source filename. The single-project combined download still offers the full Overleaf source ZIP.
- Preview HTML, Markdown, and Word in the editor before downloading. Save selected formats as separate files or bundle them in a ZIP, TAR, or gzip-compressed TAR archive.
- Preserve titles, heading hierarchy, captions, nested lists, and supported tables across conversions. Word also preserves common equations, footnotes, and hyperlinks as editable content.

### Bulk downloads

- Search and select projects, choose formats, and download one archive with a folder per project. The LaTeX source option writes the main file as `<project name>.tex`.
- Stop a backup and save the prepared folders, or retry failed formats after a completed run. The CSV report lists per-project results and the archives requested across attempts.
- Fix Firefox errors when opening the bulk picker and creating ZIP archives.

### Security and development

- Validate project origins, download URLs, extension messages, ZIP headers, and embedded images. Bound conversion work and keep generated download links outside the shared page DOM.
- Run tests and package the extension in GitHub Actions using actions pinned to commit hashes. The package includes the extension code, manifest, runtime icons, and MIT license.

## 1.0.0

- First public release of TeXport for Firefox and Chromium browsers.
- Export an individual Overleaf project as source ZIP, PDF, Word, Markdown, or HTML.
- Back up the Overleaf project list with a ZIP, TAR, or gzip-compressed TAR archive for each project.
- Customize the popup appearance and the formats included in single-project downloads.
