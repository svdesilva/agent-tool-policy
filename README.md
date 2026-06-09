# Agent tool policy

A **declarative policy format** (YAML) plus a tiny validator for teams shipping agent features where “which tools exist” is easy, but **which tools are allowed under which conditions** is the actual product problem.

This repo is opinionated in one way: **policy should be reviewable in Git**, not buried in prompt text.

---

## Problem

Agents gain power through tools (APIs, databases, internal consoles). Without explicit governance, the failure modes include:

- surprise destructive actions,
- inconsistent approvals,
- unbounded retry loops,
- “prompt said no” with no enforceable guarantee.

---

## Contents

- `policies/default.example.yaml` — example policy with rate limits, approvals, and deny regexes.
- `src/validate.ts` — validates policy shape with Zod (fail fast in CI).

---

## Tradeoffs

| Decision | Upside | Cost |
|----------|--------|------|
| YAML vs. code | readable in PR review | needs schema discipline |
| Central policy vs. per-agent | consistent enforcement | less flexibility for edge agents |
| Regex deny lists | fast to iterate | can be foot-gunny if sloppy |

---

## Quickstart

```bash
npm install
npx tsx src/validate.ts policies/default.example.yaml
```

---

## Roadmap

1. Policy diff summaries for PR templates (“what tools changed?”).
2. Optional JSON export for runtime enforcers.
3. Example GitHub Action: `policy validate` on changed YAML.

---

## License

MIT.
