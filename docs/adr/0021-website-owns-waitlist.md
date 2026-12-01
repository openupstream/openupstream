# ADR-0021: The waitlist belongs to the website

Date: 2026-12-01
Status: accepted

## Context

Until now the waitlist was a feature of the cluster: with `SIGNUP=closed`,
`platform.sh` gave the control plane's waitlist a host of its own
(`WAITLIST_DOMAIN`, decision 123) with a DNS record and a certificate, and
the website shared that host through a custom domain only its Project
could claim (`WEBSITE_PROJECT_ID`), with Route priorities that kept
`/waitlist…`, `/privacy` and `/imprint` the control plane's (decision 132).
The Impressum was an install setting (`WAITLIST_IMPRINT`).

Previewing the website with the waitlist on a dev cluster showed what this
costs: the site cannot be seen with its waitlist anywhere but at that one
host, which needs a DNS record, a certificate, a host claim and two
install settings, and the site's own links point at pages it does not
have. The website is a Bucket with a URL; whether it shows a waitlist
should follow from the installation it belongs to, not from where it is
served.

Two parts cannot move to the website: refusing sign-ups is madAuth's (the
console is where people sign up), and keeping addresses, sending the
double opt-in e-mails and recording the consent needs a server.

## Decision

- The waitlist's form (`/waitlist/`), the privacy notice (`/privacy/`) and
  the Impressum (`/imprint/`) are pages of `website/`.
- Every page asks the public `GET /v1/signup` of the console it was built
  for (`CONSOLE_URL`, the hosted console by default) whether sign-up is
  open, and shows "Join the waitlist" or "Create an account". Without an
  answer it shows the waitlist. madAuth's `SIGNUP` stays the one switch.
- The form is a plain HTML form that posts to the control plane's waitlist
  under `/waitlist` of the platform domain. The control plane keeps the
  answers, the confirm and remove pages and the e-mails, and links to the
  website for the home page, the privacy notice and the Impressum. It
  serves the waitlist with `SIGNUP=closed` and needs `WEBSITE_URL` and
  `MAIL`.
- The consent text lives in `control-plane/src/waitlist/consent.ts`,
  which the website reads when it is built. The form sends the text's
  version, and the control plane refuses a form with another version, so
  the text a visitor ticked is the one stored with the address.
- The Impressum is the text file `IMPRINT_FILE` when the site is built,
  from the repository variable `WEBSITE_IMPRINT` in the deploy workflow.
- `WAITLIST_DOMAIN`, `WAITLIST_URL`, `WAITLIST_IMPRINT`, `WAITLIST_MAIL`
  and `WEBSITE_PROJECT_ID` are gone; the website's host is an ordinary
  custom domain.

Alternatives considered:

- **A waitlist setting per deploy or per Bucket**: literally a setting of
  the website, fully static, but it can contradict madAuth: the site says
  "Create an account" while the console refuses, or shows a waitlist while
  anyone can sign up.
- **`WAITLIST_DOMAIN` alone, independent of `SIGNUP`**: the smallest
  change, but the waitlist stays an install setting with its own host.
- **A Route target "waitlist"**: no install setting, but a platform
  feature (our list of addresses) offered to customer Projects, which
  would have to be fenced off again.
- **Posting the form with a script**: keeps the answers on the website's
  host, but the waitlist then needs script.

## Consequences

- The website is one Bucket with one URL, on any Domain: a dev cluster
  shows it with its waitlist on the Project's default Domain, with no DNS
  record, certificate or host claim of its own.
- Opening sign-up needs no deploy of the website: within a minute of
  `SIGNUP=open` it offers sign-up.
- Decision 132's reason for keeping the form in the control plane, one
  consent text, holds through the shared file and the version check.
- The answer pages after posting are on the console's host, not the
  website's.
- The site is built per installation (`CONSOLE_URL`).
- A page shows the waitlist for a moment before an "open" answer arrives,
  and whenever the API cannot be reached.
- The site and the control plane must be deployed with the same consent
  text; a form from an older build is refused with the form again.
- Installations that had a waitlist host keep its DNS record until it is
  removed by hand; `platform.sh` deletes its certificate.
