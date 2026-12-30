'use strict';

module.exports = [{
  files: ['js/**/*.js', 'sw.js', 'workers/room-auth/src/index.js'],
  languageOptions: { ecmaVersion: 'latest', sourceType: 'script' },
  plugins: {
    scopeGuard: {
      rules: {
        'single-letter-no-undef': {
          meta: { type: 'problem', docs: { description: 'Disallow unresolved one-letter identifiers in application modules' }, schema: [], messages: { undefined: "Unresolved single-letter identifier '{{name}}' (possible minifier/rename or module-scope regression)." } },
          create(context) {
            return {
              'Program:exit'(node) {
                const scope = context.sourceCode.getScope(node);
                const seen = new Set();
                for (const reference of scope.through) {
                  const identifier = reference.identifier;
                  if (!/^[A-Za-z]$/.test(identifier.name) || seen.has(identifier)) continue;
                  seen.add(identifier);
                  context.report({ node: identifier, messageId: 'undefined', data: { name: identifier.name } });
                }
              }
            };
          }
        }
      }
    }
  },
  rules: { 'scopeGuard/single-letter-no-undef': 'error' }
}];
