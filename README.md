# Table Copy

[![Tests](https://github.com/asenju/table-copy-extension/actions/workflows/tests.yml/badge.svg?branch=main)](https://github.com/asenju/table-copy-extension/actions/workflows/tests.yml)

Copy a table from a web page into a spreadsheet, a Markdown document, or a script. This Chrome extension lets you preview the rows, choose columns, and copy or download the result as TSV, CSV, JSON, or Markdown.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/preview.png">
  <img src="docs/demo.gif" alt="Table Copy leaves out the Trip column and copies three columns from a sample train timetable as TSV.">
</picture>

## Install in Chrome

1. [Download Table Copy for Chrome](https://github.com/asenju/table-copy-extension/releases/latest/download/table-copy.zip) and extract the ZIP, or clone this repository. There’s no build step.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the folder containing `manifest.json`.
4. Open Chrome’s Extensions menu and pin **Table Copy** for quick access.

To update the extension, reload it on `chrome://extensions`, then reload any tabs where you were using it.

## Copy your first table

1. Open a web page with a table. Click **Table Copy** in the toolbar. It looks for tables as it opens.
2. Select a result to preview it. If the page has one table, it’s already selected. Open **Columns** to leave out fields you don’t need.
3. Click **Copy TSV** and paste into a spreadsheet. Tabs separate the columns, so each value lands in its own cell.

For a file, press **1** for TSV, **2** for CSV, **3** for JSON, or **4** for Markdown while the popup is open. The **Download** button shows the selected format. Press **Enter** to copy instead. Copying in a different format also changes your preferred download format.

You can also press **Alt+T**, or choose **Pick on page**, to select a table on the page. Hover to preview, click to select, then open the popup to export. Press **Esc** to cancel. The page’s own links work as usual at all other times. To copy a whole table directly, right-click a cell and choose **Copy table here**. If Table Copy can’t tell which table you meant, it asks you to click the one you want. If the table is inside a frame, open that frame in its own tab.

## Capture more rows

Table Copy recognizes HTML tables, ARIA grids, repeated rows built with `div` elements, and some card layouts. It can also search open and closed shadow roots. Check the preview on unfamiliar sites. The extension infers columns from the page structure and can only read rows the page renders.

For **infinite scroll**, look for **scroll to capture**. Scroll through the list to load more rows. On grids that expose row numbers, the popup can flag gaps. Scroll back over missing rows. **Refresh detection** keeps captured rows in the same document.

For **multiple pages**, choose **Capture all pages** when it appears. Table Copy clicks the site’s **Next** or **Load more** button repeatedly and checks for changes. If the site doesn’t show page numbers, the first visible page counts as page 1. Choose **Stop and keep rows** to export a partial result.

Capture pauses at 50,000 data rows or about 16 MiB of row data and record identifiers. The default limit is 50 clicks. Change **Maximum Next clicks** in **Settings** to any value from 1 to 200.

Export before you reload the page, navigate away, close the tab, or choose **Clear captured rows**.

## Settings

Open **Settings** from the popup. **Reset to defaults** restores the preferences.

| Setting | What it changes |
| --- | --- |
| Popup | Search appears when a page has more than five tables. You can expand the preview or disable keyboard shortcuts. Automatic scrolling and saved column choices are off by default. |
| Duplicate rows | By default, capture checks record identifiers when available, then rows and links. **Keep all** preserves repeated entries. **Remove exact matches** compares every cell and link. |
| Rows and headers | Override detected headings, omit the header, or limit the range of data rows. Both endpoints count. Leave the last row blank to continue to the end. For headerless tables, JSON and Markdown use generated names and keep the first record. |
| Include links | By default, Markdown keeps links and JSON adds fields such as `Product_url` when a cell contains a link. Turn this off to export text alone. |
| Spreadsheet-safe text | This option adds an apostrophe before potential formulas in TSV and CSV. It’s off by default. |
| Files | Excel-compatible CSV adds a UTF-8 byte order mark and lets you choose commas or semicolons. Custom filenames can include `{table}`, `{site}`, and `{date}`. |

## Privacy and permissions

Table Copy processes rows in the current tab. It doesn’t upload them or save them in extension storage. A copy goes to your clipboard, and a download goes to a file. Before sharing an export, check for private values and links, including any information in URL parameters.

| Chrome permission | Why Table Copy uses it |
| --- | --- |
| `activeTab` | Get temporary access to the tab where you use the toolbar, shortcut, or context menu. |
| `scripting` | Run the table detector in that tab. |
| `clipboardWrite` | Copy the formatted result to the clipboard. |
| `storage` | Save preferences locally. If you enable **Remember column picks**, Table Copy stores your column choices with a hash of the site and table structure. |
| `contextMenus` | Add **Copy table here** to the right-click menu. |

The extension requests no permanent access to websites. Chrome restricts extensions on internal pages such as `chrome://extensions`.

## Development

Run `npm test` with Node.js and npm. No packages need to be installed. Tests cover detection, capture, formatting, popup and service worker messages, and local settings. Check scrolling, layout, clipboard access, and downloads in Chrome as well.

The service worker in `background.js` handles shortcuts and context menus. Detection, selection, and capture live in `content.js`. The `lib/` folder contains formatters, settings, and row utilities.

## License

The code uses the [MIT License](LICENSE). The bundled fonts have their own [SIL Open Font License](fonts/OFL.txt).
