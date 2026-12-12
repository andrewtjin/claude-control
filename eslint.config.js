// Flat ESLint config for the whole workspace.
// Rationale: type-aware linting catches the async/credential-handling mistakes that
// plain lint misses, but we scope it to package src/ so config files stay lint-light.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';

const accountIdIn = (field) =>
  `:matches([${field}.property.name='accountUuid'], [${field}.property.value='accountUuid'], ` +
  `[${field}.expression.property.name='accountUuid'], [${field}.expression.property.value='accountUuid'])`;
const LOGIN_MESSAGE =
  'An account id alone does not name a login: one account can sign in to several ' +
  'organizations. Compare with compareLogins / isOtherLogin / mayBeSameLogin, or look a row up ' +
  'with findLogin / loginsMatching, from switch-engine login.ts.';
const EQUALITY = 'BinaryExpression[operator=/^(===|!==|==|!=)$/]';

export default tseslint.config(
  {
    ignores: ['**/dist/**', '**/*.tsbuildinfo', 'coverage/**', '**/node_modules/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    files: ['packages/*/src/**/*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // Unused vars are errors, but allow the `_`-prefix escape hatch for intentional gaps.
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      // Floating promises are the daemon's #1 latent-bug source (fire-and-forget IO).
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      // Credentials/JSON come in as `unknown`; force explicit narrowing rather than `any` leaks.
      '@typescript-eslint/no-explicit-any': 'warn',
    },
  },
  {
    files: ['packages/*/src/**/*.ts'],
    ignores: ['**/*.test.ts', 'packages/*/src/testing/**', 'packages/switch-engine/src/login.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: `${EQUALITY}${accountIdIn('left')}:not([right.type='Identifier'][right.name='undefined'])`,
          message: LOGIN_MESSAGE,
        },
        {
          selector: `${EQUALITY}${accountIdIn('right')}:not([left.type='Identifier'][left.name='undefined'])`,
          message: LOGIN_MESSAGE,
        },
        {
          selector: `CallExpression[callee.property.name=/^(has|get|set|add)$/]${accountIdIn('arguments.0')}`,
          message: LOGIN_MESSAGE,
        },
      ],
    },
  },
  {
    // Tests exercise error paths and fixtures; relax the strictest ergonomics there.
    files: ['packages/*/src/**/*.test.ts', 'packages/*/test/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
    },
  },
  prettier,
);
