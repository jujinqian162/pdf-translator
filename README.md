# PDF Translator

PDF Translator is an Obsidian community plugin for reading and translating academic PDF papers with precise source-to-translation alignment.

It provides a continuous PDF reader, structured page translation, synchronized source highlighting, mathematical typesetting, paper summaries, and paper-aware conversations in one workspace.

## Model requirement

> [!IMPORTANT]
> Configure an OpenAI-compatible model with **vision/image input support**. Page translation sends both structured PDF text and a rendered image of the current page. A text-only model cannot reliably reconstruct equations, symbols, figures, or page layout and is not supported for high-quality translation.

The configured API should:

- Accept OpenAI-compatible `POST /chat/completions` requests.
- Accept image content through `image_url` message parts.
- Support sufficiently long context for complete PDF pages and paper summaries.
- Support streaming responses for page translation and conversations.
- Produce reliable structured output and LaTeX.

## Features

### Structured page translation

- Translates complete PDF pages instead of isolated sentences.
- Preserves headings, paragraphs, lists, inline formulas, and display equations.
- Uses the rendered page image as the visual authority for equations and layout.
- Maintains source block and segment mappings throughout translation.
- Streams translated blocks into the interface as the model responds.
- Renders mathematical expressions with MathJax.

### Precise source alignment

- Hover over source text to highlight the corresponding translation.
- Hover over translated text to highlight the corresponding source region.
- Supports translated blocks that combine PDF text fragments belonging to one visual paragraph or equation.

### Flexible reading workspace

- Document outline, PDF reader, translation, and AI assistant panels.
- Collapsible and resizable Outline and AI assistant panels.
- Toggle between per-page PDF/translation columns and an independent docked translation panel.
- The docked translation panel follows the most visible PDF page while keeping its own scroll position.
- PDF zoom from 60% to 300% with higher-resolution canvas rendering.
- `Ctrl` + mouse wheel zoom keeps the content under the pointer anchored.

### Automatic translation controls

- Automatic translation is **OFF by default**.
- When enabled, translation starts only after a page is sufficiently visible and scrolling has stopped.
- Quickly scrolling across pages does not submit every intermediate page.
- PDF rendering remains independent from model requests, so nearby pages can render while automatic translation is off.

### Paper assistant

- Generates key terms, a three-line summary, and a detailed summary in the translation language.
- Summary generation is disabled while automatic translation is off unless a cached summary already exists.
- Provides paper-aware conversations with streaming responses.
- Renders LaTeX in assistant answers after streaming completes.

### Persistent cache

- Stores completed page translations and paper summaries in the plugin directory.
- Reopening a translated PDF reuses cached pages whether automatic translation is on or off.
- Cached summaries can be displayed without another model request.
- Cache validity includes the PDF path, file size, modification time, and cache schema version.
- Modifying the PDF automatically invalidates stale cached results.
- The page refresh button explicitly retranslates that page and replaces its cache entry.

## Installation

### Community plugins

After the plugin is accepted into the Obsidian community directory:

1. Open **Settings → Community plugins**.
2. Select **Browse** and search for **PDF Translator**.
3. Select **Install**, then **Enable**.

### Manual installation

1. Download `main.js`, `manifest.json`, and `styles.css` from a GitHub release.
2. Create this directory inside your vault:

   ```text
   <Vault>/.obsidian/plugins/paper-pdf-translator/
   ```

3. Place the three release files directly in that directory.
4. Reload Obsidian.
5. Enable **PDF Translator** under **Settings → Community plugins**.

## Configuration

Open **Settings → PDF Translator** and configure:

- **API base URL**: the OpenAI-compatible API endpoint, without `/chat/completions` unless the provider requires the complete path.
- **Model ID**: the exact identifier of a vision-capable model provided by the API service.
- **API key secret**: a secret stored through Obsidian's SecretStorage interface.
- **Translation font size**: the font size used by page translations.

API keys are not stored in plugin settings, cache files, or release artifacts.

## Usage

1. Open a PDF in Obsidian.
2. Run **Open translation view** from the command palette, use the PDF context menu, or select the ribbon icon.
3. Keep automatic translation off for manual control, or select **OFF** in a page toolbar to switch it on.
4. Use the refresh icon on a page to translate or explicitly retranslate that page.
5. Use the three-column toolbar icon to move the current page translation into an independent docked panel.

## Data and privacy

PDF Translator does not include telemetry or analytics.

Model requests are sent only to the API endpoint configured by the user. Depending on the action, requests may contain:

- The paper title and abstract.
- Extracted text from the current and previous PDF pages.
- A rendered image of the current PDF page.
- Extracted paper text used to generate summaries or answer questions.
- Conversation history entered in the assistant panel.

Review the privacy and retention policy of your selected API provider before translating sensitive papers. Cache files remain inside the vault's plugin directory and are not transmitted by the plugin.

## Development

Requirements:

- Node.js 18 or newer.
- npm.

Install dependencies and run a development build:

```bash
npm install
npm run dev
```

Create a production build and run lint checks:

```bash
npm run build
npm run lint
```

The required release files are `main.js`, `manifest.json`, and `styles.css`.

## License

This project is distributed under the 0BSD license. See [LICENSE](LICENSE).
