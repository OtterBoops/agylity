import betterTailwindcss from 'eslint-plugin-better-tailwindcss';
import sonarjs from 'eslint-plugin-sonarjs';
import tseslint from 'typescript-eslint';

// Bug patterns only: sonarjs' recommended set is dominated by style rules that fight Prettier.
const sonarBugRules = {
  'sonarjs/no-all-duplicated-branches': 'error',
  'sonarjs/no-collection-size-mischeck': 'error',
  'sonarjs/no-element-overwrite': 'error',
  'sonarjs/no-gratuitous-expressions': 'error',
  'sonarjs/no-identical-conditions': 'error',
  'sonarjs/no-identical-expressions': 'error',
  'sonarjs/no-inverted-boolean-check': 'error',
  'sonarjs/no-misleading-array-reverse': 'error',
  'sonarjs/no-redundant-boolean': 'error',
  'sonarjs/no-unthrown-error': 'error',
  'sonarjs/no-use-of-empty-return-value': 'error',
  'sonarjs/no-useless-catch': 'error',
};

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'frontend/dist/**',
      'data/**',
      'coverage/**',
      'node_modules/**',
      '.agents/**',
      '.codex/**',
      '.impeccable/**',
      '.github/skills/**',
      '.github/agents/**',
      '.worktrees/**',
    ],
  },
  {
    files: ['src/**/*.ts', 'scripts/**/*.ts', 'tests/**/*.ts', 'frontend/src/**/*.{ts,tsx}'],
    extends: [tseslint.configs.recommended],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.test.json', './frontend/tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
        ecmaFeatures: {
          jsx: true,
        },
      },
    },
    plugins: {
      sonarjs,
    },
    rules: {
      // Bound to untyped wire payloads (agy output, Discord events, SQLite rows); the type-checked
      // bug rules below still run, but demanding a nominal type per boundary field is churn.
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/no-array-delete': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      // Preact fires JSX handlers for their effect and drops the promise, so the attribute check
      // flags every async onClick without a real defect behind it.
      '@typescript-eslint/no-misused-promises': [
        'error',
        { checksVoidReturn: { attributes: false } },
      ],
      '@typescript-eslint/no-unnecessary-type-assertion': 'error',
      '@typescript-eslint/only-throw-error': 'error',
      '@typescript-eslint/prefer-promise-reject-errors': 'error',
      '@typescript-eslint/require-await': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/no-namespace': ['error', { allowDeclarations: true }],
      ...sonarBugRules,
    },
  },
  {
    files: ['tests/**/*.ts'],
    rules: {
      // node:test registers the promise a test returns, and idle async callbacks are the norm for
      // stubs that must match an async contract.
      '@typescript-eslint/no-floating-promises': 'off',
      '@typescript-eslint/require-await': 'off',
    },
  },
  {
    files: ['frontend/src/**/*.{ts,tsx}'],
    plugins: {
      'better-tailwindcss': betterTailwindcss,
    },
    settings: {
      'better-tailwindcss': {
        entryPoint: 'frontend/src/index.css',
        variables: ['.*Class.*', '.*Classes.*', '.*Color.*', 'LEVEL_STYLE'],
      },
    },
    rules: {
      'better-tailwindcss/enforce-canonical-classes': 'error',
      'better-tailwindcss/enforce-shorthand-classes': 'error',
      'better-tailwindcss/no-deprecated-classes': 'error',
      'better-tailwindcss/no-duplicate-classes': 'error',
      'better-tailwindcss/no-conflicting-classes': 'error',
      'better-tailwindcss/no-unnecessary-whitespace': 'error',
    },
  }
);
