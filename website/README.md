# website

The public website for `openupstream.com` (ARCHITECTURE.md, decision 130):

- a page per product, saying what it is and what to know before choosing
  it: `/postgres`, `/object-storage`, `/static-sites`, `/containers`
- the documentation under `/docs`, saying how to use it
- the waitlist's form (`/waitlist/`), the privacy notice (`/privacy/`)
  and the Impressum (`/imprint/`), pages of `src/pages`

Built with [Astro Starlight](https://starlight.astro.build) from the
Markdown files in `src/content/docs`. The file's path is the page's
address: `src/content/docs/docs/databases.md` is `/docs/databases/`.

The workflow `.github/workflows/website.yml` deploys it with
`oup site deploy` on every merge to main that changes it (decision 132;
docs/self-hosting.md, "The website").

## Waitlist or sign-up

The site belongs to one installation's console, `CONSOLE_URL` when it is
built (`https://console.openupstream.com` by default), and offers what
that console has (decision 215): every page asks `GET /api/v1/signup`
there, and shows "Join the waitlist" while sign-up is closed (also when
no answer comes) and "Create an account" once it is open. Mark an element
`data-when="closed"` or `data-when="open"` to show it in one case only
(`src/lib/signup.ts`, `src/styles/signup.css`); a link marked
`data-console="/path"` goes to that path of the console.

The form on `/waitlist/` posts to the control plane's waitlist at
`<CONSOLE_URL>/waitlist`, whose pages answer it. Its consent text is
`control-plane/src/waitlist/consent.ts`, read when the site is built, so
the text ticked is the one stored with the address; change it there, and
deploy the site with the control plane, as the control plane refuses a
form with another text's version.

`/imprint/` shows the text file `IMPRINT_FILE` names when the site is
built; without it the page says it has none. The deploy workflow takes it
from the repository variable `WEBSITE_IMPRINT`.

## Writing

- Plain Markdown (`.md`) with YAML frontmatter; `title` and `description`
  are required by convention. The build fails on frontmatter that does not
  fit the schema (no `title`, a value of the wrong kind); a key the schema
  does not know is ignored, so check the spelling of optional ones.
- Use the terms of `GLOSSARY.md`. Product pages speak to someone deciding,
  the docs to someone already using the product; neither points into
  `ARCHITECTURE.md`, which a reader of the site does not have.
- Link to other pages by their address with a trailing slash
  (`/docs/databases/`); the build fails on a link to a page or heading
  that does not exist.
- A new page gets an entry in `sidebar` in `astro.config.ts`.
- When a product changes, change its pages here with `docs/scope.md` and
  `ARCHITECTURE.md`.

`src/content/docs/docs/reference/cli.md` is not checked in:
`astro.config.ts` writes it from the part of `cli/README.md` between its
two `docs` comments (`src/lib/cli-reference.ts`), which the dashboard's
`/cli` page shows too (decision 125). Change `oup`'s reference there.

## Running it

```sh
npm run dev -w website      # http://localhost:4321
npm run build -w website    # static files in website/dist
```

For another installation, e.g. the Incus dev cluster:

```sh
CONSOLE_URL=https://incus.dev.openupstream.com IMPRINT_FILE=~/.config/openupstream/imprint.txt npm run build -w website
oup site deploy website/dist --bucket <bucket>
```

The build also writes the search index (Pagefind) and `llms.txt`,
`llms-full.txt` and `llms-small.txt` for agents.
