# npm production dependency audit remediation report

This file is maintained by the [npm audit remediation workflow](workflows/npm-audit-remediation.yml).

The workflow audits production dependencies with `npm audit --omit=dev`. Development-only packages are excluded because they are not installed in the runtime image.

> **Manual review required.** One or more findings remain, the safe fix failed, or validation did not pass.

## Result

- Vulnerable production packages before remediation: **3**
- Vulnerable production packages after remediation: **3**
- Safe `npm audit fix` outcome: **failure**
- Clean install outcome: **success**
- Test outcome: **success**

The workflow intentionally avoids `npm audit fix --force`. Fixes that require a breaking dependency update must be assessed and applied by a maintainer.

## Remaining findings

Package | Severity | Dependency | Advisory | npm fix
--- | --- | --- | --- | ---
css-select | moderate | Transitive | css-what | node-html-parser@2.2.1 (breaking update)
css-what | moderate | Transitive | [css-what accepts and re-emits raw CSS structural delimiters in selectors (scope-escape / CSS injection in consumers)](https://github.com/advisories/GHSA-4x64-245j-54h4)<br>[css-what: Deeply nested selectors overflow the parser call stack](https://github.com/advisories/GHSA-2xp8-p559-r942)<br>[css-what: Serializing deeply nested selector ASTs exhausts the call stack](https://github.com/advisories/GHSA-9j36-46c5-8qff) | node-html-parser@2.2.1 (breaking update)
node-html-parser | moderate | Direct | css-select | node-html-parser@2.2.1 (breaking update)

## Findings detected before remediation

Package | Severity | Dependency | Advisory | npm fix
--- | --- | --- | --- | ---
css-select | moderate | Transitive | css-what | node-html-parser@2.2.1 (breaking update)
css-what | moderate | Transitive | [css-what accepts and re-emits raw CSS structural delimiters in selectors (scope-escape / CSS injection in consumers)](https://github.com/advisories/GHSA-4x64-245j-54h4)<br>[css-what: Deeply nested selectors overflow the parser call stack](https://github.com/advisories/GHSA-2xp8-p559-r942)<br>[css-what: Serializing deeply nested selector ASTs exhausts the call stack](https://github.com/advisories/GHSA-9j36-46c5-8qff) | node-html-parser@2.2.1 (breaking update)
node-html-parser | moderate | Direct | css-select | node-html-parser@2.2.1 (breaking update)
