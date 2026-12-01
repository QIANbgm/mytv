'use strict';
try { require('./src/main').main(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
