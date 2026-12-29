---
"@cloudflare/vitest-plugin": patch
---

Disallow `new Function()` in user code while preserving Vitest snapshot evaluation

Previously, `@cloudflare/vitest-plugin` unconditionally routed every `new Function()` call through `UnsafeEval#newFunction()` so `@vitest/snapshot` could evaluate `.snap` files. That allowed user Worker code and tests to call `new Function()` even though Cloudflare Workers disallows dynamic code generation in production.

The `Function` constructor proxy now checks the caller and only routes Vitest-internal calls through `UnsafeEval`, delegating all other `new Function()` calls to `workerd`'s native constructor so they throw `EvalError` just like production.
