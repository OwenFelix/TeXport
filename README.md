# TeXport

TeXport exports LaTeX source, PDF, Word, Markdown, and HTML from Overleaf. Download a project's main `.tex` file from the editor, preview a conversion, or export several projects into one archive with a folder for each project.

[Changelog](CHANGELOG.md) · [MIT license](LICENSE)

## Install from source

Download or clone this repository. No build step or npm install is required.

| Browser | Installation |
| --- | --- |
| Chrome or Chromium 121+ | Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the repository root. |
| Firefox 121+ | Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on**, and select the root `manifest.json`. Firefox removes temporary add-ons when it restarts. |

## Back up selected projects

1. Sign in and open your [Overleaf project list](https://www.overleaf.com/project).
2. Open TeXport and use **Archive format** to choose ZIP (`.zip`), TAR (`.tar`), or gzip-compressed TAR (`.tar.gz`). ZIP is the default.
3. Click **Choose projects**. The popup closes and the picker opens in the Overleaf tab. Search by project name and check the projects you want, or click **Select all projects**. Selections stay checked when you change the search.
4. Under **File formats**, leave checked the formats you want in each archive. All five are checked when the picker opens.
5. Click **Download selected projects**, then keep the Overleaf tab open until the progress panel finishes.

The extension reads every page of your project list, including shared and archived projects returned by Overleaf. The backup downloads as `TeXport-backup.zip`, `TeXport-backup.tar`, or `TeXport-backup.tar.gz`. Folders and files use the project name. If names collide, TeXport numbers the folders, for example `Paper (2)`. TeXport replaces characters that are unsafe in filenames and shortens names only when they exceed file or folder name limits.

| File in each project folder | Contents |
| --- | --- |
| `.tex` | Original bytes of the main LaTeX file. Included chapters and uploaded assets are separate project files and are omitted. |
| `.pdf` | PDF produced by asking Overleaf to compile the project. |
| `.docx` | Editable Word document. |
| `.md` | Markdown document with supported images embedded. |
| `.html` | Standalone HTML document with supported images embedded. |
| `export-errors.txt` | Details of missing formats, included when the archive is partial. |

For example, selecting LaTeX source and PDF for a project named `Paper` produces `Paper/Paper.tex` and `Paper/Paper.pdf` inside the backup. TeXport processes up to two projects at a time. Within each project, the source-based formats share one source download per attempt, and PDF compilation can run alongside it.

If a format fails, the project folder includes the successful files and `export-errors.txt`. If every format fails, the CSV report records the errors. Keep the progress panel open and click **Retry failed exports** to request the missing formats. Recovery archives use the attempt number in the filename, such as `TeXport-backup-retry-1.zip`. Keep them alongside the original backup.

Click **Stop backup** to skip the remaining work. If any folders are ready, click **Download prepared archive** to save them in an archive with a `-partial` suffix.

Click **Download CSV report** in the progress panel after a backup, retry, or stop. The report lists each selected project's name, ID, folder, requested archive filenames, and per-format results and errors. After a retry, it includes both the original and recovery archives. Use your browser's download history to confirm which files arrived.

## Export a single project

Open a project in the Overleaf editor, then use the popup to download the main LaTeX source file (`.tex`) or export PDF, Word (`.docx`), Markdown (`.md`), or HTML (`.html`). For **Download PDF**, compile the project and keep its PDF preview visible.

TeXport looks for `main.tex` in the project root, then in subfolders. For other filenames it looks for a `\documentclass` declaration, falling back to the first `.tex` file in the source archive. **Download source** keeps the selected file’s original name and contents, including comments and `\input` directives. To get the complete source tree and uploaded assets in one ZIP, open **Formats for Download all**, select only **Source ZIP**, choose **Separate files** under **Download as**, and click **Download selected**.

Use **Preview format** and **Preview file** to inspect a converted export in the Overleaf tab. HTML opens as a rendered page, Markdown shows its source with embedded image data shortened, and Word shows a text preview. Click **Download file** in the preview to save that export.

Use **Download as** to choose **Separate files**, **ZIP archive**, **TAR archive**, or **Gzip-compressed TAR** for **Download all**. If you choose fewer formats in settings, the button becomes **Download selected** and uses only those formats. The archive is named after the project with a `-backup` suffix. If PDF is selected, the archive workflow asks Overleaf to compile it. When only some exports succeed, the archive includes the available files and `export-errors.txt`.

Word, Markdown, and HTML are generated locally from the same parsed LaTeX document. They preserve titles, author and date lines, the abstract, headings, nested lists, captions, and supported tables. Markdown uses standard table syntax for simple tables with headers and embedded HTML when it needs to preserve merged cells or tables without headers. Use a Markdown viewer that supports tables and embedded HTML to see both.

Word also exports common equations and footnotes as editable Word content. Custom macros, package-specific layouts, advanced tables, and bibliographies may need manual cleanup. Use PDF for the exact compiled page layout.

## Popup settings

Open the gear menu in the top-right corner of the popup.

- **Appearance** offers **Light** (default), **Dark**, and **Match system**.
- **Compact layout** reduces spacing and hides export descriptions.
- **Formats for Download all** controls the combined download button for a single project. All five formats are selected by default.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Export controls are disabled | Open the project list or a project editor on `https://www.overleaf.com` or `https://overleaf.com`. |
| A project folder is missing from the bulk archive | Check the CSV report for that project. If all requested formats failed, the project has no folder in the archive. |
| An archive is missing a PDF | Read `export-errors.txt` and check whether the project compiles in the editor. |
| Overleaf returns an access or rate-limit error | Check that your session is still signed in and that you can open the project. For HTTP 429, wait before retrying. |
| Project discovery or PDF export breaks after an Overleaf update | Bulk export relies on Overleaf's authenticated web endpoints, which may change. Include the error and browser version in a GitHub issue. |

## Privacy

The extension uses your existing Overleaf browser session. It does not store passwords or session cookies or send documents to a third-party conversion service. Browser permissions let it access the active Overleaf tab, run export code there, and start downloads. Compiling a PDF runs on Overleaf. Popup appearance and single-project download preferences are saved locally in the extension. Previews and CSV reports are generated locally.

## Development

Use Node.js 22 or later to run the automated tests. No dependencies need to be installed.

```sh
node --test
```

| Path | Purpose |
| --- | --- |
| [`manifest.json`](manifest.json) | Browser entry points and permissions. Load the repository root as the extension. |
| [`images/`](images/) | TeXport logo and browser icons. |
| [`src/popup/`](src/popup/) | Popup UI, project URL handling, and export dispatch. |
| [`src/export/`](src/export/) | Bulk export, LaTeX conversion, and archive generation. |
| [`src/background/`](src/background/) | Browser-managed download handling for generated files in Firefox. |
| [`tests/`](tests/) | Tests for popup behavior, previews, conversion, download handling, bulk archives, and reports. |
| [`.github/workflows/ci.yml`](.github/workflows/ci.yml) | GitHub Actions workflow for tests and packaging. |

The **TeXport CI** workflow runs on pushes, pull requests, and manual dispatch. Successful runs publish a **TeXport** artifact containing `TeXport.zip`. Extract the extension ZIP and use the installation steps above.

### Browser smoke test

1. Reload the extension and open a compiled project. Export each format and try **Download selected** with a subset of formats, both as separate files and in each archive format.
2. Open each converted preview. Check that opening the preview starts no download and that **Download file** saves the export shown in the preview.
3. From an account with at least two projects, search and select a subset of projects and formats. Verify that one archive contains exactly the selected project folders and available selected files. Use **Select all projects** to test a complete backup in each archive format.
4. Include a project that fails to compile and select both **LaTeX source (.tex)** and **PDF**. Verify that its main source file arrives and its folder contains `export-errors.txt`. Fix the compile error, then use **Retry failed exports** and verify that the recovery archive contains the PDF.
5. Download the CSV report before and after the retry. Check the per-format results and compare the requested archive filenames with the browser's download history.

## Contributing

For a code change, run `node --test` and exercise the affected popup or export flow in the browser. In your pull request, describe the user-visible change, the checks you ran, and which browser you used.

Bug reports and pull requests are welcome. For export issues, include your browser version, the export mode and format, and the error text. If needed, attach a small LaTeX example you can share publicly. Remove private document content, cookies, and session tokens from reports.

## License

[MIT](LICENSE). This is an independent project.
