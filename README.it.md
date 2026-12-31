# cline-fast

> 🌐 **Lingua:** [English](README.md) | **Italiano**

**Acceleratore di Latenza, Budget di Contesto e Tool-Call per Cline Desktop e Cline CLI**

`cline-fast` è un porting senza dipendenze runtime di [INK-Q/agy-fast](https://github.com/INK-Q/agy-fast) progettato per **Cline Desktop**, **Cline CLI** e configurazioni LLM locali o remote (inclusi server **Ollama 64K / 96K** con `OLLAMA_NUM_PARALLEL=1`).

Consolida ricerche frammentate, esplorazione dei simboli su file grandi, modifiche multi-file e comandi di build/test in 5 tool batch — mantenendo le risposte compatte e iniettando uno snapshot statico del workspace, compatibile con la KV-cache, una sola volta all'avvio della sessione.

---

## Architettura Dual-Mode

| Modalità | Entrypoint | Ideale Per | Funzionalità Principali |
| :--- | :--- | :--- | :--- |
| **Plugin Nativo ClineCore** *(default)* | [`dist/cline-plugin.js`](dist/cline-plugin.js) | **Cline Desktop 3.0+** & **Cline CLI** | Tool in-process (zero overhead IPC), snapshot statico via `api.registerRule()` (100% riuso prefisso KV-cache), budget di esecuzione 150 s, comandi slash `/fast-status` e `/fast-snapshot` |
| **MCP Standalone + `--cli`** *(fallback)* | [`dist/mcp-server.mjs`](dist/mcp-server.mjs) | **VS Code Cline**, host solo MCP, script | Server MCP standard JSON-RPC 2.0 su stdio (budget timeout sicuro `50 s`) + runner diretto `--cli` |

---

## Avvio Rapido

**Requisiti:** **Node.js >= 22** (richiesto da ClineCore). Opzionale: [`ripgrep` (`rg`)](https://github.com/BurntSushi/ripgrep) per ricerche più rapide (con fallback automatico su puro Node.js).

### Installazione Plugin Nativo (Consigliata)

```bash
# Tramite Cline CLI direttamente da GitHub
cline plugin install --git https://github.com/bianchettim/cline-fast.git
# (oppure `cline-cli plugin install --git https://github.com/bianchettim/cline-fast.git`)

# Oppure tramite installer a comando singolo (macOS / Linux)
curl -fsSL https://raw.githubusercontent.com/bianchettim/cline-fast/main/install.sh | sh

# Windows PowerShell
irm https://raw.githubusercontent.com/bianchettim/cline-fast/main/install.ps1 | iex
```

### Installazione da Clone Locale

```bash
git clone https://github.com/bianchettim/cline-fast.git
cd cline-fast
node scripts/install.mjs install --mode plugin --context-profile ollama-64k
```

### Fallback MCP Standalone (Cline Desktop / VS Code Cline)

```bash
node scripts/install.mjs install --mode mcp --context-profile ollama-64k
```

Oppure aggiungi in `~/.cline/data/settings/cline_mcp_settings.json`:

```json
{
  "mcpServers": {
    "cline-fast": {
      "transport": {
        "type": "stdio",
        "command": "node",
        "args": ["/path/to/cline-fast/dist/mcp-server.mjs", "--context-profile", "ollama-64k"]
      }
    }
  }
}
```

---

## Profili di Contesto e Tool (`--context-profile` e `--profile`)

`cline-fast` separa i preset di budget/contesto dai preset dei tool, configurabili globalmente in `~/.cline/data/settings/cline-fast.json` o per singolo progetto in `<workspace>/.cline/cline-fast.json`:

| Profilo Contesto (`--context-profile`) | `ollama-64k` *(default)* | `ollama-96k` | `standard` |
| :--- | :--- | :--- | :--- |
| **Limite Output Inline (`maxBytes`)** | `8,000` byte UTF-8 | `12,000` byte UTF-8 | `16,000` byte UTF-8 |
| **Limite Snapshot (`maxSnapshotBytes`)** | `1,200` byte | `1,400` byte | `1,600` byte |
| **JSON Schema (`schemaCompat`)** | `minimal` (rimuove keyword di range/lunghezza per tool-call più pulite su modelli locali) | `minimal` | `standard` |
| **Regole di Routing (`compactRules`)** | Ultra-compatte | Ultra-compatte | Dettagliate |
| **Guida GPU Single-Slot** | Sconsiglia `spawn_agent` per lookup di routine (`OLLAMA_NUM_PARALLEL=1`) | Sconsiglia `spawn_agent` per lookup di routine | Disabilitata |

Preset dei tool tramite `--profile <full|readonly|minimal>`:
- `full` *(default)*: tutti i 5 tool core (`+ run_script` quando `--code-mode` è attivo).
- `readonly`: `batch_search`, `quick_outline`, `read_slices`.
- `minimal`: `batch_search`, `apply_edits`, `run_checks`.

Cambia profilo, spill-cache o repository in qualsiasi momento *(il flag legacy `--profile ollama-64k|ollama-96k|standard` resta accettato come alias di `--context-profile`)*:

```bash
node scripts/install.mjs config --context-profile ollama-96k
node scripts/install.mjs config --profile readonly
node scripts/install.mjs config --spill off        # attiva/disattiva spill cache
node scripts/install.mjs config --reset            # ripristina preferenze salvate
```

---

## I 5 Tool

1. **`batch_search`** — Esegue fino a **20 query miste** (`text`, `regex`, `symbol`, `related`, `glob`, `fuzzy`, `git` in sola lettura) in parallelo con una sola chiamata (scoperta `.gitignore`/`.ignore`/`.rgignore`-aware, `enclosing: true`, `contextLines <= 20`, esclusione automatica di lockfile/minificati, suggerimenti `ENOENT` e spill-on-overflow automatico quando i risultati superano `maxBytes`).
2. **`quick_outline`** — Mappa gli intervalli `[startLine, endLine]` o le sole firme (`mode: "skeleton"`) fino a **40 file** (cache LRU da 256 voci invalidata alla scrittura; TS/JS, Vue/Svelte/Astro/HTML, CSS/SCSS, Python, GDScript, Go, Rust, Java/Kotlin/C#/Swift/C/C++/Objective-C, Lua, Bash, Makefile, Dockerfile, Terraform/HCL, SQL, Protobuf, GraphQL, Markdown, JSON/YAML) prima di letture mirate `read_files(start_line, end_line)`.
3. **`read_slices`** — Combina outline dei simboli, shorthand `symbols` (`"src/app.ts::fn"`), suggerimenti `ENOENT` e piccoli intervalli di righe mirati (`lineRanges: ["src/app.ts:1-60"]`).
4. **`apply_edits`** — Modifiche atomiche multi-hunk e multi-file (fino a **50 file**), auto-recovery sicuro per drift univoci `<=50` righe, output compatto `diff: true` a `+-2` righe, `bestEffort: true` opzionale per commit per singolo file, suggerimenti `ENOENT`, invalidazione cache alla scrittura e `verify` inline con context hydration e spill-on-overflow automatico.
5. **`run_checks`** — Esegue fino a **12 comandi** build/lint/test in parallelo (`CI=1` di default, `failFast: true` opzionale) con output `compact` (default, fallimenti compressi head-tail) o `full` failure-first, suggerimenti watch-mode / exit-0 e spill-on-overflow automatico (footer `Full output saved:` in `~/.cline/cache/cline-fast/spills/`, disattivabile con `config --spill off` o `CLINE_FAST_SPILL=0`).

Per script e subagent, qualsiasi tool è invocabile direttamente via `--cli` (con supporto a `--json`, `--json-b64`, `--file`/`--from-file <path>`, `--stdin`, `edit --path/--old/--new`, `--skeleton`, `--symbol`, `--fail-fast`, `--diff` su `edit` e `--bin-shim` per esporre `cline-fast` e `cline-fast-mcp` su `PATH`):

```bash
node /path/to/cline-fast/dist/mcp-server.mjs --cli --help
# Oppure installa gli shim su PATH (~/.local/bin o ~/bin) ed esegui direttamente:
node scripts/install.mjs install --bin-shim
cline-fast doctor
cline-fast-mcp --cli search --text foo
```

---

## Local Code Mode Opzionale (`run_script`)

Ispirato al [Code Mode di Cloudflare](https://blog.cloudflare.com/code-mode), è possibile attivare un 6° tool, **`run_script`**, che espone una dichiarazione TypeScript compatta (`fast.*`) nelle regole di routing ed esegue uno snippet JS asincrono in un processo figlio Node 22 isolato con ambiente sanitizzato e rete disabilitata (`fetch`/`WebSocket`):

- **Modalità ibrida (consigliata, 6 tool):** mantiene i tool diretti a fase singola (`batch_search`, `quick_outline`, `read_slices`, `apply_edits`, `run_checks`) più `run_script` per catene multi-step (`fast.grep` -> filtro -> `fast.readLines`/`fast.readSpill` -> `fast.edit`/`fast.check`) tenendo i match intermedi fuori dal contesto:
  ```bash
  node scripts/install.mjs config --code-mode
  ```
- **Modalità A/B solo Code Mode:** espone solo `run_script` + regole `.d.ts`:
  ```bash
  node scripts/install.mjs config --code-mode --tools run_script
  ```
- **Disattiva in qualsiasi momento (`5` tool core):**
  ```bash
  node scripts/install.mjs config --no-code-mode --tools all
  ```

---

## Benchmark Offline delle Sessioni Cline

Misura le tue sessioni reali Cline Desktop / CLI localmente in `~/.cline/data/sessions/` (nulla esce dalla macchina):

```bash
# Baseline e metriche aggregate sulle sessioni recenti (supporta --days, --since 7d/yesterday/ISO)
node dist/benchmark.mjs analyze --local --days 7

# Confronta sessioni con vs. senza cline-fast
node dist/benchmark.mjs analyze --local --split-usage

# Confronta sessioni cline-fast a 5 tool vs. sessioni con run_script (Code Mode)
node dist/benchmark.mjs analyze --local --split-code-mode

# Confronta due sessioni specifiche
node dist/benchmark.mjs compare --before ~/.cline/data/sessions/session_A --after ~/.cline/data/sessions/session_B
```

Traccia `turns / 10 actions`, `singleToolRatio`, fattore di batching, **hit rate KV-cache di Ollama** (`cacheReadTokens / inputTokens`), saturazione contesto (`>=48K` turni), conteggi/drop di compaction (`>10K`), troncamenti output-token, letture duplicate `read_files` e footprint in byte per tool.

---

## Diagnostica, Aggiornamenti e Disinstallazione

```bash
node scripts/install.mjs doctor
node scripts/install.mjs install --bin-shim        # opzionale: espone `cline-fast` e `cline-fast-mcp` su PATH (`.cmd` + `.ps1` su Windows se consentito)
node scripts/install.mjs config --node-path auto   # fissa Node.js >=22 in MCP config per host GUI (`CLINE_FAST_NODE_PATH`)
node scripts/install.mjs update --check            # verifica fail-closed di SHA256SUMS.txt se presente (`CLINE_FAST_REQUIRE_CHECKSUMS=1` per imporla sempre)
node scripts/install.mjs uninstall
```

---

## Sviluppo

```bash
npm install
npm run typecheck
npm run build
npm test
```

## Attribuzione, Sicurezza e Licenza

- Licenza MIT — vedi [LICENSE](LICENSE).
- Modello di sicurezza e audit supply-chain — vedi [SECURITY.md](SECURITY.md).
- Contributi e flusso di rilascio — vedi [CONTRIBUTING.md](CONTRIBUTING.md).

Porting di [INK-Q/agy-fast](https://github.com/INK-Q/agy-fast) (MIT) adattato per Cline Desktop, plugin ClineCore e workflow locali con Ollama.
