import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import vue from 'eslint-plugin-vue';
import globals from 'globals';
import ts from 'typescript-eslint';

export default ts.config(
  {
    ignores: [
      '**/dist/**',
      '**/coverage/**',
      '.venv/**',
      'test-results/**',
      'playwright-report/**',
      'site/.vitepress/cache/**',
      // Written by scripts/check-docs.mjs while it runs.
      '**/docs-check/**',
    ],
  },
  js.configs.recommended,
  ...ts.configs.recommended,
  ...vue.configs['flat/recommended'],
  {
    languageOptions: { globals: { ...globals.browser, ...globals.node } },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      'no-console': ['error', { allow: ['error'] }],
      'vue/multi-word-component-names': 'off',
    },
  },
  {
    files: ['**/*.vue'],
    languageOptions: { parserOptions: { parser: ts.parser } },
    rules: {
      // Formatting is Prettier's job.
      'vue/html-indent': 'off',
      'vue/max-attributes-per-line': 'off',
      'vue/singleline-html-element-content-newline': 'off',
      'vue/html-self-closing': 'off',
      'vue/html-closing-bracket-newline': 'off',
      'vue/multi-word-component-names': 'off',
      'vue/require-default-prop': 'off',
      'vue/attributes-order': 'off',
    },
  },
  {
    files: ['packages/react/**', 'examples/react/**', 'conformance/test/apps/react.tsx'],
    ...reactHooks.configs.flat.recommended,
  },
  {
    files: ['examples/node/**'],
    rules: { 'no-console': 'off' },
  },
  {
    files: ['scripts/**', 'benchmarks/**', 'e2e/**', 'site/scripts/**'],
    rules: { 'no-console': 'off' },
  },
);
