import prettierConfig from '@iobroker/eslint-config/prettier.config.mjs';

export default {
    ...prettierConfig,
    // keep the existing line width of the code base
    printWidth: 200,
};
