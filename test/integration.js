'use strict';

const path = require('node:path');
const { tests } = require('@iobroker/testing');

// Start the adapter in a temporary js-controller installation and check that it runs
tests.integration(path.join(__dirname, '..'));
