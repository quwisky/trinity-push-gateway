# Changelog

## 0.1.0 (2026-12-30)


### Added

* add cloudflare workers push gateway for trinity ([#1](https://github.com/quwisky/trinity-push-gateway/issues/1)) ([e827305](https://github.com/quwisky/trinity-push-gateway/commit/e8273056a4ddec4d27ce4efef4ea46a64431ccc1))
* deliver to the installed web app through Web Push ([#18](https://github.com/quwisky/trinity-push-gateway/issues/18)) ([35a3f8c](https://github.com/quwisky/trinity-push-gateway/commit/35a3f8c9110245da095d661d2a06a004b5f85f69))


### Fixed

* cap the logged app id for unknown apps ([#12](https://github.com/quwisky/trinity-push-gateway/issues/12)) ([3a16373](https://github.com/quwisky/trinity-push-gateway/commit/3a16373a84a4fc75cbddbe65d42919f9192ee278))
* ignore a rejected token still cached in kv ([#11](https://github.com/quwisky/trinity-push-gateway/issues/11)) ([8550e96](https://github.com/quwisky/trinity-push-gateway/commit/8550e961939436764c74989c6505bbac13d50802))
* require safe integers for notify counts ([#10](https://github.com/quwisky/trinity-push-gateway/issues/10)) ([a82dd3a](https://github.com/quwisky/trinity-push-gateway/commit/a82dd3a51d3e9f451e2de2ce3b6ac68ac25f90cd))
* stop reading oversized notify bodies early ([#13](https://github.com/quwisky/trinity-push-gateway/issues/13)) ([9e80454](https://github.com/quwisky/trinity-push-gateway/commit/9e804544650a234a80795ffb1690685d7c902842))


### Documentation

* add secondaryDebug variant and wrangler login notes ([#14](https://github.com/quwisky/trinity-push-gateway/issues/14)) ([20a9bac](https://github.com/quwisky/trinity-push-gateway/commit/20a9bac72a59599607c3e2f8b9774a97ac0fa5d2))
