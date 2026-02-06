import tseslint from 'typescript-eslint';

export default tseslint.config(
  // Base recommended rules
  ...tseslint.configs.recommended,

  // Global ignores
  {
    ignores: ['dist/', 'node_modules/', 'data/'],
  },

  // TypeScript files config
  {
    files: ['src/**/*.ts', 'tests/**/*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ['tests/*.ts'],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // Relax a few rules for pragmatic defaults
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-explicit-any': 'error',
    },
  },
);
