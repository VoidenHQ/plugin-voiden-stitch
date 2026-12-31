> A plugin for [Voiden](https://github.com/VoidenHQ) — the developer-first API client.

# Voiden Stitch

Batch-run multiple `.void` files as a stitch with aggregated assertion results, variable isolation, and sequential execution.

## Features

- Batch run multiple `.void` files sequentially
- Glob pattern matching for file inclusion / exclusion
- Shared or isolated variable scope per file
- Aggregated assertion results in a dedicated sidebar tab
- Per-file pass/fail with assertion counts and timing
- Stop-on-failure option
- Configurable delay between files
- Abort/cancel support
- Import and export [Arazzo](https://spec.openapis.org/arazzo/latest.html) workflows
- Export results to a styled Excel report with per-file sheets and assertion breakdowns

## Usage

Use the `/stitch` slash command to insert a Stitch Runner block. Add glob patterns to select which `.void` files to run, configure options, then hit **Run**.

### Arazzo

**Import:** right-click an Arazzo file (YAML or JSON) and choose **Import as Arazzo Workflow...**, or use the button on the open file. Each workflow becomes a Stitch file plus a folder of requests. Inputs become `{{name}}` variables, step outputs become runtime variables, and success criteria become assertions.

**Export:** use the export button next to **Run**. It writes an Arazzo 1.0 file, and an OpenAPI file that describes the requests, next to the Stitch file. Values of variables are not exported; they become inputs of the workflow. The server address is the exception.

Both list what could not be converted, such as retries, branches and scripts.
