# Releasing `@addressiq/iqcollect-web`

This repo publishes the **AddressIQ IQCollect web SDK** to npm as
**`@addressiq/iqcollect-web`** (current version **`0.2.0`** — see
`package.json:2`, `.release-please-manifest.json:2`). Scope: address collection
only; verification lives in the mobile SDKs (`package.json:4`).

Releases are automated end to end via **release-please** plus a
**tag-triggered `release.yml`**. You should never tag or run `npm publish`
by hand — the flow below does both for you.

---

## 1. What ships, and the widget fanout

- **npm package:** `@addressiq/iqcollect-web` (`package.json:1`), published with
  public access (`package.json:18-20`, and `--access public` in
  `release.yml:44,46`). Only `dist/` is packed (`package.json:15-17`).
- **`widget-fanout.yml`** keeps the vendored widget bundle in sync. `dist/iqcollect.js`
  is vendored byte-identical into four SDK repos, and previously nothing kept
  those copies current (`widget-fanout.yml:2-8`). On a **web release**
  (`release: published`, `widget-fanout.yml:19-21`) it builds the bundle once,
  then opens a re-vendor PR in each consumer:

  | Consumer repo | Destination (`widget-fanout.yml:68-77`) |
  |---|---|
  | `addressiq-ios` | `Sources/AddressIQ/Resources/iqcollect.js` |
  | `addressiq-flutter` | `assets/iqcollect.js` |
  | `addressiq-android` | `src/main/assets/iqcollect.js` |
  | `addressiq-react-native` | `src/ui/widgetBundle.ts` (regenerated TS string literal) |

  Each PR lands as `feat(widget): re-vendor iqcollect.js from web vX.Y.Z`
  (`widget-fanout.yml:143-144`), so **release-please in the consumer cuts a
  minor** on merge. React Native is special-cased because its bundle is a TS
  string literal rather than an asset (`widget-fanout.yml:75,107-120`). A
  `workflow_dispatch` run defaults to `dry_run: true` — build and diff, open no
  PRs (`widget-fanout.yml:23-27,137`).

---

## 2. Release flow (all automated — do NOT tag manually)

```
Conventional Commits on main
        │  (release-please.yml: push to main, release-please.yml:13-16)
        ▼
release-please maintains a "chore: release X.Y.Z" PR
        │  (title pattern, release-please-config.json:5)
        ▼  merge the PR
package.json version bumped + CHANGELOG.md written + tag vX.Y.Z pushed
        │  (release-type "node", release-please-config.json:8; CHANGELOG.md path :9)
        ▼  tag push
release.yml runs: install → build → test → npm publish
        │  (release.yml:9-10 trigger, :28-47)
        ▼
@addressiq/iqcollect-web published to npm
```

**The tag is minted for you.** release-please pushes `vX.Y.Z` on PR merge;
`release.yml` fires on `push: tags: ["v*.*.*"]` (`release.yml:9-10`). Do not
`git tag` by hand — a hand-pushed tag would publish whatever `package.json`
says and bypass the changelog/version bump.

**Why a GitHub App and not the default token:** GitHub does not fire workflows
for events created with the default `GITHUB_TOKEN` (loop prevention). So
`release-please.yml` mints a GitHub App token
(`actions/create-github-app-token@v1`, `release-please.yml:29-34`) and hands it
to the release-please action (`release-please.yml:36-38`). An App-authored tag
push **does** trigger `release.yml` (`release-please.yml:6-9`).

Tags separate as `vX.Y.Z` (no component in the tag), matching the
`v*.*.*` trigger (`release-please-config.json:3-4`).

---

## 2b. CDN publish (`cdn.yml`) — two environments

`cdn.yml` builds, size-checks, generates `MANIFEST.json`, and uploads to
**DigitalOcean Spaces**. It publishes to **two separate CDNs with two separate
sets of credentials**:

| Trigger | Target | GitHub Environment |
|---|---|---|
| push to **`staging`** branch | staging CDN | `staging` |
| **`release: published`** | production CDN | `production` |
| `workflow_dispatch` | either (`target` input) | picked |

**Credentials come from GitHub Environments, not repo secrets.** A run targeting
`staging` can only see the staging Spaces key — it is not merely *configured* not
to touch the prod bucket, it *cannot*. Configure under **Settings → Environments**:

| Kind | Name | Value |
|---|---|---|
| Secret | `AWS_ACCESS_KEY_ID` | DO **Spaces** access key (API → Spaces Keys — *not* a DO API token) |
| Secret | `AWS_SECRET_ACCESS_KEY` | the paired secret |
| Secret | `GOOGLE_MAPS_SDK_KEY` | the Maps JS key for that environment (environment-scoped — see below) |
| Var | `AWS_S3_BUCKET` | Space name for that environment |
| Var | `AWS_DEFAULT_REGION` | Spaces region, e.g. `lon1` (endpoint is derived: `lon1.digitaloceanspaces.com`) |
| Var | `CDN_BASE_URL` | the host **this environment uploads to** — e.g. `https://cdn-staging.addressiqpro.com` / `https://cdn.addressiqpro.com` |

### One-time Space setup (per environment, in DigitalOcean)

1. Create the Space (names are globally unique — e.g. `addressiq-cdn-staging`,
   `addressiq-cdn-prod`). Use the same region for both.
2. Enable its **CDN**, attach the subdomain, point the CNAME at the CDN endpoint.
3. Create a **Spaces key** and fill in the table above. Note the endpoint the
   workflow derives from `AWS_DEFAULT_REGION` is the **origin**
   (`lon1.digitaloceanspaces.com`), *not* the CDN hostname in `CDN_BASE_URL` —
   the verify step reads bytes back through the origin so a stale edge cannot
   mask a bad upload.
4. **Set a CORS rule on the Space** — see below. Skipping this ships a dead CDN.
5. Run **CDN** with `dry_run: true` to validate before anything is written.

#### ⚠ CORS is required, and its absence fails silently

The SDKs load the widget with `crossorigin="anonymous"`, which SRI requires — and
that makes the browser issue a **CORS** request. Spaces sends no
`Access-Control-Allow-Origin` header by default, so the fetch is rejected, the
integrity check never runs, and every SDK **silently falls back to its bundled
widget**. The CDN looks perfectly healthy to `curl` and is dead in browsers.

Under **Space → Settings → CORS Configurations**, add:

| Field | Value |
|---|---|
| Origin | `*` |
| Allowed Methods | `GET`, `HEAD` |
| Access Control Max Age | `86400` |

`*` is correct here: this is a public CDN serving a widget partners embed on
their own domains, so the set of legitimate origins is not enumerable. The
objects are public-read anyway (`--acl public-read` on upload) — CORS is not
what protects them.

Verify after the first publish — the header must be present, not merely a 200:

```sh
curl -sI -H 'Origin: https://example.com' \
  https://cdn-staging.addressiqpro.com/v0.1.0/iqcollect.js \
  | grep -i access-control-allow-origin
```

MinIO allows all origins by default, so a local run needs no equivalent step —
which is exactly why a CDN bug of this kind will not reproduce locally.

**The `AWS_*` names are S3 protocol config, not an AWS account.** The target is
DigitalOcean Spaces; the credentials are Spaces keys, and every `aws` call passes
`--endpoint-url`, so nothing reaches Amazon. `AWS_DEFAULT_REGION` holds a *Spaces*
region (`lon1`), which is what the endpoint is derived from — an AWS region name
like `eu-west-2` there would silently build a hostname that does not resolve.

**Locally, the same names point at MinIO**, since MinIO speaks the same S3 API.
The region is unused beyond SigV4 signing, so any value works; only the endpoint
differs:

```sh
docker run -d -p 9000:9000 -e MINIO_ROOT_USER=minioadmin \
  -e MINIO_ROOT_PASSWORD=minioadmin minio/minio server /data

export AWS_ACCESS_KEY_ID=minioadmin
export AWS_SECRET_ACCESS_KEY=minioadmin
export AWS_DEFAULT_REGION=us-east-1
export AWS_S3_BUCKET=addressiq-cdn-local
# The workflow derives its endpoint from the region; locally, override it:
export AWS_ENDPOINT_URL=http://localhost:9000   # aws-cli v2.13+
```

Staging and production are DO Spaces; only local dev uses MinIO. Never point a
local run at a Spaces endpoint — production prefixes are immutable.

⚠ Because these are the standard `AWS_*` names, anything in your shell or in a
CI job that links the AWS SDK picks them up implicitly. Export them in a scoped
shell rather than a login profile, so a stray `aws` command cannot reach the
production Space by ambient default.

**`GOOGLE_MAPS_SDK_KEY` is environment-scoped** (`cdn.yml`), so a staging build
bakes the staging key and a production build the production one — the two bundles
are deliberately **not** byte-identical, which is fine because they are uploaded
to different CDNs and hashed independently.

⚠ **Any workflow that builds a shippable bundle must therefore bind to an
environment**, or the secret resolves to an empty string and ships a widget whose
Maps autocomplete silently does nothing. `release.yml` and `widget-fanout.yml`
are both pinned to `environment: production` for exactly this reason — and
`check-config` asserts it worked.

The six `*_ADDRESSIQ_*_BASE_URL` build vars stay at **repo** level: the bundle
bakes *both* host sets in and switches at runtime. Only *where it is uploaded*
differs.

> **The Maps key baked into the CDN bundle is public.** Anyone can read it out of
> the served JS — that is by design. Restrict it in the Google Cloud Console (HTTP
> referrer + API restrictions); do not treat it as a secret.

**Why production publishes on `release: published`, not a branch push.** That same
event runs `widget-fanout.yml`, which writes `.widget-version` + `.widget-integrity`
into the four SDK repos **from the same build uploaded here**. CDN bytes, vendored
bytes, and the SRI hash the SDKs pin therefore come from one build and cannot
drift. A branch push would decouple them, and an SDK could pin a hash for bytes
that were never published.

**The layout is immutable and versioned. There is no `latest/` or `v0/` alias.**
The reason is SRI: the native SDKs (RELEASE-ENGINEERING.md §6d) and web partners
both pin `<script integrity="sha384-…">`, and a floating URL cannot be pinned.
New version ⇒ new prefix:

```
cdn.addressiqpro.com/v0.4.0/iqcollect.js       (+ .js.map)
cdn.addressiqpro.com/v0.4.0/index.esm.js       (+ .js.map)
cdn.addressiqpro.com/v0.4.0/index.cjs.js       (+ .js.map)
cdn.addressiqpro.com/v0.4.0/MANIFEST.json
```

Objects ship `cache-control: public, max-age=31536000, immutable`, so there is no
purge step to get wrong.

**Overwrite policy differs by target:**

- **production** — write-once. A re-run against an existing `/v{x.y.z}/` prefix
  **fails**. Partners and the SDKs' SRI pins depend on those bytes.
- **staging** — overwrite is **allowed**, so the branch can be iterated on without
  a version bump. ⚠ The job emits a warning when it overwrites: any SDK staging
  build that already pinned an SRI hash for that version will now **fail the
  integrity check and silently fall back to its bundled widget**. Bump the version
  if you need staging to genuinely exercise the CDN path.

Two guards that apply to both:

1. **Upload list comes from `MANIFEST.json`, not a `dist/` glob** — the bytes
   uploaded are exactly the bytes that were hashed.
2. **Read-back verification** — every object is re-downloaded from the origin and
   re-hashed against `MANIFEST.json`; a mismatch fails the run.

`scripts/generate-manifest.mjs` resolves the manifest's `cdn` field from
`CDN_BASE_URL`, the same var `cdn.yml` uploads to, and the workflow asserts the
two agree — so a manifest can never advertise a URL it isn't writing.

Also required in DigitalOcean, once **per environment**: create the Space, **enable
its CDN**, attach the subdomain (Spaces → Settings → CDN, with a Let's Encrypt
cert), and point the CNAME at the Spaces CDN endpoint.

---

## 3. Auth and secrets

**npm publish (`release.yml`):** uses an npm automation token in the
`NPM_TOKEN` secret, exposed to the publish step as `NODE_AUTH_TOKEN`
(`release.yml:6,32-33`) with the registry set to `registry.npmjs.org`
(`release.yml:27`). There is **no npm provenance / OIDC** configured in this
workflow — auth is the `NPM_TOKEN` secret only.

**release-please tag push (`release-please.yml`) and widget fanout
(`widget-fanout.yml`):** authenticate via a **GitHub App**, using secrets
`ADDRESSIQ_BOT_APP_ID` and `ADDRESSIQ_BOT_PRIVATE_KEY`
(`release-please.yml:11,33-34`; `widget-fanout.yml:17,84-85`). In the fanout the
token is minted **per matrix leg** and narrowed to that one consumer repo
(`repositories: ${{ matrix.repo }}`, `widget-fanout.yml:86-87`), so a leg
writing to one consumer holds no credential for the others. This is the same
App used by release-please. The App needs only `contents: write` and
`pull_requests: write` (per RELEASE-ENGINEERING.md §4.A).

---

## 4. Versioning rules (release-please)

release-please derives both the version bump and CHANGELOG entirely from
Conventional Commit messages. With `bump-minor-pre-major: true`
(`release-please-config.json:10`), while the package is pre-1.0:

| Commit type | Bump |
|---|---|
| `fix:` | patch (e.g. `0.2.0 → 0.2.1`) |
| `feat:` | minor (e.g. `0.2.0 → 0.3.0`) |
| `feat!:` / breaking change | **minor** while pre-1.0 (not major, because `bump-minor-pre-major`) |

A branch with no Conventional Commits proposes **no release at all** — commit
messages are the sole input.

---

## 5. Local validation

Validate packaging without publishing, using the same registry step
`release.yml` uses on a dry run (`release.yml:44`):

```bash
npm install
npm run build
npm test
npm publish --access public --no-workspaces --dry-run
```

Or inspect the tarball contents (respects the `files` allowlist in
`package.json:15-17`):

```bash
npm pack --dry-run
```

You can also trigger the real workflow in dry-run mode from the Actions tab:
`workflow_dispatch` on **Release** defaults to `dry_run: true`, which validates
packaging and publishes nothing (`release.yml:11-16,40,43-44`).

---

## 6. One-time npm setup

Before the first real publish (per RELEASE-ENGINEERING.md §4.C):

1. **Claim the `@addressiq` scope** on npmjs.com if it does not already exist.
2. **Grant publish rights to the token.** Either configure OIDC trusted
   publishing per package (no long-lived secret — preferred), or create a
   granular access token scoped to `@addressiq` and store it as the
   `NPM_TOKEN` secret on this repo (which is what `release.yml:33` currently
   reads). The package is unpublished today, so the first publish creates it.
