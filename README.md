# Observable notebook extraction

Capture a rendered ObservableHQ notebook as a single stitched PNG and a paginated PDF. The script opens a visible Chromium window for sign-in. Close the window when ready. It then uses the saved browser profile to open the notebook, scroll through it to trigger rendering, and take overlapping screenshots.

## Setup

Run these commands from the repository root.

```powershell
cd observable-notebook-extraction
npm ci
npx playwright install chromium
```

## Usage

```powershell
node capture-notebook.mjs "https://observablehq.com/@your-name/your-notebook" --output "./capture"
```

| Argument or flag | Purpose |
| --- | --- |
| `<notebook-url>` | Required. An HTTPS notebook URL on `observablehq.com`. |
| `--output <directory>` or `-o <directory>` | Required. The destination for `notebook.png` and `notebook.pdf`. Relative paths are resolved from your current directory. |
| `--keep-screenshots` | Optional. Also save the original viewport PNGs in `screenshots/` inside the output directory. |
| `--help` or `-h` | Show command usage. |

The script creates the output directory if needed. **A successful run replaces all existing contents of that directory.** Use a dedicated directory for captures.

