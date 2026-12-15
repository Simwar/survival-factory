# Vendored from Simwar/sentinel

`shared/` and `checks/improvement/` are copied from [Simwar/sentinel](https://github.com/Simwar/sentinel) at commit
`9366d92`, with its tests under `test/sentinel/`. The factory runs the `improvement` check on a schedule
(`src/sentinel/run.ts`) instead of in companion mode, and files its findings as GitHub issues.

One change: `shared/llm.ts` can call Anthropic's API with the official SDK (`provider: "anthropic"`), besides the AI
Gateway's OpenAI-compatible API. Keep other edits upstream, in the sentinel, and copy them here.
