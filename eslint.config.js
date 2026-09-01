import js from '@eslint/js';
import globals from 'globals';

/** Shared rule set. Kept intentionally small: rules that catch real bugs, not style. */
const correctness = {
  'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
  'no-console': 'error',
  eqeqeq: ['error', 'always', { null: 'ignore' }],
  'no-var': 'error',
  'prefer-const': 'error',
  'no-return-await': 'error',
  'require-atomic-updates': 'error',
  'no-promise-executor-return': 'error',
  'no-constant-binary-expression': 'error',
  'no-self-compare': 'error',
  'no-unmodified-loop-condition': 'error',
  'no-unreachable-loop': 'error',
  'no-template-curly-in-string': 'error',
  'prefer-promise-reject-errors': 'error',
};

export default [
  { ignores: ['**/node_modules/**', '**/dist/**', '**/coverage/**', '**/.next/**', 'data/**'] },
  js.configs.recommended,
  {
    files: ['**/*.js', '**/*.mjs'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: { ...globals.node },
    },
    linterOptions: { reportUnusedDisableDirectives: true },
    rules: correctness,
  },
  {
    // The logger is the one place allowed to touch stdout/stderr directly.
    files: ['packages/shared/src/logger/**/*.js'],
    rules: { 'no-console': 'off' },
  },
  {
    files: ['tests/**/*.js', '**/*.test.js', 'benchmarks/**/*.js', 'scripts/**/*.{js,mjs}'],
    rules: { 'no-console': 'off' },
  },
];
