// ESLint flat config. Run from the repo root: `npm run lint`.
// Recommended rules only; formatting is Prettier's job (.prettierrc).
const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
  { ignores: ['**/node_modules/**', 'mockups/**', 'e2e/baselines/**'] },
  js.configs.recommended,
  {
    // Server, tests, e2e and config files: CommonJS on Node.
    files: ['**/*.js'],
    languageOptions: { ecmaVersion: 2024, sourceType: 'commonjs', globals: { ...globals.node } },
    // Existing findings are warnings for now, so `npm run lint` passes on the
    // current code without code edits in the tooling PR. Clean them up in the
    // later readability steps, then promote these back to errors.
    rules: {
      'no-unused-vars': ['warn', { caughtErrors: 'none' }],
      'no-useless-assignment': 'warn',
      'no-useless-escape': 'warn',
    },
  },
  {
    // Browser ES modules, loaded with <script type="module"> / import, and
    // also imported by the backend client tests under Node.
    files: ['frontend/js/**/*.js'],
    languageOptions: { sourceType: 'module', globals: { ...globals.browser } },
  },
  {
    // Playwright specs run on Node, but the callbacks passed to page.evaluate /
    // waitForFunction run in the page: browser globals plus the app's own
    // window exports from index.html.
    files: ['e2e/**/*.js'],
    languageOptions: {
      globals: {
        ...globals.browser,
        showView: 'readonly',
        restSkip: 'readonly',
        saveSet: 'readonly',
        startRestByHand: 'readonly',
        restShowAdjust: 'readonly',
        restCollapse: 'readonly',
        openPlans: 'readonly',
        editPlan: 'readonly',
        startPlan: 'readonly',
        openDetail: 'readonly',
        closeAssign: 'readonly',
      },
    },
  },
];
