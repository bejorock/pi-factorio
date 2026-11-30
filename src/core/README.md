# Core

Shared harness infrastructure, not feature behavior. Core never imports from `src/features/`.

`interactions.ts` provides durable intent and terminal receipts for interactive tools. A feature owns validation, normalizes its submitted value to bounded JSON, uses a distinct kind and request ID, and decides what it can expose to adapters. The shared lifecycle commits one terminal decision, recognizes an exact retry, and exposes status without returning the value. It never reopens an interrupted intent or claims the original caller consumed a saved decision. The opt-in Ask adapter is the first consumer.
