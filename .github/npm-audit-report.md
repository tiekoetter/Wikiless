# npm production dependency audit remediation report

This file is maintained by the [npm audit remediation workflow](workflows/npm-audit-remediation.yml).

The workflow audits production dependencies with `npm audit --omit=dev`. Development-only packages are excluded because they are not installed in the runtime image.

> No findings remain and the resulting dependency tree passed validation.

## Result

- Vulnerable production packages before remediation: **3**
- Vulnerable production packages after remediation: **0**
- Safe `npm audit fix` outcome: **success**
- Clean install outcome: **success**
- Test outcome: **success**

The workflow intentionally avoids `npm audit fix --force`. Fixes that require a breaking dependency update must be assessed and applied by a maintainer.

## Remaining findings

_None._

## Findings detected before remediation

Package | Severity | Dependency | Advisory | npm fix
--- | --- | --- | --- | ---
css-select | moderate | Transitive | css-what | Available
css-what | moderate | Transitive | [css-what accepts and re-emits raw CSS structural delimiters in selectors (scope-escape / CSS injection in consumers)](https://github.com/advisories/GHSA-4x64-245j-54h4)<br>[css-what: Deeply nested selectors overflow the parser call stack](https://github.com/advisories/GHSA-2xp8-p559-r942)<br>[css-what: Serializing deeply nested selector ASTs exhausts the call stack](https://github.com/advisories/GHSA-9j36-46c5-8qff) | Available
node-html-parser | moderate | Direct | css-select | Available
