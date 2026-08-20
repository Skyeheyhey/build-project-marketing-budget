# Runtime requirements

## Full delivery

Require all of the following for the complete output set:

- A Codex environment that can read the two source documents.
- A writable project workspace.
- The official Codex spreadsheet runtime.
- The loader-provided Node executable and node_modules directory.
- @oai/artifact-tool available through that loader-provided runtime.

Use only executable and dependency paths returned by the environment's workspace dependency loader. In a writable temporary or conversation-specific working directory, create the loader-prescribed node_modules link or junction when the spreadsheet capability requires it.

## Missing spreadsheet runtime

If the official spreadsheet runtime or @oai/artifact-tool is unavailable:

- Do not guess internal paths.
- Do not install packages.
- Do not use openpyxl, xlsxwriter, pandas.ExcelWriter, or another workbook library.
- Do not omit marketing-budget-model.xlsx and mark the run complete.
- Return a clear workbook blocker and list any partial JSON or HTML artifacts separately.

The Skill folder is portable and contains no machine-specific paths, but complete execution depends on this managed runtime. This is a compatibility requirement, not a project-data dependency.

