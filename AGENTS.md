# Daybook

What the product is and what it must stay: [PRODUCT.md](PRODUCT.md). How it is built and run: [README.md](README.md).

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/) for every commit.

```
<type>(<scope>): <summary> (<ticket>)

<body>
```

- **type**, one of:
  - `feat`: something the user or an agent can now do.
  - `fix`: a bug fixed.
  - `docs`: README, PRODUCT.md or comments only.
  - `refactor`: code changed with no change in behaviour.
  - `test`: tests only.
  - `build`: dependencies, bundling, versions.
  - `ci`: the GitHub workflows.
  - `chore`: anything else that does not touch the app, such as a release.
- **scope**, optional: the part touched, in lower case, such as `mcp`, `summary`, `search`, `sessions`, `goals`, `db`, `ui`.
- **summary**: imperative, lower case first letter, no full stop, 72 characters at most with the rest of the line.
- **ticket**: the Linear ticket in parentheses at the end of the first line when there is one, such as `(DBK-11)`.
- **body**, optional: what changed and why, in sentences.
- A change that breaks something for the user or for an agent has `!` after the type or scope, and a `BREAKING CHANGE:` footer that says what breaks.
- A release is `chore(release): v0.3.0`.

Examples:

```
feat(mcp): let an agent create and edit goals (DBK-11)
fix(search): match a ticket id written in lower case
docs: describe the day summary's line format
chore(release): v0.3.0
```
