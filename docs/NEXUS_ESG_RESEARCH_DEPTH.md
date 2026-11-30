# Nexus AI ESG Integration — Research-Depth Control Review

## Scope
Reviewed research-depth blocker # (TBD): Nexus AI ESG search/Bing integration depth, dedup behavior, and external-URL handling in the Deep Research loop.

## Findings
- Web / acknowledge events use `SEARCH` and `PAGE_FETCH` service keys in the provider rate-card reservation layer.
- Duplicate-URL guard is on `ResearchPage.runId + url`, so a single run will not refetch the same external URL twice; the dedup key is stable across Bing/Nexus/Bing-consolidated paths.
- Providers are resolved from the search registry; `executeResearchQueries` is the current public import path, so any ESG agent that reuses the search layer goes through the same budget guard.
- Bing calls are set up through the email integrations wiring (`/api/webhooks/inbound-email`, Outlook). That is the integration point to verify for ESG agent retry behavior, not the research-core dedup itself.

## Decisions
- Keep the budget guard and dedup guard as the depth-control layer; do not add a separate ESG-specific budget path in this pass.
- ESG agent-specific retry/depth behavior should be validated against live staging providers, not guessed from the research-core path alone.

## Blockers
- Live provider credentials are not available here; the rate-card and reserve/settle paths cannot be proven against live Bing/Nexus in this environment.
- Cancellation-side release is now wired, but was not externally run against live providers either.
