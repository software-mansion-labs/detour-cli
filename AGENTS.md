# Agent guide

## Comments

The code explains itself. A comment carries only what the code cannot show.

- **Place.** Directly above a declaration: a function, a type, a field, a
  module-level constant, or the file header above the imports.
- **Length.** One line, `/** … */`. Two at most, each under 110 columns, in short
  plain sentences.
- **Content.** The contract, invariant, unit, or coupling with another repo, for
  example: "Copy of detour-website `lib/experiments/keys.ts`; change both together."
  When the name or the type already says it, leave the declaration bare.
- **Function bodies hold code only**, test bodies included. A constraint found
  there goes into the comment above the enclosing function. If it does not fit
  two lines, keep the one sentence that matters.
- **Tests.** The name passed to `it(…)` explains the test. Helpers, constants and
  `describe` blocks take comments like any other declaration.

Two kinds of comment stay inside bodies: lint and TypeScript directives
(`// eslint-disable-next-line …`, `// @ts-expect-error`), and the comment that is
the only content of an empty block (`catch { // ignore }`), which ESLint's
`no-empty` requires.

Comments are for people working in this repo. The build strips them
(`removeComments` in `tsconfig.json`), so guidance for SDK users belongs in the
README or the docs.
