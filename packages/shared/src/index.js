/**
 * `@myredis/shared` — cross-cutting platform primitives.
 *
 * This package intentionally has **no workspace dependencies**. Everything else
 * in the monorepo may import it; it imports nothing back. That one-way rule is
 * what keeps the dependency graph acyclic as the engine grows through Phase 32.
 */
export * from './errors/index.js';
export * from './logger/index.js';
export * from './util/index.js';
