const ts = require('typescript-eslint');
module.exports = ts.config({ ignores: ['out/**', 'dist/**', 'node_modules/**'] }, ...ts.configs.recommended, {
  files: ['**/*.ts'], rules: { '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }] }
});
