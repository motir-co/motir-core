> **pack: `ai-actions.md`** · **Routed by:** `always`

This pack addresses the writer of any AI-backed action and covers one subject: how generated code reaches a model.

1. Write an AI-backed action only where the idea needs a model, and only as part of the domain logic the contract allows. An app that needs no model carries no model call.
2. Reach a model only through the starter's gateway client at `lib/llm/client.ts`. It is the one client the copy provides, and it already carries the per-app credential.
3. Never read a provider API key from the environment or from a file, never hold one in code, and never call a model provider directly. No generated file names a provider's endpoint.
4. Use the client's own request and response shapes as they stand. Do not wrap it in a second client and do not change it; it is not a writable file.
5. Keep the prompt inside the action that uses it, written in plain words from the idea, and pass only the data the action needs.
6. Treat a model's answer as untrusted text: validate its shape before storing or showing it, and show the person a clear message when the client reports a failure or a refusal.
7. Never let a model call decide who may see or change data. The signed-in person's scope is applied by the domain logic, not by the prompt.
