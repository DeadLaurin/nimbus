# Version history

Nimbus uses semantic versioning. Feature work between 0.3.0 and 1.0 is landed as
small, independently reviewable subversions on `main`.

| Version | Focus | Commit theme |
| --- | --- | --- |
| 0.3.0 | Multi-user workflows, audit trail, invites, public uploads, lockdown, new upload/library experience | `feat: release Nimbus 0.3 workflows and controls` |
| 0.3.1 | Profile pictures, 8-character passwords, profile-hosted Reports/Statistics/API | `feat(profile): add avatars and consolidate account tools` |
| 0.3.2 | Client image compression, original/random filenames, optional metadata stripping | `feat(upload): add compression, filename, and metadata controls` |
| 0.3.3 | Raw and embedded preview links, preview-page admin switch | `feat(preview): add raw and embedded preview links` |
| 0.4.0 | Documentation, branch cleanup, release preparation for 1.0 | `chore: prepare 0.4.0 for 1.0` |
| 0.4.1 | Avatar backups/cleanup, admin avatars, final documentation pass | `fix: complete avatar lifecycle and pre-1.0 docs` |
| 0.5.0 | Branded previews, upload defaults, charts, per-user backups, admin library default | `feat: add upload defaults, statistics, and user backups` |
| 0.5.1 | Admin-configurable chunk size setting | `feat(admin): expose chunk size setting` |
| 0.6.0 | Folder privacy/public galleries, upload blacklist, line charts, security audit | `feat: add folder visibility and upload policy controls` |
| 1.0.0 | Long-range admin analytics, short-link management, status page, mobile polish, Zipline import docs | `feat: release Nimbus 1.0` |
| 1.0.1 | Remove the profile data-directory banner | `chore: remove profile data banner` |
| 1.0.2 | Real client IPs behind external reverse proxies | `fix: release Nimbus 1.0.2` |
| 1.1.0 | Admin file quarantine and a blocking password-change screen for imported/reset accounts | `feat: quarantine files and fix pending password gate` |
| 1.2.0 | Public upload folders with expiring, capped, revocable drop links | `feat: add public upload folders` |
| 1.2.1 | Brand links back home and a Nimbus-styled embedded PDF viewer | `feat: polish preview pages and embed PDFs` |
| 1.3.0 | Admin IP bans with CIDR ranges, expiry, revocation, and request blocking | `feat: add IP banning to the admin console` |
| 1.4.0 | System-wide IP bans and crawler/AI opt-out files | `feat: make IP bans system-wide and add crawler policy` |
| 1.4.1 | Quick-ban action directly from audit-trail rows | `feat: add audit quick ban` |
| 1.4.2 | Automated GitHub releases and GHCR Docker images from Actions | `ci: publish releases and Docker images` |

## 1.0 preparation

Only `main` is kept as a long-lived branch. Dependabot changes are merged through
pull requests and their temporary branches are deleted. Each subversion has a
matching annotated tag and GitHub release, so the path to 1.0 stays auditable.

Before 1.0, the remaining work is limited to compatibility polish, migration
testing, and final documentation review. The API and data model from 0.4.0 are
intended to remain stable through 1.0.
