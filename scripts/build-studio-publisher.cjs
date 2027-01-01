const { execFileSync } = require('node:child_process');

exports.buildPublisher = function buildPublisher(target) {
    const source = require.resolve('./studio/publish.c');
    execFileSync('cc', ['-O2', '-Wall', '-Werror', source, '-o', target], { stdio: 'inherit' });
};
