// Flat ESLint config for the whole workspace.
// Rationale: type-aware linting catches the async/credential-handling mistakes that
// plain lint misses, but we scope it to package src/ so config files stay lint-light.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';

const LOGIN_MESSAGE =
  'An account id alone does not name a login: one account can sign in to several ' +
  'organizations. Read accountUuid only to build an identity or test that it is there; compare ' +
  'logins with compareLogins / isOtherLogin / mayBeSameLogin, or look a row up with findLogin / ' +
  'loginsMatching, from switch-engine login.ts.';
const LOOKED_THROUGH = new Set([
  'ChainExpression',
  'TSNonNullExpression',
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
]);
const EQUALITY = new Set(['===', '!==', '==', '!=']);
const isNothing = (node) =>
  (node.type === 'Identifier' && node.name === 'undefined') ||
  (node.type === 'Literal' && node.value === null);

// Where a login's account id may be read, rather than which comparison reads it.
const loginIdReads = {
  meta: { type: 'problem', schema: [], messages: { read: LOGIN_MESSAGE } },
  create(context) {
    const services = context.sourceCode.parserServices;
    const checker = services?.program?.getTypeChecker();
    const namesAccountId = (key, computed) => {
      if (!computed) return key.type === 'Identifier' && key.name === 'accountUuid';
      if (key.type === 'Literal') return key.value === 'accountUuid';
      if (checker === undefined) return false;
      const type = checker.getTypeAtLocation(services.esTreeNodeToTSNodeMap.get(key));
      return type.isStringLiteral() && type.value === 'accountUuid';
    };
    const allowed = (read) => {
      const parent = read.parent;
      if (parent.type === 'AssignmentExpression' && parent.left === read) return true;
      if (parent.type === 'UpdateExpression') return true;
      if (parent.type === 'UnaryExpression' && parent.operator === 'delete') return true;
      let node = read;
      let at = parent;
      while (
        LOOKED_THROUGH.has(at.type) ||
        (at.type === 'LogicalExpression' && (at.operator === '??' || at.operator === '||')) ||
        (at.type === 'ConditionalExpression' && at.test !== node) ||
        (at.type === 'CallExpression' &&
          at.callee.type === 'Identifier' &&
          at.callee.name === 'nonEmptyText')
      ) {
        node = at;
        at = at.parent;
      }
      if (
        at.type === 'Property' &&
        at.value === node &&
        at.parent.type === 'ObjectExpression' &&
        namesAccountId(at.key, at.computed)
      ) {
        return true;
      }
      if (at.type === 'UnaryExpression' && at.operator === 'typeof') return true;
      if (at.type === 'BinaryExpression' && EQUALITY.has(at.operator)) {
        return isNothing(at.left === node ? at.right : at.left);
      }
      return (
        at.type === 'AssignmentExpression' &&
        at.right === node &&
        at.left.type === 'MemberExpression' &&
        namesAccountId(at.left.property, at.left.computed)
      );
    };
    return {
      MemberExpression(node) {
        if (namesAccountId(node.property, node.computed) && !allowed(node)) {
          context.report({ node, messageId: 'read' });
        }
      },
      'ObjectPattern > Property'(node) {
        if (namesAccountId(node.key, node.computed)) context.report({ node, messageId: 'read' });
      },
    };
  },
};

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
    plugins: { local: { rules: { 'login-id-reads': loginIdReads } } },
    rules: { 'local/login-id-reads': 'error' },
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
