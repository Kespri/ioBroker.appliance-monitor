import config from '@iobroker/eslint-config';

export default [
    ...config,
    {
        rules: {
            // the code uses short one-line JSDoc comments; the autofix of these rules would add empty blocks and remove @type
            'jsdoc/require-jsdoc': 'off',
            'jsdoc/require-param': 'off',
            'jsdoc/require-returns': 'off',
            'jsdoc/no-types': 'off',
            'jsdoc/tag-lines': 'off',
            'jsdoc/check-tag-names': ['warn', { typed: false }],
            'jsdoc/reject-any-type': 'off',
            'jsdoc/reject-function-type': 'off',
        },
    },
    {
        ignores: ['node_modules/', 'admin/i18n/', '.dev-server/', '**/*.config.mjs'],
    },
];
